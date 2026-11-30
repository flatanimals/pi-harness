---
description: Implement an approved plan step by step, tests first
argument-hint: "[plan file path]"
---
Implement ${1:-the most recent plan in the configured planDir}.

The plan's Status must be "approved"; if it isn't, stop and say so.
Follow the test-first skill: for each step, write or adjust the failing test, run it, see it fail, implement, run it, see it pass, then move on.

When done:
1. Set the plan Status to "done"
2. Print: Summary / Files changed / How to verify / Assumptions and open questions
3. Do not commit unless explicitly asked.
