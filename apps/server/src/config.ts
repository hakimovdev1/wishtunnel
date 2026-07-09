import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  HOST: z.string().default("0.0.0.0"),
  /** Apex domain tunnels hang off of, e.g. `wishtunnel.com`. */
  DOMAIN: z.string().min(1).default("wishtunnel.local"),
  /** Scheme used when composing public tunnel URLs (TLS terminates at nginx). */
  PUBLIC_SCHEME: z.enum(["http", "https"]).default("https"),
  /** When set, clients must present a valid HS256 JWT via AUTH. */
  JWT_SECRET: z.string().min(16).optional(),
  MAX_BODY_BYTES: z.coerce.number().int().positive().default(64 * 1024 * 1024),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(1_000),
  HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  /** How long the proxy waits for the CLI to produce response headers. */
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  STREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  /** How long a subdomain stays reserved for a disconnected client. */
  RECONNECT_GRACE_MS: z.coerce.number().int().positive().default(60_000),
  /** How long graceful shutdown waits for in-flight streams. */
  SHUTDOWN_GRACE_MS: z.coerce.number().int().positive().default(15_000),
  LOG_LEVEL: z.string().default("info"),
});

export interface ServerConfig {
  port: number;
  host: string;
  domain: string;
  publicScheme: "http" | "https";
  jwtSecret?: string;
  maxBodyBytes: number;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  heartbeatIntervalMs: number;
  requestTimeoutMs: number;
  streamIdleTimeoutMs: number;
  reconnectGraceMs: number;
  shutdownGraceMs: number;
  logLevel: string;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<ServerConfig> = {},
): ServerConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid server configuration: ${issues}`);
  }
  const e = parsed.data;
  return {
    port: e.PORT,
    host: e.HOST,
    domain: e.DOMAIN,
    publicScheme: e.PUBLIC_SCHEME,
    jwtSecret: e.JWT_SECRET,
    maxBodyBytes: e.MAX_BODY_BYTES,
    rateLimitMax: e.RATE_LIMIT_MAX,
    rateLimitWindowMs: e.RATE_LIMIT_WINDOW_MS,
    heartbeatIntervalMs: e.HEARTBEAT_INTERVAL_MS,
    requestTimeoutMs: e.REQUEST_TIMEOUT_MS,
    streamIdleTimeoutMs: e.STREAM_IDLE_TIMEOUT_MS,
    reconnectGraceMs: e.RECONNECT_GRACE_MS,
    shutdownGraceMs: e.SHUTDOWN_GRACE_MS,
    logLevel: e.LOG_LEVEL,
    ...overrides,
  };
}
