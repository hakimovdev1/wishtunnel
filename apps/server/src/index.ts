import { homedir } from "node:os";
import { join } from "node:path";
import { buildServer } from "./app";

export { buildServer, type WishtunnelServer } from "./app";
export {
  verifyHs256Jwt,
  millisUntilExpiry,
  type JwtClaims,
  type JwtVerifyOptions,
  type JwtVerifyResult,
} from "./auth";
export { loadConfig, type ServerConfig } from "./config";
export { ConnectionManager, type Tunnel } from "./connection-manager";
export { generateSubdomain, isValidSubdomain, extractSubdomain } from "./subdomains";
export { TunnelGateway, TUNNEL_WS_PATH, TOKEN_HELP_URL } from "./ws-handler";

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === new URL(`file://${entry}`).href || entry.endsWith("dist/index.js");
})();

async function main(): Promise<void> {
  // Only the real server gets a default file; embedders and tests choose their own.
  const revocationsFile =
    process.env.REVOCATIONS_FILE || join(homedir(), ".wishtunnel-server", "revocations.json");
  const server = await buildServer({ revocationsFile });

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    server.log.info({ signal }, "received shutdown signal");
    server
      .close()
      .then(() => process.exit(0))
      .catch((err) => {
        server.log.error({ err }, "error during shutdown");
        process.exit(1);
      });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await server.listen();
}

if (isMain) {
  main().catch((err) => {
    console.error("fatal:", err);
    process.exit(1);
  });
}
