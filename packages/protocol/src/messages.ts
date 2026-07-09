import { z } from "zod";

/** Version of the wire protocol spoken between CLI and server. */
export const PROTOCOL_VERSION = "1.0.0";

/**
 * Maximum raw (pre-base64) payload size of a single DATA_CHUNK message.
 * Keeping chunks small is what allows fair interleaving of many concurrent
 * streams over one WebSocket and prevents head-of-line blocking.
 */
export const MAX_CHUNK_SIZE = 64 * 1024;

/** HTTP headers as they travel over the wire: single- or multi-valued. */
export const headersSchema = z.record(
  z.string(),
  z.union([z.string(), z.array(z.string())]),
);
export type WireHeaders = z.infer<typeof headersSchema>;

export const tunnelProtocolSchema = z.enum(["http", "tcp"]);
export type TunnelProtocol = z.infer<typeof tunnelProtocolSchema>;

/** Client -> Server. First message of every session. */
export const helloMessageSchema = z.object({
  type: z.literal("HELLO"),
  version: z.string().min(1).max(32),
  os: z.string().min(1).max(64),
  protocol: tunnelProtocolSchema,
});

/** Client -> Server. Optional for anonymous tunnels. */
export const authMessageSchema = z.object({
  type: z.literal("AUTH"),
  token: z.string().min(1).max(4096),
});

/** Client -> Server. Ask for a tunnel; `tunnelId` resumes a previous one. */
export const registerMessageSchema = z.object({
  type: z.literal("REGISTER"),
  subdomain: z.string().min(1).max(63).optional(),
  tunnelId: z.string().uuid().optional(),
});

/** Server -> Client. */
export const registerSuccessMessageSchema = z.object({
  type: z.literal("REGISTER_SUCCESS"),
  tunnelId: z.string().uuid(),
  subdomain: z.string().min(1),
  url: z.string().url(),
});

/** Server -> Client. */
export const registerErrorMessageSchema = z.object({
  type: z.literal("REGISTER_ERROR"),
  reason: z.string(),
});

/** Server -> Client. A public HTTP request entering the tunnel. */
export const httpRequestMessageSchema = z.object({
  type: z.literal("HTTP_REQUEST"),
  streamId: z.string().uuid(),
  method: z.string().min(1).max(16),
  path: z.string().max(8192),
  headers: headersSchema,
  query: z.string().max(8192),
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
  chunk: z.string().max(Math.ceil(MAX_CHUNK_SIZE / 3) * 4 + 8),
});

/** Bi-directional. Terminates one direction of a multiplexed stream. */
export const streamEndMessageSchema = z.object({
  type: z.literal("STREAM_END"),
  streamId: z.string().uuid(),
  error: z.boolean(),
});

/** Bi-directional application-level heartbeat. */
export const pingMessageSchema = z.object({
  type: z.literal("PING"),
  ts: z.number().optional(),
});

export const pongMessageSchema = z.object({
  type: z.literal("PONG"),
  ts: z.number().optional(),
});

/** Server -> Client. Sent before the server goes away (graceful shutdown). */
export const disconnectMessageSchema = z.object({
  type: z.literal("DISCONNECT"),
  reason: z.string(),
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
export type PingMessage = z.infer<typeof pingMessageSchema>;
export type PongMessage = z.infer<typeof pongMessageSchema>;
export type DisconnectMessage = z.infer<typeof disconnectMessageSchema>;

export type ProtocolMessage = z.infer<typeof protocolMessageSchema>;
export type ProtocolMessageType = ProtocolMessage["type"];
