# Run-Loop Containment for Headless Autonomous Runs

This plan breaks run-loop containment into 3–5 independently shippable slices. Each slice produces a small, reviewable PR that stacks cleanly on the previous.

---

## Background & Existing Primitives

### What already exists

| Area | File(s) | Capability |
|------|---------|------------|
| **Headless approval gate** | `src/extensions/approval-gate.ts` | Blocks writes/edits/mutating-bash when `ctx.hasUI === false` with `blocked-headless` decision; config `approval.mode` can be `required` or `off` |
| **Worktree isolation (evals)** | `src/eval/worktree.ts` | Detached temp worktree for eval cases; always cleaned up in `finally` |
| **Pi runner (evals)** | `src/eval/pi-runner.ts` | Spawns headless Pi session with timeout; captures exit code and artifacts |
| **Checks gate** | `src/extensions/checks-gate.ts` | Runs test/lint/typecheck/eval on settle; retries up to `maxRetries` (default 2); baseline snapshot prevents spurious diffs |
| **Usage metering** | `src/extensions/usage-meter.ts` | Per-turn JSONL capturing input/output tokens, cost, model, phase; shared `runId`/`sessionId` with run-log |
| **Run logging** | `src/extensions/run-log.ts` | JSONL of start/end, files changed, approval decisions, blocks, check results |
| **Protected paths** | `src/extensions/protected-paths.ts` | Hard gate on `.env`, `.git/`, `node_modules/`, plus user-defined patterns |
| **Secret scan** | `src/extensions/secret-scan.ts` | Blocks commit/push/write when secrets detected; always enabled in eval security overrides |
| **Task lifecycle** | `src/extensions/lifecycle.ts` | `onTaskStart` / `agent_settled` boundary; shared `runId` via `beginTaskIdentity` |
| **Eval security** | `src/eval/security.ts` | Force-enables secret-scan / run-log / usage in eval worktrees; strips allowlists |

### Key gaps

1. **Worktree isolation is eval-only** — production headless runs operate directly in the main checkout and can push to `main`.
2. **No hard budgets** — `maxRetries` caps checks, but nothing enforces cost/token/turn/wall-clock limits on the run itself.
3. **Headless approval handling fails closed but offers no recovery** — a blocked headless run just stops; there's no contained-autonomy path or structured exit report.
4. **Checks gate fires on settle only** — there's no explicit "gate before PR/handoff" that also validates configured evals pass.
5. **Human ship decision is implicit** — nothing stops an autonomous run from pushing to `main` or merging if it has credentials.

---

## Slice 1: `pi-harness run` Launcher + Extension Ref Guard

**Goal:** Provide a first-class CLI command that creates an ephemeral worktree, spawns headless Pi inside it, and enforces git ref protection via an extension guard. This command also serves as the single-worker primitive for any future orchestrator.

### Design rationale

A Pi extension loads *after* Pi has already started in its `cwd`, so worktree creation cannot live purely inside an extension. Instead:

1. **Launcher (`pi-harness run`)** — Creates the worktree, spawns Pi, handles cleanup/branch preservation on exit.
2. **Extension guard** — Blocks pushes/checkouts to protected refs from inside the running session.

### Scope

#### CLI launcher: `src/cli/run.ts`

- New command: `pi-harness run [--prompt <text>] [--prompt-file <path>] [--preserve-branch] [--base-ref <ref>]`
- Creates ephemeral worktree using `src/eval/worktree.ts` patterns
- Branch naming: `agent/<runId>` (runId generated via `src/extensions/lifecycle.ts`)
- Stamps containment marker env vars before spawning Pi:
  ```
  PI_HARNESS_CONTAINED=1
  PI_HARNESS_BRANCH=agent/<runId>
  PI_HARNESS_BASE_REF=<baseRef>
  ```
- Spawns headless Pi with `cwd` inside the worktree (reuse `src/eval/pi-runner.ts` patterns)
- On exit:
  - Default: cleanup worktree (like eval)
  - `--preserve-branch`: push branch to origin before cleanup, leave ref intact
