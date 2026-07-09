import chalk from "chalk";

/**
 * TCP tunnel skeleton. The wire protocol already reserves
 * `protocol: "tcp"` in HELLO; the data plane ships in a future release.
 */
export async function runTcp(portArg: string): Promise<void> {
  const port = Number.parseInt(portArg, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(chalk.red(`Invalid port: ${portArg}`));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.yellow("TCP tunnels are not available yet."));
  console.log(
    chalk.dim(
      `The protocol layer already negotiates tcp tunnels; raw TCP forwarding for port ${port} lands in an upcoming release.\n` +
        "Use `wishtunnel http <port>` for HTTP services in the meantime.",
    ),
  );
  process.exitCode = 2;
}
