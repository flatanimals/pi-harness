# Run-Loop Containment for Headless Autonomous Runs

This plan breaks run-loop containment into 3–5 independently shippable slices. Each slice produces a small, reviewable PR that stacks cleanly on the previous.

---

## Background & Existing Primitives

### What already exists

| Area | File(s) | Capability |
|------|---------|------------|
| **Headless approval gate** | `src/extensions/approval-gate.ts` | Blocks writes/edits/mutating-bash when `ctx.hasUI === false` with `blocked-headless`; `approval.mode` is `"required"` \| `"off"`. Interactive abort returns `{ block: true, terminate: true, reason }` |
| **Worktree isolation (evals)** | `src/eval/worktree.ts` | `createEvalWorktree` adds a **detached** temp worktree (`git worktree add --detach`) and force-removes it in `finally`. No named branch is created |
| **Pi runner (evals)** | `src/eval/pi-runner.ts` | Spawns `pi -e <extensions> --print --no-session` with `cwd` and a timeout; passes `env: process.env` with no overlay hook |
| **Checks gate** | `src/extensions/checks-gate.ts` | On `agent_before_settle`, runs test/lint/typecheck/eval for files changed during the task; retries up to `checks.maxRetries` (default 2) by returning `{ continue: true, entries }`. When retries are exhausted it returns without failing the process |
| **Usage metering** | `src/extensions/usage-meter.ts` | Per-turn JSONL of tokens/cost via `turn_start`, `message_end`, `tool_execution_end`, `agent_settled`. Totals live in module state and are not exported |
| **Run logging** | `src/extensions/run-log.ts` | JSONL with `event: "start" \| "end"` only; records approval decisions, blocks, check results |
| **Protected paths** | `src/extensions/protected-paths.ts` | Hard gate on `.env`, `.git/`, `node_modules/`, plus user-defined patterns |
| **Secret scan** | `src/extensions/secret-scan.ts` | Blocks commit/push/write when secrets detected; uses `analyzeGitOps` from `src/secret-scan/git-ops.ts` |
| **Task lifecycle** | `src/extensions/lifecycle.ts` | `onTaskStart` / `agent_settled`; `generateRunId()`; `beginTaskIdentity()` currently always allocates a new id |
| **Eval security** | `src/eval/security.ts` | Force-enables secret-scan / run-log / usage in eval worktrees; fixtures may set `approval.mode: "off"` |
| **Eval cases / selection** | `src/eval/types.ts`, `src/eval/loader.ts` | Cases may carry `tags?: string[]`. `selectCases` filters by id only; unknown ids are a setup error. There is no tag selector today |
| **Config schema / trust** | `schemas/harness.schema.json`, `schemas/evals.schema.json`, `src/config/trust.ts` | Both schemas set `additionalProperties: false`. Untrusted projects reset any non-default `approval.mode` back to `"required"` |
| **CLI dispatcher** | `bin/pi-harness.mjs` | Dispatches `init`, `scan`, `eval` only |

Pi extension hooks used below (from `@earendil-works/pi-coding-agent`):

- `tool_call` may return `ToolCallEventResult`: `{ block?, reason?, terminate? }`. `terminate` is a hint and only stops the agent when every blocked result in the batch sets it.
- `turn_start` and `tool_execution_end` handlers return void.
- `message_end` may only replace the message (`MessageEndEventResult`).
- `agent_before_settle` / `turn_end` may return `{ continue?, entries? }`.
- `ExtensionContext` exposes `hasUI`, `cwd`, `abort()`, and `shutdown()`. `hasUI` is true in TUI and RPC modes.
- `HARNESS_EVENTS` today: `pi-harness:approval`, `pi-harness:check`, `pi-harness:block`. `BlockEvent.source` is `"protected-paths" | "secret-scan"`.

### Key gaps

