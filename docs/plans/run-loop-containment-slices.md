# Run-Loop Containment for Headless Autonomous Runs

This plan breaks run-loop containment into four independently shippable slices. Each slice produces a small, reviewable PR that stacks cleanly on the previous.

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
| **Protected paths** | `src/extensions/protected-paths.ts` | Hard gate on `.env`, `.git/`, `node_modules/`, plus user-defined patterns. Documented as best-effort, not a security boundary |
| **Secret scan** | `src/extensions/secret-scan.ts` | Blocks commit/push/write when secrets detected; uses `analyzeGitOps` from `src/secret-scan/git-ops.ts` |
| **Task lifecycle** | `src/extensions/lifecycle.ts` | `onTaskStart` / `agent_settled`; `generateRunId()`; `beginTaskIdentity()` currently always allocates a new id |
| **Eval security** | `src/eval/security.ts` | Force-enables secret-scan / run-log / usage in eval worktrees; fixtures may set `approval.mode: "off"` |
| **Eval mock session** | `src/eval/mock-session.ts` | Sets `hasUI: true` so usage summaries do not spam stdout. A `hasUI === false` fence would **not** fire in mock evals today |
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
2. **No hard budgets** — `checks.maxRetries` caps check retries only. Nothing enforces cost, turns, or wall-clock on the task. A hung tool may never emit another hook.
3. **Headless approval fails closed with no contained path** — a blocked headless run stops; evals work around this with `approval.mode: "off"`.
4. **Checks gate fires on settle only** — exhausted retries still settle; there is no structured fail-closed handoff and no suite-eval gate before a branch is offered for review.
5. **Human ship decision is implicit** — nothing stops a credentialed agent from pushing `main`, merging, or publishing.

---

## Decisions

1. **Dirty worktree:** Do not auto-commit. If the worktree is dirty at exit, leave it on disk and print the worktree path plus a `git status` summary. State that the handoff is incomplete: uncommitted files are not on `agent/<runId>`. Clean runs remove the worktree and keep the local branch.
2. **Budget precedence:** CLI flags override `harness.json`. No `--strict-config` flag. Log the resolved effective budget at run start. `pi-harness run` applies default cost, turn, and wall-clock caps when the project omits them.
3. **Handoff eval selection:** `requireEval` stays false by default. When it is true, require `evalTags` and/or `evalCaseIds` and run their union. Do not run the full default suite from a per-task handoff.
4. **Branch push:** Local-only by default, including after a successful handoff. Push `agent/<runId>` only when `--push-branch` is passed or `handoff.pushBranch` is true.
5. **Ref-guard without the launcher:** Activate whenever `ctx.hasUI === false`, unless `refGuard.enabled` is false. Raw headless Pi sessions get the protected-ref / merge / publish fence even without `pi-harness run`. Interactive TUI/RPC sessions (`hasUI === true`) are unaffected.
6. **Containment proof:** `PI_HARNESS_CONTAINED=1` is metadata, not a trust boundary. Contained writes also require a linked worktree whose current branch is `agent/<runId>`.
7. **Human ship fence ships with Slice 1:** merge and publish blocks land in the same ref-guard as protected refs. There is no separate Slice 5.
8. **Bash parsing is best-effort:** the real containment is the worktree, budgets, secret-scan, and the no-merge/no-publish fence.

---

## Slice 1: `pi-harness run` Launcher + Ref / Ship Guard

**Goal:** Provide a first-class CLI command that creates a named-branch worktree, spawns headless Pi inside it, applies default budgets and a process wall-clock kill, keeps committed work inspectable after a clean exit, and enforces git ref, merge, and publish protection on headless sessions. This command is the single-worker primitive for any future orchestrator.

### Design rationale

A Pi extension loads *after* Pi has already started in its `cwd`, so worktree creation cannot live purely inside an extension. Instead:

1. **Launcher (`pi-harness run`)** — Creates the worktree on `agent/<runId>`, stamps metadata env, applies default budgets, spawns Pi, and kills the process if wall-clock is exceeded.
2. **Extension guard (`ref-guard`)** — Blocks protected-ref updates, merge, and publish whenever the session has no dialog UI.

