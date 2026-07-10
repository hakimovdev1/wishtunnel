import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

// Redirect ~ to a throwaway directory before the config module computes
// CONFIG_PATH at import time.
vi.mock("node:os", async (importOriginal) => {
  const actual = (await importOriginal()) as { tmpdir(): string } & Record<string, unknown>;
  const { mkdtempSync } = await import("node:fs");
  const { join: joinPath } = await import("node:path");
  const fakeHome = mkdtempSync(joinPath(actual.tmpdir(), "wt-home-"));
  return { ...actual, homedir: () => fakeHome };
});

const { CONFIG_DIR, CONFIG_PATH, readCliConfig, writeCliConfig } = await import("../src/config");
const TEST_HOME = dirname(CONFIG_DIR);

describe("CLI config", () => {
  beforeEach(async () => {
    await rm(CONFIG_DIR, { recursive: true, force: true });
  });

  afterAll(async () => {
    await rm(TEST_HOME, { recursive: true, force: true });
  });

  it("computes paths under the (mocked) home directory", () => {
    expect(CONFIG_DIR).toBe(join(TEST_HOME, ".wishtunnel"));
    expect(CONFIG_PATH).toBe(join(TEST_HOME, ".wishtunnel", "config.json"));
    expect(TEST_HOME).toContain("wt-home-");
  });

  it("returns an empty config when no file exists", async () => {
    await expect(readCliConfig()).resolves.toEqual({});
  });

  it("round-trips a config", async () => {
    await writeCliConfig({ token: "tok-123", serverUrl: "wss://wt.example/_tunnel" });
    await expect(readCliConfig()).resolves.toEqual({
      token: "tok-123",
      serverUrl: "wss://wt.example/_tunnel",
    });
  });

  it("writes the file with owner-only permissions", async () => {
    await writeCliConfig({ token: "secret" });
    const fileStat = await stat(CONFIG_PATH);
    expect(fileStat.mode & 0o777).toBe(0o600);
  });

  it("persists pretty-printed JSON with a trailing newline", async () => {
    await writeCliConfig({ token: "t" });
    const raw = await readFile(CONFIG_PATH, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw)).toEqual({ token: "t" });
  });

  it("returns an empty config for corrupt JSON", async () => {
    await mkdir(CONFIG_DIR, { recursive: true });
    await writeFile(CONFIG_PATH, "{broken json", "utf8");
    await expect(readCliConfig()).resolves.toEqual({});
  });

  it("returns an empty config when the schema does not match", async () => {
    await mkdir(CONFIG_DIR, { recursive: true });
    await writeFile(CONFIG_PATH, JSON.stringify({ token: 42 }), "utf8");
    await expect(readCliConfig()).resolves.toEqual({});
  });

  it("rejects writing an invalid config", async () => {
    await expect(
      writeCliConfig({ serverUrl: "not a url" } as never),
    ).rejects.toThrowError();
  });

  it("supports updating the token while keeping the server url", async () => {
    await writeCliConfig({ token: "old", serverUrl: "wss://wt.example/_tunnel" });
    const current = await readCliConfig();
    await writeCliConfig({ ...current, token: "new" });
    await expect(readCliConfig()).resolves.toEqual({
      token: "new",
      serverUrl: "wss://wt.example/_tunnel",
    });
  });
});
