---
description: Review a branch or PR diff like a senior reviewer (read-only)
argument-hint: "[base ref, default main]"
---
Review `git diff ${1:-main}...HEAD` against AGENTS.md and the feature brief. Don't edit files.

Follow the review-ai-diff skill. Check, in this order:
1. Acceptance criteria: is each one met? Quote the code or name the gap.
2. Data and migrations: reversibility, backfill, FKs, null constraints, unique indexes, expand-then-contract.
3. Correctness: validations and when they run, transactions, edge cases.
4. Security: authn/authz, input validation, over-exposed data, logging.
5. Performance: N+1 queries, unbounded queries, pagination.
6. Tests: do they prove the AC including failure paths? Were any tests deleted, skipped, or loosened?
7. Scope creep and AI tells: unrelated churn, dead code, confident comments that don't match the code.

Output a table: Severity (blocker / should-fix / nit / question) | file:line | finding | suggested comment.
End with an overall verdict (approve / request changes) and the 3 comments you'd lead with.
