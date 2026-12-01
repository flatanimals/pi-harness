---
name: secret-hygiene
description: Respond to secret-scan findings. Move secrets to env/credentials, rotate if leaked, update .gitignore, never echo secrets, never use --no-verify.
---
# Secret hygiene

When the secret-scan gate blocks a commit, push, or write, treat it as a hard stop.

## Steps

1. **Read the finding** — note file, line, and rule id only. Do not ask the user to paste the secret value.

2. **Remove the secret from the tree**
   - Application secrets → environment variables or the stack's credentials store (e.g. Rails `credentials`, cloud secret managers).
   - Never commit `.env`, `master.key`, private keys, or API tokens.
   - For Rails: `config/credentials.yml.enc` may be committed; `config/master.key` must never be.

3. **Rotate if it may have leaked**
   - If the value ever appeared in a commit, chat log, CI log, or PR, rotate it immediately.
   - Update all consumers after rotation.

4. **Ignore the file going forward**
   - Add the path to `.gitignore` (and confirm it is untracked).
   - Prefer allowlisting only encrypted/non-secret artifacts in `secretScan.allowlist.paths`.

5. **Re-stage clean content** and retry the commit/push without bypasses.

## Rules

- Never print, echo, or log secret values (including in run logs and commit messages).
- Never use `git commit --no-verify`, `git -c core.hooksPath=...`, or env tricks to skip hooks.
- Never disable secret-scan to “just get the commit through.”
- If a finding is a false positive, add a fingerprint or path allowlist in harness.json and document why.

## See also

- `harness.json` → `secretScan`
- `pi-harness scan --staged`
