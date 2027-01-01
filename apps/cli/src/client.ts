import { EventEmitter } from "node:events";
import { platform } from "node:os";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import WebSocket from "ws";
import {
  CAPABILITIES,
  MessageParser,
  ProtocolError,
  PROTOCOL_VERSION,
  decodeDataFrame,
  encodeMessage,
  httpResponseMessageSchema,
  type HttpRequestMessage,
  type ProtocolMessage,
  type TunnelProtocol,
  type WireHeaders,
} from "@wishtunnel/protocol";
import { StreamMux } from "@wishtunnel/utils/streams";
import type { RequestLogEntry, TunnelInfo } from "@wishtunnel/types";
import { inspectToken } from "./token";
import {
  DEFAULT_LOCAL_HOSTS,
  canConnect,
  collectHeaders,
  describeConnectError,
  formatHost,
  requestLocal,
  rewriteLocation,
} from "./local";

export { CLI_VERSION } from "./version";

/** Reconnect backoff schedule: 1s, 2s, 4s, 8s, ... capped at 30s. */
const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

/** Terminate if the server has not pinged us for this long. */
const SERVER_LIVENESS_TIMEOUT_MS = 90_000;

/** A connection this old was healthy, so the next drop starts backoff afresh. */
const STABLE_CONNECTION_MS = 10_000;

/**
 * After a dropped link, keep asking for our name this long: the server may not
 * have noticed yet that the previous connection is gone.
 */
const RECLAIM_WINDOW_MS = 180_000;

/** How long the local app may take to start answering a request. */
const LOCAL_HEADERS_TIMEOUT_MS = 30_000;

/** Renew the token when it has less than this left. */
const TOKEN_RENEWAL_MARGIN_MS = 5 * 60_000;
/**
 * How often to look at the token. Polling rather than one long timer, because
 * timers stand still while a laptop sleeps.
 */
const TOKEN_CHECK_INTERVAL_MS = 30_000;

/** How often to look for the local app while nothing is listening. */
const LOCAL_PROBE_INTERVAL_MS = 1_000;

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

/** The part of a pino-style logger the client uses. */
export interface TunnelClientLogger {
  info(context: Record<string, unknown>, message: string): void;
  warn(context: Record<string, unknown>, message: string): void;
}

const SILENT_LOGGER: TunnelClientLogger = { info: () => {}, warn: () => {} };

export interface TunnelClientOptions {
  /** Full tunnel endpoint, e.g. wss://tunnel.wishdevs.uz/_tunnel */
  serverUrl: string;
  localPort: number;
  /** Defaults to whichever of 127.0.0.1 and ::1 has something listening. */
  localHost?: string;
  subdomain?: string;
  token?: string;
  /**
   * Called for a fresh token shortly before the current one expires, or after
   * the server said it has. Resolve with undefined when the user has to sign in
   * again; reject when it is worth trying again later.
   */
  renewToken?: () => Promise<string | undefined>;
  protocol?: TunnelProtocol;
  logger?: TunnelClientLogger;
}

interface InflightRequest {
  abort: AbortController;
  method: string;
  path: string;
  startedAt: number;
}

export interface TunnelClientEvents {
  /** `resumed` is true when a reconnect kept the same public URL. */
  connected: [info: TunnelInfo, resumed: boolean];
  disconnected: [reason: string];
  reconnecting: [attempt: number, delayMs: number, reason: string];
  /** The local app became reachable or unreachable. */
  local: [reachable: boolean, target: string];
  request: [entry: RequestLogEntry];
  error: [err: Error];
  closed: [];
}

/**
 * The tunnel agent. Maintains the WebSocket to the wishtunnel server,
 * demultiplexes inbound HTTP requests onto the local service,
 * and streams responses back with strict backpressure.
 */
export class TunnelClient extends EventEmitter<TunnelClientEvents> {
  private readonly options: Required<Pick<TunnelClientOptions, "serverUrl" | "localPort">> &
    TunnelClientOptions;
  private localHost: string;
  private readonly parser = new MessageParser();
  private readonly log: TunnelClientLogger;

  /** Bodies in both directions; replaced with every new connection. */
  private streams?: StreamMux;
  private readonly inflight = new Map<string, InflightRequest>();

  private ws?: WebSocket;
  private tunnelId?: string;
  private publicUrl?: string;
  /** Name the server last gave us; asked for again after a reconnect. */
  private lastSubdomain?: string;
  private connectedAt?: number;
  /** When an established tunnel dropped; cleared once it is back. */
  private lostAt?: number;
  private lastFailure?: string;
  private localReachable?: boolean;
  private probeTimer?: NodeJS.Timeout;
  private probing = false;
  private token?: string;
  private tokenTimer?: NodeJS.Timeout;
  private renewing = false;
  private stopped = false;
  private closedEmitted = false;
  private reconnectAttempt = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private livenessTimer?: NodeJS.Timeout;

