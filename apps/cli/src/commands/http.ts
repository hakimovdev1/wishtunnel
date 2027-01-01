import chalk from "chalk";
import ora from "ora";
import { TunnelClient } from "../client";
import { Dashboard } from "../dashboard";
import { readCliConfig, resolveServerUrl } from "../config";
import { copyToClipboard } from "../clipboard";
import { refreshTokenFor } from "../login";
import { ensureToken, renewSavedToken } from "../session";
import { findUpdate } from "../update-check";
import { CLI_VERSION } from "../version";

export interface HttpCommandOptions {
  subdomain?: string;
  host?: string;
  server?: string;
}

export async function runHttp(portArg: string, options: HttpCommandOptions): Promise<void> {
  const port = /^\d+$/.test(portArg) ? Number(portArg) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(chalk.red(`Invalid port: ${portArg}`));
    console.error(chalk.dim("Use the port your app runs on, e.g. wishtunnel http 3000"));
    process.exitCode = 1;
    return;
  }

  const config = await readCliConfig();
  const serverUrl = resolveServerUrl(options.server, config);
  const token = await ensureToken(config, serverUrl);
  const canRenew = refreshTokenFor(await readCliConfig(), serverUrl) !== undefined;

  // ora would otherwise take over stdin, which the dashboard keys need.
  const text = `Connecting to wishtunnel servers (${serverUrl})...`;
  const spinner = ora({ text, discardStdin: false }).start();
  const dashboard = new Dashboard();

  const client = new TunnelClient({
    serverUrl,
    localPort: port,
    localHost: options.host,
    subdomain: options.subdomain,
    token,
    renewToken: canRenew ? () => renewSavedToken(serverUrl) : undefined,
    protocol: "http",
  });

  let everConnected = false;
  let userExiting = false;
  let fatalError: Error | undefined;

  let publicUrl: string | undefined;

  client.on("connected", (info) => {
    const previousUrl = publicUrl;
    publicUrl = info.url;
    spinner.stop();
    dashboard.start(info, client.localTarget);
    if (previousUrl && previousUrl !== info.url) dashboard.setUrlChanged(previousUrl);
    if (!everConnected) {
      // Only now, so a slow registry can never hold up the tunnel.
      void findUpdate(CLI_VERSION).then((notice) => {
        if (notice) dashboard.setUpdateNotice(notice);
      });
    }
    everConnected = true;
  });

  client.on("local", (reachable, target) => dashboard.setLocal(reachable, target));

  client.on("request", (entry) => dashboard.addRequest(entry));

  client.on("reconnecting", (attempt, delayMs, reason) => {
    const wait = Math.max(1, Math.round(delayMs / 1000));
    if (everConnected) {
      dashboard.setStatus("reconnecting", `${reason}; attempt ${attempt} in ${wait}s`);
    } else {
      spinner.text = `Not connected: ${reason}. Retrying in ${wait}s (attempt ${attempt})...`;
      if (!spinner.isSpinning) spinner.start();
    }
  });

  client.on("error", (err) => {
    fatalError = err;
    if (!everConnected) {
      spinner.fail(chalk.red(err.message));
    }
  });

  // Fatal termination (e.g. REGISTER_ERROR mid-session): never leave the
  // dashboard hanging on "reconnecting" — report and exit.
  client.on("closed", () => {
    dashboard.stop();
    spinner.stop();
    if (userExiting) return;
    if (fatalError && everConnected) {
      console.error(chalk.red(`\nTunnel closed: ${fatalError.message}`));
    }
    if (fatalError?.message.includes("authentication")) {
      console.error(chalk.dim("Sign in again with: wishtunnel auth"));
    }
    process.exit(fatalError ? 1 : 0);
  });

  const shutdown = (): void => {
    if (userExiting) return;
    userExiting = true;
    dashboard.stop();
    spinner.stop();
    console.log(chalk.dim("\nClosing tunnel..."));
    void client.stop().then(() => process.exit(0));
    // Hard exit if the socket refuses to close promptly.
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (process.stdin.isTTY && process.stdout.isTTY) {
    // Raw mode delivers single keys, and Ctrl+C as a character, not a signal.
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", (input: Buffer) => {
      const key = input.toString().toLowerCase();
      if (key === "\u0003" || key === "\u0004") shutdown();
      else if (key === "q") void dashboard.toggleQr();
      else if (key === "c" && publicUrl) {
        void copyToClipboard(publicUrl).then(() => dashboard.flash("URL copied."));
      }
    });
  }

  client.start();
}
