/**
 * pi-harness scan — scan staged/unpushed content for secrets.
 *
 * Usage:
 *   pi-harness scan --staged
 *   pi-harness scan --push
 *   pi-harness scan --file <path>
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadCliConfig } from "../config/cli-trust.js";
import {
  scanDiff,
  scanContent,
  getStagedDiff,
  getUnpushedDiff,
  formatFindingsBlock,
  redactSecrets,
} from "../secret-scan/index.js";

export interface ScanCliOptions {
  staged: boolean;
  push: boolean;
  file?: string;
  dir: string;
}

function parseArgs(args: string[]): ScanCliOptions {
  const options: ScanCliOptions = {
    staged: false,
    push: false,
    dir: process.cwd(),
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--staged") options.staged = true;
    else if (arg === "--push") options.push = true;
    else if (arg === "--file" || arg === "-f") options.file = resolve(args[++i] ?? "");
    else if (arg === "--dir" || arg === "-d") options.dir = resolve(args[++i] ?? process.cwd());
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    }
  }

  if (!options.staged && !options.push && !options.file) {
    options.staged = true;
  }

  return options;
}

function printHelp(): void {
  console.log(`
pi-harness scan - Scan for secrets (hard gate)

Usage:
  pi-harness scan --staged          Scan staged git diff (default)
  pi-harness scan --push            Scan commits not on upstream
  pi-harness scan --file <path>     Scan a single file
  pi-harness scan --dir <path>      Working directory (default: cwd)

Exit codes:
  0  clean
  1  findings (or scan error)

Findings print file, line, and rule id only — never secret values.
`);
}

export async function scanCli(args: string[]): Promise<number> {
  const options = parseArgs(args);
  const { config, trusted, ignored } = loadCliConfig(options.dir);
  if (!trusted && ignored.length > 0) {
    console.error(
      `pi-harness: this project is not trusted, so harness.json settings that would weaken the gates were ignored: ${ignored.join(", ")}. Trust the project to apply them.`
    );
  }

  const mode = config.secretScan?.scanner ?? "auto";
  const allowlist = config.secretScan?.allowlist;
  const opts = allowlist ? { allowlist } : undefined;

  const previousCwd = process.cwd();
  process.chdir(options.dir);

  try {
    if (options.file) {
      if (!existsSync(options.file)) {
        console.error(redactSecrets(`File not found: ${options.file}`));
        return 1;
      }
      const content = readFileSync(options.file, "utf-8");
      const { findings, scanner } = await scanContent(options.file, content, mode, opts);
      if (findings.length > 0) {
        console.error(redactSecrets(formatFindingsBlock(findings, `file ${options.file}`)));
        console.error(`(scanner: ${scanner})`);
        return 1;
      }
      console.log(`clean (scanner: ${scanner})`);
      return 0;
    }

    const diff = options.push ? getUnpushedDiff(options.dir) : getStagedDiff(options.dir);
    if (!diff.trim()) {
      console.log("clean (empty diff)");
      return 0;
    }

    const { findings, scanner } = await scanDiff(diff, mode, opts);
    if (findings.length > 0) {
      const ctx = options.push ? "push (unpushed commits)" : "commit (staged diff)";
      console.error(redactSecrets(formatFindingsBlock(findings, ctx)));
      console.error(`(scanner: ${scanner})`);
      return 1;
    }
    console.log(`clean (scanner: ${scanner})`);
    return 0;
  } catch (err) {
    console.error(redactSecrets(`scan error: ${err instanceof Error ? err.message : String(err)}`));
    return 1;
  } finally {
    process.chdir(previousCwd);
  }
}

export async function runScan(args: string[]): Promise<void> {
  process.exit(await scanCli(args));
}

export function run(args: string[]): void {
  void runScan(args);
}
