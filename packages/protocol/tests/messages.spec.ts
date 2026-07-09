import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  MessageParser,
  ProtocolError,
  encodeMessage,
  MAX_CHUNK_SIZE,
  type HelloMessage,
  type HttpRequestMessage,
} from "../src/index";

const parser = new MessageParser();

describe("MessageParser.parse", () => {
  it("round-trips a valid HELLO message", () => {
    const hello: HelloMessage = {
      type: "HELLO",
      version: "1.0.0",
      os: "linux",
      protocol: "http",
    };
    expect(parser.parse(encodeMessage(hello))).toEqual(hello);
  });

  it("accepts Buffer frames", () => {
    const msg = { type: "PING", ts: 123 };
    expect(parser.parse(Buffer.from(JSON.stringify(msg)))).toEqual(msg);
  });

  it("throws INVALID_JSON for non-JSON payloads", () => {
    try {
      parser.parse("{not json");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolError);
      expect((err as ProtocolError).code).toBe("INVALID_JSON");
    }
  });

  it("throws INVALID_MESSAGE with issue paths when fields are missing", () => {
    try {
      parser.parse(JSON.stringify({ type: "HTTP_REQUEST", streamId: randomUUID() }));
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolError);
      const perr = err as ProtocolError;
      expect(perr.code).toBe("INVALID_MESSAGE");
      expect(perr.issues.join(" ")).toContain("method");
      expect(perr.issues.join(" ")).toContain("path");
    }
  });

  it("rejects unknown discriminators", () => {
    expect(() => parser.parse(JSON.stringify({ type: "EVIL" }))).toThrowError(
      ProtocolError,
    );
  });

  it("rejects non-uuid streamIds", () => {
    expect(() =>
      parser.parse(
        JSON.stringify({ type: "STREAM_END", streamId: "../../etc/passwd", error: false }),
      ),
    ).toThrowError(ProtocolError);
  });

  it("rejects oversized messages", () => {
    const small = new MessageParser({ maxMessageBytes: 64 });
    const chunk = Buffer.alloc(256).toString("base64");
    expect(() =>
      small.parse(
        JSON.stringify({ type: "DATA_CHUNK", streamId: randomUUID(), chunk }),
      ),
    ).toThrowError(/exceeds/);
  });

  it("rejects DATA_CHUNK payloads larger than the chunk cap", () => {
    const chunk = Buffer.alloc(MAX_CHUNK_SIZE * 2).toString("base64");
    expect(() =>
      parser.parse(JSON.stringify({ type: "DATA_CHUNK", streamId: randomUUID(), chunk })),
    ).toThrowError(ProtocolError);
  });
});

describe("MessageParser.serialize", () => {
  it("serializes a valid HTTP_REQUEST", () => {
    const msg: HttpRequestMessage = {
      type: "HTTP_REQUEST",
      streamId: randomUUID(),
      method: "GET",
      path: "/hello",
      headers: { host: "a.example.com", accept: ["text/html", "application/json"] },
      query: "a=1&b=2",
    };
    expect(JSON.parse(parser.serialize(msg))).toEqual(msg);
  });

  it("refuses to serialize invalid messages", () => {
    const bogus = { type: "HTTP_RESPONSE", streamId: randomUUID(), status: 9999, headers: {} };
    expect(() => parser.serialize(bogus as never)).toThrowError(ProtocolError);
  });
});
