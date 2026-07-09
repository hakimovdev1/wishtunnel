import { randomBytes, randomInt } from "node:crypto";

/** Labels we never hand out to tunnels. */
export const RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  "www",
  "api",
  "admin",
  "app",
  "dashboard",
  "docs",
  "mail",
  "smtp",
  "ftp",
  "ns1",
  "ns2",
  "status",
  "tunnel",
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
  "brisk",
  "calm",
  "coral",
  "crisp",
  "eager",
  "fuzzy",
  "gentle",
  "jolly",
  "lively",
  "lunar",
  "mellow",
  "noble",
  "polar",
  "quick",
  "rapid",
  "solar",
  "sunny",
  "swift",
  "vivid",
] as const;

const NOUNS = [
  "badger",
  "comet",
  "falcon",
  "fjord",
  "harbor",
  "heron",
  "lagoon",
  "lantern",
  "maple",
  "meadow",
  "otter",
  "panda",
  "pebble",
  "raven",
  "reef",
  "ridge",
  "sparrow",
  "summit",
  "tundra",
  "willow",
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
