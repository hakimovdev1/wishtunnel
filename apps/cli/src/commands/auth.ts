import chalk from "chalk";
import {
  CONFIG_PATH,
  TOKEN_BOT_URL,
  readCliConfig,
  resolveServerUrl,
  writeCliConfig,
} from "../config";
import { signInInteractively } from "../session";
import { formatDuration, inspectToken } from "../token";

export async function runAuth(
  tokenArg: string | undefined,
  options: { server?: string } = {},
): Promise<void> {
  const config = await readCliConfig();
  const token = tokenArg?.trim();

  if (!token) {
    const serverUrl = resolveServerUrl(options.server, config);
    if (!(await signInInteractively(serverUrl))) {
      console.log(chalk.dim(`No token was saved for ${serverUrl}.`));
    }
    return;
  }

  // Tokens are short-lived; saving a lapsed one only defers the failure to
  // the next `wishtunnel http`.
  const status = inspectToken(token);
  if (status?.expired) {
    console.error(chalk.red("That token has expired."));
    console.error(chalk.dim(`Get a fresh one from ${TOKEN_BOT_URL}, then run this again.`));
    process.exitCode = 1;
    return;
  }

  // A pasted token may belong to another account than the saved sign-in,
  // which would otherwise quietly take over at the next renewal.
  await writeCliConfig({ serverUrl: config.serverUrl, token });
  console.log(chalk.green("✔ Token saved."));
  if (status) {
    console.log(chalk.dim(`  valid for ${formatDuration(status.remainingMs)}`));
  }
  console.log(chalk.dim(`  ${CONFIG_PATH}`));
}
