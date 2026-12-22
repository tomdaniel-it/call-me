# Fork status and handoff

Snapshot of where this fork stands, so a new session can pick up without the earlier conversation.
Last updated 2026-12-22. Keep this file current, and keep it free of personal data: the repo is public.

## Why this fork exists

The owner uses CallMe as the "phone call" part of a personal assistant setup:

- an always-on Mac runs Claude Code
- a scheduled email check calls the owner when something urgent arrives, including while driving, where a normal phone call is the most reliable channel

Upstream CallMe couldn't be interrupted mid-sentence, and it silently dropped what the caller said while Claude was talking or thinking. The fork fixes both (barge-in).
Because the fork is public and will hold settings for phone and speech providers, it also has strict secret guardrails.

## What exists (as of 1.0.3-fork.1)

| Area | State | Where |
| --- | --- | --- |
| Barge-in | Built; 32 server tests pass (unit + simulated calls over a fake Twilio media stream); **never tested on a real phone call** | [changes/001-barge-in.md](changes/001-barge-in.md) |
| Secret guardrails | Built; 37 guardrail checks pass on Linux | [changes/002-secret-guardrails.md](changes/002-secret-guardrails.md) |
| Upstream sync tooling | Built; full cycle tested against a simulated upstream release with conflicts | [SYNC.md](SYNC.md), `scripts/sync-upstream.sh`, `/sync-upstream` |
| CI (`ci.yml`) | Secret scan, Linux guardrail tests, and server tests + typecheck all green on GitHub; the macOS guardrail job was still queued when this was written | `.github/workflows/ci.yml` |
| Weekly upstream watch | Built; Issues are disabled on the fork (GitHub default), so it fails the run with a summary instead of opening an issue | `.github/workflows/upstream-watch.yml` |
| GitHub secret scanning + Push Protection | Enabled on the repo | repo settings |

Commit history on `main`: upstream `4e0aa20` (v1.0.3) → `a20616e` barge-in → `383dc71` guardrails and tooling → `7452a43` upstream-watch fix → this handoff.

## Decisions and why

- **Merge, not rebase, for upstream syncs.** The fork is public and installed from `main`, and rebasing would need force-pushes.
- **Minimal edits to upstream files.** New logic lives in `server/src/turn-taking.ts`; upstream's README only gets a banner; barge-in docs live in `docs/fork/`. This keeps merge conflicts small.
- **Version scheme `<upstream>-fork.<n>`;** marketplace name `callme-fork`, so it doesn't clash with upstream's `callme` marketplace.
- **Echo filter** only drops a transcript when 5+ of Claude's words appear in the same order *and* 75%+ of the transcript is Claude's words. That way an answer that repeats an option ("the full checkout flow") isn't lost.
- **Barge-in confirmation:** OpenAI's VAD "speech started" plus 250 ms of loud audio. It's tunable, because car speakerphones can echo Claude's own voice.
- **Upstream history is excluded from the pre-push scan.** It is already public, and it contains placeholder values like `ACxxxx` that would otherwise trigger the scanner.
- **The guard fails closed:** if bun is missing, Claude Code's tool calls are blocked rather than allowed.
- **No bypass switch** anywhere in the guardrails, by the owner's explicit request.

## Open items

- [ ] One real call to test barge-in: run the manual checklist in changes/001, including a car or speakerphone. Tune `CALLME_BARGE_IN_MIN_SPEECH_MS` / `CALLME_BARGE_IN_ENERGY` if needed.
- [ ] Confirm the macOS CI job of `scripts/test-guardrails.sh` passes. The scripts target bash 3.2 and BSD tools but have only run on Linux so far.
- [ ] Optional: enable Issues on the fork, so the weekly watch opens an issue instead of failing.
- [ ] Optional: offer barge-in upstream as a pull request. Only with the owner's go-ahead: it's public and under their name.
- [ ] Not yet done: the planned email-watcher scheduled task and the "Jarvis inbox" worker that use this plugin live outside this repo.

## Briefing for the security review (next task)

Suggested scope, most important first. The first four are **upstream code**, not fork changes. Report them, and fix them in the fork as a documented change (`003-...`) if wanted.

1. **Webhook authentication is weak on ngrok's free tier.**
   - `server/src/phone-call.ts` accepts a media-stream WebSocket **without a token** when the public URL ends in `.ngrok-free.dev`, and attaches it to the most recent call (around line 155).
   - On the same tier, a **failed Twilio signature check is only logged and the request proceeds** (around line 325).
   - Anyone who learns the tunnel URL could inject or listen to call audio. Check the impact, and whether a stable token check can replace the fallback.
2. **Telnyx signature check is optional.** Without `CALLME_TELNYX_PUBLIC_KEY`, webhooks are not verified at all; it only logs a warning (around line 295). Consider making the key required.
3. **The public tunnel URL.** The local server is exposed via ngrok for the whole session. Review what else the HTTP server answers (`/health` reveals the number of active calls) and whether the tunnel should close between calls.
4. **Data flow:** call audio goes to OpenAI for speech-to-text and text-to-speech (or Kokoro locally for TTS). If the plugin reads email content aloud, that content leaves the machine. Document it, or offer a local STT option.
5. **Prompt injection through calls:** caller transcripts reach Claude as tool results. Someone else answering the phone, or audio played into the call, could instruct Claude. Check the wording in `index.ts` tool results and `skills/phone-input/SKILL.md`.
6. **Fork guardrail gaps to probe:**
   - `scripts/claude-guard.ts` parses shell commands with regexes. Try `sh -c`, aliases, env vars, `git -C`, here-docs and `eval` that could hide `--no-verify` or `core.hooksPath`.
   - `scripts/secret-patterns.txt` may miss key formats: Telnyx v1, Twilio auth tokens (32 hex with no prefix), OpenAI keys with new prefixes.
   - `.secretsallow` entries such as `config\.[A-Za-z0-9_.]+` and `\$[A-Z][A-Z0-9_]+` could mask a real value on the same line.
   - The pre-push exclusion of commits reachable from `upstream` trusts whatever the `upstream` remote points to.
7. **Dependencies:** `server/package.json` uses caret ranges, and `bun.lock` is committed. Check for known vulnerabilities (`bun audit` or `npm audit` equivalent) and pin if needed.
8. **The secret lives in `~/.claude/settings.json`.** Fine for the owner's machine, but note that Claude Code passes these env vars to the MCP server process. Make sure nothing logs them; the server logs to stderr, visible with `claude --debug`.

Rules for the review session: never paste real keys or phone numbers into files or commits (Rule 1). Write fixes up as fork changes with a change page (Rule 2).
