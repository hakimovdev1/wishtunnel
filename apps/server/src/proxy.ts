import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ServerResponse, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { Socket } from "node:net";
import type { Duplex } from "node:stream";
import proxyAddr from "@fastify/proxy-addr";
import {
  encodeMessage,
  httpRequestMessageSchema,
  type DataChunkMessage,
  type HttpResponseMessage,
  type ProtocolMessage,
  type StreamEndMessage,
  type WireHeaders,
} from "@wishtunnel/protocol";
import { PumpError, type Logger } from "@wishtunnel/utils";
import type { ServerConfig } from "./config";
import type { ConnectionManager, PendingHttpRequest, Tunnel } from "./connection-manager";
import { prefersHtml, renderLandingPage, renderTunnelOfflinePage } from "./pages";
import { extractSubdomain } from "./subdomains";

/** Hop-by-hop headers never forwarded through the tunnel in either direction. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Requests and WebSockets one tunnel may have open at the same time. */
const MAX_STREAMS_PER_TUNNEL = 1024;
const MAX_UPGRADED_PER_TUNNEL = 256;

function isCrowded(tunnel: Tunnel): boolean {
  return tunnel.pending.size + tunnel.responses.size >= MAX_STREAMS_PER_TUNNEL;
}

export interface ProxyDeps {
  config: ServerConfig;
  manager: ConnectionManager;
  log: Logger;
  isShuttingDown: () => boolean;
}

function toWireHeaders(headers: IncomingHttpHeaders): WireHeaders {
  const wire: WireHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(key)) continue;
    wire[key] = value;
  }
  return wire;
}

function sanitizeResponseHeaders(headers: WireHeaders): WireHeaders {
  const out: WireHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

function respondJson(reply: FastifyReply, status: number, body: Record<string, unknown>): void {
  void reply
    .status(status)
    .header("content-type", "application/json; charset=utf-8")
    .send(JSON.stringify(body));
}

function respondHtml(reply: FastifyReply, status: number, html: string): void {
  void reply
    .status(status)
    .header("content-type", "text/html; charset=utf-8")
    .send(html);
}

/**
 * The wildcard reverse-proxy handler. Resolves the tunnel from the Host
 * header, multiplexes the request onto the tunnel's WebSocket and streams
 * the response back with per-stream flow control.
 */
export async function handleProxyRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: ProxyDeps,
): Promise<void> {
  const { config, manager, log } = deps;

  if (deps.isShuttingDown()) {
    respondJson(reply, 503, { error: "Server is shutting down" });
    return;
  }

  const subdomain = extractSubdomain(request.headers.host, config.domain);
  if (subdomain === null) {
    // Apex / unknown host: serve platform status instead of a tunnel.
    if (request.url === "/healthz") {
      respondJson(reply, 200, {
        status: "ok",
        tunnels: manager.tunnelCount,
        activeStreams: manager.activeStreamCount,
      });
    } else if (prefersHtml(request.headers.accept)) {
      respondHtml(reply, request.url === "/" ? 200 : 404, renderLandingPage(config.domain));
    } else {
      respondJson(reply, 404, {
        error: "No tunnel specified",
        hint: `Request a tunnel subdomain of .${config.domain}`,
      });
    }
    return;
  }

  const tunnel = manager.getBySubdomain(subdomain);
  if (!tunnel || tunnel.socket.readyState !== tunnel.socket.OPEN) {
    if (prefersHtml(request.headers.accept)) {
      respondHtml(reply, 404, renderTunnelOfflinePage(subdomain));
    } else {
      respondJson(reply, 404, { error: "Tunnel not active", subdomain });
    }
    return;
  }

  const contentLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(contentLength) && contentLength > config.maxBodyBytes) {
    respondJson(reply, 413, { error: "Payload too large" });
    return;
  }

  if (isCrowded(tunnel)) {
    respondJson(reply, 503, { error: "Too many open connections" });
    return;
  }

  // From here on we own the raw response socket.
  reply.hijack();
  const pending = createPending(request.raw, reply.raw);
  if (!openStream(tunnel, pending, request.raw, request.ip, config)) return;
  // If the visitor goes away, tell the CLI to abort its local work.
  reply.raw.on("close", () => onVisitorGone(tunnel, pending.streamId));

  // Stream the request body to the CLI in 64 KiB interleavable chunks. Uploads
  // may take as long as they need, but not stop moving altogether.
  const stalled = setTimeout(() => {
    failPending(tunnel, pending.streamId, 408, "Upload stalled");
  }, config.streamIdleTimeoutMs);
  stalled.unref?.();
  const onProgress = (): void => void stalled.refresh();
  try {
    const pumped = tunnel.responses.pump(request.raw, pending.streamId, {
      maxBytes: config.maxBodyBytes,
    });
    request.raw.on("data", onProgress);
    await pumped;
  } catch (err) {
    if (err instanceof PumpError && err.code === "MAX_BYTES_EXCEEDED") {
      failPending(tunnel, pending.streamId, 413, "Payload too large");
    } else {
      log.debug({ streamId: pending.streamId, err }, "request body pump ended abnormally");
    }
  } finally {
    clearTimeout(stalled);
    request.raw.off("data", onProgress);
  }

  // The local service has the whole request now; the clock starts here.
  armHeaderTimer(tunnel, pending, config);
}

