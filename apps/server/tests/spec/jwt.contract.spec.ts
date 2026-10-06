/**
 * Specification for HS256 token verification.
 *
 * This function is the entire authentication boundary of the platform. Its
 * contract: it returns `valid: true` only for a token that this server's
 * secret actually signed, that is inside its validity window, and that names
 * the expected issuer and audience — and it reaches that verdict without ever
 * throwing, whatever the caller feeds it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import {
  MAX_TIMER_MS,
  millisUntilExpiry,
  scheduleTokenExpiry,
  verifyHs256Jwt,
  type JwtClaims,
  type JwtRejectReason,
  type JwtVerifyResult,
} from "../../src/auth";

const SECRET = "spec-jwt-secret-at-least-16-chars";
const OTHER_SECRET = "a-completely-different-secret-key";
const NOW_SEC = 1_700_000_000;
const now = () => NOW_SEC * 1000;

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

function sign(headerB64: string, payloadB64: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(`${headerB64}.${payloadB64}`).digest("base64url");
}

/** Build a token, defaulting to a well-formed one valid at NOW_SEC. */
function makeToken(
  claims: Record<string, unknown> = {},
  options: { header?: Record<string, unknown>; secret?: string } = {},
): string {
  const header = b64({ alg: "HS256", typ: "JWT", ...options.header });
  const payload = b64({ iat: NOW_SEC, exp: NOW_SEC + 3600, ...claims });
  return `${header}.${payload}.${sign(header, payload, options.secret ?? SECRET)}`;
}

const verify = (token: string, options = {}) =>
  verifyHs256Jwt(token, SECRET, { now, ...options });

/** Narrow a verdict down to its rejection reason; undefined when it was valid. */
function reasonOf(result: JwtVerifyResult): JwtRejectReason | undefined {
  return result.valid ? undefined : result.reason;
}

describe("well-formed tokens", () => {
  it("accepts a token signed with this server's secret", () => {
    expect(verify(makeToken()).valid).toBe(true);
  });

  it("returns the decoded claims", () => {
    const result = verify(makeToken({ sub: "tg:1001", plan: "free" }));
    expect(result).toMatchObject({ valid: true, payload: { sub: "tg:1001", plan: "free" } });
  });

  it("passes unknown claims through untouched", () => {
    const result = verify(makeToken({ provider: "telegram", ver: 2 }));
    expect(result.valid && result.payload.provider).toBe("telegram");
    expect(result.valid && result.payload.ver).toBe(2);
  });

  it("accepts a header carrying extra fields", () => {
    expect(verify(makeToken({}, { header: { kid: "k1" } })).valid).toBe(true);
  });

  it("accepts unicode claim values", () => {
    const result = verify(makeToken({ name: "Расулбек ✓" }));
    expect(result.valid && result.payload.name).toBe("Расулбек ✓");
  });

  it("accepts a long but bounded claim set", () => {
    const claims = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`claim_${i}`, `value_${i}`]),
    );
    expect(verify(makeToken(claims)).valid).toBe(true);
  });
});

