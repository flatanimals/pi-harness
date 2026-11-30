---
name: next
description: Next.js / React UI conventions
stack: next
version: 1.0.0
---

# Next.js Pack

Harness configuration and conventions for Next.js / React projects.

## Usage

This pack is automatically selected when `pi-harness init` detects:
- A `package.json` with `next` as a dependency

## What it provides

- **harness.json preset**: Component paths for app/pages/components, test/lint/typecheck commands
- **AGENTS.md fragment**: Next.js development conventions
- **Protected paths**: `.env*`, lockfiles, `next.config.*`, migration files

## Test runner detection

The pack detects your test runner from `package.json`:
- `vitest` → `npm run test` (vitest)
- `jest` → `npm run test` (jest)
- `@playwright/test` → Playwright e2e
- Fallback → `npm test`

## ORM detection

Detects Prisma or Drizzle and protects migration files accordingly.

## Components

Splits codebase into:
- **app**: App router pages and layouts (`app/**`)
- **pages**: Pages router (`pages/**`)
- **ui**: React components (`components/**`)
- **lib**: Utilities and APIs (`lib/**`, `utils/**`)
