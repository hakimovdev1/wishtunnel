import { MAX_CHUNK_SIZE } from "./messages";
import { ProtocolError } from "./parser";

/**
 * Body bytes as a binary WebSocket message, used in place of DATA_CHUNK once
 * both peers announced the "streams" capability:
 *
 *     byte 0       frame kind (1 = data)
 *     bytes 1-16   streamId, the raw bytes of the UUID
 *     bytes 17-    payload, at most MAX_CHUNK_SIZE bytes
 *
 * Control messages stay JSON text. WebSocket itself marks each message as text
 * or binary, so the two never need to be told apart by content.
 */
const DATA_FRAME = 1;
const HEADER_SIZE = 17;

export interface DataFrame {
  streamId: string;
  chunk: Buffer;
}

export function encodeDataFrame(streamId: string, chunk: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(HEADER_SIZE + chunk.length);
  frame[0] = DATA_FRAME;
  frame.write(streamId.replaceAll("-", ""), 1, 16, "hex");
  frame.set(chunk, HEADER_SIZE);
  return frame;
}

/** Throws ProtocolError on anything that is not a well-formed data frame. */
export function decodeDataFrame(frame: unknown): DataFrame {
  if (!Buffer.isBuffer(frame) || frame.length < HEADER_SIZE || frame[0] !== DATA_FRAME) {
    throw new ProtocolError("INVALID_MESSAGE", "Not a data frame");
  }
  if (frame.length > HEADER_SIZE + MAX_CHUNK_SIZE) {
    throw new ProtocolError("MESSAGE_TOO_LARGE", `Chunk exceeds ${MAX_CHUNK_SIZE} bytes`);
  }
  const id = frame.toString("hex", 1, HEADER_SIZE);
  return {
    streamId: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
    chunk: frame.subarray(HEADER_SIZE),
  };
}