/**
 * A visitor asked to switch protocols (WebSocket). The connection is carried
 * as raw bytes: the visitor and the local app speak WebSocket to each other,
 * and nothing in between looks inside.
 */
export function handleProxyUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: ProxyDeps,
): void {
  const { config, manager } = deps;
  // The visitor did not wait for the answer to an earlier request on this
  // connection, so there is no point at which the protocol could switch.
  if ((socket as { _httpMessage?: unknown })._httpMessage) {
    socket.destroy();
    return;
  }
  // Also covers the time after the switch, when no response object is left.
  socket.on("error", () => socket.destroy());

  // An ordinary response on this socket, for every outcome except a 101.
  const response = new ServerResponse(request);
  response.shouldKeepAlive = false;
  response.assignSocket(socket as Socket);
  // Not just end(): that would wait for a visitor who never closes their side.
  response.once("finish", () => (socket as Socket).destroySoon());
  const refuse = (status: number, message: string): void =>
    safeErrorResponse(response, status, message);

  const subdomain = extractSubdomain(request.headers.host, config.domain);
  const tunnel = subdomain === null ? undefined : manager.getBySubdomain(subdomain);
  if (!tunnel || tunnel.socket.readyState !== tunnel.socket.OPEN) {
    return refuse(404, "Tunnel not active");
  }
  if (request.headers.upgrade?.toLowerCase() !== "websocket" || request.method !== "GET") {
    return refuse(501, "Only WebSocket upgrades are supported");
  }
  if (!tunnel.supportsWebSocket) {
    return refuse(501, "Update the wishtunnel CLI to use WebSockets through this tunnel");
  }
  if (isCrowded(tunnel) || tunnel.upgraded.size >= MAX_UPGRADED_PER_TUNNEL) {
    return refuse(503, "Too many open connections");
  }
  // Upgrades never reach Fastify, so its rate limiter does not see them.
  const now = Date.now();
  if (now >= tunnel.upgradeRate.resetAt) {
    tunnel.upgradeRate = { count: 0, resetAt: now + config.rateLimitWindowMs };
  }
  tunnel.upgradeRate.count += 1;
  if (tunnel.upgradeRate.count > config.rateLimitMax) return refuse(429, "Too many requests");

  const pending = createPending(request, response);
  pending.upgrade = { socket, head };
  if (!openStream(tunnel, pending, request, visitorAddress(request, config), config)) return;
  socket.once("close", () => onVisitorGone(tunnel, pending.streamId));
  armHeaderTimer(tunnel, pending, config);
}

const trustFunctions = new Map<string, ReturnType<typeof proxyAddr.compile>>();

/** The visitor's address by the same rules Fastify applies to request.ip. */
function visitorAddress(request: IncomingMessage, config: ServerConfig): string {
  const list = config.trustProxy.trim();
  if (!list) return request.socket.remoteAddress ?? "";
  let trust = trustFunctions.get(list);
  if (!trust) {
    trust = proxyAddr.compile(list.split(",").map((entry) => entry.trim()));
    trustFunctions.set(list, trust);
  }
  return proxyAddr(request, trust);
}

