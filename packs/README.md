# Stack Packs

Stack packs provide stack-specific harness.json presets and AGENTS.md fragments.

## Available packs

- `node/` - Node.js / TypeScript backend conventions
- `next/` - Next.js / React UI conventions
- `rails/` - Ruby on Rails API conventions
- `react/` - React + TypeScript frontends that are not Next.js (Vite, CRA)

And overlays, which add guidance to a pack instead of replacing it (see [Overlays](#overlays)):

- `frontend/` - React component rules, HTML, CSS, accessibility, client-side security (applied to `react` and `next`)
- `tailwind/` - Tailwind CSS v3 / v4 guidance (applied to `react` and `next` when Tailwind is detected)

## Pack contract

Each pack is a directory containing:

```
pack-name/
├── PACK.md              # Required: pack metadata and description
├── harness.json         # Required: harness.json preset (validated against schema)
├── AGENTS.fragment.md   # Required: AGENTS.md fragment to append
└── skills/              # Optional: stack-specific skills
    └── skill-name/
        └── SKILL.md
```

### PACK.md format

```markdown
---
name: pack-name
description: Short description shown to users
stack: rails | next | node | ...
version: 1.0.0
---

# Pack Name

Longer description of what this pack provides.

## Usage

Instructions for using this pack.
```

### harness.json preset

A complete harness.json configuration for the stack, validated against
`schemas/harness.schema.json`. The `init` command may customize it based on
detected project features (e.g., test runner, TypeScript, ORM).

### AGENTS.fragment.md

A markdown fragment appended to the base AGENTS.md template. Contains
stack-specific conventions, style guides, and rules.

### Skills

Pack skills follow the same format as core skills. They're discovered when
the pack is installed.

## Using packs

### Option 1: `pi-harness init` (recommended)

```bash
# From GitHub source. Bare `npx pi-harness` is an unrelated npm package.
# (`npx @flatanimals/pi-harness init` is coming soon, not yet published.)
npx --yes --package github:flatanimals/pi-harness pi-harness init                # Auto-detect stack
npx --yes --package github:flatanimals/pi-harness pi-harness init --pack next    # Specify pack (node, next, react, rails)
npx --yes --package github:flatanimals/pi-harness pi-harness init --force        # Overwrite existing files

# Or, from a clone of this repo
node bin/pi-harness.mjs init
```

### Option 2: Install the harness with pi

```bash
pi install git:github.com/flatanimals/pi-harness
```

Packs are applied by `init`; installing with pi loads the extensions, skills
and prompts.

### Option 3: Copy manually

Copy the pack's harness.json and merge AGENTS.fragment.md into your AGENTS.md.

## Stack detection

The `init` command detects stacks as follows:

1. **Rails**: `Gemfile` exists AND `config/application.rb` exists
2. **Next.js**: `package.json` with `next` dependency
3. **React**: `package.json` with `react` AND `react-dom` (dependencies, devDependencies or peerDependencies), and no `next`
4. **Node.js**: `package.json` (fallback)

The order matters: a Next.js app also depends on `react` and `react-dom`, so it is matched
before the React pack, and a Rails app with a React frontend stays a Rails app.

Additional detection:
- **Test runner**: vitest, jest, rspec, minitest
- **TypeScript**: presence in dependencies
- **ORM**: Prisma, Drizzle (for Next.js protected paths)
- **Bundler** (react pack): Vite (`vite.config.*` or `vite` dependency), Create React App (`react-scripts`), other
- **Overlays**: see below

| Project | Pack | Overlays |
| --- | --- | --- |
| `react` + `react-dom` + Vite | `react` | `frontend` |
| the above + Tailwind v4 (`@tailwindcss/vite`, `@import "tailwindcss"`) | `react` | `frontend`, `tailwind` (v4) |
| `react` + `react-dom` + Tailwind v3 (`tailwind.config.js`) | `react` | `frontend`, `tailwind` (v3) |
| `next` + Tailwind | `next` | `frontend`, `tailwind` |
| `next` | `next` | `frontend` |
| Express, Fastify, plain Node | `node` | none |
| Rails | `rails` | none |

## Overlays

A pack picks the project layout, check commands and protected paths. An overlay is a
cross-cutting layer that composes with a pack: `init` appends its AGENTS.md fragment after the
pack's own. Overlays do not change `.pi/harness.json`.

```
overlay-name/
├── PACK.md                 # Required: metadata, with `kind: overlay`
└── AGENTS.fragment.md      # Required: AGENTS.md fragment to append
```

Overlays are detected independently of the pack, so `tailwind` applies the same way to a Vite
app and a Next.js app. `--pack` overrides the pack but overlays are still detected, and the
`Overlays:` line in the init output shows what was applied. `tailwind` also has
`AGENTS.v3.fragment.md` and `AGENTS.v4.fragment.md`: only the one for the detected major version is
appended, and neither when the version cannot be determined.

## secretScan / usage defaults

All packs enable `secretScan` and `usage` by default:

- **rails**: allowlists `config/credentials.yml.enc` (and nested `*.yml.enc`); `config/master.key` is always blocked
- **node** / **next**: empty path allowlist; block on commit, push, and write

`pi-harness init` also installs a git pre-commit hook (`pi-harness scan --staged`) unless `--no-hooks` is passed.
It adds the run-log directory (`.pi/runs/`) to `.gitignore` as well.

`protectedPaths` use gitignore-like matching: entries without a slash
(`yarn.lock`, `.env`) apply at any depth, entries with a slash
(`db/schema.rb`, `prisma/migrations/**`) are anchored to the repo root.
