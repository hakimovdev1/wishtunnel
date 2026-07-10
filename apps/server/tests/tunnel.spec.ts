import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { request as undiciRequest, Agent } from "undici";
import { buildServer, type WishtunnelServer } from "../src/index";
import { TunnelClient } from "../../cli/src/client";
import type { TunnelInfo } from "@wishtunnel/types";

const TEST_DOMAIN = "wt.test";
const SUBDOMAIN = "itest";

/** undici agent with keep-alive disabled so teardown is instant. */
const agent = new Agent({ pipelining: 0 });

let tunnelServer: WishtunnelServer;
let serverPort: number;
let localServer: http.Server;
let localPort: number;
let client: TunnelClient;
let tunnelInfo: TunnelInfo;

/** Send a request to the public edge, addressing a tunnel via Host header. */
async function edgeRequest(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {},
  host = `${SUBDOMAIN}.${TEST_DOMAIN}`,
) {
  const response = await undiciRequest(`http://127.0.0.1:${serverPort}${path}`, {
    method: (init.method ?? "GET") as "GET" | "POST" | "PUT" | "DELETE",
    headers: { ...init.headers, host },
    body: init.body,
    dispatcher: agent,
  });
  const body = Buffer.concat(
    await (async () => {
      const parts: Buffer[] = [];
      for await (const part of response.body) parts.push(part as Buffer);
      return parts;
    })(),
  );
  return { status: response.statusCode, headers: response.headers, body };
}

beforeAll(async () => {
  // 1. The public wishtunnel edge on a random port.
  tunnelServer = await buildServer(
    {
      port: 0,
      host: "127.0.0.1",
      domain: TEST_DOMAIN,
      publicScheme: "http",
      rateLimitMax: 100_000,
      requestTimeoutMs: 15_000,
      logLevel: "silent",
    },
    {},
  );
  await tunnelServer.listen();
  serverPort = (tunnelServer.fastify.server.address() as AddressInfo).port;

  // 2. The developer's local service.
  localServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.url?.startsWith("/hello")) {
        res.writeHead(200, {
          "content-type": "application/json",
          "x-local-header": "wishtunnel-test",
        });
        res.end(JSON.stringify({ message: "hello from localhost", url: req.url }));
        return;
      }
      if (req.url === "/echo") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "x-echo-sha256": createHash("sha256").update(body).digest("hex"),
        });
        res.end(body);
        return;
      }
      if (req.url === "/headers") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(req.headers));
        return;
      }
      res.writeHead(404);
      res.end("not found locally");
    });
  });
  localServer.listen(0, "127.0.0.1");
  await once(localServer, "listening");
  localPort = (localServer.address() as AddressInfo).port;

  // 3. The CLI agent, driven programmatically.
  client = new TunnelClient({
    serverUrl: `ws://127.0.0.1:${serverPort}/_tunnel`,
    localPort,
    localHost: "127.0.0.1",
    subdomain: SUBDOMAIN,
    protocol: "http",
  });

  const connected = new Promise<TunnelInfo>((resolve, reject) => {
    client.once("connected", (info) => resolve(info));
    client.once("error", reject);
    setTimeout(() => reject(new Error("tunnel did not connect in time")), 10_000).unref();
  });
  client.start();
  tunnelInfo = await connected;
}, 30_000);

afterAll(async () => {
  await client?.stop();
  await tunnelServer?.close();
  await new Promise<void>((resolve) => localServer?.close(() => resolve()));
  await agent.close();
});

