import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  MAX_CHUNK_SIZE,
  authMessageSchema,
  dataChunkMessageSchema,
  headersSchema,
  helloMessageSchema,
  httpRequestMessageSchema,
  httpResponseMessageSchema,
  registerMessageSchema,
  registerSuccessMessageSchema,
  streamEndMessageSchema,
  tunnelProtocolSchema,
} from "../src/messages";

const streamId = randomUUID();

describe("headersSchema", () => {
  it("accepts single and multi-valued headers", () => {
    expect(
      headersSchema.safeParse({ host: "a.com", "set-cookie": ["a=1", "b=2"] }).success,
    ).toBe(true);
  });

  it("rejects non-string values", () => {
    expect(headersSchema.safeParse({ "content-length": 42 }).success).toBe(false);
    expect(headersSchema.safeParse({ nested: { evil: true } }).success).toBe(false);
  });
});

describe("tunnelProtocolSchema", () => {
  it("accepts http and tcp only", () => {
    expect(tunnelProtocolSchema.safeParse("http").success).toBe(true);
    expect(tunnelProtocolSchema.safeParse("tcp").success).toBe(true);
    expect(tunnelProtocolSchema.safeParse("udp").success).toBe(false);
  });
});

describe("helloMessageSchema", () => {
  it("bounds the version and os strings", () => {
    const base = { type: "HELLO", protocol: "http" };
    expect(helloMessageSchema.safeParse({ ...base, version: "1.0.0", os: "linux" }).success).toBe(
      true,
    );
    expect(
      helloMessageSchema.safeParse({ ...base, version: "x".repeat(33), os: "linux" }).success,
    ).toBe(false);
    expect(
      helloMessageSchema.safeParse({ ...base, version: "1.0.0", os: "x".repeat(65) }).success,
    ).toBe(false);
    expect(helloMessageSchema.safeParse({ ...base, version: "", os: "linux" }).success).toBe(
      false,
    );
  });
});

describe("authMessageSchema", () => {
  it("requires a non-empty token", () => {
    expect(authMessageSchema.safeParse({ type: "AUTH", token: "" }).success).toBe(false);
    expect(authMessageSchema.safeParse({ type: "AUTH", token: "t" }).success).toBe(true);
  });

  it("has headroom for the extended v2 JWT payload", () => {
    // Extended tokens (iss/aud/jti/scope/plan/names) are ~700 chars; the
    // 4096 cap must keep several times that much room.
    const extendedToken = "h".repeat(200) + "." + "p".repeat(1500) + "." + "s".repeat(86);
    expect(extendedToken.length).toBeLessThan(4096);
    expect(authMessageSchema.safeParse({ type: "AUTH", token: extendedToken }).success).toBe(
      true,
    );
  });
});

describe("registerMessageSchema", () => {
  it("accepts optional subdomain and tunnelId", () => {
    expect(registerMessageSchema.safeParse({ type: "REGISTER" }).success).toBe(true);
    expect(
      registerMessageSchema.safeParse({ type: "REGISTER", subdomain: "myapp" }).success,
    ).toBe(true);
    expect(
      registerMessageSchema.safeParse({ type: "REGISTER", tunnelId: randomUUID() }).success,
    ).toBe(true);
  });

  it("rejects a non-uuid tunnelId", () => {
    expect(
      registerMessageSchema.safeParse({ type: "REGISTER", tunnelId: "abc" }).success,
    ).toBe(false);
  });

  it("rejects subdomains longer than a DNS label", () => {
    expect(
      registerMessageSchema.safeParse({ type: "REGISTER", subdomain: "a".repeat(64) }).success,
    ).toBe(false);
  });
});

describe("registerSuccessMessageSchema", () => {
  it("requires a well-formed url", () => {
    const base = { type: "REGISTER_SUCCESS", tunnelId: randomUUID(), subdomain: "myapp" };
    expect(
      registerSuccessMessageSchema.safeParse({ ...base, url: "https://myapp.wt.com" }).success,
    ).toBe(true);
    expect(registerSuccessMessageSchema.safeParse({ ...base, url: "not a url" }).success).toBe(
      false,
    );
  });
});

describe("httpRequestMessageSchema", () => {
  const base = {
    type: "HTTP_REQUEST",
    streamId,
    method: "GET",
    path: "/",
    headers: {},
    query: "",
  };

  it("accepts a minimal request", () => {
    expect(httpRequestMessageSchema.safeParse(base).success).toBe(true);
  });

  it("bounds method, path and query lengths", () => {
    expect(
      httpRequestMessageSchema.safeParse({ ...base, method: "X".repeat(17) }).success,
    ).toBe(false);
    expect(
      httpRequestMessageSchema.safeParse({ ...base, path: "/" + "a".repeat(8192) }).success,
    ).toBe(false);
    expect(
      httpRequestMessageSchema.safeParse({ ...base, query: "q".repeat(8193) }).success,
    ).toBe(false);
  });
});

describe("httpResponseMessageSchema", () => {
  it("bounds the status code to valid HTTP", () => {
    const base = { type: "HTTP_RESPONSE", streamId, headers: {} };
    expect(httpResponseMessageSchema.safeParse({ ...base, status: 100 }).success).toBe(true);
    expect(httpResponseMessageSchema.safeParse({ ...base, status: 599 }).success).toBe(true);
    expect(httpResponseMessageSchema.safeParse({ ...base, status: 99 }).success).toBe(false);
    expect(httpResponseMessageSchema.safeParse({ ...base, status: 600 }).success).toBe(false);
    expect(httpResponseMessageSchema.safeParse({ ...base, status: 200.5 }).success).toBe(false);
  });
});

describe("dataChunkMessageSchema", () => {
  it("accepts a chunk at exactly MAX_CHUNK_SIZE raw bytes", () => {
    const chunk = Buffer.alloc(MAX_CHUNK_SIZE).toString("base64");
    expect(
      dataChunkMessageSchema.safeParse({ type: "DATA_CHUNK", streamId, chunk }).success,
    ).toBe(true);
  });

  it("rejects a chunk just past the encoded cap", () => {
    const cap = Math.ceil(MAX_CHUNK_SIZE / 3) * 4 + 8;
    expect(
      dataChunkMessageSchema.safeParse({
        type: "DATA_CHUNK",
        streamId,
        chunk: "A".repeat(cap + 1),
      }).success,
    ).toBe(false);
  });
});

describe("streamEndMessageSchema", () => {
  it("requires an explicit error flag", () => {
    expect(streamEndMessageSchema.safeParse({ type: "STREAM_END", streamId }).success).toBe(
      false,
    );
    expect(
      streamEndMessageSchema.safeParse({ type: "STREAM_END", streamId, error: true }).success,
    ).toBe(true);
  });
});