1. **Worktree isolation is eval-only** — production headless runs operate in the caller checkout. Eval worktrees are detached and discarded, so they cannot be reused as-is for a handoff branch.
2. **No hard budgets** — `checks.maxRetries` caps check retries only. Nothing enforces cost, turns, or wall-clock on the task.
3. **Headless approval fails closed with no contained path** — a blocked headless run stops; evals work around this with `approval.mode: "off"`.
4. **Checks gate fires on settle only** — exhausted retries still settle; there is no structured fail-closed handoff and no suite-eval gate before a branch is offered for review.
5. **Human ship decision is implicit** — nothing stops a credentialed agent from pushing `main`, merging, or publishing.

---

## Decisions

These close the previous open questions. Slice specs below are written to match them.

1. **Dirty worktree:** Do not auto-commit. If the worktree is dirty at exit, leave it on disk and print the worktree path plus a `git status` summary in the run report. Clean runs remove the worktree and keep the local `agent/<runId>` branch.
2. **Budget precedence:** CLI flags override `harness.json`. No `--strict-config` flag. Log the resolved effective budget at run start.
3. **Handoff eval selection:** Union of `handoff.evalTags` matches and `handoff.evalCaseIds`. If neither is set, run the full default suite. This applies only when `handoff.requireEval` is true.
4. **Branch push:** Local-only by default, including after a successful handoff. Push `agent/<runId>` only when `--push-branch` is passed or `handoff.pushBranch` is true.
5. **Ref-guard without the launcher:** Activate whenever `ctx.hasUI === false`, unless `refGuard.enabled` is false. Raw headless Pi sessions get the protected-ref fence even without `pi-harness run`. Interactive TUI/RPC sessions (`hasUI === true`) are unaffected.

---

## Slice 1: `pi-harness run` Launcher + Extension Ref Guard

**Goal:** Provide a first-class CLI command that creates a named-branch worktree, spawns headless Pi inside it, keeps committed work inspectable after a clean exit, and enforces git ref protection via an extension guard. This command is the single-worker primitive for any future orchestrator.

### Design rationale

A Pi extension loads *after* Pi has already started in its `cwd`, so worktree creation cannot live purely inside an extension. Instead:

1. **Launcher (`pi-harness run`)** — Creates the worktree on `agent/<runId>`, spawns Pi, preserves the local branch, and removes the worktree directory only when the tree is clean.
2. **Extension guard (`ref-guard`)** — Blocks pushes/checkouts/updates of protected refs whenever the session has no dialog UI.

`createEvalWorktree` must not be called unchanged: it detaches HEAD and force-deletes the tree, which would drop uncommitted work and leave no `agent/<runId>` ref.

### Scope

#### CLI launcher: `src/cli/run.ts` + `bin/pi-harness.mjs`

- New command: `pi-harness run [--prompt <text>] [--prompt-file <path>] [--base-ref <ref>] [--push-branch]`
- Wire `run` into `bin/pi-harness.mjs` (today unknown commands exit 1).
- Create a worktree with a **named branch**: `git worktree add -b agent/<runId> <tmp> <baseRef>`.
- `runId` from `generateRunId()` in `src/extensions/lifecycle.ts`. Stamp:
  ```
  PI_HARNESS_CONTAINED=1
  PI_HARNESS_RUN_ID=<runId>
  PI_HARNESS_BRANCH=agent/<runId>
  PI_HARNESS_BASE_REF=<baseRef>
  ```
- Extend `beginTaskIdentity` (or equivalent) so a contained session reuses `PI_HARNESS_RUN_ID`. Otherwise the branch name and run-log/usage `runId` diverge.
- Spawn headless Pi with `cwd` inside the worktree. Reuse `runPiSession` patterns, but overlay the containment env (today `pi-runner.ts` forwards `process.env` only) and do not hard-code eval-only flags if production runs need a different session mode.
- On exit:
  - Keep the local `agent/<runId>` branch in the parent repo so commits remain inspectable.
  - **Clean worktree:** remove the worktree directory. Do not use eval-style `worktree remove --force` as the default.
  - **Dirty worktree:** do not auto-commit and do not remove the worktree. Print the worktree path and a `git status` summary in the run report so the tree can be inspected.
  - Push `agent/<runId>` only when `--push-branch` is set or `handoff.pushBranch` is true. Default is local-only, including after a later successful handoff (Slice 4). Until Slice 4 lands, `--push-branch` may push after a successful contained session. Merge and publish stay blocked (Slice 5).
