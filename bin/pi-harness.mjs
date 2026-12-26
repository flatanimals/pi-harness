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

const args = process.argv.slice(2);
const command = args[0];

if (command === "scan") {
  args.shift();
  const scanModule = jiti(join(__dirname, "..", "src", "cli", "scan.ts"));
  scanModule.run(args);
} else if (command === "eval") {
  args.shift();
  const evalModule = jiti(join(__dirname, "..", "src", "cli", "eval.ts"));
  evalModule.run(args);
} else if (command === "run") {
  args.shift();
  const runModule = jiti(join(__dirname, "..", "src", "cli", "run.ts"));
  runModule.run(args);
} else if (command === "init" || !command || command.startsWith("-")) {
  if (command === "init") {
    args.shift();
  }
  const initModule = jiti(join(__dirname, "..", "src", "cli", "init.ts"));
  initModule.run(args);
} else {
  console.error(`Unknown command: ${command}`);
  console.error("Usage: npx --yes --package github:flatanimals/pi-harness pi-harness <init|scan|eval|run> [options]");
  process.exit(1);
}
