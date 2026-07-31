import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { buildServer, type WishtunnelServer } from "../src/index";
import { TunnelClient } from "../../cli/src/client";

const SECRET = "e2e-jwt-secret-at-least-16-chars";
const ISSUER = "wishtunnel-auth";
const AUDIENCE = "wishtunnel-server";

const b64 = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** Mirror of the extended v2 token issued by the external Telegram bot. */
function makeBotToken(secret = SECRET, extra: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: "HS256", typ: "JWT" });
  const payload = b64({
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "tg:1001:e2e-tester",
    jti: randomUUID(),
    iat: now,
    nbf: now,
    exp: now + 3600,
    ver: 2,
    provider: "telegram",
    provider_id: "1001",
    username: "e2e-tester",
    name: "E2E Tester",
    plan: "free",
    scope: "tunnel:http tunnel:tcp",
    client: "wishtunnel-bot",
    ...extra,
  });
  const signature = createHmac("sha256", secret)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

let server: WishtunnelServer;
let serverPort: number;
let localServer: http.Server;
let localPort: number;

function makeClient(token?: string): TunnelClient {
  return new TunnelClient({
    serverUrl: `ws://127.0.0.1:${serverPort}/_tunnel`,
    localPort,
    token,
    protocol: "http",
  });
}

async function expectConnect(client: TunnelClient): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    client.once("connected", () => resolve());
    client.once("error", reject);
    setTimeout(() => reject(new Error("timed out")), 5_000).unref();
    client.start();
  });
}

async function expectRejection(client: TunnelClient): Promise<Error> {
  return new Promise<Error>((resolve, reject) => {
    client.once("error", resolve);
    client.once("connected", () => reject(new Error("client connected unexpectedly")));
    setTimeout(() => reject(new Error("timed out")), 5_000).unref();
    client.start();
  });
}

beforeAll(async () => {
  server = await buildServer(
    {
      port: 0,
      host: "127.0.0.1",
      domain: "auth.test",
      publicScheme: "http",
      jwtSecret: SECRET,
      jwtIssuer: ISSUER,
      jwtAudience: AUDIENCE,
      rateLimitMax: 100_000,
      logLevel: "silent",
    },
    {},
  );
  await server.listen();
  serverPort = (server.fastify.server.address() as AddressInfo).port;

  localServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  localServer.listen(0, "127.0.0.1");
  await once(localServer, "listening");
  localPort = (localServer.address() as AddressInfo).port;
});

afterAll(async () => {
  await server?.close();
  await new Promise<void>((resolve) => localServer?.close(() => resolve()));
});

describe("JWT-protected tunnel registration (e2e)", () => {
  it("accepts a client presenting a valid extended bot token", async () => {
    const client = makeClient(makeBotToken());
    await expectConnect(client);
    await client.stop();
  });

  it("rejects a client with no token", async () => {
    const client = makeClient(undefined);
    const err = await expectRejection(client);
    expect(err.message).toContain("authentication required");
    await client.stop();
  });

  it("rejects a token signed with the wrong secret", async () => {
    const client = makeClient(makeBotToken("wrong-secret-16-chars-min!"));
    const err = await expectRejection(client);
    expect(err.message).toContain("signature mismatch");
    await client.stop();
  });

  it("rejects an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const client = makeClient(makeBotToken(SECRET, { exp: now - 3600 }));
    const err = await expectRejection(client);
    expect(err.message).toContain("token expired");
    await client.stop();
  });

  it("rejects a token that never expires", async () => {
    const client = makeClient(makeBotToken(SECRET, { exp: undefined }));
    const err = await expectRejection(client);
    expect(err.message).toContain("token has no expiry");
    await client.stop();
  });

  it("closes a live session once its token lapses", async () => {
    // Expiry lands just past the clock tolerance, so the session is torn down
    // shortly after registering rather than at AUTH time.
    const now = Math.floor(Date.now() / 1000);
    const client = makeClient(
      makeBotToken(SECRET, { iat: now - 3600, exp: now - server.config.jwtClockToleranceSec + 1 }),
    );
    await expectConnect(client);
    const err = await new Promise<Error>((resolve, reject) => {
      client.once("error", resolve);
      setTimeout(() => reject(new Error("session was never closed")), 5_000).unref();
    });
    expect(err.message).toContain("token expired");
    await client.stop();
  });

  it("rejects a token with the wrong issuer", async () => {
    const client = makeClient(makeBotToken(SECRET, { iss: "someone-else" }));
    const err = await expectRejection(client);
    expect(err.message).toContain("issuer mismatch");
    await client.stop();
  });

  it("rejects a token with the wrong audience", async () => {
    const client = makeClient(makeBotToken(SECRET, { aud: "different-service" }));
    const err = await expectRejection(client);
    expect(err.message).toContain("audience mismatch");
    await client.stop();
  });

  it("rejects garbage tokens", async () => {
    const client = makeClient("not-a-jwt-at-all");
    const err = await expectRejection(client);
    expect(err.message).toContain("authentication failed");
    await client.stop();
  });

  it("points rejected users at the token bot", async () => {
    const client = makeClient(undefined);
    const err = await expectRejection(client);
    expect(err.message).toContain("t.me/wishtunnel_bot");
    await client.stop();
  });
});