- Exit codes mirror `src/eval/types.ts` conventions

#### Extension guard: `src/extensions/ref-guard.ts`

- Blocks `git push` / `git checkout` / `git switch` to protected refs
- Config additions in `src/config/types.ts`:
  ```ts
  containment?: {
    protectedRefs?: string[];   // default ["main", "master", "release/*"]
  }
  ```
- Loader defaults in `src/config/loader.ts`
- Only active when `PI_HARNESS_CONTAINED=1` env var is set (prevents blocking interactive sessions)

### Reuses

- `src/eval/worktree.ts` — extract `createEvalWorktree` or inline similar logic
- `src/eval/pi-runner.ts` — spawn/timeout/artifact patterns
- `src/utils/bash-analyzer.ts` — detecting `git push`, `git checkout`, `git switch`
- `src/extensions/lifecycle.ts` — `generateRunId()`

### Acceptance criteria

- [ ] `pi-harness run --prompt "..."` creates worktree under temp dir, spawns Pi, cleans up on exit
- [ ] Generated branch name follows `agent/<runId>` pattern
- [ ] `PI_HARNESS_CONTAINED=1` and branch metadata env vars are set in spawned Pi
- [ ] `git push origin main` blocked by extension guard with actionable error
- [ ] `git checkout main` blocked by extension guard
- [ ] `--preserve-branch` pushes `agent/<runId>` to origin before cleanup
- [ ] Interactive runs (no `pi-harness run` wrapper) are unaffected by ref-guard
- [ ] Extension guard is a no-op when `PI_HARNESS_CONTAINED` env var is unset

### Non-goals

- Full sandbox (seccomp, namespaces); this is a git-level fence, not OS-level.
- Blocking all network; only ref protection.
- Orchestrator/multi-worker coordination (this is the single-worker primitive).

---

## Slice 2: Hard Budgets (Cost / Turns / Wall-Clock / Retries)

**Goal:** Enforce configurable hard limits that stop the run cleanly when exceeded.

### Scope

- New extension: `src/extensions/budget-gate.ts`
- Config additions:
  ```ts
  budget?: {
    maxCostUsd?: number;      // e.g. 5.00
    maxTurns?: number;        // e.g. 50
    maxWallClockMs?: number;  // e.g. 30 * 60 * 1000
    maxToolRetries?: number;  // per-tool retry cap (distinct from checks maxRetries)
  }
  ```
- Hooks: `turn_start` / `message_end` / `tool_execution_end` to track totals
- Termination: return `{ block: true, terminate: true, reason }` when limit exceeded
- Structured exit report written to run-log with `event: "budget-exceeded"`
- CLI pass-through: `pi-harness run --max-cost 5.00 --max-turns 50 --max-wall-clock 30m`

### Reuses

- `src/extensions/usage-meter.ts` already accumulates `totals` (tokens, cost); expose or share
- `src/extensions/lifecycle.ts` for `onTaskStart` reset

### Acceptance criteria

- [ ] Run terminates cleanly when any budget is exceeded
- [ ] Run-log entry records which budget hit and final totals
- [ ] Budgets default to "unlimited" (no cap) when omitted
- [ ] CLI flags override harness.json budget values
- [ ] Tests cover each budget type independently

### Non-goals

- Dynamic budget adjustment mid-run.
- Quota management across multiple runs.

---

## Slice 3: Three-Way `approval.mode` with Contained Autonomy

**Goal:** Unify headless approval handling into a single three-way enum, enabling contained autonomous operation when running inside a `pi-harness run` worktree with hard budgets active.

### Design rationale

Since `pi-harness` is pre-v1, we avoid bolting a separate `approval.headlessBehavior` flag onto `approval.mode`. Instead, `approval.mode` becomes a three-way enum:

| Mode | Behavior |
|------|----------|
| `"required"` | Default. Interactive approval required; fails closed in headless. |
| `"contained"` | Autonomous writes allowed **only when** running inside a `pi-harness run` contained worktree with hard budgets active. Otherwise fails closed. |
| `"off"` | Explicit opt-out. No approval required (use with caution). |