- Exit codes are run-specific (success, budget exceeded, checks/eval failed, blocked, setup error, dirty worktree left for inspection). Do not reuse `EVAL_EXIT` (`0` pass / `1` grading fail / `2` setup).

#### Extension guard: `src/extensions/ref-guard.ts`

- Active when `ctx.hasUI === false`, unless `refGuard.enabled` is false. This covers both `pi-harness run` and a raw headless Pi session. `PI_HARNESS_CONTAINED=1` is **not** required for the fence.
- Interactive TUI and RPC sessions (`hasUI === true`) are unaffected.
- Block `git push`, `git checkout`, `git switch`, and ref updates that target `containment.protectedRefs` (default `main`, `master`, `release/*`).
- Detect git subcommands with the quote-aware parser already used by secret-scan (`analyzeGitOps` / `parseGit` in `src/secret-scan/git-ops.ts`). `analyzeBashCommand` only classifies mutating vs read-only; it does not extract target refs. `git checkout` / `git switch` / `git push` are mutating under the current git classifier, but `git push origin main` vs `git push origin agent/<runId>` cannot be distinguished without parsing args.
- Register with the hard gates in `src/extensions/index.ts` (before approval-gate), same order as protected-paths and secret-scan.
- Extend `BlockEvent.source` with `"ref-guard"` and emit `HARNESS_EVENTS.block`.
- Config:
  ```ts
  refGuard?: {
    enabled?: boolean;          // default true; ignored (forced on) in untrusted projects
  }
  containment?: {
    protectedRefs?: string[];   // default ["main", "master", "release/*"]
  }
  ```
- Update `src/config/types.ts`, `src/config/loader.ts`, and `schemas/harness.schema.json` (`additionalProperties: false` will reject unknown keys).
- `refGuard.enabled: false` weakens a gate. Untrusted projects must ignore that setting, same pattern as `approval.mode: "off"`.

### Reuses

- `src/eval/worktree.ts` — temp-dir + `assertGitRepo` + cleanup/prune helpers; **not** `--detach` / force-remove as the production default
- `src/eval/pi-runner.ts` — spawn / timeout / artifact capture; add env overlay
- `src/secret-scan/git-ops.ts` — git subcommand parsing
- `src/utils/bash-analyzer.ts` — mutating vs read-only classification only
- `src/extensions/lifecycle.ts` — `generateRunId()`
- `ctx.hasUI` — same headless signal approval-gate already uses

### Acceptance criteria

- [ ] `pi-harness run --prompt "..."` creates a named-branch worktree, spawns Pi, and leaves `agent/<runId>` in the parent repo
- [ ] Clean exit removes the worktree directory and keeps `agent/<runId>`
- [ ] Dirty exit leaves the worktree on disk, does not auto-commit, and prints the worktree path plus `git status` in the run report
- [ ] Generated branch name follows `agent/<runId>` and matches run-log `runId` via `PI_HARNESS_RUN_ID`
- [ ] Containment env vars are set in the spawned Pi process
- [ ] `git push origin main` and `git checkout main` are blocked by ref-guard with an actionable error when `ctx.hasUI === false`
- [ ] The same protected-ref blocks apply to a raw headless Pi session without `pi-harness run`
- [ ] `refGuard.enabled: false` disables the fence in a trusted project; untrusted projects cannot disable it
- [ ] `git push origin agent/<runId>` is not treated as a protected-ref push
- [ ] Default run does not push; `--push-branch` pushes only `agent/<runId>`
- [ ] Interactive TUI/RPC sessions (`hasUI === true`) are unaffected by ref-guard
- [ ] `bin/pi-harness.mjs` dispatches `run`

### Non-goals

- Full sandbox (seccomp, namespaces); this is a git-level fence, not OS-level.
- Blocking all network; only ref protection.
- Orchestrator / multi-worker coordination.
- Changing eval worktrees; they stay detached and disposable.
- Auto-committing leftover files onto `agent/<runId>`.

---

## Slice 2: Hard Budgets (Cost / Turns / Wall-Clock / Retries)