describe("signature", () => {
  it("rejects a token signed with a different secret", () => {
    const result = verify(makeToken({}, { secret: OTHER_SECRET }));
    expect(result).toEqual({ valid: false, reason: "signature mismatch" });
  });

  it("rejects a tampered payload", () => {
    const [h, , s] = makeToken({ plan: "free" }).split(".");
    const forged = b64({ iat: NOW_SEC, exp: NOW_SEC + 3600, plan: "enterprise" });
    expect(reasonOf(verify(`${h}.${forged}.${s}`))).toBe("signature mismatch");
  });

  it("rejects a tampered header", () => {
    const [, p, s] = makeToken().split(".");
    const forged = b64({ alg: "HS256", typ: "JWT", kid: "attacker" });
    expect(reasonOf(verify(`${forged}.${p}.${s}`))).toBe("signature mismatch");
  });

  it("rejects an empty signature", () => {
    const [h, p] = makeToken().split(".");
    expect(reasonOf(verify(`${h}.${p}.`))).toBe("signature mismatch");
  });

  it("rejects a truncated signature", () => {
    const [h, p, s] = makeToken().split(".");
    expect(reasonOf(verify(`${h}.${p}.${(s as string).slice(0, 20)}`))).toBe("signature mismatch");
  });

  it("rejects a signature with extra bytes appended", () => {
    const [h, p, s] = makeToken().split(".");
    expect(reasonOf(verify(`${h}.${p}.${s}AAAA`))).toBe("signature mismatch");
  });

  it("rejects a signature that differs in a single bit", () => {
    const [h, p, s] = makeToken().split(".");
    const sig = s as string;
    const flipped = `${sig.slice(0, -1)}${sig.at(-1) === "A" ? "B" : "A"}`;
    expect(reasonOf(verify(`${h}.${p}.${flipped}`))).toBe("signature mismatch");
  });

  it("rejects a token signed with the empty secret", () => {
    const header = b64({ alg: "HS256" });
    const payload = b64({ exp: NOW_SEC + 60 });
    expect(
      verifyHs256Jwt(`${header}.${payload}.${sign(header, payload, "")}`, SECRET, { now }).valid,
    ).toBe(false);
  });

  // A verifier that re-encoded the segments before hashing would accept
  // tokens whose base64 was rewritten; the signature covers the bytes as sent.
  it("verifies over the segments exactly as received", () => {
    const token = makeToken();
    const [h, p, s] = token.split(".");
    const padded = `${p}=`;
    expect(verify(`${h}.${padded}.${s}`).valid).toBe(false);
  });

  // Reporting "expired" for a badly signed expired token would confirm claim
  // contents to an attacker who cannot forge signatures.
  it("checks the signature before it looks at any claim", () => {
    const header = b64({ alg: "HS256" });
    const payload = b64({ exp: NOW_SEC - 10_000, iss: "wrong" });
    const badSig = sign(header, payload, OTHER_SECRET);
    expect(reasonOf(verify(`${header}.${payload}.${badSig}`, { issuer: "right" }))).toBe(
      "signature mismatch",
    );
  });
});

describe("algorithm confusion", () => {
  it.each([
    ["none", "none"],
    ["lowercase hs256", "hs256"],
    ["HS384", "HS384"],
    ["HS512", "HS512"],
    ["RS256", "RS256"],
    ["ES256", "ES256"],
    ["PS256", "PS256"],
    ["padded HS256", " HS256"],
  ])("rejects the %s algorithm", (_label, alg) => {
    const header = b64({ alg, typ: "JWT" });
    const payload = b64({ exp: NOW_SEC + 60 });
    const token = `${header}.${payload}.${sign(header, payload)}`;
    expect(reasonOf(verify(token))).toBe("unsupported algorithm");
  });

  it("rejects an unsigned `alg: none` token with an empty signature", () => {
    const header = b64({ alg: "none", typ: "JWT" });
    const payload = b64({ exp: NOW_SEC + 60, sub: "admin" });
    expect(verify(`${header}.${payload}.`).valid).toBe(false);
  });

  it("rejects a header with no alg at all", () => {
    const header = b64({ typ: "JWT" });
    const payload = b64({ exp: NOW_SEC + 60 });
    expect(reasonOf(verify(`${header}.${payload}.${sign(header, payload)}`))).toBe(
      "unsupported algorithm",
    );
  });

  it.each([["an array", ["HS256"]], ["an object", { alg: "HS256" }], ["a number", 256], ["null", null]])(
    "rejects an alg that is %s",
    (_label, alg) => {
      const header = b64({ alg });
      const payload = b64({ exp: NOW_SEC + 60 });
      expect(verify(`${header}.${payload}.${sign(header, payload)}`).valid).toBe(false);
    },
  );

  it("rejects a header that is a JSON array", () => {
    const header = Buffer.from(JSON.stringify(["HS256"])).toString("base64url");
    const payload = b64({ exp: NOW_SEC + 60 });
    expect(verify(`${header}.${payload}.${sign(header, payload)}`).valid).toBe(false);
  });

  it("rejects a header that is JSON null", () => {
    const header = Buffer.from("null").toString("base64url");
    const payload = b64({ exp: NOW_SEC + 60 });
    expect(verify(`${header}.${payload}.${sign(header, payload)}`).valid).toBe(false);
  });
});

