---
name: review-safety-reliability
description: Review diffs for data integrity, resource lifecycles, blast radius, and diagnosability.
---
# Reviewing operational safety and reliability

Check that the change can be deployed, rolled back, and operated without corrupting data, leaking resources, or widening the blast radius.

## Data and schema safety

- **Non-reversible migrations**: `down` is missing, destructive, or cannot restore the previous shape.
- **Drop and add in one step**: A column, index, or table is replaced without expand-then-contract, so mixed-version deploys break.
- **Missing database constraints**: Required fields lack `NOT NULL`; relations lack foreign keys; uniqueness exists only in application code.
- **Transactional integrity**: Related writes are not in one transaction, or a transaction commits after a partial side effect.
- **Partial-write recovery**: A crash mid-write leaves a truncated file, half-applied migration, or dirty worktree with no recovery path.
- **Backfills that lock or load everything**: A migration rewrites a large table in process memory or without batching.

## Resource and process lifecycles

- **Timers and intervals**: A timer is started and never cleared on settle, abort, or unmount.
- **File descriptors**: Files, sockets, or watchers are opened without a matching close on every path.
- **Child processes and process groups**: Shutdown sends no signal, skips escalation (`SIGTERM` then `SIGKILL`), or does not reap children, so tools outlive the session.
- **Temp directories and worktrees**: Created paths are left on disk after success, or removed while still needed for inspection after failure.
- **Timeouts and cancellation**: A hung command has no timeout, or cancellation does not stop the underlying work.
- **Unbounded growth**: Memory, disk, query results, logs, or queues grow with input size and have no cap, pagination, or rotation.

## Blast radius and rollback

- **Unsafe defaults**: A new flag, mode, or config key changes production behavior when omitted.
- **Backwards compatibility**: Existing configs, CLI flags, APIs, or stored artifacts break without a fallback or migration.
- **No graceful degradation**: A slow or unavailable dependency fails the whole run instead of a bounded, reported error.
- **Wide writes**: A command intended for one worktree, tenant, or environment can mutate the primary checkout, another repo, or shared state.
- **Rollback blocked**: The change cannot be reverted without data loss or a manual repair.

## Diagnosability

- **Opaque failures**: Errors omit what failed, which check ran, or which path was refused.
- **Unstructured logs**: Operators cannot join a run, decision, and outcome from the recorded fields.
- **Secrets in diagnostics**: Logs or error text include tokens, credentials, PII, or full environment dumps.
- **Success that hides failure**: A warning is printed, then the command still reports ready, clean, or passed.

## Review output format

Report findings as:
| Severity | File:Line | Finding | Suggested fix |
|----------|-----------|---------|---------------|
| blocker | src/run/worktree.ts:120 | Timeout leaves child processes running | Kill the process group and wait for exit |

Severity levels:
- **blocker**: Data loss, leaked processes, or a deploy that cannot roll back
- **should-fix**: Reliability or compatibility gap that should close before merge
- **nit**: Operability improvement that can follow
- **question**: Need clarification on rollback, timeout, or degradation behavior
