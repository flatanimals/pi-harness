
## Node.js / TypeScript conventions

### Code style
- Use ES modules (`import`/`export`, not `require`)
- Prefer `const` over `let`; never use `var`
- Use TypeScript strict mode when available
- Run `npm run lint` before committing

### Testing
- Tests live alongside source (`*.test.ts`, `*.spec.ts`) or in `__tests__/`
- Run tests with `npm test`
- Never skip or weaken tests to make them pass

### Dependencies
- Do not add dependencies without explaining why in the plan
- Prefer well-maintained packages with good TypeScript support
- Check for existing utilities before adding new deps
