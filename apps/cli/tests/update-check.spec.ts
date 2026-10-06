import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNewerVersion, notifyIfOutdated } from "../src/update-check";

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

describe("notifyIfOutdated", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    errorSpy.mockRestore();
  });

  it("prints a notice when a newer version is published", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ version: "9.9.9" }) }),
    );
    notifyIfOutdated("1.0.0");
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());
    expect(errorSpy.mock.calls[0]?.[0]).toContain("9.9.9");
  });

  it("stays silent when already on the latest version", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ version: "1.0.0" }) }),
    );
    notifyIfOutdated("1.0.0");
    await new Promise((r) => setTimeout(r, 10));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("never throws when the registry is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(() => notifyIfOutdated("1.0.0")).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("never throws on a non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
    expect(() => notifyIfOutdated("1.0.0")).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("never throws on a malformed registry response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ not: "a version" }) }),
    );
    expect(() => notifyIfOutdated("1.0.0")).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
