import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import {
  pumpStreamToWebSocket,
  PumpError,
  WS_OPEN,
  type WebSocketLike,
} from "../src/stream-pump";
import { MAX_CHUNK_SIZE, type ProtocolMessage } from "@wishtunnel/protocol";

class MockWebSocket implements WebSocketLike {
  public bufferedAmount = 0;
  public readyState = WS_OPEN;
  public readonly frames: ProtocolMessage[] = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as ProtocolMessage);
    this.bufferedAmount += data.length;
  }

  drain(): void {
    this.bufferedAmount = 0;
  }
}

function manualReadable(): Readable {
  return new Readable({ read() {} });
}

describe("pumpStreamToWebSocket", () => {
  it("sends DATA_CHUNK messages capped at MAX_CHUNK_SIZE and a final STREAM_END", async () => {
    const ws = new MockWebSocket();
    const streamId = randomUUID();
    const payload = Buffer.alloc(MAX_CHUNK_SIZE * 2 + 1234, 7);
    const readable = Readable.from([payload]);

    // Keep the socket buffer looking empty so backpressure never engages.
    const pump = pumpStreamToWebSocket(readable, ws, streamId, { highWaterMark: 1e12 });
    await pump;

    const chunks = ws.frames.filter((f) => f.type === "DATA_CHUNK");
    const ends = ws.frames.filter((f) => f.type === "STREAM_END");
    expect(ends).toEqual([{ type: "STREAM_END", streamId, error: false }]);

    const reassembled = Buffer.concat(
      chunks.map((c) => Buffer.from((c as { chunk: string }).chunk, "base64")),
    );
    expect(reassembled.equals(payload)).toBe(true);
    for (const c of chunks) {
      expect(Buffer.from((c as { chunk: string }).chunk, "base64").length).toBeLessThanOrEqual(
        MAX_CHUNK_SIZE,
      );
    }
    // STREAM_END must come last.
    expect(ws.frames.at(-1)?.type).toBe("STREAM_END");
  });

  it("pauses the readable when the WS buffer fills and resumes after drain", async () => {
    const ws = new MockWebSocket();
    const readable = manualReadable();
    const pauseSpy = vi.spyOn(readable, "pause");
    const resumeSpy = vi.spyOn(readable, "resume");

    const pump = pumpStreamToWebSocket(readable, ws, randomUUID(), {
      highWaterMark: 1024,
      lowWaterMark: 64,
      pollIntervalMs: 5,
    });

    // First write blows straight past the 1 KiB high-water mark.
    readable.push(Buffer.alloc(16 * 1024, 1));
    await vi.waitFor(() => expect(pauseSpy).toHaveBeenCalled());
    expect(ws.bufferedAmount).toBeGreaterThan(1024);

    // Note: attaching the 'data' listener makes stream internals call
    // resume() once; only calls after the pause belong to the pump.
    const resumeCallsAtPause = resumeSpy.mock.calls.length;

    // While the socket stays backed up the source must stay paused.
    await new Promise((r) => setTimeout(r, 25));
    expect(resumeSpy.mock.calls.length).toBe(resumeCallsAtPause);
    expect(readable.isPaused()).toBe(true);

    // Simulate the kernel flushing the socket: pump should resume the source.
    ws.drain();
    await vi.waitFor(() =>
      expect(resumeSpy.mock.calls.length).toBeGreaterThan(resumeCallsAtPause),
    );

    readable.push(null);
    await pump;
    expect(ws.frames.at(-1)).toMatchObject({ type: "STREAM_END", error: false });
  });

  it("rejects with WS_CLOSED and destroys the source when the socket dies mid-stream", async () => {
    const ws = new MockWebSocket();
    const readable = manualReadable();
    const pump = pumpStreamToWebSocket(readable, ws, randomUUID());

    readable.push(Buffer.from("hello"));
    await vi.waitFor(() => expect(ws.frames.length).toBeGreaterThan(0));

    ws.readyState = 3; // CLOSED
    readable.push(Buffer.from("world"));

    await expect(pump).rejects.toThrowError(PumpError);
    await vi.waitFor(() => expect(readable.destroyed).toBe(true));
  });

  it("sends STREAM_END { error: true } when the source errors", async () => {
    const ws = new MockWebSocket();
    const readable = manualReadable();
    const streamId = randomUUID();
    const pump = pumpStreamToWebSocket(readable, ws, streamId);

    readable.push(Buffer.from("partial"));
    readable.destroy(new Error("disk on fire"));

    await expect(pump).rejects.toThrowError(/disk on fire/);
    expect(ws.frames.at(-1)).toEqual({ type: "STREAM_END", streamId, error: true });
  });

  it("enforces maxBytes", async () => {
    const ws = new MockWebSocket();
    const readable = manualReadable();
    const pump = pumpStreamToWebSocket(readable, ws, randomUUID(), { maxBytes: 10 });

    readable.push(Buffer.alloc(100));
    await expect(pump).rejects.toMatchObject({ code: "MAX_BYTES_EXCEEDED" });
  });

  it("rejects immediately when the socket is already closed", async () => {
    const ws = new MockWebSocket();
    ws.readyState = 3;
    await expect(
      pumpStreamToWebSocket(manualReadable(), ws, randomUUID()),
    ).rejects.toMatchObject({ code: "WS_CLOSED" });
  });
});
