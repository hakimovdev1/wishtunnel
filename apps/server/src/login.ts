import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Logger } from "@wishtunnel/utils";
import { accountOf, signHs256Jwt, verifyHs256Jwt, type JwtClaims } from "./auth";
import type { ServerConfig } from "./config";
import type { Revocations } from "./revocations";

/**
 * Sign-in without copying a token:
 *
 *  1. The CLI starts a login. It gets a public link code and a secret device
 *     code, and sends the user to the Telegram bot with the link code.
 *  2. The bot shows the confirmation code, and once the user agrees it sends
 *     us a short-lived grant signed with the shared JWT secret.
 *  3. The CLI, polling with its device code, collects the tokens once.
 *
 * The link code alone is worthless: it can approve a login but not collect it.
 */

export const LOGIN_PATH = "/_tunnel/login";
const LOGIN_TTL_MS = 10 * 60_000;
const MAX_PENDING_LOGINS = 10_000;
const MAX_PENDING_PER_ADDRESS = 20;
const MAX_BODY_BYTES = 8 * 1024;
const GRANT_MAX_LIFETIME_SEC = 300;

const GRANT_AUDIENCE = "wishtunnel-login";
const REFRESH_AUDIENCE = "wishtunnel-refresh";
const DEFAULT_ISSUER = "wishtunnel-auth";
const DEFAULT_AUDIENCE = "wishtunnel-server";

/** Claims about the person, copied from the bot's grant into our tokens. */
const IDENTITY_CLAIMS = [
  "sub",
  "provider",
  "provider_id",
  "username",
  "name",
  "plan",
  "scope",
] as const;

interface PendingLogin {
  linkCode: string;
  address: string;
  expiresAt: number;
  state: "waiting" | "denied" | { identity: JwtClaims };
}

/** No look-alike characters: people compare this code by eye. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * Shown by both the CLI and the bot, so the user can tell their own login from
 * a link somebody sent them. The bot derives it the same way.
 */
export function confirmationCode(linkCode: string): string {
  const digest = createHash("sha256").update(linkCode).digest();
  const chars = Array.from(digest.subarray(0, 6), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]);
  return `${chars.slice(0, 3).join("")}-${chars.slice(3).join("")}`;
}

/** One IPv6 customer has a whole /64, so count that as one address. */
function networkOf(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head = "", tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    while (groups.length + rest.length < 8) groups.push("0");
    groups.push(...rest);
  }
  return groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(":");
}

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

interface Result {
  status: number;
  body: Record<string, unknown>;
}

export class LoginService {
  /** Keyed by the hash of the device code. */
  private readonly logins = new Map<string, PendingLogin>();

  constructor(
    private readonly config: ServerConfig,
    private readonly revocations: Revocations,
    /** Ends the account's open tunnels. */
    private readonly onSignOut: (account: string) => void,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  start(ip: string): Result {
    const address = networkOf(ip);
    if (!this.config.jwtSecret) return { status: 200, body: { authRequired: false } };
    this.dropExpired();
    let fromAddress = 0;
    for (const login of this.logins.values()) if (login.address === address) fromAddress += 1;
    if (this.logins.size >= MAX_PENDING_LOGINS || fromAddress >= MAX_PENDING_PER_ADDRESS) {
      return { status: 429, body: { error: "Too many sign-ins in progress, try again later" } };
    }

    const deviceCode = randomBytes(32).toString("base64url");
    const linkCode = randomBytes(16).toString("base64url");
    this.logins.set(hash(deviceCode), {
      linkCode,
      address,
      expiresAt: this.now() + LOGIN_TTL_MS,
      state: "waiting",
    });
    return {
      status: 200,
      body: {
        authRequired: true,
        deviceCode,
        confirmationCode: confirmationCode(linkCode),
        url: `${this.config.loginBotUrl}?start=login_${linkCode}`,
        expiresInSec: LOGIN_TTL_MS / 1000,
      },
    };
  }

  /** The bot reports the user's decision. */
  decide(grant: unknown): Result {
    const claims = this.verify(grant, GRANT_AUDIENCE, "login", GRANT_MAX_LIFETIME_SEC);
    // An approval that was still on its way when the user signed out is void.
    if (!claims || this.revocations.isRevoked(claims)) return { status: 401, body: { error: "Invalid grant" } };
    this.dropExpired();
    for (const login of this.logins.values()) {
      if (login.linkCode !== claims.code) continue;
      if (login.state !== "waiting") break;
      login.state = claims.approved === true ? { identity: pickIdentity(claims) } : "denied";
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: "This sign-in has expired or was already used" } };
  }

  /** The CLI asks whether the user has decided yet. */
  collect(deviceCode: unknown): Result {
    this.dropExpired();
    const key = typeof deviceCode === "string" ? hash(deviceCode) : "";
    const login = this.logins.get(key);
    if (!login) return { status: 410, body: { error: "expired" } };
    if (login.state === "waiting") return { status: 202, body: { pending: true } };
    this.logins.delete(key);
    if (login.state === "denied") return { status: 403, body: { error: "denied" } };
    const { identity } = login.state;
    return {
      status: 200,
      body: {
        token: this.issueAccessToken(identity),
        refreshToken: this.issueRefreshToken(identity),
      },
    };
  }

