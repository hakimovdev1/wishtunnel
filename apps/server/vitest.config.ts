import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@wishtunnel/protocol": path.resolve(__dirname, "../../packages/protocol/src/index.ts"),
      "@wishtunnel/utils/streams": path.resolve(
        __dirname,
        "../../packages/utils/src/streams.ts",
      ),
      "@wishtunnel/utils": path.resolve(__dirname, "../../packages/utils/src/index.ts"),
      "@wishtunnel/types": path.resolve(__dirname, "../../packages/types/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