describe("structure", () => {
  it.each([
    ["an empty string", ""],
    ["a single segment", "abc"],
    ["two segments", "abc.def"],
    ["four segments", "a.b.c.d"],
    ["only dots", ".."],
    ["a leading dot", ".a.b"],
    ["a bare dot", "."],
    ["whitespace", "   "],
    ["a JSON blob", '{"alg":"HS256"}'],
  ])("rejects %s as malformed", (_label, token) => {
    const result = verifyHs256Jwt(token, SECRET, { now });
    expect(result.valid).toBe(false);
  });

  it.each([
    ["standard base64 +", "a+b"],
    ["standard base64 /", "a/b"],
    ["padding =", "abc="],
    ["a space", "a b"],
    ["a newline", "a\nb"],
    ["unicode", "aüb"],
  ])("rejects %s in a segment as invalid base64url", (_label, segment) => {
    const payload = b64({ exp: NOW_SEC + 60 });
    expect(reasonOf(verifyHs256Jwt(`${segment}.${payload}.sig`, SECRET, { now }))).toBe(
      "invalid base64url encoding",
    );
  });

  it("rejects a header segment that is not JSON", () => {
    const header = Buffer.from("not-json").toString("base64url");
    const payload = b64({ exp: NOW_SEC + 60 });
    expect(reasonOf(verifyHs256Jwt(`${header}.${payload}.sig`, SECRET, { now }))).toBe(
      "invalid JSON in token",
    );
  });

  it("rejects a payload segment that is not JSON", () => {
    const header = b64({ alg: "HS256" });
    const payload = Buffer.from("{oops").toString("base64url");
    expect(reasonOf(verifyHs256Jwt(`${header}.${payload}.sig`, SECRET, { now }))).toBe(
      "invalid JSON in token",
    );
  });

  it.each([
    ["an array", "[1,2,3]"],
    ["a string", '"admin"'],
    ["a number", "42"],
    ["null", "null"],
    ["true", "true"],
  ])("rejects a payload that is %s", (_label, json) => {
    const header = b64({ alg: "HS256" });
    const payload = Buffer.from(json).toString("base64url");
    const token = `${header}.${payload}.${sign(header, payload)}`;
    expect(verify(token).valid).toBe(false);
  });
});

describe("expiry", () => {
  it("rejects a token with no exp by default", () => {
    const header = b64({ alg: "HS256" });
    const payload = b64({ sub: "x" });
    expect(reasonOf(verify(`${header}.${payload}.${sign(header, payload)}`))).toBe(
      "token has no expiry",
    );
  });

  it("accepts a token with no exp only when expiry is explicitly optional", () => {
    const header = b64({ alg: "HS256" });
    const payload = b64({ sub: "x" });
    const token = `${header}.${payload}.${sign(header, payload)}`;
    expect(verify(token, { requireExpiry: false }).valid).toBe(true);
  });

  it("accepts a token well inside its window", () => {
    expect(verify(makeToken({ exp: NOW_SEC + 600 })).valid).toBe(true);
  });

  it("rejects a token long past its expiry", () => {
    expect(reasonOf(verify(makeToken({ exp: NOW_SEC - 10_000 })))).toBe("token expired");
  });

  it("accepts a token just inside the clock tolerance", () => {
    expect(verify(makeToken({ exp: NOW_SEC - 29 })).valid).toBe(true);
  });

  it("rejects a token just outside the clock tolerance", () => {
    expect(reasonOf(verify(makeToken({ exp: NOW_SEC - 31 })))).toBe("token expired");
  });

  it("honors a zero clock tolerance", () => {
    expect(reasonOf(verify(makeToken({ exp: NOW_SEC - 1 }), { clockToleranceSec: 0 }))).toBe(
      "token expired",
    );
  });

  it("honors a generous clock tolerance", () => {
    expect(verify(makeToken({ exp: NOW_SEC - 500 }), { clockToleranceSec: 600 }).valid).toBe(true);
  });

  it.each([["a string", "9999999999"], ["null", null], ["an object", {}], ["an array", []]])(
    "treats an exp that is %s as no expiry at all",
    (_label, exp) => {
      expect(reasonOf(verify(makeToken({ exp })))).toBe("token has no expiry");
    },
  );

  it("uses the injected clock rather than the wall clock", () => {
    const token = makeToken({ exp: NOW_SEC + 60 });
    const future = () => (NOW_SEC + 100_000) * 1000;
    expect(reasonOf(verifyHs256Jwt(token, SECRET, { now: future }))).toBe("token expired");
  });
});

