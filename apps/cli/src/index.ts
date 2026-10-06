import { Command } from "commander";
import { CLI_VERSION } from "./client";
import { runAuth } from "./commands/auth";
import { runHttp } from "./commands/http";
import { runTcp } from "./commands/tcp";
import { notifyIfOutdated } from "./update-check";

notifyIfOutdated(CLI_VERSION);

const program = new Command();

program
  .name("wishtunnel")
  .description("Expose your local server to the public internet in one command.")
  .version(CLI_VERSION, "-v, --version");

program
  .command("http")
  .alias("host")
  .description(
    "Expose a local HTTP server, e.g. `wishtunnel host 4040 backend` (alias: host)",
  )
  .argument("<port>", "local port to expose")
  .argument("[subdomain]", "custom subdomain, e.g. `backend` -> backend.<domain>")
  .option("--subdomain <string>", "request a specific subdomain (same as the positional argument)")
  .option("--host <string>", "local host to forward to", "127.0.0.1")
  .option("--server <url>", "tunnel server WebSocket URL")
  .action(
    async (
      port: string,
      subdomain: string | undefined,
      options: { subdomain?: string; host: string; server?: string },
    ) => {
      await runHttp(port, { ...options, subdomain: subdomain ?? options.subdomain });
    },
  );

program
  .command("tcp")
  .description("Expose a local TCP port (coming soon)")
  .argument("<port>", "local port to expose")
  .action(async (port: string) => {
    await runTcp(port);
  });

program
  .command("auth")
  .description("Save an auth token to ~/.wishtunnel/config.json")
  .argument("[token]", "auth token (prompted for if omitted)")
  .action(async (token: string | undefined) => {
    await runAuth(token);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
