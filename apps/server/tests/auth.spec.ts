import { describe, expect, it } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { millisUntilExpiry, verifyHs256Jwt, type JwtClaims } from "../src/auth";

const SECRET = "test-secret-at-least-16-chars";

const b64 = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

function sign(headerB64: string, payloadB64: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(`${headerB64}.${payloadB64}`).digest("base64url");
}

const now = Math.floor(Date.now() / 1000);

/** Bot tokens are short-lived; ~6h is the lifetime it hands out. */
const SIX_HOURS = 6 * 3600;

/** Build a token exactly as given — no implied claims. */
function makeRawToken(
  claims: JwtClaims,
  options: { secret?: string; header?: unknown } = {},
): string {
  const header = b64(options.header ?? { alg: "HS256", typ: "JWT" });
  const payload = b64(claims);
  return `${header}.${payload}.${sign(header, payload, options.secret ?? SECRET)}`;
}

/** Build a token the same way the Telegram bot does, expiry included. */
function makeToken(claims: JwtClaims, options: { secret?: string; header?: unknown } = {}): string {
  return makeRawToken({ iat: now, exp: now + SIX_HOURS, ...claims }, options);
}

describe("verifyHs256Jwt — happy path", () => {
  it("accepts a correctly signed token", () => {
    const result = verifyHs256Jwt(makeToken({ sub: "tg:1" }), SECRET);
    expect(result.valid).toBe(true);
  });

  it("returns the payload claims on success", () => {
    const result = verifyHs256Jwt(makeToken({ sub: "tg:42", plan: "free" }), SECRET);
    expect(result).toMatchObject({ valid: true, payload: { sub: "tg:42", plan: "free" } });
  });

  it("passes extended wishtunnel claims through untouched", () => {
    const jti = randomUUID();
    const claims: JwtClaims = {
      iss: "wishtunnel-auth",
      aud: "wishtunnel-server",
      sub: "tg:99:tester",
      jti,
      iat: now,
      nbf: now,
      exp: now + 3600,
      ver: 2,
      provider: "telegram",
      username: "tester",
      name: "Test User",
      plan: "free",
      scope: "tunnel:http tunnel:tcp",
    };
    const result = verifyHs256Jwt(makeToken(claims), SECRET);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.payload).toEqual(claims);
      expect(result.payload.jti).toBe(jti);
      expect(result.payload.scope).toContain("tunnel:http");
    }
  });

  it("accepts a token with no time claims at all when expiry is not required", () => {
    const token = makeRawToken({ sub: "x" });
    expect(verifyHs256Jwt(token, SECRET, { requireExpiry: false }).valid).toBe(true);
  });

  it("accepts a token whose exp is far in the future", () => {
    expect(verifyHs256Jwt(makeToken({ exp: now + 90 * 86_400 }), SECRET).valid).toBe(true);
  });
});

