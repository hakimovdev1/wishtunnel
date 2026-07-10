import { EventEmitter } from "node:events";
import { platform } from "node:os";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import WebSocket from "ws";
import { request as undiciRequest, type Dispatcher } from "undici";
import packageJson from "../package.json";

type UndiciResponseHeaders = Record<string, string | string[] | undefined>;
import {
  MessageParser,
  ProtocolError,
  PROTOCOL_VERSION,
  encodeMessage,
  type HttpRequestMessage,
  type ProtocolMessage,
  type TunnelProtocol,
  type WireHeaders,
} from "@wishtunnel/protocol";
import {
  StreamRegistry,
  createSilentLogger,
  pumpStreamToWebSocket,
  type Logger,
} from "@wishtunnel/utils";
import type { RequestLogEntry, TunnelInfo } from "@wishtunnel/types";

export const CLI_VERSION = packageJson.version;

/** Reconnect backoff schedule: 1s, 2s, 4s, 8s, ... capped at 30s. */
const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

/** Terminate if the server has not pinged us for this long. */
const SERVER_LIVENESS_TIMEOUT_MS = 90_000;

/** Methods that never carry a request body unless headers say otherwise. */
const BODYLESS_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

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

export interface TunnelClientOptions {
  /** Full tunnel endpoint, e.g. wss://wishtunnel.com/_tunnel */
  serverUrl: string;
  localPort: number;
  localHost?: string;
  subdomain?: string;
  token?: string;
  protocol?: TunnelProtocol;
  logger?: Logger;
}

interface InflightRequest {
  abort: AbortController;
  method: string;
  path: string;
  startedAt: number;
}

export interface TunnelClientEvents {
  connected: [info: TunnelInfo, resumed: boolean];
  disconnected: [reason: string];
  reconnecting: [attempt: number, delayMs: number];
  request: [entry: RequestLogEntry];
  error: [err: Error];
  closed: [];
}

/**
 * The tunnel agent. Maintains the WebSocket to the wishtunnel server,
 * demultiplexes inbound HTTP requests onto the local service via undici,
 * and streams responses back with strict backpressure.
 */
export class TunnelClient extends EventEmitter<TunnelClientEvents> {
  private readonly options: Required<Pick<TunnelClientOptions, "serverUrl" | "localPort">> &
    TunnelClientOptions;
  private readonly localHost: string;
  private readonly parser = new MessageParser();
  private readonly log: Logger;

  /** PassThrough bodies for requests currently streaming in from the server. */
  private readonly requestBodies = new StreamRegistry({ idleTimeoutMs: 120_000 });
  private readonly inflight = new Map<string, InflightRequest>();

  private ws?: WebSocket;
  private tunnelId?: string;
  private stopped = false;
  private closedEmitted = false;
  private reconnectAttempt = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private livenessTimer?: NodeJS.Timeout;

  constructor(options: TunnelClientOptions) {
    super();
    this.options = options;
    this.localHost = options.localHost ?? "127.0.0.1";
    this.log = options.logger ?? createSilentLogger();
  }

