import { z } from "zod";

/** Version of the wire protocol spoken between CLI and server. */
export const PROTOCOL_VERSION = "1.1.0";

/**
 * Optional features, announced by the CLI in HELLO and answered by the server
 * in REGISTER_SUCCESS with the ones both sides support. Neither side may use a
 * feature that was not agreed, so releases before 1.1 keep working unchanged.
 */
export const CAPABILITIES = {
  /** Bodies as binary frames (see frames.ts), paced by WINDOW_UPDATE. */
  streams: "streams",
  /** HTTP_REQUEST may carry `upgrade`, answered with status 101. */
  websocket: "websocket",
} as const;

/**
 * Maximum raw (pre-base64) payload size of a single DATA_CHUNK message.
 * Keeping chunks small is what allows fair interleaving of many concurrent
 * streams over one WebSocket and prevents head-of-line blocking.
 */
export const MAX_CHUNK_SIZE = 64 * 1024;

/** Upper bound on distinct header names in one message. */
export const MAX_HEADER_NAMES = 500;
/** Upper bound on values of a single multi-valued header. */
export const MAX_HEADER_VALUES = 200;
/** Upper bound on one header value. */
export const MAX_HEADER_VALUE_LENGTH = 8192;
/** Upper bound on a human-readable reason string. */
export const MAX_REASON_LENGTH = 4096;

/** RFC 9110 `token`: the only characters legal in a header name or method. */
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * A header value may hold anything except the bytes that would let a peer
 * terminate the header block early and inject headers of its own.
 */
const HEADER_VALUE_RE = /^[^\r\n\0]*$/;

/** No C0 controls, space, or DEL — these split an HTTP request line. */
const REQUEST_TARGET_RE = /^[^\u0000-\u0020\u007f]*$/;

/** Printable ASCII, no whitespace: what a bearer token may consist of. */
const OPAQUE_TOKEN_RE = /^[!-~]+$/;

/** Free text that ends up in logs and terminals: no control characters. */
const PRINTABLE_RE = /^[^\u0000-\u001f\u007f]*$/;

/** Canonical, padded, standard-alphabet base64 — what Buffer#toString emits. */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Bytes a canonical base64 string decodes to, without decoding it. */
function base64DecodedLength(value: string): number {
  if (value.length === 0) return 0;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

const headerValueSchema = z
  .string()
  .max(MAX_HEADER_VALUE_LENGTH)
  .regex(HEADER_VALUE_RE, "header value must not contain CR, LF, or NUL");

/**
 * HTTP headers as they travel over the wire: single- or multi-valued.
 *
 * Names are restricted to the RFC token set and values to bytes that cannot
 * terminate the header block, so neither side can smuggle extra headers into
 * the peer's HTTP construction.
 */
export const headersSchema = z
  .record(
    z.string().regex(TOKEN_RE, "invalid header name"),
    z.union([headerValueSchema, z.array(headerValueSchema).max(MAX_HEADER_VALUES)]),
  )
  .refine(
    (headers) => Object.keys(headers).length <= MAX_HEADER_NAMES,
    `at most ${MAX_HEADER_NAMES} distinct headers`,
  );
export type WireHeaders = z.infer<typeof headersSchema>;

/** Spelled out rather than inferred, so the CLI's public types do not need zod. */
export type TunnelProtocol = "http" | "tcp";
export const tunnelProtocolSchema = z.enum(["http", "tcp"]) satisfies z.ZodType<TunnelProtocol>;

const capabilitiesSchema = z.array(z.string().min(1).max(32).regex(PRINTABLE_RE)).max(32);

/** Client -> Server. First message of every session. */
export const helloMessageSchema = z.object({
  type: z.literal("HELLO"),
  version: z.string().min(1).max(32).regex(PRINTABLE_RE),
  os: z.string().min(1).max(64).regex(PRINTABLE_RE),
  protocol: tunnelProtocolSchema,
  capabilities: capabilitiesSchema.optional(),
});

/** Client -> Server. Optional for anonymous tunnels. */
export const authMessageSchema = z.object({
  type: z.literal("AUTH"),
  token: z
    .string()
    .min(1)
    .max(4096)
    .regex(OPAQUE_TOKEN_RE, "token must be printable ASCII with no whitespace"),
});

/** Client -> Server. Ask for a tunnel; `tunnelId` resumes a previous one. */
export const registerMessageSchema = z.object({
  type: z.literal("REGISTER"),
  subdomain: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[A-Za-z0-9-]+$/, "a subdomain is a single DNS label")
    .optional(),
  tunnelId: z.string().uuid().optional(),
});

