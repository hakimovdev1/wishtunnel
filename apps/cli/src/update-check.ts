import chalk from "chalk";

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
 * Fire-and-forget check against the npm registry for a newer @wishtunnel/cli.
 * Never throws and never blocks the caller — a slow, offline, or failing
 * registry is silently ignored, since this is a courtesy notice, not
 * something any tunnel operation depends on.
 */
export function notifyIfOutdated(currentVersion: string): void {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);

  fetch(REGISTRY_URL, { signal: controller.signal })
    .then((res) => (res.ok ? (res.json() as Promise<{ version?: string }>) : undefined))
    .then((data) => {
      const latest = data?.version;
      if (latest && isNewerVersion(latest, currentVersion)) {
        console.error(
          chalk.yellow(
            `\nA new version of wishtunnel is available: ${currentVersion} → ${latest}\n` +
              `Run: npm install -g @wishtunnel/cli@latest\n`,
          ),
        );
      }
    })
    .catch(() => {
      // Offline, timed out, or the registry is down — not worth bothering the user about.
    })
    .finally(() => clearTimeout(timer));
}
