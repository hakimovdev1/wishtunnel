import { afterEach, describe, expect, it, vi } from "vitest";
import { explainAuthFailure, refreshTokenFor, signIn } from "../src/login";

const SERVER = "wss://tunnel.test/_tunnel";
afterEach(() => vi.unstubAllGlobals());

const jwt = (exp: number): string =>
  `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.x`;

describe("signIn", () => {
  const offer = {
    authRequired: true,
    url: "https://t.me/wishtunnel_bot?start=login_abc",
    deviceCode: "secret",
    confirmationCode: "ABC-DEF",
  };
  const answer = (body: unknown, status = 200): void => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status, json: async () => body }));
  };

  it.each([
    ["an older server", {}, 404],
    ["a link to somewhere else", { ...offer, url: "https://evil.test/?start=x" }, 200],
    ["a shell metacharacter in the link", { ...offer, url: `${offer.url}&calc` }, 200],
    ["escape codes in the code", { ...offer, confirmationCode: "\u001b[2J" }, 200],
  ])("does not prompt for %s", async (_name, body, status) => {
    answer(body, status);
    const onPrompt = vi.fn();
    expect(await signIn(SERVER, onPrompt)).toEqual({ kind: "unsupported" });
    expect(onPrompt).not.toHaveBeenCalled();
  });

  it.each(["wishtunnel_bot", "WishTunnel_Bot"])(
    "refuses a foreign server that shows the official bot (%s)",
    async (bot) => {
      answer({ ...offer, url: `https://t.me/${bot}?start=login_abc` });
      const onPrompt = vi.fn();
      await expect(signIn(SERVER, onPrompt)).rejects.toThrow("another server");
      expect(onPrompt).not.toHaveBeenCalled();
    },
  );

  it("asks the HTTP side of the tunnel server", async () => {
    answer({ authRequired: false });
    await signIn(SERVER, () => {});
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toBe("https://tunnel.test/_tunnel/login");
  });
});

describe("explainAuthFailure", () => {
  const help = "you can get your token from https://t.me/wishtunnel_bot";

  it.each([
    [`registration failed: authentication failed: you signed out in Telegram, ${help}`, "/logout"],
    [`registration failed: authentication failed: token expired, ${help}`, "has expired"],
    [`registration failed: authentication failed: signature mismatch, ${help}`, "(signature mismatch)"],
    [`registration failed: authentication required, ${help}`, "needs you to sign in"],
  ])("explains %j", (message, expected) => {
    const text = explainAuthFailure(message);
    expect(text).toContain(expected);
    expect(text).not.toContain("t.me");
  });

  it.each(["tunnel limit reached", 'subdomain "myapp" is already in use', "connect ECONNREFUSED"])(
    "leaves %j alone",
    (message) => expect(explainAuthFailure(`registration failed: ${message}`)).toBeUndefined(),
  );
});

describe("refreshTokenFor", () => {
  const refreshToken = jwt(Date.now() / 1000 + 3600);

  it("only releases the token to the server that issued it", () => {
    const config = { refreshToken, refreshServer: SERVER };
    expect(refreshTokenFor(config, SERVER)).toBe(refreshToken);
    expect(refreshTokenFor(config, "wss://evil.test/_tunnel")).toBeUndefined();
    expect(refreshTokenFor({ refreshToken }, SERVER)).toBeUndefined();
  });

  it("ignores one that has run out", () => {
    expect(refreshTokenFor({ refreshToken: jwt(1), refreshServer: SERVER }, SERVER)).toBeUndefined();
  });
});