**Goal:** Enforce configurable hard limits that stop the run cleanly when exceeded.

### Scope

- New extension: `src/extensions/budget-gate.ts`
- Config additions (schema + loader + types):
  ```ts
  budget?: {
    maxCostUsd?: number;      // e.g. 5.00
    maxTurns?: number;        // e.g. 50
    maxWallClockMs?: number;  // e.g. 30 * 60 * 1000
    maxToolRetries?: number;  // per-tool retry cap (distinct from checks.maxRetries)
  }
  ```
- **Observe** on hooks that already exist for metering: `onTaskStart` (reset + wall-clock origin), `turn_start` (turn count), `message_end` (cost from usage), `tool_execution_end` (tool retry accounting). These handlers cannot return `{ block, terminate }`.
- **Enforce** on the next `tool_call`: `{ block: true, terminate: true, reason }`. If a limit is hit with no further tool call, call `ctx.abort()`. Optionally refuse `agent_before_settle` continuation (`continue` unset) so checks-gate cannot start another retry loop after the budget is gone.
- Cost totals: export a snapshot from usage-meter or recompute from the same `usageFromMessage` path. Do not scrape usage JSONL as the live source of truth.
- Structured exit report: extend run-log beyond `"start" | "end"` (for example `event: "budget-exceeded"`) with which budget hit and final totals.
- CLI pass-through on `pi-harness run`: `--max-cost`, `--max-turns`, `--max-wall-clock`.
- **Precedence:** CLI flags override `harness.json`. There is no `--strict-config` flag.
- At run start, log the resolved effective budget (config values after CLI overrides) to the run report / run-log for auditability.

### Reuses

- `src/extensions/usage-meter.ts` / `src/usage/attribution.ts` (`usageFromMessage`)
- `src/extensions/lifecycle.ts` (`onTaskStart`)
- `ToolCallEventResult.terminate` as already used by approval-gate abort

### Acceptance criteria

- [ ] Run terminates cleanly when any configured budget is exceeded
- [ ] Observation hooks only record; blocking uses `tool_call` and/or `ctx.abort()`
- [ ] After a budget trip, checks-gate does not request another continuation
- [ ] Run-log records which budget hit and final totals
- [ ] Budgets default to unlimited when omitted
- [ ] CLI flags override harness.json budget values
- [ ] No `--strict-config` flag is added
- [ ] Run start logs the resolved effective budget
- [ ] Tests cover each budget type independently

### Non-goals

- Dynamic budget adjustment mid-run.
- Quota management across multiple runs.
- A config-lock flag that ignores CLI budget overrides.

---

## Slice 3: Three-Way `approval.mode` with Contained Autonomy

**Goal:** Unify headless approval into a single three-way enum, enabling contained autonomous writes only inside a `pi-harness run` worktree with hard budgets active.

### Design rationale

Pre-v1, do not add `approval.headlessBehavior`. `approval.mode` becomes `"required" | "contained" | "off"`:

| Mode | Behavior |
|------|----------|
| `"required"` | Default. Interactive approval; fails closed when `ctx.hasUI === false`. |
| `"contained"` | Autonomous writes allowed **only when** the containment marker is set, at least one hard budget is active, and `ctx.hasUI === false`. Otherwise fails closed. |
| `"off"` | Explicit opt-out. Unchanged. Still ignored in untrusted projects by `restrictUntrustedConfig`. |

Ref-guard (Slice 1) is independent of this enum: it activates on `ctx.hasUI === false` even when approval is `"off"` or the session was not started by `pi-harness run`. Contained writes still require the launcher marker.

### `"contained"` mode details

**Activation requirements** (all must be true, else fails closed):

- `PI_HARNESS_CONTAINED=1`
- At least one of `budget.maxCostUsd`, `budget.maxTurns`, `budget.maxWallClockMs` is set (after CLI overrides)
- `ctx.hasUI === false`

**When active:**

- Normal repo `write` / `edit` calls pass (not limited to `exemptPaths` or already-dirty files).
- These gates still hold:
  - `protected-paths.ts`
  - `secret-scan.ts`
  - `ref-guard.ts` (Slice 1)
