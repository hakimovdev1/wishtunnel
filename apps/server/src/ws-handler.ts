import { randomUUID } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import {
  MessageParser,
  ProtocolError,
  encodeMessage,
  type ProtocolMessage,
  type HelloMessage,
  type RegisterMessage,
} from "@wishtunnel/protocol";
import { StreamRegistry, type Logger } from "@wishtunnel/utils";
import { millisUntilExpiry, verifyHs256Jwt, type JwtClaims } from "./auth";
import type { ServerConfig } from "./config";
import type { ConnectionManager } from "./connection-manager";
import { type Tunnel } from "./connection-manager";
import { generateSubdomain, isValidSubdomain } from "./subdomains";
import {
  abortTunnelStreams,
  onTunnelDataChunk,
  onTunnelHttpResponse,
  onTunnelStreamEnd,
} from "./proxy";

export const TUNNEL_WS_PATH = "/_tunnel";

/** Where users are sent to obtain a personal auth token. */
export const TOKEN_HELP_URL = "https://t.me/wishtunnel_bot";

/** Handshake must complete (HELLO -> [AUTH] -> REGISTER) within this window. */
const HANDSHAKE_TIMEOUT_MS = 10_000;

/** setTimeout overflows past 2^31-1 ms and would fire immediately. */
const MAX_TIMER_MS = 2_147_483_647;

interface Session {
  socket: WebSocket;
  hello?: HelloMessage;
  authenticated: boolean;
  /** Verified JWT claims when the server runs in authenticated mode. */
  claims?: JwtClaims;
  tunnel?: Tunnel;
  handshakeTimer?: NodeJS.Timeout;
  /** Fires when the presented token's `exp` passes mid-session. */
  tokenExpiryTimer?: NodeJS.Timeout;
}

export interface TunnelGatewayDeps {
  config: ServerConfig;
  manager: ConnectionManager;
  log: Logger;
}

/**
 * Accepts CLI WebSocket connections on /_tunnel, runs the registration state
 * machine, enforces heartbeats, and dispatches multiplexed stream traffic.
 */
export class TunnelGateway {
  private readonly wss: WebSocketServer;
  private readonly parser = new MessageParser();
  private readonly sessions = new Map<WebSocket, Session>();
  private readonly config: ServerConfig;
  private readonly manager: ConnectionManager;
  private readonly log: Logger;
  private heartbeatTimer?: NodeJS.Timeout;
  private accepting = true;

