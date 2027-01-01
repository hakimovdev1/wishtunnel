import { spawn } from "node:child_process";
import { platform } from "node:os";
import chalk from "chalk";
import type { CliConfig } from "@wishtunnel/types";
import { CONFIG_PATH, TOKEN_BOT_URL, readCliConfig, writeCliConfig } from "./config";
import { isOfficialServer, refreshTokenFor, renewToken, signIn, type LoginPrompt } from "./login";
import { inspectToken } from "./token";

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

/** Whether there is somebody to ask; CI jobs and pipes cannot answer. */
export const isInteractive = (): boolean =>
  process.stdin.isTTY === true && process.stdout.isTTY === true;

/** Renew the saved session. Undefined means the user has to sign in again. */
export async function renewSavedToken(serverUrl: string): Promise<string | undefined> {
  const refreshToken = refreshTokenFor(await readCliConfig(), serverUrl);
  if (!refreshToken) return undefined;
  const token = await renewToken(serverUrl, refreshToken);
  // Read again: another wishtunnel may have saved something in the meantime.
  if (token) await writeCliConfig({ ...(await readCliConfig()), token });
  return token;
}

/** Paste a token by hand, for servers without Telegram sign-in. */
async function askForToken(serverUrl: string): Promise<string | undefined> {
  const { password } = await import("@inquirer/prompts");
  console.log(
    isOfficialServer(serverUrl)
      ? `Get your personal token from our Telegram bot: ${chalk.cyan(TOKEN_BOT_URL)}\n`
      : `You need a token issued for ${chalk.cyan(serverUrl)}. Do not use one from another server.\n`,
  );
  const token = (await password({ message: "Paste your token here:", mask: "*" })).trim();
  if (!token) return undefined;
  await writeCliConfig({ ...(await readCliConfig()), token });
  console.log(chalk.green("✔ Token saved."), chalk.dim(CONFIG_PATH));
  return token;
}

/**
 * Sign in interactively and save the result. Returns the access token, or
 * undefined when the server does not need one or the user gave up.
 */
export async function signInInteractively(serverUrl: string): Promise<string | undefined> {
  const { default: ora } = await import("ora");
  const { renderUnicodeCompact } = await import("uqr");
  const spinner = ora();

  const onPrompt = ({ url, confirmationCode }: LoginPrompt): void => {
    console.log(`\n${chalk.bold("Sign in with Telegram")}: open this link and press Start.\n`);
    console.log(`  ${chalk.cyan(url)}\n`);
    console.log(renderUnicodeCompact(url, { border: 1 }).replace(/^/gm, "  "));
    console.log(
      `\n  Your code: ${chalk.bold.yellow(confirmationCode)}  ${chalk.dim("(the bot must show the same one)")}\n`,
    );
    openInBrowser(url);
    spinner.start("Waiting for you to confirm in Telegram...");
  };

  const result = await signIn(serverUrl, onPrompt).finally(() => spinner.stop());
  switch (result.kind) {
    case "signed-in": {
      const config = await readCliConfig();
      await writeCliConfig({ ...config, ...result.credentials, refreshServer: serverUrl });
      console.log(chalk.green("✔ Signed in. You will not need to do this again for a while."));
      return result.credentials.token;
    }
    case "not-needed":
      return undefined;
    case "unsupported":
      return askForToken(serverUrl);
    case "denied":
      throw new Error("Sign-in was declined in Telegram.");
    case "expired":
      throw new Error("The sign-in link expired. Run the command again to get a new one.");
  }
}

/** A token to open tunnels with, bothering the user only when there is no other way. */
export async function ensureToken(
  config: CliConfig,
  serverUrl: string,
): Promise<string | undefined> {
  // A token from a sign-in is for the server that issued it and no other.
  const isForeign = config.refreshServer !== undefined && config.refreshServer !== serverUrl;
  const saved = isForeign ? undefined : config.token;
  const status = saved ? inspectToken(saved) : undefined;
  if (saved && !status?.expired) return saved;

  if (refreshTokenFor(config, serverUrl)) {
    try {
      const token = await renewSavedToken(serverUrl);
      if (token) return token;
    } catch {
      // Offline or the server is down. Connecting retries and says why, and
      // the client renews the token once the server is back.
      return saved;
    }
  }

  // Nobody to ask; let the server decide.
  if (!isInteractive()) {
    if (status) {
      console.error(
        chalk.yellow(`Your saved token has expired, get a new one from ${TOKEN_BOT_URL}`),
      );
    }
    return saved;
  }
  try {
    return await signInInteractively(serverUrl);
  } catch (err) {
    // `fetch` hides the reason in `cause`; connecting will report it properly.
    if (err instanceof TypeError || (err as Error).name === "TimeoutError") return saved;
    throw err;
  }
}
