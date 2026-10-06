/**
 * Specification for pumpStreamToWebSocket.
 *
 * The pump is the only writer on the tunnel socket for body bytes. Its
 * contract: bytes arrive intact and in order, no single chunk can starve the
 * other multiplexed streams, the socket buffer never grows without bound, and
 * every terminal condition produces exactly one settlement and one STREAM_END.
 */
import { describe, expect, it, vi } from "vitest";
import { PassThrough, Readable } from "node:stream";
import { MAX_CHUNK_SIZE } from "@wishtunnel/protocol";
import { PumpError, WS_OPEN, pumpStreamToWebSocket } from "../../src/index";

const STREAM_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

interface Sent {
  type: string;
  streamId: string;
  chunk?: string;
  error?: boolean;
}

/** A WebSocket stand-in whose buffered amount is under the test's control. */
class FakeSocket {
  public readonly sent: Sent[] = [];
  public readyState = WS_OPEN;
  public bufferedAmount = 0;
  public throwOnSend = false;
  /** When set, every send adds this many bytes to bufferedAmount. */
  public retainBytes = 0;

  send(data: string): void {
    if (this.throwOnSend) throw new Error("socket write failed");
    this.sent.push(JSON.parse(data) as Sent);
    this.bufferedAmount += this.retainBytes;
  }

  get chunks(): Sent[] {
    return this.sent.filter((m) => m.type === "DATA_CHUNK");
  }

  get ends(): Sent[] {
    return this.sent.filter((m) => m.type === "STREAM_END");
  }

  /** The bytes the far side would reassemble. */
  get payload(): Buffer {
    return Buffer.concat(this.chunks.map((c) => Buffer.from(c.chunk ?? "", "base64")));
  }

  close(): void {
    this.readyState = 3;
  }
}

const sourceOf = (...parts: (string | Buffer)[]): Readable =>
  Readable.from(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));

describe("happy path", () => {
  it("delivers the payload intact", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf("hello ", "world"), ws, STREAM_ID);
    expect(ws.payload.toString()).toBe("hello world");
  });

  it("tags every message with the stream id", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf("a", "b"), ws, STREAM_ID);
    expect(ws.sent.every((m) => m.streamId === STREAM_ID)).toBe(true);
  });

  it("terminates the stream with a clean STREAM_END", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf("x"), ws, STREAM_ID);
    expect(ws.ends).toEqual([{ type: "STREAM_END", streamId: STREAM_ID, error: false }]);
  });

  it("sends STREAM_END last", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf("a", "b", "c"), ws, STREAM_ID);
    expect(ws.sent.at(-1)?.type).toBe("STREAM_END");
  });

  it("sends exactly one STREAM_END", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf("a"), ws, STREAM_ID);
    expect(ws.ends).toHaveLength(1);
  });

  it("handles an empty source with an end and no chunks", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(Readable.from([]), ws, STREAM_ID);
    expect(ws.chunks).toHaveLength(0);
    expect(ws.ends).toHaveLength(1);
  });

  it("preserves arbitrary binary content", async () => {
    const ws = new FakeSocket();
    const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x80, 0x7f]);
    await pumpStreamToWebSocket(sourceOf(bytes), ws, STREAM_ID);
    expect(ws.payload).toEqual(bytes);
  });

  it("encodes chunks as standard base64", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf("hello"), ws, STREAM_ID);
    expect(ws.chunks[0]?.chunk).toBe(Buffer.from("hello").toString("base64"));
  });

  it("converts a string-mode source to bytes", async () => {
    const ws = new FakeSocket();
    const readable = Readable.from(["one", "two"], { objectMode: false });
    await pumpStreamToWebSocket(readable, ws, STREAM_ID);
    expect(ws.payload.toString()).toBe("onetwo");
  });

  it("suppresses STREAM_END when endOnFinish is disabled", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf("x"), ws, STREAM_ID, { endOnFinish: false });
    expect(ws.ends).toHaveLength(0);
    expect(ws.chunks).toHaveLength(1);
  });

  it("resolves with undefined", async () => {
    const ws = new FakeSocket();
    await expect(pumpStreamToWebSocket(sourceOf("x"), ws, STREAM_ID)).resolves.toBeUndefined();
  });
});

