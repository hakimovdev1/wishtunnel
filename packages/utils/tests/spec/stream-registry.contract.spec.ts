/**
 * Specification for StreamRegistry.
 *
 * The registry is the only thing standing between a hung or hostile peer and
 * an unbounded set of leaked response sockets. Its contract: every entry it
 * holds is reachable, bounded in time, removed exactly once, and its removal
 * can never throw into the event loop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PassThrough, Writable } from "node:stream";
import { StreamRegistry, type RemovalReason } from "../../src/index";

/** A Writable that records everything written and can simulate backpressure. */
class Sink extends Writable {
  public readonly chunks: Buffer[] = [];
  public accepting = true;

  constructor(highWaterMark = 16 * 1024) {
    super({ highWaterMark });
  }

  override _write(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (err?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.from(chunk));
    if (this.accepting) cb();
    // When not accepting we never call back, so the internal buffer fills and
    // write() starts returning false — real backpressure, not a simulation.
  }

  get text(): string {
    return Buffer.concat(this.chunks).toString();
  }
}

let registry: StreamRegistry;

beforeEach(() => {
  registry = new StreamRegistry({ idleTimeoutMs: 60_000 });
});

afterEach(() => {
  registry.destroyAll();
  vi.useRealTimers();
});

describe("registration", () => {
  it("makes a registered stream visible", () => {
    registry.register("a", new Sink());
    expect(registry.has("a")).toBe(true);
    expect(registry.size).toBe(1);
  });

  it("returns the exact writable that was registered", () => {
    const sink = new Sink();
    registry.register("a", sink);
    expect(registry.get("a")).toBe(sink);
  });

  it("reports unknown streams as absent", () => {
    expect(registry.has("nope")).toBe(false);
    expect(registry.get("nope")).toBeUndefined();
  });

  it("starts empty", () => {
    expect(registry.size).toBe(0);
    expect(registry.ids()).toEqual([]);
  });

  it("keeps independent streams independent", () => {
    const a = new Sink();
    const b = new Sink();
    registry.register("a", a);
    registry.register("b", b);
    registry.write("a", Buffer.from("to-a"));
    expect(a.text).toBe("to-a");
    expect(b.text).toBe("");
  });

  it("lists every live stream id", () => {
    registry.register("a", new Sink());
    registry.register("b", new Sink());
    expect(new Set(registry.ids())).toEqual(new Set(["a", "b"]));
  });

  it("returns a snapshot of ids, not a live view", () => {
    registry.register("a", new Sink());
    const ids = registry.ids();
    registry.register("b", new Sink());
    expect(ids).toEqual(["a"]);
  });

  // A duplicate stream id is a protocol violation. Silently keeping both
  // would leak the first socket forever.
  it("replaces a duplicate id and destroys the displaced writable", () => {
    const first = new Sink();
    const second = new Sink();
    registry.register("a", first);
    registry.register("a", second);
    expect(registry.get("a")).toBe(second);
    expect(first.destroyed).toBe(true);
    expect(registry.size).toBe(1);
  });

  it("tells the displaced owner why it was removed", () => {
    const reasons: RemovalReason[] = [];
    registry.register("a", new Sink(), (r) => reasons.push(r));
    registry.register("a", new Sink());
    expect(reasons).toEqual(["replaced"]);
  });

  it("does not notify the new owner when it displaces an old one", () => {
    const reasons: RemovalReason[] = [];
    registry.register("a", new Sink());
    registry.register("a", new Sink(), (r) => reasons.push(r));
    expect(reasons).toEqual([]);
  });
});

describe("writing", () => {
  it("delivers bytes to the writable", () => {
    const sink = new Sink();
    registry.register("a", sink);
    registry.write("a", Buffer.from("hello"));
    expect(sink.text).toBe("hello");
  });

  it("preserves write order", () => {
    const sink = new Sink();
    registry.register("a", sink);
    for (const part of ["1", "2", "3"]) registry.write("a", Buffer.from(part));
    expect(sink.text).toBe("123");
  });

  it("preserves binary content exactly", () => {
    const sink = new Sink();
    const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x80]);
    registry.register("a", sink);
    registry.write("a", bytes);
    expect(Buffer.concat(sink.chunks)).toEqual(bytes);
  });

  it("accepts a zero-length write", () => {
    const sink = new Sink();
    registry.register("a", sink);
    expect(() => registry.write("a", Buffer.alloc(0))).not.toThrow();
  });

  it("returns false for an unknown stream", () => {
    expect(registry.write("nope", Buffer.from("x"))).toBe(false);
  });

  // The return value is the caller's only backpressure signal; if the
  // registry swallowed it, a slow consumer would buffer without bound.
  it("propagates the writable's backpressure signal", () => {
    const sink = new Sink(64);
    sink.accepting = false;
    registry.register("a", sink);
    expect(registry.write("a", Buffer.alloc(16))).toBe(true);
    expect(registry.write("a", Buffer.alloc(4096))).toBe(false);
  });

  it("returns true while the writable still has room", () => {
    const sink = new Sink(1024 * 1024);
    registry.register("a", sink);
    expect(registry.write("a", Buffer.from("small"))).toBe(true);
  });

  it("returns false after the stream was ended", () => {
    const sink = new Sink();
    registry.register("a", sink);
    registry.end("a");
    expect(registry.write("a", Buffer.from("late"))).toBe(false);
  });

  it("returns false after the stream was destroyed", () => {
    registry.register("a", new Sink());
    registry.destroy("a");
    expect(registry.write("a", Buffer.from("late"))).toBe(false);
  });

  it("never throws when writing to a destroyed writable", () => {
    const sink = new Sink();
    registry.register("a", sink);
    sink.destroy();
    expect(() => registry.write("a", Buffer.from("x"))).not.toThrow();
  });
});

