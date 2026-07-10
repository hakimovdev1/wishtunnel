import chalk from "chalk";
import { password } from "@inquirer/prompts";
import { CONFIG_PATH, readCliConfig, writeCliConfig } from "../config";

export async function runAuth(tokenArg: string | undefined): Promise<void> {
  let token = tokenArg?.trim();

  if (!token) {
    console.log(`Get a token from our Telegram bot: ${chalk.cyan("https://t.me/wishtunnel_bot")}`);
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

  const config = await readCliConfig();
  await writeCliConfig({ ...config, token });
  console.log(chalk.green("✔ Token saved."));
  console.log(chalk.dim(`  ${CONFIG_PATH}`));
}
