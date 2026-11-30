# Agent rules: [Project Name]

## What this is
[One paragraph describing the project: what it does, tech stack, main components.]

## Commands
[List the commands to run tests, lint, typecheck, build, etc. Use the actual commands for your stack.]

- Boot: `[command to start the app]`
- Test: `[command to run tests]`
- Lint: `[command to run linter]`
- Typecheck: `[command to run type checker]`

## Workflow (non-negotiable)
1. **Plan first.** For any change bigger than a typo, write a plan document and stop for approval. No code edits before the plan is approved.
2. **Tests first.** Write or adjust the failing test, then implement.
3. **Small steps.** One logical change per commit, run the relevant suite after each step.
4. **Finish with a summary**: Summary, Files changed, How to verify, Assumptions and open questions.

## Conventions
[Project-specific conventions: code style, naming, file organization, etc.]

## Don't
- Edit files in .git/, node_modules/, or other generated directories
- Delete, skip, or loosen tests to make them pass
- Commit, push, or open PRs unless asked
- Add dependencies without explaining why in the plan

## See also
- harness.json for component and check configuration
- docs/plans/ for plan documents