describe("wishtunnel end-to-end", () => {
  it("registers the requested subdomain and composes the public URL", () => {
    expect(tunnelInfo.subdomain).toBe(SUBDOMAIN);
    expect(tunnelInfo.url).toBe(`http://${SUBDOMAIN}.${TEST_DOMAIN}`);
    expect(tunnelInfo.tunnelId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("proxies a GET request end-to-end with headers intact", async () => {
    const res = await edgeRequest("/hello?who=world");
    expect(res.status).toBe(200);
    expect(res.headers["x-local-header"]).toBe("wishtunnel-test");
    const json = JSON.parse(res.body.toString()) as { message: string; url: string };
    expect(json.message).toBe("hello from localhost");
    expect(json.url).toBe("/hello?who=world");
  });

  it("forwards proxy headers to the local service", async () => {
    const res = await edgeRequest("/headers");
    expect(res.status).toBe(200);
    const headers = JSON.parse(res.body.toString()) as Record<string, string>;
    expect(headers["x-forwarded-host"]).toBe(`${SUBDOMAIN}.${TEST_DOMAIN}`);
    expect(headers["x-forwarded-proto"]).toBe("http");
    expect(headers.host).toBe(`127.0.0.1:${localPort}`);
  });

  it("streams a 5 MB POST body through chunking and backpressure without corruption", async () => {
    const payload = randomBytes(5 * 1024 * 1024);
    const expectedHash = createHash("sha256").update(payload).digest("hex");

    const res = await edgeRequest("/echo", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: payload,
    });

    expect(res.status).toBe(200);
    expect(res.headers["x-echo-sha256"]).toBe(expectedHash);
    expect(res.body.length).toBe(payload.length);
    expect(createHash("sha256").update(res.body).digest("hex")).toBe(expectedHash);
  }, 60_000);

  it("handles concurrent requests over one tunnel without head-of-line blocking", async () => {
    const big = randomBytes(2 * 1024 * 1024);
    const results = await Promise.all([
      edgeRequest("/echo", { method: "POST", body: big }),
      ...Array.from({ length: 8 }, (_, i) => edgeRequest(`/hello?i=${i}`)),
    ]);
    expect(results[0]?.status).toBe(200);
    expect(results[0]?.body.length).toBe(big.length);
    for (const r of results.slice(1)) {
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain("hello from localhost");
    }
  }, 60_000);

  it("returns 404 for inactive tunnels", async () => {
    const res = await edgeRequest("/", {}, `ghost.${TEST_DOMAIN}`);
    expect(res.status).toBe(404);
    expect(res.body.toString()).toContain("Tunnel not active");
  });

  it("serves platform health on the apex domain", async () => {
    const res = await edgeRequest("/healthz", {}, TEST_DOMAIN);
    expect(res.status).toBe(200);
    const json = JSON.parse(res.body.toString()) as { status: string; tunnels: number };
    expect(json.status).toBe("ok");
    expect(json.tunnels).toBe(1);
  });

  it("serves an HTML landing page to browsers on the apex domain", async () => {
    const res = await edgeRequest("/", { headers: { accept: "text/html,*/*;q=0.8" } }, TEST_DOMAIN);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body.toString()).toContain("Secure tunnels to localhost");
  });

  it("serves an HTML offline page to browsers hitting a dead tunnel", async () => {
    const res = await edgeRequest(
      "/",
      { headers: { accept: "text/html" } },
      `ghost.${TEST_DOMAIN}`,
    );
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body.toString()).toContain("Tunnel offline");
    expect(res.body.toString()).toContain("ghost");
  });

  it("returns 502 when the local service is down", async () => {
    // A second tunnel pointing at a dead port.
    const deadClient = new TunnelClient({
      serverUrl: `ws://127.0.0.1:${serverPort}/_tunnel`,
      localPort: 1, // nothing listens here
      subdomain: "deadsvc",
      protocol: "http",
    });
    await new Promise<void>((resolve, reject) => {
      deadClient.once("connected", () => resolve());
      deadClient.once("error", reject);
      deadClient.start();
    });

    try {
      const res = await edgeRequest("/", {}, `deadsvc.${TEST_DOMAIN}`);
      expect(res.status).toBe(502);
      expect(res.body.toString()).toContain("could not reach local service");
    } finally {
      await deadClient.stop();
    }
  });

  it("rejects subdomains shorter than 5 characters", async () => {
    const shortClient = new TunnelClient({
      serverUrl: `ws://127.0.0.1:${serverPort}/_tunnel`,
      localPort,
      subdomain: "abc",
      protocol: "http",
    });
    const failure = await new Promise<Error>((resolve, reject) => {
      shortClient.once("error", resolve);
      shortClient.once("connected", () => reject(new Error("short subdomain registration succeeded")));
      shortClient.start();
    });
    expect(failure.message).toContain("at least 5");
    await shortClient.stop();
  });

  it("frees the subdomain immediately after a clean client stop (Ctrl+C)", async () => {
    const first = new TunnelClient({
      serverUrl: `ws://127.0.0.1:${serverPort}/_tunnel`,
      localPort,
      subdomain: "handover",
      protocol: "http",
    });
    await new Promise<void>((resolve, reject) => {
      first.once("connected", () => resolve());
      first.once("error", reject);
      first.start();
    });

    // Clean stop = close code 1000: no reconnect reservation may linger.
    await first.stop();

    const second = new TunnelClient({
      serverUrl: `ws://127.0.0.1:${serverPort}/_tunnel`,
      localPort,
      subdomain: "handover",
      protocol: "http",
    });
    const info = await new Promise<TunnelInfo>((resolve, reject) => {
      second.once("connected", (i) => resolve(i));
      second.once("error", reject);
      second.start();
    });
    expect(info.subdomain).toBe("handover");

    const res = await edgeRequest("/hello", {}, `handover.${TEST_DOMAIN}`);
    expect(res.status).toBe(200);
    await second.stop();
  });

  it("rejects duplicate subdomains", async () => {
    const dup = new TunnelClient({
      serverUrl: `ws://127.0.0.1:${serverPort}/_tunnel`,
      localPort,
      subdomain: SUBDOMAIN,
      protocol: "http",
    });
    const failure = await new Promise<Error>((resolve, reject) => {
      dup.once("error", resolve);
      dup.once("connected", () => reject(new Error("duplicate registration succeeded")));
      dup.start();
    });
    expect(failure.message).toContain("already in use");
    await dup.stop();
  });
});
