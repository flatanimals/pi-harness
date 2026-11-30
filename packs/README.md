# Stack Packs

Stack packs extend pi-harness with stack-specific skills and harness.json fragments.

## Available packs

(Coming in step 2)

- `rails/` - Ruby on Rails API conventions
- `next/` - Next.js / React UI conventions
- `node/` - Node.js / TypeScript backend conventions
- `python/` - Python / FastAPI / Django conventions
- `go/` - Go backend conventions

## Pack contract

Each pack is a directory containing:

```
pack-name/
├── PACK.md           # Required: pack metadata and description
├── skills/           # Optional: stack-specific skills
│   └── skill-name/
│       └── SKILL.md
├── fragments/        # Optional: harness.json fragments to merge
│   └── default.json
└── templates/        # Optional: stack-specific templates
    └── ...
```

### PACK.md format

```markdown
---
name: pack-name
description: Short description shown to users
stack: rails | next | node | python | go | ...
version: 1.0.0
---

# Pack Name

Longer description of what this pack provides.

## Usage

Instructions for using this pack.

## Configuration

What to add to harness.json for this stack.
```

### Fragment format

Fragments in `fragments/` are JSON objects that get merged into harness.json:

```json
{
  "components": [
    {
      "name": "api",
      "paths": ["app/**", "lib/**"],
      "test": { "command": "bundle exec rspec" },
      "lint": { "command": "bundle exec rubocop" }
    }
  ],
  "protectedPaths": ["db/schema.rb", "Gemfile.lock"]
}
```

The merge strategy:
- `components`: appended to existing array
- `protectedPaths`: merged with existing, deduplicated
- Other fields: pack values override if not set in harness.json

### Skills

Pack skills follow the same format as core skills. They're automatically
discovered and loaded when the pack is activated.

## Activating a pack

(The activation mechanism will be added in step 2)

Option 1: Install the pack with pi:
```bash
pi install git:github.com/flatanimals/pi-harness#packs/rails
```

Option 2: Add to harness.json:
```json
{
  "packs": ["rails", "next"]
}
```

Option 3: Copy the pack's skills and merge its fragments manually.
