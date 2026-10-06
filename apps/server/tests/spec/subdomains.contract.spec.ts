/**
 * Specification for subdomain validation and Host-header routing.
 *
 * `extractSubdomain` decides which customer's tunnel a public request is
 * delivered to, from a header the caller fully controls. Getting it wrong
 * means cross-tenant traffic delivery, so the contract is: a label is
 * returned only for a host that is exactly one label below our apex domain.
 */
import { describe, expect, it } from "vitest";
import {
  RESERVED_SUBDOMAINS,
  extractSubdomain,
  generateSubdomain,
  isValidSubdomain,
} from "../../src/subdomains";

const DOMAIN = "wishtunnel.com";

describe("isValidSubdomain — shape", () => {
  it.each(["alpha", "abcde", "my-app", "a1b2c3", "backend", "swift-otter-3fa1", "x".repeat(63)])(
    "accepts %j",
    (value) => {
      expect(isValidSubdomain(value)).toBe(true);
    },
  );

  it.each([
    ["empty", ""],
    ["one character", "a"],
    ["four characters", "abcd"],
  ])("rejects %s as too short to be memorable or safe", (_label, value) => {
    expect(isValidSubdomain(value)).toBe(false);
  });

  it("accepts the shortest permitted label", () => {
    expect(isValidSubdomain("abcde")).toBe(true);
  });

  it("rejects a label longer than the 63-character DNS limit", () => {
    expect(isValidSubdomain("x".repeat(64))).toBe(false);
  });

  it.each([
    ["a leading hyphen", "-abcd"],
    ["a trailing hyphen", "abcd-"],
    ["only hyphens", "-----"],
  ])("rejects %s", (_label, value) => {
    expect(isValidSubdomain(value)).toBe(false);
  });

  it("accepts internal hyphens", () => {
    expect(isValidSubdomain("a---b")).toBe(true);
  });

  it.each([
    ["uppercase", "ABCDE"],
    ["mixed case", "MyApp1"],
    ["a dot", "a.bcd"],
    ["a slash", "ab/cd"],
    ["a backslash", "ab\\cd"],
    ["a space", "ab cd"],
    ["an underscore", "ab_cd"],
    ["a colon", "ab:cd"],
    ["an at sign", "ab@cd"],
    ["a percent", "ab%cd"],
    ["a null byte", "abc\0d"],
    ["a newline", "abc\nd"],
    ["a tab", "abc\td"],
    ["unicode", "abcdé"],
    ["an emoji", "abc😀"],
    ["a wildcard", "*.abc"],
    ["path traversal", "../abc"],
    ["a query string", "abcd?x"],
  ])("rejects %s", (_label, value) => {
    expect(isValidSubdomain(value)).toBe(false);
  });

  // A label starting with xn-- is punycode; accepting it would let a tenant
  // claim a homograph of a brand name.
  it("rejects a punycode label", () => {
    expect(isValidSubdomain("xn--80ak6aa92e")).toBe(false);
  });

  it("accepts a label that merely contains xn-- later on", () => {
    expect(isValidSubdomain("myxn--app")).toBe(true);
  });
});

describe("isValidSubdomain — reserved names", () => {
  it("reserves a non-trivial set of platform names", () => {
    expect(RESERVED_SUBDOMAINS.size).toBeGreaterThan(20);
  });

  it.each([...RESERVED_SUBDOMAINS].filter((name) => name.length >= 5))(
    "refuses to hand out the reserved name %j",
    (name) => {
      expect(isValidSubdomain(name)).toBe(false);
    },
  );

  it.each(["admin", "login", "secure", "status", "support", "webmail"])(
    "reserves the phishing-prone name %j",
    (name) => {
      expect(RESERVED_SUBDOMAINS.has(name)).toBe(true);
    },
  );

  it.each(["mail", "smtp", "imap", "pop3", "ns1", "ns2"])(
    "reserves the infrastructure name %j",
    (name) => {
      expect(RESERVED_SUBDOMAINS.has(name)).toBe(true);
    },
  );

  it("does not reserve an ordinary application name", () => {
    expect(RESERVED_SUBDOMAINS.has("backend")).toBe(false);
    expect(isValidSubdomain("backend")).toBe(true);
  });

  it("stores every reserved name in lowercase", () => {
    for (const name of RESERVED_SUBDOMAINS) expect(name).toBe(name.toLowerCase());
  });
});

