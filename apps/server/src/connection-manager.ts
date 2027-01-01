import type { WebSocket } from "ws";
import type { ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Logger, StreamMux } from "@wishtunnel/utils";
import type { TunnelProtocol } from "@wishtunnel/protocol";

/** Bookkeeping for one public HTTP request in flight through a tunnel. */
export interface PendingHttpRequest {
  streamId: string;
  response: ServerResponse;
  method: string;
  path: string;
  startedAt: number;
  headersSent: boolean;
  /** Set when the visitor asked to switch to WebSocket. */
  upgrade?: { socket: Duplex; head: Buffer };
  /**
   * Fires 504 if the CLI never produces response headers. Armed only once the
   * request body is fully sent, so a slow upload is not mistaken for a hang.
   */
  headerTimer?: NodeJS.Timeout;
}

export interface Tunnel {
  tunnelId: string;
  subdomain: string;
  /** Token subject that opened the tunnel; undefined on anonymous servers. */
  owner?: string;
  url: string;
  protocol: TunnelProtocol;
  socket: WebSocket;
  /** Response writables keyed by streamId (post-headers phase). */
  responses: StreamMux;
  /** Requests waiting for (or streaming) their response. */
  pending: Map<string, PendingHttpRequest>;
  /** Whether the CLI can carry WebSocket connections. */
  supportsWebSocket: boolean;
  /** Streams that switched protocols; these stay open for hours. */
  upgraded: Set<string>;
  /** Upgrade attempts in the current rate-limit window. */
  upgradeRate: { count: number; resetAt: number };
  missedPongs: number;
}

interface Reservation {
  subdomain: string;
  owner?: string;
  timer: NodeJS.Timeout;
}

/**
 * Owns the TunnelId -> WebSocket mapping and the per-tunnel stream
 * bookkeeping. Also keeps short-lived subdomain reservations so a CLI that
 * loses its connection can reclaim the same URL on reconnect.
 */
export class ConnectionManager {
  private readonly bySubdomain = new Map<string, Tunnel>();
  private readonly byTunnelId = new Map<string, Tunnel>();
  private readonly reservations = new Map<string, Reservation>();
  /** Reverse index: reserved subdomain -> tunnelId, for O(1) availability checks. */
  private readonly reservedSubdomains = new Map<string, string>();

  constructor(
    private readonly log: Logger,
    private readonly reconnectGraceMs: number,
  ) {}

  register(tunnel: Tunnel): void {
    // Reclaiming a reservation consumes it.
    this.releaseReservation(tunnel.tunnelId);
    this.bySubdomain.set(tunnel.subdomain, tunnel);
    this.byTunnelId.set(tunnel.tunnelId, tunnel);
    this.log.info(
      { tunnelId: tunnel.tunnelId, subdomain: tunnel.subdomain },
      "tunnel registered",
    );
  }

  unregister(tunnel: Tunnel, options: { reserve: boolean }): void {
    if (this.bySubdomain.get(tunnel.subdomain) === tunnel) {
      this.bySubdomain.delete(tunnel.subdomain);
    }
    if (this.byTunnelId.get(tunnel.tunnelId) === tunnel) {
      this.byTunnelId.delete(tunnel.tunnelId);
    }
    if (options.reserve) {
      this.reserve(tunnel.tunnelId, tunnel.subdomain, tunnel.owner);
    }
    this.log.info(
      { tunnelId: tunnel.tunnelId, subdomain: tunnel.subdomain, reserved: options.reserve },
      "tunnel unregistered",
    );
  }

  /** Hold a subdomain for a disconnected tunnel for the reconnect window. */
  private reserve(tunnelId: string, subdomain: string, owner?: string): void {
    this.releaseReservation(tunnelId);
    const timer = setTimeout(() => {
      this.releaseReservation(tunnelId);
    }, this.reconnectGraceMs);
    timer.unref?.();
    this.reservations.set(tunnelId, { subdomain, owner, timer });
    this.reservedSubdomains.set(subdomain, tunnelId);
  }

  /** Drop a reservation (expired, reclaimed, or superseded). */
  private releaseReservation(tunnelId: string): void {
    const reservation = this.reservations.get(tunnelId);
    if (!reservation) return;
    clearTimeout(reservation.timer);
    this.reservations.delete(tunnelId);
    if (this.reservedSubdomains.get(reservation.subdomain) === tunnelId) {
      this.reservedSubdomains.delete(reservation.subdomain);
    }
  }

  /** Returns the reserved subdomain for a reconnecting tunnelId, if any. */
  claimReservation(tunnelId: string, owner?: string): string | undefined {
    const reservation = this.reservations.get(tunnelId);
    return reservation?.owner === owner ? reservation?.subdomain : undefined;
  }

  /** How many live tunnels an account has. */
  countOwnedBy(owner: string): number {
    let count = 0;
    for (const tunnel of this.byTunnelId.values()) if (tunnel.owner === owner) count += 1;
    return count;
  }

  /** Whether a reservation exists under this id, no matter whose it is. */
  hasReservation(tunnelId: string): boolean {
    return this.reservations.has(tunnelId);
  }

  /**
   * Give up a reservation because its owner came back without the tunnelId
   * (the CLI process was restarted). Anonymous reservations prove nothing
   * about identity, so they can only be reclaimed by tunnelId.
   */
  releaseOwnReservation(subdomain: string, owner: string | undefined): boolean {
    const tunnelId = this.reservedSubdomains.get(subdomain);
    if (!owner || !tunnelId || this.reservations.get(tunnelId)?.owner !== owner) return false;
    this.releaseReservation(tunnelId);
    return true;
  }

  /** Whether a subdomain is free, actively tunneled, or held for a reconnect. */
  subdomainState(subdomain: string): "free" | "active" | "reserved" {
    if (this.bySubdomain.has(subdomain)) return "active";
    if (this.reservedSubdomains.has(subdomain)) return "reserved";
    return "free";
  }

  isSubdomainAvailable(subdomain: string): boolean {
    return this.subdomainState(subdomain) === "free";
  }

  getBySubdomain(subdomain: string): Tunnel | undefined {
    return this.bySubdomain.get(subdomain);
  }

  getByTunnelId(tunnelId: string): Tunnel | undefined {
    return this.byTunnelId.get(tunnelId);
  }

  all(): Tunnel[] {
    return [...this.byTunnelId.values()];
  }

  get tunnelCount(): number {
    return this.byTunnelId.size;
  }

  /**
   * Streams worth waiting for at shutdown, across every tunnel. WebSockets are
   * left out: they never finish by themselves.
   */
  get activeStreamCount(): number {
    let count = 0;
    for (const tunnel of this.byTunnelId.values()) {
      count += tunnel.pending.size + tunnel.responses.size - tunnel.upgraded.size;
    }
    return count;
  }

  clear(): void {
    for (const reservation of this.reservations.values()) {
      clearTimeout(reservation.timer);
    }
    this.reservations.clear();
    this.reservedSubdomains.clear();
    this.bySubdomain.clear();
    this.byTunnelId.clear();
  }
}