`createEvalWorktree` must not be called unchanged: it detaches HEAD and force-deletes the tree, which would drop uncommitted work and leave no `agent/<runId>` ref.

### Scope

#### CLI launcher: `src/cli/run.ts` + `bin/pi-harness.mjs`

- New command: `pi-harness run [--prompt <text>] [--prompt-file <path>] [--base-ref <ref>] [--push-branch] [--max-cost <usd>] [--max-turns <n>] [--max-wall-clock <duration>]`
- Wire `run` into `bin/pi-harness.mjs` (today unknown commands exit 1).
- Create a worktree with a **named branch**: `git worktree add -b agent/<runId> <tmp> <baseRef>`.
- `runId` from `generateRunId()` in `src/extensions/lifecycle.ts`. Stamp metadata:
  ```
  PI_HARNESS_CONTAINED=1
  PI_HARNESS_RUN_ID=<runId>
  PI_HARNESS_BRANCH=agent/<runId>
  PI_HARNESS_BASE_REF=<baseRef>
  ```
- Extend `beginTaskIdentity` (or equivalent) so a contained session reuses `PI_HARNESS_RUN_ID`. Otherwise the branch name and run-log/usage `runId` diverge.
- Resolve the effective budget before spawn: CLI flags override `harness.json`; omitted cost/turn/wall-clock fields take launcher defaults (`maxCostUsd: 5`, `maxTurns: 50`, `maxWallClockMs: 1800000`). Log the resolved budget at start.
- Spawn headless Pi with `cwd` inside the worktree. Reuse `runPiSession` patterns, overlay the containment env (today `pi-runner.ts` forwards `process.env` only), and enforce wall-clock by killing the Pi process, same pattern as the eval runner timeout. Extension budget-gate (Slice 2) is the in-session tripwire; the launcher kill is the hard stop if a tool hangs.
- On exit:
  - Keep the local `agent/<runId>` branch in the parent repo so commits remain inspectable.
  - **Clean worktree:** remove the worktree directory. Do not use eval-style `worktree remove --force` as the default.
  - **Dirty worktree:** do not auto-commit and do not remove the worktree. Print the worktree path and a `git status` summary. Mark the handoff incomplete: uncommitted files are not on `agent/<runId>`.
  - Push `agent/<runId>` only when `--push-branch` is set or `handoff.pushBranch` is true. Default is local-only. Until Slice 4 lands, `--push-branch` may push after a successful contained session. Merge and publish stay blocked.
- Add `pi-harness run prune` to remove leftover contained worktrees whose branches still exist in the parent repo. Do not delete `agent/<runId>` refs.
- Exit codes are run-specific (success, budget exceeded, checks/eval failed, blocked, setup error, dirty worktree left for inspection). Do not reuse `EVAL_EXIT` (`0` pass / `1` grading fail / `2` setup).

#### Extension guard: `src/extensions/ref-guard.ts`

- Active when `ctx.hasUI === false`, unless `refGuard.enabled` is false. This covers both `pi-harness run` and a raw headless Pi session. `PI_HARNESS_CONTAINED=1` is **not** required for the fence.
- Interactive TUI and RPC sessions (`hasUI === true`) are unaffected.
- Block:
  - `git push`, branch-switching `git checkout` / `git switch`, and ref updates that target `containment.protectedRefs` (default `main`, `master`, `release/*`)
  - merge: `git merge`, `gh pr merge`, and equivalent forge merge commands
  - publish: `npm publish`, `docker push`, and configured extras
- Parse git with the quote-aware helpers in `src/secret-scan/git-ops.ts`, extended as needed. `analyzeBashCommand` only classifies mutating vs read-only. Distinguish:
  - `git checkout main` / `git switch main` (protected branch switch) from `git checkout -- file` / `git checkout HEAD -- file` (file restore)
  - `git checkout -b` / `git switch -c` (create branch; allowed when the new name is not protected)
  - `git push origin main` from `git push origin agent/<runId>`
