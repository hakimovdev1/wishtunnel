import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { createLogger, type Logger } from "@wishtunnel/utils";
import { loadConfig, type ServerConfig } from "./config";
import { ConnectionManager } from "./connection-manager";
import { LOGIN_PATH, LoginService, handleLoginRequest } from "./login";
import { handleProxyRequest } from "./proxy";
import { Revocations } from "./revocations";
import { extractSubdomain, isValidSubdomain } from "./subdomains";
import { TunnelGateway } from "./ws-handler";

export interface WishtunnelServer {
  fastify: FastifyInstance;
  manager: ConnectionManager;
  gateway: TunnelGateway;
  config: ServerConfig;
  log: Logger;
  /** Bind and start serving. Resolves with the listen address. */
  listen(): Promise<string>;
  /** Graceful shutdown per the platform contract. */
  close(): Promise<void>;
}

export async function buildServer(
  overrides: Partial<ServerConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<WishtunnelServer> {
  const config = loadConfig(env, overrides);
  const log = createLogger("wishtunnel-server", { domain: config.domain });
  log.level = config.logLevel;

  const manager = new ConnectionManager(log, config.reconnectGraceMs);
  const revocations = new Revocations(config.revocationsFile);
  try {
    revocations.checkWritable();
  } catch (err) {
    // Tunnels work without it, so do not take the whole service down.
    log.error({ err }, "REVOCATIONS_FILE cannot be written: /logout in the bot will fail");
  }
  const gateway = new TunnelGateway({ config, manager, revocations, log });

  const login = new LoginService(config, revocations, (account) => gateway.signOut(account), log);

  let shuttingDown = false;

  /** Sign-in lives on the server's own hostname, never on a tunnel's. */
  const isLoginRequest = (request: FastifyRequest): boolean => {
    const path = request.url.split("?", 1)[0] ?? "";
    if (path !== LOGIN_PATH && !path.startsWith(`${LOGIN_PATH}/`)) return false;
    const label = extractSubdomain(request.headers.host, config.domain);
    return label === null || !isValidSubdomain(label);
  };

  const fastify = Fastify({
    logger: false,
    // We stream bodies through the tunnel ourselves; never buffer or parse.
    bodyLimit: config.maxBodyBytes,
    // Empty means "trust nobody": use the socket's own address.
    trustProxy: config.trustProxy.trim() || false,
    return503OnClosing: true,
  });

  // Replace every body parser with a pass-through so request.raw stays
  // untouched and can be pumped through the tunnel as it arrives.
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser("*", (_request, _payload, done) => {
    done(null, undefined);
  });

  await fastify.register(rateLimit, {
    global: true,
    max: config.rateLimitMax,
    timeWindow: config.rateLimitWindowMs,
    // Rate-limit per tunnel: one hot tunnel must not starve its neighbors.
    // Sign-in is shared by everyone, so there it is per visitor.
    // Keyed by the parsed name: "Host" spelled another way is the same tunnel.
    keyGenerator: (request) => {
      if (isLoginRequest(request)) return `login:${request.ip}`;
      const label = extractSubdomain(request.headers.host, config.domain);
      return label === null ? `ip:${request.ip}` : `tunnel:${label}`;
    },
  });

  fastify.addHook("onRequest", async (request, reply) => {
    if (shuttingDown) {
      await reply
        .status(503)
        .header("content-type", "application/json; charset=utf-8")
        .send(JSON.stringify({ error: "Server is shutting down" }));
    }
  });

  const proxyDeps = {
    config,
    manager,
    log,
    isShuttingDown: () => shuttingDown,
  };

  const handle = (request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    isLoginRequest(request)
      ? handleLoginRequest(request, reply, login)
      : handleProxyRequest(request, reply, proxyDeps);
  fastify.all("/", handle);
  fastify.all("/*", handle);

  const listen = async (): Promise<string> => {
    const address = await fastify.listen({ port: config.port, host: config.host });
    gateway.attach(fastify.server);
    if (!config.jwtSecret) {
      log.warn("JWT_SECRET is not set: anyone who can reach this server can open a tunnel");
    }
    log.info({ address }, "wishtunnel server listening");
    return address;
  };

  const close = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("graceful shutdown: draining active streams");

    // 1 & 2. New tunnels refused, new HTTP requests get 503 (hook above).
    gateway.stopAccepting();

    // 3. Give in-flight streams up to SHUTDOWN_GRACE_MS to complete.
    const deadline = Date.now() + config.shutdownGraceMs;
    while (manager.activeStreamCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (manager.activeStreamCount > 0) {
      log.warn(
        { remaining: manager.activeStreamCount },
        "shutdown grace elapsed with streams still active",
      );
    }

    // 4. Tell every CLI we are going away, then close sockets.
    await gateway.shutdown("server shutting down");

    // 5. Close Fastify.
    await fastify.close();
    manager.clear();
    log.info("shutdown complete");
  };

  return { fastify, manager, gateway, config, log, listen, close };
}