describe("verifyHs256Jwt — structure and signature", () => {
  it("rejects a token with two segments", () => {
    expect(verifyHs256Jwt("aaa.bbb", SECRET)).toEqual({
      valid: false,
      reason: "malformed token",
    });
  });

  it("rejects a token with four segments", () => {
    expect(verifyHs256Jwt("a.b.c.d", SECRET)).toEqual({
      valid: false,
      reason: "malformed token",
    });
  });

  it("rejects an empty string", () => {
    expect(verifyHs256Jwt("", SECRET).valid).toBe(false);
  });

  it("rejects segments that are not base64url", () => {
    const token = makeToken({ sub: "x" });
    const [h, , s] = token.split(".") as [string, string, string];
    expect(verifyHs256Jwt(`${h}.!!invalid!!.${s}`, SECRET)).toEqual({
      valid: false,
      reason: "invalid base64url encoding",
    });
  });

  it("rejects a header that is not JSON", () => {
    const headerB64 = Buffer.from("not json").toString("base64url");
    const payloadB64 = b64({ sub: "x" });
    const token = `${headerB64}.${payloadB64}.${sign(headerB64, payloadB64)}`;
    expect(verifyHs256Jwt(token, SECRET)).toEqual({
      valid: false,
      reason: "invalid JSON in token",
    });
  });

  it("rejects alg:none tokens", () => {
    const result = verifyHs256Jwt(makeToken({ sub: "x" }, { header: { alg: "none" } }), SECRET);
    expect(result).toEqual({ valid: false, reason: "unsupported algorithm" });
  });

  it("rejects alg:HS512 tokens", () => {
    const result = verifyHs256Jwt(
      makeToken({ sub: "x" }, { header: { alg: "HS512", typ: "JWT" } }),
      SECRET,
    );
    expect(result).toEqual({ valid: false, reason: "unsupported algorithm" });
  });

  it("rejects a non-object payload", () => {
    const headerB64 = b64({ alg: "HS256", typ: "JWT" });
    const payloadB64 = b64([1, 2, 3]);
    const token = `${headerB64}.${payloadB64}.${sign(headerB64, payloadB64)}`;
    expect(verifyHs256Jwt(token, SECRET)).toEqual({ valid: false, reason: "invalid payload" });
  });

  it("rejects a token signed with a different secret", () => {
    const token = makeToken({ sub: "x" }, { secret: "another-secret-16-chars-long" });
    expect(verifyHs256Jwt(token, SECRET)).toEqual({
      valid: false,
      reason: "signature mismatch",
    });
  });

  it("rejects a token whose payload was tampered with", () => {
    const token = makeToken({ sub: "tg:1", plan: "free" });
    const [h, , s] = token.split(".") as [string, string, string];
    const forged = `${h}.${b64({ sub: "tg:1", plan: "enterprise" })}.${s}`;
    expect(verifyHs256Jwt(forged, SECRET)).toEqual({
      valid: false,
      reason: "signature mismatch",
    });
  });

  it("rejects a truncated signature", () => {
    const token = makeToken({ sub: "x" });
    expect(verifyHs256Jwt(token.slice(0, -6), SECRET)).toEqual({
      valid: false,
      reason: "signature mismatch",
    });
  });
});

describe("verifyHs256Jwt — time window", () => {
  it("rejects an expired token", () => {
    const result = verifyHs256Jwt(makeToken({ exp: now - 3600 }), SECRET);
    expect(result).toEqual({ valid: false, reason: "token expired" });
  });

  it("accepts a token expired within the clock tolerance", () => {
    const result = verifyHs256Jwt(makeToken({ exp: now - 10 }), SECRET, {
      clockToleranceSec: 30,
    });
    expect(result.valid).toBe(true);
  });

  it("rejects a token expired beyond the clock tolerance", () => {
    const result = verifyHs256Jwt(makeToken({ exp: now - 31 }), SECRET, {
      clockToleranceSec: 30,
    });
    expect(result.valid).toBe(false);
  });

  it("rejects a not-yet-valid token", () => {
    const result = verifyHs256Jwt(makeToken({ nbf: now + 3600 }), SECRET);
    expect(result).toEqual({ valid: false, reason: "token not yet valid" });
  });

  it("accepts nbf slightly in the future within tolerance", () => {
    const result = verifyHs256Jwt(makeToken({ nbf: now + 10 }), SECRET, {
      clockToleranceSec: 30,
    });
    expect(result.valid).toBe(true);
  });

  it("honors an injected clock", () => {
    const exp = 1_000_000;
    const token = makeToken({ exp });
    expect(
      verifyHs256Jwt(token, SECRET, { now: () => (exp - 100) * 1000, clockToleranceSec: 0 })
        .valid,
    ).toBe(true);
    expect(
      verifyHs256Jwt(token, SECRET, { now: () => (exp + 100) * 1000, clockToleranceSec: 0 })
        .valid,
    ).toBe(false);
  });
});

