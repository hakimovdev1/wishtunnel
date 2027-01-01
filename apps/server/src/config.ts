import * as z from "zod";

/** `z.coerce.boolean()` treats "false" as true, so parse the words ourselves. */
const boolFromEnv = (defaultValue: boolean) =>
  z
    .enum(["true", "false", "1", "0", "yes", "no"])
    .default(defaultValue ? "true" : "false")
    .transform((value) => value === "true" || value === "1" || value === "yes");

/**
 * An integer environment variable.
 *
 * `z.coerce.number()` turns "" and "  " into 0 and "1e5" into 100000, which
 * silently disables limits an operator thought they had set. Parse the digits
 * ourselves so anything that is not a whole number fails at boot instead.
 */
const intFromEnv = (defaultValue: number, min: number, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .trim()
    .regex(/^\d+$/, "must be a whole number")
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .prefault(String(defaultValue));

/** A bare hostname: no scheme, port, path, wildcard, or whitespace. */
const HOSTNAME_RE =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

const envSchema = z.object({
  PORT: intFromEnv(8080, 0, 65535),
  HOST: z.string().min(1).default("0.0.0.0"),
  /** Apex domain tunnels hang off of, e.g. `tunnel.wishdevs.uz`. */
  DOMAIN: z
    .string()
    .transform((value) => value.replace(/^[ \t]+|[ \t]+$/g, "").toLowerCase())
    .refine((value) => HOSTNAME_RE.test(value), "must be a bare hostname")
    .default("wishtunnel.local"),
  /** Scheme used when composing public tunnel URLs (TLS terminates at nginx). */
  PUBLIC_SCHEME: z.enum(["http", "https"]).default("https"),
  /** When set, clients must present a valid HS256 JWT via AUTH. */
  JWT_SECRET: z.string().min(16).optional(),
  /** When set, the token's `iss` claim must match exactly. */
  JWT_ISSUER: z.string().min(1).optional(),
  /** When set, the token's `aud` claim must match (or include) this value. */
  JWT_AUDIENCE: z.string().min(1).optional(),
  /** Allowed clock skew when validating `exp` / `nbf`, in seconds. */
  JWT_CLOCK_TOLERANCE_SEC: z.coerce.number().int().min(0).default(30),
  /** Reject tokens without an `exp` claim; tokens are meant to be short-lived. */
  JWT_REQUIRE_EXP: boolFromEnv(true),
  /** When set, cap the accepted token lifetime (`exp - iat`), e.g. `21600` for 6h. */
  JWT_MAX_LIFETIME_SEC: z.coerce.number().int().positive().optional(),
  /** Lifetime cap for a token whose `plan` claim is `vip`, instead of JWT_MAX_LIFETIME_SEC. */
  JWT_VIP_MAX_LIFETIME_SEC: z.coerce.number().int().positive().default(60 * 24 * 60 * 60),
  /** The Telegram bot that confirms sign-ins for this server. */
  LOGIN_BOT_URL: z
    .string()
    .regex(/^https:\/\/t\.me\/[A-Za-z0-9_]{1,64}$/, "must look like https://t.me/your_bot")
    .default("https://t.me/wishtunnel_bot"),
  /** Remembers who signed out everywhere (`/logout` in the bot) across restarts. */
  REVOCATIONS_FILE: z.string().min(1).optional(),
  /** Lifetime of access tokens issued by CLI sign-in; the CLI renews them itself. */
  ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().min(60).default(6 * 60 * 60),
  /** How long a CLI sign-in lasts before the user has to confirm again. */
  REFRESH_TOKEN_TTL_SEC: z.coerce.number().int().min(60).default(30 * 24 * 60 * 60),
  VIP_REFRESH_TOKEN_TTL_SEC: z.coerce.number().int().min(60).default(60 * 24 * 60 * 60),
  /** Tunnels one account may have open at the same time. */
  MAX_TUNNELS_PER_USER: z.coerce.number().int().positive().default(3),
  VIP_MAX_TUNNELS_PER_USER: z.coerce.number().int().positive().default(10),
  /**
   * Peers whose X-Forwarded-For is believed when working out the visitor's IP:
   * a comma-separated list of addresses, CIDR ranges, or the presets below.
   * The default covers a reverse proxy on the same host or private network.
   */
  TRUST_PROXY: z.string().default("loopback,linklocal,uniquelocal"),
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
  /** Rejecting an unknown level at boot beats pino throwing after the port is already bound. */
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export interface ServerConfig {
  port: number;
  host: string;
  domain: string;
  publicScheme: "http" | "https";
  jwtSecret?: string;
  jwtIssuer?: string;
  jwtAudience?: string;
  jwtClockToleranceSec: number;
  jwtRequireExpiry: boolean;
  jwtMaxLifetimeSec?: number;
  jwtVipMaxLifetimeSec: number;
  loginBotUrl: string;
  revocationsFile?: string;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  vipRefreshTokenTtlSec: number;
  maxTunnelsPerUser: number;
  vipMaxTunnelsPerUser: number;
  trustProxy: string;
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
    jwtIssuer: e.JWT_ISSUER,
    jwtAudience: e.JWT_AUDIENCE,
    jwtClockToleranceSec: e.JWT_CLOCK_TOLERANCE_SEC,
    jwtRequireExpiry: e.JWT_REQUIRE_EXP,
    jwtMaxLifetimeSec: e.JWT_MAX_LIFETIME_SEC,
    jwtVipMaxLifetimeSec: e.JWT_VIP_MAX_LIFETIME_SEC,
    loginBotUrl: e.LOGIN_BOT_URL,
    revocationsFile: e.REVOCATIONS_FILE,
    accessTokenTtlSec: e.ACCESS_TOKEN_TTL_SEC,
    refreshTokenTtlSec: e.REFRESH_TOKEN_TTL_SEC,
    vipRefreshTokenTtlSec: e.VIP_REFRESH_TOKEN_TTL_SEC,
    maxTunnelsPerUser: e.MAX_TUNNELS_PER_USER,
    vipMaxTunnelsPerUser: e.VIP_MAX_TUNNELS_PER_USER,
    trustProxy: e.TRUST_PROXY,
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
