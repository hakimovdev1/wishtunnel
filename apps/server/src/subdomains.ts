import { randomBytes, randomInt } from "node:crypto";

/** Labels we never hand out to tunnels. */
export const RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  "www",
  "api",
  "admin",
  "app",
  "assets",
  "auth",
  "blog",
  "cdn",
  "dashboard",
  "docs",
  "ftp",
  "help",
  "imap",
  "internal",
  "localhost",
  "login",
  "mail",
  "ns1",
  "ns2",
  "pop3",
  "portal",
  "registry",
  "secure",
  "smtp",
  "sso",
  "staging",
  "static",
  "status",
  "support",
  "tunnel",
  "webmail",
  "wishtunnel",
]);

const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidSubdomain(subdomain: string): boolean {
  return (
    subdomain.length >= 5 &&
    SUBDOMAIN_RE.test(subdomain) &&
    !RESERVED_SUBDOMAINS.has(subdomain) &&
    !subdomain.startsWith("xn--")
  );
}

const ADJECTIVES = [
  "amber",
  "azure",
  "brave",
  "breezy",
  "bright",
  "brisk",
  "calm",
  "cedar",
  "coral",
  "cosmic",
  "crisp",
  "dapper",
  "dusty",
  "eager",
  "fuzzy",
  "gentle",
  "golden",
  "humble",
  "ivory",
  "jolly",
  "keen",
  "lively",
  "lunar",
  "mellow",
  "misty",
  "noble",
  "opal",
  "polar",
  "quick",
  "quiet",
  "rapid",
  "rustic",
  "silver",
  "sleek",
  "solar",
  "stellar",
  "sunny",
  "swift",
  "velvet",
  "vivid",
] as const;

const NOUNS = [
  "aspen",
  "badger",
  "beacon",
  "bison",
  "canyon",
  "comet",
  "condor",
  "coyote",
  "delta",
  "ember",
  "falcon",
  "fjord",
  "gecko",
  "glacier",
  "harbor",
  "heron",
  "island",
  "jaguar",
  "lagoon",
  "lantern",
  "lynx",
  "maple",
  "meadow",
  "nebula",
  "orbit",
  "otter",
  "panda",
  "pebble",
  "pinecone",
  "prairie",
  "quartz",
  "raven",
  "reef",
  "ridge",
  "sparrow",
  "summit",
  "tundra",
  "walrus",
  "willow",
  "zephyr",
] as const;

/** Human-friendly random subdomain, e.g. `swift-otter-3fa1`. */
export function generateSubdomain(): string {
  const adjective = ADJECTIVES[randomInt(ADJECTIVES.length)] ?? "swift";
  const noun = NOUNS[randomInt(NOUNS.length)] ?? "otter";
  const suffix = randomBytes(2).toString("hex");
  return `${adjective}-${noun}-${suffix}`;
}

/**
 * Extract the tunnel label from a Host header value.
 * Returns null for the apex domain, foreign hosts, or nested labels.
 */
export function extractSubdomain(hostHeader: string | undefined, domain: string): string | null {
  if (!hostHeader) return null;
  const host = hostHeader.split(":")[0]?.toLowerCase() ?? "";
  if (host === domain) return null;
  const suffix = `.${domain}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (!label || label.includes(".")) return null;
  return label;
}
