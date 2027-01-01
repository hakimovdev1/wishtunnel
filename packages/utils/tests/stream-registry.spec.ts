import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PassThrough, Writable } from "node:stream";
import { StreamRegistry } from "../src/stream-registry";

describe("StreamRegistry", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("writes to registered streams and ends them cleanly", () => {
    const registry = new StreamRegistry();
    const sink = new PassThrough();
    const seen: Buffer[] = [];
    sink.on("data", (d: Buffer) => seen.push(d));

    registry.register("s1", sink);
    expect(registry.write("s1", Buffer.from("abc"))).toBe(true);
    expect(registry.end("s1")).toBe(true);
    expect(registry.size).toBe(0);
    expect(Buffer.concat(seen).toString()).toBe("abc");
    expect(sink.writableEnded).toBe(true);
  });

  it("returns false for unknown streams", () => {
    const registry = new StreamRegistry();
    expect(registry.write("nope", Buffer.from("x"))).toBe(false);
    expect(registry.end("nope")).toBe(false);
    expect(registry.destroy("nope")).toBe(false);
  });

  it("destroys hung streams after the idle timeout", () => {
    const registry = new StreamRegistry({ idleTimeoutMs: 1000 });
    const sink = new PassThrough();
    const reasons: string[] = [];
    registry.register("s1", sink, (reason) => reasons.push(reason));

    vi.advanceTimersByTime(999);
    expect(registry.has("s1")).toBe(true);

    vi.advanceTimersByTime(2);
    expect(registry.has("s1")).toBe(false);
    expect(sink.destroyed).toBe(true);
    expect(reasons).toEqual(["timeout"]);
  });

  it("touch() resets the idle timer", () => {
    const registry = new StreamRegistry({ idleTimeoutMs: 1000 });
    registry.register("s1", new PassThrough());

    vi.advanceTimersByTime(900);
    registry.touch("s1");
    vi.advanceTimersByTime(900);
    expect(registry.has("s1")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(registry.has("s1")).toBe(false);
  });

  it("self-cleans when the writable closes on its own", async () => {
    vi.useRealTimers();
    const registry = new StreamRegistry();
    const sink = new PassThrough();
    registry.register("s1", sink);

    sink.destroy();
    await new Promise((r) => setImmediate(r));
    expect(registry.has("s1")).toBe(false);
  });

  it("replaces duplicate stream ids instead of leaking the old entry", () => {
    const registry = new StreamRegistry();
    const first = new PassThrough();
    const second = new PassThrough();
    registry.register("dup", first);
    registry.register("dup", second);

    expect(first.destroyed).toBe(true);
    expect(registry.get("dup")).toBe(second);
    expect(registry.size).toBe(1);
  });

  it("destroyAll tears down every stream", () => {
    const registry = new StreamRegistry();
    const sinks = [new PassThrough(), new PassThrough(), new PassThrough()];
    sinks.forEach((s, i) => registry.register(`s${i}`, s));

    registry.destroyAll(new Error("connection lost"));
    expect(registry.size).toBe(0);
    for (const s of sinks) expect(s.destroyed).toBe(true);
  });

  it("reports registered ids and resolves writables", () => {
    const registry = new StreamRegistry();
    const sink = new PassThrough();
    registry.register("s1", sink);
    registry.register("s2", new PassThrough());

    expect(registry.ids().sort()).toEqual(["s1", "s2"]);
    expect(registry.get("s1")).toBe(sink);
    expect(registry.get("ghost")).toBeUndefined();
    expect(registry.has("ghost")).toBe(false);
  });

  it("notifies onRemoved with the matching reason", () => {
    const registry = new StreamRegistry();
    const reasons: string[] = [];

    registry.register("ended", new PassThrough(), (r) => reasons.push(`ended:${r}`));
    registry.register("killed", new PassThrough(), (r) => reasons.push(`killed:${r}`));
    registry.end("ended");
    registry.destroy("killed");

    expect(reasons).toContain("ended:ended");
    expect(reasons).toContain("killed:destroyed");
  });

  it("touch() on an unknown stream is a safe no-op", () => {
    const registry = new StreamRegistry();
    expect(() => registry.touch("ghost")).not.toThrow();
  });

  it("a destroy-driven teardown never throws even without error listeners", () => {
    const registry = new StreamRegistry();
    registry.register("s1", new PassThrough());
    expect(() => registry.destroy("s1", new Error("boom"))).not.toThrow();
  });
});

describe("StreamRegistry with onlyWhenStalled", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves a quiet stream alone", () => {
    const registry = new StreamRegistry({ idleTimeoutMs: 100, onlyWhenStalled: true });
    const out = new PassThrough();
    registry.register("quiet", out);
    vi.advanceTimersByTime(1_000);
    expect(registry.has("quiet")).toBe(true);
    expect(out.destroyed).toBe(false);
    registry.destroyAll();
  });

  it("destroys a stream whose reader takes nothing", () => {
    const registry = new StreamRegistry({ idleTimeoutMs: 100, onlyWhenStalled: true });
    const stuck = new Writable({ highWaterMark: 1, write: () => {} });
    registry.register("stuck", stuck);
    registry.write("stuck", Buffer.from("bytes"));
    vi.advanceTimersByTime(99);
    expect(registry.has("stuck")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(registry.has("stuck")).toBe(false);
    expect(stuck.destroyed).toBe(true);
  });

  it("gives a slow reader that makes progress more time", () => {
    const registry = new StreamRegistry({ idleTimeoutMs: 100, onlyWhenStalled: true });
    const callbacks: (() => void)[] = [];
    const slow = new Writable({ write: (_chunk, _encoding, done) => void callbacks.push(done) });
    registry.register("slow", slow);
    registry.write("slow", Buffer.from("one"));
    registry.write("slow", Buffer.from("two"));
    callbacks.shift()?.();
    vi.advanceTimersByTime(150);
    expect(registry.has("slow")).toBe(true);
    registry.destroyAll();
  });
});
