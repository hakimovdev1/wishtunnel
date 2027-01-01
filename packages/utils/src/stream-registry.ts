import type { Writable } from "node:stream";

interface RegistryEntry {
  writable: Writable;
  timer: NodeJS.Timeout;
  onRemoved?: (reason: RemovalReason) => void;
}

export type RemovalReason = "ended" | "destroyed" | "timeout" | "closed" | "replaced";

export interface StreamRegistryOptions {
  /** Destroy streams that receive no writes for this long. Default 120 s. */
  idleTimeoutMs?: number;
  /**
   * Only destroy an idle stream when its reader is stuck: bytes are still
   * buffered and none drained during the whole window. A stream that is merely
   * quiet (server-sent events, long polling) is left alone. Default false.
   */
  onlyWhenStalled?: boolean;
}

/**
 * Tracks the Writable side of active multiplexed streams by streamId.
 *
 * Guarantees that map entries cannot leak:
 *  - every entry carries an idle timer that destroys hung streams,
 *  - entries self-remove when their writable closes for any reason,
 *  - destroyAll() tears everything down on connection loss.
 */
export class StreamRegistry {
  private readonly streams = new Map<string, RegistryEntry>();
  private readonly idleTimeoutMs: number;
  private readonly onlyWhenStalled: boolean;

  constructor(options: StreamRegistryOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
    this.onlyWhenStalled = options.onlyWhenStalled ?? false;
  }

  register(
    streamId: string,
    writable: Writable,
    onRemoved?: (reason: RemovalReason) => void,
  ): void {
    // A duplicate id is a protocol violation; drop the old stream so it
    // cannot dangle in the map forever.
    this.remove(streamId, "replaced", new Error(`stream ${streamId} replaced`));

    const entry: RegistryEntry = {
      writable,
      onRemoved,
      timer: this.startIdleTimer(streamId),
    };
    this.streams.set(streamId, entry);

    writable.once("close", () => {
      // Self-cleanup if the writable dies through some path we don't control.
      const current = this.streams.get(streamId);
      if (current?.writable === writable) {
        clearTimeout(current.timer);
        this.streams.delete(streamId);
        current.onRemoved?.("closed");
      }
    });
  }

  /** Write a chunk to a stream. Returns false if unknown or backed up. */
  write(streamId: string, chunk: Buffer, onFlushed?: (err?: Error | null) => void): boolean {
    const entry = this.streams.get(streamId);
    if (!entry) return false;
    const flowing = entry.writable.write(chunk, onFlushed);
    this.touch(streamId);
    return flowing;
  }

  /** Reset the idle timer (call on any activity for the stream). */
  touch(streamId: string): void {
    const entry = this.streams.get(streamId);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = this.startIdleTimer(streamId);
  }

  /** Gracefully finish a stream. */
  end(streamId: string): boolean {
    const entry = this.streams.get(streamId);
    if (!entry) return false;
    this.detach(streamId, entry);
    entry.writable.end();
    entry.onRemoved?.("ended");
    return true;
  }

  /** Abruptly destroy a stream. */
  destroy(streamId: string, err?: Error): boolean {
    return this.remove(streamId, "destroyed", err);
  }

  destroyAll(err?: Error): void {
    for (const streamId of [...this.streams.keys()]) {
      this.remove(streamId, "destroyed", err);
    }
  }

  has(streamId: string): boolean {
    return this.streams.has(streamId);
  }

  get(streamId: string): Writable | undefined {
    return this.streams.get(streamId)?.writable;
  }

  get size(): number {
    return this.streams.size;
  }

  ids(): string[] {
    return [...this.streams.keys()];
  }

  private remove(streamId: string, reason: RemovalReason, err?: Error): boolean {
    const entry = this.streams.get(streamId);
    if (!entry) return false;
    this.detach(streamId, entry);
    if (!entry.writable.destroyed) {
      // destroy(err) emits 'error'; owners often have no listener, so make
      // sure a registry-driven teardown can never crash the process.
      entry.writable.once("error", () => {});
      entry.writable.destroy(err);
    }
    entry.onRemoved?.(reason);
    return true;
  }

  /** Remove bookkeeping without touching the writable itself. */
  private detach(streamId: string, entry: RegistryEntry): void {
    clearTimeout(entry.timer);
    this.streams.delete(streamId);
  }

  private startIdleTimer(streamId: string): NodeJS.Timeout {
    const bufferedAtStart = this.streams.get(streamId)?.writable.writableLength ?? 0;
    const timer = setTimeout(() => {
      const entry = this.streams.get(streamId);
      if (this.onlyWhenStalled && entry) {
        const buffered = entry.writable.writableLength;
        // Measured against the start of this window: an untouched buffer means
        // the reader took nothing at all.
        if (buffered === 0 || buffered < bufferedAtStart || bufferedAtStart === 0) {
          entry.timer = this.startIdleTimer(streamId);
          return;
        }
      }
      this.remove(streamId, "timeout", new Error(`stream ${streamId} idle timeout`));
    }, this.idleTimeoutMs);
    timer.unref?.();
    return timer;
  }
}
