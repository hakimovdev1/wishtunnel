import type { Readable, Writable } from "node:stream";
import { encodeMessage } from "@wishtunnel/protocol";
import { ReceiveWindow, SendWindow, chunkCost } from "./flow-window";
import {
  WS_OPEN,
  pumpStreamToWebSocket,
  type PumpOptions,
  type WebSocketLike,
} from "./stream-pump";
import {
  StreamRegistry,
  type RemovalReason,
  type StreamRegistryOptions,
} from "./stream-registry";

/**
 * Peers without flow control cannot be told to slow down. Past this much
 * unread data the stream is dropped so it cannot exhaust our memory.
 */
export const LEGACY_MAX_BUFFERED_BYTES = 64 * 1024 * 1024;

/** The same across all streams of one tunnel, however many there are. */
export const MAX_BUFFERED_BYTES = 128 * 1024 * 1024;

/**
 * Both directions of every stream on one tunnel socket. Create one per
 * connection: nothing in here is meaningful on the next socket.
 */
export class StreamMux extends StreamRegistry {
  private readonly outbound = new Map<string, SendWindow>();
  private readonly inbound = new Map<string, ReceiveWindow>();

  /** Sum of `outstanding` over all inbound windows. */
  private buffered = 0;

  /** Whether the peer understands binary frames and WINDOW_UPDATE. */
  flowControl = false;

  constructor(
    private readonly ws: WebSocketLike,
    options: StreamRegistryOptions = {},
  ) {
    super(options);
  }

  override register(
    streamId: string,
    writable: Writable,
    onRemoved?: (reason: RemovalReason) => void,
  ): void {
    super.register(streamId, writable, (reason) => {
      const unread = this.inbound.get(streamId)?.outstanding ?? 0;
      this.buffered -= unread;
      this.inbound.delete(streamId);
      // Return what the lost reader held, or the peer could wait for it forever.
      if (this.flowControl && reason !== "ended" && unread > 0) this.sendGrant(streamId, unread);
      // Every other reason is known to the peer, or reported by our caller.
      if (reason === "timeout") this.sendAbort(streamId);
      onRemoved?.(reason);
    });
    this.inbound.set(
      streamId,
      this.flowControl
        ? new ReceiveWindow((bytes) => this.sendGrant(streamId, bytes))
        : new ReceiveWindow(() => {}, LEGACY_MAX_BUFFERED_BYTES / 2),
    );
  }

  /** Bytes from the peer for a registered stream. */
  override write(streamId: string, chunk: Buffer): boolean {
    const cost = chunkCost(chunk.length);
    const window = this.inbound.get(streamId);
    if (!window) {
      // The stream is over here, but its sender may not know yet. Credit the
      // discarded bytes, or it would wait for a reader that never comes.
      if (this.flowControl) this.sendGrant(streamId, cost);
      return false;
    }

    this.buffered += cost;
    if (!window.receive(cost) || this.buffered > MAX_BUFFERED_BYTES) {
      this.fail(streamId, "too much unread data");
      return false;
    }
    return super.write(streamId, chunk, (err) => {
      if (err || this.inbound.get(streamId) !== window) return;
      const before = window.outstanding;
      window.consume(cost);
      this.buffered -= before - window.outstanding;
    });
  }

  /** Send a readable to the peer as one stream's body. */
  async pump(readable: Readable, streamId: string, options: PumpOptions = {}): Promise<void> {
    if (!this.flowControl) return pumpStreamToWebSocket(readable, this.ws, streamId, options);
    const window = new SendWindow();
    this.outbound.set(streamId, window);
    try {
      await pumpStreamToWebSocket(readable, this.ws, streamId, {
        ...options,
        binary: true,
        window,
      });
    } finally {
      if (this.outbound.get(streamId) === window) this.outbound.delete(streamId);
    }
  }

  /** The peer's reader made room. */
  grant(streamId: string, bytes: number): void {
    this.outbound.get(streamId)?.grant(bytes);
  }

  private fail(streamId: string, reason: string): void {
    this.destroy(streamId, new Error(reason));
    this.sendAbort(streamId);
  }

  private sendAbort(streamId: string): void {
    if (this.ws.readyState !== WS_OPEN) return;
    this.ws.send(encodeMessage({ type: "STREAM_END", streamId, error: true }));
  }

  private sendGrant(streamId: string, bytes: number): void {
    if (this.ws.readyState !== WS_OPEN) return;
    this.ws.send(encodeMessage({ type: "WINDOW_UPDATE", streamId, bytes }));
  }
}