### `"contained"` mode details

**Activation requirements** (all must be true, else fails closed):
- `PI_HARNESS_CONTAINED=1` env var is set
- At least one hard budget is configured and active (cost, turns, or wall-clock)
- `ctx.hasUI === false`

**When active:**
- Normal repo `write`/`edit` calls pass freely (not restricted to `exemptPaths` or already-dirty files)
- These gates still hold the line:
  - `protected-paths.ts` — `.env`, `.git/`, `node_modules/`, user patterns
  - `secret-scan.ts` — blocks secrets on commit/push/write
  - `ref-guard.ts` (Slice 1) — blocks pushes to protected refs
  - Mutating bash restrictions:
    - Read-only commands pass (existing behavior)
    - Configured check commands pass (existing behavior)
    - Explicit `containment.allowedCommands` patterns pass (new)
    - All other mutating bash blocked
- New event: `pi-harness:approval-contained` for observability

**When requirements not met:**
- Fails closed with structured exit report listing:
  - Which containment requirements were missing
  - Actions that would have required interactive approval

### Scope

- Extend `src/extensions/approval-gate.ts`:
  - Change `approval.mode` type: `"required" | "contained" | "off"`
  - Add containment activation check
  - Add `containment.allowedCommands` pattern matching
- Config additions:
  ```ts
  approval?: {
    mode?: "required" | "contained" | "off";  // default "required"
    exemptPaths?: string[];
  }
  containment?: {
    protectedRefs?: string[];         // from Slice 1
    allowedCommands?: string[];       // glob patterns for allowed bash commands
  }
  ```
- Structured exit report on block (extends run-log)

### Reuses

- Existing `ctx.hasUI` check
- `isPathExempt`, `isConfiguredCheckCommand` utilities
- `src/extensions/budget-gate.ts` for budget-active check (Slice 2)

### Acceptance criteria

- [ ] `"required"` behavior unchanged (default, backwards compatible)
- [ ] `"contained"` fails closed when `PI_HARNESS_CONTAINED` unset
- [ ] `"contained"` fails closed when no hard budget is active
- [ ] `"contained"` allows writes freely when activation requirements met
- [ ] `protected-paths`, `secret-scan`, `ref-guard` still block in `"contained"` mode
- [ ] Mutating bash outside configured checks / allowedCommands still blocks
- [ ] Exit report lists missing containment requirements when failing closed
- [ ] `"off"` behavior unchanged

### Non-goals

- Async approval queues or webhooks.
- Approval persistence across runs.

---

## Slice 4: Eval / Checks Gate Before PR Handoff

**Goal:** Before the agent pushes its branch, verify that configured checks and evals pass; stop cleanly on budget with a structured exit report.

### Scope

- New extension or mode: `src/extensions/handoff-gate.ts`
- Config additions:
  ```ts
  handoff?: {
    requireChecks?: boolean;   // default true
    requireEval?: boolean;     // default false (opt-in)
    evalCaseIds?: string[];    // specific eval cases to run
  }
  ```
- Intercept `git push` for the agent's branch (`agent/<runId>`); run checks gate + optional eval suite before allowing
- If checks/eval fail and retry budget exhausted, produce structured exit report:
  ```ts
  {
    status: "blocked-at-handoff",
    branch: "agent/<runId>",
    checksRan: [...],
    checksFailed: [...],
    evalsRan: [...],
    evalsFailed: [...],
    budgetRemaining: { cost, turns, wallClock },
  }
  ```
- Write exit report to run-log and stdout/stderr

### Reuses

- `src/extensions/checks-gate.ts` logic (refactor to callable function)
- `src/eval/runner.ts` `runEvalCase` / `runEvalSuite`
- `src/extensions/budget-gate.ts` for budget awareness (Slice 2)
- `ref-guard.ts` for branch detection (Slice 1)

### Acceptance criteria

