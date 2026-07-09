# wishtunnel

Instantly expose a local server to the public internet — like ngrok or Cloudflare Tunnel, self-hostable, built on Node.js streams and multiplexed WebSockets.

```bash
npm install -g @wishtunnel/cli
wishtunnel http 3000
# ➜ https://swift-otter-3fa1.wishtunnel.com  ->  http://127.0.0.1:3000
```

## Architecture

```text
                          public internet
                                │
                     https://abc.wishtunnel.com
                                │
                        ┌───────▼────────┐
                        │     nginx      │  TLS termination, wildcard cert
                        │ *.wishtunnel.…│
                        └───────┬────────┘
                                │ HTTP (Host header selects tunnel)
                    ┌───────────▼─────────────┐
                    │   @wishtunnel/server    │
                    │  Fastify wildcard proxy │
                    │  ┌───────────────────┐  │
   HTTP_REQUEST /   │  │ ConnectionManager │  │   one WebSocket per CLI,
   DATA_CHUNK /     │  │ subdomain → WS    │  │   many streams per WebSocket
   STREAM_END       │  └───────────────────┘  │   (64 KiB interleaved chunks,
                    └───────────┬─────────────┘    1 MiB backpressure HWM)
                                │ wss://…/_tunnel
                        ┌───────▼────────┐
                        │ @wishtunnel/cli │  undici → localhost
                        └───────┬────────┘
                                │
                         http://127.0.0.1:3000
```

Every public HTTP request becomes a `streamId`-tagged message sequence
(`HTTP_REQUEST` → `DATA_CHUNK`* → `STREAM_END`) multiplexed over the CLI's
single WebSocket, and the response flows back the same way
(`HTTP_RESPONSE` → `DATA_CHUNK`* → `STREAM_END`). Chunks are capped at
64 KiB so a large download on one stream never blocks a small JSON call on
another, and both sides pause their source streams whenever
`ws.bufferedAmount` crosses the 1 MiB high-water mark.

## Workspace layout

| Package | Purpose |
| --- | --- |
| [`@wishtunnel/protocol`](packages/protocol) | Zod message schemas + hardened `MessageParser` (the wire contract) |
| [`@wishtunnel/utils`](packages/utils) | pino logger factory, `pumpStreamToWebSocket` backpressure pump, `StreamRegistry` |
| [`@wishtunnel/types`](packages/types) | Shared TypeScript definitions |
| [`@wishtunnel/server`](apps/server) | Fastify wildcard reverse proxy + WebSocket tunnel gateway |
| [`@wishtunnel/cli`](apps/cli) | The `wishtunnel` command developers install globally |

## Development

Requires Node.js ≥ 22 and pnpm 9.

```bash
pnpm install
pnpm build        # tsup builds every package (topological order)
pnpm test         # vitest: unit + full end-to-end tunnel integration test
pnpm typecheck    # strict tsc across the workspace
pnpm lint

# run a local stack
DOMAIN=localhost PUBLIC_SCHEME=http PORT=8080 pnpm dev:server
node apps/cli/dist/index.js http 3000 --server ws://localhost:8080/_tunnel
```

## Deployment

Production assets live in [`deploy/`](deploy):

- `Dockerfile.server` — multi-stage Node 22 alpine image, non-root runtime
- `docker-compose.yml` — server + nginx TLS terminator
- `nginx.conf` — wildcard-cert TLS termination and WebSocket upgrade config

See [`apps/server/README.md`](apps/server/README.md) for environment variables.

## Publishing

Pushing a `v*` tag runs `.github/workflows/publish.yml`, which builds, tests,
and publishes every workspace package to npm under the `@wishtunnel` scope.

## Contributing

1. Fork and branch from `main`.
2. `pnpm install && pnpm build && pnpm test` must pass.
3. Keep the protocol backwards-compatible; add new message types rather than
   changing existing ones.
4. Open a PR — CI runs build, typecheck, and the end-to-end suite.

## License

MIT
