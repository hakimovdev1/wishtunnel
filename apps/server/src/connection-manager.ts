import type { WebSocket } from "ws";
import type { ServerResponse } from "node:http";
import type { StreamRegistry} from "@wishtunnel/utils";
import { type Logger } from "@wishtunnel/utils";
import type { TunnelProtocol } from "@wishtunnel/protocol";

/** Bookkeeping for one public HTTP request in flight through a tunnel. */
export interface PendingHttpRequest {
  streamId: string;
  response: ServerResponse;
  method: string;
  path: string;
  startedAt: number;
  headersSent: boolean;
  /** Fires 504 if the CLI never produces response headers. */
  headerTimer: NodeJS.Timeout;
}

export interface Tunnel {
  tunnelId: string;
  subdomain: string;
  url: string;
  protocol: TunnelProtocol;
  socket: WebSocket;
  /** Response writables keyed by streamId (post-headers phase). */
  responses: StreamRegistry;
  /** Requests waiting for (or streaming) their response. */
  pending: Map<string, PendingHttpRequest>;
  missedPongs: number;
}

interface Reservation {
  subdomain: string;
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
      this.reserve(tunnel.tunnelId, tunnel.subdomain);
    }
    this.log.info(
      { tunnelId: tunnel.tunnelId, subdomain: tunnel.subdomain, reserved: options.reserve },
      "tunnel unregistered",
    );
  }

  /** Hold a subdomain for a disconnected tunnel for the reconnect window. */
  private reserve(tunnelId: string, subdomain: string): void {
    this.releaseReservation(tunnelId);
    const timer = setTimeout(() => {
      this.releaseReservation(tunnelId);
    }, this.reconnectGraceMs);
    timer.unref?.();
    this.reservations.set(tunnelId, { subdomain, timer });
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
  claimReservation(tunnelId: string): string | undefined {
    return this.reservations.get(tunnelId)?.subdomain;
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

  /** Total in-flight streams across every tunnel (pending + streaming). */
  get activeStreamCount(): number {
    let count = 0;
    for (const tunnel of this.byTunnelId.values()) {
      count += tunnel.pending.size + tunnel.responses.size;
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
