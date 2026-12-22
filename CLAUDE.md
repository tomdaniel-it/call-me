# CallMe fork: tomdaniel-it/call-me

Public fork of [ZeframLou/call-me](https://github.com/ZeframLou/call-me), a Claude Code plugin that phones the user.
The fork adds barge-in (interrupting Claude mid-sentence) and secret guardrails. Two rules come before everything else.

## Rule 1: nothing secret or personal is ever committed (this repo is PUBLIC)

Never commit, and never write into a tracked file:

- API keys, tokens, auth tokens, account SIDs (OpenAI, Telnyx, Twilio, ngrok, GitHub, anything)
- private keys, certificates, `.env` files other than `.env.example`, credential files
- real phone numbers. Use the fake ones only: `+15551234567`, `+1234567890`, or runs of zeros such as `+32400000000`
- call recordings or transcripts

Where secrets live instead: the `env` block of `~/.claude/settings.json` (outside this repo), or a local `.env`, which is gitignored.
Tracked files only ever contain placeholders such as `your_api_key` or `${CALLME_PHONE_AUTH_TOKEN}`.

These guardrails enforce it, and must never be bypassed or weakened:

| Layer | What it does |
| --- | --- |
| `.gitignore` | Ignores `.env*`, keys, credentials, recordings, `.claude/settings.local.json` |
| `.githooks/pre-commit` | Runs `scripts/secret-scan.sh --staged`; blocks the commit on any finding |
| `.githooks/pre-push` | Scans every commit being pushed that isn't already upstream |
| `.claude/settings.json` | SessionStart installs the git hooks; PreToolUse (`scripts/claude-guard.ts`) denies `--no-verify`, `git commit -n`, `git add -f`, and changes to `core.hooksPath`. File edits and other commands run without prompts: secrets are caught at commit and push |
| `.github/workflows/ci.yml` | **Switched off on GitHub** (owner's choice, 22 Dec 2026): checks run locally only. Before a push, run the commands under "Commands" |

- Never use `--no-verify`, `-n`, `git add -f`, `-c core.hooksPath=...` or anything else that skips the hooks. There is deliberately no bypass switch.
- If a hook blocks you, remove the value from the change. Do not try to get around the hook.
- Real false positive? Propose the narrowest possible regex for `.secretsallow` and let the owner approve it. Edits to guardrail files always need the owner's confirmation.
- A secret already committed locally: rewrite that commit before any push. If one was ever pushed, tell the owner immediately: the key must be revoked, because deleting it from git is not enough.
- After cloning: `bash scripts/setup-hooks.sh`. Claude Code does this automatically at session start.

## Rule 2: every difference from upstream is documented

This fork has to stay easy to update from upstream. So:

- Every fork change gets a file `docs/fork/changes/NNN-short-name.md` (copy `docs/fork/changes/TEMPLATE.md`) and a row in the register in `docs/fork/README.md`. Write it in the same commit as the change.
- The change file lists every upstream file touched, what changed in it and why, the tests, and a **Retest after upstream sync** checklist.
- Keep upstream files' diffs as small as possible: put new logic in new files (as `server/src/turn-taking.ts` does), don't reformat or reorder upstream code, and in `README.md` only touch the fork banner at the top. Fork documentation goes in `docs/fork/`.
- Version format in `.claude-plugin/plugin.json` and `marketplace.json`: `<upstream version>-fork.<n>`, for example `1.0.3-fork.1`. Bump `n` for each fork release, and reset it to 1 when the upstream version changes.

## Current status and next steps

Read [docs/fork/STATUS.md](docs/fork/STATUS.md) first in a new session. It covers what's built and tested, the decisions made and why, the security review's results, and open items.
Update it whenever the state changes.

## Syncing with upstream

Run `/sync-upstream` in Claude Code, or follow [docs/fork/SYNC.md](docs/fork/SYNC.md). In short: run `scripts/sync-upstream.sh` on a branch, resolve conflicts using the change files, run every check, work through each change's retest checklist, then merge to `main`.
A GitHub Action (`upstream-watch.yml`) checks every Monday for new upstream commits. It opens an issue, or fails the run with a summary while Issues are disabled on the repo.

## Commands

```bash
cd server && bun install && bun test              # unit tests + simulated calls
bash scripts/test-guardrails.sh                   # secret guardrail tests
bash scripts/secret-scan.sh --all                 # scan every tracked file
cd server && bunx -p typescript tsc --noEmit --target es2022 --module esnext \
  --moduleResolution bundler --strict --skipLibCheck --types bun-types src/index.ts
```

## Layout

- `server/src/index.ts`: MCP server with the tools `initiate_call`, `continue_call`, `speak_to_user` and `end_call`
- `server/src/phone-call.ts`: call manager (webhooks, media stream, speak/listen)
- `server/src/turn-taking.ts`: fork-only; barge-in detection, transcript inbox, echo filter
- `server/src/call-tunnel.ts`: fork-only; opens the ngrok tunnel only during calls
- `server/src/caller-check.ts`: fork-only; verifies who answered (voice in `voice-id.ts`, authenticator codes in `totp.ts`, storage in `security-store.ts`)
- `server/src/providers/`: phone (Telnyx/Twilio), speech-to-text and text-to-speech (Telnyx by default; upstream's OpenAI/Kokoro still there)
- `skills/phone-input/SKILL.md`: tells Claude how to use the call tools
- `docs/fork/`: everything about how this fork differs from upstream and how to sync it
