---
name: tailwind
description: Overlay for Tailwind CSS v3 and v4 projects on the react and next packs
stack: tailwind
kind: overlay
version: 1.0.0
---

# Tailwind Overlay

An overlay is a cross-cutting layer that composes with a pack. It has no
`harness.json`: it only appends AGENTS.md fragments, so it works the same on a
Vite app and on a Next.js app.

## Usage

Added automatically to the `react` and `next` packs when `init` finds Tailwind
CSS. Detection looks for any of:

- a `tailwindcss` or `@tailwindcss/vite` / `@tailwindcss/postcss` / `@tailwindcss/cli` dependency
- a `tailwind.config.{js,cjs,mjs,ts,cts,mts}` file
- `@import "tailwindcss"` (v4) or `@tailwind base|components|utilities` (v3) in a CSS file under the project root, `src/`, `app/`, `styles/` or `assets/`

The major version is taken from, in order: a v4-only package, the declared range
of `tailwindcss`, the CSS syntax, then the presence of a config file (v3). When it
cannot be determined, only the version-neutral fragment is written and the agent
is told to read the installed version.

## Files

- `AGENTS.fragment.md`: rules that hold in every version
- `AGENTS.v3.fragment.md`: appended for Tailwind v3
- `AGENTS.v4.fragment.md`: appended for Tailwind v4
