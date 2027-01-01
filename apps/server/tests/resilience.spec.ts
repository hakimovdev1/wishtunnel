import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DOMAIN,
  makeClient,
  signToken,
  startFlakyLink,
  startLocal,
  startServer,
  visit,
} from "./helpers";

const SECRET = "resilience-secret-16-chars";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(
  handler: http.RequestListener = (_req, res) => void res.end("ok"),
  config: Parameters<typeof startServer>[0] = {},
  host?: string,
) {
  const { server, port } = await startServer({ shutdownGraceMs: 100, ...config });
  cleanups.push(() => server.close());
  const local = await startLocal(handler, host);
  cleanups.push(() => {
    local.server.closeAllConnections();
    local.server.close();
  });
  const connect = async (
    options: Partial<Parameters<typeof makeClient>[1]> = {},
    via = port,
  ): Promise<ReturnType<typeof makeClient> & { url: string }> => {
    const made = makeClient(via, { localPort: local.port, ...options });
    cleanups.push(() => made.client.stop());
    const connected = made.next("connected");
    made.client.start();
    return { ...made, url: (await connected).url };
  };
  return { server, port, local, connect };
}

describe("dropped connections", () => {
  it.each([["myshop"], [undefined]])(
    "keeps the same URL while the server still sees the old socket (name: %s)",
    async (subdomain) => {
      const { port, server, connect } = await setup();
      const link = await startFlakyLink(port);
      cleanups.push(link.close);
      const { next, url, events } = await connect({ subdomain }, link.port);

      const reconnected = next("connected");
      link.cut();
      expect((await reconnected).url).toBe(url);
      expect(events.at(-1)?.[2]).toBe(true);
      expect(events.filter(([name]) => name === "error")).toEqual([]);
      expect(server.manager.tunnelCount).toBe(1);

      const name = new URL(url).hostname.split(".")[0] as string;
      expect((await visit(port, name, "/")).body).toBe("ok");
    },
  );

  it("does not hand a live tunnel to another account that knows its id", async () => {
    const { port, server, connect } = await setup(undefined, { jwtSecret: SECRET });
    const victim = await connect({
      subdomain: "victim",
      token: signToken(SECRET, { sub: "tg:1" }),
    });
    const [tunnel] = server.manager.all();

    const thief = makeClient(port, { localPort: 1, token: signToken(SECRET, { sub: "tg:2" }) });
    cleanups.push(() => thief.client.stop());
    Object.assign(thief.client, { tunnelId: tunnel?.tunnelId });
    const connected = thief.next("connected");
    thief.client.start();

    expect((await connected).url).not.toBe(victim.url);
    expect((await visit(port, "victim", "/")).body).toBe("ok");
    expect(server.manager.tunnelCount).toBe(2);
  });

  it("keeps a reservation when another account presents its id", async () => {
    const { port, server, connect } = await setup(undefined, { jwtSecret: SECRET });
    const link = await startFlakyLink(port);
    const token = signToken(SECRET, { sub: "tg:1" });
    const victim = await connect({ subdomain: "reserved-name", token }, link.port);
    const id = server.manager.all()[0]?.tunnelId as string;
    link.close();
    void victim.client.stop();
    await expect.poll(() => server.manager.hasReservation(id)).toBe(true);

    const thief = makeClient(port, { localPort: 1, token: signToken(SECRET, { sub: "tg:2" }) });
    cleanups.push(() => thief.client.stop());
    Object.assign(thief.client, { tunnelId: id });
    const connected = thief.next("connected");
    thief.client.start();
    expect((await connected).subdomain).not.toBe("reserved-name");
    expect(server.manager.hasReservation(id)).toBe(true);
  });

  it("gives a crashed CLI's name back to the same account only", async () => {
    const { port, connect } = await setup(undefined, { jwtSecret: SECRET });
    const link = await startFlakyLink(port);
    const token = signToken(SECRET, { sub: "tg:1" });
    const first = await connect({ subdomain: "crashy", token }, link.port);
    link.close();
    void first.client.stop();
    await expect.poll(async () => (await visit(port, "crashy", "/")).status).toBe(404);

    const other = makeClient(port, {
      localPort: 1,
      subdomain: "crashy",
      token: signToken(SECRET, { sub: "tg:2" }),
    });
    const refused = other.next("error");
    other.client.start();
    expect((await refused).message).toContain("recently disconnected");

    const again = await connect({ subdomain: "crashy", token });
    expect(again.url).toBe(`http://crashy.${DOMAIN}`);
  });

  it("gets its assigned name back after the server restarts", async () => {
    const { server, port, connect } = await setup();
    const { url, next } = await connect();
    const reconnected = next("connected");
    await server.close();
    const restarted = await startServer({ port, shutdownGraceMs: 100 });
    cleanups.push(() => restarted.server.close());
    expect((await reconnected).url).toBe(url);
  });

  it("says why it cannot connect", async () => {
    const { client, events } = makeClient(1, { localPort: 1 });
    cleanups.push(() => client.stop());
    client.start();
    await expect
      .poll(() => events.find(([name]) => name === "reconnecting")?.[3])
      .toContain("refused the connection");
  });
});