  refresh(refreshToken: unknown): Result {
    const claims = this.verify(refreshToken, REFRESH_AUDIENCE, "refresh");
    if (!claims || this.revocations.isRevoked(claims)) return { status: 401, body: { error: "Sign in again" } };
    return { status: 200, body: { token: this.issueAccessToken(pickIdentity(claims)) } };
  }

  /** The user asked the bot to end every sign-in and token they have. */
  signOut(grant: unknown): Result {
    const claims = this.verify(grant, GRANT_AUDIENCE, "logout", GRANT_MAX_LIFETIME_SEC);
    const account = accountOf(claims);
    if (!claims || !account) return { status: 401, body: { error: "Invalid grant" } };

    // A sign-in that was approved but not collected yet would outlive this.
    for (const [key, { state }] of this.logins) {
      if (typeof state === "object" && accountOf(state.identity) === account) {
        this.logins.delete(key);
      }
    }
    // The bot issues tokens by its own clock, which may run ahead of ours.
    const now = Math.floor(this.now() / 1000);
    const at = typeof claims.iat === "number" ? Math.max(now, claims.iat) : now;
    if (at > now + GRANT_MAX_LIFETIME_SEC) {
      this.log.error({ aheadSec: at - now }, "refused a sign-out: the bot's clock is wrong");
      return { status: 401, body: { error: "The bot's clock is wrong" } };
    }
    try {
      this.revocations.signOut(account, at);
    } catch (err) {
      // It holds until a restart, so the user must not be told that it is done.
      this.log.error({ err }, "could not save a sign-out, check REVOCATIONS_FILE");
      return { status: 500, body: { error: "The sign-out could not be saved" } };
    } finally {
      this.onSignOut(account);
    }
    this.log.info({ account }, "account signed out everywhere");
    return { status: 200, body: { ok: true } };
  }

  private verify(
    token: unknown,
    audience: string,
    use: string,
    maxLifetimeSec?: number,
  ): JwtClaims | undefined {
    if (!this.config.jwtSecret || typeof token !== "string") return undefined;
    const result = verifyHs256Jwt(token, this.config.jwtSecret, {
      audience,
      issuer: this.config.jwtIssuer,
      clockToleranceSec: this.config.jwtClockToleranceSec,
      maxLifetimeSec,
      vipMaxLifetimeSec: maxLifetimeSec,
    });
    return result.valid && result.payload.use === use ? result.payload : undefined;
  }

  private issueAccessToken(identity: JwtClaims): string {
    const { accessTokenTtlSec, jwtMaxLifetimeSec = Infinity, jwtAudience } = this.config;
    return this.sign(identity, {
      aud: jwtAudience ?? DEFAULT_AUDIENCE,
      use: "access",
      ttlSec: Math.min(accessTokenTtlSec, jwtMaxLifetimeSec),
    });
  }

  private issueRefreshToken(identity: JwtClaims): string {
    const { refreshTokenTtlSec, vipRefreshTokenTtlSec } = this.config;
    return this.sign(identity, {
      aud: REFRESH_AUDIENCE,
      use: "refresh",
      ttlSec: identity.plan === "vip" ? vipRefreshTokenTtlSec : refreshTokenTtlSec,
    });
  }

  private sign(
    identity: JwtClaims,
    { ttlSec, ...claims }: { aud: string; use: string; ttlSec: number },
  ): string {
    // Later than a sign-out recorded by a bot whose clock runs ahead.
    const iat = Math.max(Math.floor(this.now() / 1000), this.revocations.earliestIssue(identity));
    return signHs256Jwt(
      {
        ...identity,
        ...claims,
        iss: this.config.jwtIssuer ?? DEFAULT_ISSUER,
        jti: randomUUID(),
        iat,
        exp: iat + ttlSec,
      },
      this.config.jwtSecret as string,
    );
  }

  private dropExpired(): void {
    const now = this.now();
    // Every login lives equally long, so insertion order is expiry order.
    for (const [key, login] of this.logins) {
      if (login.expiresAt > now) return;
      this.logins.delete(key);
    }
  }
}

function pickIdentity(claims: JwtClaims): JwtClaims {
  return Object.fromEntries(
    IDENTITY_CLAIMS.filter((name) => claims[name] !== undefined).map((name) => [
      name,
      claims[name],
    ]),
  );
}

/** Small JSON bodies only; Fastify's own parsers are off for proxying. */
async function readJson(request: FastifyRequest): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.raw as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return {};
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function handleLoginRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  service: LoginService,
): Promise<void> {
  const action = request.url.split("?", 1)[0]?.slice(LOGIN_PATH.length);
  let result: Result;
  if (request.method !== "POST") result = { status: 405, body: { error: "Use POST" } };
  else if (action === "") result = service.start(request.ip);
  else {
    const body = await readJson(request);
    if (action === "/approve") result = service.decide(body.grant);
    else if (action === "/token") result = service.collect(body.deviceCode);
    else if (action === "/logout") result = service.signOut(body.grant);
    else if (action === "/refresh") result = service.refresh(body.refreshToken);
    else result = { status: 404, body: { error: "Not found" } };
  }
  await reply
    .status(result.status)
    .header("content-type", "application/json; charset=utf-8")
    .header("cache-control", "no-store")
    .send(JSON.stringify(result.body));
}