describe("ending", () => {
  it("finishes the writable gracefully", async () => {
    const sink = new Sink();
    registry.register("a", sink);
    registry.write("a", Buffer.from("body"));
    registry.end("a");
    await new Promise((r) => sink.once("finish", r));
    expect(sink.text).toBe("body");
    // Graceful: the buffered body was flushed rather than discarded.
    expect(sink.writableFinished).toBe(true);
    expect(sink.errored).toBeNull();
  });

  it("removes the entry", () => {
    registry.register("a", new Sink());
    registry.end("a");
    expect(registry.has("a")).toBe(false);
    expect(registry.size).toBe(0);
  });

  it("reports success only for a known stream", () => {
    registry.register("a", new Sink());
    expect(registry.end("a")).toBe(true);
    expect(registry.end("a")).toBe(false);
    expect(registry.end("never-registered")).toBe(false);
  });

  it("notifies the owner exactly once with reason 'ended'", () => {
    const reasons: RemovalReason[] = [];
    registry.register("a", new Sink(), (r) => reasons.push(r));
    registry.end("a");
    registry.end("a");
    expect(reasons).toEqual(["ended"]);
  });

  it("does not destroy the writable it ended", () => {
    const sink = new Sink();
    registry.register("a", sink);
    registry.end("a");
    expect(sink.destroyed).toBe(false);
  });
});

describe("destroying", () => {
  it("destroys the writable", () => {
    const sink = new Sink();
    registry.register("a", sink);
    registry.destroy("a");
    expect(sink.destroyed).toBe(true);
  });

  it("removes the entry", () => {
    registry.register("a", new Sink());
    registry.destroy("a");
    expect(registry.has("a")).toBe(false);
  });

  it("reports success only for a known stream", () => {
    registry.register("a", new Sink());
    expect(registry.destroy("a")).toBe(true);
    expect(registry.destroy("a")).toBe(false);
  });

  it("notifies the owner with reason 'destroyed'", () => {
    const reasons: RemovalReason[] = [];
    registry.register("a", new Sink(), (r) => reasons.push(r));
    registry.destroy("a");
    expect(reasons).toEqual(["destroyed"]);
  });

  // Owners routinely have no 'error' listener; an unhandled 'error' event on
  // a Writable crashes the process.
  it("never emits an unhandled error when destroying with a cause", async () => {
    const sink = new Sink();
    registry.register("a", sink);
    expect(() => registry.destroy("a", new Error("boom"))).not.toThrow();
    await new Promise((r) => setImmediate(r));
    expect(sink.destroyed).toBe(true);
  });

  it("is a no-op on an already-destroyed writable", () => {
    const sink = new Sink();
    registry.register("a", sink);
    sink.destroy();
    expect(() => registry.destroy("a", new Error("boom"))).not.toThrow();
  });

  it("destroyAll clears every stream", () => {
    const sinks = [new Sink(), new Sink(), new Sink()];
    sinks.forEach((s, i) => registry.register(`s${i}`, s));
    registry.destroyAll();
    expect(registry.size).toBe(0);
    expect(sinks.every((s) => s.destroyed)).toBe(true);
  });

  it("destroyAll is safe on an empty registry", () => {
    expect(() => registry.destroyAll()).not.toThrow();
  });

  it("destroyAll notifies every owner", () => {
    const reasons: RemovalReason[] = [];
    registry.register("a", new Sink(), (r) => reasons.push(r));
    registry.register("b", new Sink(), (r) => reasons.push(r));
    registry.destroyAll(new Error("connection lost"));
    expect(reasons).toEqual(["destroyed", "destroyed"]);
  });

  it("destroyAll is safe to call twice", () => {
    registry.register("a", new Sink());
    registry.destroyAll();
    expect(() => registry.destroyAll()).not.toThrow();
  });
});