function createPending(request: IncomingMessage, response: ServerResponse): PendingHttpRequest {
  const url = request.url ?? "/";
  return {
    streamId: randomUUID(),
    response,
    method: request.method ?? "GET",
    path: url.split("?", 1)[0] as string,
    startedAt: Date.now(),
    headersSent: false,
  };
}

/** Announce a request to the CLI. On failure the visitor has been answered. */
function openStream(
  tunnel: Tunnel,
  pending: PendingHttpRequest,
  request: IncomingMessage,
  visitorIp: string,
  config: ServerConfig,
): boolean {
  const { streamId, path } = pending;
  tunnel.pending.set(streamId, pending);

  const forwarded = toWireHeaders(request.headers);
  forwarded["x-forwarded-for"] = visitorIp;
  forwarded["x-forwarded-proto"] = config.publicScheme;
  forwarded["x-forwarded-host"] = request.headers.host ?? "";

  // The CLI discards a message that breaks the wire limits, which would leave
  // the visitor waiting for a timeout. Say what is wrong straight away.
  const head = httpRequestMessageSchema.safeParse({
    type: "HTTP_REQUEST",
    streamId,
    method: pending.method,
    path,
    headers: forwarded,
    query: (request.url ?? "").slice(path.length + 1),
    upgrade: pending.upgrade && "websocket",
  });
  if (!head.success) {
    failPending(tunnel, streamId, 431, "Request URL or headers are too large or invalid");
    return false;
  }
  if (!sendToTunnel(tunnel, head.data)) {
    failPending(tunnel, streamId, 502, "Tunnel connection lost");
    return false;
  }
  return true;
}

function armHeaderTimer(tunnel: Tunnel, pending: PendingHttpRequest, config: ServerConfig): void {
  if (tunnel.pending.get(pending.streamId) !== pending) return;
  pending.headerTimer = setTimeout(() => {
    failPending(tunnel, pending.streamId, 504, "Tunnel timed out producing a response");
  }, config.requestTimeoutMs);
  pending.headerTimer.unref?.();
}

function onVisitorGone(tunnel: Tunnel, streamId: string): void {
  const entry = tunnel.pending.get(streamId);
  const streaming = tunnel.responses.has(streamId);
  if (!entry && !streaming) return;
  if (entry) {
    clearTimeout(entry.headerTimer);
    tunnel.pending.delete(streamId);
  }
  if (streaming) tunnel.responses.destroy(streamId);
  sendToTunnel(tunnel, { type: "STREAM_END", streamId, error: true });
}

