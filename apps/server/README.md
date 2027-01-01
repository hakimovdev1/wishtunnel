# @wishtunnel/server

The wishtunnel backend: a Fastify reverse proxy that routes wildcard-subdomain
HTTP traffic into multiplexed CLI WebSocket tunnels.

## Running

This package has no command of its own. Build it and run the output:

```bash
pnpm --filter @wishtunnel/server build
DOMAIN=tunnel.wishdevs.uz JWT_SECRET=... node apps/server/dist/index.js
```

From the monorepo root, `pnpm dev:server` rebuilds the server in watch mode when its sources change. For production, use [Deployment](#deployment).

Set `JWT_SECRET` on any public server. Without it, anyone who can reach the server can open a tunnel.

## Environment variables

`apps/server/src/config.ts` is the source of truth for these names and defaults.

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | HTTP + WebSocket listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `DOMAIN` | `wishtunnel.local` | Apex domain; tunnels live at `<sub>.$DOMAIN` |
| `PUBLIC_SCHEME` | `https` | Scheme used in public tunnel URLs (TLS terminates at nginx) |
| `JWT_SECRET` | *(unset)* | At least 16 characters. Must equal the Telegram bot's `JWT_SECRET`. If set, clients must AUTH with a valid HS256 JWT; unset = anonymous tunnels for anyone who can reach the server. Changing it ends all sign-ins and changes every permanent tunnel name |
| `JWT_ISSUER` | *(unset)* | If set, the token's `iss` claim must match exactly |
| `JWT_AUDIENCE` | *(unset)* | If set, the token's `aud` claim must match (or include) this value |
| `JWT_CLOCK_TOLERANCE_SEC` | `30` | Allowed clock skew when validating `exp` / `nbf` |
| `JWT_REQUIRE_EXP` | `true` | Reject tokens without an `exp` claim (tokens must be time-limited) |
| `JWT_MAX_LIFETIME_SEC` | *(unset)* | If set, reject tokens whose `exp - iat` exceeds it, e.g. `21600` for 6h. Does not apply to VIP tokens |
| `JWT_VIP_MAX_LIFETIME_SEC` | `5184000` (60 days) | The same limit for tokens whose `plan` is `vip` |
| `LOGIN_BOT_URL` | `https://t.me/wishtunnel_bot` | Telegram bot that confirms CLI sign-ins. Must look like `https://t.me/<bot>` |
| `REVOCATIONS_FILE` | `~/.wishtunnel-server/revocations.json` | Remembers who signed out with `/logout`. Keep it on persistent storage: if it is lost, signed-out tokens work again until they expire |
| `ACCESS_TOKEN_TTL_SEC` | `21600` (6h) | Lifetime of access tokens issued by CLI sign-in. The CLI renews them itself |
| `REFRESH_TOKEN_TTL_SEC` | `2592000` (30 days) | How long a CLI sign-in lasts |
| `VIP_REFRESH_TOKEN_TTL_SEC` | `5184000` (60 days) | How long a VIP CLI sign-in lasts |
| `MAX_TUNNELS_PER_USER` | `3` | Tunnels one account may have open at the same time |
| `VIP_MAX_TUNNELS_PER_USER` | `10` | The same limit for VIP accounts |
| `TRUST_PROXY` | `loopback,linklocal,uniquelocal` | Peers whose `X-Forwarded-For` is believed when working out the visitor's IP: addresses, CIDR ranges or presets. Empty = trust none |
| `MAX_BODY_BYTES` | `67108864` | Per-request body cap (64 MiB) |
| `RATE_LIMIT_MAX` | `100` | Requests per window per tunnel; sign-in requests are counted per client IP |
| `RATE_LIMIT_WINDOW_MS` | `1000` | Rate limit window |
| `HEARTBEAT_INTERVAL_MS` | `30000` | WS ping interval; sockets missing 2 pongs are terminated |
| `REQUEST_TIMEOUT_MS` | `30000` | Max wait for the CLI to produce response headers (then 504) |
| `STREAM_IDLE_TIMEOUT_MS` | `120000` | Idle multiplexed streams are destroyed after this; an upload that stalls this long gets a 408 |
| `RECONNECT_GRACE_MS` | `60000` | Subdomain reservation window for reconnecting CLIs |
| `SHUTDOWN_GRACE_MS` | `15000` | Graceful-shutdown drain window for active streams |
| `LOG_LEVEL` | `info` | pino log level |

## Endpoints

- `GET https://$DOMAIN/healthz` — platform health + tunnel counts
- `wss://$DOMAIN/_tunnel` — CLI tunnel gateway
- `POST https://$DOMAIN/_tunnel/login` — start a CLI sign-in (see [Sign-in](#sign-in))
- `POST https://$DOMAIN/_tunnel/login/token`, `/refresh` — used by the CLI to collect and renew its tokens
- `POST https://$DOMAIN/_tunnel/login/approve`, `/logout` — used by the Telegram bot only
- `*.$DOMAIN/**` — proxied into the matching tunnel

The login endpoints are served on the apex domain, not on a tunnel's subdomain. On a tunnel's subdomain the same paths are proxied to that tunnel like any other request.

## Sign-in

With `JWT_SECRET` set, `POST /_tunnel/login` returns a link to the bot, a confirmation code and a secret device code. Without `JWT_SECRET` it returns `authRequired: false`, and the CLI skips sign-in.

1. The CLI sends the user to the bot with the link. The bot shows a confirmation code, which the user compares with the one in the terminal before confirming.
2. The bot sends a short-lived signed grant to `/_tunnel/login/approve`.
3. The CLI polls `/_tunnel/login/token` with its device code and receives an access token and a refresh token. It renews the access token later with `/_tunnel/login/refresh`.

A pending sign-in expires after 10 minutes. Each client address (an IPv6 `/64` counts as one) may have 20 pending at once.

A user who sends `/logout` to the bot signs out everywhere: their open tunnels close, and every token issued to them until then is refused. A single sign-in cannot be revoked on its own. To end the sign-ins of all users, change `JWT_SECRET`. That also changes every permanent tunnel name, and the bot must be updated to match.

**Self-hosting:** the CLI refuses to sign in through any server other than the official one if the bot link is the official bot. If you run your own server, run your own Telegram bot with the same `JWT_SECRET`, point it at your server with `TUNNEL_SERVER_URL`, and set `LOGIN_BOT_URL` on your server to that bot.

## Limits

- Tunnels per account: `MAX_TUNNELS_PER_USER` (3), or `VIP_MAX_TUNNELS_PER_USER` (10) for VIP. A further registration is refused.
- Per tunnel: 1024 concurrent requests and streams, and 256 WebSockets. These are fixed in the code, not environment variables. WebSocket upgrades count against `RATE_LIMIT_MAX` too.
- Account tunnels get fixed names derived from the account and `JWT_SECRET`, so a user keeps their URL. A name taken by another tunnel is skipped.
- Requested names must be at least 5 characters long and must not be reserved (`www`, `api`, `admin`, and others in `src/subdomains.ts`).

## Token lifetime

The access token a CLI uses lasts `ACCESS_TOKEN_TTL_SEC` (6h by default), and the CLI renews it in the background shortly before it expires. The server rejects tokens with no `exp` claim.

When a token's `exp` passes while a tunnel is connected, the server sends `REGISTER_ERROR` with `token expired` and closes the session. A CLI that can renew its token does so and keeps the tunnel. Otherwise it exits and tells the user to sign in again.

Tokens you paste into the CLI are not renewed. They work until they expire.

## Graceful shutdown

On `SIGTERM`/`SIGINT` the server: stops accepting tunnels, answers new HTTP
requests with 503, drains in-flight streams (up to `SHUTDOWN_GRACE_MS`),
sends `DISCONNECT` to every CLI, then closes Fastify.

## Deployment

Use `deploy/Dockerfile.server` and `deploy/docker-compose.yml`. Nginx terminates TLS with a wildcard certificate and upgrades `/_tunnel` WebSockets. A wildcard DNS record (`*.your-domain.com`) must point at the edge.

1. Create `deploy/.env` with `JWT_SECRET`, the same value as the bot's (for example from `openssl rand -hex 32`). Docker Compose refuses to start without it.
2. To use another domain, change it in two places. `DOMAIN` is set to `tunnel.wishdevs.uz` in `deploy/docker-compose.yml`, and `server_name` is `tunnel.wishdevs.uz` and `*.tunnel.wishdevs.uz` in `deploy/nginx.conf`.
3. Put a wildcard certificate where `deploy/docker-compose.yml` mounts it from (`/etc/letsencrypt/live/tunnel.wishdevs.uz/`).
4. Start it from the `deploy` directory with `docker compose up -d`.
