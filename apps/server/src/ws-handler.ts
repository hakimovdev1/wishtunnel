import { randomUUID } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import {
  CAPABILITIES,
  MessageParser,
  ProtocolError,
  decodeDataFrame,
  encodeMessage,
  type ProtocolMessage,
  type HelloMessage,
  type RegisterMessage,
} from "@wishtunnel/protocol";
import { StreamMux, type Logger } from "@wishtunnel/utils";
import { accountOf, scheduleTokenExpiry, verifyHs256Jwt, type JwtClaims } from "./auth";
import type { ServerConfig } from "./config";
import type { ConnectionManager } from "./connection-manager";
import type { Revocations } from "./revocations";
import { type Tunnel } from "./connection-manager";
import {
  accountSubdomain,
  generateSubdomain,
  isGeneratedSubdomain,
  isValidSubdomain,
} from "./subdomains";
import {
  abortTunnelStreams,
  handleProxyUpgrade,
  onTunnelDataChunk,
  onTunnelHttpResponse,
  onTunnelStreamEnd,
} from "./proxy";

export const TUNNEL_WS_PATH = "/_tunnel";

/** Where users are sent to obtain a personal auth token. */
export const TOKEN_HELP_URL = "https://t.me/wishtunnel_bot";

/** Handshake must complete (HELLO -> [AUTH] -> REGISTER) within this window. */
const HANDSHAKE_TIMEOUT_MS = 10_000;

const SIGNED_OUT = "you signed out in Telegram";

interface Session {
  socket: WebSocket;
  hello?: HelloMessage;
  authenticated: boolean;
  /** Verified JWT claims when the server runs in authenticated mode. */
  claims?: JwtClaims;
  tunnel?: Tunnel;
  handshakeTimer?: NodeJS.Timeout;
  /** Cancels the scheduled close for when the presented token's `exp` passes. */
  tokenExpiry?: { cancel: () => void };
}

export interface TunnelGatewayDeps {
  config: ServerConfig;
  manager: ConnectionManager;
  revocations: Revocations;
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
  private readonly revocations: Revocations;
  private readonly log: Logger;
  private heartbeatTimer?: NodeJS.Timeout;
  private accepting = true;

