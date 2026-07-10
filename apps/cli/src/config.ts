import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import type { CliConfig } from "@wishtunnel/types";

const configSchema = z.object({
  token: z.string().min(1).optional(),
  serverUrl: z.string().url().optional(),
});

export const CONFIG_DIR = join(homedir(), ".wishtunnel");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");

export const DEFAULT_SERVER_URL =
  process.env.WISHTUNNEL_SERVER ?? "wss://tunnel.wishdevs.uz/_tunnel";

/** External Telegram bot that issues personal auth tokens. */
export const TOKEN_BOT_URL = "https://t.me/wishtunnel_bot";

export async function readCliConfig(): Promise<CliConfig> {
  try {
    const raw = await readFile(CONFIG_PATH, "utf8");
    const parsed = configSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return {};
    return parsed.data;
  } catch {
    return {};
  }
}

export async function writeCliConfig(config: CliConfig): Promise<void> {
  const validated = configSchema.parse(config);
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(CONFIG_PATH, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o600,
  });
}