- [ ] Push to `agent/<runId>` blocked if checks fail and retries exhausted
- [ ] Push blocked if `requireEval: true` and specified evals fail
- [ ] Structured exit report written on block
- [ ] Clean pass-through when all gates pass
- [ ] Budget remaining included in exit report

### Non-goals

- Full CI integration (this is local pre-push validation).
- Automatic PR creation.

---

## Slice 5: Human Ship Decision Enforcement

**Goal:** Ensure autonomous runs stop at a verified branch/handoff; humans own merge and publish.

### Scope

- Extend `src/extensions/ref-guard.ts` (from Slice 1):
  - Block merge commands: `git merge`, `gh pr merge`, `origin pr merge`
  - Block publish commands: `npm publish`, `docker push`, etc.
- Config additions:
  ```ts
  containment?: {
    protectedRefs?: string[];         // from Slice 1
    allowedCommands?: string[];       // from Slice 3
    blockMerge?: boolean;             // default true
    blockPublish?: boolean;           // default true
  }
  ```
- Final state assertion: on `agent_settled`, verify the run did not merge or publish anything
- Run-log records attempted merge/publish with block reason

### Reuses

- `src/utils/bash-analyzer.ts` for command detection
- `src/extensions/ref-guard.ts` (Slice 1)
- `PI_HARNESS_CONTAINED` env var check

### Acceptance criteria

- [ ] `git merge origin/main` blocked when `blockMerge: true` and contained
- [ ] `gh pr merge` / `origin pr merge` blocked when `blockMerge: true` and contained
- [ ] `npm publish` / `docker push` blocked when `blockPublish: true` and contained
- [ ] Run-log records attempted merge/publish with block reason
- [ ] Blocks only active when `PI_HARNESS_CONTAINED=1` (interactive sessions unaffected)

### Non-goals

- Blocking all external side-effects (email, Slack, etc.).
- Post-merge rollback.

---

## Implementation Order

```
Slice 1 (pi-harness run + ref-guard)
    ↓
Slice 2 (hard budgets)
    ↓
Slice 3 (contained approval mode)   ← requires Slice 1 (PI_HARNESS_CONTAINED)
    │                                  and Slice 2 (budget-active check)
    ↓
Slice 4 (handoff gate)              ← requires Slice 1 (branch detection)
    │                                  and Slice 2 (budget awareness)
    ↓
Slice 5 (human ship)                ← requires Slice 1 (ref-guard extension)
```

**Dependency summary:**
- Slice 1 and 2 are foundational and can be developed in parallel.
- Slice 3 depends on both Slice 1 (containment env var) and Slice 2 (budget-active check).
- Slice 4 depends on Slice 1 (branch detection) and Slice 2 (budget reporting).
- Slice 5 depends on Slice 1 (extends ref-guard).

**Recommended order:** 1 → 2 → 3 → 4 → 5 (sequential) or 1+2 in parallel → 3 → 4+5 in parallel.

---

## Consolidated Config Shape

After all slices, `harness.json` gains these fields:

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
  containment?: {
    protectedRefs?: string[];     // default ["main", "master", "release/*"]
    allowedCommands?: string[];   // glob patterns for allowed bash in contained mode
    blockMerge?: boolean;         // default true
    blockPublish?: boolean;       // default true
  },
  handoff?: {
    requireChecks?: boolean;      // default true
    requireEval?: boolean;        // default false
    evalCaseIds?: string[];
  }
}
```

---

## Open Questions

1. **Worktree cleanup on crash:** Should `pi-harness run` add a cron/gc for orphaned worktrees, or rely on OS temp cleanup?
2. **Budget CLI vs config precedence:** CLI flags override harness.json—should there be a `--strict-config` flag to prevent CLI overrides?
3. **Eval subset selection:** How should `handoff.evalCaseIds` interact with eval tags? Allow both `--eval-case` and `--eval-tag` on CLI?
4. **Containment activation strictness:** Should `"contained"` mode require *all* budgets to be set, or just *at least one*?
5. **Branch preservation on budget-exceeded:** When `--preserve-branch` is set and a budget is exceeded, should the branch still be pushed (with partial work)?
