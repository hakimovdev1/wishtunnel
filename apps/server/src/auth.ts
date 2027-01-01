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
  /** Id of the account at `provider`; unlike a username it never changes. */
  provider?: string;
  provider_id?: string;
  /** What the token is for. Absent on tokens the bot hands out directly. */
  use?: string;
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
  | "token has no expiry"
  | "token expired"
  | "token lifetime too long"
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
  /**
   * Reject tokens that carry no `exp` claim. Default true: an expiry-less
   * token never stops being valid, which is not a thing we hand out.
   */
  requireExpiry?: boolean;
  /**
   * When set, reject tokens whose total lifetime (`exp - iat`) exceeds this
   * many seconds. Tokens without `iat` are measured from verification time.
   */
  maxLifetimeSec?: number;
  /**
   * When set, replaces `maxLifetimeSec` for a token whose `plan` claim is
   * exactly `"vip"` — e.g. a 60-day cap for VIP users instead of the normal
   * few hours. A VIP-plan token is held to the ordinary `maxLifetimeSec`
   * until this is configured.
   */
  vipMaxLifetimeSec?: number;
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
 * the `iss` / `aud` claims. Tokens must be time-limited: a missing `exp` is
 * rejected unless `requireExpiry` is explicitly disabled. Never throws;
 * hostile input yields a typed rejection reason instead.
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

  if (typeof claims.exp !== "number") {
    if (options.requireExpiry ?? true) {
      return { valid: false, reason: "token has no expiry" };
    }
  } else {
    if (nowSeconds >= claims.exp + tolerance) {
      return { valid: false, reason: "token expired" };
    }
    const maxLifetimeSec =
      claims.plan === "vip" && options.vipMaxLifetimeSec !== undefined
        ? options.vipMaxLifetimeSec
        : options.maxLifetimeSec;
    if (maxLifetimeSec !== undefined) {
      const issuedAt = typeof claims.iat === "number" ? claims.iat : nowSeconds;
      if (claims.exp - issuedAt > maxLifetimeSec + tolerance) {
        return { valid: false, reason: "token lifetime too long" };
      }
    }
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

export function signHs256Jwt(claims: JwtClaims, secret: string): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
  return `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
}

/**
 * Stable identity of the person behind a token. `sub` contains the Telegram
 * username, so on its own it would make a renamed user a stranger.
 */
export function accountOf(claims: JwtClaims | undefined): string | undefined {
  if (!claims) return undefined;
  if (claims.provider && claims.provider_id) return `${claims.provider}:${claims.provider_id}`;
  return claims.sub;
}

/**
 * Milliseconds from `now` until the token stops being valid, clock tolerance
 * included. Returns undefined for tokens without an `exp` claim, and 0 for
 * ones that are already past it.
 */
export function millisUntilExpiry(
  claims: JwtClaims,
  options: { clockToleranceSec?: number; now?: () => number } = {},
): number | undefined {
  if (typeof claims.exp !== "number") return undefined;
  const tolerance = options.clockToleranceSec ?? 30;
  const nowMs = options.now?.() ?? Date.now();
  return Math.max(0, (claims.exp + tolerance) * 1000 - nowMs);
}

/** setTimeout overflows past 2^31-1 ms and would fire immediately. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Schedules `onExpiry` for the moment `claims` stops being valid, chaining
 * timers past the ~24.8-day `setTimeout` ceiling so even a multi-month VIP
 * token expires on time instead of firing early at the first ceiling hop.
 */
export function scheduleTokenExpiry(
  claims: JwtClaims,
  onExpiry: () => void,
  options: { clockToleranceSec?: number; now?: () => number } = {},
): { cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;

  const tick = (): void => {
    const remainingMs = millisUntilExpiry(claims, options);
    if (remainingMs === undefined) return;
    timer = setTimeout(
      remainingMs > MAX_TIMER_MS ? tick : onExpiry,
      Math.min(remainingMs, MAX_TIMER_MS),
    );
    timer.unref?.();
  };
  tick();

  return {
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