- Mutating bash:
  - Read-only commands pass (existing `analyzeBashCommand` behavior)
  - Configured check commands pass (`isConfiguredCheckCommand`)
  - `containment.allowedCommands` patterns pass
  - Git add/commit on the contained worktree pass (secret-scan still applies)
  - Push of `PI_HARNESS_BRANCH` remains opt-in (`--push-branch` / `handoff.pushBranch`); Slice 4 additionally requires a successful handoff before that push. Pushes to protected refs stay blocked
  - Destructive / external commands stay blocked (`rm -rf`, hook bypass, merge, publish, unrecognized mutators) unless explicitly allowlisted
- New approval decision value such as `"contained"` (today: `approved | rejected | aborted | blocked-headless`). Optional event `pi-harness:approval-contained`.

**When requirements are not met:** fail closed and write a structured exit report listing missing containment requirements and the blocked action.

`"contained"` is a weakening of the default approval gate. In untrusted projects, `restrictUntrustedConfig` must reset it to `"required"`, same as `"off"`.

Eval fixtures that currently set `approval.mode: "off"` keep working. `"contained"` is not a substitute for evals unless the eval runner also stamps the containment env and budgets. Eval fixtures with `"off"` still hit ref-guard when `hasUI` is false, unless the fixture's trusted test config sets `refGuard.enabled: false`.

### Scope

- Extend `src/extensions/approval-gate.ts` and `ApprovalConfig.mode`
- Update `schemas/harness.schema.json` and `schemas/evals.schema.json` enums
- Update `src/config/trust.ts` so untrusted `"contained"` falls back to `"required"`
- Config:
  ```ts
  approval?: {
    mode?: "required" | "contained" | "off";  // default "required"
    exemptPaths?: string[];
  }
  containment?: {
    protectedRefs?: string[];
    allowedCommands?: string[];
  }
  ```
- Structured exit report on block (extends run-log)

### Reuses

- Existing `ctx.hasUI` check
- `isPathExempt`, `isConfiguredCheckCommand`
- Slice 1 containment env (for contained writes only)
- Slice 2 budget-active check, using the resolved effective budget

### Acceptance criteria

- [ ] `"required"` behavior unchanged (default)
- [ ] `"contained"` fails closed when `PI_HARNESS_CONTAINED` is unset
- [ ] `"contained"` fails closed when no hard budget is configured
- [ ] `"contained"` allows ordinary writes when activation requirements are met
- [ ] `protected-paths`, `secret-scan`, and `ref-guard` still block in `"contained"` mode
- [ ] Contained runs can `git commit` on `agent/<runId>`; they cannot push protected refs
- [ ] Mutating bash outside checks / allowlist / contained git write path still blocks
- [ ] Untrusted projects cannot enable `"contained"`
- [ ] Schema rejects unknown `approval.mode` values
- [ ] Exit report lists missing containment requirements when failing closed
- [ ] `"off"` behavior unchanged
- [ ] Raw headless `"off"` sessions still cannot push or check out protected refs while ref-guard is enabled

### Non-goals

- Async approval queues or webhooks.
- Approval persistence across runs.
- Replacing evals' `approval.mode: "off"` fixtures in this slice.
- Treating `"contained"` as active in a raw headless session that lacks the launcher marker.

---

## Slice 4: Eval / Checks Gate Before PR Handoff

**Goal:** Before a contained run is treated as ready for review, verify configured checks and optional suite evals; if the budget is already exhausted, stop with the Slice 2 exit report instead of retrying.

### Scope

- New extension: `src/extensions/handoff-gate.ts`
- Config:
  ```ts
  handoff?: {
    requireChecks?: boolean;   // default true
    requireEval?: boolean;     // default false (opt-in)
    evalCaseIds?: string[];    // explicit case ids to include
    evalTags?: string[];       // cases whose tags intersect this list
    pushBranch?: boolean;      // default false; local-only unless CLI --push-branch
  }
  ```
