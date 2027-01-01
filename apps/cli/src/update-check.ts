/** npm registry endpoint for the latest published version of this CLI. */
const REGISTRY_URL = "https://registry.npmjs.org/@wishtunnel/cli/latest";

/** Give up on the registry quickly — this must never delay a tunnel connecting. */
const CHECK_TIMEOUT_MS = 1_500;

/** Parses "1.2.3" into [1, 2, 3], treating anything unparseable as 0. */
function parseVersion(version: string): [number, number, number] {
  const [major, minor, patch] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  return [major ?? 0, minor ?? 0, patch ?? 0];
}

/** True when `latest` is a strictly newer semver than `current`. */
export function isNewerVersion(latest: string, current: string): boolean {
  const [la, lb, lc] = parseVersion(latest);
  const [ca, cb, cc] = parseVersion(current);
  if (la !== ca) return la > ca;
  if (lb !== cb) return lb > cb;
  return lc > cc;
}

/**
 * Ask the npm registry for a newer @wishtunnel/cli and describe it, or return
 * undefined when there is none. Never throws: a slow, offline, or failing
 * registry is ignored, since this is a courtesy notice, not something any
 * tunnel operation depends on.
 */
export async function findUpdate(currentVersion: string): Promise<string | undefined> {
  try {
    const res = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    if (!res.ok) return undefined;
    const latest = ((await res.json()) as { version?: unknown }).version;
    if (typeof latest !== "string" || !/^\d+\.\d+\.\d+$/.test(latest)) return undefined;
    if (!isNewerVersion(latest, currentVersion)) return undefined;
    return `Update available: ${currentVersion} → ${latest}. Run: npm install -g @wishtunnel/cli@latest`;
  } catch {
    return undefined;
  }
}
