import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/client.ts"],
  format: ["esm"],
  // Declarations inline the internal packages too: nothing is installed
  // alongside the CLI, so published types must not point at other packages.
  dts: { resolve: [/^@wishtunnel\//] },
  sourcemap: false,
  clean: true,
  target: "es2023",
  platform: "node",
  // Everything is bundled: a global install is a single package, and start-up
  // reads a few files instead of hundreds. Commands stay separate chunks.
  noExternal: [/.*/],
  splitting: true,
  minifySyntax: true,
  banner: {
    // Bundled CommonJS dependencies still call require() for Node built-ins.
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __createRequire } from "node:module";',
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
});