- `analyzeBashCommand` does not special-case `gh`. Match merge/publish commands explicitly.
- Register with the hard gates in `src/extensions/index.ts` (before approval-gate), same order as protected-paths and secret-scan.
- Extend `BlockEvent.source` with `"ref-guard"` and emit `HARNESS_EVENTS.block`.
- Config:
  ```ts
  refGuard?: {
    enabled?: boolean;          // default true; ignored (forced on) in untrusted projects and eval security
  }
  containment?: {
    protectedRefs?: string[];   // default ["main", "master", "release/*"]
    blockMerge?: boolean;       // default true
    blockPublish?: boolean;     // default true
  }
  ```
- Update `src/config/types.ts`, `src/config/loader.ts`, and `schemas/harness.schema.json` (`additionalProperties: false` will reject unknown keys).
- `refGuard.enabled: false` weakens a gate. Untrusted projects must ignore that setting. `src/eval/security.ts` must also force ref-guard on and ignore fixture attempts to disable it, same pattern as secret-scan.
- Mock eval sessions currently set `hasUI: true`, so this fence would not fire there. Pi-runner evals use `--print` and **will** hit the fence. Slice 1 tests must cover both paths. Do not flip mock `hasUI` in this slice unless a later eval change needs it.

### Reuses

- `src/eval/worktree.ts` — temp-dir + `assertGitRepo` + cleanup/prune helpers; **not** `--detach` / force-remove as the production default
- `src/eval/pi-runner.ts` — spawn / timeout / artifact capture; add env overlay and reuse process-kill timeout
- `src/secret-scan/git-ops.ts` — git subcommand parsing, extended for checkout/switch/push targets
- `src/utils/bash-analyzer.ts` — mutating vs read-only classification only
- `src/extensions/lifecycle.ts` — `generateRunId()`
- `ctx.hasUI` — same headless signal approval-gate already uses
- `src/eval/security.ts` — force-on pattern for gates fixtures must not weaken

### Acceptance criteria

- [ ] `pi-harness run --prompt "..."` creates a named-branch worktree, spawns Pi, and leaves `agent/<runId>` in the parent repo
- [ ] Clean exit removes the worktree directory and keeps `agent/<runId>`
- [ ] Dirty exit leaves the worktree on disk, does not auto-commit, prints path plus `git status`, and marks handoff incomplete
- [ ] `pi-harness run prune` removes leftover worktrees and leaves `agent/<runId>` refs intact
- [ ] Generated branch name follows `agent/<runId>` and matches run-log `runId` via `PI_HARNESS_RUN_ID`
- [ ] Launcher applies default cost/turn/wall-clock caps when omitted and logs the resolved budget
- [ ] Launcher kills the Pi process when wall-clock is exceeded
- [ ] `git push origin main`, `git checkout main`, `git merge`, `gh pr merge`, `npm publish`, and `docker push` are blocked when `ctx.hasUI === false`
- [ ] `git checkout -- file` is not treated as a protected branch switch
- [ ] The same blocks apply to a raw headless Pi session without `pi-harness run`
- [ ] `refGuard.enabled: false` disables the fence in a trusted non-eval project; untrusted projects and eval security cannot disable it
- [ ] `git push origin agent/<runId>` is not treated as a protected-ref push
- [ ] Default run does not push; `--push-branch` pushes only `agent/<runId>`
- [ ] Interactive TUI/RPC sessions (`hasUI === true`) are unaffected by ref-guard
- [ ] `bin/pi-harness.mjs` dispatches `run`

### Non-goals

- Full sandbox (seccomp, namespaces); this is a git-level fence, not OS-level.
- Blocking all network; only ref / merge / publish protection.
- Orchestrator / multi-worker coordination.
- Changing eval worktrees; they stay detached and disposable.
- Auto-committing leftover files onto `agent/<runId>`.
- Treating bash command parsing as a security boundary.

---

## Slice 2: Hard Budgets (Cost / Turns / Wall-Clock / Retries)

**Goal:** Enforce configurable hard limits inside the session that stop the run cleanly when exceeded. The launcher wall-clock kill from Slice 1 remains the backstop.

