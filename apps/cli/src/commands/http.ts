import chalk from "chalk";
import ora from "ora";
import { TunnelClient } from "../client";
import { Dashboard } from "../dashboard";
import { DEFAULT_SERVER_URL, readCliConfig } from "../config";

export interface HttpCommandOptions {
  subdomain?: string;
  host: string;
  server?: string;
}

export async function runHttp(portArg: string, options: HttpCommandOptions): Promise<void> {
  const port = Number.parseInt(portArg, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(chalk.red(`Invalid port: ${portArg}`));
    process.exitCode = 1;
    return;
  }

  const config = await readCliConfig();
  const serverUrl = options.server ?? config.serverUrl ?? DEFAULT_SERVER_URL;
  const forwardingTarget = `http://${options.host}:${port}`;

  const spinner = ora(`Connecting to wishtunnel servers (${serverUrl})...`).start();
  const dashboard = new Dashboard();

  const client = new TunnelClient({
    serverUrl,
    localPort: port,
    localHost: options.host,
    subdomain: options.subdomain,
    token: config.token,
    protocol: "http",
  });

  let everConnected = false;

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
    if (!everConnected) {
      spinner.fail(chalk.red(err.message));
      process.exitCode = 1;
      void client.stop();
    }
  });

  client.on("closed", () => {
    dashboard.stop();
  });

  const shutdown = (): void => {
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
