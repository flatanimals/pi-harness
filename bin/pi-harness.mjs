#!/usr/bin/env node
/**
 * pi-harness CLI entry point
 *
 * Uses jiti to run the TypeScript source directly, supporting Node 20+.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  fsCache: false,
});

const initModule = jiti(join(__dirname, "..", "src", "cli", "init.ts"));

const args = process.argv.slice(2);
if (args[0] === "init" || !args[0] || args[0].startsWith("-")) {
  if (args[0] === "init") {
    args.shift();
  }
  initModule.run(args);
} else {
  console.error(`Unknown command: ${args[0]}`);
  console.error("Usage: npx pi-harness init [options]");
  process.exit(1);
}