### Scope

- New extension: `src/extensions/budget-gate.ts`
- Config additions (schema + loader + types):
  ```ts
  budget?: {
    maxCostUsd?: number;
    maxTurns?: number;
    maxWallClockMs?: number;
    maxToolRetries?: number;  // per-tool retry cap (distinct from checks.maxRetries)
  }
  ```
- Interactive sessions may omit budgets (unlimited). `pi-harness run` always resolves cost, turns, and wall-clock, using Slice 1 defaults when omitted.
- **Observe** on hooks that already exist for metering: `onTaskStart` (reset + wall-clock origin), `turn_start` (turn count), `message_end` (cost from usage), `tool_execution_end` (tool retry accounting). These handlers cannot return `{ block, terminate }`.
- **Enforce** on the next `tool_call`: `{ block: true, terminate: true, reason }`. If a limit is hit with no further tool call, call `ctx.abort()`. Refuse `agent_before_settle` continuation (`continue` unset) so checks-gate cannot start another retry loop after the budget is gone.
- Do not rely on `terminate` alone: it is a hint, and a hung tool may never emit another `tool_call`. Slice 1 launcher kill covers that case for `pi-harness run`.
- Cost totals: export a snapshot from usage-meter or recompute from the same `usageFromMessage` path. Do not scrape usage JSONL as the live source of truth.
- Structured exit report: extend run-log beyond `"start" | "end"` (for example `event: "budget-exceeded"`) with which budget hit and final totals.
- CLI pass-through is already on `pi-harness run` from Slice 1. Slice 2 makes the extension honor the resolved values.
- **Precedence:** CLI flags override `harness.json`. There is no `--strict-config` flag.
- At run start, log the resolved effective budget to the run report / run-log.

### Reuses

- `src/extensions/usage-meter.ts` / `src/usage/attribution.ts` (`usageFromMessage`)
- `src/extensions/lifecycle.ts` (`onTaskStart`)
- `ToolCallEventResult.terminate` as already used by approval-gate abort
- Slice 1 launcher defaults, CLI flags, and process kill

### Acceptance criteria

- [ ] Run terminates cleanly when any configured budget is exceeded
- [ ] Observation hooks only record; blocking uses `tool_call` and/or `ctx.abort()`
- [ ] After a budget trip, checks-gate does not request another continuation
- [ ] Run-log records which budget hit and final totals
- [ ] Interactive sessions with omitted budgets remain unlimited
- [ ] `pi-harness run` never starts contained work with unlimited cost/turns/wall-clock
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

**Goal:** Unify headless approval into a single three-way enum, enabling contained autonomous writes only inside a verified `pi-harness run` worktree with resolved hard budgets.

### Design rationale

Pre-v1, do not add `approval.headlessBehavior`. `approval.mode` becomes `"required" | "contained" | "off"`:

| Mode | Behavior |
|------|----------|
| `"required"` | Default. Interactive approval; fails closed when `ctx.hasUI === false`. |
| `"contained"` | Autonomous writes allowed **only when** the session is a verified contained worktree, resolved cost/turn/wall-clock budgets are active, and `ctx.hasUI === false`. Otherwise fails closed. |
| `"off"` | Explicit opt-out. Unchanged. Still ignored in untrusted projects by `restrictUntrustedConfig`. |

Ref-guard (Slice 1) is independent of this enum: it activates on `ctx.hasUI === false` even when approval is `"off"` or the session was not started by `pi-harness run`. Contained writes still require worktree proof.

### `"contained"` mode details

**Activation requirements** (all must be true, else fails closed):

- `ctx.cwd` is a linked git worktree, not the primary checkout
- current branch is `agent/<runId>` (from git, not only from env)
- resolved `budget.maxCostUsd`, `budget.maxTurns`, and `budget.maxWallClockMs` are all set
- `ctx.hasUI === false`

`PI_HARNESS_CONTAINED=1` and `PI_HARNESS_BRANCH` may be logged, but forging those env vars on the primary checkout must not unlock writes.

**When active:**

