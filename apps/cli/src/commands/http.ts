import { spawn } from "node:child_process";
import { platform } from "node:os";
import chalk from "chalk";
import ora from "ora";
import { input, password } from "@inquirer/prompts";
import type { CliConfig } from "@wishtunnel/types";
import { TunnelClient } from "../client";
import { Dashboard } from "../dashboard";
import {
  CONFIG_PATH,
  DEFAULT_SERVER_URL,
  TOKEN_BOT_URL,
  readCliConfig,
  writeCliConfig,
} from "../config";
import { formatDuration, inspectToken } from "../token";

export interface HttpCommandOptions {
  subdomain?: string;
  host: string;
  server?: string;
}

/** Best-effort cross-platform browser opener; never throws. */
function openInBrowser(url: string): void {
  const os = platform();
  const [cmd, args]: [string, string[]] =
    os === "darwin"
      ? ["open", [url]]
      : os === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Opening a browser is a convenience; the URL was already printed.
  }
}

/**
 * Interactive token bootstrap: if no usable token is saved yet, point the user
 * at the Telegram bot, open it on Enter, then accept and persist the token.
 * Saved tokens are short-lived, so an expired one counts as missing.
 */
async function ensureToken(config: CliConfig): Promise<string | undefined> {
  const status = config.token ? inspectToken(config.token) : undefined;
  const expired = status?.expired === true;
  if (config.token && !expired) {
    if (status) {
      console.log(chalk.dim(`Auth token valid for ${formatDuration(status.remainingMs)}.`));
    }
    return config.token;
  }
  // Non-interactive contexts (CI, pipes) cannot prompt; let the server decide.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    if (expired) {
      console.error(
        chalk.yellow(`Your saved token has expired — get a new one from ${TOKEN_BOT_URL}`),
      );
    }
    return config.token;
  }

  console.log(
    expired
      ? chalk.yellow("\nYour auth token has expired — wishtunnel needs a fresh one.")
      : chalk.yellow("\nNo auth token found — wishtunnel needs one to open tunnels."),
  );
  console.log(`Get your personal token from our Telegram bot: ${chalk.cyan(TOKEN_BOT_URL)}\n`);

  await input({ message: "Press Enter to open the Telegram bot in your browser…" });
  openInBrowser(TOKEN_BOT_URL);

  const token = (
    await password({ message: "Paste your token here:", mask: "*" })
  ).trim();
  // Nothing pasted: fall back to whatever is on disk and let the server give
  // the authoritative verdict.
  if (!token) return config.token;

  await writeCliConfig({ ...config, token });
  console.log(chalk.green("✔ Token saved."));
  console.log(chalk.dim(`  ${CONFIG_PATH}\n`));
  return token;
}

export async function runHttp(portArg: string, options: HttpCommandOptions): Promise<void> {
  const port = Number.parseInt(portArg, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(chalk.red(`Invalid port: ${portArg}`));
    process.exitCode = 1;
    return;
  }

  const config = await readCliConfig();
  const token = await ensureToken(config);
  const serverUrl = options.server ?? config.serverUrl ?? DEFAULT_SERVER_URL;
  const forwardingTarget = `http://${options.host}:${port}`;

  const spinner = ora(`Connecting to wishtunnel servers (${serverUrl})...`).start();
  const dashboard = new Dashboard();

  const client = new TunnelClient({
    serverUrl,
    localPort: port,
    localHost: options.host,
    subdomain: options.subdomain,
    token,
    protocol: "http",
  });

  let everConnected = false;
  let userExiting = false;
  let fatalError: Error | undefined;

  client.on("connected", (info) => {
    everConnected = true;
    spinner.stop();
    dashboard.start(info, forwardingTarget);
  });

  client.on("request", (entry) => dashboard.addRequest(entry));

  client.on("reconnecting", (attempt, delayMs) => {
    dashboard.setStatus("reconnecting", `attempt ${attempt} in ${Math.round(delayMs / 1000)}s`);
    if (!everConnected) {
      spinner.text = `Connection lost, retrying (attempt ${attempt})...`;
      if (!spinner.isSpinning) spinner.start();
    }
  });

  client.on("disconnected", () => {
    if (everConnected) dashboard.setStatus("reconnecting");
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
      if (fatalError.message.includes("expired")) {
        console.error(chalk.dim("Tokens are short-lived and this one ran out."));
      }
      console.error(
        chalk.dim(`Get a token from ${TOKEN_BOT_URL}, then run: wishtunnel auth <token>`),
      );
    }
    process.exit(fatalError ? 1 : 0);
  });

  const shutdown = (): void => {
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

  client.start();
}
