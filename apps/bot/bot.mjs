#!/usr/bin/env node
/**
 * Wishtunnel token bot — issues personal auth tokens via Telegram.
 *
 * Zero dependencies: plain Node 22 (global fetch) + long polling.
 *
 * Environment:
 *   BOT_TOKEN        Telegram bot token from @BotFather (required)
 *   JWT_SECRET       Must match the wishtunnel server's JWT_SECRET (required)
 *   TOKEN_TTL_DAYS   Token lifetime in days (default 90)
 *   COOLDOWN_MS      Min interval between tokens per user (default 60000)
 *   TOKEN_ISSUER     `iss` claim (default wishtunnel-auth); pair with the
 *                    server's JWT_ISSUER to enforce it
 *   TOKEN_AUDIENCE   `aud` claim (default wishtunnel-server); pair with the
 *                    server's JWT_AUDIENCE to enforce it
 */
import { createHmac, randomUUID } from "node:crypto";

const BOT_TOKEN = process.env.BOT_TOKEN;
const JWT_SECRET = process.env.JWT_SECRET;
const TOKEN_TTL_DAYS = Number(process.env.TOKEN_TTL_DAYS ?? 90);
const COOLDOWN_MS = Number(process.env.COOLDOWN_MS ?? 60_000);
const TOKEN_ISSUER = process.env.TOKEN_ISSUER ?? "wishtunnel-auth";
const TOKEN_AUDIENCE = process.env.TOKEN_AUDIENCE ?? "wishtunnel-server";

if (!BOT_TOKEN || !JWT_SECRET) {
  console.error("BOT_TOKEN and JWT_SECRET environment variables are required");
  process.exit(1);
}

const API = `https://api.telegram.org/bot${BOT_TOKEN}`;

/** telegram user id -> timestamp of last issued token (anti-spam). */
const lastIssued = new Map();

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");

/**
 * Issue a full-bodied HS256 JWT for one Telegram user.
 *
 * Besides the registered claims (iss/aud/sub/jti/iat/nbf/exp) the payload
 * carries the wishtunnel-specific context the server and future billing
 * need: provider identity, display name, plan, scopes and a token schema
 * version so old tokens can be migrated or revoked wholesale.
 */
function makeToken(from) {
  const now = Math.floor(Date.now() / 1000);
  const username = from.username ?? null;
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ") || "user";
  const header = b64({ alg: "HS256", typ: "JWT" });
  const payload = b64({
    iss: TOKEN_ISSUER,
    aud: TOKEN_AUDIENCE,
    sub: `tg:${from.id}:${username ?? name}`,
    jti: randomUUID(),
    iat: now,
    nbf: now,
    exp: now + TOKEN_TTL_DAYS * 86_400,
    ver: 2,
    provider: "telegram",
    provider_id: String(from.id),
    username,
    name,
    plan: "free",
    scope: "tunnel:http tunnel:tcp",
    client: "wishtunnel-bot",
  });
  const signature = createHmac("sha256", JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

async function tg(method, body) {
  const res = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

const esc = (s) =>
  String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

async function reply(chatId, html) {
  await tg("sendMessage", {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  });
}

const WELCOME = [
  "<b>wishtunnel</b> — expose your localhost to the internet.",
  "",
  "Commands:",
  "/token — get your personal auth token",
  "",
  "Quick start:",
  "<code>npm install -g @wishtunnel/cli</code>",
  "<code>wishtunnel auth &lt;your-token&gt;</code>",
  "<code>wishtunnel host 3000 myapp</code>",
].join("\n");

async function handleMessage(msg) {
  const chatId = msg.chat?.id;
  const from = msg.from;
  const text = (msg.text ?? "").trim();
  if (!chatId || !from || from.is_bot) return;

  if (text.startsWith("/start")) {
    await reply(chatId, WELCOME);
    return;
  }

  if (text.startsWith("/token")) {
    const last = lastIssued.get(from.id) ?? 0;
    const waitMs = last + COOLDOWN_MS - Date.now();
    if (waitMs > 0) {
      await reply(
        chatId,
        `⏳ Please wait ${Math.ceil(waitMs / 1000)}s before requesting another token.`,
      );
      return;
    }

    const who = from.username ?? from.first_name ?? "user";
    const token = makeToken(from);
    lastIssued.set(from.id, Date.now());
    console.log(`issued token: tg:${from.id}:${who}`);

    await reply(
      chatId,
      [
        `✅ Your personal token (valid for <b>${TOKEN_TTL_DAYS} days</b>):`,
        "",
        `<code>${esc(token)}</code>`,
        "",
        "Tap the token to copy it, then run:",
        "<code>wishtunnel auth &lt;token&gt;</code>",
        "<code>wishtunnel host 3000</code>",
        "",
        "⚠️ Keep it private — anyone with this token can open tunnels as you.",
      ].join("\n"),
    );
    return;
  }

  await reply(chatId, "Unknown command. Use /token to get your auth token.");
}

async function main() {
  const me = await tg("getMe", {});
  if (!me.ok) {
    console.error("getMe failed — is BOT_TOKEN correct?", me);
    process.exit(1);
  }
  console.log(`wishtunnel token bot online as @${me.result.username}`);

  let offset = 0;
  for (;;) {
    try {
      const updates = await tg("getUpdates", {
        offset,
        timeout: 50,
        allowed_updates: ["message"],
      });
      if (!updates.ok) {
        console.error("getUpdates failed:", updates.description ?? updates);
        await new Promise((r) => setTimeout(r, 5_000));
        continue;
      }
      for (const update of updates.result) {
        offset = update.update_id + 1;
        if (update.message) {
          try {
            await handleMessage(update.message);
          } catch (err) {
            console.error("handler error:", err);
          }
        }
      }
    } catch (err) {
      console.error("polling error:", err.message ?? err);
      await new Promise((r) => setTimeout(r, 5_000));
    }
  }
}

main();