/** The local app accepted a WebSocket: hand the raw connection over. */
function switchProtocols(
  tunnel: Tunnel,
  pending: PendingHttpRequest,
  upgrade: { socket: Duplex; head: Buffer },
  headers: WireHeaders,
): void {
  const { streamId, response } = pending;
  const { socket, head } = upgrade;
  const lines = ["HTTP/1.1 101 Switching Protocols", "connection: Upgrade", "upgrade: websocket"];
  for (const [name, value] of Object.entries(headers)) {
    for (const single of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${single}`);
  }
  response.detachSocket(socket as Socket);
  socket.write(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
  if (socket instanceof Socket) {
    socket.setTimeout(0);
    socket.setNoDelay(true);
    // Notices visitors that vanished without closing, e.g. a laptop lid.
    socket.setKeepAlive(true, 60_000);
  }

  tunnel.upgraded.add(streamId);
  tunnel.responses.register(streamId, socket, () => tunnel.upgraded.delete(streamId));
  if (head.length > 0) socket.unshift(head);
  // A failure here means one of the two sides is gone, which the socket's own
  // close handler and the CLI's STREAM_END already take care of.
  tunnel.responses.pump(socket, streamId).catch(() => {});
}

function sendToTunnel(tunnel: Tunnel, message: ProtocolMessage): boolean {
  if (tunnel.socket.readyState !== tunnel.socket.OPEN) return false;
  tunnel.socket.send(encodeMessage(message));
  return true;
}

/** Write an error response without ever throwing on a dead/half-sent socket. */
function safeErrorResponse(response: ServerResponse, status: number, message: string): void {
  try {
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: message }));
  } catch {
    response.destroy();
  }
}

/** Fail a request that has not produced headers yet. No-op afterwards. */
function failPending(tunnel: Tunnel, streamId: string, status: number, message: string): void {
  const pending = tunnel.pending.get(streamId);
  if (!pending) return;
  clearTimeout(pending.headerTimer);
  tunnel.pending.delete(streamId);
  safeErrorResponse(pending.response, status, message);
  sendToTunnel(tunnel, { type: "STREAM_END", streamId, error: true });
}

/** CLI produced response headers for a stream. */
export function onTunnelHttpResponse(
  tunnel: Tunnel,
  message: HttpResponseMessage,
  log: Logger,
): void {
  const pending = tunnel.pending.get(message.streamId);
  if (!pending) {
    log.debug({ streamId: message.streamId }, "HTTP_RESPONSE for unknown stream");
    return;
  }
  clearTimeout(pending.headerTimer);
  tunnel.pending.delete(message.streamId);

  if (pending.response.headersSent || pending.response.destroyed) return;
  pending.headersSent = true;
  const headers = sanitizeResponseHeaders(message.headers);
  // Written by hand as latin1, where a wider character could turn into CR LF.
  const isLatin1 = Object.values(headers).flat().every((value) => !/[^\0-\xff]/.test(value));
  if (message.status === 101 && pending.upgrade && isLatin1) {
    switchProtocols(tunnel, pending, pending.upgrade, headers);
    logProxied(tunnel, pending, message.status, log);
    return;
  }
  try {
    if (message.status < 200) throw new Error(`unexpected status ${message.status}`);
    pending.response.writeHead(message.status, headers);
  } catch (err) {
    // A local service can emit header values Node refuses to serialize.
    // That must fail only THIS stream, never the whole tunnel socket.
    log.warn({ streamId: message.streamId, err }, "invalid response headers from tunnel");
    safeErrorResponse(pending.response, 502, "Tunnel returned invalid response headers");
    sendToTunnel(tunnel, { type: "STREAM_END", streamId: message.streamId, error: true });
    return;
  }

  // Hand the response socket to the registry so a hung CLI cannot leak it.
  tunnel.responses.register(message.streamId, pending.response);

  logProxied(tunnel, pending, message.status, log);
}

function logProxied(tunnel: Tunnel, pending: PendingHttpRequest, status: number, log: Logger): void {
  log.info(
    {
      tunnelId: tunnel.tunnelId,
      streamId: pending.streamId,
      method: pending.method,
      path: pending.path,
      status,
      durationMs: Date.now() - pending.startedAt,
    },
    "proxied request",
  );
}

/** Response body bytes flowing back from the CLI. */
export function onTunnelDataChunk(tunnel: Tunnel, message: DataChunkMessage): void {
  tunnel.responses.write(message.streamId, Buffer.from(message.chunk, "base64"));
}

/** CLI finished (or aborted) a response stream. */
export function onTunnelStreamEnd(tunnel: Tunnel, message: StreamEndMessage): void {
  if (tunnel.responses.has(message.streamId)) {
    if (message.error) {
      tunnel.responses.destroy(message.streamId, new Error("tunnel aborted stream"));
    } else {
      tunnel.responses.end(message.streamId);
    }
    return;
  }
  // STREAM_END may arrive before HTTP_RESPONSE if the CLI aborted early.
  if (message.error) {
    failPending(tunnel, message.streamId, 502, "Tunnel aborted the request");
  }
}

/** Tear down every in-flight exchange for a tunnel (socket died). */
export function abortTunnelStreams(tunnel: Tunnel): void {
  for (const [streamId, pending] of tunnel.pending) {
    clearTimeout(pending.headerTimer);
    safeErrorResponse(pending.response, 502, "Tunnel connection lost");
    tunnel.pending.delete(streamId);
  }
  tunnel.responses.destroyAll(new Error("tunnel connection lost"));
}