describe("chunking", () => {
  it("never emits a chunk larger than the protocol maximum", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf(Buffer.alloc(300 * 1024, 0x41)), ws, STREAM_ID);
    for (const c of ws.chunks) {
      expect(Buffer.from(c.chunk ?? "", "base64").length).toBeLessThanOrEqual(MAX_CHUNK_SIZE);
    }
  });

  it("splits a large buffer into the expected number of chunks", async () => {
    const ws = new FakeSocket();
    const size = MAX_CHUNK_SIZE * 3 + 100;
    await pumpStreamToWebSocket(sourceOf(Buffer.alloc(size, 0x42)), ws, STREAM_ID);
    expect(ws.chunks).toHaveLength(Math.ceil(size / MAX_CHUNK_SIZE));
  });

  it("reassembles a split buffer byte-for-byte", async () => {
    const ws = new FakeSocket();
    const source = Buffer.alloc(MAX_CHUNK_SIZE * 2 + 7);
    for (let i = 0; i < source.length; i += 1) source[i] = i % 256;
    await pumpStreamToWebSocket(sourceOf(source), ws, STREAM_ID);
    expect(ws.payload).toEqual(source);
  });

  it("honors a smaller custom chunk size", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf(Buffer.alloc(100)), ws, STREAM_ID, { chunkSize: 10 });
    expect(ws.chunks).toHaveLength(10);
  });

  // Allowing a caller to raise the cap would let one stream monopolize the
  // socket and break the interleaving guarantee for its neighbours.
  it("clamps an oversized custom chunk size to the protocol maximum", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf(Buffer.alloc(MAX_CHUNK_SIZE * 2)), ws, STREAM_ID, {
      chunkSize: MAX_CHUNK_SIZE * 10,
    });
    expect(ws.chunks).toHaveLength(2);
  });

  it("does not emit an empty chunk for an exactly-sized buffer", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf(Buffer.alloc(MAX_CHUNK_SIZE)), ws, STREAM_ID);
    expect(ws.chunks).toHaveLength(1);
  });

  it("emits every message as its own frame", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf("a", "b"), ws, STREAM_ID);
    expect(ws.sent).toHaveLength(3);
  });
});

describe("byte budget", () => {
  it("aborts once the source exceeds maxBytes", async () => {
    const ws = new FakeSocket();
    const err = await pumpStreamToWebSocket(sourceOf(Buffer.alloc(100)), ws, STREAM_ID, {
      maxBytes: 50,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PumpError);
    expect((err as PumpError).code).toBe("MAX_BYTES_EXCEEDED");
  });

  it("signals the abort to the peer with STREAM_END error", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(sourceOf(Buffer.alloc(100)), ws, STREAM_ID, {
      maxBytes: 50,
    }).catch(() => undefined);
    expect(ws.ends).toEqual([{ type: "STREAM_END", streamId: STREAM_ID, error: true }]);
  });

  it("destroys the source so it stops producing", async () => {
    const ws = new FakeSocket();
    const source = sourceOf(Buffer.alloc(100));
    await pumpStreamToWebSocket(source, ws, STREAM_ID, { maxBytes: 50 }).catch(() => undefined);
    expect(source.destroyed).toBe(true);
  });

  it("accepts a payload exactly at the budget", async () => {
    const ws = new FakeSocket();
    await expect(
      pumpStreamToWebSocket(sourceOf(Buffer.alloc(50)), ws, STREAM_ID, { maxBytes: 50 }),
    ).resolves.toBeUndefined();
  });

  it("counts bytes across multiple source chunks", async () => {
    const ws = new FakeSocket();
    const err = await pumpStreamToWebSocket(
      sourceOf(Buffer.alloc(30), Buffer.alloc(30)),
      ws,
      STREAM_ID,
      { maxBytes: 50 },
    ).catch((e: unknown) => e);
    expect((err as PumpError).code).toBe("MAX_BYTES_EXCEEDED");
  });

  it("is unlimited when no budget is given", async () => {
    const ws = new FakeSocket();
    await expect(
      pumpStreamToWebSocket(sourceOf(Buffer.alloc(500 * 1024)), ws, STREAM_ID),
    ).resolves.toBeUndefined();
  });

  it("stops sending chunks after the budget is blown", async () => {
    const ws = new FakeSocket();
    await pumpStreamToWebSocket(
      sourceOf(Buffer.alloc(60), Buffer.alloc(60), Buffer.alloc(60)),
      ws,
      STREAM_ID,
      { maxBytes: 50 },
    ).catch(() => undefined);
    expect(ws.chunks).toHaveLength(0);
  });
});