  constructor(deps: TunnelGatewayDeps) {
    this.config = deps.config;
    this.manager = deps.manager;
    this.log = deps.log;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 1024 * 1024,
      perMessageDeflate: false,
    });
  }

  attach(server: HttpServer): void {
    server.on("upgrade", (request, socket, head) => {
      let pathname = "";
      try {
        pathname = new URL(request.url ?? "/", "http://placeholder").pathname;
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== TUNNEL_WS_PATH || !this.accepting) {
        socket.write("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        this.wss.emit("connection", ws, request);
      });
    });

    this.wss.on("connection", (ws) => this.onConnection(ws));
    this.startHeartbeat();
  }

  private onConnection(ws: WebSocket): void {
    const session: Session = { socket: ws, authenticated: false };
    this.sessions.set(ws, session);

    session.handshakeTimer = setTimeout(() => {
      if (!session.tunnel) {
        this.log.warn("closing socket: handshake timeout");
        ws.close(1008, "handshake timeout");
      }
    }, HANDSHAKE_TIMEOUT_MS);
    session.handshakeTimer.unref?.();

    ws.on("message", (data) => {
      let message: ProtocolMessage;
      try {
        message = this.parser.parse(data);
      } catch (err) {
        // Malicious or corrupt payload: cut the connection immediately.
        const reason = err instanceof ProtocolError ? err.code : "parse failure";
        this.log.warn({ reason }, "disconnecting client: invalid payload");
        ws.close(1008, "invalid payload");
        return;
      }
      try {
        this.dispatch(session, message);
      } catch (err) {
        this.log.error({ err }, "error handling tunnel message");
        ws.close(1011, "internal error");
      }
    });

    ws.on("pong", () => {
      if (session.tunnel) session.tunnel.missedPongs = 0;
    });

    ws.on("close", (code) => this.onClose(session, code));
    ws.on("error", (err) => {
      this.log.warn({ err: err.message }, "tunnel socket error");
    });
  }

  private dispatch(session: Session, message: ProtocolMessage): void {
    switch (message.type) {
      case "HELLO":
        session.hello = message;
        return;

      case "AUTH": {
        if (!this.config.jwtSecret) {
          // Anonymous mode: any token is accepted but unused.
          session.authenticated = true;
          return;
        }
        const result = verifyHs256Jwt(message.token, this.config.jwtSecret, {
          issuer: this.config.jwtIssuer,
          audience: this.config.jwtAudience,
          clockToleranceSec: this.config.jwtClockToleranceSec,
          requireExpiry: this.config.jwtRequireExpiry,
          maxLifetimeSec: this.config.jwtMaxLifetimeSec,
        });
        if (!result.valid) {
          this.log.warn({ reason: result.reason }, "rejected AUTH token");
          this.send(session.socket, {
            type: "REGISTER_ERROR",
            reason: `authentication failed: ${result.reason}, you can get your token from ${TOKEN_HELP_URL}`,
          });
          session.socket.close(1008, "authentication failed");
          return;
        }
        session.authenticated = true;
        session.claims = result.payload;
        this.armTokenExpiry(session, result.payload);
        this.log.info(
          {
            sub: result.payload.sub,
            plan: result.payload.plan,
            jti: result.payload.jti,
            exp: result.payload.exp,
          },
          "client authenticated",
        );
        return;
      }

      case "REGISTER":
        this.handleRegister(session, message);
        return;

      case "HTTP_RESPONSE":
        if (session.tunnel) onTunnelHttpResponse(session.tunnel, message, this.log);
        return;

      case "DATA_CHUNK":
        if (session.tunnel) onTunnelDataChunk(session.tunnel, message);
        return;

      case "STREAM_END":
        if (session.tunnel) onTunnelStreamEnd(session.tunnel, message);
        return;

      case "PING":
        this.send(session.socket, { type: "PONG", ts: message.ts });
        return;

      case "PONG":
        if (session.tunnel) session.tunnel.missedPongs = 0;
        return;

      // Client-only messages have no business arriving here; a well-behaved
      // peer never sends them, so treat them as protocol violations.
      case "REGISTER_SUCCESS":
      case "REGISTER_ERROR":
      case "HTTP_REQUEST":
      case "DISCONNECT":
        this.log.warn({ type: message.type }, "unexpected message direction");
        session.socket.close(1008, "unexpected message");
        return;
    }
  }

  private handleRegister(session: Session, message: RegisterMessage): void {
    const ws = session.socket;

    if (!session.hello) {
      this.registerError(ws, "REGISTER before HELLO");
      return;
    }
    if (session.tunnel) {
      this.registerError(ws, "already registered");
      return;
    }
    if (this.config.jwtSecret && !session.authenticated) {
      this.registerError(ws, `authentication required, get your token from ${TOKEN_HELP_URL}`);
      return;
    }
    if (!this.accepting) {
      this.registerError(ws, "server is shutting down");
      return;
    }

    let subdomain: string | undefined;

    // 1. A reconnecting client reclaims its reserved subdomain.
    if (message.tunnelId) {
      subdomain = this.manager.claimReservation(message.tunnelId);
    }

    // 2. Otherwise honor an explicit request if valid and free.
    if (!subdomain && message.subdomain) {
      const requested = message.subdomain.toLowerCase();
      if (!isValidSubdomain(requested)) {
        const reason = requested.length < 5 ? `subdomain "${requested}" must be at least 5 characters long` : `subdomain "${requested}" is invalid or reserved`;
        this.registerError(ws, reason);
        return;
      }
      const state = this.manager.subdomainState(requested);
      if (state === "active") {
        this.registerError(ws, `subdomain "${requested}" is already in use`);
        return;
      }
      if (state === "reserved") {
        this.registerError(
          ws,
          `subdomain "${requested}" is held for a recently disconnected tunnel; try again in a minute`,
        );
        return;
      }
      subdomain = requested;
    }

    // 3. Fall back to a generated name.
    if (!subdomain) {
      do {
        subdomain = generateSubdomain();
      } while (!this.manager.isSubdomainAvailable(subdomain));
    }

    const tunnelId = message.tunnelId ?? randomUUID();
    const tunnel: Tunnel = {
      tunnelId,
      subdomain,
      url: `${this.config.publicScheme}://${subdomain}.${this.config.domain}`,
      protocol: session.hello.protocol,
      socket: ws,
      responses: new StreamRegistry({ idleTimeoutMs: this.config.streamIdleTimeoutMs }),
      pending: new Map(),
      missedPongs: 0,
    };

    session.tunnel = tunnel;
    if (session.handshakeTimer) clearTimeout(session.handshakeTimer);
    this.manager.register(tunnel);

    this.send(ws, {
      type: "REGISTER_SUCCESS",
      tunnelId,
      subdomain,
      url: tunnel.url,
    });
  }

  /**
   * A token verified at AUTH time must not outlive its `exp` just because the
   * socket stayed open: tokens are short-lived (~6h) on purpose, so the
   * session is torn down the moment the token lapses and the user is told to
   * fetch a fresh one.
   */
  private armTokenExpiry(session: Session, claims: JwtClaims): void {
    const remainingMs = millisUntilExpiry(claims, {
      clockToleranceSec: this.config.jwtClockToleranceSec,
    });
    if (remainingMs === undefined) return;

    if (session.tokenExpiryTimer) clearTimeout(session.tokenExpiryTimer);
    session.tokenExpiryTimer = setTimeout(
      () => {
        this.log.info({ sub: claims.sub, jti: claims.jti }, "closing session: token expired");
        this.send(session.socket, {
          type: "REGISTER_ERROR",
          reason: `authentication failed: token expired, get a fresh token from ${TOKEN_HELP_URL}`,
        });
        session.socket.close(1008, "token expired");
      },
      Math.min(remainingMs, MAX_TIMER_MS),
    );
    session.tokenExpiryTimer.unref?.();
  }

  private registerError(ws: WebSocket, reason: string): void {
    this.send(ws, { type: "REGISTER_ERROR", reason });
    ws.close(1008, reason.slice(0, 120));
  }

  private onClose(session: Session, code: number): void {
    if (session.handshakeTimer) clearTimeout(session.handshakeTimer);
    if (session.tokenExpiryTimer) clearTimeout(session.tokenExpiryTimer);
    this.sessions.delete(session.socket);
    const tunnel = session.tunnel;
    if (!tunnel) return;
    abortTunnelStreams(tunnel);
    // Reserve the subdomain only for *abnormal* disconnects (network blip,
    // crash) so the same client can resume. A clean close (1000/1001 — the
    // user hit Ctrl+C) frees the subdomain immediately for everyone else.
    const cleanClose = code === 1000 || code === 1001;
    this.manager.unregister(tunnel, { reserve: this.accepting && !cleanClose });
  }

  /**
   * Strict heartbeat: ping every interval, terminate after 2 missed pongs.
   */
  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      for (const tunnel of this.manager.all()) {
        if (tunnel.missedPongs >= 2) {
          this.log.warn(
            { tunnelId: tunnel.tunnelId, subdomain: tunnel.subdomain },
            "terminating tunnel: missed heartbeats",
          );
          tunnel.socket.terminate();
          continue;
        }
        tunnel.missedPongs += 1;
        tunnel.socket.ping();
      }
    }, this.config.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  /** Phase 1 of graceful shutdown: refuse new tunnels and registrations. */
  stopAccepting(): void {
    this.accepting = false;
  }

  /** Phase 2: notify every CLI and close all sockets. */
  async shutdown(reason: string): Promise<void> {
    this.stopAccepting();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);

    for (const tunnel of this.manager.all()) {
      this.send(tunnel.socket, { type: "DISCONNECT", reason });
      tunnel.socket.close(1001, "server shutting down");
    }

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });

    // Anything still lingering gets terminated hard.
    for (const session of this.sessions.values()) {
      session.socket.terminate();
    }
    this.sessions.clear();
  }

  private send(ws: WebSocket, message: ProtocolMessage): void {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(encodeMessage(message));
  }
}
