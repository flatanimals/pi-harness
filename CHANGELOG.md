# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Launcher-enforced per-task path scope for `pi-harness run`. Repeatable `--allow-path <pattern>` freezes repo-relative globs at startup. Patterns are anchored at the repo root: `*` matches one segment, `**` matches any segments, and a trailing `/` matches descendants. Leading `!` is rejected. Invalid patterns exit `14`. After the agent exits, the launcher compares every committed `baseCommit`..`HEAD` path plus dirty/untracked files using NUL-delimited git output. Untracked `runLog.dir` artifacts are ignored; committed paths under that directory are not. Renames and copies check both source and destination. Symlink targets that are absolute, escape the repo, or leave `--allow-path` fail closed in both the committed `HEAD` tree and the worktree, including multi-hop chains. Tracked paths marked `assume-unchanged` or `skip-worktree` fail closed at handoff. Out-of-scope paths set handoff status `blocked-at-handoff` (exit `12` on a clean tree), record sorted `disallowedPaths`, and skip `--push-branch`. Git inspection failures record `allowedPathInspectionError`. Frozen patterns are recorded as `provenance.allowedPaths`. Untrusted `harness.json` cannot disable, override, or widen `--allow-path`. In-session `handoff-gate` cannot mark `ready` or authorize `git push` when the diff leaves the allowed scope, and `write`/`edit` tool calls outside that scope are blocked. The launcher git-diff check remains authoritative if the session env stamp is unset or mutated.

### Changed

- Install docs, CLI help, the `init` warning, and the pre-commit hook message now point only at GitHub / source installs (`git clone`, `npm ci`, `npm install -g ./pi-harness`, `npm install -D github:flatanimals/pi-harness`, and `npx --package github:flatanimals/pi-harness`).

## [0.4.5] - 2026-12-27

### Added

