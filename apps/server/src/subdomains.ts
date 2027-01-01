import { createHmac, randomBytes, randomInt } from "node:crypto";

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
 * The `index`-th name of an account: always the same for the same account and
 * server secret, so a user keeps their URL without us storing anything.
 */
export function accountSubdomain(account: string, index: number, secret: string): string {
  const digest = createHmac("sha256", secret).update(`subdomain:${index}:${account}`).digest();
  const adjective = ADJECTIVES[digest.readUInt16BE(0) % ADJECTIVES.length] ?? "swift";
  const noun = NOUNS[digest.readUInt16BE(2) % NOUNS.length] ?? "otter";
  return `${adjective}-${noun}-${digest.toString("hex", 4, 6)}`;
}

const GENERATED_RE = new RegExp(`^(?:${ADJECTIVES.join("|")})-(?:${NOUNS.join("|")})-[0-9a-f]{4}$`);

/** Whether a name has the shape we assign, and so may be somebody's own. */
export function isGeneratedSubdomain(subdomain: string): boolean {
  return GENERATED_RE.test(subdomain);
}

/** The character set of a single DNS label, before any policy is applied. */
const LABEL_RE = /^[a-z0-9-]+$/;

/** Lowercase a hostname and drop the port and the root-zone trailing dot. */
function normalizeHost(value: string): string {
  const withoutPort = value.split(":")[0] ?? "";
  const lowered = withoutPort.toLowerCase();
  return lowered.endsWith(".") ? lowered.slice(0, -1) : lowered;
}

/**
 * Extract the tunnel label from a Host header value.
 *
 * Returns null for the apex domain, foreign hosts, nested labels, and
 * anything that is not a syntactically valid DNS label — the Host header is
 * attacker-controlled and this label is the tenant routing key, so only an
 * exact single-label match below our apex may resolve.
 */
export function extractSubdomain(hostHeader: string | undefined, domain: string): string | null {
  if (!hostHeader) return null;
  const host = normalizeHost(hostHeader);
  const apex = normalizeHost(domain);
  if (!apex || host === apex) return null;
  const suffix = `.${apex}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (!LABEL_RE.test(label)) return null;
  return label;
}
