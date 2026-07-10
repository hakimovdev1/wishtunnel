import { describe, expect, it } from "vitest";
import {
  RESERVED_SUBDOMAINS,
  extractSubdomain,
  generateSubdomain,
  isValidSubdomain,
} from "../src/subdomains";

describe("isValidSubdomain", () => {
  it("accepts a plain lowercase label", () => {
    expect(isValidSubdomain("myapp")).toBe(true);
  });

  it("accepts digits and inner hyphens", () => {
    expect(isValidSubdomain("app-42-dev")).toBe(true);
  });

  it("rejects labels shorter than 5 characters", () => {
    expect(isValidSubdomain("abcd")).toBe(false);
    expect(isValidSubdomain("")).toBe(false);
  });

  it("accepts exactly 5 characters", () => {
    expect(isValidSubdomain("abcde")).toBe(true);
  });

  it("rejects uppercase (callers must lowercase first)", () => {
    expect(isValidSubdomain("MyApp")).toBe(false);
  });

  it("rejects leading or trailing hyphens", () => {
    expect(isValidSubdomain("-myapp")).toBe(false);
    expect(isValidSubdomain("myapp-")).toBe(false);
  });

  it("rejects labels longer than 63 characters", () => {
    expect(isValidSubdomain("a".repeat(63))).toBe(true);
    expect(isValidSubdomain("a".repeat(64))).toBe(false);
  });

  it("rejects every reserved label", () => {
    for (const reserved of RESERVED_SUBDOMAINS) {
      expect(isValidSubdomain(reserved), reserved).toBe(false);
    }
  });

  it("rejects punycode labels", () => {
    expect(isValidSubdomain("xn--bcher-kva")).toBe(false);
  });

  it("rejects dots and other invalid characters", () => {
    expect(isValidSubdomain("a.b.c")).toBe(false);
    expect(isValidSubdomain("my_app")).toBe(false);
    expect(isValidSubdomain("my app")).toBe(false);
  });
});

describe("generateSubdomain", () => {
  it("produces adjective-noun-hex shaped names", () => {
    for (let i = 0; i < 50; i += 1) {
      expect(generateSubdomain()).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{4}$/);
    }
  });

  it("always produces valid, unreserved subdomains", () => {
    for (let i = 0; i < 50; i += 1) {
      expect(isValidSubdomain(generateSubdomain())).toBe(true);
    }
  });

  it("rarely collides", () => {
    const seen = new Set(Array.from({ length: 200 }, () => generateSubdomain()));
    // 200 draws out of ~10⁸ combinations should essentially never collide.
    expect(seen.size).toBeGreaterThan(195);
  });
});

describe("extractSubdomain", () => {
  const DOMAIN = "wishtunnel.com";

  it("extracts the tunnel label", () => {
    expect(extractSubdomain("myapp.wishtunnel.com", DOMAIN)).toBe("myapp");
  });

  it("strips the port before matching", () => {
    expect(extractSubdomain("myapp.wishtunnel.com:8443", DOMAIN)).toBe("myapp");
  });

  it("lowercases the host", () => {
    expect(extractSubdomain("MyApp.WishTunnel.Com", DOMAIN)).toBe("myapp");
  });

  it("returns null for the apex domain", () => {
    expect(extractSubdomain("wishtunnel.com", DOMAIN)).toBeNull();
    expect(extractSubdomain("wishtunnel.com:443", DOMAIN)).toBeNull();
  });

  it("returns null for foreign hosts", () => {
    expect(extractSubdomain("evil.com", DOMAIN)).toBeNull();
    expect(extractSubdomain("wishtunnel.com.evil.com", DOMAIN)).toBeNull();
  });

  it("returns null for nested labels", () => {
    expect(extractSubdomain("a.b.wishtunnel.com", DOMAIN)).toBeNull();
  });

  it("returns null for a missing Host header", () => {
    expect(extractSubdomain(undefined, DOMAIN)).toBeNull();
  });

  it("returns null for a bare suffix match without a label", () => {
    expect(extractSubdomain(".wishtunnel.com", DOMAIN)).toBeNull();
  });
});