- **Primary trigger: `agent_before_settle`**, after checks-gate. Today checks-gate returns without `continue` once `retries >= maxRetries`, and the task still settles. Handoff-gate must treat remaining check failures as a failed handoff and write a structured report. Gating only on `git push` is insufficient: the agent can settle without pushing.
- **Secondary trigger: `git push` of `agent/<runId>`**. Re-run or reuse the last handoff result; block the push if checks/evals failed. Push remains opt-in (`--push-branch` or `handoff.pushBranch: true`) even after a successful handoff.
- If the budget is already exceeded, skip further check retries and emit the budget report (`status: "budget-exceeded"`), not a checks retry.
- Optional evals (`requireEval: true`): call `runEvalCase` / `runEvalSuite` from `src/eval/runner.ts`. Those helpers create **their own** detached eval worktrees; they do not reuse the agent worktree. That is intended.
- **Eval selection (union):**
  - If `evalTags` is set, include cases whose `tags` intersect that list.
  - If `evalCaseIds` is set, include those ids as well.
  - If neither is set, run the full default suite.
  - Unknown `evalCaseIds` are a setup error, matching `selectCases` today.
  - `selectCases` currently filters by id only; tag matching is new handoff logic. Case files already support `tags`.
- Structured exit report:
  ```ts
  {
    status: "blocked-at-handoff" | "budget-exceeded" | "ready" | "dirty-worktree",
    branch: "agent/<runId>",
    worktreePath?: string,          // present when a dirty worktree is left on disk
    gitStatusSummary?: string,
    checksRan: [...],
    checksFailed: [...],
    evalsRan: [...],
    evalsFailed: [...],
    budgetRemaining: { cost, turns, wallClock },
  }
  ```
- Write the report to run-log and stdout/stderr. Contained launcher exit code reflects the report status.
- Schema + loader + types for `handoff`.
- Mock eval sessions currently register approval/run-log/usage but not checks-gate; handoff tests that need checks must register checks-gate explicitly.

### Reuses

- `src/extensions/checks-gate.ts` (extract a callable check runner; keep `agent_before_settle` retry behavior)
- `src/eval/runner.ts` `runEvalCase` / `runEvalSuite`
- `src/eval/types.ts` `EvalCase.tags`
- `src/eval/loader.ts` `selectCases` for id lookup / unknown-id errors
- Slice 2 budget snapshot
- Slice 1 branch env (`PI_HARNESS_BRANCH`) and dirty-worktree report fields

### Acceptance criteria

- [ ] Settle with failing checks after `maxRetries` produces `blocked-at-handoff`, not a silent success
- [ ] Push of `agent/<runId>` is blocked when handoff failed
- [ ] Successful handoff does not push unless `--push-branch` or `handoff.pushBranch: true`
- [ ] `requireEval: true` with neither `evalTags` nor `evalCaseIds` runs the full default suite
- [ ] `evalTags` and `evalCaseIds` together select the union of matching cases
- [ ] Unknown `evalCaseIds` fail setup
- [ ] Budget-exceeded runs emit the budget report and do not start another checks retry
- [ ] Dirty worktree path and `git status` summary appear in the run report
- [ ] Structured exit report written on block
- [ ] Clean pass-through when required gates pass
- [ ] Budget remaining included in the exit report

### Non-goals

- Full CI integration (local pre-handoff validation only).
- Automatic PR creation, merge, or publish.
- Reusing the agent worktree as the eval worktree.
- Changing `pi-harness eval --case` selection; tag union is for handoff only unless a later slice extends the eval CLI.

---

## Slice 5: Human Ship Decision Enforcement

**Goal:** Headless autonomous runs stop at a verified local branch; humans own merge and publish.

### Scope

- Extend `src/extensions/ref-guard.ts`:
  - Block merge: `git merge`, `gh pr merge`, and equivalent forge merge commands
  - Block publish: `npm publish`, `docker push`, and configured extras
- Same activation as Slice 1: `ctx.hasUI === false`, unless `refGuard.enabled` is false. `PI_HARNESS_CONTAINED` is not required.
- `analyzeBashCommand` does not special-case `gh`; unrecognized commands are treated as mutating, which is not the same as a dedicated merge/publish fence. Match these commands explicitly (same parser family as git-ops).
- Keep protected-ref push blocks from Slice 1 even when `approval.mode` is `"off"`.
- Allow push of `agent/<runId>` only after Slice 4 handoff succeeds (or when handoff is not required) **and** push is opted in. Do not treat feature-branch push as merge/publish. Successful handoff alone does not push.
- Config:
  ```ts
  containment?: {
    protectedRefs?: string[];
    allowedCommands?: string[];
    blockMerge?: boolean;      // default true
    blockPublish?: boolean;    // default true
  }
  ```
