# pi-harness

General-purpose [Pi coding agent](https://github.com/earendil-works/pi) harness: config-driven core + stack packs, extensible per codebase.

## What is this?

pi-harness provides a reusable foundation for running Pi in production codebases. Instead of hardcoding paths, commands, and rules for each repo, you define them once in `harness.json` and get:

- **Approval gate**: Human-in-the-loop for code changes (plan writes are always allowed)
- **Protected paths**: Block writes to sensitive files (.env, secrets, lockfiles)
- **Checks gate**: Run tests/lint/typecheck before the agent settles; retry on failure
- **Run logging**: Audit trail of agent runs, decisions, and outcomes
- **Generic prompts**: /plan, /build, /verify, /review, /ship
- **Generic skills**: plan-first, test-first, careful-refactor, review-ai-diff

## Quickstart

### Option 1: Install via Pi package (recommended)

```bash
# Install globally
pi install git:github.com/flatanimals/pi-harness

# Or install per-project
pi install git:github.com/flatanimals/pi-harness --local
```

### Option 2: Try without installing

```bash
pi -e git:github.com/flatanimals/pi-harness
```

### Option 3: Clone and copy

```bash
git clone https://github.com/flatanimals/pi-harness.git
# Copy extensions/, skills/, prompts/ to your project's .pi/
```

### Configure your project

Create `.pi/harness.json` (or copy from `templates/harness.json`):

```json
{
  "$schema": "https://raw.githubusercontent.com/flatanimals/pi-harness/main/schemas/harness.schema.json",
  "components": [
    {
      "name": "app",
      "paths": ["src/**"],
      "test": { "command": "npm test" },
      "lint": { "command": "npm run lint" }
    }
  ],
  "protectedPaths": [".env", "*.lock"],
  "planDir": "docs/plans",
  "approval": { "mode": "required" }
}
```

## harness.json Reference

### components

Array of codebase components. Each component defines path globs and optional check commands.

```json
{
  "components": [
    {
      "name": "api",
      "paths": ["api/**", "lib/api/**"],
      "test": { "command": "bundle exec rspec", "timeout": 300000 },
      "lint": { "command": "bundle exec rubocop" },
      "typecheck": { "command": "bundle exec steep check" }
    },
    {
      "name": "ui",
      "paths": ["ui/**", "components/**"],
      "test": { "command": "npm test" },
      "lint": { "command": "npm run lint" },
      "typecheck": { "command": "npm run typecheck" }
    }
  ]
}
```

When files change, pi-harness maps them to components and runs the relevant checks.

### protectedPaths

Path patterns that the agent must never write to.

```json
{
  "protectedPaths": [
    ".env",
    ".env.*",
    "config/secrets/**",
    "*.lock",
    "db/schema.rb"
  ]
}
```

Default protected paths (always included): `.env`, `.git/`, `node_modules/`

### planDir

Directory for plan documents. Defaults to `docs/plans`.

```json
{
  "planDir": "docs/plans"
}
```

Writes to this directory are automatically exempt from approval.

### approval

Controls the approval gate for code changes.

```json
{
  "approval": {
    "mode": "required",  // "required" | "off"
    "exemptPaths": ["docs/**", "*.md"]
  }
}
```

- `mode: "required"`: First code edit is held until user approves (default)
- `mode: "off"`: No approval required
- `exemptPaths`: Glob patterns that don't require approval (planDir is auto-added)

Headless mode (no UI) fails closed when approval is required.

### checks

Configuration for running checks before the agent settles.

```json
{
  "checks": {
    "maxRetries": 2,           // 0-5, how many times to retry failed checks
    "defaultTimeout": 300000,  // milliseconds, default 5 minutes
    "runOn": "settle"          // "settle" | "off"
  }
}
```

### runLog

Audit logging for agent runs.

```json
{
  "runLog": {
    "enabled": true,
    "dir": ".pi/runs"
  }
}
```

Logs are written as JSONL files, one per day.

### secretScan

Hard gate against committing, pushing, or writing secrets. Uses gitleaks when on PATH, otherwise a built-in ruleset.

```json
{
  "secretScan": {
    "enabled": true,
    "scanner": "auto",
    "allowlist": {
      "paths": ["config/credentials.yml.enc"],
      "rules": [],
      "fingerprints": []
    },
    "blockOn": ["commit", "push", "write"]
  }
}
```

- Findings report **file, line, rule id only** — never secret values
- Blocks `--no-verify`, `core.hooksPath` overrides, and related env tricks on git commit/push
- `pi-harness init` installs a chaining pre-commit hook (`pi-harness scan --staged`); use `--no-hooks` to skip
- Rails pack allowlists `credentials.yml.enc`; `master.key` is always blocked

### usage

Token usage accounting with JSONL, end-of-session summary, and optional exporters.

```json
{
  "usage": {
    "enabled": true,
    "jsonl": true,
    "summary": true,
    "otel": { "enabled": false, "endpoint": "http://localhost:4318/v1/metrics" },
    "prometheusTextfile": "",
    "extraToolLabels": []
  }
}
```

Metric labels are cardinality-bounded: `model`, `provider`, `tool`, `token_type`, `phase`, `outcome` only.

#### Grafana / Prometheus

Metrics (when Prometheus textfile or OTLP is enabled):

| Metric | Type | Labels |
|--------|------|--------|
| `pi_harness_tokens_total` | counter | model, provider, tool, token_type, phase, outcome |
| `pi_harness_cost_usd_total` | counter | model, provider, tool, phase, outcome |
| `pi_harness_tool_calls_total` | counter | model, provider, tool, phase, outcome |
| `pi_harness_tokens_per_tool_call` | histogram | model, provider, tool, phase, outcome |

Example PromQL:

```promql
# Tokens by model over the last hour
sum by (model, token_type) (increase(pi_harness_tokens_total[1h]))

# Cost by tool
sum by (tool) (increase(pi_harness_cost_usd_total[24h]))

# p95 tokens per tool call
histogram_quantile(0.95, sum by (tool, le) (rate(pi_harness_tokens_per_tool_call_bucket[5m])))
```

OTLP uses the official `@opentelemetry/sdk-metrics` + `@opentelemetry/exporter-metrics-otlp-http` packages (optionalDependencies; lazily imported when `usage.otel.enabled`). Install them if you enable OTLP. Headers come from `OTEL_EXPORTER_OTLP_HEADERS` only — never from harness.json.

The pre-commit hook prefers `node_modules/.bin/pi-harness`, then a PATH `pi-harness`; it never runs bare `npx pi-harness` (wrong public package). Humans may set `PI_HARNESS_SKIP_SCAN=1` (loud warning); agents are blocked from setting that env var on git commands.

## Prompts

| Command | Description |
|---------|-------------|
| `/plan <task>` | Research and write an implementation plan |
| `/build [plan]` | Implement an approved plan, tests first |
| `/verify` | Run all checks and report results |
| `/review [base]` | Review diff like a senior reviewer |
| `/ship [branch]` | Commit and open a draft PR |

## Skills

| Skill | When to use |
|-------|-------------|
| `plan-first` | Before any non-trivial change |
| `test-first` | When implementing features |
| `careful-refactor` | When refactoring existing code |
| `review-ai-diff` | When reviewing AI-generated code |
| `secret-hygiene` | When secret-scan blocks a change |

## Extending for your codebase

1. Copy `templates/AGENTS.md` to your repo root and customize
2. Copy `templates/plan-document.md` to your planDir
3. Create `.pi/harness.json` with your components and commands
4. Optionally add stack packs (see below)

## Stack Packs

Stack packs add stack-specific skills and configuration fragments. See `packs/README.md` for the pack contract.

Available packs (coming in step 2):
- `rails/` - Ruby on Rails API conventions
- `next/` - Next.js / React UI conventions
- `node/` - Node.js / TypeScript backend conventions
- `python/` - Python / FastAPI / Django conventions
- `go/` - Go backend conventions

## How Pi loads this package

Pi supports three installation methods:

1. **npm/git package**: `pi install git:github.com/flatanimals/pi-harness`
   - Installed to `~/.pi/agent/packages/`
   - Extensions, skills, prompts auto-discovered
   - Updates with `pi update --extensions`

2. **One-off load**: `pi -e git:github.com/flatanimals/pi-harness`
   - Cached in `~/.pi/agent/tmp/extensions/`
   - Re-fetched on each start

3. **Local copy**: Copy to `.pi/extensions/`, `.pi/skills/`, `.pi/prompts/`
   - Loaded after project trust is granted
   - Full control, manual updates

The package declares entry points in `package.json`:

```json
{
  "pi": {
    "extensions": ["./dist/extensions/index.js"],
    "skills": ["./skills"],
    "prompts": ["./prompts"]
  }
}
```

## Development

```bash
# Install dependencies
npm install

# Build
npm run build

# Run tests
npm test

# Typecheck
npm run typecheck
```

## Project structure

```
pi-harness/
├── src/
│   ├── config/           # Config loading and validation
│   │   ├── types.ts
│   │   ├── loader.ts
│   │   ├── validator.ts
│   │   └── *.test.ts
│   ├── extensions/       # Core Pi extensions
│   │   ├── index.ts      # Main entry point
│   │   ├── approval-gate.ts
│   │   ├── protected-paths.ts
│   │   ├── checks-gate.ts
│   │   ├── run-log.ts
│   │   ├── secret-scan.ts
│   │   └── usage-meter.ts
│   ├── secret-scan/      # Credential-leak scanner
│   ├── usage/            # Token usage accounting
│   ├── cli/              # init + scan
│   └── utils/            # Shared utilities
│       ├── component-matcher.ts
│       ├── path-matcher.ts
│       └── *.test.ts
├── schemas/
│   └── harness.schema.json
├── skills/
│   ├── plan-first/
│   ├── test-first/
│   ├── careful-refactor/
│   └── review-ai-diff/
├── prompts/
│   ├── plan.md
│   ├── build.md
│   ├── verify.md
│   ├── review.md
│   └── ship.md
├── templates/
│   ├── AGENTS.md
│   ├── plan-document.md
│   └── harness.json
├── packs/                # Stack packs (step 2)
│   └── README.md
└── examples/
    └── sample-node/      # Example project
```

## License

MIT
