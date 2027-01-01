import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { encodeDataFrame } from "@wishtunnel/protocol";
import { STREAM_WINDOW_BYTES } from "@wishtunnel/utils";
import { DOMAIN, makeClient, portOf, startLocal, startServer, visit } from "./helpers";

const MB = 1024 * 1024;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(
  handler: http.RequestListener = (_req, res) => void res.end("ok"),
  config: Parameters<typeof startServer>[0] = {},
) {
  const { server, port } = await startServer({ shutdownGraceMs: 100, ...config });
  cleanups.push(() => server.close());
  const local = await startLocal(handler);
  cleanups.push(() => {
    local.server.closeAllConnections();
    local.server.close();
  });
  const connect = async (subdomain: string) => {
    const made = makeClient(port, { localPort: local.port, subdomain });
    cleanups.push(() => made.client.stop());
    const connected = made.next("connected");
    made.client.start();
    await connected;
    return made;
  };
  return { server, port, local, connect };
}

function echoSockets(local: http.Server): WebSocketServer {
  const wss = new WebSocketServer({ server: local });
  wss.on("connection", (ws, req) => {
    ws.send(JSON.stringify({ url: req.url, host: req.headers["x-forwarded-host"] }));
    ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
  });
  cleanups.push(() => wss.close());
  return wss;
}

const openSocket = (port: number, subdomain: string, path = "/"): WebSocket =>
  new WebSocket(`ws://127.0.0.1:${port}${path}`, ["chat"], {
    headers: { host: `${subdomain}.${DOMAIN}` },
  });

