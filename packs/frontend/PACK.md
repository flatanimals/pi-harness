---
name: frontend
description: Overlay for React-based packs (react, next): React component rules, HTML, CSS, accessibility, client-side security
stack: frontend
kind: overlay
version: 1.0.0
---

# Frontend Overlay

An overlay is a cross-cutting layer that composes with a pack. It has no
`harness.json`: it only appends its `AGENTS.fragment.md` to the generated
`AGENTS.md`.

## Usage

Applied automatically to the `react` and `next` packs. It does not change the
generated `.pi/harness.json`.

## What it covers

- React component rules: hooks, keys, effects, typed props
- HTML semantics
- CSS conventions
- Accessibility (WCAG 2.2 AA basics)
- Client-side security: `dangerouslySetInnerHTML`, secrets in client bundles