- Normal repo `write` / `edit` calls pass (not limited to `exemptPaths` or already-dirty files).
- These gates still hold:
  - `protected-paths.ts`
  - `secret-scan.ts`
  - `ref-guard.ts` (Slice 1)
- Mutating bash (best-effort; not a security boundary):
  - Read-only commands pass (existing `analyzeBashCommand` behavior)
  - Configured check commands pass (`isConfiguredCheckCommand`)
  - `containment.allowedCommands` patterns pass
  - Git add/commit on the contained worktree pass (secret-scan still applies)
  - Push of the contained branch remains opt-in; Slice 4 additionally requires a successful handoff before that push. Pushes to protected refs stay blocked
  - Obvious destructive / external commands stay blocked (`rm -rf`, hook bypass, merge, publish, unrecognized mutators) unless explicitly allowlisted
- New approval decision value such as `"contained"` (today: `approved | rejected | aborted | blocked-headless`). Optional event `pi-harness:approval-contained`.

**When requirements are not met:** fail closed and write a structured exit report listing missing containment requirements and the blocked action.

`"contained"` is a weakening of the default approval gate. In untrusted projects, `restrictUntrustedConfig` must reset it to `"required"`, same as `"off"`.

Eval fixtures that currently set `approval.mode: "off"` keep working. `"contained"` is not a substitute for evals unless the eval runner also creates a named contained worktree and resolved budgets. Eval fixtures with `"off"` still hit ref-guard on the pi-runner path; eval security keeps that fence on.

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
    blockMerge?: boolean;
    blockPublish?: boolean;
  }
  ```
- Structured exit report on block (extends run-log)

### Reuses

- Existing `ctx.hasUI` check
- `isPathExempt`, `isConfiguredCheckCommand`
- Slice 1 worktree / branch identity
- Slice 2 resolved budget snapshot

### Acceptance criteria

- [ ] `"required"` behavior unchanged (default)
- [ ] `"contained"` fails closed on the primary checkout even if `PI_HARNESS_CONTAINED=1` is forged
- [ ] `"contained"` fails closed when the current branch is not `agent/<runId>`
- [ ] `"contained"` fails closed when any of cost, turns, or wall-clock is unresolved
- [ ] `"contained"` allows ordinary writes when activation requirements are met
- [ ] `protected-paths`, `secret-scan`, and `ref-guard` still block in `"contained"` mode
- [ ] Contained runs can `git commit` on `agent/<runId>`; they cannot push protected refs, merge, or publish
- [ ] Untrusted projects cannot enable `"contained"`
- [ ] Schema rejects unknown `approval.mode` values
- [ ] Exit report lists missing containment requirements when failing closed
- [ ] `"off"` behavior unchanged
- [ ] Raw headless `"off"` sessions still cannot push protected refs, merge, or publish while ref-guard is enabled

### Non-goals

- Async approval queues or webhooks.
- Approval persistence across runs.
- Replacing evals' `approval.mode: "off"` fixtures in this slice.
- Treating env vars alone as containment proof.
- Claiming bash allowlists stop every mutator.

---

## Slice 4: Eval / Checks Gate Before PR Handoff

**Goal:** Before a contained run is treated as ready for review, consume checks-gate results and optional selected evals; if the budget is already exhausted, stop with the Slice 2 exit report instead of retrying.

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
- **Do not re-run the full check suite** if checks-gate already ran for this settle and no files changed afterward. Consume the recorded check results / events. Re-run only when handoff needs a fresh result and checks-gate did not run (`checks.runOn: "off"`) or the tree changed after the last check.
- **Secondary trigger: `git push` of `agent/<runId>`**. Reuse the last handoff result; block the push if checks/evals failed. Push remains opt-in even after a successful handoff.
- If the budget is already exceeded, skip further check retries and emit the budget report (`status: "budget-exceeded"`), not a checks retry.
- Optional evals (`requireEval: true`): call `runEvalCase` / `runEvalSuite` from `src/eval/runner.ts`. Those helpers create **their own** detached eval worktrees; they do not reuse the agent worktree. That is intended.
- **Eval selection:**
  - `requireEval: true` with neither `evalTags` nor `evalCaseIds` is a setup error.
  - If `evalTags` is set, include cases whose `tags` intersect that list.
  - If `evalCaseIds` is set, include those ids as well (union).
  - Unknown `evalCaseIds` are a setup error, matching `selectCases` today.
  - `selectCases` currently filters by id only; tag matching is new handoff logic. Case files already support `tags`.
- Dirty leftover worktree from Slice 1 is `status: "dirty-worktree"`, not `"ready"`.
- Structured exit report:
  ```ts
  {
    status: "blocked-at-handoff" | "budget-exceeded" | "ready" | "dirty-worktree",
    branch: "agent/<runId>",
    worktreePath?: string,
    gitStatusSummary?: string,
    incompleteReason?: string,      // e.g. uncommitted files are not on the branch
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

- `src/extensions/checks-gate.ts` (consume results; extract a callable runner only for the fallback path)
- `src/eval/runner.ts` `runEvalCase` / `runEvalSuite`
- `src/eval/types.ts` `EvalCase.tags`
- `src/eval/loader.ts` `selectCases` for id lookup / unknown-id errors
- Slice 2 budget snapshot
- Slice 1 branch env / git branch identity and dirty-worktree report fields

### Acceptance criteria

- [ ] Settle with failing checks after `maxRetries` produces `blocked-at-handoff`, not a silent success
- [ ] Handoff does not re-run checks when checks-gate already produced results for an unchanged tree
- [ ] Push of `agent/<runId>` is blocked when handoff failed
- [ ] Successful handoff does not push unless `--push-branch` or `handoff.pushBranch: true`
- [ ] `requireEval: true` with neither `evalTags` nor `evalCaseIds` fails setup
- [ ] `evalTags` and `evalCaseIds` together select the union of matching cases
- [ ] Unknown `evalCaseIds` fail setup
- [ ] Budget-exceeded runs emit the budget report and do not start another checks retry
- [ ] Dirty worktree is reported as incomplete handoff, with path and `git status`
- [ ] Structured exit report written on block
- [ ] Clean pass-through when required gates pass
- [ ] Budget remaining included in the exit report

### Non-goals

- Full CI integration (local pre-handoff validation only).
- Automatic PR creation, merge, or publish.
- Reusing the agent worktree as the eval worktree.
- Running the full eval suite by default.
- Changing `pi-harness eval --case` selection; tag union is for handoff only unless a later slice extends the eval CLI.

---

## Implementation Order

```
Slice 1 (pi-harness run + ref/merge/publish guard + launcher defaults/kill)
    ↓
Slice 2 (in-session hard budgets)
    ↓
Slice 3 (contained approval mode)   ← requires Slice 1 (worktree/branch proof)
    │                                  and Slice 2 (resolved budgets)
    ↓
Slice 4 (handoff gate)              ← requires Slice 1 (branch identity, dirty-worktree report)
                                       and Slice 2 (budget-exceeded short-circuit)
```

**Dependency summary:**

- Slice 1 and Slice 2 can be developed in parallel after Slice 1 defines launcher budget flags and defaults. Slice 2 is useful in interactive sessions too; contained approval requires both.
- Slice 3 depends on Slice 1 (worktree/branch proof) and Slice 2 (resolved budgets). Ref-guard itself does not wait on Slice 3.
- Slice 4 depends on Slice 1 (branch identity, dirty-worktree reporting) and Slice 2 (budget reporting / no retry after trip).

**Recommended order:** 1 → 2 → 3 → 4, or 1+2 in parallel → 3 → 4.

---

## Consolidated Config Shape

After all slices, `harness.json` gains these fields. Each slice that adds a field must update `src/config/types.ts`, `src/config/loader.ts`, `schemas/harness.schema.json`, and (for `approval.mode`) `schemas/evals.schema.json`. Untrusted-project policy in `src/config/trust.ts` must treat `"contained"` as a weakening setting, and must ignore `refGuard.enabled: false`. Eval security must also keep ref-guard enabled.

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
