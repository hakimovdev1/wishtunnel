import { describe, expect, it } from "vitest";
import { formatDuration, inspectToken } from "../src/token";

const NOW = 1_700_000_000_000;
const nowSec = NOW / 1000;

const b64 = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** Signature contents are irrelevant here — the CLI only reads the payload. */
function makeToken(claims: Record<string, unknown>): string {
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}.c2ln`;
}

describe("inspectToken", () => {
  it("reports the remaining lifetime of a fresh 6h token", () => {
    const status = inspectToken(makeToken({ exp: nowSec + 6 * 3600 }), { now: NOW });
    expect(status).toEqual({
      expiresAtMs: (nowSec + 6 * 3600) * 1000,
      remainingMs: 6 * 3600 * 1000,
      expired: false,
    });
  });

  it("flags an expired token", () => {
    const status = inspectToken(makeToken({ exp: nowSec - 60 }), { now: NOW });
    expect(status?.expired).toBe(true);
    expect(status?.remainingMs).toBe(0);
  });

  it("flags a token inside the refresh margin as spent", () => {
    const status = inspectToken(makeToken({ exp: nowSec + 30 }), { now: NOW });
    expect(status?.expired).toBe(true);
  });

  it("keeps a token just outside the refresh margin", () => {
    const status = inspectToken(makeToken({ exp: nowSec + 120 }), { now: NOW });
    expect(status?.expired).toBe(false);
  });

  it("honors a custom margin", () => {
    const token = makeToken({ exp: nowSec + 600 });
    expect(inspectToken(token, { now: NOW, marginMs: 900_000 })?.expired).toBe(true);
    expect(inspectToken(token, { now: NOW, marginMs: 0 })?.expired).toBe(false);
  });

  it("returns undefined for a token without exp", () => {
    expect(inspectToken(makeToken({ sub: "tg:1" }), { now: NOW })).toBeUndefined();
  });

  it("returns undefined for a non-numeric exp", () => {
    expect(inspectToken(makeToken({ exp: "soon" }), { now: NOW })).toBeUndefined();
  });

  it("returns undefined for values that are not JWTs", () => {
    expect(inspectToken("not-a-jwt")).toBeUndefined();
    expect(inspectToken("")).toBeUndefined();
    expect(inspectToken("a.b.c.d")).toBeUndefined();
    expect(inspectToken("aaa.!!not-base64!!.ccc")).toBeUndefined();
    expect(inspectToken(`${b64({})}.${b64([1, 2])}.sig`)).toBeUndefined();
  });
});

describe("formatDuration", () => {
  it("formats hours and minutes", () => {
    expect(formatDuration(5 * 3600_000 + 58 * 60_000)).toBe("5h 58m");
  });

  it("formats minutes alone", () => {
    expect(formatDuration(12 * 60_000)).toBe("12m");
  });

  it("formats seconds alone", () => {
    expect(formatDuration(40_000)).toBe("40s");
  });

  it("never goes negative", () => {
    expect(formatDuration(-5_000)).toBe("0s");
  });
});
