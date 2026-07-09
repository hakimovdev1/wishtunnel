import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@wishtunnel/protocol": path.resolve(__dirname, "../protocol/src/index.ts"),
    },
  },
  test: {
    environment: "node",
  },
});
