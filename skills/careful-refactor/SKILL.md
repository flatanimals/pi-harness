---
name: careful-refactor
description: Use when refactoring existing code. Preserves behavior with test coverage.
---
# Careful refactoring

Refactor code safely by ensuring test coverage before and after changes.

## Before refactoring

1. **Understand the current behavior** by reading tests and running them
2. **Add tests if coverage is missing** for the code you're about to change
3. **Run all relevant tests** and confirm they pass
4. **Commit the test additions** separately from the refactor (if applicable)

## During refactoring

1. **Make small, incremental changes** that keep tests passing
2. **Run tests after each change**, not just at the end
3. **Don't change behavior and structure at the same time**
   - First make the structural change (rename, move, extract)
   - Then make the behavioral change (if any) in a separate step
4. **Keep the diff reviewable**: if it's getting large, break it into smaller PRs

## Common refactoring moves

- **Extract**: Pull code into a named function/method/class
- **Inline**: Replace abstraction with inline code (when abstraction isn't earning its keep)
- **Rename**: Make names clearer (functions, variables, files)
- **Move**: Relocate code to a better home
- **Replace conditional with polymorphism**: When if/switch is duplicated

## Rules

- Tests should pass before, during, and after the refactor
- If you find a bug during refactoring, note it and fix it in a separate change
- Don't mix refactoring with feature work in the same commit
- If existing tests are fragile, stabilize them first