- On `agent_settled`, record whether a merge/publish was attempted and blocked.
- Schema + loader + types.
- Untrusted projects cannot disable merge/publish blocks by turning ref-guard off.

### Reuses

- Slice 1 ref-guard and `ctx.hasUI` activation
- `src/secret-scan/git-ops.ts` parser style for command matching
- `HARNESS_EVENTS.block`

### Acceptance criteria

- [ ] `git merge` blocked when `hasUI === false`, ref-guard enabled, and `blockMerge: true`
- [ ] `gh pr merge` blocked under the same conditions
- [ ] `npm publish` / `docker push` blocked when `hasUI === false`, ref-guard enabled, and `blockPublish: true`
- [ ] Run-log records attempted merge/publish with block reason
- [ ] Blocks apply to raw headless sessions, not only `pi-harness run`
- [ ] Interactive TUI/RPC sessions are unaffected
- [ ] Successful handoff leaves `agent/<runId>` local unless push is opted in; it still cannot merge or publish

### Non-goals

- Blocking all external side-effects (email, chat, etc.).
- Post-merge rollback.
- Performing the human merge or publish.
- Pushing the feature branch by default after handoff.

---

## Implementation Order

```
Slice 1 (pi-harness run + ref-guard)
    ↓
Slice 2 (hard budgets)
    ↓
Slice 3 (contained approval mode)   ← requires Slice 1 (containment env)
    │                                  and Slice 2 (at least one budget active)
    ↓
Slice 4 (handoff gate)              ← requires Slice 1 (branch identity)
    │                                  and Slice 2 (budget-exceeded short-circuit)
    ↓
Slice 5 (human ship)                ← requires Slice 1 (ref-guard)
                                       and Slice 4 (feature-branch push only after handoff, and only when opted in)
```

**Dependency summary:**

- Slice 1 and Slice 2 can be developed in parallel. Slice 2 is useful in interactive sessions too; contained approval requires both.
- Slice 3 depends on Slice 1 (containment env) and Slice 2 (budget-active check). Ref-guard itself does not wait on Slice 3.
- Slice 4 depends on Slice 1 (branch identity) and Slice 2 (budget reporting / no retry after trip).
- Slice 5 depends on Slice 1 (extends ref-guard) and Slice 4 (do not push a failed handoff).

**Recommended order:** 1 → 2 → 3 → 4 → 5, or 1+2 in parallel → 3 → 4 → 5.

---

## Consolidated Config Shape

After all slices, `harness.json` gains these fields. Each slice that adds a field must update `src/config/types.ts`, `src/config/loader.ts`, `schemas/harness.schema.json`, and (for `approval.mode`) `schemas/evals.schema.json`. Untrusted-project policy in `src/config/trust.ts` must treat `"contained"` as a weakening setting, and must ignore `refGuard.enabled: false`.

```ts
{
  // Existing fields...
  approval?: {
    mode?: "required" | "contained" | "off";  // default "required"
    exemptPaths?: string[];
  },
  budget?: {
    maxCostUsd?: number;
    maxTurns?: number;
    maxWallClockMs?: number;
    maxToolRetries?: number;
  },
  refGuard?: {
    enabled?: boolean;            // default true; headless sessions only
  },
  containment?: {
    protectedRefs?: string[];     // default ["main", "master", "release/*"]
    allowedCommands?: string[];   // extra bash allowlist in contained mode
    blockMerge?: boolean;         // default true
    blockPublish?: boolean;       // default true
  },
  handoff?: {
    requireChecks?: boolean;      // default true
    requireEval?: boolean;        // default false
    evalCaseIds?: string[];
    evalTags?: string[];
    pushBranch?: boolean;         // default false
  }
}
```