  constructor(deps: TunnelGatewayDeps) {
    this.config = deps.config;
    this.manager = deps.manager;
    this.revocations = deps.revocations;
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
      if (pathname !== TUNNEL_WS_PATH && this.accepting) {
        handleProxyUpgrade(request, socket, head, {
          config: this.config,
          manager: this.manager,
          log: this.log,
          isShuttingDown: () => !this.accepting,
        });
        return;
      }
      if (!this.accepting) {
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

    ws.on("message", (data, isBinary) => {
      // Whatever was still on its way when we hung up no longer matters.
      if (ws.readyState !== ws.OPEN) return;
      let message: ProtocolMessage;
      try {
        if (isBinary && session.tunnel?.responses.flowControl) {
          const { streamId, chunk } = decodeDataFrame(data);
          session.tunnel.responses.write(streamId, chunk);
          return;
        }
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
          vipMaxLifetimeSec: this.config.jwtVipMaxLifetimeSec,
        });
        const rejection = result.valid
          ? this.rejectClaims(session, result.payload)
          : result.reason;
        if (!result.valid || rejection) {
          this.log.warn({ reason: rejection }, "rejected AUTH token");
          this.send(session.socket, {
            type: "REGISTER_ERROR",
            reason: `authentication failed: ${rejection}, you can get your token from ${TOKEN_HELP_URL}`,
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

      case "WINDOW_UPDATE":
        session.tunnel?.responses.grant(message.streamId, message.bytes);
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

  /** Why a correctly signed token is still not acceptable here, if so. */
  private rejectClaims(session: Session, claims: JwtClaims): string | undefined {
    if (claims.use !== undefined && claims.use !== "access") return "not an access token";
    if (this.revocations.isRevoked(claims)) return SIGNED_OUT;
    // A live session may renew its token, but not change hands.
    if (session.tunnel && session.tunnel.owner !== accountOf(claims)) {
      return "token belongs to another account";
    }
    return undefined;
  }

  /** The account's own names, in the order they are handed out. */
  private *namesOf(owner: string | undefined): Generator<string> {
    const { jwtSecret, maxTunnelsPerUser, vipMaxTunnelsPerUser } = this.config;
    if (!owner || !jwtSecret) return;
    // A few spare ones, in case another account is already using a name.
    const count = Math.max(maxTunnelsPerUser, vipMaxTunnelsPerUser) + 5;
    for (let index = 0; index < count; index++) yield accountSubdomain(owner, index, jwtSecret);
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

    const owner = accountOf(session.claims);
    let subdomain: string | undefined;
    let tunnelId: string = randomUUID();
    let resumed = false;

    // 1. A reconnecting client reclaims its subdomain. Its previous socket may
    //    still look alive here: a dropped link is only noticed after missed
    //    heartbeats, long after the client is back.
    if (message.tunnelId) {
      const previous = this.manager.getByTunnelId(message.tunnelId);
      if (!previous) {
        subdomain = this.manager.claimReservation(message.tunnelId, owner);
        // An id reserved for someone else must not be adopted: registering
        // under it would release their reservation.
        if (subdomain || !this.manager.hasReservation(message.tunnelId)) {
          tunnelId = message.tunnelId;
        }
      } else if (previous.owner === owner) {
        tunnelId = message.tunnelId;
        subdomain = previous.subdomain;
        resumed = true;
        this.supersede(previous);
      }
    }

    const limit =
      session.claims?.plan === "vip"
        ? this.config.vipMaxTunnelsPerUser
        : this.config.maxTunnelsPerUser;
    if (owner && !resumed && this.manager.countOwnedBy(owner) >= limit) {
      this.registerError(
        ws,
        `tunnel limit reached: your account already has ${limit} open, close one and try again`,
      );
      return;
    }

    // 2. Otherwise honor an explicit request if valid and free.
    if (!subdomain && message.subdomain) {
      const requested = message.subdomain.toLowerCase();
      if (!isValidSubdomain(requested)) {
        const reason = requested.length < 5 ? `subdomain "${requested}" must be at least 5 characters long` : `subdomain "${requested}" is invalid or reserved`;
        this.registerError(ws, reason);
        return;
      }
      if (owner && isGeneratedSubdomain(requested) && ![...this.namesOf(owner)].includes(requested)) {
        // It may be the permanent address of a user who is offline right now.
        this.registerError(ws, `subdomain "${requested}" belongs to another account`);
        return;
      }
      const state = this.manager.subdomainState(requested);
      if (state === "active") {
        this.registerError(ws, `subdomain "${requested}" is already in use`);
        return;
      }
      if (state === "reserved" && !this.manager.releaseOwnReservation(requested, owner)) {
        this.registerError(
          ws,
          `subdomain "${requested}" is held for a recently disconnected tunnel; try again in a minute`,
        );
        return;
      }
      subdomain = requested;
    }

    // 3. An account's tunnels get the same names every time.
    if (!subdomain) {
      for (const name of this.namesOf(owner)) {
        this.manager.releaseOwnReservation(name, owner);
        if (!this.manager.isSubdomainAvailable(name)) continue;
        subdomain = name;
        break;
      }
    }

    // 4. Fall back to a random name.
    if (!subdomain) {
      do {
        subdomain = generateSubdomain();
      } while (!this.manager.isSubdomainAvailable(subdomain));
    }

    const offered = new Set(session.hello.capabilities);
    const agreed = Object.values(CAPABILITIES).filter((name) => offered.has(name));
    const responses = new StreamMux(ws, {
      idleTimeoutMs: this.config.streamIdleTimeoutMs,
      onlyWhenStalled: true,
    });
    responses.flowControl = agreed.includes(CAPABILITIES.streams);

    const tunnel: Tunnel = {
      tunnelId,
      subdomain,
      owner,
      url: `${this.config.publicScheme}://${subdomain}.${this.config.domain}`,
      protocol: session.hello.protocol,
      socket: ws,
      responses,
      pending: new Map(),
      supportsWebSocket: agreed.includes(CAPABILITIES.websocket),
      upgraded: new Set(),
      upgradeRate: { count: 0, resetAt: 0 },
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
      ...(agreed.length > 0 && { capabilities: agreed }),
    });
  }

  /** Retire a tunnel whose client has already come back on a new socket. */
  private supersede(previous: Tunnel): void {
    this.detach(previous);
    previous.socket.terminate();
  }

  /** Take a tunnel offline right away, whatever its socket does next. */
  private detach(tunnel: Tunnel): void {
    const session = this.sessions.get(tunnel.socket);
    if (session) session.tunnel = undefined;
    abortTunnelStreams(tunnel);
    this.manager.unregister(tunnel, { reserve: false });
  }

  /**
   * A token verified at AUTH time must not outlive its `exp` just because the
   * socket stayed open: tokens are short-lived on purpose (minutes to months,
   * depending on tier), so the session is torn down the moment the token
   * lapses and the user is told to fetch a fresh one.
   */
  private armTokenExpiry(session: Session, claims: JwtClaims): void {
    session.tokenExpiry?.cancel();
    session.tokenExpiry = scheduleTokenExpiry(
      claims,
      () => {
        this.log.info({ sub: claims.sub, jti: claims.jti }, "closing session: token expired");
        this.send(session.socket, {
          type: "REGISTER_ERROR",
          reason: `authentication failed: token expired, get a fresh token from ${TOKEN_HELP_URL}`,
        });
        session.socket.close(1008, "token expired");
      },
      { clockToleranceSec: this.config.jwtClockToleranceSec },
    );
  }

  /** Close everything an account has open, tunnels and half-finished handshakes alike. */
  signOut(account: string): void {
    for (const session of this.sessions.values()) {
      if (accountOf(session.claims) !== account) continue;
      // Do not rely on the client to hang up: it may be the thief's.
      session.authenticated = false;
      session.claims = undefined;
      if (session.tunnel) this.detach(session.tunnel);
      this.registerError(session.socket, `authentication failed: ${SIGNED_OUT}`);
    }
  }

  private registerError(ws: WebSocket, reason: string): void {
    this.send(ws, { type: "REGISTER_ERROR", reason });
    ws.close(1008, reason.slice(0, 120));
  }

  private onClose(session: Session, code: number): void {
    if (session.handshakeTimer) clearTimeout(session.handshakeTimer);
    session.tokenExpiry?.cancel();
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
