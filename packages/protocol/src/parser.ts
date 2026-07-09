import { protocolMessageSchema, type ProtocolMessage } from "./messages";

export type ProtocolErrorCode =
  | "INVALID_JSON"
  | "INVALID_MESSAGE"
  | "MESSAGE_TOO_LARGE";

/**
 * Typed error raised when a peer sends a malformed or malicious payload.
 * Servers should treat any ProtocolError as grounds for disconnecting the
 * offending socket.
 */
export class ProtocolError extends Error {
  public readonly code: ProtocolErrorCode;
  public readonly issues: readonly string[];

  constructor(code: ProtocolErrorCode, message: string, issues: readonly string[] = []) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.issues = issues;
  }
}

export interface MessageParserOptions {
  /** Hard cap on the size of a single wire message. Default: 1 MiB. */
  maxMessageBytes?: number;
}

/**
 * Safe JSON + Zod decoding for wire messages. Never throws anything other
 * than ProtocolError, regardless of how hostile the input is.
 */
export class MessageParser {
  private readonly maxMessageBytes: number;

  constructor(options: MessageParserOptions = {}) {
    this.maxMessageBytes = options.maxMessageBytes ?? 1024 * 1024;
  }

  parse(raw: unknown): ProtocolMessage {
    const text = this.normalize(raw);

    if (Buffer.byteLength(text, "utf8") > this.maxMessageBytes) {
      throw new ProtocolError(
        "MESSAGE_TOO_LARGE",
        `Message exceeds ${this.maxMessageBytes} bytes`,
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (err) {
      throw new ProtocolError(
        "INVALID_JSON",
        `Payload is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const result = protocolMessageSchema.safeParse(json);
    if (!result.success) {
      const issues = result.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      );
      throw new ProtocolError(
        "INVALID_MESSAGE",
        `Payload failed schema validation: ${issues.join("; ")}`,
        issues,
      );
    }
    return result.data;
  }

  /** Validate an outbound message and encode it for the wire. */
  serialize(message: ProtocolMessage): string {
    const result = protocolMessageSchema.safeParse(message);
    if (!result.success) {
      const issues = result.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      );
      throw new ProtocolError(
        "INVALID_MESSAGE",
        `Refusing to serialize invalid message: ${issues.join("; ")}`,
        issues,
      );
    }
    return JSON.stringify(result.data);
  }

  private normalize(raw: unknown): string {
    if (typeof raw === "string") return raw;
    if (Buffer.isBuffer(raw)) return raw.toString("utf8");
    if (Array.isArray(raw) && raw.every((part) => Buffer.isBuffer(part))) {
      return Buffer.concat(raw).toString("utf8");
    }
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
    throw new ProtocolError("INVALID_JSON", "Unsupported wire frame type");
  }
}

/** Convenience one-off encoder used by hot paths that already hold valid messages. */
export function encodeMessage(message: ProtocolMessage): string {
  return JSON.stringify(message);
}
