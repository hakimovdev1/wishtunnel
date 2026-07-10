import { createHmac, timingSafeEqual } from "node:crypto";

/** Registered + wishtunnel-specific claims we understand. All optional on the wire. */
export interface JwtClaims {
  /** Token issuer, e.g. `wishtunnel-auth`. */
  iss?: string;
  /** Intended audience, e.g. `wishtunnel-server`. */
  aud?: string | string[];
  /** Principal the token was issued to, e.g. `tg:12345`. */
  sub?: string;
  /** Unique token id (revocation / audit handle). */
  jti?: string;
  /** Issued-at, seconds since epoch. */
  iat?: number;
  /** Not-before, seconds since epoch. */
  nbf?: number;
  /** Expiry, seconds since epoch. */
  exp?: number;
  /** Space-separated capability list, e.g. `tunnel:http tunnel:tcp`. */
  scope?: string;
  /** Subscription tier, e.g. `free`. */
  plan?: string;
  /** Display name of the principal. */
  name?: string;
  /** Any additional claims travel through untouched. */
  [claim: string]: unknown;
}

export type JwtRejectReason =
  | "malformed token"
  | "invalid base64url encoding"
  | "invalid JSON in token"
  | "unsupported algorithm"
  | "invalid payload"
  | "signature mismatch"
  | "token expired"
  | "token not yet valid"
  | "issuer mismatch"
  | "audience mismatch";

export type JwtVerifyResult =
  | { valid: true; payload: JwtClaims }
  | { valid: false; reason: JwtRejectReason };

export interface JwtVerifyOptions {
  /** When set, the token's `iss` claim must equal this value. */
  issuer?: string;
  /** When set, the token's `aud` claim must equal (or include) this value. */
  audience?: string;
  /** Allowed clock skew for `exp` / `nbf` checks, in seconds. Default 30. */
  clockToleranceSec?: number;
  /** Injectable clock for tests, milliseconds since epoch. */
  now?: () => number;
}

function base64UrlDecode(segment: string): Buffer | null {
  // Buffer.from silently ignores garbage, so validate the alphabet first.
  if (!/^[A-Za-z0-9_-]*$/.test(segment)) return null;
  try {
    return Buffer.from(segment, "base64url");
  } catch {
    return null;
  }
}

function audienceMatches(aud: string | string[] | undefined, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  if (Array.isArray(aud)) return aud.some((entry) => entry === expected);
  return false;
}

/**
 * Minimal, dependency-free HS256 JWT verification.
 *
 * Checks structure, algorithm, signature (constant-time), the `exp` / `nbf`
 * time window (with configurable clock tolerance) and — when configured —
 * the `iss` / `aud` claims. Never throws; hostile input yields a typed
 * rejection reason instead.
 */
export function verifyHs256Jwt(
  token: string,
  secret: string,
  options: JwtVerifyOptions = {},
): JwtVerifyResult {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false, reason: "malformed token" };
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];

  const headerBuf = base64UrlDecode(headerB64);
  const payloadBuf = base64UrlDecode(payloadB64);
  const signature = base64UrlDecode(signatureB64);
  if (!headerBuf || !payloadBuf || !signature) {
    return { valid: false, reason: "invalid base64url encoding" };
  }

  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(headerBuf.toString("utf8"));
    payload = JSON.parse(payloadBuf.toString("utf8"));
  } catch {
    return { valid: false, reason: "invalid JSON in token" };
  }

  if (
    typeof header !== "object" ||
    header === null ||
    (header as Record<string, unknown>).alg !== "HS256"
  ) {
    return { valid: false, reason: "unsupported algorithm" };
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { valid: false, reason: "invalid payload" };
  }

  const expected = createHmac("sha256", secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
    return { valid: false, reason: "signature mismatch" };
  }

  const claims = payload as JwtClaims;
  const tolerance = options.clockToleranceSec ?? 30;
  const nowSeconds = Math.floor((options.now?.() ?? Date.now()) / 1000);

  if (typeof claims.exp === "number" && nowSeconds >= claims.exp + tolerance) {
    return { valid: false, reason: "token expired" };
  }
  if (typeof claims.nbf === "number" && nowSeconds < claims.nbf - tolerance) {
    return { valid: false, reason: "token not yet valid" };
  }
  if (options.issuer !== undefined && claims.iss !== options.issuer) {
    return { valid: false, reason: "issuer mismatch" };
  }
  if (options.audience !== undefined && !audienceMatches(claims.aud, options.audience)) {
    return { valid: false, reason: "audience mismatch" };
  }

  return { valid: true, payload: claims };
}
