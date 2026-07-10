import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  MessageParser,
  ProtocolError,
  PROTOCOL_VERSION,
  encodeMessage,
  type ProtocolMessage,
} from "../src/index";

const parser = new MessageParser();
const streamId = randomUUID();
const tunnelId = randomUUID();

/** One representative message per protocol type. */
const SAMPLE_MESSAGES: ProtocolMessage[] = [
  { type: "HELLO", version: PROTOCOL_VERSION, os: "linux", protocol: "http" },
  { type: "AUTH", token: "a.b.c" },
  { type: "REGISTER", subdomain: "myapp", tunnelId },
  {
    type: "REGISTER_SUCCESS",
    tunnelId,
    subdomain: "myapp",
    url: "https://myapp.wishtunnel.com",
  },
  { type: "REGISTER_ERROR", reason: "subdomain taken" },
  {
    type: "HTTP_REQUEST",
    streamId,
    method: "POST",
    path: "/api/v1/items",
    headers: { host: "myapp.wishtunnel.com", "x-multi": ["a", "b"] },
    query: "page=2",
  },
  {
    type: "HTTP_RESPONSE",
    streamId,
    status: 201,
    headers: { "content-type": "application/json" },
  },
  { type: "DATA_CHUNK", streamId, chunk: Buffer.from("payload").toString("base64") },
  { type: "STREAM_END", streamId, error: false },
  { type: "PING", ts: Date.now() },
  { type: "PONG", ts: Date.now() },
  { type: "DISCONNECT", reason: "server shutting down" },
];

describe("MessageParser round-trips every message type", () => {
  for (const message of SAMPLE_MESSAGES) {
    it(`round-trips ${message.type}`, () => {
      expect(parser.parse(parser.serialize(message))).toEqual(message);
      expect(parser.parse(encodeMessage(message))).toEqual(message);
    });
  }
});

describe("MessageParser.normalize — wire frame shapes", () => {
  const ping = JSON.stringify({ type: "PING", ts: 1 });

  it("accepts string frames", () => {
    expect(parser.parse(ping)).toEqual({ type: "PING", ts: 1 });
  });

  it("accepts Buffer frames", () => {
    expect(parser.parse(Buffer.from(ping))).toEqual({ type: "PING", ts: 1 });
  });

  it("accepts fragmented Buffer[] frames", () => {
    const parts = [Buffer.from(ping.slice(0, 5)), Buffer.from(ping.slice(5))];
    expect(parser.parse(parts)).toEqual({ type: "PING", ts: 1 });
  });

  it("accepts ArrayBuffer frames", () => {
    const buf = Buffer.from(ping);
    const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    expect(parser.parse(arrayBuffer)).toEqual({ type: "PING", ts: 1 });
  });

  it("rejects unsupported frame types", () => {
    expect(() => parser.parse(42)).toThrowError(ProtocolError);
    expect(() => parser.parse(null)).toThrowError(ProtocolError);
    expect(() => parser.parse({ type: "PING" })).toThrowError(ProtocolError);
  });
});

describe("MessageParser — hostile input", () => {
  it("rejects JSON scalars that are not messages", () => {
    for (const payload of ["42", '"PING"', "null", "true", "[]"]) {
      expect(() => parser.parse(payload), payload).toThrowError(ProtocolError);
    }
  });

  it("rejects prototype-pollution shaped payloads", () => {
    const evil = '{"type":"PING","__proto__":{"polluted":true},"ts":1}';
    const parsed = parser.parse(evil);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parsed.type).toBe("PING");
  });

  it("rejects wrong field types with INVALID_MESSAGE", () => {
    try {
      parser.parse(JSON.stringify({ type: "STREAM_END", streamId, error: "yes" }));
      expect.unreachable();
    } catch (err) {
      expect((err as ProtocolError).code).toBe("INVALID_MESSAGE");
    }
  });

  it("rejects an AUTH token longer than 4096 characters", () => {
    expect(() =>
      parser.parse(JSON.stringify({ type: "AUTH", token: "x".repeat(4097) })),
    ).toThrowError(ProtocolError);
  });

  it("accepts an AUTH token at the 4096-character boundary", () => {
    const message = parser.parse(JSON.stringify({ type: "AUTH", token: "x".repeat(4096) }));
    expect(message.type).toBe("AUTH");
  });

  it("enforces the configured message size limit exactly", () => {
    const text = JSON.stringify({ type: "PING", ts: 1 });
    const exact = new MessageParser({ maxMessageBytes: Buffer.byteLength(text) });
    expect(exact.parse(text)).toEqual({ type: "PING", ts: 1 });

    const tooSmall = new MessageParser({ maxMessageBytes: Buffer.byteLength(text) - 1 });
    expect(() => tooSmall.parse(text)).toThrowError(/exceeds/);
  });

  it("ProtocolError carries its code and issues", () => {
    try {
      parser.parse(JSON.stringify({ type: "HELLO" }));
      expect.unreachable();
    } catch (err) {
      const perr = err as ProtocolError;
      expect(perr.name).toBe("ProtocolError");
      expect(perr.code).toBe("INVALID_MESSAGE");
      expect(perr.issues.length).toBeGreaterThan(0);
    }
  });
});
