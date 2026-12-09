---
name: rails
description: Ruby on Rails API conventions
stack: rails
version: 1.0.0
---

# Rails Pack

Harness configuration and conventions for Ruby on Rails projects.

## Usage

This pack is automatically selected when `pi-harness init` detects:
- A `Gemfile` file AND `config/application.rb`

## What it provides

- **harness.json preset**: Component paths, test/lint commands
- **AGENTS.md fragment**: Rails development conventions
- **Protected paths**: credentials, master key, schema, lockfile

## Test runner detection

The pack detects your test framework from `Gemfile`:
- `rspec-rails` → `bundle exec rspec`
- otherwise minitest → `bin/rails test` (`bundle exec rails test` without `bin/rails`)

Each component's check only passes the test and lint directories that exist
when it runs (for example `bin/rails test $(ls -d test/services test/jobs 2>/dev/null)`).
A fresh `rails new` app has no `test/jobs`, `test/lib` or `app/services`, and
the tools fail on a path that does not exist. With none of a component's
directories present, the tool runs over the whole project.

## Components

Splits codebase into:
- **models**: ActiveRecord models (`app/models/**`)
- **controllers**: API and web controllers (`app/controllers/**`)
- **services**: Business logic (`app/services/**`)
- **lib**: Utilities (`lib/**`)