describe("not-before", () => {
  it("accepts a token whose nbf has passed", () => {
    expect(verify(makeToken({ nbf: NOW_SEC - 100 })).valid).toBe(true);
  });

  it("rejects a token that is not valid yet", () => {
    expect(reasonOf(verify(makeToken({ nbf: NOW_SEC + 600 })))).toBe("token not yet valid");
  });

  it("tolerates a small clock skew on nbf", () => {
    expect(verify(makeToken({ nbf: NOW_SEC + 20 })).valid).toBe(true);
  });

  it("rejects an nbf beyond the tolerance", () => {
    expect(reasonOf(verify(makeToken({ nbf: NOW_SEC + 31 })))).toBe("token not yet valid");
  });

  it("ignores a non-numeric nbf", () => {
    expect(verify(makeToken({ nbf: "later" })).valid).toBe(true);
  });
});

describe("lifetime cap", () => {
  it("accepts a token inside the maximum lifetime", () => {
    expect(
      verify(makeToken({ iat: NOW_SEC, exp: NOW_SEC + 3600 }), { maxLifetimeSec: 21_600 }).valid,
    ).toBe(true);
  });

  it("rejects a token minted with an excessive lifetime", () => {
    expect(
      reasonOf(
        verify(makeToken({ iat: NOW_SEC, exp: NOW_SEC + 86_400 }), { maxLifetimeSec: 21_600 }),
      ),
    ).toBe("token lifetime too long");
  });

  it("accepts a lifetime exactly at the cap", () => {
    expect(
      verify(makeToken({ iat: NOW_SEC, exp: NOW_SEC + 21_600 }), { maxLifetimeSec: 21_600 }).valid,
    ).toBe(true);
  });

  it("measures a token with no iat from verification time", () => {
    const header = b64({ alg: "HS256" });
    const payload = b64({ exp: NOW_SEC + 86_400 });
    const token = `${header}.${payload}.${sign(header, payload)}`;
    expect(reasonOf(verify(token, { maxLifetimeSec: 3600 }))).toBe("token lifetime too long");
  });

  it("imposes no cap when none is configured", () => {
    expect(verify(makeToken({ iat: NOW_SEC, exp: NOW_SEC + 10 * 365 * 86_400 })).valid).toBe(true);
  });

  // A backdated iat is how an issuer would try to smuggle a long-lived token
  // past the cap; it must not help.
  it("rejects a backdated token whose window is still too wide", () => {
    expect(
      reasonOf(
        verify(makeToken({ iat: NOW_SEC - 100_000, exp: NOW_SEC + 100_000 }), {
          maxLifetimeSec: 21_600,
        }),
      ),
    ).toBe("token lifetime too long");
  });
});

describe("vip lifetime cap", () => {
  const SIXTY_DAYS = 60 * 24 * 60 * 60;

  it("rejects a 60-day token under the ordinary cap", () => {
    expect(
      reasonOf(
        verify(makeToken({ iat: NOW_SEC, exp: NOW_SEC + SIXTY_DAYS }), { maxLifetimeSec: 21_600 }),
      ),
    ).toBe("token lifetime too long");
  });

  it("accepts the same 60-day token for a vip plan once a vip cap is configured", () => {
    expect(
      verify(makeToken({ plan: "vip", iat: NOW_SEC, exp: NOW_SEC + SIXTY_DAYS }), {
        maxLifetimeSec: 21_600,
        vipMaxLifetimeSec: SIXTY_DAYS,
      }).valid,
    ).toBe(true);
  });

  it("still rejects a non-vip token of the same length", () => {
    expect(
      reasonOf(
        verify(makeToken({ iat: NOW_SEC, exp: NOW_SEC + SIXTY_DAYS }), {
          maxLifetimeSec: 21_600,
          vipMaxLifetimeSec: SIXTY_DAYS,
        }),
      ),
    ).toBe("token lifetime too long");
  });

  it("rejects a vip token that exceeds even the vip cap", () => {
    expect(
      reasonOf(
        verify(makeToken({ plan: "vip", iat: NOW_SEC, exp: NOW_SEC + SIXTY_DAYS + 3_600 }), {
          maxLifetimeSec: 21_600,
          vipMaxLifetimeSec: SIXTY_DAYS,
        }),
      ),
    ).toBe("token lifetime too long");
  });

  it("falls back to the ordinary cap for a vip-plan token when no vip cap is configured", () => {
    expect(
      reasonOf(
        verify(makeToken({ plan: "vip", iat: NOW_SEC, exp: NOW_SEC + SIXTY_DAYS }), {
          maxLifetimeSec: 21_600,
        }),
      ),
    ).toBe("token lifetime too long");
  });

  it("does not grant the vip cap to a plan value that merely contains \"vip\"", () => {
    expect(
      reasonOf(
        verify(makeToken({ plan: "vip-trial", iat: NOW_SEC, exp: NOW_SEC + SIXTY_DAYS }), {
          maxLifetimeSec: 21_600,
          vipMaxLifetimeSec: SIXTY_DAYS,
        }),
      ),
    ).toBe("token lifetime too long");
  });
});

