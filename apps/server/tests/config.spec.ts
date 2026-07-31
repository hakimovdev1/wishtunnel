import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

/** loadConfig reads a plain env object; pass exactly what each test needs. */
const emptyEnv = {} as NodeJS.ProcessEnv;

describe("loadConfig — defaults", () => {
  it("provides sane defaults with an empty environment", () => {
    const config = loadConfig(emptyEnv);
    expect(config.port).toBe(8080);
    expect(config.host).toBe("0.0.0.0");
    expect(config.domain).toBe("wishtunnel.local");
    expect(config.publicScheme).toBe("https");
    expect(config.jwtSecret).toBeUndefined();
    expect(config.jwtIssuer).toBeUndefined();
    expect(config.jwtAudience).toBeUndefined();
    expect(config.jwtClockToleranceSec).toBe(30);
    expect(config.jwtRequireExpiry).toBe(true);
    expect(config.jwtMaxLifetimeSec).toBeUndefined();
    expect(config.maxBodyBytes).toBe(64 * 1024 * 1024);
    expect(config.heartbeatIntervalMs).toBe(30_000);
    expect(config.reconnectGraceMs).toBe(60_000);
    expect(config.logLevel).toBe("info");
  });

  it("ignores unrelated environment variables", () => {
    const config = loadConfig({ PATH: "/usr/bin", HOME: "/root" } as NodeJS.ProcessEnv);
    expect(config.port).toBe(8080);
  });
});

describe("loadConfig — env parsing", () => {
  it("coerces numeric strings", () => {
    const config = loadConfig({
      PORT: "9090",
      MAX_BODY_BYTES: "1048576",
      RATE_LIMIT_MAX: "5",
    } as NodeJS.ProcessEnv);
    expect(config.port).toBe(9090);
    expect(config.maxBodyBytes).toBe(1_048_576);
    expect(config.rateLimitMax).toBe(5);
  });

  it("reads domain and scheme", () => {
    const config = loadConfig({
      DOMAIN: "tunnel.example.com",
      PUBLIC_SCHEME: "http",
    } as NodeJS.ProcessEnv);
    expect(config.domain).toBe("tunnel.example.com");
    expect(config.publicScheme).toBe("http");
  });

  it("reads the full JWT configuration", () => {
    const config = loadConfig({
      JWT_SECRET: "a-secret-of-sufficient-length",
      JWT_ISSUER: "wishtunnel-auth",
      JWT_AUDIENCE: "wishtunnel-server",
      JWT_CLOCK_TOLERANCE_SEC: "60",
      JWT_MAX_LIFETIME_SEC: "21600",
    } as NodeJS.ProcessEnv);
    expect(config.jwtSecret).toBe("a-secret-of-sufficient-length");
    expect(config.jwtIssuer).toBe("wishtunnel-auth");
    expect(config.jwtAudience).toBe("wishtunnel-server");
    expect(config.jwtClockToleranceSec).toBe(60);
    expect(config.jwtMaxLifetimeSec).toBe(21_600);
  });

  it("reads JWT_REQUIRE_EXP as a real boolean", () => {
    expect(loadConfig({ JWT_REQUIRE_EXP: "false" } as NodeJS.ProcessEnv).jwtRequireExpiry).toBe(
      false,
    );
    expect(loadConfig({ JWT_REQUIRE_EXP: "0" } as NodeJS.ProcessEnv).jwtRequireExpiry).toBe(false);
    expect(loadConfig({ JWT_REQUIRE_EXP: "true" } as NodeJS.ProcessEnv).jwtRequireExpiry).toBe(
      true,
    );
  });

  it("rejects a non-boolean JWT_REQUIRE_EXP", () => {
    expect(() => loadConfig({ JWT_REQUIRE_EXP: "maybe" } as NodeJS.ProcessEnv)).toThrowError(
      /JWT_REQUIRE_EXP/,
    );
  });

  it("rejects a non-positive JWT_MAX_LIFETIME_SEC", () => {
    expect(() => loadConfig({ JWT_MAX_LIFETIME_SEC: "0" } as NodeJS.ProcessEnv)).toThrowError(
      /JWT_MAX_LIFETIME_SEC/,
    );
  });

  it("rejects a JWT secret shorter than 16 characters", () => {
    expect(() => loadConfig({ JWT_SECRET: "short" } as NodeJS.ProcessEnv)).toThrowError(
      /JWT_SECRET/,
    );
  });

  it("rejects an out-of-range port", () => {
    expect(() => loadConfig({ PORT: "70000" } as NodeJS.ProcessEnv)).toThrowError(/PORT/);
  });

  it("rejects a non-numeric port", () => {
    expect(() => loadConfig({ PORT: "not-a-port" } as NodeJS.ProcessEnv)).toThrowError(/PORT/);
  });

  it("rejects an invalid public scheme", () => {
    expect(() => loadConfig({ PUBLIC_SCHEME: "ftp" } as NodeJS.ProcessEnv)).toThrowError(
      /PUBLIC_SCHEME/,
    );
  });

  it("rejects a negative clock tolerance", () => {
    expect(() =>
      loadConfig({ JWT_CLOCK_TOLERANCE_SEC: "-5" } as NodeJS.ProcessEnv),
    ).toThrowError(/JWT_CLOCK_TOLERANCE_SEC/);
  });

  it("names every offending variable in the error", () => {
    try {
      loadConfig({ PORT: "-1", RATE_LIMIT_MAX: "0" } as NodeJS.ProcessEnv);
      expect.unreachable();
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain("PORT");
      expect(message).toContain("RATE_LIMIT_MAX");
    }
  });
});

describe("loadConfig — overrides", () => {
  it("lets overrides win over env values", () => {
    const config = loadConfig({ PORT: "9090" } as NodeJS.ProcessEnv, {
      port: 0,
      domain: "wt.test",
    });
    expect(config.port).toBe(0);
    expect(config.domain).toBe("wt.test");
  });

  it("keeps env values not covered by overrides", () => {
    const config = loadConfig({ LOG_LEVEL: "debug" } as NodeJS.ProcessEnv, { port: 0 });
    expect(config.logLevel).toBe("debug");
  });
});
