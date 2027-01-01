import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "es2023",
  platform: "node",
  bundle: true,
  splitting: false,
  // Internal workspace packages are bundled into dist so the server runs
  // standalone (Docker, Coolify, npm -g) without @wishtunnel/* on disk.
  // Their own runtime deps (zod, pino) must therefore be real dependencies
  // of this package — see package.json.
  noExternal: ["@wishtunnel/protocol", "@wishtunnel/types", "@wishtunnel/utils"],
  external: ["fastify", "ws", "zod", "@fastify/rate-limit", "@fastify/proxy-addr", "pino", "pino-pretty"],
});
