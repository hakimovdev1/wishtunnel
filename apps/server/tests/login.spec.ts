import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { signIn, renewToken, type LoginPrompt } from "../../cli/src/login";
import { confirmationCode } from "../src/login";
import { DOMAIN, makeClient, signToken, startLocal, startServer, visit } from "./helpers";

const SECRET = "login-secret-at-least-16";
const ALI = { sub: "tg:7:ali", provider: "telegram", provider_id: "7", name: "Ali", plan: "free" };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(config: Parameters<typeof startServer>[0] = {}) {
  const { server, port } = await startServer({
    jwtSecret: SECRET,
    loginBotUrl: "https://t.me/test_bot",
    shutdownGraceMs: 100,
    ...config,
  });
  cleanups.push(() => server.close());
  const base = `http://127.0.0.1:${port}/_tunnel/login`;
  const post = async (action: string, body: unknown = {}) => {
    const res = await fetch(base + action, { method: "POST", body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const grant = (code: unknown, claims: Record<string, unknown> = {}, secret = SECRET): string => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    return signToken(secret, {
      aud: "wishtunnel-login",
      use: "login",
      approved: true,
      code,
      exp,
      ...ALI,
      ...claims,
    });
  };
  const begin = async () => {
    const { body } = await post("");
    return { deviceCode: body.deviceCode, linkCode: String(body.url).split("login_")[1] };
  };
  const signedIn = async (claims: Record<string, unknown> = {}) => {
    const { deviceCode, linkCode } = await begin();
    await post("/approve", { grant: grant(linkCode, claims) });
    return (await post("/token", { deviceCode })).body as { token: string; refreshToken: string };
  };
  const connect = async (options: Partial<Parameters<typeof makeClient>[1]>) => {
    const made = makeClient(port, { localPort: 1, ...options });
    cleanups.push(() => made.client.stop());
    const connected = made.next("connected");
    connected.catch(() => {});
    const failed = made.next("error");
    failed.catch(() => {});
    made.client.start();
    const info = await Promise.race([connected, failed.then((err) => Promise.reject(err))]);
    return { ...made, subdomain: info.subdomain };
  };
  return { server, port, post, grant, begin, signedIn, connect, ws: `ws://127.0.0.1:${port}/_tunnel` };
}

describe("sign-in", () => {
  it("gives the CLI tokens once the user agrees in the bot", async () => {
    const { ws, post, grant, connect } = await setup();
    const result = await signIn(
      ws,
      ({ url, confirmationCode: shown }: LoginPrompt) => {
        const linkCode = url.split("login_")[1] as string;
        expect(shown).toBe(confirmationCode(linkCode));
        void post("/approve", { grant: grant(linkCode) });
      },
      { pollIntervalMs: 20 },
    );
    if (result.kind !== "signed-in") throw new Error(result.kind);
    const { token, refreshToken } = result.credentials;
    await connect({ token });
    await connect({ token: await renewToken(ws, refreshToken) });
  });

  // The bot computes the same code on its own; its tests pin the same value.
  it("derives the confirmation code the bot shows", () => {
    expect(confirmationCode("AAAAAAAAAAAAAAAAAAAAAA")).toMatchInlineSnapshot(`"R8C-RHW"`);
  });

  it("tells the CLI when the user declines", async () => {
    const { ws, post, grant } = await setup();
    const result = await signIn(
      ws,
      ({ url }) => void post("/approve", { grant: grant(url.split("login_")[1], { approved: false }) }),
      { pollIntervalMs: 20 },
    );
    expect(result.kind).toBe("denied");
  });

  it("hands tokens out once, and only for the secret device code", async () => {
    const { post, grant, begin } = await setup();
    const { deviceCode, linkCode } = await begin();
    expect((await post("/token", { deviceCode })).status).toBe(202);
    expect((await post("/approve", { grant: grant(linkCode) })).status).toBe(200);
    expect((await post("/approve", { grant: grant(linkCode, { provider_id: "8" }) })).status).toBe(404);
    expect((await post("/token", { deviceCode: linkCode })).status).toBe(410);
    expect((await post("/token", { deviceCode })).status).toBe(200);
    expect((await post("/token", { deviceCode })).status).toBe(410);
  });

  it.each([
    ["signed with another secret", {}, "another-secret-16-chars"],
    ["meant for something else", { use: "access" }, SECRET],
    ["with another audience", { aud: "wishtunnel-server" }, SECRET],
    ["that lives too long", { exp: Math.floor(Date.now() / 1000) + 86_400 }, SECRET],
    ["of a VIP that lives too long", { plan: "vip", exp: Date.now() / 1000 + 86_400 }, SECRET],
  ])("rejects a grant %s", async (_name, claims, secret) => {
    const { post, grant, begin } = await setup();
    const { linkCode } = await begin();
    expect((await post("/approve", { grant: grant(linkCode, claims, secret) })).status).toBe(401);
  });

  it("limits unfinished sign-ins per address and survives junk", async () => {
    const { post } = await setup();
    expect((await post("/token", { deviceCode: 5 })).status).toBe(410);
    expect((await post("/approve", "x".repeat(20_000))).status).toBe(401);
    expect((await post("/refresh", [])).status).toBe(401);
    for (let i = 0; i < 20; i++) expect((await post("")).status).toBe(200);
    expect((await post("")).status).toBe(429);
  });

  it("counts an IPv6 network as one address", async () => {
    const { port } = await setup();
    const start = (ip: string): Promise<number> =>
      fetch(`http://127.0.0.1:${port}/_tunnel/login`, {
        method: "POST",
        headers: { "x-forwarded-for": ip },
      }).then((res) => res.status);
    for (let i = 0; i < 20; i++) await start(`2001:db8:0:1:${i}::1`);
    expect(await start("2001:db8:0:1::5")).toBe(429);
    expect(await start("2001:db8:0:2::5")).toBe(200);
  });

  it("is not needed on an open server", async () => {
    const { ws } = await setup({ jwtSecret: undefined });
    expect(await signIn(ws, () => {})).toEqual({ kind: "not-needed" });
  });

  it("leaves the same path on a tunnel to the tunnel", async () => {
    const { port, signedIn, connect } = await setup();
    const local = await startLocal((req, res) => void res.end(`mine: ${req.url}`));
    cleanups.push(() => local.server.close());
    const { token } = await signedIn();
    await connect({ token, subdomain: "myapp", localPort: local.port });
    const response = await visit(port, "myapp", "/_tunnel/login", { method: "POST" });
    expect(response.body).toBe("mine: /_tunnel/login");
  });
});

describe("tokens", () => {
  it("does not open tunnels with a refresh token or a grant", async () => {
    const { connect, signedIn, grant } = await setup();
    const { refreshToken } = await signedIn();
    await expect(connect({ token: refreshToken })).rejects.toThrow("not an access token");
    await expect(connect({ token: grant("x") })).rejects.toThrow("not an access token");
  });

  it("does not renew with an access token", async () => {
    const { ws, signedIn } = await setup();
    expect(await renewToken(ws, (await signedIn()).token)).toBeUndefined();
  });

  it("renews under a live tunnel without dropping it", async () => {
    // Under the client's renewal margin, and past expiry within the test.
    const { ws, server, signedIn, connect } = await setup({ jwtClockToleranceSec: 0 });
    const { refreshToken } = await signedIn();
    const exp = Math.floor(Date.now() / 1000) + 2;
    let renewals = 0;
    const { events } = await connect({
      token: signToken(SECRET, { ...ALI, exp }),
      renewToken: () => {
        renewals += 1;
        return renewToken(ws, refreshToken);
      },
    });
    await sleep(2_500);
    expect(renewals).toBe(1);
    expect(events.map(([name]) => name)).not.toContain("reconnecting");
    expect(server.manager.tunnelCount).toBe(1);
  });

  it("recovers by itself when the token ran out first", async () => {
    const { ws, signedIn, connect } = await setup({ jwtClockToleranceSec: 0 });
    const { refreshToken } = await signedIn();
    const { events } = await connect({
      token: signToken(SECRET, { ...ALI, iat: 1, exp: 2 }),
      renewToken: () => renewToken(ws, refreshToken),
    });
    expect(events.map(([name]) => name)).not.toContain("error");
  });

  it("stops when the sign-in itself is over", async () => {
    const { connect } = await setup({ jwtClockToleranceSec: 0 });
    const token = signToken(SECRET, { ...ALI, iat: 1, exp: 2 });
    await expect(connect({ token, renewToken: async () => undefined })).rejects.toThrow(
      "token expired",
    );
  });

  it("does not let a live session change accounts", async () => {
    const { server, signedIn, connect } = await setup();
    const { token } = await signedIn();
    const other = (await signedIn({ provider_id: "8" })).token;
    const { client, next } = await connect({ token });
    const failed = next("error");
    (client as unknown as { send(message: object): void }).send({ type: "AUTH", token: other });
    expect((await failed).message).toContain("another account");
    await expect.poll(() => server.manager.tunnelCount).toBe(0);
  });
});

describe("signing out everywhere", () => {
  const signOut = ({ post, grant }: Awaited<ReturnType<typeof setup>>, claims = {}) =>
    post("/logout", { grant: grant(undefined, { use: "logout", ...claims }) });
  /** Token times are whole seconds, and a token from the same second is refused. */
  const nextSecond = (): Promise<void> => sleep(1_050);

  it("ends open tunnels and every token, and allows a new sign-in", async () => {
    const ctx = await setup();
    const { token, refreshToken } = await ctx.signedIn();
    const other = await ctx.signedIn({ provider_id: "8" });
    const mine = await ctx.connect({ token, renewToken: () => renewToken(ctx.ws, refreshToken) });
    await ctx.connect({ token: other.token });
    const closed = mine.next("error");

    expect((await signOut(ctx)).status).toBe(200);
    expect((await closed).message).toContain("you signed out in Telegram");
    expect(ctx.server.manager.tunnelCount).toBe(1);
    expect(await renewToken(ctx.ws, refreshToken)).toBeUndefined();
    await expect(ctx.connect({ token })).rejects.toThrow("you signed out in Telegram");
    expect(await renewToken(ctx.ws, other.refreshToken)).toBeDefined();

    await nextSecond();
    const again = await ctx.connect({ token: (await ctx.signedIn()).token });
    expect(again.subdomain).toBe(mine.subdomain);
  });

  it("allows a new sign-in even if the bot's clock runs ahead", async () => {
    const ctx = await setup();
    const iat = Math.floor(Date.now() / 1000) + 20;
    const ahead = { iat, exp: iat + 60 };
    const old = await ctx.signedIn();
    expect((await signOut(ctx, ahead)).status).toBe(200);
    const fresh = await ctx.signedIn({ iat: iat + 1, exp: iat + 61 });
    await ctx.connect({ token: fresh.token });
    expect(await renewToken(ctx.ws, fresh.refreshToken)).toBeDefined();
    expect(await renewToken(ctx.ws, old.refreshToken)).toBeUndefined();

    const wrong = { iat: iat + 86_400, exp: iat + 86_460 };
    expect((await signOut(ctx, wrong)).status).toBe(401);
  });

  it("voids an approval that was sent before it", async () => {
    const ctx = await setup();
    const { linkCode } = await ctx.begin();
    const late = ctx.grant(linkCode);
    await signOut(ctx);
    expect((await ctx.post("/approve", { grant: late })).status).toBe(401);
  });

  it("also drops a sign-in that was approved but not collected", async () => {
    const ctx = await setup();
    const { deviceCode, linkCode } = await ctx.begin();
    await ctx.post("/approve", { grant: ctx.grant(linkCode) });
    await signOut(ctx);
    expect((await ctx.post("/token", { deviceCode })).status).toBe(410);
  });

  it("is remembered after a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wishtunnel-"));
    cleanups.push(() => rm(dir, { recursive: true }));
    const revocationsFile = join(dir, "new", "revocations.json");
    const before = await setup({ revocationsFile });
    const { token, refreshToken } = await before.signedIn();
    expect((await signOut(before)).status).toBe(200);
    await before.server.close();

    const after = await setup({ revocationsFile });
    await expect(after.connect({ token })).rejects.toThrow("signed out");
    expect(await renewToken(after.ws, refreshToken)).toBeUndefined();

    await writeFile(revocationsFile, "{");
    await expect(setup({ revocationsFile })).rejects.toThrow();
  });

  it("says so when it cannot be saved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wishtunnel-"));
    cleanups.push(() => rm(dir, { recursive: true }));
    const ctx = await setup({ revocationsFile: join(dir, "missing", "revocations.json") });
    await rm(join(dir, "missing"), { recursive: true });
    await writeFile(join(dir, "missing"), "");
    const { token } = await ctx.signedIn();
    expect((await signOut(ctx)).status).toBe(500);
    await expect(ctx.connect({ token })).rejects.toThrow("signed out");
  });

  it.each([
    ["a sign-in grant", { use: "login" }],
    ["an access token", { use: "access", aud: "wishtunnel-server" }],
    ["nobody in particular", { provider_id: undefined, sub: undefined }],
  ])("is not done for %s", async (_name, claims) => {
    expect((await signOut(await setup(), claims)).status).toBe(401);
  });

  it("cannot be used to sign in", async () => {
    const { post, grant, begin } = await setup();
    const { linkCode } = await begin();
    expect((await post("/approve", { grant: grant(linkCode, { use: "logout" }) })).status).toBe(401);
  });
});

