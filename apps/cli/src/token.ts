/**
 * Client-side JWT introspection. The CLI never verifies signatures — that is
 * the server's job — it only reads `exp` so it can tell the user their token
 * has run out before burning a connection attempt on it.
 */

/** Treat a token this close to `exp` as already spent. */
export const TOKEN_REFRESH_MARGIN_MS = 60_000;

export interface TokenStatus {
  /** Expiry in milliseconds since epoch. */
  expiresAtMs: number;
  /** Milliseconds left, clamped at 0. */
  remainingMs: number;
  /** Past `exp`, or so close to it that a new tunnel is not worth starting. */
  expired: boolean;
}

function decodeClaims(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const payloadB64 = parts[1] as string;
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64)) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (typeof claims !== "object" || claims === null || Array.isArray(claims)) return undefined;
    return claims as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Expiry state of a token, or undefined when it is not a JWT we can read or
 * carries no `exp` claim — in that case only the server can judge it.
 */
export function inspectToken(
  token: string,
  options: { now?: number; marginMs?: number } = {},
): TokenStatus | undefined {
  const claims = decodeClaims(token);
  if (!claims || typeof claims.exp !== "number") return undefined;

  const now = options.now ?? Date.now();
  const margin = options.marginMs ?? TOKEN_REFRESH_MARGIN_MS;
  const expiresAtMs = claims.exp * 1000;
  return {
    expiresAtMs,
    remainingMs: Math.max(0, expiresAtMs - now),
    expired: expiresAtMs - now <= margin,
  };
}

/** Compact human duration: `5h 58m`, `12m`, `40s`. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${totalSeconds}s`;
}
