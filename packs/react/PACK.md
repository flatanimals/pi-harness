---
name: react
description: React + TypeScript frontends (Vite, CRA and other non-Next bundlers)
stack: react
version: 1.0.0
---

# React Pack

Harness configuration and conventions for React + TypeScript single-page apps
that are not Next.js. Next.js projects use the `next` pack.

## Usage

This pack is automatically selected when `pi-harness init` detects a
`package.json` with both `react` and `react-dom` and no `next` dependency.
`--pack react` forces it.

The [`frontend`](../frontend/PACK.md) overlay (React component rules, HTML, CSS,
accessibility, client-side security) is always applied with this pack, and the
[`tailwind`](../tailwind/PACK.md) overlay is added when Tailwind CSS is detected.

## What it provides

- **harness.json preset**: one `app` component and check commands built only from
  scripts and tools the project actually has
- **AGENTS.md fragment**: project layout, scripts, env-var and testing conventions
- **Protected paths**: `.env*`, lockfiles, `vite.config.*`, build output

## Check commands

The commands are chosen when `init` runs, so a fresh app never starts with a
failing check. A check is omitted when the project has nothing to run it with.

| Check | Command | When |
| --- | --- | --- |
| typecheck | `npm run typecheck` | the project has a `typecheck` script |
| typecheck | `npx tsc -b` | `typescript` is installed and `tsconfig.json` has `references` (the Vite react-ts template) |
| typecheck | `npx tsc --noEmit` | `typescript` is installed, no `references` |
| lint | `npm run lint` | the project has a `lint` script |
| lint | `npx eslint .` / `npx oxlint` | no `lint` script, but `eslint` with an ESLint config, or `oxlint`, is installed |
| lint | `+ prettier --check` | Prettier is installed and configured: checks only the files git reports as modified or untracked, so unformatted old files never fail the check |
| test | `npm test` | the project has a `test` script (`--passWithNoTests` is added to a plain `vitest` / `jest` script) |
| test | `npx vitest run --passWithNoTests` / `npx jest --passWithNoTests` | vitest or jest installed, no `test` script |

`npx --no-install` is used so a missing tool fails fast instead of being downloaded.

`tsc --noEmit` is not used on the Vite template: its root `tsconfig.json` has
`"files": []` and only references `tsconfig.app.json` / `tsconfig.node.json`, so
`tsc --noEmit` there checks nothing. `tsc -b` is what the template's own `build` does.

The harness has no `build` check type, so `vite build` is not run by the checks gate.
The agent is told to run it before declaring a build-affecting change done.

## Components

One `app` component covering `src/**`, `index.html`, `test/**`, `tests/**` and the
config files whose changes can break lint, types or the build (`package.json`,
`tsconfig*.json`, `vite.config.*`, `vitest.config.*`, `tailwind.config.*`,
`postcss.config.*`, `eslint.config.*`).

## Protected paths

- `.env`, `.env.*`: secrets, and anything `VITE_`-prefixed in them ships to the browser
- `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`
- `vite.config.*`: build configuration (plugins, proxy, `define`), like `next.config.*` in the next pack
- `dist/**`, `coverage/**` (and `build/**` for Create React App): generated output

Not protected on purpose: `public/` (agents legitimately add icons and static
files) and `src/vite-env.d.ts` (the standard place to type `import.meta.env`).
