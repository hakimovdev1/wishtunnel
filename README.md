# wishtunnel

Share a local server on the internet with one command, like ngrok or Cloudflare Tunnel. You can also host your own tunnel server.

**Why use it:** your local app gets a public address, and you don't need to open ports on your router.

![A terminal running "wishtunnel http 3000 myapp": it shows the public address and a live list of requests](docs/demo.gif)

## Use it

1. Install the CLI:
   ```bash
   npm install -g @wishtunnel/cli
   ```
2. Start a tunnel to your local server on port 3000:
   ```bash
   wishtunnel http 3000
   ```

The first time, the CLI asks you to sign in: open the link it shows and confirm in the project's Telegram bot, which is not in this repo. After that it signs in by itself. The default server is `wss://tunnel.wishdevs.uz/_tunnel`. To use a different server, set `WISHTUNNEL_SERVER` or pass `--server`.

Good to know:

- You get the same address every time. To choose a name yourself, add it: `wishtunnel http 3000 myapp`.
- WebSockets and server-sent events work, so hot reload in Vite and Next.js works too.
- Press `q` for a QR code to open your app on a phone, or `c` to copy the address.
- The address is public: anyone who has it can open your app. See [SECURITY.md](SECURITY.md).

All commands and options are in the [CLI guide](apps/cli/README.md).

## How it works

```text
 visitor                     tunnel server                   your computer
 browser  ── HTTPS ──▶  myapp.tunnel.wishdevs.uz  ◀── WebSocket ──  wishtunnel ──▶ localhost:3000
```

1. The CLI opens one outgoing WebSocket to the tunnel server. That is why no router or firewall settings are needed.
2. The server gives the tunnel an address. When a visitor opens it, the server finds the tunnel by the host name and passes the request down the WebSocket.
3. The CLI sends the request to your local app and streams the answer back the same way.

Many requests share that one connection. They are split into small pieces and each has its own flow control, so a large download does not hold up the others, and a slow visitor does not fill the server's memory.

| Folder | What is in it |
| --- | --- |
| [`apps/cli`](apps/cli) | The `wishtunnel` command |
| [`apps/server`](apps/server) | The tunnel server |
| [`packages/protocol`](packages/protocol) | The messages the two exchange |
| [`packages/utils`](packages/utils), [`packages/types`](packages/types) | Streaming code and types they share |
| [`deploy`](deploy) | Docker and nginx files |

## Run your own server (developers)

Requires Node.js 22+ and pnpm.

```bash
pnpm install
pnpm build
DOMAIN=localhost PUBLIC_SCHEME=http PORT=8080 pnpm dev:server
node apps/cli/dist/index.js http 3000 --server ws://localhost:8080/_tunnel
```

Server settings include `PORT`, `DOMAIN`, `PUBLIC_SCHEME` and `JWT_SECRET`. Set `JWT_SECRET` on any public server: without it, anyone can open tunnels. See the [server guide](apps/server/README.md) for the full list. Docker and nginx files are included for deployment.

Checks: `pnpm test`, `pnpm lint`, `pnpm typecheck`

## Help and license

Found a bug or have an idea? Open an issue. For security problems, follow [SECURITY.md](SECURITY.md) instead. Want to help with the code? See [CONTRIBUTING.md](CONTRIBUTING.md).

[MIT](LICENSE)