describe("slow and quiet traffic", () => {
  it("keeps a quiet event stream open past the idle limit", async () => {
    const { port, connect } = await setup(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: 1\n\n");
        setTimeout(() => res.end("data: 2\n\n"), 700);
      },
      { streamIdleTimeoutMs: 200 },
    );
    await connect({ subdomain: "events" });
    expect((await visit(port, "events", "/")).body).toBe("data: 1\n\ndata: 2\n\n");
  });

  it("does not count upload time against the response timeout", async () => {
    const { port, connect } = await setup(
      (req, res) => {
        req.resume();
        req.on("end", () => res.end("uploaded"));
      },
      { requestTimeoutMs: 300 },
    );
    await connect({ subdomain: "upload" });
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: "POST", headers: { host: `upload.${DOMAIN}` } },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => resolve(text));
        },
      );
      req.on("error", reject);
      req.write("first half, ");
      setTimeout(() => req.end("second half"), 800);
    });
    expect(body).toBe("uploaded");
  });

  it("gives up on an upload that stops moving", async () => {
    const { port, connect } = await setup((req) => void req.resume(), {
      streamIdleTimeoutMs: 300,
    });
    await connect({ subdomain: "halfway" });
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: "POST", headers: { host: `halfway.${DOMAIN}` } },
        (res) => {
          resolve(res.statusCode);
          req.destroy();
        },
      );
      req.on("error", reject);
      req.write("half of it");
    });
    expect(status).toBe(408);
  });

  it("still times out when the local app never answers", async () => {
    const { port, connect } = await setup(() => {}, { requestTimeoutMs: 200 });
    await connect({ subdomain: "hangs" });
    expect((await visit(port, "hangs", "/")).status).toBe(504);
  });
});

describe("local app", () => {
  it("rewrites redirects that point at the developer's machine", async () => {
    const { port, connect } = await setup((req, res) => {
      res.writeHead(302, { location: `http://${req.headers.host}/next?a=1` }).end();
    });
    await connect({ subdomain: "redirect" });
    const { headers } = await visit(port, "redirect", "/");
    expect(headers.location).toBe(`http://redirect.${DOMAIN}/next?a=1`);
  });

  it("finds an app that listens on IPv6 localhost only", async () => {
    const { port, connect } = await setup(undefined, {}, "::1");
    const { client } = await connect({ subdomain: "ipv6only" });
    await expect.poll(() => client.localTarget).toContain("[::1]");
    expect((await visit(port, "ipv6only", "/")).body).toBe("ok");
  });

  it("reports a missing app, then notices it starting", async () => {
    const { port, local, connect } = await setup();
    await new Promise((resolve) => local.server.close(resolve));
    const { events } = await connect({ subdomain: "latecomer" });
    await expect.poll(() => events.find(([name]) => name === "local")?.[1]).toBe(false);

    local.server.listen(local.port, "127.0.0.1");
    await expect
      .poll(() => events.filter(([name]) => name === "local").at(-1)?.[1], { timeout: 5_000 })
      .toBe(true);
    expect((await visit(port, "latecomer", "/")).body).toBe("ok");
  });

  it("survives the app closing idle keep-alive connections", async () => {
    const { port, local, connect } = await setup();
    await connect({ subdomain: "stale" });
    for (let i = 0; i < 5; i++) {
      expect((await visit(port, "stale", "/")).status).toBe(200);
      local.server.closeIdleConnections();
    }
  });

  it("passes the visitor's address from a trusted proxy, and only from one", async () => {
    const handler: http.RequestListener = (req, res) =>
      void res.end(String(req.headers["x-forwarded-for"]));
    const headers = { "x-forwarded-for": "6.6.6.6, 203.0.113.7" };

    const trusting = await setup(handler);
    await trusting.connect({ subdomain: "client" });
    expect((await visit(trusting.port, "client", "/", { headers })).body).toBe("203.0.113.7");

    const direct = await setup(handler, { trustProxy: "" });
    await direct.connect({ subdomain: "client" });
    expect((await visit(direct.port, "client", "/", { headers })).body).toBe("127.0.0.1");
  });
});

describe("messages beyond the wire limits", () => {
  it("fails only the offending request", async () => {
    const { port, connect } = await setup((req, res) => {
      if (req.url === "/huge") res.setHeader("x-huge", "a".repeat(9_000));
      res.end("ok");
    });
    const { events } = await connect({ subdomain: "limits" });

    const response = await visit(port, "limits", "/huge");
    expect(response.status).toBe(502);
    expect(response.body).toContain("too large");

    const headers = { cookie: "a".repeat(9_000) };
    expect((await visit(port, "limits", "/", { headers })).status).toBe(431);

    await sleep(100);
    expect((await visit(port, "limits", "/")).body).toBe("ok");
    expect(events.filter(([name]) => name === "reconnecting")).toEqual([]);
  });
});