/** A CLI from before 1.1: no capabilities, JSON chunks only. */
async function connectLegacy(
  port: number,
  subdomain: string,
  onMessage: (message: Record<string, unknown>, ws: WebSocket) => void,
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/_tunnel`);
  cleanups.push(() => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "HELLO", version: "1.0.0", os: "linux", protocol: "http" }));
  ws.send(JSON.stringify({ type: "REGISTER", subdomain }));
  const [first] = (await once(ws, "message")) as [Buffer];
  expect(JSON.parse(first.toString())).not.toHaveProperty("capabilities");
  ws.on("message", (data: Buffer, isBinary) => {
    expect(isBinary).toBe(false);
    onMessage(JSON.parse(data.toString()) as Record<string, unknown>, ws);
  });
  return ws;
}

describe("WebSocket passthrough", () => {
  it("carries text and binary messages both ways", async () => {
    const { port, local, connect } = await setup();
    echoSockets(local.server);
    const { events, client } = await connect("sockets");
    client.on("request", (entry) => events.push(["request", entry.path, entry.status]));

    const ws = openSocket(port, "sockets", "/live?room=1");
    const [hello] = (await once(ws, "message")) as [Buffer];
    expect(JSON.parse(hello.toString())).toEqual({
      url: "/live?room=1",
      host: `sockets.${DOMAIN}`,
    });
    expect(ws.protocol).toBe("chat");

    ws.send("salom");
    expect(String((await once(ws, "message"))[0])).toBe("salom");

    const big = randomBytes(5 * MB);
    ws.send(big);
    const [echoed] = (await once(ws, "message")) as [Buffer];
    expect(echoed.equals(big)).toBe(true);
    expect(events).toContainEqual(["request", "/live?room=1", 101]);

    ws.close(4001, "bye");
    const [code] = (await once(ws, "close")) as [number];
    expect(code).toBe(4001);
  });

  it("closes the app's side when the visitor leaves, and the other way round", async () => {
    const { server, port, local, connect } = await setup();
    const wss = echoSockets(local.server);
    await connect("closing");

    const leaving = openSocket(port, "closing");
    await once(leaving, "message");
    const [appSide] = wss.clients;
    leaving.terminate();
    await once(appSide as WebSocket, "close");

    const staying = openSocket(port, "closing");
    await once(staying, "message");
    for (const socket of wss.clients) socket.close(4002, "app says bye");
    const [code] = (await once(staying, "close")) as [number];
    expect(code).toBe(4002);

    await expect.poll(() => server.manager.all()[0]?.responses.size).toBe(0);
    expect(server.manager.all()[0]?.upgraded.size).toBe(0);
  });

  it("passes on the app's refusal", async () => {
    const { port, connect } = await setup((_req, res) => {
      res.writeHead(403).end("not here");
    });
    await connect("refusing");
    const ws = openSocket(port, "refusing");
    const [, res] = (await once(ws, "unexpected-response")) as [unknown, http.IncomingMessage];
    expect(res.statusCode).toBe(403);
    ws.on("error", () => {});
    ws.terminate();
  });

  it.each([
    ["ghost", 404],
    ["downapp", 502],
  ])("answers %s with %i", async (subdomain, status) => {
    const { port, local, connect } = await setup();
    await connect("downapp");
    await new Promise((resolve) => local.server.close(resolve));
    const ws = openSocket(port, subdomain);
    ws.on("error", () => {});
    const [, res] = (await once(ws, "unexpected-response")) as [unknown, http.IncomingMessage];
    expect(res.statusCode).toBe(status);
    ws.terminate();
  });

  it("limits how fast one tunnel can be asked for upgrades", async () => {
    const { port, local, connect } = await setup(undefined, {
      rateLimitMax: 2,
      rateLimitWindowMs: 60_000,
    });
    echoSockets(local.server);
    await connect("limited");
    for (let i = 0; i < 2; i++) {
      const ok = openSocket(port, "limited");
      await once(ok, "message");
      ok.terminate();
    }
    const ws = openSocket(port, "limited");
    ws.on("error", () => {});
    const [, res] = (await once(ws, "unexpected-response")) as [unknown, http.IncomingMessage];
    expect(res.statusCode).toBe(429);
    ws.terminate();
  });

  it("does not hold up a server restart", async () => {
    const { server, port, local, connect } = await setup(undefined, { shutdownGraceMs: 10_000 });
    echoSockets(local.server);
    await connect("restart");
    const ws = openSocket(port, "restart");
    ws.on("error", () => {});
    await once(ws, "message");
    const startedAt = Date.now();
    await server.close();
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });
});

describe("flow control", () => {
  it("bounds what a reader that takes nothing can make the server buffer", async () => {
    const block = Buffer.alloc(64 * 1024, 1);
    const { server, port, connect } = await setup((req, res) => {
      if (req.url !== "/endless") return void res.end("ok");
      const fill = (): void => {
        while (!res.destroyed && res.write(block));
      };
      res.on("drain", fill);
      fill();
    });
    await connect("bounded");

    const stuck = net.connect(port, "127.0.0.1");
    stuck.pause();
    stuck.write(`GET /endless HTTP/1.1\r\nhost: bounded.${DOMAIN}\r\n\r\n`);
    await sleep(1_500);
    const mux = server.manager.all()[0]?.responses;
    const [id = ""] = mux?.ids() ?? [];
    const buffered = mux?.get(id)?.writableLength ?? 0;
    expect(buffered).toBeGreaterThan(0);
    expect(buffered).toBeLessThanOrEqual(STREAM_WINDOW_BYTES + MB);

    // Everyone else on the tunnel is unaffected.
    expect((await visit(port, "bounded", "/")).body).toBe("ok");
    stuck.destroy();
    await expect.poll(() => mux?.size).toBe(0);
  });

  it("moves bodies far larger than the window intact, both ways", async () => {
    const { port, connect } = await setup((req, res) => void req.pipe(res));
    await connect("transfer");
    const body = randomBytes(20 * MB);
    const received = createHash("sha256");
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: "POST", headers: { host: `transfer.${DOMAIN}` } },
        (res) => {
          res.on("data", (chunk: Buffer) => received.update(chunk));
          res.on("end", resolve);
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(body);
    });
    expect(received.digest("hex")).toBe(createHash("sha256").update(body).digest("hex"));
  });

  it("does not wedge when the app answers without reading the upload", async () => {
    const { port, connect } = await setup((_req, res) => void res.writeHead(401).end("no"));
    await connect("unread");
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    cleanups.push(() => agent.destroy());
    const post = (size: number): Promise<number | undefined> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            agent,
            method: "POST",
            headers: { host: `unread.${DOMAIN}`, "content-length": size },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", reject);
        req.end(Buffer.alloc(size));
      });
    expect(await post(10 * MB)).toBe(401);
    expect(await post(10)).toBe(401);
  });

  it("drops a CLI stream that ignores its window", async () => {
    const { server, port } = await setup();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/_tunnel`);
    cleanups.push(() => ws.terminate());
    await once(ws, "open");
    const hello = { type: "HELLO", version: "1.1.0", os: "x", protocol: "http" };
    ws.send(JSON.stringify({ ...hello, capabilities: ["streams", "from-the-future"] }));
    ws.send(JSON.stringify({ type: "REGISTER", subdomain: "flooder" }));
    const [reply] = (await once(ws, "message")) as [Buffer];
    expect(JSON.parse(reply.toString())).toMatchObject({ capabilities: ["streams"] });

    const stuck = net.connect(port, "127.0.0.1");
    stuck.pause();
    stuck.on("error", () => {});
    stuck.write(`GET / HTTP/1.1\r\nhost: flooder.${DOMAIN}\r\n\r\n`);
    const [request] = (await once(ws, "message")) as [Buffer];
    const { streamId } = JSON.parse(request.toString()) as { streamId: string };
    ws.send(JSON.stringify({ type: "HTTP_RESPONSE", streamId, status: 200, headers: {} }));
    const frame = encodeDataFrame(streamId, Buffer.alloc(64 * 1024));
    for (let sent = 0; sent < 32 * MB; sent += frame.length) ws.send(frame);

    await expect.poll(() => server.manager.all()[0]?.responses.size).toBe(0);
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });
});

