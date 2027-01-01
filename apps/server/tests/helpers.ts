import http from "node:http";
import net from "node:net";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { buildServer, type ServerConfig, type WishtunnelServer } from "../src/index";
import { TunnelClient, type TunnelClientOptions } from "../../cli/src/client";
import type { TunnelInfo } from "@wishtunnel/types";

export const DOMAIN = "wt.test";

export function portOf(server: { address(): AddressInfo | string | null }): number {
  return (server.address() as AddressInfo).port;
}

export async function startServer(overrides: Partial<ServerConfig> = {}): Promise<{
  server: WishtunnelServer;
  port: number;
}> {
  const server = await buildServer(
    {
      port: 0,
      host: "127.0.0.1",
      domain: DOMAIN,
      publicScheme: "http",
      rateLimitMax: 100_000,
      logLevel: "silent",
      ...overrides,
    },
    {},
  );
  await server.listen();
  return { server, port: portOf(server.fastify.server) };
}

export async function startLocal(
  handler: http.RequestListener,
  host = "127.0.0.1",
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  server.listen(0, host);
  await once(server, "listening");
  return { server, port: portOf(server) };
}

export interface RecordedClient {
  client: TunnelClient;
  events: unknown[][];
  next(event: "connected"): Promise<TunnelInfo>;
  next(event: "error"): Promise<Error>;
}

export function makeClient(
  port: number,
  options: Omit<TunnelClientOptions, "serverUrl">,
): RecordedClient {
  const client = new TunnelClient({ serverUrl: `ws://127.0.0.1:${port}/_tunnel`, ...options });
  const events: unknown[][] = [];
  for (const name of ["connected", "reconnecting", "closed", "local"] as const) {
    client.on(name, (...args: unknown[]) => events.push([name, ...args]));
  }
  client.on("error", (err) => events.push(["error", err.message]));
  const next = async (event: "connected" | "error"): Promise<never> => {
    const [value] = await once(client, event, { signal: AbortSignal.timeout(10_000) });
    return value as never;
  };
  return { client, events, next };
}

/**
 * A TCP relay whose client side can be cut while the server side stays open:
 * what a Wi-Fi switch looks like to the server.
 */
export async function startFlakyLink(target: number): Promise<{
  port: number;
  cut(): void;
  close(): void;
}> {
  const pairs: { down: net.Socket; up: net.Socket }[] = [];
  const relay = net.createServer((down) => {
    const up = net.connect(target, "127.0.0.1");
    down.on("data", (chunk) => up.write(chunk));
    up.on("data", (chunk) => void (down.destroyed || down.write(chunk)));
    down.on("error", () => {});
    up.on("error", () => {});
    up.on("close", () => down.destroy());
    pairs.push({ down, up });
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  return {
    port: portOf(relay),
    cut: () => pairs.at(-1)?.down.destroy(),
    close: () => {
      for (const { down, up } of pairs) {
        down.destroy();
        up.destroy();
      }
      relay.close();
    },
  };
}

export interface EdgeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Request a tunnel the way a visitor would. */
export function visit(
  port: number,
  subdomain: string,
  path: string,
  init: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string } = {},
): Promise<EdgeResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: init.method ?? "GET",
        agent: false,
        headers: { ...init.headers, host: `${subdomain}.${DOMAIN}` },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });
}

export function signToken(secret: string, claims: Record<string, unknown>): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ iat: now, exp: now + 3600, ...claims })}`;
  return `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
}
