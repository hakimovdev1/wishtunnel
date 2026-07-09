import { createHmac, timingSafeEqual } from "node:crypto";

export interface JwtVerifyResult {
  valid: boolean;
  reason?: string;
  payload?: Record<string, unknown>;
}

function base64UrlDecode(segment: string): Buffer | null {
  try {
    return Buffer.from(segment, "base64url");
  } catch {
    return null;
  }
}

/**
 * Minimal, dependency-free HS256 JWT verification.
 * Checks structure, algorithm, signature (constant-time) and `exp`/`nbf`.
 */
export function verifyHs256Jwt(token: string, secret: string): JwtVerifyResult {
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

  const claims = payload as Record<string, unknown>;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof claims.exp === "number" && nowSeconds >= claims.exp) {
    return { valid: false, reason: "token expired" };
  }
  if (typeof claims.nbf === "number" && nowSeconds < claims.nbf) {
    return { valid: false, reason: "token not yet valid" };
  }

  return { valid: true, payload: claims };
}
