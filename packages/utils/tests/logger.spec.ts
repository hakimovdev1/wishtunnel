import { describe, expect, it } from "vitest";
import { createLogger, createSilentLogger } from "../src/logger";

describe("createLogger", () => {
  it("creates a named pino logger", () => {
    const log = createLogger("test-component");
    expect(log.level).toBeDefined();
    expect(typeof log.info).toBe("function");
    expect(typeof log.child).toBe("function");
  });

  it("binds static context onto every line", () => {
    const log = createLogger("test", { tunnelId: "t-1" });
    expect(log.bindings().tunnelId).toBe("t-1");
  });

  it("supports child loggers with extra context", () => {
    const child = createLogger("test").child({ streamId: "s-1" });
    expect(child.bindings().streamId).toBe("s-1");
  });
});

describe("createSilentLogger", () => {
  it("swallows everything", () => {
    const log = createSilentLogger();
    expect(log.level).toBe("silent");
    // Must not throw even though nothing is emitted.
    log.info("dropped");
    log.error({ err: new Error("dropped") }, "dropped");
  });
});