/** Server -> Client. */
export const registerSuccessMessageSchema = z.object({
  type: z.literal("REGISTER_SUCCESS"),
  tunnelId: z.string().uuid(),
  subdomain: z.string().min(1).max(63),
  url: z
    .string()
    .url()
    .refine((value) => /^https?:\/\//i.test(value), "tunnel urls are http(s) only"),
  capabilities: capabilitiesSchema.optional(),
});

/** Server -> Client. */
export const registerErrorMessageSchema = z.object({
  type: z.literal("REGISTER_ERROR"),
  reason: z.string().max(MAX_REASON_LENGTH),
});

/**
 * Server -> Client. A public HTTP request entering the tunnel.
 *
 * `path` is origin-form (always leading "/"). The CLI resolves it against
 * `http://<local-host>:<port>`, so a path that could start with anything else
 * would let the server rewrite the authority and aim the agent at a host of
 * its choosing. Making that unrepresentable is part of the wire contract.
 */
export const httpRequestMessageSchema = z.object({
  type: z.literal("HTTP_REQUEST"),
  streamId: z.string().uuid(),
  method: z.string().min(1).max(16).regex(TOKEN_RE, "invalid HTTP method"),
  path: z
    .string()
    .min(1)
    .max(8192)
    .regex(/^\//, "path must be origin-form and start with '/'")
    .regex(REQUEST_TARGET_RE, "path must not contain control characters or spaces"),
  headers: headersSchema,
  query: z.string().max(8192).regex(REQUEST_TARGET_RE, "invalid query string"),
  /**
   * The visitor wants to switch protocols. After a 101 response both bodies
   * carry the raw bytes of the upgraded connection.
   */
  upgrade: z.literal("websocket").optional(),
});

/** Client -> Server. Response head produced by the local service. */
export const httpResponseMessageSchema = z.object({
  type: z.literal("HTTP_RESPONSE"),
  streamId: z.string().uuid(),
  status: z.number().int().min(100).max(599),
  headers: headersSchema,
});

/** Bi-directional. Body bytes, base64-encoded for JSON transport. */
export const dataChunkMessageSchema = z.object({
  type: z.literal("DATA_CHUNK"),
  streamId: z.string().uuid(),
  chunk: z
    .string()
    .max(Math.ceil(MAX_CHUNK_SIZE / 3) * 4 + 8)
    .regex(BASE64_RE, "chunk must be canonical standard base64")
    .refine(
      (value) => base64DecodedLength(value) <= MAX_CHUNK_SIZE,
      `chunk exceeds ${MAX_CHUNK_SIZE} decoded bytes`,
    ),
});

/** Bi-directional. Terminates one direction of a multiplexed stream. */
export const streamEndMessageSchema = z.object({
  type: z.literal("STREAM_END"),
  streamId: z.string().uuid(),
  error: z.boolean(),
});

/** Bi-directional. The receiver of a stream's body has room for more bytes. */
export const windowUpdateMessageSchema = z.object({
  type: z.literal("WINDOW_UPDATE"),
  streamId: z.string().uuid(),
  bytes: z.number().int().positive().max(0x7fffffff),
});

/** Bi-directional application-level heartbeat. */
export const pingMessageSchema = z.object({
  type: z.literal("PING"),
  ts: z.number().finite().optional(),
});

export const pongMessageSchema = z.object({
  type: z.literal("PONG"),
  ts: z.number().finite().optional(),
});

/** Server -> Client. Sent before the server goes away (graceful shutdown). */
export const disconnectMessageSchema = z.object({
  type: z.literal("DISCONNECT"),
  reason: z.string().max(MAX_REASON_LENGTH),
});

export const protocolMessageSchema = z.discriminatedUnion("type", [
  helloMessageSchema,
  authMessageSchema,
  registerMessageSchema,
  registerSuccessMessageSchema,
  registerErrorMessageSchema,
  httpRequestMessageSchema,
  httpResponseMessageSchema,
  dataChunkMessageSchema,
  streamEndMessageSchema,
  windowUpdateMessageSchema,
  pingMessageSchema,
  pongMessageSchema,
  disconnectMessageSchema,
]);

export type HelloMessage = z.infer<typeof helloMessageSchema>;
export type AuthMessage = z.infer<typeof authMessageSchema>;
export type RegisterMessage = z.infer<typeof registerMessageSchema>;
export type RegisterSuccessMessage = z.infer<typeof registerSuccessMessageSchema>;
export type RegisterErrorMessage = z.infer<typeof registerErrorMessageSchema>;
export type HttpRequestMessage = z.infer<typeof httpRequestMessageSchema>;
export type HttpResponseMessage = z.infer<typeof httpResponseMessageSchema>;
export type DataChunkMessage = z.infer<typeof dataChunkMessageSchema>;
export type StreamEndMessage = z.infer<typeof streamEndMessageSchema>;
export type WindowUpdateMessage = z.infer<typeof windowUpdateMessageSchema>;
export type PingMessage = z.infer<typeof pingMessageSchema>;
export type PongMessage = z.infer<typeof pongMessageSchema>;
export type DisconnectMessage = z.infer<typeof disconnectMessageSchema>;

export type ProtocolMessage = z.infer<typeof protocolMessageSchema>;
export type ProtocolMessageType = ProtocolMessage["type"];
