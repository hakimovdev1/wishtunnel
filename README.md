# wishtunnel

Share a local server on the internet with one command, like ngrok or Cloudflare Tunnel. You can also host your own tunnel server.

**Why use it:** your local app gets a public address, and you don't need to open ports on your router.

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

## Run your own server (developers)

Requires Node.js 22+ and pnpm.

```bash
pnpm install
pnpm build
DOMAIN=localhost PUBLIC_SCHEME=http PORT=8080 pnpm dev:server
node apps/cli/dist/index.js http 3000 --server ws://localhost:8080/_tunnel
```

Server settings include `PORT`, `DOMAIN`, `PUBLIC_SCHEME` and `JWT_SECRET`. Set `JWT_SECRET` on any public server: without it, anyone can open tunnels. See `apps/server` for the full list. Docker and nginx files are included for deployment.

Checks: `pnpm test`, `pnpm lint`, `pnpm typecheck`
