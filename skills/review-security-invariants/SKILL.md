---
name: review-security-invariants
description: Review diffs for fail-closed defaults, trust boundaries, and containment invariants.
---
# Reviewing defensive security invariants

Verify that the diff preserves fail-closed gates, trust boundaries, and containment. Frame every finding as a missing or weakened defensive property. Do not include secret values, tokens, or host details in the review.

## Fail-closed defaults

- **Unresolvable targets treated as safe**: A path, ref, git dir, or command target that cannot be resolved is allowed, skipped, or treated as read-only.
  - Look for: `catch` blocks that return `true` / `allow`, empty `cwd` fallbacks, and "if we cannot tell, continue".
- **Empty unwraps fall through**: A wrapper, prefix, or command substitution that unwraps to nothing is treated as a no-op or as read-only.
  - Look for: `env`, `npx`, `command`, or `bash -c` handlers that return early on an empty remainder.
- **Parser errors become success**: Invalid flags, truncated argv, or malformed config skip the gate instead of blocking.
- **Unknown flags ignored**: An unrecognized option is dropped and the rest of the command is judged as if the flag were absent.

## Trust boundaries and untrusted inputs

- **Repo config weakens gates**: Untrusted `harness.json`, project files, or environment values disable approval, secret-scan, ref-guard, or protected paths.
- **Caps raised or disabled**: Untrusted input raises, zeroes, or removes cost, turn, wall-clock, or retry caps.
- **Allowlists widened**: Untrusted input adds paths, fingerprints, or commands to an allowlist that a trusted default would reject.
- **Execution or git targets redirected**: `-C`, `--git-dir`, `--work-tree`, `GIT_DIR`, `GIT_WORK_TREE`, `cwd`, or wrapper prefixes move writes, commits, or scans outside the intended worktree or repository.
- **User or external payloads trusted as policy**: Request bodies, CLI args, or fetched documents set enforcement mode, skip checks, or choose the scan target.

## Parser, wrapper, and path parity

- **Flag aliases diverge**: `--work-tree` is enforced but `-C` or a long-form alias is not; `--strip=N` is checked but `--strip N` is not.
- **Clustered short flags missed**: `-iS` or `-0S` is treated differently from `-i -S` or `-0 -S`.
- **Nested wrappers skipped**: `npx`, `pnpm dlx`, `yarn dlx`, `env -S`, `bash -c`, or `command` are not unwrapped before matching a gated subcommand that the standalone form would catch.
- **Relative vs absolute paths**: `foo/bar` is blocked but `/repo/foo/bar` is not, or the reverse.
- **`..` traversal**: `../` segments escape a worktree, protected root, or eval fixture directory.
- **Canonicalized symlinks**: A symlink whose resolved target leaves the allowed root is still treated as inside.
- **Encoding and quoting variants**: Quoted paths, escaped spaces, or equivalent encodings are enforced inconsistently with the unquoted form.

## Authentication, authorization, and tenant isolation

- **UI-only enforcement**: A button is hidden or a form is disabled, but the server, CLI, or API still accepts the mutation or read.
- **Missing ownership or scope checks**: A handler loads a record by id without verifying tenant, owner, or role.
- **Read paths weaker than writes**: Mutations check authz; list, show, export, or log endpoints do not.
- **Least privilege broken**: A new code path runs with broader credentials, a wider filesystem root, or a more powerful token than the caller needs.

## Secrets, logging, and OpSec hygiene

- **Credentials in the diff**: Tokens, keys, passwords, or `.env` values appear in source, fixtures, comments, or docs.
- **Secrets in logs or errors**: Findings, stack traces, or run logs print the secret, the full Authorization header, or a connection string.
- **PII or host details leaked**: Personal data, machine names, local paths, or environment dumps land in public artifacts, tests, or PR text.
- **Allowlist of convenience**: A real secret is allowlisted, or scan output includes the matched value instead of file, line, and rule id.

## Review output format

Report findings as:
| Severity | File:Line | Invariant | Finding | Suggested fix |
|----------|-----------|-----------|---------|---------------|
| blocker | src/gate.ts:42 | fail-closed | Unresolvable git dir is treated as the session cwd | Block when the target cannot be verified |

Severity levels:
- **blocker**: A defensive invariant is broken; merge would weaken a gate, leak a secret, or skip authz
- **should-fix**: Incomplete enforcement or a parity gap that should close before merge
- **nit**: Hardening or clarity that can follow without changing the security posture
- **question**: Need clarification on the intended trust boundary or fail-closed behavior
