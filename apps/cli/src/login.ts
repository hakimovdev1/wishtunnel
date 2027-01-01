import { setTimeout as sleep } from "node:timers/promises";
import type { CliConfig } from "@wishtunnel/types";
import { DEFAULT_SERVER_URL, TOKEN_BOT_URL } from "./config";
import { inspectToken } from "./token";

const REQUEST_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 1_500;
/** A little longer than the server keeps a sign-in, in case it never says so. */
const SIGN_IN_DEADLINE_MS = 11 * 60_000;

/** The only kind of link we are willing to open on a server's say-so. */
const BOT_LINK_RE = /^https:\/\/t\.me\/[A-Za-z0-9_]{1,64}\?start=[A-Za-z0-9_-]{1,64}$/;

export interface LoginPrompt {
  /** Opens the Telegram bot with this login attached. */
  url: string;
  /** Shown here and by the bot, so the user can see that they belong together. */
  confirmationCode: string;
}

export interface Credentials {
  token: string;
  refreshToken: string;
}

export type LoginResult =
  | { kind: "signed-in"; credentials: Credentials }
  /** The server lets anyone in. */
  | { kind: "not-needed" }
  /** The server is older than this sign-in; fall back to pasting a token. */
  | { kind: "unsupported" }
  | { kind: "denied" }
  | { kind: "expired" };

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

export function isOfficialServer(serverUrl: string): boolean {
  return new URL(serverUrl).host === new URL(DEFAULT_SERVER_URL).host;
}

function loginUrl(serverUrl: string, action = ""): URL {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "ws:" ? "http:" : "https:";
  url.pathname = `${url.pathname.replace(/\/$/, "")}/login${action}`;
  return url;
}

async function post(serverUrl: string, action: string, payload: unknown): Promise<Reply> {
  const res = await fetch(loginUrl(serverUrl, action), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    // Credentials go to the configured server and nowhere else.
    redirect: "error",
  });
  const body: unknown = await res.json().catch(() => undefined);
  return {
    status: res.status,
    body: typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {},
  };
}

/**
 * Sign in through the Telegram bot. `onPrompt` shows the link; the promise
 * settles when the user has decided. Throws when the server is unreachable.
 */
export async function signIn(
  serverUrl: string,
  onPrompt: (prompt: LoginPrompt) => void,
  options: { pollIntervalMs?: number } = {},
): Promise<LoginResult> {
  const { status, body } = await post(serverUrl, "", {});
  if (status === 200 && body.authRequired === false) return { kind: "not-needed" };
  if (status === 429) throw new Error("too many sign-ins in progress, try again in a few minutes");
  const { url, deviceCode, confirmationCode } = body;
  if (
    status !== 200 ||
    typeof url !== "string" ||
    typeof deviceCode !== "string" ||
    typeof confirmationCode !== "string" ||
    !BOT_LINK_RE.test(url) ||
    !/^[A-Z0-9-]{1,16}$/.test(confirmationCode)
  ) {
    return { kind: "unsupported" };
  }

  // Our bot vouches for our server only. Another server showing its link has
  // started a sign-in there in the user's name and would keep the result.
  const usesOfficialBot = url.toLowerCase().startsWith(`${TOKEN_BOT_URL}?`);
  if (usesOfficialBot && !isOfficialServer(serverUrl)) {
    throw new Error(
      `${new URL(serverUrl).host} asks you to sign in with the bot of another server. ` +
        "Do not confirm it. If this is your own server, set LOGIN_BOT_URL to your own bot.",
    );
  }

  onPrompt({ url, confirmationCode });
  const deadline = Date.now() + SIGN_IN_DEADLINE_MS;
  while (Date.now() < deadline) {
    await sleep(options.pollIntervalMs ?? POLL_INTERVAL_MS);
    let reply: Reply;
    try {
      reply = await post(serverUrl, "/token", { deviceCode });
    } catch {
      continue; // A hiccup while the user is on their phone; the login lives on.
    }
    const { token, refreshToken } = reply.body;
    if (reply.status === 200 && typeof token === "string" && typeof refreshToken === "string") {
      return { kind: "signed-in", credentials: { token, refreshToken } };
    }
    if (reply.status === 403) return { kind: "denied" };
    if (reply.status === 410) return { kind: "expired" };
  }
  return { kind: "expired" };
}

/**
 * Get a fresh access token. Returns undefined when the user has to sign in
 * again, and throws when the server cannot be asked right now.
 */
export async function renewToken(
  serverUrl: string,
  refreshToken: string,
): Promise<string | undefined> {
  const { status, body } = await post(serverUrl, "/refresh", { refreshToken });
  if (status === 200 && typeof body.token === "string") return body.token;
  if (status === 401) return undefined;
  throw new Error(`server answered with HTTP ${status}`);
}

/**
 * The saved refresh token, if it may be sent to this server. It lasts for
 * weeks, so it never goes to a server other than the one that issued it.
 */
export function refreshTokenFor(config: CliConfig, serverUrl: string): string | undefined {
  if (!config.refreshToken || config.refreshServer !== serverUrl) return undefined;
  return inspectToken(config.refreshToken)?.expired ? undefined : config.refreshToken;
}

/**
 * What a rejected token means to the user, or undefined if the error is about
 * something else. The server's own wording is made for logs and older CLIs.
 */
export function explainAuthFailure(message: string): string | undefined {
  const reason = /authentication (?:failed: ([^,]*)|required)/.exec(message);
  if (!reason) return undefined;
  const why = reason[1];
  if (why === undefined) return "This server needs you to sign in.";
  if (/signed out/.test(why)) return "You signed out everywhere with /logout in Telegram.";
  if (/expired/.test(why)) return "Your sign-in has expired.";
  return `Your saved sign-in no longer works (${why}).`;
}
