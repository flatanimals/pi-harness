---
name: node
description: Node.js / TypeScript backend conventions
stack: node
version: 1.0.0
---

# Node.js Pack

Harness configuration and conventions for Node.js / TypeScript projects.

## Usage

This pack is automatically selected when `pi-harness init` detects:
- A `package.json` file (without Next.js dependency)

## What it provides

- **harness.json preset**: Component paths, test/lint/typecheck commands
- **AGENTS.md fragment**: Node.js development conventions
- **Protected paths**: `.env*`, lockfiles

## Test runner detection

The pack detects your test runner from `package.json`:
- `vitest` → `npm run test` (vitest)
- `jest` → `npm run test` (jest)
- Fallback → `npm test`

## Linting

Detects ESLint configuration and sets up lint command accordingly.

## TypeScript

If `typescript` is a dependency, typecheck is enabled with `npm run typecheck` or `npx tsc --noEmit`.
