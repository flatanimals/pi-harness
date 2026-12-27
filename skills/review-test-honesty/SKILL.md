---
name: review-test-honesty
description: Review diffs for weakened assertions, over-mocking, missing failure paths, and flake traps.
---
# Reviewing test quality and verification honesty

Check that tests still prove the changed behavior, including deny, error, and boundary paths. A green suite that no longer observes real outcomes is a finding.

## Weakened or deleted assertions

- **Removed tests**: A previously covering test file or case is deleted with no replacement.
- **Skipped or focused tests**: `.skip`, `.only`, `xit`, `pending`, or commented-out cases land in the diff.
- **Loosened matchers**: `toEqual` becomes `toBeTruthy`; an exact status becomes "any 2xx"; a required field is no longer asserted.
- **Narrowed scope**: The test now covers a helper while the public command, gate, or handler is untested.
- **CI made to pass**: Timeouts raised, retries added, or assertions dropped so a failing check goes green without a product fix.

## Over-mocking

- **Mocking the unit under test**: The function, class, or gate being verified is stubbed, so the test cannot fail when the implementation is wrong.
- **Asserting only mock invocations**: The test checks that a mock was called and never inspects the real output, exit code, file, or log.
- **Fakes that always succeed**: A stub returns allow, empty, or success regardless of input, hiding deny and error paths.
- **Implementation-detail tests**: Assertions lock private call order or internal names and break on refactor without a behavior change.

## Missing negative and failure-path coverage

- **Happy path only**: Success is tested; deny, block, error, timeout, and empty-input paths are not.
- **Untrusted-input cases absent**: Malformed config, unknown flags, traversal paths, or widened allowlists have no test.
- **Boundary cases absent**: Caps, off-by-one limits, `null`, empty collections, and partial results are untested.
- **Acceptance criteria without a test**: A stated requirement has no failing-then-passing case.

## Timing and flake traps

- **Arbitrary sleeps**: `sleep`, `setTimeout`, or fixed delays stand in for a real readiness signal.
- **Unawaited async cleanup**: Promises, streams, or servers are left running after the assertion.
- **Process-reap races**: The test asserts before a child exits, or kills a process without waiting.
- **Shared mutable state**: Tests share a temp dir, env var, port, or module cache and depend on run order.
- **Machine-specific paths**: Absolute home directories, OS-specific separators, or local tool locations make the test pass on one machine only.

## Review output format

Report findings as:
| Severity | File:Line | Finding | Suggested fix |
|----------|-----------|---------|---------------|
| blocker | src/gate.test.ts:64 | Deny path assertion removed | Restore the expected block and exit code |

Severity levels:
- **blocker**: Tests no longer prove a required behavior, or a failure path is now untested after a behavior change
- **should-fix**: Weak assertion, missing negative case, or likely flake that should be fixed before merge
- **nit**: Test clarity or structure that does not hide a bug
- **question**: Need clarification on what the test is meant to prove
