import type { Readable } from "node:stream";
import {
  MAX_CHUNK_SIZE,
  encodeMessage,
  type DataChunkMessage,
  type StreamEndMessage,
} from "@wishtunnel/protocol";

/** Structural WebSocket type so tests can mock and both `ws` client/server sockets fit. */
export interface WebSocketLike {
  readonly bufferedAmount: number;
  readonly readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
}

export const WS_OPEN = 1;

/** Default socket-buffer high-water mark: 1 MiB. */
export const DEFAULT_HIGH_WATER_MARK = 1024 * 1024;

export class PumpError extends Error {
  public readonly code: "WS_CLOSED" | "SOURCE_ERROR" | "MAX_BYTES_EXCEEDED";

  constructor(code: PumpError["code"], message: string) {
    super(message);
    this.name = "PumpError";
    this.code = code;
  }
}

export interface PumpOptions {
  /** Pause the readable when ws.bufferedAmount exceeds this. Default 1 MiB. */
  highWaterMark?: number;
  /** Resume the readable when ws.bufferedAmount falls to/under this. Default hwm / 4. */
  lowWaterMark?: number;
  /** Maximum raw bytes per DATA_CHUNK. Default MAX_CHUNK_SIZE (64 KiB). */
  chunkSize?: number;
  /** How often to poll ws.bufferedAmount while paused. Default 10 ms. */
  pollIntervalMs?: number;
  /** Send STREAM_END when the readable finishes. Default true. */
  endOnFinish?: boolean;
  /** Abort with MAX_BYTES_EXCEEDED after this many raw bytes. Default unlimited. */
  maxBytes?: number;
}

/**
 * Pipe a Node.js Readable into a WebSocket as a sequence of DATA_CHUNK
 * messages for one multiplexed stream, honoring backpressure.
 *
 * Backpressure contract (strictly enforced):
 *  - After sending, if `ws.bufferedAmount` >= highWaterMark, the readable is
 *    `pause()`d immediately.
 *  - While paused, `ws.bufferedAmount` is polled; once it drains to/below the
 *    low-water mark the readable is `resume()`d.
 *  - Chunks are capped at `chunkSize` raw bytes so many concurrent streams
 *    interleave fairly over the same socket (no head-of-line blocking).
 *
 * Resolves once the readable ends and (by default) STREAM_END is sent.
 * Rejects with PumpError if the socket dies, the source errors, or the
 * byte budget is exceeded — sending STREAM_END { error: true } when possible.
 */
export function pumpStreamToWebSocket(
  readable: Readable,
  ws: WebSocketLike,
  streamId: string,
  options: PumpOptions = {},
): Promise<void> {
  const highWaterMark = options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
  const lowWaterMark = options.lowWaterMark ?? Math.max(1, Math.floor(highWaterMark / 4));
  const chunkSize = Math.min(options.chunkSize ?? MAX_CHUNK_SIZE, MAX_CHUNK_SIZE);
  const pollIntervalMs = options.pollIntervalMs ?? 10;
  const endOnFinish = options.endOnFinish ?? true;
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let sentBytes = 0;
    let pollTimer: NodeJS.Timeout | undefined;

    const sendRaw = (payload: DataChunkMessage | StreamEndMessage): boolean => {
      if (ws.readyState !== WS_OPEN) return false;
      try {
        ws.send(encodeMessage(payload));
        return true;
      } catch {
        return false;
      }
    };

    const sendEnd = (error: boolean): void => {
      sendRaw({ type: "STREAM_END", streamId, error });
    };

    const cleanup = (): void => {
      readable.off("data", onData);
      readable.off("end", onEnd);
      readable.off("error", onError);
      readable.off("close", onClose);
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
    };

    const succeed = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const fail = (err: PumpError, destroySource: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      sendEnd(true);
      if (destroySource && !readable.destroyed) readable.destroy();
      reject(err);
    };

    const schedulePoll = (): void => {
      pollTimer = setTimeout(() => {
        pollTimer = undefined;
        if (settled) return;
        if (ws.readyState !== WS_OPEN) {
          fail(new PumpError("WS_CLOSED", "WebSocket closed while stream was paused"), true);
          return;
        }
        if (ws.bufferedAmount <= lowWaterMark) {
          readable.resume();
        } else {
          schedulePoll();
        }
      }, pollIntervalMs);
      pollTimer.unref?.();
    };

    const onData = (data: Buffer | string): void => {
      if (settled) return;
      const buf = typeof data === "string" ? Buffer.from(data) : data;

      sentBytes += buf.length;
      if (sentBytes > maxBytes) {
        fail(
          new PumpError("MAX_BYTES_EXCEEDED", `Stream exceeded ${maxBytes} byte limit`),
          true,
        );
        return;
      }

      for (let offset = 0; offset < buf.length; offset += chunkSize) {
        const slice = buf.subarray(offset, Math.min(offset + chunkSize, buf.length));
        const ok = sendRaw({
          type: "DATA_CHUNK",
          streamId,
          chunk: slice.toString("base64"),
        });
        if (!ok) {
          fail(new PumpError("WS_CLOSED", "WebSocket closed while pumping stream"), true);
          return;
        }
      }

      if (ws.bufferedAmount >= highWaterMark) {
        readable.pause();
        schedulePoll();
      }
    };

    const onEnd = (): void => {
      if (settled) return;
      if (endOnFinish) sendEnd(false);
      succeed();
    };

    const onError = (err: Error): void => {
      fail(new PumpError("SOURCE_ERROR", `Source stream errored: ${err.message}`), false);
    };

    const onClose = (): void => {
      // 'close' without a prior 'end' means the source was destroyed mid-flight.
      if (settled) return;
      fail(new PumpError("SOURCE_ERROR", "Source stream closed before ending"), false);
    };

    if (ws.readyState !== WS_OPEN) {
      settled = true;
      reject(new PumpError("WS_CLOSED", "WebSocket is not open"));
      return;
    }

    readable.on("data", onData);
    readable.once("end", onEnd);
    readable.once("error", onError);
    readable.once("close", onClose);
  });
}
