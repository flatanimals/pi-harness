# pi-harness

[![CI](https://github.com/flatanimals/pi-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/flatanimals/pi-harness/actions/workflows/ci.yml)

**Website:** https://flatanimals.github.io/pi-harness/

A config-driven harness for the [Pi coding agent](https://github.com/earendil-works/pi): approval and secret-scan gates, usage metering, eval suites, contained headless runs, and stack packs for Node, Next.js, React (Vite), and Rails, with Tailwind CSS support.

pi-harness sits between Pi and your repository. You describe the project once in `harness.json`, and the harness enforces human approval for code changes, blocks writes to sensitive paths, scans for leaked credentials, runs your tests before the agent settles, and records token usage. I built it for my own work and am opening it up so others can use it and tell me what's missing.

**Status:** early (v0.4.5). I use this in my own projects. The Node and Next.js packs are in regular use, and `init` has been run end to end on fresh Node, Next.js, Vite React and Rails apps. The React pack, Tailwind overlay, eval suite, and contained-run loop are newer and have not had as much regular use yet. Expect rough edges and breaking changes before 1.0.

## Documentation

Full reference lives on the docs site. This README keeps the overview and install path.

| Page | What it covers |
|------|----------------|
| [Overview](https://flatanimals.github.io/pi-harness/) | Gates, evals, contained runs, stack packs, quickstart, [gate and session pipeline](https://flatanimals.github.io/pi-harness/index.html#pipeline) |
| [CLI](https://flatanimals.github.io/pi-harness/cli.html) | [`init`](https://flatanimals.github.io/pi-harness/cli.html#init), [`scan`](https://flatanimals.github.io/pi-harness/cli.html#scan), [`eval`](https://flatanimals.github.io/pi-harness/cli.html#eval), [`eval capture`](https://flatanimals.github.io/pi-harness/cli.html#capture), [`run`](https://flatanimals.github.io/pi-harness/cli.html#run), [`run prune`](https://flatanimals.github.io/pi-harness/cli.html#prune), [exit codes](https://flatanimals.github.io/pi-harness/cli.html#exits) |
| [Config](https://flatanimals.github.io/pi-harness/config.html) | [`.pi/harness.json`](https://flatanimals.github.io/pi-harness/config.html#harness), [untrusted projects](https://flatanimals.github.io/pi-harness/config.html#trust), [`.pi/evals.json`](https://flatanimals.github.io/pi-harness/config.html#evals) |
| [Operations](https://flatanimals.github.io/pi-harness/operations.html) | [Worktrees](https://flatanimals.github.io/pi-harness/operations.html#worktrees), [run artifacts](https://flatanimals.github.io/pi-harness/operations.html#artifacts), [telemetry](https://flatanimals.github.io/pi-harness/operations.html#telemetry), [exit codes 10–15](https://flatanimals.github.io/pi-harness/operations.html#troubleshooting) |
| [Agents](https://flatanimals.github.io/pi-harness/agents.html) | Caller-agent contract for external / non-Pi orchestrators: CLI flags, immutable reference tests, `.handoff.json` `provenance`, exit-code recovery |
| [llms.txt](https://flatanimals.github.io/pi-harness/llms.txt) | Compact index for coding agents, including the caller-agent contract |

## What is this?

pi-harness provides a reusable foundation for running Pi in production codebases. Instead of hardcoding paths, commands, and rules for each repo, you define them once in `harness.json` and get:

- **Approval gate**: Human-in-the-loop for code changes (plan writes are always allowed)
- **Protected paths**: Block writes to sensitive files (.env, secrets, lockfiles)
- **Secret scan**: Hard gate against writing, committing or pushing credentials
- **Checks gate**: Run tests/lint/typecheck before the agent settles; retry on failure
- **Run logging**: Audit trail of agent runs, decisions, and outcomes
- **Usage meter**: Token/cost accounting with JSONL, summary, OTLP and Prometheus sinks
- **Eval suite**: `pi-harness eval` runs tracked cases in isolated git worktrees with weighted offline rubrics, optional advisory LLM judge, `eval capture --run`, and multi-model / parallel worktree benchmarking (mock runner for offline CI)
- **Contained run**: `pi-harness run` starts a headless Pi session in a named `agent/<runId>` worktree, applies default cost/turn/wall-clock caps, enforces those caps in-session, fences protected refs, merge, and publish, and writes a structured handoff report before the branch is treated as ready
- **Generic prompts**: /plan, /build, /verify, /review, /ship
- **Generic skills**: plan-first, test-first, careful-refactor, review-ai-diff, review-security-invariants, review-correctness-logic, review-safety-reliability, review-test-honesty, secret-hygiene

Requires Pi (`@earendil-works/pi-coding-agent`) 1.1.0 or newer.

## Quickstart

### Option 1: Install from GitHub source (recommended)

`pi-harness init` detects the stack (Rails, Next.js, React, then Node), writes `.pi/harness.json` and `AGENTS.md`, and installs a secret-scan pre-commit hook. Run it from your project root:

```bash
npx --yes --package github:flatanimals/pi-harness pi-harness init
```

Do not run bare `npx pi-harness`. That npm name belongs to an unrelated package.

Useful flags: `--pack node|next|react|rails`, `--yes`, `--force`, `--no-hooks`, `--strict`. Full list: [CLI init flags](https://flatanimals.github.io/pi-harness/cli.html#init-flags). Detection order: [CLI init](https://flatanimals.github.io/pi-harness/cli.html#init-detect).

Then install the harness into Pi from the repo:

```bash
# Globally
pi install git:github.com/flatanimals/pi-harness

# Or per project
pi install git:github.com/flatanimals/pi-harness --local
```

The pre-commit hook runs `pi-harness scan --staged`, so it needs a `pi-harness` binary in your project's `node_modules/.bin` or on your PATH. `npx` does not leave one behind. Without one, commits fail with "pi-harness not found", and `init` warns when it can't find one. To install the binary from source (keep the clone; the global command links to it):

```bash
git clone https://github.com/flatanimals/pi-harness.git
npm ci --omit=dev --prefix pi-harness
npm install -g ./pi-harness
```

In a Node project with a `package.json`, you can instead add it as a dev dependency, which puts it in `node_modules/.bin`:

```bash
npm install -D github:flatanimals/pi-harness
```

Or pass `--no-hooks` to `init` and skip the hook. Scan flags: [CLI scan](https://flatanimals.github.io/pi-harness/cli.html#scan).

### Option 2: Install from npm (coming soon, not yet published)

`@flatanimals/pi-harness` is not on npm yet. Once it is published, these will work:

```bash
npx @flatanimals/pi-harness init
pi install npm:@flatanimals/pi-harness
```

Use the scoped name. Bare `npx pi-harness` is an unrelated package.

### Option 3: Try without installing

```bash
pi -e git:github.com/flatanimals/pi-harness
```

### Option 4: Clone and copy

```bash
git clone https://github.com/flatanimals/pi-harness.git
npm ci --prefix pi-harness

# Scaffold a project with the cloned CLI
node pi-harness/bin/pi-harness.mjs init --dir /path/to/your/project

# Load the extension directly, or copy skills/ and prompts/ into your project's .pi/
pi -e ./pi-harness/src/extensions/index.ts
```

### Configure your project

Or create `.pi/harness.json` by hand (or copy from `templates/harness.json`):

```json
{
  "$schema": "https://raw.githubusercontent.com/flatanimals/pi-harness/main/schemas/harness.schema.json",
  "components": [
    {
      "name": "app",
      "paths": ["src/**"],
      "test": { "command": "npm test" },
      "lint": { "command": "npm run lint" }
    }
  ],
  "protectedPaths": [".env", "*.lock"],
  "planDir": "docs/plans",
  "approval": { "mode": "required" }
}
```

## harness.json

Keys, types, and defaults: [configuration reference](https://flatanimals.github.io/pi-harness/config.html#harness). Schema: [`schemas/harness.schema.json`](schemas/harness.schema.json).

Loader defaults of note: `planDir` `docs/plans` (exempt from approval and from checks); `approval.mode` `required`; `checks.maxRetries` `2`; `checks.defaultTimeout` `300000`; `checks.runOn` `settle`; `checks.strict` `false`; `runLog.dir` `.pi/runs`; `secretScan.scanner` `auto`; default `protectedPaths` `.env`, `.git/`, `node_modules/`, `.pi/harness.json`, `harness.json`, `.pi/runs/`; `containment.protectedRefs` `main`, `master`, `release/*`; `containment.env.mode` `allowlist`; `handoff.requireChecks` `true`; `handoff.requireEval` `false`; `handoff.pushBranch` `false`. Interactive budgets omitted = unlimited. `pi-harness run` always resolves cost, turns, and wall-clock (launcher defaults `5` / `50` / `1800000`). CLI flags override `harness.json`. There is no `--strict-config` flag.

`approval.mode: "contained"` allows autonomous writes only in a verified linked `agent/<runId>` worktree with resolved budgets and `hasUI === false`. Writes, edits, and `git` index/commit operations stay inside that worktree, including when a command uses `-C`, `--git-dir`, `--work-tree`, or `GIT_DIR` / `GIT_WORK_TREE`. `PI_HARNESS_CONTAINED` is metadata, not proof. Headless sessions load ref-guard unless a trusted project sets `refGuard.enabled: false`.

Default protected paths cannot be removed by a project's `harness.json`. Session gates snapshot the loaded config at `session_start` (or on the first read) and keep that snapshot for the rest of the run, so a later on-disk edit does not weaken the active session.

## Untrusted projects

`harness.json` lives in the repository, so in a project you have not trusted (Pi's project trust prompt) it may add protections but not remove them. Full table: [trust policy](https://flatanimals.github.io/pi-harness/config.html#trust).

| Setting | Untrusted behavior |
|---------|-------------------|
| `approval.mode`, `approval.exemptPaths`, `planDir` | Reset to defaults (`required`, `docs/plans`) |
| `secretScan` (all of it) | Reset to defaults |
| `components[].test` / `lint` / `typecheck` / `eval` | Stripped |
| `runLog.dir`, `usage.prometheusTextfile`, `usage.otel` | Reset to defaults |
| `refGuard.enabled: false` | Ignored; forced back to `true` |
| `containment.blockMerge` / `blockPublish` | Reset to `true` |
| `containment.allowedCommands` | Reset to `[]` |
| `containment.env` | Reset to `{ "mode": "allowlist", "allow": [] }`; cannot inherit or widen the child env |
| `containment.protectedRefs` | Union with defaults; cannot shrink |
| `handoff.requireChecks: false`, `handoff.pushBranch: true` | Ignored |
| `budget` | Reset to defaults; cannot raise or disable caps |
| `handoff.requireEval: true` | Forced back to `false` |
| `handoff.referenceTests` | Stripped. Untrusted repos cannot set, widen, or override operator reference tests |

Additive settings (`protectedPaths`, component `paths`, `checks`, `runLog.enabled`, other `usage` options, `handoff` eval tags / ids) still apply. You get one warning per project listing what was ignored. Trust the project to apply everything.

`pi-harness run` and `pi-harness scan` apply the same trust policy. An untrusted project cannot use repo config to activate contained mode, run repo check commands, auto-push, or weaken the secret-scan allowlist.

## Contained run (`pi-harness run`)

`pi-harness run` creates a linked worktree on `agent/<runId>`, stamps containment metadata, and spawns headless Pi inside that worktree. `--base-ref` is peeled to a commit (`<ref>^{commit}`). Governing `harness.json` is loaded from that `baseCommit` tree (`.pi/harness.json`, then `harness.json`). A dirty or untracked working-tree config does not govern the run; missing committed config uses defaults. When the primary checkout has a gitignored `node_modules` tree, the launcher symlinks it into the worktree so contained checks can run. A clean exit removes the worktree directory and keeps the local branch. A dirty exit leaves the worktree on disk, prints `git status`, prints `pi-harness run prune`, and marks the handoff incomplete. Uncommitted files are never auto-committed.

The launcher writes `<runLog.dir>/<runId>.handoff.json` in the directory where you invoked the command (default `.pi/runs`). That file is an inspection artifact: the launcher re-runs checks itself and does not treat a worktree handoff JSON as proof that checks passed. Every report includes a launcher-computed `provenance` object: `harnessVersion`, `baseRef`, `baseCommit`, `configSource` (`defaults`, `trusted-repo`, or `untrusted-sanitized`), optional `configPath`, optional `configBlobSha`, optional `configDirty` (present when working-tree config bytes differ from `baseCommit`), `effectiveConfigSha256`, optional `evalSuiteSha256` when handoff evals ran, optional `referenceSuiteSha256` when reference tests are configured, and optional `allowedPaths` when `--allow-path` is set.

Repeatable `--allow-path <pattern>` scopes a task to repo-relative globs such as `src/auth/**`. Patterns are anchored at the repo root: `*` matches within one path segment, `**` matches zero or more segments, a trailing slash (`src/`) matches descendants, and a bare name (`src`) matches only that root path. `*.md` matches root Markdown files; `**/*.md` matches Markdown at any depth. Leading `!` negation is rejected. Patterns are validated at startup (exit `14` when invalid) and frozen before Pi starts. `harness.json` cannot disable, override, or widen that list. After the session, the launcher inspects every committed path from `baseCommit` to the finished `HEAD`, plus dirty or untracked files, using NUL-delimited git output. Untracked files under `runLog.dir` are ignored; committed or tracked paths under that directory are not. Renames and copies check both the source and destination path. Symlink targets are resolved relative to the symlink in both the committed `HEAD` tree and the worktree, including multi-hop chains: absolute targets, targets that escape the repo, loops, and targets outside `--allow-path` fail closed. Tracked paths marked `assume-unchanged` or `skip-worktree` fail closed at handoff and record `hiddenIndexPaths`. Any touched path outside the allowed globs sets status `blocked-at-handoff`, records sorted `disallowedPaths`, and skips `--push-branch`. Git inspection failures record `allowedPathInspectionError`. In-session `write`/`edit` calls outside the scope are blocked, including writes that follow a multi-hop symlink chain out of scope; `bash` writes still fail closed at the launcher git-diff check.

Optional immutable reference tests (`handoff.referenceTests`, or CLI `--reference-suite`, or `--reference-command` with optional `--reference-dir`) are frozen at launcher startup, including overlay bytes and each command's resolved timeout. `--reference-timeout` sets the default timeout for commands that omit `timeout`. After the agent exits, the launcher runs the frozen suite in an ephemeral detached worktree at the agent's finished commit, so `agent/<runId>` stays free of reference files. Overlay sources that are symlinks fail closed. Overlay destinations that escape the verification tree or target `.git` fail closed; an in-tree destination symlink is unlinked before the frozen bytes are written. Timed-out commands receive process-group `SIGKILL`. Verification children use the scrubbed env without provider keys. Failing reference tests block handoff. While reference tests are configured, in-session `handoff-gate` cannot mark `ready` or authorize `git push`.

Child processes spawned for the run use a fail-closed env allowlist by default (`containment.env.mode` `allowlist`), so host secrets such as `GITHUB_TOKEN` and `AWS_*` are not inherited unless listed in trusted `containment.env.allow` or `--allow-env`. `--env-mode inherit` restores host inheritance. Documented LLM provider keys such as `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` are passed to the Pi session by default so Pi can call models; checks, eval command graders, git, secret-scan, and reference-test children do not receive those keys unless an operator lists them. `SSH_AUTH_SOCK` is copied only onto the launcher `--push-branch` `git push`. Proxy URLs that embed userinfo are dropped unless that proxy variable is explicitly allowed. `HOME` stays in the baseline so Pi can read `~/.pi/`. Env scrubbing strips secret environment variables; it does not isolate filesystem reads under `HOME` (for example `~/.aws`, `~/.ssh`, or `~/.npmrc`). Filesystem isolation requires OS-level sandboxing.

Session JSONL is written inside the worktree; a clean exit removes that worktree with the logs. Push is local-only unless `--push-branch` is passed or `handoff.pushBranch` is true, and only when the handoff status is `ready`.

```bash
pi-harness run --prompt "implement the change"
pi-harness run --prompt-file prompt.txt --base-ref main --max-cost 5 --max-turns 50 --max-wall-clock 30m
pi-harness run --prompt "implement the change" --push-branch
pi-harness run --prompt "implement the change" --reference-suite reference/suite.json
pi-harness run --prompt "implement the change" --reference-command "npm test" --reference-timeout 120000
pi-harness run --prompt "implement the change" --allow-path "src/auth/**" --allow-path "tests/auth/**"
pi-harness run prune
```

Exit codes: `0` clean handoff, `10` containment or headless approval blocked, `11` budget exceeded, `12` handoff failed, `13` dirty worktree, `14` setup error, `15` runner error. A dirty tree returns `13`, or `11` if a budget also tripped; `10`, `12`, and `15` apply only on a clean tree. Flags: [CLI run](https://flatanimals.github.io/pi-harness/cli.html#run). Recovery: [operations](https://flatanimals.github.io/pi-harness/operations.html#troubleshooting). Worktrees: [lifecycle](https://flatanimals.github.io/pi-harness/operations.html#worktrees).

External orchestrators should treat the launcher `.handoff.json` as the machine-readable contract: parse `provenance` (`harnessVersion`, `baseRef`, `baseCommit`, `configSource`, `configPath`, `configBlobSha`, `configDirty`, `effectiveConfigSha256`, `evalSuiteSha256`, `referenceSuiteSha256`, `allowedPaths`), `disallowedPaths`, `allowedPathInspectionError`, and `referenceTestsRan` / `referenceTestsFailed`. Pass `--allow-path` to freeze a per-task path scope, and `--reference-suite` or `--reference-command` (optional `--reference-dir` and `--reference-timeout`) so the launcher can verify the worker’s finished commit against tests the worker never saw. Caller-agent details: [agents guide](https://flatanimals.github.io/pi-harness/agents.html).

## Eval suite (`pi-harness eval`)

Tracked, deterministic evals for harness behavior. Suite config lives at `.pi/evals.json` (schema: `schemas/evals.schema.json`); cases are JSON or JSONL under `evals/cases/` (configurable via `casesDir`). Suite and grader details: [evals.json](https://flatanimals.github.io/pi-harness/config.html#evals), [graders](https://flatanimals.github.io/pi-harness/config.html#graders), [rubrics](https://flatanimals.github.io/pi-harness/config.html#rubric).

```bash
pi-harness eval --list
pi-harness eval --case mock-pass-write
pi-harness eval --json
pi-harness eval --config path/to/evals.json
pi-harness eval --llm-judge
pi-harness eval --models model-a,model-b --concurrency 4 --trials 3
pi-harness eval capture --run <runId>
```

Each `(case, model, trial)` run uses an isolated detached `git worktree` (always cleaned up). Default `concurrency` and `trials` are `1`. The default `mock` runner applies scripted tool actions through the real gates with no API keys. Isolated eval worktrees always use the builtin secret scanner.

Fixtures may set `approval.mode: "off"` for headless runs. They cannot disable secret-scan, strip default `protectedPaths`, turn off ref-guard, or weaken merge/publish fences. Allowlists from overrides are stripped. Flags: [CLI eval](https://flatanimals.github.io/pi-harness/cli.html#eval), [capture](https://flatanimals.github.io/pi-harness/cli.html#capture).

The advisory LLM judge is opt-in (`--llm-judge` or `EVAL_LLM_JUDGE=1` / `PI_HARNESS_EVAL_LLM_JUDGE=1`) and never overrides deterministic pass/fail.

Exit codes: `0` all selected cases passed (or capture succeeded), `1` grading failure, `2` invalid config / unknown case id / invalid `--concurrency` or `--trials` / worktree setup error / capture failure.

## Prompts

| Command | Description |
|---------|-------------|
| `/plan <task>` | Research and write an implementation plan |
| `/build [plan]` | Implement an approved plan, tests first |
| `/verify` | Run all checks and report results |
| `/review [base] [lens]` | Review diff like a senior reviewer (read-only; lens `all`/`security`/`logic`/`safety`/`tests`/`ai-diff`) |
| `/ship [branch]` | Commit and open a draft PR |

## Skills

| Skill | When to use |
|-------|-------------|
| `plan-first` | Before any non-trivial change |
| `test-first` | When implementing features |
| `careful-refactor` | When refactoring existing code |
| `review-ai-diff` | When reviewing AI-generated code |
| `review-security-invariants` | When reviewing fail-closed gates, trust boundaries, and containment |
| `review-correctness-logic` | When reviewing correctness, state, and edge cases |
| `review-safety-reliability` | When reviewing data integrity, resource lifecycles, and blast radius |
| `review-test-honesty` | When reviewing test quality and verification honesty |
| `secret-hygiene` | When secret-scan blocks a change |

## Extending for your codebase

1. Copy `templates/AGENTS.md` to your repo root and customize
2. Copy `templates/plan-document.md` to your planDir
3. Create `.pi/harness.json` with your components and commands
4. Optionally add stack packs (see below)

## Stack Packs

Stack packs add stack-specific skills and configuration fragments. See `packs/README.md` for the pack contract. `pi-harness init` detects in this order: Rails (`Gemfile` + `config/application.rb`), Next.js (`next` in dependencies or devDependencies), React (`react` and `react-dom` in dependencies, devDependencies, or peerDependencies, and no `next`), then Node. Details: [CLI init](https://flatanimals.github.io/pi-harness/cli.html#init-detect).

Available packs (used by `pi-harness init`):
- `rails/` - Ruby on Rails API conventions
- `react/` - React + TypeScript frontends that are not Next.js (Vite, Create React App)
- `next/` - Next.js / React UI conventions
- `node/` - Node.js / TypeScript backend conventions

Overlays add guidance on top of a pack, detected independently of it:
- `frontend/` - React component rules, HTML, CSS, WCAG 2.2 AA accessibility and client-side security (applied to the `react` and `next` packs)
- `tailwind/` - Tailwind CSS v3 or v4 guidance (added to `react` and `next` when Tailwind is detected)

Planned: `python/` (FastAPI / Django), `go/`.

## How Pi loads this package

Pi supports three installation methods:

1. **git package**: `pi install git:github.com/flatanimals/pi-harness` (the npm form, `pi install npm:@flatanimals/pi-harness`, is coming soon, not yet published)
   - Installed to `~/.pi/agent/packages/`
   - Extensions, skills, prompts auto-discovered
   - Updates with `pi update --extensions`

2. **One-off load**: `pi -e git:github.com/flatanimals/pi-harness`
   - Cached in `~/.pi/agent/tmp/extensions/`
   - Re-fetched on each start

3. **Local copy**: Copy to `.pi/extensions/`, `.pi/skills/`, `.pi/prompts/`
   - Loaded after project trust is granted
   - Full control, manual updates

The package declares entry points in `package.json`:

```json
{
  "pi": {
    "extensions": ["./src/extensions/index.ts"],
    "skills": ["./skills"],
    "prompts": ["./prompts"]
  }
}
```

Pi loads the TypeScript source directly; no build step is needed to use the package.

## Development

```bash
# Install dependencies
npm install

# Build
npm run build

# Run tests
npm test

# Typecheck
npm run typecheck

# Run tracked mock eval cases (no API keys)
npm run eval
```

## Project structure

```
pi-harness/
├── src/
│   ├── config/           # Config loading and validation
│   ├── extensions/       # Core Pi extensions
│   ├── eval/             # Eval suite loader, worktree runner, graders
│   ├── secret-scan/      # Credential-leak scanner
│   ├── usage/            # Token usage accounting
│   ├── cli/              # init, scan, eval, run
│   ├── run/              # Contained-run worktrees, budget, handoff
│   └── utils/            # Shared utilities
├── schemas/
│   ├── harness.schema.json
│   └── evals.schema.json
├── evals/                # Tracked mock-provider eval cases
│   ├── evals.json
│   └── cases/
├── skills/
├── prompts/
├── templates/
│   ├── AGENTS.md
│   ├── plan-document.md
│   ├── harness.json
│   └── evals.json
├── packs/                # Stack packs
├── site/                 # GitHub Pages docs
└── examples/
    └── sample-node/
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Fletcher G. Padgett