describe("socket failure", () => {
  it("rejects immediately when the socket is not open", async () => {
    const ws = new FakeSocket();
    ws.readyState = 3;
    const err = await pumpStreamToWebSocket(sourceOf("x"), ws, STREAM_ID).catch(
      (e: unknown) => e,
    );
    expect((err as PumpError).code).toBe("WS_CLOSED");
  });

  it("sends nothing when the socket is already closed", async () => {
    const ws = new FakeSocket();
    ws.readyState = 3;
    await pumpStreamToWebSocket(sourceOf("x"), ws, STREAM_ID).catch(() => undefined);
    expect(ws.sent).toHaveLength(0);
  });

  it("rejects when the socket closes mid-stream", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    source.write("first");
    await new Promise((r) => setImmediate(r));
    ws.close();
    source.write("second");
    const err = await promise.catch((e: unknown) => e);
    expect((err as PumpError).code).toBe("WS_CLOSED");
  });

  it("destroys the source when the socket dies", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    ws.close();
    source.write("x");
    await promise.catch(() => undefined);
    expect(source.destroyed).toBe(true);
  });

  it("treats a throwing send as a closed socket", async () => {
    const ws = new FakeSocket();
    ws.throwOnSend = true;
    const err = await pumpStreamToWebSocket(sourceOf("x"), ws, STREAM_ID).catch(
      (e: unknown) => e,
    );
    expect((err as PumpError).code).toBe("WS_CLOSED");
  });

  it("does not try to send STREAM_END down a dead socket", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    ws.close();
    source.write("x");
    await promise.catch(() => undefined);
    expect(ws.ends).toHaveLength(0);
  });
});

describe("source failure", () => {
  it("rejects with SOURCE_ERROR when the source errors", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    source.destroy(new Error("disk died"));
    const err = await promise.catch((e: unknown) => e);
    expect((err as PumpError).code).toBe("SOURCE_ERROR");
  });

  it("includes the underlying reason", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    source.destroy(new Error("disk died"));
    const err = await promise.catch((e: unknown) => e);
    expect((err as PumpError).message).toContain("disk died");
  });

  it("tells the peer the stream failed", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    source.destroy(new Error("nope"));
    await promise.catch(() => undefined);
    expect(ws.ends[0]?.error).toBe(true);
  });

  it("treats a source closed without ending as a failure", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    source.write("partial");
    await new Promise((r) => setImmediate(r));
    source.destroy();
    const err = await promise.catch((e: unknown) => e);
    expect((err as PumpError).code).toBe("SOURCE_ERROR");
  });

  it("does not treat a normal end as a failure", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    source.end("done");
    await expect(promise).resolves.toBeUndefined();
  });
});