describe("verifyHs256Jwt — expiry is mandatory", () => {
  it("rejects a token with no exp claim by default", () => {
    expect(verifyHs256Jwt(makeRawToken({ sub: "tg:1" }), SECRET)).toEqual({
      valid: false,
      reason: "token has no expiry",
    });
  });

  it("rejects an exp that is not a number", () => {
    const token = makeRawToken({ sub: "tg:1", exp: "later" } as unknown as JwtClaims);
    expect(verifyHs256Jwt(token, SECRET).valid).toBe(false);
  });

  it("accepts a bot token carrying the usual ~6h expiry", () => {
    const token = makeToken({ sub: "tg:1", iat: now, exp: now + SIX_HOURS });
    expect(verifyHs256Jwt(token, SECRET).valid).toBe(true);
  });

  it("checks the signature before complaining about a missing expiry", () => {
    const token = makeRawToken({ sub: "x" }, { secret: "another-secret-16-chars-long" });
    expect(verifyHs256Jwt(token, SECRET)).toEqual({
      valid: false,
      reason: "signature mismatch",
    });
  });

  it("rejects a token whose lifetime exceeds the configured maximum", () => {
    const token = makeToken({ iat: now, exp: now + 24 * 3600 });
    expect(verifyHs256Jwt(token, SECRET, { maxLifetimeSec: SIX_HOURS })).toEqual({
      valid: false,
      reason: "token lifetime too long",
    });
  });

  it("accepts a token exactly at the maximum lifetime", () => {
    const token = makeToken({ iat: now, exp: now + SIX_HOURS });
    expect(verifyHs256Jwt(token, SECRET, { maxLifetimeSec: SIX_HOURS }).valid).toBe(true);
  });

  it("measures lifetime from verification time when iat is absent", () => {
    const token = makeRawToken({ exp: now + 24 * 3600 });
    expect(verifyHs256Jwt(token, SECRET, { maxLifetimeSec: SIX_HOURS }).valid).toBe(false);
    expect(verifyHs256Jwt(token, SECRET, { maxLifetimeSec: 48 * 3600 }).valid).toBe(true);
  });

  it("ignores lifetime entirely when no maximum is configured", () => {
    expect(verifyHs256Jwt(makeToken({ iat: now, exp: now + 365 * 86_400 }), SECRET).valid).toBe(
      true,
    );
  });
});

describe("millisUntilExpiry", () => {
  it("returns the remaining window including clock tolerance", () => {
    const nowMs = 1_700_000_000_000;
    const claims: JwtClaims = { exp: nowMs / 1000 + 3600 };
    expect(millisUntilExpiry(claims, { now: () => nowMs, clockToleranceSec: 30 })).toBe(
      3_630_000,
    );
  });

  it("returns undefined without an exp claim", () => {
    expect(millisUntilExpiry({ sub: "x" })).toBeUndefined();
  });

  it("clamps an already-expired token to zero", () => {
    const nowMs = 1_700_000_000_000;
    expect(millisUntilExpiry({ exp: nowMs / 1000 - 86_400 }, { now: () => nowMs })).toBe(0);
  });
});

describe("verifyHs256Jwt — issuer and audience", () => {
  it("enforces the issuer when configured", () => {
    const token = makeToken({ iss: "wishtunnel-auth" });
    expect(verifyHs256Jwt(token, SECRET, { issuer: "wishtunnel-auth" }).valid).toBe(true);
    expect(verifyHs256Jwt(token, SECRET, { issuer: "someone-else" })).toEqual({
      valid: false,
      reason: "issuer mismatch",
    });
  });

  it("rejects a missing iss claim when the issuer is required", () => {
    const token = makeToken({ sub: "x" });
    expect(verifyHs256Jwt(token, SECRET, { issuer: "wishtunnel-auth" }).valid).toBe(false);
  });

  it("ignores iss when no issuer is configured", () => {
    expect(verifyHs256Jwt(makeToken({ iss: "anything" }), SECRET).valid).toBe(true);
  });

  it("enforces a string audience when configured", () => {
    const token = makeToken({ aud: "wishtunnel-server" });
    expect(verifyHs256Jwt(token, SECRET, { audience: "wishtunnel-server" }).valid).toBe(true);
    expect(verifyHs256Jwt(token, SECRET, { audience: "other" })).toEqual({
      valid: false,
      reason: "audience mismatch",
    });
  });

  it("accepts an audience array that includes the expected value", () => {
    const token = makeToken({ aud: ["billing", "wishtunnel-server"] });
    expect(verifyHs256Jwt(token, SECRET, { audience: "wishtunnel-server" }).valid).toBe(true);
  });

  it("rejects a missing aud claim when the audience is required", () => {
    expect(verifyHs256Jwt(makeToken({ sub: "x" }), SECRET, { audience: "a" }).valid).toBe(false);
  });
});
