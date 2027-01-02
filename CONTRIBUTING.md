# Contributing

Bug reports, ideas and pull requests are welcome. By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Report a bug or suggest an idea

[Open an issue](https://github.com/hakimovdev1/wishtunnel/issues/new/choose) and pick a template. Never paste your token or the contents of `~/.wishtunnel/config.json`.

Found a security problem? Do not open an issue. Follow [SECURITY.md](SECURITY.md) instead.

## Set up the project

You need Node.js 22+ and pnpm.

```bash
git clone https://github.com/hakimovdev1/wishtunnel.git
cd wishtunnel
pnpm install
pnpm build
```

To try your changes, run a local server and connect the CLI to it, as shown in [Run your own server](README.md#run-your-own-server-developers). Please do not test against `tunnel.wishdevs.uz`: other people use it.

The [README](README.md#how-it-works) explains how a tunnel works and what each folder contains. The Telegram bot is not in this repo.

## Make a change

1. For anything bigger than a small fix, open an issue first, so we can agree on the approach before you spend time on it.
2. Fork the repo and create a branch from `main`.
3. Keep the pull request to one topic. Add or update tests when behavior changes, and update the docs if users will notice.
4. Run the same checks as CI:
   ```bash
   pnpm build
   pnpm typecheck
   pnpm lint
   pnpm test
   ```
5. Open a pull request against `main`.

**Keep old CLI versions working.** People do not all update at once, so the server must still accept CLIs that are already released. Take extra care in `packages/protocol`.

Commit messages start with a type, for example `feat(cli): ...`, `fix(server): ...` or `docs: ...`.

Contributions are released under the [MIT license](LICENSE).
