import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import {
  encodeMessage,
  type DataChunkMessage,
  type HttpResponseMessage,
  type ProtocolMessage,
  type StreamEndMessage,
  type WireHeaders,
} from "@wishtunnel/protocol";
import { pumpStreamToWebSocket, PumpError, type Logger } from "@wishtunnel/utils";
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

  const streamId = randomUUID();
  const rawUrl = request.raw.url ?? "/";
  const queryIndex = rawUrl.indexOf("?");
  const path = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : rawUrl.slice(queryIndex + 1);

  // From here on we own the raw response socket.
  reply.hijack();
  const raw = reply.raw;

  const pending: PendingHttpRequest = {
    streamId,
    response: raw,
    method: request.raw.method ?? "GET",
    path,
    startedAt: Date.now(),
    headersSent: false,
    headerTimer: setTimeout(() => {
      failPending(tunnel, streamId, 504, "Tunnel timed out producing a response");
    }, config.requestTimeoutMs),
  };
  pending.headerTimer.unref?.();
  tunnel.pending.set(streamId, pending);

  // If the external client goes away, tell the CLI to abort its local work.
  raw.on("close", () => {
    const entry = tunnel.pending.get(streamId);
    const streaming = tunnel.responses.has(streamId);
    if (!entry && !streaming) return;
    if (entry) {
      clearTimeout(entry.headerTimer);
      tunnel.pending.delete(streamId);
    }
    if (streaming) tunnel.responses.destroy(streamId);
    sendToTunnel(tunnel, { type: "STREAM_END", streamId, error: true });
  });

  const forwarded = toWireHeaders(request.raw.headers);
  forwarded["x-forwarded-for"] = request.ip;
  forwarded["x-forwarded-proto"] = config.publicScheme;
  forwarded["x-forwarded-host"] = request.headers.host ?? "";

  const sentHeader = sendToTunnel(tunnel, {
    type: "HTTP_REQUEST",
    streamId,
    method: pending.method,
    path,
    headers: forwarded,
    query,
  });
  if (!sentHeader) {
    failPending(tunnel, streamId, 502, "Tunnel connection lost");
    return;
  }

  // Stream the request body to the CLI in 64 KiB interleavable chunks.
  try {
    await pumpStreamToWebSocket(request.raw, tunnel.socket, streamId, {
      maxBytes: config.maxBodyBytes,
    });
  } catch (err) {
    if (err instanceof PumpError && err.code === "MAX_BYTES_EXCEEDED") {
      failPending(tunnel, streamId, 413, "Payload too large");
    } else {
      log.debug({ streamId, err }, "request body pump ended abnormally");
    }
  }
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
  try {
    pending.response.writeHead(message.status, sanitizeResponseHeaders(message.headers));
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

  log.info(
    {
      tunnelId: tunnel.tunnelId,
      streamId: message.streamId,
      method: pending.method,
      path: pending.path,
      status: message.status,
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
