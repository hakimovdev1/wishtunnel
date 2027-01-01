import { Command } from "commander";
import { CLI_VERSION } from "./version";

// Each command loads its own code on demand, so `--version`, `--help` and
// typos answer without paying for the tunnel client.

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
  .option("--host <string>", "local host to forward to (default: this machine)")
  .option("--server <url>", "tunnel server WebSocket URL")
  .action(
    async (
      port: string,
      subdomain: string | undefined,
      options: { subdomain?: string; host?: string; server?: string },
    ) => {
      const { runHttp } = await import("./commands/http");
      await runHttp(port, { ...options, subdomain: subdomain ?? options.subdomain });
    },
  );

program
  .command("tcp", { hidden: true })
  .description("Expose a local TCP port (coming soon)")
  .argument("<port>", "local port to expose")
  .action(async (port: string) => {
    const { runTcp } = await import("./commands/tcp");
    await runTcp(port);
  });

program
  .command("auth")
  .description("Sign in with Telegram, or save a token you already have")
  .argument("[token]", "token from the Telegram bot; leave it out to sign in")
  .option("--server <url>", "tunnel server WebSocket URL")
  .action(async (token: string | undefined, options: { server?: string }) => {
    const { runAuth } = await import("./commands/auth");
    await runAuth(token, options);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
