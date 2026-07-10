import { describe, expect, it } from "vitest";
import { formatUptime } from "../src/dashboard";

describe("formatUptime", () => {
  it("formats sub-minute durations", () => {
    expect(formatUptime(0)).toBe("0m 0s");
    expect(formatUptime(59_000)).toBe("0m 59s");
  });

  it("formats minutes and seconds", () => {
    expect(formatUptime(61_000)).toBe("1m 1s");
    expect(formatUptime(59 * 60_000 + 59_000)).toBe("59m 59s");
  });

  it("includes hours once reached", () => {
    expect(formatUptime(3_600_000)).toBe("1h 0m 0s");
    expect(formatUptime(3_661_000)).toBe("1h 1m 1s");
    expect(formatUptime(25 * 3_600_000)).toBe("25h 0m 0s");
  });

  it("floors partial seconds", () => {
    expect(formatUptime(1_999)).toBe("0m 1s");
  });

  it("clamps negative input to zero", () => {
    expect(formatUptime(-5_000)).toBe("0m 0s");
  });
});