  start(): void {
    this.stopped = false;
    this.closedEmitted = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.clearLivenessTimer();
    this.abortAllStreams(new Error("client stopped"));
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        this.ws?.once("close", () => resolve());
        this.ws?.close(1000, "client shutdown");
        setTimeout(resolve, 1_000).unref?.();
      });
    } else {
      this.ws?.terminate();
    }
    this.emitClosed();
  }

  private emitClosed(): void {
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.emit("closed");
  }

  get activeRequests(): number {
    return this.inflight.size;
  }

  private connect(): void {
    if (this.stopped) return;

    const ws = new WebSocket(this.options.serverUrl, {
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      maxPayload: 1024 * 1024,
    });
    this.ws = ws;

    ws.on("open", () => {
      this.send({
        type: "HELLO",
        version: PROTOCOL_VERSION,
        os: platform(),
        protocol: this.options.protocol ?? "http",
      });
      if (this.options.token) {
        this.send({ type: "AUTH", token: this.options.token });
      }
      this.send({
        type: "REGISTER",
        subdomain: this.options.subdomain,
        tunnelId: this.tunnelId,
      });
      this.armLivenessTimer();
    });

    ws.on("message", (data) => this.onMessage(data));

    ws.on("ping", () => this.armLivenessTimer());

    ws.on("error", (err) => {
      this.log.warn({ err: err.message }, "websocket error");
    });

    ws.on("close", (code, reasonBuf) => {
      this.clearLivenessTimer();
      const reason = reasonBuf.toString() || `connection closed (${code})`;
      // Every in-flight local stream must stop immediately: the far side of
      // each of them is gone.
      this.abortAllStreams(new Error(`tunnel connection lost: ${reason}`));
      this.emit("disconnected", reason);
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    this.reconnectAttempt += 1;
    const backoff = Math.min(
      BASE_RECONNECT_DELAY_MS * 2 ** (this.reconnectAttempt - 1),
      MAX_RECONNECT_DELAY_MS,
    );
    // ±25% jitter so a fleet of clients doesn't stampede a restarting server.
    const delayMs = Math.round(backoff * (0.75 + Math.random() * 0.5));
    this.emit("reconnecting", this.reconnectAttempt, delayMs);
    this.reconnectTimer = setTimeout(() => this.connect(), delayMs);
  }

  private armLivenessTimer(): void {
    this.clearLivenessTimer();
    this.livenessTimer = setTimeout(() => {
      this.log.warn("no heartbeat from server; terminating connection");
      this.ws?.terminate();
    }, SERVER_LIVENESS_TIMEOUT_MS);
    this.livenessTimer.unref?.();
  }

  private clearLivenessTimer(): void {
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = undefined;
  }

  private onMessage(data: WebSocket.RawData): void {
    let message: ProtocolMessage;
    try {
      message = this.parser.parse(data);
    } catch (err) {
      if (err instanceof ProtocolError) {
        this.emit("error", err);
        return;
      }
      throw err;
    }

    switch (message.type) {
      case "REGISTER_SUCCESS": {
        const resumed = this.tunnelId === message.tunnelId;
        this.tunnelId = message.tunnelId;
        this.reconnectAttempt = 0;
        this.emit(
          "connected",
          {
            tunnelId: message.tunnelId,
            subdomain: message.subdomain,
            url: message.url,
            protocol: this.options.protocol ?? "http",
          },
          resumed,
        );
        return;
      }

      case "REGISTER_ERROR":
        // Registration rejections are fatal: retrying with the same inputs
        // would loop forever against a deliberate refusal.
        this.stopped = true;
        this.emit("error", new Error(`registration failed: ${message.reason}`));
        this.ws?.close(1000);
        this.emitClosed();
        return;

      case "HTTP_REQUEST":
        void this.handleHttpRequest(message);
        return;

      case "DATA_CHUNK":
        this.requestBodies.write(message.streamId, Buffer.from(message.chunk, "base64"));
        return;

      case "STREAM_END":
        if (message.error) {
          // The external client vanished: abort local work for this stream.
          this.requestBodies.destroy(message.streamId, new Error("stream aborted by server"));
          this.inflight.get(message.streamId)?.abort.abort();
        } else {
          this.requestBodies.end(message.streamId);
        }
        return;

      case "PING":
        this.send({ type: "PONG", ts: message.ts });
        return;

      case "PONG":
        return;

      case "DISCONNECT":
        this.log.info({ reason: message.reason }, "server requested disconnect");
        // The close event will drive reconnection.
        return;

      case "HELLO":
      case "AUTH":
      case "REGISTER":
      case "HTTP_RESPONSE":
        this.emit("error", new Error(`unexpected ${message.type} from server`));
        return;
    }
  }

  private async handleHttpRequest(message: HttpRequestMessage): Promise<void> {
    const { streamId } = message;
    const abort = new AbortController();
    const startedAt = Date.now();
    this.inflight.set(streamId, {
      abort,
      method: message.method,
      path: message.path,
      startedAt,
    });

    const body = new PassThrough();
    this.requestBodies.register(streamId, body);

    const headers = this.toLocalHeaders(message.headers);
    const hasBody =
      !BODYLESS_METHODS.has(message.method.toUpperCase()) ||
      headers["content-length"] !== undefined ||
      headers["transfer-encoding"] !== undefined;

    if (!hasBody) {
      // Nothing will read this stream; drain it so buffered chunks
      // (and the registry entry) cannot pile up.
      body.resume();
    }

    const url = `http://${this.localHost}:${this.options.localPort}${message.path}${
      message.query ? `?${message.query}` : ""
    }`;

    let status = 502;
    try {
      const response = await undiciRequest(url, {
        method: message.method.toUpperCase() as Dispatcher.HttpMethod,
        headers,
        body: hasBody ? body : undefined,
        signal: abort.signal,
        headersTimeout: 30_000,
        bodyTimeout: 0,
      });

      status = response.statusCode;
      this.send({
        type: "HTTP_RESPONSE",
        streamId,
        status: response.statusCode,
        headers: this.toWireHeaders(response.headers),
      });

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        await pumpStreamToWebSocket(response.body, this.ws, streamId);
      } else {
        response.body.destroy();
      }
    } catch (err) {
      status = 502;
      this.requestBodies.destroy(streamId);
      this.sendBadGateway(streamId, err);
    } finally {
      this.inflight.delete(streamId);
      this.emit("request", {
        id: streamId,
        method: message.method,
        path: message.path + (message.query ? `?${message.query}` : ""),
        status,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      });
    }
  }

  private sendBadGateway(streamId: string, err: unknown): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const detail = err instanceof Error ? err.message : String(err);
    const bodyText = `Wishtunnel: could not reach local service on ${this.localHost}:${this.options.localPort} (${detail})`;
    this.send({
      type: "HTTP_RESPONSE",
      streamId,
      status: 502,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(bodyText)),
      },
    });
    this.send({
      type: "DATA_CHUNK",
      streamId,
      chunk: Buffer.from(bodyText).toString("base64"),
    });
    this.send({ type: "STREAM_END", streamId, error: false });
  }

  private toLocalHeaders(headers: WireHeaders): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === "host") continue;
      out[lower] = value;
    }
    // Point the local vhost at the local service.
    out.host = `${this.localHost}:${this.options.localPort}`;
    return out;
  }

  private toWireHeaders(headers: UndiciResponseHeaders): WireHeaders {
    const wire: WireHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      if (HOP_BY_HOP.has(key.toLowerCase())) continue;
      wire[key] = Array.isArray(value) ? value : String(value);
    }
    return wire;
  }

  private send(message: ProtocolMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(encodeMessage(message));
  }

  private abortAllStreams(err: Error): void {
    this.requestBodies.destroyAll(err);
    for (const inflightRequest of this.inflight.values()) {
      inflightRequest.abort.abort();
    }
    this.inflight.clear();
  }
}

export { randomUUID as newStreamId };
export type { RequestLogEntry, TunnelInfo } from "@wishtunnel/types";
