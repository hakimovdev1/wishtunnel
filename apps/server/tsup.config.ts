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
  external: [
    "fastify",
    "ws",
    "zod",
    "@fastify/rate-limit",
    "@wishtunnel/protocol",
    "@wishtunnel/types",
    "@wishtunnel/utils",
    "pino",
    "pino-pretty",
  ],
});
