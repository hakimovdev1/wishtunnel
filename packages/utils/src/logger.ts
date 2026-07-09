import { pino, type Logger } from "pino";

export type { Logger };

/**
 * Structured logger factory. Every component names its logger so log lines
 * are attributable, and may bind static context (tunnelId, streamId, ...)
 * that is emitted with every line.
 */
export function createLogger(name: string, context: Record<string, unknown> = {}): Logger {
  return pino({
    name,
    level: process.env.LOG_LEVEL ?? "info",
    base: { ...context },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level(label) {
        return { level: label };
      },
    },
  });
}

/** A logger that swallows everything — used by the CLI dashboard mode. */
export function createSilentLogger(): Logger {
  return pino({ level: "silent" });
}
