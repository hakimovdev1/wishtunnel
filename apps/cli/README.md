# @wishtunnel/cli

Expose your local server to the public internet in one command.

```bash
npm install -g @wishtunnel/cli
wishtunnel http 3000
```

Requires Node.js 22 or newer. The first time you run it, the CLI asks you to sign in (see [Sign-in](#sign-in)).

```text
  wishtunnel  — secure tunnels to localhost

  Status:      ● Online
  Version:     v1.2.1
  Forwarding:  https://swift-otter-3fa1.tunnel.wishdevs.uz -> http://127.0.0.1:3000
  Tunnel ID:   5f0c2e8a-3b1d-4e7a-9c2f-1a2b3c4d5e6f
  Uptime:      3m 12s
  Requests:    2 (avg 30 ms)

  Connections (last 10)
  ┌─────────┬──────────────────────────┬────────┬──────────┐
  │ Method  │ Path                     │ Status │ Latency  │
  ├─────────┼──────────────────────────┼────────┼──────────┤
  │ GET     │ /api/users               │ 200    │ 12 ms    │
  │ POST    │ /api/login               │ 401    │ 48 ms    │
  └─────────┴──────────────────────────┴────────┴──────────┘

  c copy URL   q show QR code   Ctrl+C stop
```

## Commands

| Command | Description |
| --- | --- |
| `wishtunnel http <port>` | Expose a local HTTP server (alias: `wishtunnel host`). Signs you in first if needed |
| `wishtunnel host 4040 backend` | Request `backend.<domain>` for local port 4040 |
| `wishtunnel http 3000 --subdomain my-app` | Same via flag |
| `wishtunnel http 3000 --host 0.0.0.0` | Forward to a non-loopback local host |
| `wishtunnel http 3000 --server wss://tunnel.example.com/_tunnel` | Use a self-hosted server |
| `wishtunnel auth` | Sign in with Telegram and save the result. `--server` picks the server to sign in to |
| `wishtunnel auth <token>` | Save a token you already have. `--server` is not used here |

## Sign-in

When there is no saved sign-in, `wishtunnel http` and `wishtunnel auth` show a link to the Telegram bot (`https://t.me/wishtunnel_bot`), a QR code for it, and a confirmation code. Open the link or scan the code, press Start in the bot, and check that the code the bot shows matches the one in your terminal. The CLI picks up the result by itself, so there is nothing to copy.

A sign-in lasts 30 days (60 for VIP accounts). Access tokens renew in the background shortly before they expire, so a running tunnel is not interrupted. When a sign-in runs out or you sign out, the next `wishtunnel http` asks you to sign in and then opens the tunnel. A tunnel that is running at that moment closes.

To sign out on every computer, send `/logout` to the bot. Your open tunnels close and all your earlier tokens stop working. Do this if you lose a computer or approved a sign-in that was not yours.

Servers that do not require sign-in skip this step. Servers that do not offer Telegram sign-in ask you to paste a token instead.

`wishtunnel auth <token>` saves a token you already have, for example one copied from the bot. A pasted token is not renewed, and saving it replaces the saved sign-in. It is refused if it has already expired.

## Tunnels and URLs

- Each account has its own fixed addresses. A tunnel gets the same URL each time it starts, as long as that URL is not in use by another of your tunnels.
- An account may have 3 tunnels open at once, or 10 for VIP accounts. Further tunnels are refused until you close one.
- A name you choose must be at least 5 characters long. Some names are reserved, for example `www`, `api` and `admin`.

## Dashboard keys

- `c` copies the public URL.
- `q` shows or hides a QR code for the public URL.
- `Ctrl+C` stops the tunnel.

Where stdout is not a terminal (CI, pipes), the CLI prints plain log lines instead of the dashboard.

## Configuration

Config lives at `~/.wishtunnel/config.json`:

```json
{
  "token": "eyJhbGciOi...",
  "refreshToken": "eyJhbGciOi...",
  "refreshServer": "wss://tunnel.example.com/_tunnel",
  "serverUrl": "wss://tunnel.example.com/_tunnel"
}
```

`token` and `refreshToken` are written by sign-in. Keep them private. A sign-in is only used with the server it was made for.

The server is chosen in this order: the `--server` flag, then the `WISHTUNNEL_SERVER` environment variable, then `serverUrl` in the config file, then the default `wss://tunnel.wishdevs.uz/_tunnel`.

## What works

- WebSockets, for example Vite and Next.js hot reload, or socket.io. Both the CLI and the server must be up to date for WebSockets.
- Server-sent events (SSE).
- Large transfers.

Redirects from the local app that point at `localhost:<port>` (or `127.0.0.1`, `0.0.0.0` or `[::1]`) are rewritten to the public URL, so they stay on the tunnel.

Without `--host`, the CLI looks for the app on `127.0.0.1` and then on `::1`, so apps that listen on IPv4 or IPv6 are both found.

If nothing is listening on the local port, the dashboard says so and visitors get a 502 error until the app starts. The tunnel itself stays up.

## Resilience

If the connection drops, the dashboard shows a reconnecting state and the CLI retries with exponential backoff (1s → 30s). Requests that were in progress when the connection dropped fail. Requests made after the reconnect work normally.

On reconnect the CLI asks for the same name, so the URL normally stays the same. If it has changed, the dashboard says so.

The CLI also checks npm for a newer version once it has connected, and prints a one-line notice if there is one. This check never delays the tunnel.

## Programmatic use

```ts
import { TunnelClient } from "@wishtunnel/cli";

const client = new TunnelClient({
  serverUrl: "wss://tunnel.wishdevs.uz/_tunnel",
  localPort: 3000,
  token: "<your token>", // the official server requires one
});
client.on("connected", (info) => console.log(info.url));
client.on("error", (err) => console.error(err.message));
client.start();
```

`TunnelClient` does not sign in by itself. Pass a `token`. To have it renewed while running, also pass `renewToken`, a function that returns a fresh token, or `undefined` when the user has to sign in again.

Always listen for `error`. It is emitted when registration fails or a protocol error occurs, and an unhandled `error` event throws.
