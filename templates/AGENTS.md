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
- Commit secrets, `.env`, `master.key`, or private keys
- Use `git commit --no-verify`, `core.hooksPath` overrides, or env tricks to skip hooks
- Echo or log secret values (including in run logs)

## Secret hygiene
If secret-scan blocks a change: move the value to env/credentials, rotate if it may have leaked, update `.gitignore`, then retry without bypasses. See the `secret-hygiene` skill.

## See also
- harness.json for component, check, secretScan, and usage configuration
- docs/plans/ for plan documents
