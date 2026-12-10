# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-09

First public release. The npm package name is `@flatanimals/pi-harness` (the unscoped
`pi-harness` name belongs to an unrelated package), but publishing to npm is pending, so for now
install from GitHub source. The CLI command is `pi-harness`.

### Added

- Core Pi extensions (#1): approval gate, protected paths, checks gate (runs test, lint and
  typecheck for the components an agent changed, with retries) and run log.
- Generic `/plan`, `/build`, `/verify`, `/review` and `/ship` prompts, and the `plan-first`,
  `test-first`, `careful-refactor` and `review-ai-diff` skills.
- `pi-harness init` (#2): detects Node, Next.js or Rails and writes `.pi/harness.json`,
  `AGENTS.md` and `docs/plans/`, with `--pack`, `--yes`, `--force` and `--dir`.
- Stack packs for Node, Next.js and Rails (#2).
- Secret-scan hard gate (#3): blocks secrets in file writes, bash commands, `git commit` and
  `git push`, using gitleaks when available and a built-in ruleset otherwise. Findings report
  file, line and rule only, never the value. Also adds `pi-harness scan` and a pre-commit hook
  installed by `init` (`--no-hooks` to skip), plus the `secret-hygiene` skill.
- Usage meter (#3): token and cost accounting with JSONL, summary, OTLP and Prometheus sinks.
- Trust policy (#4): in a project Pi has not trusted, `harness.json` can add protections but
  cannot weaken the gates or run its own check commands.
- MIT `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md` and a README written for newcomers (#5).
- npm packaging for `@flatanimals/pi-harness` (publish pending): a `files` whitelist (no tests, fixtures or `.pi/` in the
  package), `publishConfig.access: public`, and a `prepublishOnly` script that runs typecheck
  and the tests.
- `init` warns when the pre-commit hook it installed has no `pi-harness` binary to run, since
  every commit would fail until one is installed.

### Changed

- Hardened gates (#4): shell-aware command analysis (chains, `xargs`, `find -delete`,
  redirects), absolute-path and symlink-safe protected paths, and enforced `maxRetries`.
  Approval and run-log state now span continuations of one task.
- Rails pack: check commands only pass the test and lint directories that exist when they run.
  A fresh `rails new` app has no `test/jobs`, `test/lib` or `app/services`, and `rails test`,
  rspec and rubocop exit non-zero on a missing path, so the `services` and `lib` checks failed on
  every run. `test/services` is now covered for minitest.
- The `peerDependency` on `@earendil-works/pi-coding-agent` is now optional, so
  running the CLI with `npx` no longer downloads the whole Pi agent.
- The README, CLI help, `init` warning and pre-commit hook message use GitHub-source install
  commands. The npm package is marked "coming soon, not yet published".

### Fixed

- Running the installed `pi-harness` bin (`node_modules/.bin/pi-harness`, or `npx`) ran `init`
  twice; the second run failed with "already exists" and exit code 1.
- The gitleaks scanner passed `--no-git` to `gitleaks dir`, which gitleaks 8.19 and later
  reject. The scan then silently found nothing, so with a current gitleaks installed the
  secret-scan write gate let secrets through. A gitleaks run that fails now blocks instead.
- The untrusted-project secret-scan test used a low-entropy fake key that gitleaks ignores, so it
  failed on any machine with gitleaks installed.

[Unreleased]: https://github.com/flatanimals/pi-harness/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/flatanimals/pi-harness/releases/tag/v0.1.0
