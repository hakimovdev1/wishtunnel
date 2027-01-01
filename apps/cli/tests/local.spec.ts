import { describe, expect, it } from "vitest";
import { collectHeaders, describeConnectError, formatHost, rewriteLocation } from "../src/local";

const PUBLIC = "https://demo.example.com";
const local = { host: "127.0.0.1", port: 3000 };

describe("rewriteLocation", () => {
  it.each([
    ["http://127.0.0.1:3000/a?b=1#c", `${PUBLIC}/a?b=1#c`],
    ["http://localhost:3000", PUBLIC],
    ["HTTP://LocalHost:3000/Case", `${PUBLIC}/Case`],
    ["//[::1]:3000/x", `${PUBLIC}/x`],
    ["http://localhost:3000?q=1", `${PUBLIC}?q=1`],
  ])("sends %s to the public URL", (location, expected) => {
    expect(rewriteLocation(location, local, PUBLIC)).toBe(expected);
  });

  it.each([
    "/relative",
    "next",
    "",
    "https://accounts.example.org/login?next=http://127.0.0.1:3000/",
    "http://localhost:4000/other-app",
    "http://localhost/",
    "http://localhost:3000.evil.test/",
    "http://user@localhost:3000/",
    "https://localhost:3000/",
  ])("leaves %j alone", (location) => {
    expect(rewriteLocation(location, local, PUBLIC)).toBe(location);
  });

  it("matches the default port and a custom host", () => {
    const custom = { host: "app.internal", port: 80 };
    expect(rewriteLocation("http://app.internal/x", custom, PUBLIC)).toBe(`${PUBLIC}/x`);
  });
});

describe("local helpers", () => {
  it("brackets IPv6 hosts once", () => {
    expect(formatHost("::1")).toBe("[::1]");
    expect(formatHost("[::1]")).toBe("[::1]");
    expect(formatHost("127.0.0.1")).toBe("127.0.0.1");
  });

  it("keeps repeated headers apart", () => {
    const raw = ["Set-Cookie", "a=1", "X-One", "1", "set-cookie", "b=2", "SET-COOKIE", "c=3"];
    expect(collectHeaders(raw)).toEqual({ "set-cookie": ["a=1", "b=2", "c=3"], "x-one": "1" });
  });

  it("is not confused by a header named __proto__", () => {
    expect(Object.keys(collectHeaders(["__proto__", "x", "a", "b"]))).toContain("a");
  });

  it.each([
    [{ code: "ENOTFOUND" }, "cannot find tunnel.test"],
    [{ code: "ECONNREFUSED" }, "tunnel.test refused"],
    [{ message: "Unexpected server response: 404" }, "not a wishtunnel server"],
    [{ message: "Unexpected server response: 502" }, "HTTP 502"],
    [{ message: "Opening handshake has timed out" }, "did not answer in time"],
  ])("explains %j", (fields, expected) => {
    const err = Object.assign(new Error("raw"), fields);
    expect(describeConnectError(err, "wss://tunnel.test/_tunnel")).toContain(expected);
  });
});
