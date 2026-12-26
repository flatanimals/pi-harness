# Run-Loop Containment for Headless Autonomous Runs

This plan breaks run-loop containment into 3–5 independently shippable slices. Each slice produces a small, reviewable PR that stacks cleanly on the previous.

---

## Background & Existing Primitives

### What already exists

| Area | File(s) | Capability |
|------|---------|------------|
| **Headless approval gate** | `src/extensions/approval-gate.ts` | Blocks writes/edits/mutating-bash when `ctx.hasUI === false` with `blocked-headless` decision; config `approval.mode` can be `required` or `off` |
| **Worktree isolation (evals)** | `src/eval/worktree.ts` | Detached temp worktree for eval cases; always cleaned up in `finally` |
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
3. **Headless approval handling fails closed but offers no recovery** — a blocked headless run just stops; there's no bounded-autonomy path or structured exit report.
4. **Checks gate fires on settle only** — there's no explicit "gate before PR/handoff" that also validates configured evals pass.
5. **Human ship decision is implicit** — nothing stops an autonomous run from pushing to `main` or merging if it has credentials.

---

## Slice 1: Worktree / Branch Isolation for Headless Runs

**Goal:** Every headless run operates in an ephemeral worktree on a generated branch; `main` (and other protected refs) can never be mutated or pushed to.

### Scope

- New extension or entry point: `src/extensions/headless-worktree.ts`
- Config additions in `src/config/types.ts`:
  ```ts
  headless?: {
    worktree?: boolean;           // default true when ctx.hasUI === false
    protectedRefs?: string[];     // default ["main", "master", "release/*"]
    branchPrefix?: string;        // default "agent/"
  }
  ```
- Loader defaults in `src/config/loader.ts`
- Guard in `tool_call` for `bash` commands matching `git push origin (main|master|release/*)` patterns

### Reuses

- `src/eval/worktree.ts` logic (extract to shared util or inline)
- `src/utils/bash-analyzer.ts` for detecting `git push`

### Acceptance criteria

- [ ] Headless run starts with `worktree: true` creates a detached worktree under `/tmp`
- [ ] Generated branch name follows `{branchPrefix}{runId}` pattern
- [ ] `git push origin main` is blocked with actionable error
- [ ] Worktree is cleaned up on `agent_settled`
- [ ] Interactive runs (`ctx.hasUI === true`) are unaffected

### Non-goals

- Full sandbox (seccomp, namespaces); this is a git-level fence, not OS-level.
- Blocking all network; only ref protection.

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

### Reuses

- `src/extensions/usage-meter.ts` already accumulates `totals` (tokens, cost); expose or share
- `src/extensions/lifecycle.ts` for `onTaskStart` reset

### Acceptance criteria

- [ ] Run terminates cleanly when any budget is exceeded
- [ ] Run-log entry records which budget hit and final totals
- [ ] Budgets default to "unlimited" (no cap) when omitted
- [ ] Tests cover each budget type independently

### Non-goals

- Dynamic budget adjustment mid-run.
- Quota management across multiple runs.

---

## Slice 3: Headless Approval Handling with Bounded Autonomy

**Goal:** Define a recovery path for headless runs that doesn't just fail closed, allowing limited autonomous operation within safe boundaries.

### Scope

- Extend `src/extensions/approval-gate.ts`:
  - New config field: `approval.headlessBehavior: "fail-closed" | "bounded-autonomy"`
  - `bounded-autonomy` mode allows writes only to:
    - Files matching `approval.exemptPaths`
    - The worktree branch (not protected refs)
    - Already-dirty files (agent fixing its own work)
  - Mutating bash still blocked unless it's a configured check command
- New event: `pi-harness:approval-bounded` for observability
- Structured exit report when a blocked action would have required interactive approval

### Reuses

- Existing `ctx.hasUI` check
- `isPathExempt`, `isConfiguredCheckCommand` utilities
- `src/extensions/checks-gate.ts` baseline snapshot for "already-dirty" logic

### Acceptance criteria

- [ ] Default headless behavior remains `fail-closed` (no breaking change)
- [ ] `bounded-autonomy` allows writes to exemptPaths without blocking
- [ ] Mutating bash outside configured checks still blocks
- [ ] Exit report lists actions that required (but couldn't get) interactive approval

### Non-goals

- Async approval queues or webhooks.
- Approval persistence across runs.

---

## Slice 4: Eval / Checks Gate Before PR Handoff

**Goal:** Before the agent signals "ready for PR" or pushes a branch, verify that configured checks and evals pass; stop cleanly on budget with a structured exit report.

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
- Intercept `git push` for the agent's branch; run checks gate + optional eval suite before allowing
- If checks/eval fail and retry budget exhausted, produce structured exit report:
  ```ts
  {
    status: "blocked-at-handoff",
    checksRan: [...],
    checksFailed: [...],
    evalsRan: [...],
    evalsFailed: [...],
    budgetRemaining: { ... },
  }
  ```
- Write exit report to run-log and stdout/stderr

### Reuses

- `src/extensions/checks-gate.ts` logic (refactor to callable function)
- `src/eval/runner.ts` `runEvalCase` / `runEvalSuite`
- `src/extensions/budget-gate.ts` for budget awareness

### Acceptance criteria

- [ ] Push blocked if checks fail and retries exhausted
- [ ] Push blocked if `requireEval: true` and specified evals fail
- [ ] Structured exit report written on block
- [ ] Clean pass-through when all gates pass

### Non-goals

- Full CI integration (this is local pre-push validation).
- Automatic PR creation.

---

## Slice 5: Human Ship Decision Enforcement

**Goal:** Ensure autonomous runs stop at a verified branch/handoff; humans own merge and publish.

### Scope

- Extend `src/extensions/headless-worktree.ts` or new guard:
  - Block `git merge`, `gh pr merge`, `origin pr merge`, and similar commands in headless mode
  - Block direct pushes to protected refs (from Slice 1) even if approval is off
- Config:
  ```ts
  headless?: {
    blockMerge?: boolean;      // default true
    blockPublish?: boolean;    // default true (npm publish, docker push, etc.)
  }
  ```
- Final state assertion: on `agent_settled`, verify the run did not merge or publish anything

### Reuses

- `src/utils/bash-analyzer.ts` for command detection
- Slice 1 protected refs list

### Acceptance criteria

- [ ] `git merge origin/main` blocked in headless
- [ ] `gh pr merge` / `origin pr merge` blocked in headless
- [ ] `npm publish` / `docker push` blocked when `blockPublish: true`
- [ ] Run-log records attempted merge/publish with block reason

### Non-goals

- Blocking all external side-effects (email, Slack, etc.).
- Post-merge rollback.

---

## Implementation Order

```
Slice 1 (worktree isolation)
    ↓
Slice 2 (hard budgets)
    ↓
Slice 3 (bounded autonomy)   ← can ship independently after Slice 1
    ↓
Slice 4 (handoff gate)       ← depends on Slice 2 for budget awareness
    ↓
Slice 5 (human ship)         ← depends on Slice 1 for protected refs
```

Slices 1 and 2 are foundational. Slices 3, 4, 5 can be parallelized after both land, with 4 depending on 2 for budget-aware exit reports.

---

## Open Questions

1. **Worktree cleanup on crash:** Should we add a cron/gc for orphaned worktrees?
2. **Budget source:** Should budgets be configurable per-run via CLI flags in addition to harness.json?
3. **Eval subset selection:** How should `handoff.evalCaseIds` interact with eval tags?
