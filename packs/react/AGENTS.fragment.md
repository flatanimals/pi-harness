## React + TypeScript conventions

Applies to React single-page apps that are not Next.js (Vite, Create React App, and similar). The frontend rules below (React components, HTML, CSS, accessibility, security) are in the next section.

### Layout
- `src/` holds the app: entry (`main.tsx`), `App.tsx`, `components/`, hooks, and feature folders. Match the structure that is already there before adding a new one.
- `index.html` is the Vite entry document: keep `lang`, a `<title>`, and the viewport meta tag. `public/` is for static files served as-is.
- Never edit `dist/`, `build/`, `coverage/`, lockfiles or `.env*`; they are protected.

### Commands
- Use the project's own scripts (see `package.json`): `npm run dev` to run, `npm run lint`, `npm test`, `npm run build`.
- Typecheck with `npx tsc -b` when `tsconfig.json` has `references` (the Vite template; `tsc --noEmit` checks nothing there), otherwise `npx tsc --noEmit`.
- Run `npm run build` before calling a change that touches config, dependencies, imports or env vars done. The checks gate does not run the build.

### TypeScript
- Keep `strict` on. No `any`; use `unknown` and narrow, or a real type. No `@ts-ignore`; if one is unavoidable use `@ts-expect-error` with a reason.
- Type component props with an interface or type alias; let return types be inferred.
- Type `import.meta.env` in `src/vite-env.d.ts` (`interface ImportMetaEnv`) instead of casting.

### Environment variables
- Vite inlines only `VITE_`-prefixed variables into the client bundle (Create React App: `REACT_APP_`). Everything with that prefix is public. Never put an API secret, private key or password in one, even in a git-ignored `.env`. Secrets belong in a server or edge function.
- Read variables through `import.meta.env.VITE_*` (CRA: `process.env.REACT_APP_*`), and document new ones in `.env.example` without values.

### Testing
- Use the runner the project already has (Vitest or Jest) with React Testing Library when present.
- Query by role and accessible name (`getByRole('button', { name: /save/i })`) before test IDs. That also checks the accessibility of what you built.
- Test behavior a user can observe, not component internals or hook call counts.

Sources: Vite env variables (https://vite.dev/guide/env-and-mode), TypeScript project references (https://www.typescriptlang.org/docs/handbook/project-references.html), Testing Library query priority (https://testing-library.com/docs/queries/about#priority).
