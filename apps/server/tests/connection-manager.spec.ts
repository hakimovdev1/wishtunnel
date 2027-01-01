import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StreamMux, createSilentLogger } from "@wishtunnel/utils";
import { ConnectionManager, type Tunnel } from "../src/connection-manager";

const GRACE_MS = 60_000;

function makeTunnel(tunnelId: string, subdomain: string): Tunnel {
  return {
    tunnelId,
    subdomain,
    url: `https://${subdomain}.wt.test`,
    protocol: "http",
    socket: {} as Tunnel["socket"],
    responses: new StreamMux({} as Tunnel["socket"]),
    pending: new Map(),
    supportsWebSocket: false,
    upgraded: new Set(),
    upgradeRate: { count: 0, resetAt: 0 },
    missedPongs: 0,
  };
}

describe("ConnectionManager", () => {
  let manager: ConnectionManager;

  beforeEach(() => {
    vi.useFakeTimers();
    manager = new ConnectionManager(createSilentLogger(), GRACE_MS);
  });

  afterEach(() => {
    manager.clear();
    vi.useRealTimers();
  });

  it("registers a tunnel and looks it up by subdomain and id", () => {
    const tunnel = makeTunnel("t1", "myapp");
    manager.register(tunnel);
    expect(manager.getBySubdomain("myapp")).toBe(tunnel);
    expect(manager.getByTunnelId("t1")).toBe(tunnel);
    expect(manager.tunnelCount).toBe(1);
    expect(manager.subdomainState("myapp")).toBe("active");
  });

  it("lists all registered tunnels", () => {
    manager.register(makeTunnel("t1", "one11"));
    manager.register(makeTunnel("t2", "two22"));
    expect(manager.all()).toHaveLength(2);
  });

  it("unregister without reserve frees the subdomain immediately", () => {
    const tunnel = makeTunnel("t1", "myapp");
    manager.register(tunnel);
    manager.unregister(tunnel, { reserve: false });
    expect(manager.subdomainState("myapp")).toBe("free");
    expect(manager.isSubdomainAvailable("myapp")).toBe(true);
    expect(manager.tunnelCount).toBe(0);
  });

  it("unregister with reserve holds the subdomain for the grace window", () => {
    const tunnel = makeTunnel("t1", "myapp");
    manager.register(tunnel);
    manager.unregister(tunnel, { reserve: true });
    expect(manager.subdomainState("myapp")).toBe("reserved");
    expect(manager.isSubdomainAvailable("myapp")).toBe(false);
  });

  it("expires reservations after the grace window", () => {
    const tunnel = makeTunnel("t1", "myapp");
    manager.register(tunnel);
    manager.unregister(tunnel, { reserve: true });

    vi.advanceTimersByTime(GRACE_MS - 1);
    expect(manager.subdomainState("myapp")).toBe("reserved");

    vi.advanceTimersByTime(2);
    expect(manager.subdomainState("myapp")).toBe("free");
    expect(manager.claimReservation("t1")).toBeUndefined();
  });

  it("lets a reconnecting tunnel claim its reservation", () => {
    const tunnel = makeTunnel("t1", "myapp");
    manager.register(tunnel);
    manager.unregister(tunnel, { reserve: true });
    expect(manager.claimReservation("t1")).toBe("myapp");
  });

  it("consumes the reservation on re-register", () => {
    const tunnel = makeTunnel("t1", "myapp");
    manager.register(tunnel);
    manager.unregister(tunnel, { reserve: true });

    manager.register(makeTunnel("t1", "myapp"));
    expect(manager.subdomainState("myapp")).toBe("active");

    // The reservation must be gone even after the tunnel disconnects again
    // without reserve: nothing may linger from the first reservation.
    vi.advanceTimersByTime(GRACE_MS * 2);
    expect(manager.subdomainState("myapp")).toBe("active");
  });

  it("does not unregister a newer tunnel that took over the subdomain", () => {
    const old = makeTunnel("t1", "myapp");
    manager.register(old);
    const fresh = makeTunnel("t2", "myapp");
    manager.register(fresh);

    // Late close event from the old socket must not evict the new tunnel.
    manager.unregister(old, { reserve: false });
    expect(manager.getBySubdomain("myapp")).toBe(fresh);
  });

  it("counts active streams across all tunnels", () => {
    const a = makeTunnel("t1", "one11");
    const b = makeTunnel("t2", "two22");
    manager.register(a);
    manager.register(b);
    expect(manager.activeStreamCount).toBe(0);

    a.pending.set("s1", {} as never);
    a.pending.set("s2", {} as never);
    b.pending.set("s3", {} as never);
    expect(manager.activeStreamCount).toBe(3);
  });

  it("clear() drops tunnels and reservations", () => {
    const tunnel = makeTunnel("t1", "myapp");
    manager.register(tunnel);
    manager.unregister(tunnel, { reserve: true });
    manager.register(makeTunnel("t2", "other1"));

    manager.clear();
    expect(manager.tunnelCount).toBe(0);
    expect(manager.subdomainState("myapp")).toBe("free");
    expect(manager.subdomainState("other1")).toBe("free");
  });

  it("keeps distinct reservations for distinct tunnels", () => {
    const a = makeTunnel("t1", "one11");
    const b = makeTunnel("t2", "two22");
    manager.register(a);
    manager.register(b);
    manager.unregister(a, { reserve: true });
    manager.unregister(b, { reserve: true });

    expect(manager.claimReservation("t1")).toBe("one11");
    expect(manager.claimReservation("t2")).toBe("two22");
    expect(manager.subdomainState("one11")).toBe("reserved");
    expect(manager.subdomainState("two22")).toBe("reserved");
  });

  it("reports unknown subdomains as free", () => {
    expect(manager.subdomainState("ghost")).toBe("free");
    expect(manager.isSubdomainAvailable("ghost")).toBe(true);
  });
});
