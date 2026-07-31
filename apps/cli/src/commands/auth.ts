import chalk from "chalk";
import { password } from "@inquirer/prompts";
import { CONFIG_PATH, TOKEN_BOT_URL, readCliConfig, writeCliConfig } from "../config";
import { formatDuration, inspectToken } from "../token";

export async function runAuth(tokenArg: string | undefined): Promise<void> {
  let token = tokenArg?.trim();

  if (!token) {
    console.log(`Get a token from our Telegram bot: ${chalk.cyan(TOKEN_BOT_URL)}`);
    token = (
      await password({
        message: "Paste your wishtunnel auth token:",
        mask: "*",
      })
    ).trim();
  }

  if (!token) {
    console.error(chalk.red("No token provided."));
    process.exitCode = 1;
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

  const config = await readCliConfig();
  await writeCliConfig({ ...config, token });
  console.log(chalk.green("✔ Token saved."));
  if (status) {
    console.log(chalk.dim(`  valid for ${formatDuration(status.remainingMs)}`));
  }
  console.log(chalk.dim(`  ${CONFIG_PATH}`));
}
