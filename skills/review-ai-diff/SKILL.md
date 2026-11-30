---
name: review-ai-diff
description: Review AI-generated code diffs for common traps and anti-patterns.
---
# Reviewing AI-generated diffs

AI assistants produce code that often passes basic tests but contains subtle bugs. Use this checklist.

## Validation timing traps

- **`has_many ids=` writes before validation**: In Rails/ActiveRecord, `collection_ids=` on a persisted record writes immediately to the database, bypassing model validations. The validation then runs on an already-persisted state.
  - Fix: Wrap in a transaction and check validity before assignment, or use `assign_attributes` with explicit save.

- **Side effects before validation**: Any database write, external API call, or file operation that happens before `valid?` or `save` is called.
  - Look for: Methods that call both `save` and other writes in the same action.

## Missing database constraints

- **No unique index**: Application-level `validates :x, uniqueness: true` has race conditions. The database needs a unique index.
- **No foreign key constraint**: `belongs_to` without a database FK allows orphaned records.
- **Missing NOT NULL**: Optional at the model level but required at the DB level, or vice versa.
- **No `dependent:` / `ON DELETE`**: Deleting a parent leaves orphans or fails silently.

## N+1 and query issues

- **Missing eager loading**: Loops that call associations without `includes`/`preload`.
- **Unbounded queries**: `Model.all` or `where(...).each` without `limit` or pagination.
- **SELECT ***: Loading entire records when only one field is needed.

## Test quality

- **Tests changed to hide failures**: Look for deleted assertions, loosened expectations, or skipped tests.
- **Mocking too much**: Tests that mock the thing they're supposed to test.
- **Testing implementation**: Tests that break when refactoring but behavior hasn't changed.
- **Missing edge cases**: Empty collections, nil values, duplicates, concurrent access.

## UI-only enforcement

- **Validation only in frontend**: Backend accepts anything; security relies on JS.
- **Authorization in UI**: "Hide the button" instead of server-side permission checks.
- **Required fields in forms only**: Database allows NULL; UI shows error.

## Migration issues

- **Non-reversible migrations**: Can't rollback safely.
- **Backfills in Ruby**: `Model.update_all` or loops in migrations instead of SQL, loading all models.
- **Drop and add in same migration**: Breaks deploys. Expand-then-contract pattern required.
- **Large table locks**: Adding columns or indexes without considering table size.

## AI-specific tells

- **Confident comments that don't match code**: "This ensures X" but X isn't actually happening.
- **Defensive code without understanding**: Try/catch that swallows errors; nil checks that mask bugs.
- **Copy-paste with wrong names**: Variable names from a template left unchanged.
- **Orphaned code**: Functions defined but never called; imports unused.
- **Over-abstraction**: Three layers of indirection for a simple operation.

## Review output format

Report findings as:
| Severity | File:Line | Finding | Suggested fix |
|----------|-----------|---------|---------------|
| blocker | path.rb:42 | `ids=` writes before validation | Wrap in transaction |

Severity levels:
- **blocker**: Will cause data corruption, security issue, or crash
- **should-fix**: Bug or significant code smell, should fix before merge
- **nit**: Style or minor improvement, can merge without
- **question**: Need clarification on intent or requirements
