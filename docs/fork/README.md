# About this fork

`tomdaniel-it/call-me` is a fork of [ZeframLou/call-me](https://github.com/ZeframLou/call-me) (MIT).
It tracks upstream's `main` and adds a small number of documented changes on top.

| | |
| --- | --- |
| Upstream | `https://github.com/ZeframLou/call-me` (remote `upstream`) |
| Last synced upstream version | `v1.0.3` (`4e0aa20`, 6 Apr 2026) |
| Fork version | `1.0.3-fork.3` |
| Setup | [SETUP.md](SETUP.md) |
| Install | `/plugin marketplace add tomdaniel-it/call-me`, then `/plugin install callme@callme-fork` |
| Update the installed plugin | `/plugin marketplace update callme-fork` |

## Change register

Every way this fork differs from upstream is listed here, with its own page.

| # | Change | Status | Upstream files touched | Page |
| --- | --- | --- | --- | --- |
| 001 | Barge-in: interrupt Claude mid-sentence; never drop the caller's words | Active | `phone-call.ts`, `providers/types.ts`, `providers/stt-openai-realtime.ts`, `providers/index.ts`, `providers/tts-openai.ts`, `index.ts`, `SKILL.md`, plugin manifests, `.env.example`, `README.md` banner | [001-barge-in.md](changes/001-barge-in.md) |
| 002 | Secret guardrails (hooks, scanner, CI) and fork tooling | Active | `.gitignore` (appended) | [002-secret-guardrails.md](changes/002-secret-guardrails.md) |
| 003 | Telnyx for speech-to-text and text-to-speech instead of OpenAI | Active | `providers/index.ts`, `providers/types.ts`, `phone-call.ts`, `plugin.json`, `.env.example`, `README.md` banner | [003-telnyx-speech.md](changes/003-telnyx-speech.md) |
| 004 | Call security: no unlocked paths, tunnel only during calls, dependency updates | Active | `phone-call.ts`, `webhook-security.ts`, `ngrok.ts`, `index.ts`, `providers/index.ts`, `package.json`, `bun.lock` | [004-call-security.md](changes/004-call-security.md) |
| 005 | Caller check: verify by voice or authenticator code before private news or instructions | Active | `phone-call.ts`, `index.ts`, `package.json`, `bun.lock`, `SKILL.md`, `plugin.json`, `.env.example` | [005-caller-check.md](changes/005-caller-check.md) |
| 006 | No automatic calls: upstream's `Stop` hook removed for now | Active | `hooks/hooks.json` (deleted) | [006-no-automatic-calls.md](changes/006-no-automatic-calls.md) |

Adding a change: copy [changes/TEMPLATE.md](changes/TEMPLATE.md) to the next number, fill it in, and add a row here in the same commit.
When upstream ships an equivalent of one of our changes, set its status to "Upstreamed in vX", drop our version during the sync, and keep the page for history.

## Rules for fork changes

1. Put new behaviour in new files where possible, and keep edits to upstream files small and local.
2. Don't reformat upstream files. Edits to upstream's README are limited to the banner at the top.
3. Each change page lists every upstream file it touches and a "Retest after upstream sync" checklist.
4. Never commit secrets or real phone numbers: the repo is public. See [CLAUDE.md](../../CLAUDE.md).

## Status

Where things stand, open items and the next task: [STATUS.md](STATUS.md).

## Syncing

See [SYNC.md](SYNC.md), or run `/sync-upstream` in Claude Code.

## History

| Date | Fork version | Upstream base | Notes |
| --- | --- | --- | --- |
| 2026-12-22 | 1.0.3-fork.1 | v1.0.3 | Fork created: 001 barge-in, 002 guardrails |
| 2026-12-22 | 1.0.3-fork.2 | v1.0.3 | 003 Telnyx speech, 004 call security |
| 2026-12-22 | 1.0.3-fork.3 | v1.0.3 | 005 caller check, 006 no automatic calls |
