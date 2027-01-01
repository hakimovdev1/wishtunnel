/**
 * Credit-based flow control for one direction of one stream. The receiver
 * grants bytes as its reader takes them, so a slow reader stops its own sender
 * and nothing else on the shared socket.
 */

/**
 * Bytes a sender may have outstanding. Also the most a receiver has to buffer
 * per stream, and the ceiling on one stream's speed: this much per round trip.
 */
export const STREAM_WINDOW_BYTES = 2 * 1024 * 1024;

/**
 * What one chunk costs. Every queued chunk takes memory besides its payload, so
 * a flood of tiny ones must use up the window too. Both peers count this way.
 */
const CHUNK_OVERHEAD_BYTES = 512;
export const chunkCost = (payloadBytes: number): number => payloadBytes + CHUNK_OVERHEAD_BYTES;

export class SendWindow {
  private waiter?: () => void;

  constructor(private credit: number = STREAM_WINDOW_BYTES) {}

  get blocked(): boolean {
    return this.credit <= 0;
  }

  take(bytes: number): void {
    this.credit -= bytes;
  }

  grant(bytes: number): void {
    this.credit += bytes;
    if (this.blocked) return;
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  }

  /** Call back once, when there is credit again. Replaces an earlier waiter. */
  whenOpen(callback: () => void): void {
    this.waiter = callback;
  }
}

export class ReceiveWindow {
  private unreturned = 0;
  private consumedSinceGrant = 0;

  constructor(
    private readonly sendGrant: (bytes: number) => void,
    private readonly size: number = STREAM_WINDOW_BYTES,
  ) {}

  /**
   * Account for arriving bytes. False means the sender ignored its window. One
   * window of slack covers the last read, which may overshoot.
   */
  receive(bytes: number): boolean {
    this.unreturned += bytes;
    return this.outstanding <= this.size * 2;
  }

  /** Bytes received and not yet granted back. */
  get outstanding(): number {
    return this.unreturned;
  }

  /** The reader took these bytes. Grants are batched to keep messages few. */
  consume(bytes: number): void {
    this.consumedSinceGrant += bytes;
    if (this.consumedSinceGrant < this.size / 4) return;
    const grant = this.consumedSinceGrant;
    this.consumedSinceGrant = 0;
    this.unreturned -= grant;
    this.sendGrant(grant);
  }
}
