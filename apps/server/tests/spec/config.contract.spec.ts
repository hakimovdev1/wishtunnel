/**
 * Specification for server configuration loading.
 *
 * Config is parsed once at boot from the environment. Its contract: every
 * value that reaches the running server is already validated and normalized,
 * and any operator mistake fails loudly at startup rather than at 3am under
 * load.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config";

const minimal: NodeJS.ProcessEnv = {};

describe("defaults", () => {
  const config = loadConfig(minimal);

  it("listens on 8080 by default", () => {
    expect(config.port).toBe(8080);
  });

  it("binds all interfaces by default", () => {
    expect(config.host).toBe("0.0.0.0");
  });

  it("composes https urls by default", () => {
    expect(config.publicScheme).toBe("https");
  });

  it("runs anonymously when no secret is configured", () => {
    expect(config.jwtSecret).toBeUndefined();
  });

  it("requires token expiry by default", () => {
    expect(config.jwtRequireExpiry).toBe(true);
  });

  it("allows 30 seconds of clock skew by default", () => {
    expect(config.jwtClockToleranceSec).toBe(30);
  });

  it("caps request bodies at 64 MiB by default", () => {
    expect(config.maxBodyBytes).toBe(64 * 1024 * 1024);
  });

  it("heartbeats every 30 seconds by default", () => {
    expect(config.heartbeatIntervalMs).toBe(30_000);
  });

  it("gives a tunnel 30 seconds to produce response headers", () => {
    expect(config.requestTimeoutMs).toBe(30_000);
  });

  it("reserves a subdomain for a minute after an abnormal disconnect", () => {
    expect(config.reconnectGraceMs).toBe(60_000);
  });

  it("logs at info level by default", () => {
    expect(config.logLevel).toBe("info");
  });

  it("produces a complete config with no environment at all", () => {
    for (const [key, value] of Object.entries(config)) {
      if (key.startsWith("jwt") && key !== "jwtClockToleranceSec" && key !== "jwtRequireExpiry") {
        continue;
      }
      // Without a file sign-outs are kept in memory; the real server picks one.
      if (key === "revocationsFile") continue;
      expect(value, key).toBeDefined();
    }
  });
});

describe("numeric parsing", () => {
  it("coerces numeric strings", () => {
    expect(loadConfig({ PORT: "3000" }).port).toBe(3000);
  });

  it("allows port 0 for ephemeral binding in tests", () => {
    expect(loadConfig({ PORT: "0" }).port).toBe(0);
  });

  it("accepts the highest valid port", () => {
    expect(loadConfig({ PORT: "65535" }).port).toBe(65535);
  });

  it.each(["65536", "-1", "abc", "80.5", "", " ", "1e5x"])(
    "rejects %j as a port",
    (PORT) => {
      expect(() => loadConfig({ PORT })).toThrow(/configuration/i);
    },
  );

  it.each([
    "MAX_BODY_BYTES",
    "HEARTBEAT_INTERVAL_MS",
    "REQUEST_TIMEOUT_MS",
    "STREAM_IDLE_TIMEOUT_MS",
    "RECONNECT_GRACE_MS",
    "SHUTDOWN_GRACE_MS",
    "RATE_LIMIT_MAX",
    "RATE_LIMIT_WINDOW_MS",
  ])("rejects a zero %s because it would disable the protection", (key) => {
    expect(() => loadConfig({ [key]: "0" })).toThrow();
  });

  it.each([
    "MAX_BODY_BYTES",
    "HEARTBEAT_INTERVAL_MS",
    "REQUEST_TIMEOUT_MS",
    "RATE_LIMIT_MAX",
  ])("rejects a negative %s", (key) => {
    expect(() => loadConfig({ [key]: "-5" })).toThrow();
  });

  it.each(["MAX_BODY_BYTES", "REQUEST_TIMEOUT_MS", "RATE_LIMIT_MAX"])(
    "rejects a non-numeric %s",
    (key) => {
      expect(() => loadConfig({ [key]: "lots" })).toThrow();
    },
  );

  it("accepts a zero clock tolerance (a strict clock is a valid policy)", () => {
    expect(loadConfig({ JWT_CLOCK_TOLERANCE_SEC: "0" }).jwtClockToleranceSec).toBe(0);
  });

  it("rejects a negative clock tolerance", () => {
    expect(() => loadConfig({ JWT_CLOCK_TOLERANCE_SEC: "-1" })).toThrow();
  });
});

describe("booleans", () => {
  it.each(["true", "1", "yes"])("treats %j as enabled", (value) => {
    expect(loadConfig({ JWT_REQUIRE_EXP: value }).jwtRequireExpiry).toBe(true);
  });

  it.each(["false", "0", "no"])("treats %j as disabled", (value) => {
    expect(loadConfig({ JWT_REQUIRE_EXP: value }).jwtRequireExpiry).toBe(false);
  });

  it.each(["TRUE", "False", "on", "off", "y", "", "maybe"])(
    "rejects %j rather than guessing what the operator meant",
    (value) => {
      expect(() => loadConfig({ JWT_REQUIRE_EXP: value })).toThrow();
    },
  );
});

describe("domain", () => {
  it("accepts an ordinary apex domain", () => {
    expect(loadConfig({ DOMAIN: "wishtunnel.com" }).domain).toBe("wishtunnel.com");
  });

  it("accepts a multi-label apex domain", () => {
    expect(loadConfig({ DOMAIN: "tunnel.wishdevs.uz" }).domain).toBe("tunnel.wishdevs.uz");
  });

  it("accepts a single-label domain for local development", () => {
    expect(loadConfig({ DOMAIN: "localhost" }).domain).toBe("localhost");
  });

  it("normalizes the domain to lowercase so Host matching cannot miss", () => {
    expect(loadConfig({ DOMAIN: "WishTunnel.COM" }).domain).toBe("wishtunnel.com");
  });

  it("trims surrounding whitespace", () => {
    expect(loadConfig({ DOMAIN: "  wishtunnel.com  " }).domain).toBe("wishtunnel.com");
  });

  it("rejects an empty domain", () => {
    expect(() => loadConfig({ DOMAIN: "" })).toThrow();
  });

  it.each([
    "https://wishtunnel.com",
    "wishtunnel.com/path",
    "wishtunnel.com:8080",
    "wish tunnel.com",
    "wishtunnel.com\n",
    "*.wishtunnel.com",
    "-wishtunnel.com",
  ])("rejects %j as an apex domain", (DOMAIN) => {
    expect(() => loadConfig({ DOMAIN })).toThrow();
  });
});

describe("public scheme", () => {
  it.each(["http", "https"])("accepts %j", (PUBLIC_SCHEME) => {
    expect(loadConfig({ PUBLIC_SCHEME }).publicScheme).toBe(PUBLIC_SCHEME);
  });

  it.each(["HTTPS", "ws", "wss", "ftp", ""])("rejects %j", (PUBLIC_SCHEME) => {
    expect(() => loadConfig({ PUBLIC_SCHEME })).toThrow();
  });
});

describe("jwt secret", () => {
  it("enables authenticated mode when set", () => {
    const secret = "a-sufficiently-long-secret";
    expect(loadConfig({ JWT_SECRET: secret }).jwtSecret).toBe(secret);
  });

  it("accepts a secret of exactly the minimum length", () => {
    expect(loadConfig({ JWT_SECRET: "x".repeat(16) }).jwtSecret).toHaveLength(16);
  });

  // A short HMAC key is brute-forceable offline from any issued token.
  it("rejects a secret shorter than 16 characters", () => {
    expect(() => loadConfig({ JWT_SECRET: "short" })).toThrow();
  });

  it("rejects an empty secret rather than silently going anonymous", () => {
    expect(() => loadConfig({ JWT_SECRET: "" })).toThrow();
  });

  it("keeps issuer and audience unset unless configured", () => {
    const config = loadConfig({ JWT_SECRET: "x".repeat(16) });
    expect(config.jwtIssuer).toBeUndefined();
    expect(config.jwtAudience).toBeUndefined();
  });

  it("carries issuer and audience through when configured", () => {
    const config = loadConfig({
      JWT_SECRET: "x".repeat(16),
      JWT_ISSUER: "wishtunnel-auth",
      JWT_AUDIENCE: "wishtunnel-server",
    });
    expect(config.jwtIssuer).toBe("wishtunnel-auth");
    expect(config.jwtAudience).toBe("wishtunnel-server");
  });

  it("accepts a lifetime cap", () => {
    expect(loadConfig({ JWT_MAX_LIFETIME_SEC: "21600" }).jwtMaxLifetimeSec).toBe(21_600);
  });

  it("rejects a zero lifetime cap", () => {
    expect(() => loadConfig({ JWT_MAX_LIFETIME_SEC: "0" })).toThrow();
  });

  it("defaults the vip lifetime cap to 60 days", () => {
    expect(loadConfig(minimal).jwtVipMaxLifetimeSec).toBe(60 * 24 * 60 * 60);
  });

  it("accepts a vip lifetime cap override", () => {
    expect(loadConfig({ JWT_VIP_MAX_LIFETIME_SEC: "86400" }).jwtVipMaxLifetimeSec).toBe(86_400);
  });

  it("rejects a zero vip lifetime cap", () => {
    expect(() => loadConfig({ JWT_VIP_MAX_LIFETIME_SEC: "0" })).toThrow();
  });

  it("rejects a negative vip lifetime cap", () => {
    expect(() => loadConfig({ JWT_VIP_MAX_LIFETIME_SEC: "-1" })).toThrow();
  });
});

describe("log level", () => {
  it.each(["fatal", "error", "warn", "info", "debug", "trace", "silent"])(
    "accepts the pino level %j",
    (LOG_LEVEL) => {
      expect(loadConfig({ LOG_LEVEL }).logLevel).toBe(LOG_LEVEL);
    },
  );

  // An unknown level makes pino throw when it is assigned, taking the whole
  // server down after it has already bound its port.
  it.each(["verbose", "INFO", "loud", ""])("rejects the invalid level %j at boot", (LOG_LEVEL) => {
    expect(() => loadConfig({ LOG_LEVEL })).toThrow();
  });
});

describe("overrides", () => {
  it("lets a caller override a parsed value", () => {
    expect(loadConfig({ PORT: "3000" }, { port: 4000 }).port).toBe(4000);
  });

  it("lets a caller override a default", () => {
    expect(loadConfig({}, { domain: "wt.test" }).domain).toBe("wt.test");
  });

  it("applies several overrides at once", () => {
    const config = loadConfig({}, { port: 0, host: "127.0.0.1", logLevel: "silent" });
    expect(config).toMatchObject({ port: 0, host: "127.0.0.1", logLevel: "silent" });
  });

  it("leaves untouched values at their parsed defaults", () => {
    expect(loadConfig({}, { port: 1234 }).heartbeatIntervalMs).toBe(30_000);
  });
});

describe("failure reporting", () => {
  it("names the offending variable", () => {
    expect(() => loadConfig({ PORT: "banana" })).toThrow(/PORT/);
  });

  it("reports every problem at once, not just the first", () => {
    let message = "";
    try {
      loadConfig({ PORT: "banana", PUBLIC_SCHEME: "gopher" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("PORT");
    expect(message).toContain("PUBLIC_SCHEME");
  });

  it("ignores environment variables it does not know about", () => {
    expect(() => loadConfig({ PATH: "/usr/bin", SOME_OTHER_APP: "x" })).not.toThrow();
  });
});
