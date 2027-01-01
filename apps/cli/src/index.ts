import { chmodSync, mkdirSync } from "node:fs";
import module from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

const major = Number.parseInt(process.versions.node, 10);
if (major < 22) {
  console.error(`wishtunnel needs Node.js 22 or newer, this is ${process.versions.node}.`);
  process.exit(1);
}

// Must run before the rest of the program loads, hence the dynamic import. Kept
// in the user's own directory: a cache of executable code in a shared temp
// directory could be planted by another user.
const directory = join(homedir(), ".wishtunnel");
try {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  module.enableCompileCache?.(join(directory, "cache"));
} catch {
  // No writable home directory: start a little slower, without the cache.
}

await import("./main");
