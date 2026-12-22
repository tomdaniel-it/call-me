# Fork status and handoff

Snapshot of where this fork stands, so a new session can pick up without the earlier conversation.
Last updated 2026-12-22. Keep this file current, and keep it free of personal data: the repo is public.

## Why this fork exists

The owner uses CallMe as the "phone call" part of a personal assistant setup:

- an always-on Mac runs Claude Code
- a scheduled email check calls the owner when something urgent arrives, including while driving, where a normal phone call is the most reliable channel

Upstream CallMe couldn't be interrupted mid-sentence, and it silently dropped what the caller said while Claude was talking or thinking. The fork fixes both (barge-in).
Because the fork is public and will hold settings for phone and speech providers, it also has strict secret guardrails.

## What exists (as of 1.0.3-fork.3)

| Area | State | Where |
| --- | --- | --- |
| Barge-in | Built; tested with unit tests and simulated calls over a fake Twilio media stream; **never tested on a real phone call** | [changes/001-barge-in.md](changes/001-barge-in.md) |
| Telnyx speech | Built; replaces OpenAI. Tested against a fake of Telnyx's API built from its docs; **never used with a real Telnyx key** | [changes/003-telnyx-speech.md](changes/003-telnyx-speech.md) |
| Call security | Built; 55 server tests pass in total. **Never tested on a real call** | [changes/004-call-security.md](changes/004-call-security.md) |
| Caller check | Built: voice, authenticator codes, three levels. Tested in simulated calls, and the voice model with synthetic voices. **Never tested on a real call; the pass mark is not tuned** | [changes/005-caller-check.md](changes/005-caller-check.md) |
| Automatic calls | Off: upstream's `Stop` hook is removed for now | [changes/006-no-automatic-calls.md](changes/006-no-automatic-calls.md) |
| Secret guardrails | Built; 37 guardrail checks pass on Linux and on the owner's Mac | [changes/002-secret-guardrails.md](changes/002-secret-guardrails.md) |
| Upstream sync tooling | Built; full cycle tested against a simulated upstream release with conflicts | [SYNC.md](SYNC.md), `scripts/sync-upstream.sh`, `/sync-upstream` |
| CI (`ci.yml`) | Switched off on GitHub, checks run locally only (owner's choice, 22 Dec 2026). Last run, on `7122745`: secret scan, Linux guardrail tests, server tests and typecheck passed; the macOS job never got a machine. Turn back on with `gh workflow enable ci.yml` | `.github/workflows/ci.yml` |
| Weekly upstream watch | Built; Issues are disabled on the fork (GitHub default), so it fails the run with a summary instead of opening an issue | `.github/workflows/upstream-watch.yml` |
| GitHub secret scanning + Push Protection | Enabled on the repo | repo settings |

Commit history on `main`: upstream `4e0aa20` (v1.0.3) → `a20616e` barge-in → `383dc71` guardrails and tooling → `7452a43` upstream-watch fix → this handoff.

## Decisions and why

- **Telnyx for everything** (owner's choice, 22 Dec 2026): OpenAI shut down the interface upstream uses, and one account is simpler. Calls are in English only.
- **Stay on ngrok's free plan, tunnel only during calls.** Cloudflare's named tunnel is also free but needs a domain, and its domain-free variant is meant for testing.
- **Caller check with levels** (owner's design, 22 Dec 2026): no check for public news, short for private news, full for instructions, short again for 4 hours after a full check. The voice model runs locally: Microsoft's and Amazon's services for this have shut down.
- **Upstream's OpenAI, Kokoro and Twilio code stays**, unused by default, to keep merges small.

- **Merge, not rebase, for upstream syncs.** The fork is public and installed from `main`, and rebasing would need force-pushes.
- **Minimal edits to upstream files.** New logic lives in `server/src/turn-taking.ts`; upstream's README only gets a banner; barge-in docs live in `docs/fork/`. This keeps merge conflicts small.
- **Version scheme `<upstream>-fork.<n>`;** marketplace name `callme-fork`, so it doesn't clash with upstream's `callme` marketplace.
- **Echo filter** only drops a transcript when 5+ of Claude's words appear in the same order *and* 75%+ of the transcript is Claude's words. That way an answer that repeats an option ("the full checkout flow") isn't lost.
- **Barge-in confirmation:** OpenAI's VAD "speech started" plus 250 ms of loud audio. It's tunable, because car speakerphones can echo Claude's own voice.
- **Upstream history is excluded from the pre-push scan.** It is already public, and it contains placeholder values like `ACxxxx` that would otherwise trigger the scanner.
- **The guard fails closed:** if bun is missing, Claude Code's tool calls are blocked rather than allowed.
- **Claude works without prompts; the check is at commit and push** (owner's choice, 22 Dec 2026). The guard only stops Claude from skipping that check.
- **No bypass switch** anywhere in the guardrails, by the owner's explicit request.

## Open items

- [ ] Set up Telnyx and ngrok ([SETUP.md](SETUP.md)), then one real call: run the manual checklists in changes/001, 003, 004 and 005, including a car or speakerphone. Tune `CALLME_BARGE_IN_MIN_SPEECH_MS` / `CALLME_BARGE_IN_ENERGY` if needed.
- [ ] Optional: enable Issues on the fork, so the weekly watch opens an issue instead of failing.
- [ ] Optional: offer barge-in upstream as a pull request. Only with the owner's go-ahead: it's public and under their name.
- [ ] Not yet done: the planned email-watcher scheduled task and the "Jarvis inbox" worker that use this plugin live outside this repo.
- [ ] Set up the caller check ([SETUP.md](SETUP.md), step 5), record voiceprints, and tune `CALLME_VOICE_THRESHOLD`.
- [ ] Optional: a hook that blocks Claude's other tools while an unverified caller is on the line. Now Claude is only told not to act.
- [ ] Decide when Claude may call without being asked (for example not when the owner is at home), then add a hook for that. See change 006.

## Security review (22 Dec 2026)

- **Malicious code:** none found in the code, install steps, instructions to Claude, or git history scan. All npm packages match the registry. ngrok's compiled binary was only checked by hash and embedded text.
- **Fixed in change 004:** token-less audio stream, ignored Twilio signatures, optional Telnyx signatures, always-open tunnel, outdated dependencies.
- **Data flow:** documented in [SETUP.md](SETUP.md).

Not reviewed yet:

1. **Prompt injection through calls** (reduced by change 005, not solved): caller transcripts reach Claude as tool results. Someone else answering the phone, or audio played into the call, could instruct Claude. Check the wording in `index.ts` tool results and `skills/phone-input/SKILL.md`.
2. **Fork guardrail gaps to probe:**
   - `scripts/claude-guard.ts` parses shell commands with regexes. Try `sh -c`, aliases, env vars, `git -C`, here-docs and `eval` that could hide `--no-verify` or `core.hooksPath`. Files aren't scanned until commit.
   - `scripts/secret-patterns.txt` may miss key formats: Telnyx v1, Twilio auth tokens (32 hex with no prefix).
   - `.secretsallow` entries such as `config\.[A-Za-z0-9_.]+` and `\$[A-Z][A-Z0-9_]+` could mask a real value on the same line.
   - The pre-push exclusion of commits reachable from `upstream` trusts whatever the `upstream` remote points to.

Rules for the review session: never paste real keys or phone numbers into files or commits (Rule 1). Write fixes up as fork changes with a change page (Rule 2).