- Launcher-computed `provenance` on every `.handoff.json` report: `harnessVersion`, `baseRef`, peeled `baseCommit`, `configSource` (`defaults`, `trusted-repo`, or `untrusted-sanitized`), optional `configPath`, optional `configBlobSha`, optional `configDirty`, `effectiveConfigSha256`, optional `evalSuiteSha256` when handoff evals run, and optional `referenceSuiteSha256` when reference tests are configured. Values come from frozen startup state, not from agent-writable worktree files. `pi-harness run` loads governing `harness.json` from the `baseCommit` tree, so a dirty or untracked working-tree config does not govern the run. `formatHandoffReport` prints a short provenance summary.
- Fail-closed child-process environment scrubbing for `pi-harness run`. Default `containment.env.mode` is `allowlist`. Host credentials such as `AWS_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, and `GIT_*` auth tokens are not passed unless a trusted config or `--allow-env` lists them. LLM provider API keys are passed to the Pi session only. `SSH_AUTH_SOCK` is copied only onto the launcher `--push-branch` `git push`. Proxy URLs that embed userinfo are dropped unless that proxy variable is explicitly allowed. Env names `__proto__`, `constructor`, and `prototype` are rejected. `--env-mode inherit` restores host inheritance. Untrusted `harness.json` cannot switch to `inherit` or widen `allow`. `HOME` remains available so Pi can read `~/.pi/`; env scrubbing does not isolate filesystem reads under `HOME`. OS-level sandboxing remains the next isolation layer.
- Immutable launcher-owned reference tests for `pi-harness run`. Configure `handoff.referenceTests` or CLI `--reference-suite` / `--reference-dir` / `--reference-command`. `--reference-timeout` sets the default timeout for suite commands that omit `timeout`. The suite and overlay bytes are frozen at startup, hashed as `provenance.referenceSuiteSha256` (including each command's resolved timeout), and executed after the agent exits in an ephemeral detached worktree at the agent's finished commit. Overlay staging rejects symlink sources and destinations that escape the verification tree. Timed-out commands are killed with process-group `SIGKILL`. Verification children use the scrubbed env without provider keys. Failing reference tests block handoff. Untrusted `harness.json` cannot set or override `handoff.referenceTests`. In-session handoff cannot mark `ready` or authorize `git push` while reference tests are configured.

### Fixed

- Eval suite loading fails closed when `casesDir` or a case file resolves outside the project root, including through a symlink. `evalSuiteSha256` covers `.pi/evals.json` and every loaded case file.

## [0.4.4] - 2026-12-26

### Added

- Four focused review skills: `review-security-invariants`, `review-correctness-logic`, `review-safety-reliability`, and `review-test-honesty`. `/review [base] [lens]` stays read-only; the default lens `all` still includes `review-ai-diff`, and a specific lens focuses on that skill.
- Docs site architecture flowcharts for the gate/session pipeline, untrusted-project trust policy, and contained-run lifecycle, plus a caller-agent guide (`site/agents.html`) for external orchestrators that invoke `pi-harness` as a subprocess.

## [0.4.3] - 2026-12-26

### Fixed

- GNU env clustered short flags (-iS, -iC, -0S), GNU patch --strip / --strip=N, and || inside configured check pipe chains are handled consistently with their standalone equivalents.
- Package runners and `env -S` no longer drop inline `--call` / `-c` /
  `--split-string` scripts, and empty unwraps are not treated as read-only.
  `npm exec`, `pnpm dlx`, and `yarn dlx` unwrap like `npx`.
- CLI trust treats `harness.json` and `.pi/harness.json` as trust-requiring
  project resources, including when `pi-harness run` or `scan` is invoked
  from a subdirectory of the config root.
- Git `-C` overrides are applied sequentially. `git -c core.worktree=...`
  is a work-tree override. Contained mode compares the resolved git dir to
  the worktree git dir and fails closed after an unresolvable `cd`.
- Configured check commands reject command substitutions, `&&` / `||` / `;`
  chaining, and `rg --pre` / `--pre-glob` filters.
- Nested wrappers are unwrapped before patch-apply checks. `patch` /
  `git apply` fail closed when `-p` is not 1 or when `--directory` /
  `--output` cannot be proven outside protected paths.
- Handoff eval reuse uses in-process attestation only. A non-default
  `runLog.dir` is added to effective protected paths. Untrusted config
  resets `containment.allowedCommands`. Headless ref-guard blocks
  `git commit` whenever the resolved HEAD is a protected ref.
- Secret-scan resolves the repository targeted by `git commit` / `git push`
  (`-C`, `--git-dir`, `--work-tree`, `GIT_DIR`, `GIT_WORK_TREE`) and fails
  closed when that target cannot be verified, instead of scanning only the
  session cwd.
- Headless ref-guard judges `git push` against the target repository HEAD,
  including `git -C <primary> push origin`, and blocks `git pull`, `gh api`
  pull-request merge endpoints, and unresolvable branch switches
  (`git switch -`, `git checkout -`, `@{-N}`).
- Untrusted `harness.json` cannot raise or disable `budget` caps and cannot
  set `handoff.requireEval`. Those settings reset to defaults.
- Wall-clock timeout kills the Pi process group (`SIGTERM`, then `SIGKILL`)
  and waits for exit so child tool processes cannot outlive the session.
- Configured check commands no longer skip approval when chained or piped
  with network tools such as `curl` or `wget`. Only a closed set of local
  stdout filters may follow a check.
- `planDir` must be a relative subdirectory. Values such as `.`, `./`, `..`,
  absolute paths, and globs are rejected so approval and checks cannot be
  exempted for the whole repository.
- Budget caps trip on reaching the configured limit (`maxCostUsd: 1` trips
  at `$1.00`; `maxTurns: 2` allows two turns and stops before a third).
- Contained handoff activates only after linked-worktree, `agent/<runId>`,
  budget, and headless checks succeed. `PI_HARNESS_CONTAINED=1` alone is
  not enough.
- Contained sessions refuse `git` writes whose `-C`, `--git-dir`, `--work-tree`,
  `GIT_DIR`, or `GIT_WORK_TREE` target is outside the contained worktree.
  Headless ref-guard also blocks redirected `git commit` (`-C`, `--git-dir`,
  `--work-tree`, `GIT_DIR`, `GIT_WORK_TREE`) when the target repository HEAD
  is a protected ref or cannot be verified, and unwraps `npx` / `pnpx` /
  `bunx` before matching publish, merge, and push commands.
- Contained `write` and `edit` are confined to the canonical worktree root,
  including `../` paths, absolute paths, and symlinks that leave the worktree.
- `pi-harness run` and `pi-harness scan` apply the same untrusted-project trust
  policy as session gates. Untrusted `harness.json` cannot enable contained
  approval, auto-push, repo check commands, or a secret-scan allowlist.
- Protected-path checks treat `dd of=` as a write target and fail closed on
  `git apply`, `git am`, and `patch` unless every patch target is proven safe.
- Eval fixture paths cannot write outside the eval worktree.
- The launcher does not treat agent-writable `.pi/runs/*.handoff.json` as proof
  that checks passed. Default protected paths include `.pi/runs/`.

## [0.4.2] - 2026-12-26

### Fixed

- Default `protectedPaths` always include `.pi/harness.json` and `harness.json`
  alongside `.env`, `.git/`, and `node_modules/`. A project's `harness.json`
  may add paths and cannot remove these defaults. Writes, edits, and mutating
  bash commands against the config files are blocked, including when
  `approval.mode` is `"contained"`.
- Session gates snapshot the effective config at `session_start`, or on the
  first read if that event has not fired yet. Later on-disk edits to
  `.pi/harness.json` or `harness.json` do not change the active run.

## [0.4.1] - 2026-12-26

### Fixed

- `pi-harness run` symlinks a gitignored primary `node_modules` into the linked
  worktree so contained verification commands can run without `npm ci`. A
  local exclude keeps `git status` clean when ignore rules match only a real
  directory. Removal and prune unlink the symlink without touching the primary
  install.
- Created contained worktree paths are canonicalized so they match
  `git worktree list --porcelain` when the temp directory is a symlink.
- Headless `pi-harness run` starts Pi with `--no-extensions` plus `-e` for this
  package, and the extension registers once per process, so a globally installed
  older copy cannot double-log or reject `approval.mode: "contained"`.
- The launcher handoff artifact and stdout keep the session's real budget
  `used` / `remaining` numbers and always fill `resolved` from the launcher caps.
- Usage summary `Per-tool` and `Top 5 costly calls` follow Pi's turn sequence
  (`message_end` before tools, `turn_end` after) instead of attributing too early.
- Headless approval blocks no longer report `handoff ready` / exit `0`. They
  write `approval-blocked`, set handoff status `approval-blocked`, and exit `10`.
  The block hint names `approval.mode: "contained"` for contained worktree runs.

## [0.4.0] - 2026-12-26

### Added

- `pi-harness run`: contained headless Pi session in a named `agent/<runId>`
  worktree, with launcher budget defaults, wall-clock process kill, dirty-worktree
  inspection, opt-in `--push-branch`, and `pi-harness run prune`.
- Headless `ref-guard` extension: blocks protected-ref pushes and branch switches,
  merge, and publish when `ctx.hasUI === false`. Interactive sessions are unaffected.
- In-session `budget-gate`: enforces `budget.maxCostUsd`, `maxTurns`,
  `maxWallClockMs`, and `maxToolRetries`. Observation hooks record usage;
  the next `tool_call` is blocked and the run is aborted when a cap is hit.
  Interactive sessions with omitted budgets stay unlimited. `pi-harness run`
  honors CLI overrides and writes a `budget-exceeded` run-log event.
- Three-way `approval.mode`: `"required"` (default), `"contained"`, and `"off"`.
  Contained mode allows autonomous writes only in a verified `agent/<runId>`
  worktree with resolved budgets and no UI. Hard gates still apply. Untrusted
  projects reset `"contained"` to `"required"`.
- Contained-run `handoff-gate`: after checks-gate, writes
  `.pi/runs/<runId>.handoff.json` and `handoff` / `handoff-failed` run-log
  events. Reuses checks-gate results when the tree is unchanged, optionally
  runs the union of `handoff.evalTags` and `handoff.evalCaseIds` when
  `requireEval` is true, keeps dirty worktrees on disk without auto-commit,
  and pushes `agent/<runId>` only when handoff passes and push is opted in.

## [0.3.0] - 2026-12-19

### Added

- Multi-model / parallel worktree benchmarking for `pi-harness eval`:
  `--models` / `--model`, `--concurrency`, `--trials` (plus optional suite
  defaults in `.pi/evals.json`). Bounded-concurrency isolated worktrees,
  side-by-side comparison table (pass rate, mean rubric, tokens/cost,
  duration), and `comparison` aggregates in `--json`. Mock runner accepts
  the target model and emits deterministic synthetic usage for offline
  head-to-head runs.
- Offline weighted rubric scoring for eval cases: optional `rubric` /
  suite `defaultRubric` with per-grader or per-type weights and
  `passThreshold` (score 0–100). Breakdown in human and `--json` output;
  exit codes unchanged.
- Opt-in advisory LLM judge (`--llm-judge` or `EVAL_LLM_JUDGE=1` /
  `PI_HARNESS_EVAL_LLM_JUDGE=1`): records redacted advisory score/rationale
  only; never overrides deterministic pass/fail. Pluggable `fetch` transport
  (no new runtime deps).
- `pi-harness eval capture --run <id>`: synthesize a schema-valid eval case
  from correlated run-log + usage-meter JSONL (secret-redacted); exit `2` on
  missing run or existing file unless `--force`.
- `pi-harness eval` CLI: run tracked eval cases from `.pi/evals.json` (schema
  `schemas/evals.schema.json`) in isolated detached git worktrees with
  deterministic graders (command / file / gitDiff / harnessLog) and a mock
  runner for offline CI. Flags: `--list`, `--case`, `--json`, `--config`.
  Exit `0` all pass, `1` grading failure, `2` setup/config error. Eval fixtures
  may set `approval.mode: "off"` for headless runs; `secret-scan`,
  `protected-paths`, and trust policy stay enforced.
- Optional `components[].eval` check command: same shape as `test` / `lint` /
  `typecheck`, runs in the checks-gate retry loop when the component's files
  change, and is stripped by the trust policy in untrusted projects.
- Shared `runId` / `sessionId` (and `model` / `provider` when known) across
  run-log and usage-meter JSONL so task outcomes can be joined to token/cost
  usage.
- GitHub Pages overview site (`site/`): static HTML/CSS docs for gates, stack
  packs, overlays, and the GitHub-source quickstart, with a Pages deploy
  workflow.

### Changed

- CI: Actions `checkout` / `setup-node` bumped to `@v7` (Node 24 Actions
  runtime). Main job runs on Node 24; CLI smoke job on Node 22 (replacing
  EOL Node 20). Mock eval suite (`npm run eval`) runs on every CI build.

## [0.2.0] - 2026-12-10

### Added

- Opt-in strict checks: `"checks": { "strict": true }` in `harness.json`, or `pi-harness init --strict`.
  Lint checks then treat warnings as failures by adding the linter's own flag when the check runs
  (ESLint and `next lint` `--max-warnings 0`, oxlint `--deny-warnings`, Biome `--error-on-warnings`,
  RuboCop `--fail-level refactor`). Default behavior is unchanged: warnings do not fail the gate.
  The setting can be toggled without re-running init.

- `react` stack pack for React + TypeScript frontends that are not Next.js (Vite, Create React
  App and similar). `init` selects it for a `package.json` with `react` and `react-dom` and no
  `next`. Check commands (typecheck, lint, test) are built only from scripts and tools the
  project has, so a fresh Vite app starts with passing checks: `tsc -b` for the Vite
  solution-style `tsconfig.json`, the project's own `lint` and `test` scripts, and a
  `prettier --check` limited to modified files when Prettier is configured. Protects `.env*`,
  lockfiles, `vite.config.*` and build output.
- Overlays: a cross-cutting layer that adds an AGENTS.md fragment on top of a pack. `frontend`
  (React component rules, HTML semantics, CSS, WCAG 2.2 AA accessibility, client-side security)
  applies to the `react` and `next` packs. `tailwind` is detected independently of the pack
  (dependency, v3 `tailwind.config.*`, v4 `@import "tailwindcss"` or `@tailwindcss/*` plugin) and
  adds Tailwind v3 or v4 guidance, so it works on both `react` and `next`.
- `pi-harness init --pack react`, and an `Overlays:` line in the init output.

### Changed

- Next.js projects now also get the `frontend` overlay (and `tailwind` when detected) appended to
  their generated `AGENTS.md`. Their `harness.json` is unchanged.

### Fixed

- Next pack: when a project has no `typecheck` script, the fallback typecheck now runs
  `next typegen` before `npx tsc --noEmit`. Next 15.5+ declares globals such as `LayoutProps` in
  generated types (`.next/types`), which a fresh clone does not have, so a bare `tsc` failed on
  an untouched app.

## [0.1.0] - 2026-12-09

First public release. Install from GitHub source. The CLI command is `pi-harness`.
Bare `npx pi-harness` resolves an unrelated package.

### Added

- Core Pi extensions (#1): approval gate, protected paths, checks gate (runs test, lint and
  typecheck for the components an agent changed, with retries) and run log.
- Generic `/plan`, `/build`, `/verify`, `/review` and `/ship` prompts, and the `plan-first`,
  `test-first`, `careful-refactor` and `review-ai-diff` skills.
- `pi-harness init` (#2): detects Node, Next.js or Rails and writes `.pi/harness.json`,
  `AGENTS.md` and `docs/plans/`, with `--pack`, `--yes`, `--force` and `--dir`.
- Stack packs for Node, Next.js and Rails (#2).
- Secret-scan hard gate (#3): blocks secrets in file writes, bash commands, `git commit` and
  `git push`, using gitleaks when available and a built-in ruleset otherwise. Findings report
  file, line and rule only, never the value. Also adds `pi-harness scan` and a pre-commit hook
  installed by `init` (`--no-hooks` to skip), plus the `secret-hygiene` skill.
- Usage meter (#3): token and cost accounting with JSONL, summary, OTLP and Prometheus sinks.
- Trust policy (#4): in a project Pi has not trusted, `harness.json` can add protections but
  cannot weaken the gates or run its own check commands.
- MIT `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md` and a README written for newcomers (#5).
- Package `files` whitelist (no tests, fixtures or `.pi/` in the packed tree) and a
  `prepublishOnly` script that runs typecheck and the tests.
- `init` warns when the pre-commit hook it installed has no `pi-harness` binary to run, since
  every commit would fail until one is installed.

### Changed

- Hardened gates (#4): shell-aware command analysis (chains, `xargs`, `find -delete`,
  redirects), absolute-path and symlink-safe protected paths, and enforced `maxRetries`.
  Approval and run-log state now span continuations of one task.
- Rails pack: check commands only pass the test and lint directories that exist when they run.
  A fresh `rails new` app has no `test/jobs`, `test/lib` or `app/services`, and `rails test`,
  rspec and rubocop exit non-zero on a missing path, so the `services` and `lib` checks failed on
  every run. `test/services` is now covered for minitest.
- The `peerDependency` on `@earendil-works/pi-coding-agent` is now optional, so
  running the CLI with `npx` no longer downloads the whole Pi agent.
- The README, CLI help, `init` warning and pre-commit hook message use GitHub-source install
  commands.

### Fixed

- Running the installed `pi-harness` bin (`node_modules/.bin/pi-harness`, or `npx`) ran `init`
  twice; the second run failed with "already exists" and exit code 1.
- The gitleaks scanner passed `--no-git` to `gitleaks dir`, which gitleaks 8.19 and later
  reject. The scan then silently found nothing, so with a current gitleaks installed the
  secret-scan write gate let secrets through. A gitleaks run that fails now blocks instead.
- The untrusted-project secret-scan test used a low-entropy fake key that gitleaks ignores, so it
  failed on any machine with gitleaks installed.

[Unreleased]: https://github.com/flatanimals/pi-harness/compare/v0.4.5...HEAD
[0.4.5]: https://github.com/flatanimals/pi-harness/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/flatanimals/pi-harness/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/flatanimals/pi-harness/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/flatanimals/pi-harness/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/flatanimals/pi-harness/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/flatanimals/pi-harness/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/flatanimals/pi-harness/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/flatanimals/pi-harness/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/flatanimals/pi-harness/releases/tag/v0.1.0