describe("extractSubdomain — routing", () => {
  it("returns the label of a tunnel host", () => {
    expect(extractSubdomain(`abcde.${DOMAIN}`, DOMAIN)).toBe("abcde");
  });

  it("returns null for the apex domain", () => {
    expect(extractSubdomain(DOMAIN, DOMAIN)).toBeNull();
  });

  it("ignores the port", () => {
    expect(extractSubdomain(`abcde.${DOMAIN}:443`, DOMAIN)).toBe("abcde");
  });

  it("ignores the port on the apex domain", () => {
    expect(extractSubdomain(`${DOMAIN}:8080`, DOMAIN)).toBeNull();
  });

  it("lowercases the host before matching", () => {
    expect(extractSubdomain(`ABCDE.${DOMAIN.toUpperCase()}`, DOMAIN)).toBe("abcde");
  });

  it("matches the configured domain case-insensitively", () => {
    expect(extractSubdomain(`abcde.${DOMAIN}`, DOMAIN.toUpperCase())).toBe("abcde");
  });

  it("resolves a fully-qualified host with a trailing dot", () => {
    expect(extractSubdomain(`abcde.${DOMAIN}.`, DOMAIN)).toBe("abcde");
  });

  it("returns null for a missing Host header", () => {
    expect(extractSubdomain(undefined, DOMAIN)).toBeNull();
  });

  it("returns null for an empty Host header", () => {
    expect(extractSubdomain("", DOMAIN)).toBeNull();
  });

  // The classic suffix-matching mistake: "evilwishtunnel.com" ends with
  // "wishtunnel.com" but is a completely different domain.
  it("does not treat a domain merely ending in ours as ours", () => {
    expect(extractSubdomain(`abcde.evil${DOMAIN}`, DOMAIN)).toBeNull();
  });

  it("does not route a foreign domain", () => {
    expect(extractSubdomain("abcde.attacker.com", DOMAIN)).toBeNull();
  });

  it("does not route a domain that merely contains ours", () => {
    expect(extractSubdomain(`${DOMAIN}.attacker.com`, DOMAIN)).toBeNull();
  });

  it("does not route a host with our domain as a prefix", () => {
    expect(extractSubdomain(`${DOMAIN}.evil`, DOMAIN)).toBeNull();
  });

  it("returns null for a nested label", () => {
    expect(extractSubdomain(`a.b.${DOMAIN}`, DOMAIN)).toBeNull();
  });

  it("returns null for an empty label", () => {
    expect(extractSubdomain(`.${DOMAIN}`, DOMAIN)).toBeNull();
  });

  it("returns null for a bare dot host", () => {
    expect(extractSubdomain(".", DOMAIN)).toBeNull();
  });

  it("returns null for an IP literal", () => {
    expect(extractSubdomain("127.0.0.1", DOMAIN)).toBeNull();
  });

  it("returns null for an IPv6 literal", () => {
    expect(extractSubdomain("[::1]:8080", DOMAIN)).toBeNull();
  });

  it("returns null for localhost", () => {
    expect(extractSubdomain("localhost:8080", DOMAIN)).toBeNull();
  });

  it.each([
    ["a header with a path appended", `abcde.${DOMAIN}/admin`],
    ["a header with a query", `abcde.${DOMAIN}?x=1`],
    ["a header with a fragment", `abcde.${DOMAIN}#x`],
    ["a header with a space", `abcde.${DOMAIN} extra`],
    ["a header with a CR", `abcde.${DOMAIN}\r`],
    ["a header with an LF", `abcde.${DOMAIN}\n`],
    ["a header with a NUL", `abcde.${DOMAIN}\0`],
    ["a header with userinfo", `user@abcde.${DOMAIN}`],
    ["a header with a scheme", `http://abcde.${DOMAIN}`],
    ["a wildcard host", `*.${DOMAIN}`],
  ])("returns null for %s", (_label, host) => {
    expect(extractSubdomain(host, DOMAIN)).toBeNull();
  });

  it("never returns a value that would be rejected as a subdomain shape", () => {
    const label = extractSubdomain(`my-app-1.${DOMAIN}`, DOMAIN);
    expect(label).toBe("my-app-1");
    expect(isValidSubdomain(label as string)).toBe(true);
  });

  it("works with a single-label development domain", () => {
    expect(extractSubdomain("abcde.localhost:8080", "localhost")).toBe("abcde");
  });

  it("works with a deep apex domain", () => {
    expect(extractSubdomain("abcde.tunnel.wishdevs.uz", "tunnel.wishdevs.uz")).toBe("abcde");
  });

  it("returns null when the host is only the leading dot of our domain", () => {
    expect(extractSubdomain(`.${DOMAIN}.`, DOMAIN)).toBeNull();
  });
});

describe("generateSubdomain", () => {
  const samples = Array.from({ length: 400 }, () => generateSubdomain());

  it("always produces a name the platform would accept", () => {
    for (const name of samples) expect(isValidSubdomain(name)).toBe(true);
  });

  it("always produces a routable label", () => {
    for (const name of samples) {
      expect(extractSubdomain(`${name}.${DOMAIN}`, DOMAIN)).toBe(name);
    }
  });

  it("uses the adjective-noun-hex shape", () => {
    for (const name of samples) expect(name).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{4}$/);
  });

  it("never collides with a reserved name", () => {
    for (const name of samples) expect(RESERVED_SUBDOMAINS.has(name)).toBe(false);
  });

  it("stays inside the DNS label limit", () => {
    for (const name of samples) expect(name.length).toBeLessThanOrEqual(63);
  });

  it("is not trivially predictable", () => {
    expect(new Set(samples).size).toBeGreaterThan(samples.length * 0.9);
  });

  it("draws from a keyspace large enough to resist guessing", () => {
    const suffixes = new Set(samples.map((n) => n.split("-")[2]));
    expect(suffixes.size).toBeGreaterThan(300);
  });

  it("varies both words, not just the suffix", () => {
    expect(new Set(samples.map((n) => n.split("-")[0])).size).toBeGreaterThan(20);
    expect(new Set(samples.map((n) => n.split("-")[1])).size).toBeGreaterThan(20);
  });

  it("never emits uppercase", () => {
    for (const name of samples) expect(name).toBe(name.toLowerCase());
  });
});
