---
name: plan-first
description: Use before any non-trivial change. Produces an approved plan document before code is touched.
---
# Plan first

Before writing code, create a plan that will be reviewed and approved.

## Steps

1. **Restate the goal** and acceptance criteria from the ticket or brief. Make each criterion testable.

2. **Map the current state**: list the files the change will touch. Read and understand their current implementation. Cite specific paths.

3. **Find the closest existing pattern** in the codebase (a similar feature, component, or flow) and say you will follow it.

4. **Design data first** (if applicable):
   - Schema changes, constraints, indexes
   - Migration with backfill strategy and rollback plan
   - Then API/service layer, then UI

5. **List the tests by name** before any code. Each acceptance criterion should have at least one test.

6. **Call out risks**:
   - Data loss or corruption
   - Security/auth issues
   - Performance (N+1, unbounded queries)
   - Breaking changes or deploy order
   - Product ambiguities that need clarification

7. **Break the work into 3–8 steps**, each ending in a green test run.

8. **Write the plan document** using the plan template. Set Status to "draft", then stop and ask for approval.

## Rules

- Do not edit any code files until the plan is approved
- The plan document itself can be written without approval (it's exempt)
- If the task is trivial (typo fix, comment update), skip the plan and say why
