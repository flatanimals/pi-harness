---
name: test-first
description: Use when implementing features. Write or adjust the failing test before implementing.
---
# Test first (TDD workflow)

For each piece of functionality, write the test before the implementation.

## Workflow

1. **Write or adjust the test** that will prove the feature works
   - Focus on behavior, not implementation
   - Test the happy path and at least one failure case
   - Use existing test patterns and fixtures

2. **Run the test** and confirm it fails
   - The failure should be for the right reason (missing functionality, not syntax error)
   - If it passes, the test isn't testing anything new

3. **Implement the minimum code** to make the test pass
   - Don't over-engineer; just make it work
   - Follow existing patterns in the codebase

4. **Run the test** and confirm it passes

5. **Refactor if needed**, keeping tests green

6. **Move to the next test**

## Rules

- Never delete, skip, or loosen a test to make it pass. Fix the code.
- If a test is genuinely wrong, explain why in your response before changing it.
- Run the relevant test suite after each change, not just at the end.
- If tests are slow, run the focused test first, then the full suite.

## Anti-patterns to avoid

- Writing all tests at once, then all implementation
- Writing implementation first and "backfilling" tests
- Testing implementation details instead of behavior
- Mocking so heavily that tests prove nothing