describe("backpressure", () => {
  it("pauses the source once the socket buffer crosses the high-water mark", async () => {
    const ws = new FakeSocket();
    ws.retainBytes = 400;
    const source = new PassThrough();
    const pauseSpy = vi.spyOn(source, "pause");
    void pumpStreamToWebSocket(source, ws, STREAM_ID, {
      highWaterMark: 1_000,
      pollIntervalMs: 5,
    });
    source.write(Buffer.alloc(10));
    source.write(Buffer.alloc(10));
    source.write(Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    expect(pauseSpy).toHaveBeenCalled();
  });

  it("resumes the source once the buffer drains below the low-water mark", async () => {
    const ws = new FakeSocket();
    ws.retainBytes = 2_000;
    const source = new PassThrough();
    const resumeSpy = vi.spyOn(source, "resume");
    void pumpStreamToWebSocket(source, ws, STREAM_ID, {
      highWaterMark: 1_000,
      lowWaterMark: 250,
      pollIntervalMs: 5,
    });
    source.write(Buffer.alloc(10));
    await new Promise((r) => setTimeout(r, 20));
    ws.bufferedAmount = 0;
    await new Promise((r) => setTimeout(r, 40));
    expect(resumeSpy).toHaveBeenCalled();
  });

  it("does not pause while the socket keeps up", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const pauseSpy = vi.spyOn(source, "pause");
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID, { highWaterMark: 1_000 });
    source.end(Buffer.alloc(10));
    await promise;
    expect(pauseSpy).not.toHaveBeenCalled();
  });

  it("gives up while paused if the socket dies", async () => {
    const ws = new FakeSocket();
    ws.retainBytes = 5_000;
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID, {
      highWaterMark: 1_000,
      pollIntervalMs: 5,
    });
    source.write(Buffer.alloc(10));
    await new Promise((r) => setTimeout(r, 10));
    ws.close();
    const err = await promise.catch((e: unknown) => e);
    expect((err as PumpError).code).toBe("WS_CLOSED");
  });

  it("derives a sane default low-water mark from the high-water mark", async () => {
    const ws = new FakeSocket();
    ws.retainBytes = 1_200;
    const source = new PassThrough();
    const resumeSpy = vi.spyOn(source, "resume");
    void pumpStreamToWebSocket(source, ws, STREAM_ID, {
      highWaterMark: 1_000,
      pollIntervalMs: 5,
    });
    source.write(Buffer.alloc(10));
    await new Promise((r) => setTimeout(r, 15));
    ws.bufferedAmount = 240; // below 1000 / 4
    await new Promise((r) => setTimeout(r, 40));
    expect(resumeSpy).toHaveBeenCalled();
  });
});

describe("settlement", () => {
  it("settles exactly once when the source errors after ending", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    source.end("x");
    await promise;
    source.on("error", () => {});
    source.emit("error", new Error("late"));
    expect(ws.ends).toHaveLength(1);
  });

  it("sends nothing more after a failure has settled", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID, { maxBytes: 5 });
    source.write(Buffer.alloc(10));
    await promise.catch(() => undefined);
    const after = ws.sent.length;
    source.emit("data", Buffer.alloc(10));
    expect(ws.sent).toHaveLength(after);
  });

  it("detaches its listeners from the source when it finishes", async () => {
    const ws = new FakeSocket();
    const source = new PassThrough();
    const promise = pumpStreamToWebSocket(source, ws, STREAM_ID);
    source.end("x");
    await promise;
    expect(source.listenerCount("data")).toBe(0);
    expect(source.listenerCount("error")).toBe(0);
    expect(source.listenerCount("close")).toBe(0);
  });

  it("supports many concurrent pumps over one socket", async () => {
    const ws = new FakeSocket();
    const ids = ["a", "b", "c"].map((c) => STREAM_ID.replace(/^./, c));
    await Promise.all(
      ids.map((id) => pumpStreamToWebSocket(sourceOf(`payload-${id[0]}`), ws, id)),
    );
    for (const id of ids) {
      const bytes = Buffer.concat(
        ws.chunks.filter((c) => c.streamId === id).map((c) => Buffer.from(c.chunk ?? "", "base64")),
      );
      expect(bytes.toString()).toBe(`payload-${id[0]}`);
    }
  });
});

describe("PumpError", () => {
  it("is an Error named PumpError", async () => {
    const ws = new FakeSocket();
    ws.readyState = 3;
    const err = await pumpStreamToWebSocket(sourceOf("x"), ws, STREAM_ID).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as PumpError).name).toBe("PumpError");
  });

  it.each(["WS_CLOSED", "SOURCE_ERROR", "MAX_BYTES_EXCEEDED"] as const)(
    "exposes the machine-readable code %s",
    (code) => {
      expect(new PumpError(code, "x").code).toBe(code);
    },
  );
});
