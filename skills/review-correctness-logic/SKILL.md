---
name: review-correctness-logic
description: Review diffs for boundary errors, state bugs, dishonest error handling, and contract drift.
---
# Reviewing correctness, state, and edge cases

Check that the changed behavior is correct at the boundaries, under retries and concurrency, and still matches its callers and docs.

## Boundary and off-by-one invariants

- **`>` vs `>=`**: A cap, page size, or retry limit trips one step early or one step late.
  - Look for: `maxTurns: 2` allowing three turns, or `maxCostUsd: 1` allowing `$1.00`.
- **Inclusive vs exclusive limits**: Slice, range, or pagination endpoints drop the last item or include one past the end.
- **Empty, zero, null, undefined, NaN**: Empty arrays, empty strings, `0`, `null`, `undefined`, or `NaN` take the happy path or throw.
- **Unicode and whitespace**: Trim, case-fold, or length checks treat composed characters, NBSP, or trailing newlines as ordinary ASCII.
- **Large inputs**: Unbounded strings, files, or lists overflow a buffer, timeout, or integer counter.
- **Partial results**: A short read, truncated page, or incomplete batch is treated as the full set.

## State, ordering, and concurrency

- **Check-then-act races**: A permission, existence, or uniqueness check is not atomic with the write that follows.
- **Stale snapshots vs live mutations**: Config, HEAD, or in-memory state is read once, then the tree or process changes before the decision is applied.
- **Idempotency on retry**: A retried command double-writes, double-charges, or leaves two artifacts.
- **Cleanup on early return, throw, or timeout**: Locks, temp files, worktrees, or child processes survive a failed path.
- **Ordering assumptions**: Events, hooks, or log lines are consumed in an order the producer does not guarantee.

## Error-handling honesty

- **Swallowed exceptions**: `catch` logs nothing and continues, or returns a default that looks like success.
- **Silent fallbacks**: A real failure becomes `[]`, `{}`, `0`, or `""` and the caller proceeds.
- **Misleading exit or status codes**: A blocked, partial, or failed run returns `0`, `200`, or a ready/success status.
- **Error messages that hide the cause**: The reported reason does not match the branch that failed.

## Contract and schema drift

- **Callers not updated**: A changed return type, flag, or required field leaves a caller on the old shape.
- **Types, JSON schemas, CLI flags, and docs disagree**: Help text, `--help`, schema, and implementation describe different defaults or names.
- **Dead branches**: A condition can no longer be true, or a new state is unreachable from the public entry points.
- **Unreachable error states**: A documented failure mode has no path that produces it, or a new path has no documented outcome.

## Review output format

Report findings as:
| Severity | File:Line | Finding | Suggested fix |
|----------|-----------|---------|---------------|
| blocker | src/budget.ts:88 | `maxTurns: 2` allows a third turn | Trip when the count reaches the cap |

Severity levels:
- **blocker**: Wrong result, data loss, or a false success that callers will trust
- **should-fix**: Edge-case bug or contract mismatch that should land before merge
- **nit**: Clarity or a minor boundary that does not change observed behavior
- **question**: Need clarification on the intended limit, order, or contract
