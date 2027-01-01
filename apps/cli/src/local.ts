import { Agent, request as httpRequest, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import type { Duplex, Readable } from "node:stream";
import type { WireHeaders } from "@wishtunnel/protocol";

/**
 * Where a dev server may be listening when the user did not say. Many of them
 * bind "localhost", which on some systems means IPv6 only.
 */
export const DEFAULT_LOCAL_HOSTS = ["127.0.0.1", "::1"] as const;

/** Names that all mean "this machine" in a redirect written by a local app. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

/** Bracket IPv6 literals so they can be placed in a URL or Host header. */
export function formatHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Whether anything accepts TCP connections on host:port. Never throws. */
export function canConnect(host: string, port: number, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (result: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Apps that build absolute redirects from the Host header point the visitor at
 * the developer's own machine. Swap that origin for the public one; anything
 * else (relative paths, other sites) is returned untouched.
 */
export function rewriteLocation(
  location: string,
  local: { host: string; port: number },
  publicUrl: string,
): string {
  const match = /^(?:http:)?\/\/([^/?#]+)(.*)$/is.exec(location);
  if (!match) return location;
  const [, authority = "", rest = ""] = match;
  const { hostname, port } = splitAuthority(authority.toLowerCase());
  if (port !== local.port) return location;
  if (!LOOPBACK_HOSTS.has(hostname) && hostname !== formatHost(local.host).toLowerCase()) {
    return location;
  }
  return `${publicUrl.replace(/\/$/, "")}${rest}`;
}

function splitAuthority(authority: string): { hostname: string; port: number } {
  const match = /^(.*?)(?::(\d+))?$/.exec(authority);
  return { hostname: match?.[1] ?? authority, port: match?.[2] ? Number(match[2]) : 80 };
}

/** Response headers as sent by the local app, repeated names kept as lists. */
export function collectHeaders(rawHeaders: readonly string[]): WireHeaders {
  const headers = new Map<string, string | string[]>();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = (rawHeaders[i] as string).toLowerCase();
    const value = rawHeaders[i + 1] as string;
    const existing = headers.get(name);
    if (existing === undefined) headers.set(name, value);
    else if (Array.isArray(existing)) existing.push(value);
    else headers.set(name, [existing, value]);
  }
  return Object.fromEntries(headers);
}

export interface LocalRequest {
  host: string;
  port: number;
  method: string;
  /** Path plus query string. */
  path: string;
  headers: Record<string, string | string[]>;
  body?: Readable;
  /** Ask the app to switch protocols. */
  upgrade?: "websocket";
  signal: AbortSignal;
  /** How long the app may think after it has received the whole request. */
  headersTimeoutMs: number;
}

export interface LocalResponse {
  response: IncomingMessage;
  /** The raw connection, when the app agreed to switch protocols. */
  upgraded?: Duplex;
}

const keepAliveAgent = new Agent({ keepAlive: true, maxFreeSockets: 64 });

/**
 * A new connection per request, without announcing `Connection: close`. An app
 * told that would hang up as soon as it has answered, and if it answered
 * before reading the whole upload the reset can overtake the answer.
 */
class SingleUseAgent extends Agent {
  override keepSocketAlive(): boolean {
    return false;
  }
}
const singleUseAgent = new SingleUseAgent({ keepAlive: true });

/** Send one request to the local app; resolves once response headers arrive. */
export async function requestLocal(options: LocalRequest): Promise<LocalResponse> {
  try {
    return await attempt(options, true);
  } catch (err) {
    // The app closed an idle keep-alive socket just as we reused it. Nothing
    // was processed, and without a body the request can simply be repeated.
    if (!options.body && err instanceof StaleSocketError) return attempt(options, false);
    throw err;
  }
}

class StaleSocketError extends Error {}

function attempt(options: LocalRequest, reuseSockets: boolean): Promise<LocalResponse> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const req = httpRequest({
      host: options.host,
      port: options.port,
      method: options.method,
      path: options.path,
      headers: options.upgrade
        ? { ...options.headers, connection: "Upgrade", upgrade: options.upgrade }
        : options.headers,
      signal: options.signal,
      // A body cannot be replayed, so never risk it on a reused socket.
      agent: reuseSockets && !options.body && !options.upgrade ? keepAliveAgent : singleUseAgent,
    });

    req.once("response", (response) => {
      clearTimeout(timer);
      resolve({ response });
    });
    if (options.upgrade) {
      req.once("upgrade", (response, upgraded, head) => {
        clearTimeout(timer);
        if (head.length > 0) upgraded.unshift(head);
        resolve({ response, upgraded });
      });
    }
    req.once("finish", () => {
      timer = setTimeout(() => {
        req.destroy(
          new Error(`no response within ${Math.round(options.headersTimeoutMs / 1000)}s`),
        );
      }, options.headersTimeoutMs);
    });
    // Stays attached: errors after the response also surface on `res`, but an
    // unhandled one here would take the whole CLI down.
    req.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const stale = req.reusedSocket && (err.code === "ECONNRESET" || err.code === "EPIPE");
      reject(stale ? new StaleSocketError(err.message) : err);
    });
    req.once("close", () => clearTimeout(timer));

    if (options.body) {
      options.body.once("error", (err) => req.destroy(err));
      options.body.pipe(req);
    } else {
      req.end();
    }
  });
}

/** Turn a low-level connection failure into something a user can act on. */
export function describeConnectError(err: NodeJS.ErrnoException, serverUrl: string): string {
  let host = serverUrl;
  try {
    host = new URL(serverUrl).host;
  } catch {
    // Keep the raw value: it is what the user typed.
  }
  switch (err.code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `cannot find ${host}, check your internet connection`;
    case "ECONNREFUSED":
      return `${host} refused the connection, the server may be down`;
    case "ETIMEDOUT":
    case "ENETUNREACH":
    case "EHOSTUNREACH":
      return `cannot reach ${host}, check your internet connection`;
    case "ECONNRESET":
      return `connection to ${host} was reset`;
  }
  const status = /Unexpected server response: (\d+)/.exec(err.message)?.[1];
  if (status === "404") return `${host} is not a wishtunnel server, or it is restarting`;
  if (status) return `${host} answered with HTTP ${status}`;
  if (/handshake has timed out/i.test(err.message)) return `${host} did not answer in time`;
  return err.message || "connection failed";
}