  constructor(options: TunnelClientOptions) {
    super();
    this.options = options;
    this.token = options.token;
    this.localHost = options.localHost ?? DEFAULT_LOCAL_HOSTS[0];
    this.log = options.logger ?? SILENT_LOGGER;
  }

  start(): void {
    this.stopped = false;
    this.closedEmitted = false;
    this.connect();
    void this.probeLocal();
    if (this.options.renewToken) {
      this.tokenTimer = setInterval(() => void this.renewTokenIfNeeded(), TOKEN_CHECK_INTERVAL_MS);
      this.tokenTimer.unref?.();
    }
  }

  /** Swap the token under a live tunnel, so it never has to close. */
  private async renewTokenIfNeeded(force = false): Promise<"renewed" | "refused" | "skipped"> {
    const { renewToken } = this.options;
    if (!renewToken || this.renewing || this.stopped) return "skipped";
    const status = this.token
      ? inspectToken(this.token, { marginMs: TOKEN_RENEWAL_MARGIN_MS })
      : undefined;
    if (!force && !status?.expired) return "skipped";

    this.renewing = true;
    try {
      const token = await renewToken();
      if (!token) return "refused";
      this.token = token;
      if (this.connectedAt !== undefined) this.send({ type: "AUTH", token });
      return "renewed";
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "could not renew the token, will retry");
      return "skipped";
    } finally {
      this.renewing = false;
    }
  }

  /** The local address requests are forwarded to. */
  get localTarget(): string {
    return `http://${formatHost(this.localHost)}:${this.options.localPort}`;
  }

  /** Look for the local app, and keep looking until something answers. */
  private async probeLocal(): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    clearTimeout(this.probeTimer);
    const hosts = this.options.localHost ? [this.options.localHost] : DEFAULT_LOCAL_HOSTS;
    let found: string | undefined;
    for (const host of hosts) {
      if (await canConnect(host, this.options.localPort)) {
        found = host;
        break;
      }
    }
    this.probing = false;
    if (found) {
      this.localHost = found;
      this.setLocalReachable(true);
      return;
    }
    if (this.stopped) return;
    this.setLocalReachable(false);
    this.probeTimer = setTimeout(() => void this.probeLocal(), LOCAL_PROBE_INTERVAL_MS);
    this.probeTimer.unref?.();
  }

  private setLocalReachable(reachable: boolean): void {
    if (this.stopped || this.localReachable === reachable) return;
    this.localReachable = reachable;
    this.emit("local", reachable, this.localTarget);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    clearTimeout(this.probeTimer);
    clearInterval(this.tokenTimer);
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
    this.streams = new StreamMux(ws, { idleTimeoutMs: 120_000, onlyWhenStalled: true });

    ws.on("open", () => {
      this.send({
        type: "HELLO",
        version: PROTOCOL_VERSION,
        os: platform(),
        protocol: this.options.protocol ?? "http",
        capabilities: Object.values(CAPABILITIES),
      });
      if (this.token) {
        this.send({ type: "AUTH", token: this.token });
      }
      this.send({
        type: "REGISTER",
        subdomain: this.options.subdomain ?? this.lastSubdomain,
        tunnelId: this.tunnelId,
      });
      this.armLivenessTimer();
    });

    ws.on("message", (data, isBinary) => this.onMessage(data, isBinary));

    ws.on("ping", () => this.armLivenessTimer());

    ws.on("error", (err) => {
      this.lastFailure = describeConnectError(err, this.options.serverUrl);
      this.log.warn({ err: err.message }, "websocket error");
    });

    ws.on("close", (code, reasonBuf) => {
      this.clearLivenessTimer();
      const reason = this.lastFailure ?? (reasonBuf.toString() || `connection closed (${code})`);
      this.lastFailure = undefined;
      if (this.connectedAt !== undefined) {
        if (Date.now() - this.connectedAt >= STABLE_CONNECTION_MS) this.reconnectAttempt = 0;
        this.connectedAt = undefined;
        this.lostAt = Date.now();
      }
      // Every in-flight local stream must stop immediately: the far side of
      // each of them is gone.
      this.abortAllStreams(new Error(`tunnel connection lost: ${reason}`));
      this.emit("disconnected", reason);
      if (!this.stopped) this.scheduleReconnect(reason);
    });
  }

  private scheduleReconnect(reason: string): void {
    this.reconnectAttempt += 1;
    const backoff = Math.min(
      BASE_RECONNECT_DELAY_MS * 2 ** (this.reconnectAttempt - 1),
      MAX_RECONNECT_DELAY_MS,
    );
    // ±25% jitter so a fleet of clients doesn't stampede a restarting server.
    const delayMs = Math.round(backoff * (0.75 + Math.random() * 0.5));
    this.emit("reconnecting", this.reconnectAttempt, delayMs, reason);
    this.reconnectTimer = setTimeout(() => this.connect(), delayMs);
  }

  private armLivenessTimer(): void {
    this.clearLivenessTimer();
    this.livenessTimer = setTimeout(() => {
      this.log.warn({}, "no heartbeat from server; terminating connection");
      this.ws?.terminate();
    }, SERVER_LIVENESS_TIMEOUT_MS);
    this.livenessTimer.unref?.();
  }

  private clearLivenessTimer(): void {
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = undefined;
  }

  private onMessage(data: WebSocket.RawData, isBinary: boolean): void {
    let message: ProtocolMessage;
    try {
      if (isBinary) {
        const { streamId, chunk } = decodeDataFrame(data);
        this.streams?.write(streamId, chunk);
        return;
      }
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
        const resumed =
          this.tunnelId === message.tunnelId && this.lastSubdomain === message.subdomain;
        this.tunnelId = message.tunnelId;
        this.lastSubdomain = message.subdomain;
        // Normalized: it ends up in the terminal and on the clipboard.
        this.publicUrl = new URL(message.url).href.replace(/\/$/, "");
        this.connectedAt = Date.now();
        this.lostAt = undefined;
        if (this.streams) {
          this.streams.flowControl =
            message.capabilities?.includes(CAPABILITIES.streams) ?? false;
        }
        this.emit(
          "connected",
          {
            tunnelId: message.tunnelId,
            subdomain: message.subdomain,
            url: this.publicUrl,
            protocol: this.options.protocol ?? "http",
          },
          resumed,
        );
        void this.renewTokenIfNeeded();
        return;
      }

      case "REGISTER_ERROR":
        if (this.options.renewToken && /token expired/.test(message.reason) && !this.stopped) {
          void this.recoverFromExpiry(message.reason);
          return;
        }
        if (this.shouldRetryRegistration(message.reason)) {
          this.lastFailure = message.reason;
          this.ws?.close(1000);
          return;
        }
        this.failRegistration(message.reason);
        return;

      case "HTTP_REQUEST":
        void this.handleHttpRequest(message);
        return;

      case "DATA_CHUNK":
        this.streams?.write(message.streamId, Buffer.from(message.chunk, "base64"));
        return;

      case "STREAM_END":
        if (message.error) {
          // The external client vanished: abort local work for this stream.
          this.streams?.destroy(message.streamId, new Error("stream aborted by server"));
          this.inflight.get(message.streamId)?.abort.abort();
        } else {
          this.streams?.end(message.streamId);
        }
        return;

      case "WINDOW_UPDATE":
        this.streams?.grant(message.streamId, message.bytes);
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

  /** Retrying with the same inputs would loop against a deliberate refusal. */
  private failRegistration(reason: string): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    clearTimeout(this.probeTimer);
    clearInterval(this.tokenTimer);
    this.emit("error", new Error(`registration failed: ${reason}`));
    this.ws?.close(1000);
    this.emitClosed();
  }

  /** The token ran out first, e.g. while the laptop was asleep. */
  private async recoverFromExpiry(reason: string): Promise<void> {
    this.lastFailure = "signing in again";
    if ((await this.renewTokenIfNeeded(true)) === "refused") this.failRegistration(reason);
  }

  /**
   * Some refusals heal by themselves: the server is restarting, or it still
   * holds our name for the connection we just lost.
   */
  private shouldRetryRegistration(reason: string): boolean {
    if (/server is shutting down/.test(reason)) return true;
    if (this.lostAt === undefined) return false;
    if (!/^subdomain "/.test(reason)) return false;
    if (!this.options.subdomain && !/already in use|recently disconnected/.test(reason)) {
      // The server will not give an assigned name again; take a new one.
      this.lastSubdomain = undefined;
      return true;
    }
    if (!/already in use|recently disconnected/.test(reason)) return false;
    if (Date.now() - this.lostAt < RECLAIM_WINDOW_MS) return true;
    // Somebody else has the name. Only a name the user picked is worth
    // stopping for; an assigned one is replaced by a new one.
    if (this.options.subdomain) return false;
    this.lastSubdomain = undefined;
    this.tunnelId = undefined;
    return true;
  }

  private async handleHttpRequest(message: HttpRequestMessage): Promise<void> {
    const { streamId } = message;
    // Held on to: after a reconnect `this.streams` belongs to another socket.
    const streams = this.streams;
    if (!streams) return;
    const abort = new AbortController();
    const startedAt = Date.now();
    this.inflight.set(streamId, {
      abort,
      method: message.method,
      path: message.path,
      startedAt,
    });

    const body = new PassThrough();
    streams.register(streamId, body);

    const headers = this.toLocalHeaders(message.headers);
    // What follows an upgrade request is the new protocol, never a body.
    if (message.upgrade) delete headers["content-length"];
    const hasBody =
      !message.upgrade &&
      (!BODYLESS_METHODS.has(message.method.toUpperCase()) ||
        headers["content-length"] !== undefined);
    // Node adds no framing of its own to e.g. DELETE, and the app would read an
    // unframed body as the next request, written by whoever sent this one.
    if (hasBody && headers["content-length"] === undefined) {
      headers["transfer-encoding"] = "chunked";
    }

    if (!hasBody) {
      // Nothing will read this stream; drain it so buffered chunks
      // (and the registry entry) cannot pile up.
      body.resume();
    }

    let status = 502;
    let reported = false;
    let answered = false;
    const report = (): void => {
      if (reported) return;
      reported = true;
      this.emit("request", {
        id: streamId,
        method: message.method,
        path: message.path + (message.query ? `?${message.query}` : ""),
        status,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      });
    };

    try {
      const { response, upgraded } = await requestLocal({
        host: this.localHost,
        port: this.options.localPort,
        method: message.method.toUpperCase(),
        path: message.path + (message.query ? `?${message.query}` : ""),
        headers,
        body: hasBody ? body : undefined,
        upgrade: message.upgrade,
        signal: abort.signal,
        headersTimeoutMs: LOCAL_HEADERS_TIMEOUT_MS,
      });
      this.setLocalReachable(true);

      // The server drops the whole tunnel over a malformed message, so one odd
      // response must be caught here, where it costs only its own request.
      const head = httpResponseMessageSchema.safeParse({
        type: "HTTP_RESPONSE",
        streamId,
        status: response.statusCode,
        headers: this.toWireHeaders(collectHeaders(response.rawHeaders)),
      });
      if (!head.success) {
        (upgraded ?? response).destroy();
        throw new Error("the response headers are invalid or too large");
      }

      status = head.data.status;
      this.send(head.data);
      answered = true;

      if (upgraded) {
        // From now on the visitor's bytes go straight to the app's socket.
        streams.register(streamId, upgraded);
        report();
        await streams.pump(upgraded, streamId);
      } else {
        await streams.pump(response, streamId);
      }
    } catch (err) {
      // Too late for an error page: the pump has already told the server that
      // the rest of this response is not coming.
      if (answered) return;
      status = 502;
      if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") void this.probeLocal();
      this.sendBadGateway(streamId, err);
    } finally {
      this.inflight.delete(streamId);
      // The app may answer without reading the whole upload. Throw the rest
      // away, or the visitor's connection would stay blocked on it.
      body.unpipe();
      body.resume();
      report();
    }
  }

  private sendBadGateway(streamId: string, err: unknown): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const detail = err instanceof Error ? err.message : String(err);
    const bodyText = `Wishtunnel: could not reach local service on ${formatHost(this.localHost)}:${this.options.localPort} (${detail})`;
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
      // Already answered by the public server; repeating it only adds delay.
      if (lower === "expect") continue;
      out[lower] = value;
    }
    // Point the local vhost at the local service.
    out.host = `${formatHost(this.localHost)}:${this.options.localPort}`;
    return out;
  }

  private toWireHeaders(headers: WireHeaders): WireHeaders {
    const wire: WireHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
      if (!HOP_BY_HOP.has(key)) wire[key] = value;
    }
    if (typeof wire.location === "string" && this.publicUrl) {
      const local = { host: this.localHost, port: this.options.localPort };
      wire.location = rewriteLocation(wire.location, local, this.publicUrl);
    }
    return wire;
  }

  private send(message: ProtocolMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(encodeMessage(message));
  }

  private abortAllStreams(err: Error): void {
    this.streams?.destroyAll(err);
    for (const inflightRequest of this.inflight.values()) {
      inflightRequest.abort.abort();
    }
    this.inflight.clear();
  }
}

export { randomUUID as newStreamId };
export type { RequestLogEntry, TunnelInfo } from "@wishtunnel/types";
