import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MAX_CHUNK_SIZE, ProtocolError, decodeDataFrame, encodeDataFrame } from "../src/index";

describe("data frames", () => {
  it.each([0, 1, MAX_CHUNK_SIZE])("round-trips %i bytes", (size) => {
    const streamId = randomUUID();
    const chunk = Buffer.alloc(size, 0xab);
    const decoded = decodeDataFrame(encodeDataFrame(streamId, chunk));
    expect(decoded.streamId).toBe(streamId);
    expect(decoded.chunk.equals(chunk)).toBe(true);
  });

  it.each([
    ["empty", Buffer.alloc(0)],
    ["truncated", encodeDataFrame(randomUUID(), Buffer.alloc(0)).subarray(0, 16)],
    ["of another kind", Buffer.alloc(40, 2)],
    ["oversized", encodeDataFrame(randomUUID(), Buffer.alloc(MAX_CHUNK_SIZE + 1))],
    ["not a buffer", "text"],
  ])("rejects a frame that is %s", (_name, frame) => {
    expect(() => decodeDataFrame(frame)).toThrow(ProtocolError);
  });
});