describe("self-cleanup", () => {
  it("drops an entry when its writable closes on its own", async () => {
    const sink = new Sink();
    registry.register("a", sink);
    sink.destroy();
    await new Promise((r) => setImmediate(r));
    expect(registry.has("a")).toBe(false);
  });

  it("reports a self-close with reason 'closed'", async () => {
    const reasons: RemovalReason[] = [];
    const sink = new Sink();
    registry.register("a", sink, (r) => reasons.push(r));
    sink.destroy();
    await new Promise((r) => setImmediate(r));
    expect(reasons).toEqual(["closed"]);
  });

  it("does not remove a re-registered stream when the old writable closes", async () => {
    const first = new PassThrough();
    const second = new PassThrough();
    registry.register("a", first);
    registry.register("a", second);
    first.destroy();
    await new Promise((r) => setImmediate(r));
    expect(registry.get("a")).toBe(second);
  });

  it("does not double-notify when an ended stream later closes", async () => {
    const reasons: RemovalReason[] = [];
    const sink = new Sink();
    registry.register("a", sink, (r) => reasons.push(r));
    registry.end("a");
    sink.destroy();
    await new Promise((r) => setImmediate(r));
    expect(reasons).toEqual(["ended"]);
  });
});

describe("idle timeouts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("destroys a stream that receives nothing for the idle window", () => {
    const r = new StreamRegistry({ idleTimeoutMs: 1_000 });
    const sink = new Sink();
    r.register("a", sink);
    vi.advanceTimersByTime(1_001);
    expect(r.has("a")).toBe(false);
    expect(sink.destroyed).toBe(true);
  });

  it("reports an idle teardown with reason 'timeout'", () => {
    const reasons: RemovalReason[] = [];
    const r = new StreamRegistry({ idleTimeoutMs: 1_000 });
    r.register("a", new Sink(), (x) => reasons.push(x));
    vi.advanceTimersByTime(1_001);
    expect(reasons).toEqual(["timeout"]);
  });

  it("keeps a stream alive while it is still being written to", () => {
    const r = new StreamRegistry({ idleTimeoutMs: 1_000 });
    r.register("a", new Sink());
    for (let i = 0; i < 5; i += 1) {
      vi.advanceTimersByTime(900);
      r.write("a", Buffer.from("keepalive"));
    }
    expect(r.has("a")).toBe(true);
  });

  it("resets the window on an explicit touch", () => {
    const r = new StreamRegistry({ idleTimeoutMs: 1_000 });
    r.register("a", new Sink());
    vi.advanceTimersByTime(900);
    r.touch("a");
    vi.advanceTimersByTime(900);
    expect(r.has("a")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(r.has("a")).toBe(false);
  });

  it("ignores a touch for an unknown stream", () => {
    const r = new StreamRegistry({ idleTimeoutMs: 1_000 });
    expect(() => r.touch("nope")).not.toThrow();
  });

  it("stops the timer once a stream ends, so nothing fires later", () => {
    const reasons: RemovalReason[] = [];
    const r = new StreamRegistry({ idleTimeoutMs: 1_000 });
    r.register("a", new Sink(), (x) => reasons.push(x));
    r.end("a");
    vi.advanceTimersByTime(5_000);
    expect(reasons).toEqual(["ended"]);
  });

  it("stops the timer once a stream is destroyed", () => {
    const reasons: RemovalReason[] = [];
    const r = new StreamRegistry({ idleTimeoutMs: 1_000 });
    r.register("a", new Sink(), (x) => reasons.push(x));
    r.destroy("a");
    vi.advanceTimersByTime(5_000);
    expect(reasons).toEqual(["destroyed"]);
  });

  it("defaults to a two-minute idle window", () => {
    const r = new StreamRegistry();
    r.register("a", new Sink());
    vi.advanceTimersByTime(119_000);
    expect(r.has("a")).toBe(true);
    vi.advanceTimersByTime(2_000);
    expect(r.has("a")).toBe(false);
  });

  it("times each stream independently", () => {
    const r = new StreamRegistry({ idleTimeoutMs: 1_000 });
    r.register("a", new Sink());
    vi.advanceTimersByTime(600);
    r.register("b", new Sink());
    vi.advanceTimersByTime(500);
    expect(r.has("a")).toBe(false);
    expect(r.has("b")).toBe(true);
  });
});

describe("leak resistance", () => {
  it("holds no entries after every stream has been ended", () => {
    for (let i = 0; i < 100; i += 1) {
      registry.register(`s${i}`, new Sink());
      registry.end(`s${i}`);
    }
    expect(registry.size).toBe(0);
  });

  it("holds no entries after a churn of registrations and failures", async () => {
    for (let i = 0; i < 50; i += 1) {
      const sink = new Sink();
      registry.register(`s${i}`, sink);
      if (i % 2 === 0) sink.destroy();
      else registry.destroy(`s${i}`);
    }
    await new Promise((r) => setImmediate(r));
    expect(registry.size).toBe(0);
  });

  it("does not grow when the same id is reused repeatedly", () => {
    for (let i = 0; i < 100; i += 1) registry.register("same", new Sink());
    expect(registry.size).toBe(1);
  });
});