describe("issuer and audience", () => {
  it("accepts a matching issuer", () => {
    expect(verify(makeToken({ iss: "wishtunnel-auth" }), { issuer: "wishtunnel-auth" }).valid).toBe(
      true,
    );
  });

  it("rejects a mismatched issuer", () => {
    expect(reasonOf(verify(makeToken({ iss: "evil" }), { issuer: "wishtunnel-auth" }))).toBe(
      "issuer mismatch",
    );
  });

  it("rejects a missing issuer when one is required", () => {
    expect(reasonOf(verify(makeToken(), { issuer: "wishtunnel-auth" }))).toBe("issuer mismatch");
  });

  it("ignores the issuer when none is configured", () => {
    expect(verify(makeToken({ iss: "anything" })).valid).toBe(true);
  });

  it("accepts a string audience that matches", () => {
    expect(
      verify(makeToken({ aud: "wishtunnel-server" }), { audience: "wishtunnel-server" }).valid,
    ).toBe(true);
  });

  it("accepts an audience array containing the expected value", () => {
    expect(
      verify(makeToken({ aud: ["other", "wishtunnel-server"] }), {
        audience: "wishtunnel-server",
      }).valid,
    ).toBe(true);
  });

  it("rejects an audience array without the expected value", () => {
    expect(
      reasonOf(verify(makeToken({ aud: ["a", "b"] }), { audience: "wishtunnel-server" })),
    ).toBe("audience mismatch");
  });

  it("rejects a missing audience when one is required", () => {
    expect(reasonOf(verify(makeToken(), { audience: "wishtunnel-server" }))).toBe(
      "audience mismatch",
    );
  });

  it("rejects a substring rather than accepting it", () => {
    expect(
      reasonOf(
        verify(makeToken({ aud: "wishtunnel-server-staging" }), { audience: "wishtunnel-server" }),
      ),
    ).toBe("audience mismatch");
  });

  it("rejects a non-string, non-array audience", () => {
    expect(reasonOf(verify(makeToken({ aud: { name: "x" } }), { audience: "x" }))).toBe(
      "audience mismatch",
    );
  });

  it("ignores the audience when none is configured", () => {
    expect(verify(makeToken({ aud: "anything" })).valid).toBe(true);
  });
});

describe("total robustness", () => {
  const hostile = [
    "",
    ".",
    "..",
    "...",
    "\0",
    "a".repeat(100_000),
    `${"a".repeat(50_000)}.${"b".repeat(50_000)}.${"c".repeat(50_000)}`,
    " . . ",
    "eyJhbGciOiJIUzI1NiJ9..",
    "%2e%2e%2f",
    "null.null.null",
    "-.-.-",
    "___.___.___",
    "😀.😀.😀",
  ];

  it.each(hostile)("never throws on the hostile input %j", (token) => {
    expect(() => verifyHs256Jwt(token, SECRET, { now })).not.toThrow();
  });

  it.each(hostile)("always rejects the hostile input %j", (token) => {
    expect(verifyHs256Jwt(token, SECRET, { now }).valid).toBe(false);
  });

  it("never throws with an empty configured secret", () => {
    expect(() => verifyHs256Jwt(makeToken(), "", { now })).not.toThrow();
  });

  it("always produces a machine-readable reason on rejection", () => {
    for (const token of hostile) {
      const result = verifyHs256Jwt(token, SECRET, { now });
      expect(result.valid === false && typeof result.reason === "string").toBe(true);
    }
  });

  it("does not echo the token back in its verdict", () => {
    const result = verifyHs256Jwt("secret-looking.token.value", SECRET, { now });
    expect(JSON.stringify(result)).not.toContain("secret-looking");
  });
});