describe("hostile peers", () => {
  const exchange = (port: number, text: string): Promise<string> =>
    new Promise((resolve) => {
      let reply = "";
      const socket = net.connect(port, "127.0.0.1", () => socket.write(text));
      socket.on("data", (chunk) => (reply += chunk));
      socket.on("error", () => {});
      socket.on("close", () => resolve(reply));
      setTimeout(() => socket.destroy(), 400);
    });

  it.each(["DELETE", "POST", "GET", "OPTIONS"])(
    "cannot slip a second request to the app inside a chunked %s body",
    async (method) => {
      const seen: string[] = [];
      const { port, connect } = await setup((req, res) => {
        seen.push(`${req.method} ${req.url}`);
        req.resume();
        req.on("end", () => res.end("ok"));
      });
      await connect("smuggle");
      const inner = "GET /admin HTTP/1.1\r\nhost: localhost\r\n\r\n";
      const host = `host: smuggle.${DOMAIN}\r\n`;
      const body = `${inner.length.toString(16)}\r\n${inner}\r\n0\r\n\r\n`;
      await exchange(
        port,
        `${method} /x HTTP/1.1\r\n${host}transfer-encoding: chunked\r\n\r\n${body}`,
      );
      expect(seen).toEqual([`${method} /x`]);
    },
  );

  it("survives an upgrade pipelined behind another request", async () => {
    const { port, connect } = await setup((_req, res) => void setTimeout(() => res.end("ok"), 50));
    await connect("pipeline");
    const host = `host: pipeline.${DOMAIN}\r\n`;
    await exchange(
      port,
      `GET / HTTP/1.1\r\n${host}\r\nGET / HTTP/1.1\r\n${host}connection: upgrade\r\nupgrade: websocket\r\n\r\n`,
    );
    expect((await visit(port, "pipeline", "/")).body).toBe("ok");
  });

  it("counts empty frames against the window", async () => {
    const { server, port } = await setup();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/_tunnel`);
    cleanups.push(() => ws.terminate());
    await once(ws, "open");
    const hello = { type: "HELLO", version: "1.1.0", os: "x", protocol: "http" };
    ws.send(JSON.stringify({ ...hello, capabilities: ["streams"] }));
    ws.send(JSON.stringify({ type: "REGISTER", subdomain: "empties" }));
    await once(ws, "message");
    const stuck = net.connect(port, "127.0.0.1");
    stuck.pause();
    stuck.on("error", () => {});
    stuck.write(`GET / HTTP/1.1\r\nhost: empties.${DOMAIN}\r\n\r\n`);
    const [request] = (await once(ws, "message")) as [Buffer];
    const { streamId } = JSON.parse(request.toString()) as { streamId: string };
    ws.send(JSON.stringify({ type: "HTTP_RESPONSE", streamId, status: 200, headers: {} }));
    // Fill the kernel's socket buffers first, so that later writes stay queued.
    const full = encodeDataFrame(streamId, Buffer.alloc(64 * 1024));
    const mux = server.manager.all()[0]?.responses;
    for (let i = 0; i < 200 && !(mux?.get(streamId)?.writableLength ?? 0); i++) {
      ws.send(full);
      await sleep(5);
    }
    const empty = encodeDataFrame(streamId, Buffer.alloc(0));
    for (let i = 0; i < 20_000; i++) ws.send(empty);
    await expect.poll(() => mux?.size).toBe(0);
  });

  it("tells the app to stop when the visitor stopped reading long ago", async () => {
    let closed = false;
    const { port, connect } = await setup(
      (_req, res) => {
        const fill = (): void => {
          while (!res.destroyed && res.write(Buffer.alloc(64 * 1024)));
        };
        res.on("drain", fill);
        res.on("close", () => (closed = true));
        fill();
      },
      { streamIdleTimeoutMs: 300 },
    );
    await connect("abandoned");
    const stuck = net.connect(port, "127.0.0.1");
    cleanups.push(() => stuck.destroy());
    stuck.pause();
    stuck.on("error", () => {});
    stuck.write(`GET / HTTP/1.1\r\nhost: abandoned.${DOMAIN}\r\n\r\n`);
    await expect.poll(() => closed, { timeout: 5_000 }).toBe(true);
  });
});

describe("peers from before 1.1", () => {
  it("serves an old CLI with JSON chunks and refuses upgrades politely", async () => {
    const { port } = await setup();
    const bodies: string[] = [];
    await connectLegacy(port, "oldcli", (message, ws) => {
      const { type, streamId } = message;
      if (type === "DATA_CHUNK") bodies.push(Buffer.from(String(message.chunk), "base64").toString());
      if (type !== "STREAM_END") return;
      ws.send(JSON.stringify({ type: "HTTP_RESPONSE", streamId, status: 200, headers: {} }));
      const chunk = Buffer.from("old but fine").toString("base64");
      ws.send(JSON.stringify({ type: "DATA_CHUNK", streamId, chunk }));
      ws.send(JSON.stringify({ type: "STREAM_END", streamId, error: false }));
    });
    const response = await visit(port, "oldcli", "/", { method: "POST", body: "question" });
    expect(response.body).toBe("old but fine");
    expect(bodies.join("")).toBe("question");

    const upgrade = openSocket(port, "oldcli");
    upgrade.on("error", () => {});
    const [, res] = (await once(upgrade, "unexpected-response")) as [unknown, http.IncomingMessage];
    expect(res.statusCode).toBe(501);
    upgrade.terminate();
  });

  it("talks JSON to a server that announces nothing", async () => {
    const seen: string[] = [];
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    cleanups.push(() => wss.close());
    await once(wss, "listening");
    const local = await startLocal((_req, res) => void res.end("hello"));
    cleanups.push(() => local.server.close());
    const streamId = "11111111-2222-4333-8444-555555555555";
    const finished = new Promise<void>((resolve) => {
      wss.on("connection", (ws) => {
        ws.on("message", (data: Buffer, isBinary) => {
          expect(isBinary).toBe(false);
          const message = JSON.parse(data.toString()) as { type: string };
          seen.push(message.type);
          if (message.type === "REGISTER") {
            const url = "http://old.test";
            ws.send(
              JSON.stringify({ type: "REGISTER_SUCCESS", tunnelId: streamId, subdomain: "old", url }),
            );
            ws.send(
              JSON.stringify({
                type: "HTTP_REQUEST",
                streamId,
                method: "GET",
                path: "/",
                query: "",
                headers: {},
              }),
            );
          }
          if (message.type === "STREAM_END") resolve();
        });
      });
    });
    const { client } = makeClient(portOf(wss), { localPort: local.port });
    cleanups.push(() => client.stop());
    client.start();
    await finished;
    expect(seen).toEqual(["HELLO", "REGISTER", "HTTP_RESPONSE", "DATA_CHUNK", "STREAM_END"]);
  });
});
