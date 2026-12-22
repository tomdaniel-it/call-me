# 002: Secret guardrails and fork tooling

| | |
| --- | --- |
| Status | Active, in fork since `1.0.3-fork.1` |
| Upstream base | `v1.0.3` (`4e0aa20`) |
| Upstream PR | Not intended (fork-specific) |

## What it does

This repository is public, so secrets and personal data must never land in it. Several layers enforce that, and they share one scanner:

- `scripts/secret-scan.sh`: bash 3.2-compatible (macOS default), no dependencies. Modes: `--staged`, `--range <git log args>`, `--all`, `--stdin <path>`.
  It never prints the secret, only its first 4 characters.
- `scripts/secret-patterns.txt`: what counts as a secret:
  - OpenAI/Anthropic, Telnyx, Twilio SID, ngrok, GitHub, AWS, Google, Slack and Stripe keys
  - PEM private keys, JWTs, bearer tokens, credentials in URLs
  - quoted or `.env`-style assignments to `*TOKEN`/`*KEY`/`*SECRET`/`*PASSWORD`/`*_SID`
  - real E.164 phone numbers
- `scripts/secret-forbidden-files.txt`: files that are blocked whatever they contain: `.env*` (not `.env.example`), keys/certificates, credentials, `.claude-call/`, `.claude/settings.local.json`, `.npmrc`/`.netrc`, `ngrok.yml`, audio recordings.
- `.secretsallow`: narrow placeholder regexes such as `your_...`, `${VAR}`, `config.x` and the fake `+1555...` numbers. Matches are removed before scanning.
- `.githooks/pre-commit` (staged changes) and `.githooks/pre-push` (all commits being pushed, minus those already upstream).
- `scripts/setup-hooks.sh`: sets `core.hooksPath=.githooks` and adds the `upstream` remote. Claude Code runs it on every session start.
- `.claude/settings.json` + `scripts/claude-guard.ts`:
  - **denies** `--no-verify`, `git commit -n`, `git add -f`, and changing `core.hooksPath`; **asks** only before `git update-index --assume-unchanged`/`--skip-worktree`
  - doesn't check file edits or other commands (owner's choice, since `1.0.3-fork.2`): those prompts fired on harmless commands, and secrets are caught at commit and push anyway. The guard's `write` mode still exists and is tested, but `.claude/settings.json` no longer calls it
  - fails closed if bun is missing
- `.gitignore`: fork section with all of the above.
- `.github/workflows/ci.yml` (switched off on GitHub since 22 Dec 2026, checks run locally only). When on, it:
  - scans every tracked file and every fork commit
  - runs `scripts/test-guardrails.sh` on Linux and macOS
  - runs the server tests and the typecheck
- `.github/workflows/upstream-watch.yml`: weekly issue when upstream has new commits, listing files both sides changed.
- `CLAUDE.md`, `docs/fork/`, `scripts/sync-upstream.sh`, `.claude/commands/sync-upstream.md`: the documentation and update process.

Limits: local git hooks can be skipped by someone typing `--no-verify` in their own terminal. With CI off, nothing scans those commits with our own patterns. GitHub's own Push Protection, enabled in the repo settings, blocks known key formats server-side before they are accepted.

## Files touched

All new files except `.gitignore` (fork section appended at the end, low conflict risk).

## Tests

`bash scripts/test-guardrails.sh`: 37 checks in a throwaway repo, with fake secrets generated at runtime:

- every pattern blocked at commit
- placeholders allowed
- gitignore entries
- pre-push catches a commit that skipped pre-commit
- every Claude guard decision (deny/ask/allow)

## Retest after upstream sync

- [ ] `bash scripts/secret-scan.sh --all` passes. New upstream placeholders may need a narrow `.secretsallow` entry, approved by the owner.
- [ ] `bash scripts/test-guardrails.sh` passes
- [ ] `.gitignore` merged cleanly and the fork section is still at the end
- [ ] If upstream added its own `CLAUDE.md`, `.claude/settings.json` or `.githooks`, merge them into ours without dropping any guardrail
- [ ] If upstream introduced new secret-bearing settings (new provider keys), add their key format to `scripts/secret-patterns.txt`