describe("accounts", () => {
  it("get the same address every time, even after a rename", async () => {
    const { signedIn, connect } = await setup();
    const first = await connect({ token: (await signedIn()).token });
    await first.client.stop();
    const renamed = await signedIn({ sub: "tg:7:new_name" });
    const again = await connect({ token: renamed.token });
    expect(again.subdomain).toBe(first.subdomain);
    const second = await connect({ token: renamed.token });
    expect(second.subdomain).not.toBe(first.subdomain);
    const stranger = await connect({ token: (await signedIn({ provider_id: "8" })).token });
    expect([first.subdomain, second.subdomain]).not.toContain(stranger.subdomain);
  });

  it("cannot take somebody else's permanent address while they are away", async () => {
    const { signedIn, connect } = await setup();
    const owner = await connect({ token: (await signedIn()).token });
    await owner.client.stop();
    const thief = (await signedIn({ provider_id: "8" })).token;
    await expect(connect({ token: thief, subdomain: owner.subdomain })).rejects.toThrow(
      "belongs to another account",
    );
    const back = await connect({ token: (await signedIn()).token, subdomain: owner.subdomain });
    expect(back.subdomain).toBe(owner.subdomain);
  });

  it.each([
    ["free", 2],
    ["vip", 3],
  ])("on the %s plan may open %i tunnels", async (plan, limit) => {
    const { signedIn, connect } = await setup({ maxTunnelsPerUser: 2, vipMaxTunnelsPerUser: 3 });
    const { token } = await signedIn({ plan });
    const open = [];
    for (let i = 0; i < limit; i++) open.push(await connect({ token }));
    await expect(connect({ token })).rejects.toThrow(`already has ${limit} open`);
    await open[0]?.client.stop();
    await connect({ token });
  });

  it("get random names when the server has no accounts", async () => {
    const { connect } = await setup({ jwtSecret: undefined, maxTunnelsPerUser: 1 });
    const names = [await connect({}), await connect({})].map(({ subdomain }) => subdomain);
    expect(new Set(names).size).toBe(2);
    expect(`${names[0]}.${DOMAIN}`).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{4}\.wt\.test$/);
  });
});
