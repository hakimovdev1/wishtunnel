import { afterEach, describe, expect, it, vi } from "vitest";
import { isNewerVersion, findUpdate } from "../src/update-check";

describe("isNewerVersion", () => {
  it.each([
    ["1.0.1", "1.0.0"],
    ["1.1.0", "1.0.9"],
    ["2.0.0", "1.9.9"],
  ])("treats %s as newer than %s", (latest, current) => {
    expect(isNewerVersion(latest, current)).toBe(true);
  });

  it.each([
    ["1.0.0", "1.0.0"],
    ["1.0.0", "1.0.1"],
    ["1.0.0", "1.1.0"],
    ["1.0.0", "2.0.0"],
  ])("does not treat %s as newer than %s", (latest, current) => {
    expect(isNewerVersion(latest, current)).toBe(false);
  });

  it("ignores pre-release/build suffixes rather than throwing", () => {
    expect(() => isNewerVersion("1.0.0-beta", "1.0.0")).not.toThrow();
  });
});

describe("findUpdate", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubRegistry = (response: unknown): void => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
  };

  it("describes a newer published version", async () => {
    stubRegistry({ ok: true, json: async () => ({ version: "9.9.9" }) });
    expect(await findUpdate("1.0.0")).toContain("1.0.0 → 9.9.9");
  });

  it("stays silent when already on the latest version", async () => {
    stubRegistry({ ok: true, json: async () => ({ version: "1.0.0" }) });
    expect(await findUpdate("1.0.0")).toBeUndefined();
  });

  it("never throws when the registry is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await findUpdate("1.0.0")).toBeUndefined();
  });

  it("ignores a non-ok response", async () => {
    stubRegistry({ ok: false });
    expect(await findUpdate("1.0.0")).toBeUndefined();
  });

  it.each([{ not: "a version" }, { version: 7 }, { version: "9.9.9\u001b[2J" }])(
    "ignores a malformed registry response: %j",
    async (body) => {
      stubRegistry({ ok: true, json: async () => body });
      expect(await findUpdate("1.0.0")).toBeUndefined();
    },
  );
});
