# pi-harness

[![CI](https://github.com/flatanimals/pi-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/flatanimals/pi-harness/actions/workflows/ci.yml)

**Website:** https://flatanimals.github.io/pi-harness/

A config-driven harness for the [Pi coding agent](https://github.com/earendil-works/pi): approval and secret-scan gates, usage metering, eval suites, contained headless runs, and stack packs for Node, Next.js, React (Vite), and Rails, with Tailwind CSS support.

pi-harness sits between Pi and your repository. You describe the project once in `harness.json`, and the harness enforces human approval for code changes, blocks writes to sensitive paths, scans for leaked credentials, runs your tests before the agent settles, and records token usage. I built it for my own work and am opening it up so others can use it and tell me what's missing.

**Status:** early (v0.4.0). I use this in my own projects. The Node and Next.js packs are in regular use, and `init` has been run end to end on fresh Node, Next.js, Vite React and Rails apps. The React pack, Tailwind overlay, eval suite, and contained-run loop are newer and have not had as much regular use yet. Expect rough edges and breaking changes before 1.0.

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
- **Generic skills**: plan-first, test-first, careful-refactor, review-ai-diff, secret-hygiene

Requires Pi (`@earendil-works/pi-coding-agent`) 1.1.0 or newer.

## Quickstart

### Option 1: Install from GitHub source (recommended)

`pi-harness init` detects the stack (Node, Next.js, React, or Rails), writes `.pi/harness.json` and `AGENTS.md`, and installs a secret-scan pre-commit hook. Run it from your project root:

```bash
npx --yes --package github:flatanimals/pi-harness pi-harness init
```

Do not run bare `npx pi-harness`. That npm name belongs to an unrelated package.

Useful flags: `--pack node|next|react|rails`, `--yes`, `--force`, `--no-hooks`, `--strict`.

Then install the harness into Pi from the repo:

```bash
# Globally
pi install git:github.com/flatanimals/pi-harness

# Or per project
pi install git:github.com/flatanimals/pi-harness --local
```

The pre-commit hook runs `pi-harness scan`, so it needs a `pi-harness` binary in your project's `node_modules/.bin` or on your PATH. `npx` does not leave one behind. Without one, commits fail with "pi-harness not found", and `init` warns when it can't find one. To install the binary from source (keep the clone; the global command links to it):

```bash
git clone https://github.com/flatanimals/pi-harness.git
npm ci --omit=dev --prefix pi-harness
npm install -g ./pi-harness
```

In a Node project with a `package.json`, you can instead add it as a dev dependency, which puts it in `node_modules/.bin`:

```bash
npm install -D github:flatanimals/pi-harness
```

Or pass `--no-hooks` to `init` and skip the hook.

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

## harness.json Reference

### components

Array of codebase components. Each component defines path globs and optional check commands.

```json
{
  "components": [
    {
      "name": "api",
      "paths": ["api/**", "lib/api/**"],
      "test": { "command": "bundle exec rspec", "timeout": 300000 },
      "lint": { "command": "bundle exec rubocop" },
      "typecheck": { "command": "bundle exec steep check" },
      "eval": { "command": "npm run eval" }
    },
    {
      "name": "ui",
      "paths": ["ui/**", "components/**"],
      "test": { "command": "npm test" },
      "lint": { "command": "npm run lint" },
      "typecheck": { "command": "npm run typecheck" }
    }
  ]
}
```

When files change, pi-harness maps them to components and runs the relevant
checks (`test`, `lint`, `typecheck`, and optional `eval`). `eval` uses the same
checks-gate retry loop and trust policy as the other commands: failures are
fed back to the agent (redacted) up to `maxRetries`, and the command is
stripped in untrusted projects.

### protectedPaths

Path patterns that the agent must never write to.

```json
{
  "protectedPaths": [
    ".env",
    ".env.*",
    "config/secrets/**",
    "*.lock",
    "db/schema.rb"
  ]
}
```

Default protected paths (always included): `.env`, `.git/`, `node_modules/`

Matching follows gitignore-like rules. Paths are resolved against the session
working directory (absolute paths, `./`, `..` and symlinks all resolve to the
same repo-relative path) before matching:

- A pattern without a `/` (other than a trailing one) matches a whole path
  component at any depth: `.env` matches `.env` and `app/.env`, but not
  `.env.example` or `.envrc`; `*.lock` matches `yarn.lock` and
  `packages/a/Gemfile.lock`; `node_modules/` matches nested `node_modules`.
- A pattern containing a `/` is anchored to the repo root and covers
  everything inside a matching directory: `db/schema.rb`, `config/secrets/**`,
  `/build`.

Bash commands are checked too (best effort): every command in a chain,
pipeline, subshell or `$(...)` is analyzed, wrappers such as `sudo`, `env`,
`xargs` and `sh -c` are unwrapped, and simple `cd` targets are followed.

### planDir

Directory for plan documents. Defaults to `docs/plans`.

```json
{
  "planDir": "docs/plans"
}
```

Writes to this directory are automatically exempt from approval.

### approval

Controls the approval gate for code changes.

```json
{
  "approval": {
    "mode": "required",  // "required" | "contained" | "off"
    "exemptPaths": ["docs/**", "*.md"]
  }
}
```

- `mode: "required"`: The first change of each task is held until the user approves (default).
  A task is one prompt, including any retries and checks-gate continuations until the agent settles.
- `mode: "contained"`: Autonomous writes are allowed only when the session is a
  verified linked worktree on `agent/<runId>`, resolved cost/turn/wall-clock
  budgets are active, and `hasUI` is false. Otherwise the gate fails closed.
  `PI_HARNESS_CONTAINED` is metadata, not proof.
- `mode: "off"`: No approval required
- `exemptPaths`: Patterns (same rules as `protectedPaths`) that don't require approval.
  `planDir` (default `docs/plans`) is always added.

What needs approval:

- `write`/`edit` to a non-exempt path.
- Bash commands that may change files. Read-only commands (`ls`, `cat`, `grep`,
  `git status/diff/log`, `find` without `-delete`/`-exec`, ...) pass. Commands
  the analyzer does not recognize (`python script.py`, `node -e`, `./deploy.sh`)
  are treated as mutating, because a gate that is unsure should ask.
- Bash commands that exactly match a component's configured `test`, `lint`,
  `typecheck` or `eval` command pass without approval (chained variants do not).

Protected-path and secret-scan blocks run before the approval prompt, so you are
never asked to approve a change that would be blocked anyway.

Headless mode (no UI) fails closed when approval is required. `"contained"`
uses the same headless signal, plus git worktree and branch checks.

When contained mode is active, ordinary `write` / `edit` calls pass. Hard gates
still hold: protected paths, secret-scan, ref-guard, and budgets. Mutating bash
is best-effort, not a security boundary: read-only commands, configured checks,
`containment.allowedCommands` patterns, and `git add` / `git commit` on the
contained worktree pass. Destructive or unrecognized mutators stay blocked
unless allowlisted. Push of `agent/<runId>` stays opt-in.

### checks

Configuration for running checks before the agent settles.

```json
{
  "checks": {
    "maxRetries": 2,           // 0-5, how many times to retry failed checks
    "defaultTimeout": 300000,  // milliseconds, default 5 minutes
    "runOn": "settle",         // "settle" | "off"
    "strict": false            // true: lint warnings fail the checks gate
  }
}
```

Files changed during the task (new dirty files, and already-dirty files whose
content changed) are mapped to components, and those components' checks run.
Failures are sent back to the agent (with secrets redacted) until they pass or
`maxRetries` continuations have been used.

#### Strict mode

By default a lint check fails only when the linter exits non-zero, so warnings
(for example an `<img>` without `alt` reported as a warning) do not fail the
checks gate. Set `"checks": { "strict": true }` to treat warnings as failures,
or pass `--strict` to `pi-harness init` to write that setting.

The setting is read when a check runs, so you can turn it on or off in
`harness.json` without re-running init. The lint commands in `harness.json` stay
as written; the gate adds the linter's own flag just before running it:

| Linter | Flag added in strict mode |
| --- | --- |
| ESLint (also `next lint`) | `--max-warnings 0` |
| oxlint | `--deny-warnings` |
| Biome (`lint` / `check`) | `--error-on-warnings` |
| RuboCop | `--fail-level refactor` (RuboCop's default fail level is already `refactor`, so this changes nothing for a default project; it tightens a project that raised `AllCops: FailLevel`, for example to `warning`) |

A `lint` command that runs a package script (`npm run lint`, `pnpm lint`,
`yarn lint`, `bun run lint`) is matched to a linter by reading that script in
`package.json`. npm needs a `--` before forwarded flags and pnpm does not, so
the separator is added only for npm. A script that chains several commands, or
a linter that is not listed, is run unchanged. Test, typecheck and Prettier
checks are already pass/fail and are not changed.

> **Security:** check commands come from `harness.json` and run via `sh -c`.
> They only run when Pi reports the project as trusted (see
> [Untrusted projects](#untrusted-projects)).

### budget

Hard caps for a task. Interactive sessions may omit every field (unlimited).
`pi-harness run` always resolves cost, turns, and wall-clock, using launcher
defaults when a field is omitted. CLI flags override `harness.json`. There is
no `--strict-config` flag.

```json
{
  "budget": {
    "maxCostUsd": 5,
    "maxTurns": 50,
    "maxWallClockMs": 1800000,
    "maxToolRetries": 2
  }
}
```

`maxToolRetries` is a per-tool retry cap after a failed execution. It is
distinct from `checks.maxRetries`. The budget gate records cost, turns,
wall-clock, and tool retries as the run proceeds, then blocks the next tool
call and aborts when a cap is exceeded. After a trip, checks-gate does not
start another retry loop. Run-log writes the resolved budget at start and a
`budget-exceeded` event with the cap that tripped and the final totals.

### handoff

Contained-run handoff policy. `requireChecks` defaults to true. `requireEval`
defaults to false; when it is true, set `evalTags` and/or `evalCaseIds` (union).
Push of `agent/<runId>` stays local-only unless `--push-branch` or
`handoff.pushBranch` is set, and only after the handoff passes.

```json
{
  "handoff": {
    "requireChecks": true,
    "requireEval": false,
    "evalTags": ["smoke"],
    "evalCaseIds": ["mock-pass-write"],
    "pushBranch": false
  }
}
```

### runLog

Audit logging for agent runs.

```json
{
  "runLog": {
    "enabled": true,
    "dir": ".pi/runs"
  }
}
```

Logs are written as JSONL files, one per day, under the session working
directory. Each task writes a `start` and an `end` entry; the start entry
records the resolved effective budget, and the end entry records changed files,
write attempts, approval decisions, protected-path/secret-scan/ref-guard/budget
blocks, check results (including optional `eval`), duration and whether the run
was aborted. A `budget-exceeded` entry is written when a hard budget trips.
A `containment-blocked` entry lists missing containment requirements and the
blocked action when `"contained"` mode fails closed.
Entries are passed through secret redaction.

`runId` and `sessionId` are shared with usage-meter JSONL for the same task, and
both logs record `model` / `provider` when known, so task outcomes can be joined
to token and cost usage. `run-log-show` and `usage-show` keep their existing
behavior.

`pi-harness init` adds the run-log directory to your `.gitignore`.

### secretScan

Hard gate against committing, pushing, or writing secrets. Uses gitleaks when on PATH, otherwise a built-in ruleset.

```json
{
  "secretScan": {
    "enabled": true,
    "scanner": "auto",
    "allowlist": {
      "paths": ["config/credentials.yml.enc"],
      "rules": [],
      "fingerprints": []
    },
    "blockOn": ["commit", "push", "write"]
  }
}
```

- Findings report **file, line, rule id only** — never secret values
- Blocks `--no-verify`, `core.hooksPath` overrides, and related env tricks on git commit/push
- `pi-harness init` installs a chaining pre-commit hook (`pi-harness scan --staged`); use `--no-hooks` to skip
- Rails pack allowlists `credentials.yml.enc`; `master.key` is always blocked

### usage

Token usage accounting with JSONL, end-of-session summary, and optional exporters.

```json
{
  "usage": {
    "enabled": true,
    "jsonl": true,
    "summary": true,
    "otel": { "enabled": false, "endpoint": "http://localhost:4318/v1/metrics" },
    "prometheusTextfile": "",
    "extraToolLabels": []
  }
}
```

Metric labels are cardinality-bounded: `model`, `provider`, `tool`, `token_type`, `phase`, `outcome` only.
`outcome` is `ok`, `error`, or `blocked` (stopped by protected paths, secret scan, or a
rejected/aborted approval). Totals cover the whole task, including retries and continuations.

#### Grafana / Prometheus

Metrics (when Prometheus textfile or OTLP is enabled):

| Metric | Type | Labels |
|--------|------|--------|
| `pi_harness_tokens_total` | counter | model, provider, tool, token_type, phase, outcome |
| `pi_harness_cost_usd_total` | counter | model, provider, tool, phase, outcome |
| `pi_harness_tool_calls_total` | counter | model, provider, tool, phase, outcome |
| `pi_harness_tokens_per_tool_call` | histogram | model, provider, tool, phase, outcome |

Example PromQL:

```promql
# Tokens by model over the last hour
sum by (model, token_type) (increase(pi_harness_tokens_total[1h]))

# Cost by tool
sum by (tool) (increase(pi_harness_cost_usd_total[24h]))

# p95 tokens per tool call
histogram_quantile(0.95, sum by (tool, le) (rate(pi_harness_tokens_per_tool_call_bucket[5m])))
```

OTLP uses the official `@opentelemetry/sdk-metrics` + `@opentelemetry/exporter-metrics-otlp-http` packages (optionalDependencies; lazily imported when `usage.otel.enabled`). Install them if you enable OTLP. Headers come from `OTEL_EXPORTER_OTLP_HEADERS` only — never from harness.json.

The pre-commit hook prefers `node_modules/.bin/pi-harness`, then a PATH `pi-harness`; it never runs bare `npx pi-harness` (wrong public package). If it finds neither, the commit fails until you install one. Humans may set `PI_HARNESS_SKIP_SCAN=1` (loud warning); agents are blocked from setting that env var on git commands.

## Contained run (`pi-harness run`)

`pi-harness run` creates a linked worktree on `agent/<runId>`, stamps containment
metadata, and spawns headless Pi inside that worktree. A clean exit removes the
worktree directory and keeps the local branch. A dirty exit leaves the worktree
on disk, prints `git status`, prints `pi-harness run prune`, and marks the
handoff incomplete. Uncommitted files are never auto-committed. After the
session, the launcher writes `.pi/runs/<runId>.handoff.json` with branch,
worktree path, changed files, check results, optional eval results, budget
snapshot, and commit/diff summary. Checks-gate results are reused when the
working tree has not changed since the last pass. Push is local-only unless
`--push-branch` is passed or `handoff.pushBranch` is true, and only when the
handoff status is `ready`.

```bash
pi-harness run --prompt "implement the change"
pi-harness run --prompt-file prompt.txt --base-ref main --max-cost 5 --max-turns 50 --max-wall-clock 30m
pi-harness run --prompt "implement the change" --push-branch
pi-harness run prune
```

The launcher stamps the resolved budget into the Pi environment. The in-session
budget gate enforces those values and exits through run-log when a cap is hit.
The launcher wall-clock process kill remains the backstop if a tool hangs.
Exit codes: `0` clean handoff, `10` containment blocked, `11` budget exceeded,
`12` handoff failed, `13` dirty worktree, `14` setup error, `15` runner error.

Headless sessions (`hasUI === false`) also load `ref-guard`, which blocks pushes
and switches targeting `containment.protectedRefs` (default `main`, `master`,
`release/*`), plus merge and publish commands. Interactive TUI/RPC sessions are
unaffected. `refGuard.enabled: false` is ignored in untrusted projects and evals.

Set `"approval": { "mode": "contained" }` for autonomous writes inside a
`pi-harness run` worktree. Activation is verified from git (`--git-dir` vs
`--git-common-dir`, current branch `agent/<runId>`) and from the resolved
budget snapshot. Forging `PI_HARNESS_CONTAINED=1` on the primary checkout
still fails closed. Untrusted projects reset `"contained"` to `"required"`.

## Eval suite (`pi-harness eval`)

Tracked, deterministic evals for harness behavior. Suite config lives at
`.pi/evals.json` (schema: `schemas/evals.schema.json`); cases are JSON or JSONL
under `evals/cases/` (configurable via `casesDir`).

```bash
pi-harness eval --list
pi-harness eval --case mock-pass-write
pi-harness eval --json
pi-harness eval --config path/to/evals.json
pi-harness eval --llm-judge
pi-harness eval --models model-a,model-b --concurrency 4 --trials 3
pi-harness eval capture --run <runId>
```

Each `(case, model, trial)` run uses an isolated detached `git worktree`
(always cleaned up on success or failure). Up to `--concurrency` runs execute
in parallel (default `1`). The default `mock` runner applies scripted tool
actions through the real gates with no API keys or network and accepts the
target model for deterministic offline token/cost comparison. Set
`runner: "pi"` for a headless Pi session when `pi` is on PATH (`--model` is
forwarded).

Deterministic graders: `command` (exit/stdout/stderr), `file` (exists/content/regex),
`gitDiff`, and `harnessLog` (run-log / usage-meter assertions such as
`protected-paths` or `secret-scan` blocks). Report text is secret-redacted.

### Weighted rubric (offline)

Optional `rubric` on a case (or `defaultRubric` in the suite) assigns per-grader
or per-grader-type weights and an optional `passThreshold` (0–100). The score is
deterministic and offline:

`score = (sum of weights for passed graders / sum of all weights) × 100`

Unlisted graders default to weight `1`. With no rubric (or threshold `100` and
equal weights), pass/fail matches “all graders passed”. Rubric breakdown appears
in human and `--json` output. Exit codes stay `0` / `1` / `2` as below.

### Advisory LLM judge (opt-in)

Disabled by default. Enable with `--llm-judge` or `EVAL_LLM_JUDGE=1` /
`PI_HARNESS_EVAL_LLM_JUDGE=1`. Configure endpoint via `EVAL_LLM_JUDGE_URL` (and
optional `EVAL_LLM_JUDGE_API_KEY` / `EVAL_LLM_JUDGE_MODEL`). The judge is
**advisory only**: it records a redacted score/rationale in the report and never
overrides deterministic pass/fail or exit codes. Uses built-in `fetch` (no extra
runtime deps); tests inject a mock transport.

### Multi-model benchmarking

Optional suite defaults in `.pi/evals.json`: `models`, `concurrency`, `trials`
(CLI flags override). When more than one model or more than one trial is used,
the human report includes a comparison table (pass rate, mean weighted rubric,
token totals, cost, duration total/mean) and `--json` adds a `comparison`
array of per-model aggregates. Classic single-model, single-trial `--json`
fields stay backward-compatible.

### Capture a run into a case

```bash
pi-harness eval capture --run <runId> [--id <case-id>] [--out <path>] [--runs-dir <dir>] [--force] [--json]
```

Looks up correlated run-log (`.pi/runs/<YYYYMMDD>.jsonl`) and usage-meter
(`.pi/runs/<YYYYMMDD>.usage.jsonl`) records by shared `runId`, redacts secrets,
and writes a schema-valid starter case under `evals/cases/` (or `--out`) with
graders derived from changed files, blocks, and checks. Exit `2` if the run is
missing or the target file exists (unless `--force`).

Fixtures may set `approval.mode: "off"` for headless runs. They cannot disable
`secret-scan` or strip default `protectedPaths`; trust policy is unchanged.

Exit codes: `0` all selected cases passed (or capture succeeded), `1` grading
failure, `2` invalid config / unknown case id / invalid `--concurrency` or
`--trials` / worktree setup error / capture failure.

## Untrusted projects

`harness.json` lives in the repository, so in a project you have not trusted
(Pi's project trust prompt) it may add protections but not remove them.
pi-harness ignores these settings there and uses the defaults instead:

| Setting | Why it is ignored |
|---------|-------------------|
| `approval.mode`, `approval.exemptPaths`, `planDir` | could turn off or widen the approval gate |
| `secretScan` (all of it) | could disable, narrow or allowlist the secret scan |
| `components[].test` / `lint` / `typecheck` / `eval` | run via `sh -c`, and skip approval |
| `runLog.dir`, `usage.prometheusTextfile` | could write files to arbitrary paths |
| `usage.otel` | could send usage data to an arbitrary endpoint |
| `refGuard.enabled: false` | could turn off the headless ref / merge / publish fence |
| `handoff.requireChecks: false`, `handoff.pushBranch: true` | could skip required checks or push without an explicit trusted opt-in |

Additive settings (`protectedPaths`, component `paths`, `checks`,
`runLog.enabled`, other `usage` options) still apply. You get one warning per
project listing what was ignored. Trust the project to apply everything.

## Prompts

| Command | Description |
|---------|-------------|
| `/plan <task>` | Research and write an implementation plan |
| `/build [plan]` | Implement an approved plan, tests first |
| `/verify` | Run all checks and report results |
| `/review [base]` | Review diff like a senior reviewer |
| `/ship [branch]` | Commit and open a draft PR |

## Skills

| Skill | When to use |
|-------|-------------|
| `plan-first` | Before any non-trivial change |
| `test-first` | When implementing features |
| `careful-refactor` | When refactoring existing code |
| `review-ai-diff` | When reviewing AI-generated code |
| `secret-hygiene` | When secret-scan blocks a change |

## Extending for your codebase

1. Copy `templates/AGENTS.md` to your repo root and customize
2. Copy `templates/plan-document.md` to your planDir
3. Create `.pi/harness.json` with your components and commands
4. Optionally add stack packs (see below)

## Stack Packs

Stack packs add stack-specific skills and configuration fragments. See `packs/README.md` for the pack contract.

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
│   ├── cli/              # init + scan + eval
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
└── examples/
    └── sample-node/
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Fletcher G. Padgett
