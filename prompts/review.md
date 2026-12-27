---
description: Review a branch or PR diff like a senior reviewer (read-only)
argument-hint: "[base ref, default main] [lens: all|security|logic|safety|tests|ai-diff]"
---
Review the diff against AGENTS.md and the feature brief. Don't edit files.

Resolve arguments (known lenses: `all`, `security`, `logic`, `safety`, `tests`, `ai-diff`):
- No arguments: base `main`, lens `all`.
- First argument is a known lens and the second is omitted: base `main`, lens = first argument.
- Otherwise: base = first argument (default `main`); lens = second argument if it is a known lens, otherwise `all`.

Review `git diff <base>...HEAD`. Stay read-only.

Lens routing:
- `all` (default): follow `review-ai-diff`, `review-security-invariants`, `review-correctness-logic`, `review-safety-reliability`, and `review-test-honesty`. Also check, in this order:
  1. Acceptance criteria: is each one met? Quote the code or name the gap.
  2. Data and migrations: reversibility, backfill, FKs, null constraints, unique indexes, expand-then-contract.
  3. Correctness: validations and when they run, transactions, edge cases.
  4. Security: authn/authz, input validation, over-exposed data, logging.
  5. Performance: N+1 queries, unbounded queries, pagination.
  6. Tests: do they prove the AC including failure paths? Were any tests deleted, skipped, or loosened?
  7. Scope creep and AI tells: unrelated churn, dead code, confident comments that don't match the code.
- `security`: follow `review-security-invariants` deeply.
- `logic`: follow `review-correctness-logic` deeply.
- `safety`: follow `review-safety-reliability` deeply.
- `tests`: follow `review-test-honesty` deeply.
- `ai-diff`: follow `review-ai-diff` deeply.

Output one unified table: Severity (blocker / should-fix / nit / question) | Lens | File:Line | Finding | Suggested comment.
Use lens names `ai-diff`, `security`, `logic`, `safety`, or `tests`.
End with an overall verdict (approve / request changes) and the 3 comments you'd lead with.
