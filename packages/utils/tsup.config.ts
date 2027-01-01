import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/streams.ts"],
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "es2023",
  platform: "node",
});