describe("millisUntilExpiry", () => {
  const claims = (exp?: number): JwtClaims => (exp === undefined ? {} : { exp });

  it("returns undefined for a token with no expiry", () => {
    expect(millisUntilExpiry(claims(), { now })).toBeUndefined();
  });

  it("returns the remaining lifetime in milliseconds", () => {
    expect(millisUntilExpiry(claims(NOW_SEC + 60), { now, clockToleranceSec: 0 })).toBe(60_000);
  });

  it("includes the clock tolerance in the remaining time", () => {
    expect(millisUntilExpiry(claims(NOW_SEC + 60), { now, clockToleranceSec: 30 })).toBe(90_000);
  });

  it("returns 0 for a token that already expired", () => {
    expect(millisUntilExpiry(claims(NOW_SEC - 10_000), { now })).toBe(0);
  });

  it("never returns a negative duration", () => {
    expect(millisUntilExpiry(claims(0), { now })).toBeGreaterThanOrEqual(0);
  });

  it("returns undefined for a non-numeric exp", () => {
    expect(millisUntilExpiry({ exp: "soon" } as unknown as JwtClaims, { now })).toBeUndefined();
  });

  it("uses a 30 second tolerance by default", () => {
    expect(millisUntilExpiry(claims(NOW_SEC), { now })).toBe(30_000);
  });

  it("agrees with the verifier about the moment a token stops being valid", () => {
    const exp = NOW_SEC + 5;
    const token = makeToken({ exp });
    const remaining = millisUntilExpiry({ exp }, { now }) as number;
    const atExpiry = () => now() + remaining;
    expect(verifyHs256Jwt(token, SECRET, { now: atExpiry }).valid).toBe(false);
    const justBefore = () => now() + remaining - 1_000;
    expect(verifyHs256Jwt(token, SECRET, { now: justBefore }).valid).toBe(true);
  });
});

describe("scheduleTokenExpiry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // setTimeout's ~24.8-day ceiling (MAX_TIMER_MS) means a 60-day VIP token's
  // expiry has to be reached over several chained timers, not one.
  it("fires exactly once, at the real expiry, across multiple MAX_TIMER_MS hops", () => {
    const startMs = NOW_SEC * 1000;
    let nowMs = startMs;
    const totalMs = 60 * 24 * 60 * 60 * 1000;
    const exp = NOW_SEC + totalMs / 1000;
    const onExpiry = vi.fn();

    scheduleTokenExpiry({ exp }, onExpiry, { clockToleranceSec: 0, now: () => nowMs });

    let advanced = 0;
    let hops = 0;
    while (advanced + MAX_TIMER_MS < totalMs) {
      nowMs += MAX_TIMER_MS;
      vi.advanceTimersByTime(MAX_TIMER_MS);
      advanced += MAX_TIMER_MS;
      hops += 1;
      expect(onExpiry).not.toHaveBeenCalled();
    }
    expect(hops).toBeGreaterThan(1); // proves this actually exercised chaining

    const remainder = totalMs - advanced;
    nowMs += remainder;
    vi.advanceTimersByTime(remainder);
    expect(onExpiry).toHaveBeenCalledTimes(1);
  });

  it("does not fire once cancelled", () => {
    const startMs = NOW_SEC * 1000;
    let nowMs = startMs;
    const totalMs = 60 * 24 * 60 * 60 * 1000;
    const exp = NOW_SEC + totalMs / 1000;
    const onExpiry = vi.fn();

    const { cancel } = scheduleTokenExpiry({ exp }, onExpiry, {
      clockToleranceSec: 0,
      now: () => nowMs,
    });
    nowMs += MAX_TIMER_MS;
    vi.advanceTimersByTime(MAX_TIMER_MS);
    cancel();
    nowMs += totalMs;
    vi.advanceTimersByTime(totalMs);
    expect(onExpiry).not.toHaveBeenCalled();
  });

  it("does nothing for a token with no expiry", () => {
    const onExpiry = vi.fn();
    scheduleTokenExpiry({}, onExpiry, { now });
    vi.advanceTimersByTime(MAX_TIMER_MS * 3);
    expect(onExpiry).not.toHaveBeenCalled();
  });

  it("fires promptly for an ordinary short-lived token", () => {
    const onExpiry = vi.fn();
    scheduleTokenExpiry({ exp: NOW_SEC + 60 }, onExpiry, { clockToleranceSec: 0, now });
    vi.advanceTimersByTime(59_999);
    expect(onExpiry).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onExpiry).toHaveBeenCalledTimes(1);
  });
});
