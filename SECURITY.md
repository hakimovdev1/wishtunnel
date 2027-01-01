# Security

## Report a vulnerability

Please do not open a public issue for a security problem.

Report it privately on GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. If that button is missing, write to the author's email address in `package.json` of any package, for example [`apps/cli/package.json`](apps/cli/package.json).

Helpful things to include:

- what an attacker can do, and what they need for it
- steps or a small script that shows it
- the version (`wishtunnel --version`), and whether it concerns the CLI, the server or both

Please test against your own server, not against `tunnel.wishdevs.uz` or other people's tunnels. [`README.md`](README.md) shows how to run one locally.

## Supported versions

Only the latest release gets security fixes. Update the CLI with `npm install -g @wishtunnel/cli`.

## Good to know when you use a tunnel

- **A tunnel is public.** Anyone who has the URL can reach your local app, and wishtunnel does not add a password. Do not expose an app that has no login of its own if its data matters.
- **The server sees the traffic.** HTTPS ends at the tunnel server, so whoever runs that server could read requests and responses. Run your own server if that is a problem.
- **If you lose a computer** or confirmed a sign-in that was not yours, send `/logout` to the Telegram bot. It closes your tunnels and makes all your earlier tokens stop working.
- **If you run a server**, always set `JWT_SECRET`. Without it, anyone can open tunnels. See [`apps/server/README.md`](apps/server/README.md).
