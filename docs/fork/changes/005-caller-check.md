# 005: Caller check

| | |
| --- | --- |
| Status | Active, in fork since `1.0.3-fork.3` |
| Upstream base | `v1.0.3` (`4e0aa20`) |
| Upstream PR | Not submitted |
| Tested on a real call | No: simulated calls, and the voice model with synthetic voices |

## What it does

Upstream trusts whoever picks up the phone. Now Claude says what a call is for, and the caller is verified before the message is spoken:

| Purpose | Check |
| --- | --- |
| `public_info`: nothing private, no action | None |
| `private_info`: private, no action | Short: about 5 s of speech |
| `instructions` (default): Claude acts on the answer | Full: about 10 s of speech. Short if a full check passed less than 4 hours ago, the same day |

1. "Hi, quick check first. Describe your favourite pizza." The answer doesn't matter, only the voice.
2. Voice matches: "Hello <name>." and the message. Otherwise one more question.
3. Still no match: an authenticator code (TOTP, Google Authenticator) read aloud, three attempts. It counts as a full check, and each code works once.
4. Otherwise: goodbye, hang up, and Claude hears that nothing was said.

Also:

- A call can step up: `continue_call` or `speak_to_user` with a stricter `purpose` checks first.
- Short checks don't extend the 4 hours. A failed check cancels them.
- Voicemail never passes, not even a greeting in the owner's own voice.
- The answers to security questions and the codes are not passed to Claude.
- Up to 5 voiceprints (handset, car, ...), recorded in a call with `enroll_voice`. The best match counts.

Nothing changes until a voiceprint or authenticator is set up.

## What it doesn't do

- **Stop a good AI clone of the owner's voice.** There is no clone detection.
- **Force Claude.** The plugin holds back the opening message. After that it tells Claude that a caller is unverified, but can't block Claude's other tools.
- **Protect the first voiceprint** if no authenticator is set up: whoever answers that call is recorded. Set up the authenticator first.
- Recognise voicemail greetings in other languages, unless Telnyx detects the machine.

## Settings

`CALLME_CALLER_CHECK` (`on`), `CALLME_USER_NAME` (empty), `CALLME_VOICE_THRESHOLD` (`0.6`), `CALLME_FULL_CHECK_HOURS` (`4`), `CALLME_DATA_DIR` (`~/.callme`).

The pass mark of 0.6 is a starting point, not a measured value. The debug log shows `[check] Voice score ...` for every check.

## Files touched

New files: `server/src/caller-check.ts` (rules and dialogue), `caller-check-tools.ts` (texts for Claude), `voice-id.ts` (recorder, model), `totp.ts`, `security-store.ts`, `security-setup.ts` (owner's command), and `server/test/caller-check.test.ts`, `caller-check-call.test.ts`, `voice-model.test.ts`

Upstream files changed:

| File | Change | Risk |
| --- | --- | --- |
| `server/src/phone-call.ts` | `initiateCall` split into `placeCall` (dial, connect) and what is said; block "Caller check"; `purpose` arguments; caller audio also goes to the recorder; answering machine remembered | **High** |
| `server/src/index.ts` | Creates the check; `purpose` on three tools; `enroll_voice`; clearance note in results | Medium |
| `server/package.json`, `server/bun.lock` | `sherpa-onnx-node` (Apache-2.0, about 35 MB), `security` script | Medium |
| `skills/phone-input/SKILL.md`, `.claude-plugin/*`, `.env.example` | Instructions, settings, version | Low |

Fork file changed: `server/src/turn-taking.ts` (`decodeMuLaw`, `drain`, `restore`).

Voice model: `wespeaker_en_voxceleb_CAM++_LM.onnx` from the sherpa-onnx releases, pinned by SHA-256 in `voice-id.ts`. Voiceprints only work with the model that made them.

## How it works (for resolving conflicts)

- Nothing of the message may be spoken before `verify` has returned. In `initiateCall` that is the `checkFirst` branch.
- A missing or unknown `purpose` means `instructions`.
- Fail closed: a damaged file, a missing model or an error ends in "not verified", never in "no check".
- The recorder only runs while the caller answers, so Claude's own voice isn't mixed in.
- Voiceprints and the authenticator key stay in `~/.callme`, readable by the owner only. Never log them, and never return them from a tool.

## Tests

- `caller-check.test.ts`: RFC 6238 values, spoken digits, levels and the 4 hours, retries, codes, voicemail, enrollment, damaged files
- `caller-check-call.test.ts`: in simulated calls, a stranger never hears the message; step-up; enrollment
- `voice-model.test.ts`: the real model on phone-quality macOS voices (skipped without the model)

## Retest after upstream sync

- [ ] `cd server && bun install && bun test && bun audit`, and the typecheck
- [ ] Real call: check passes in every recorded situation (handset, headset, car)
- [ ] Real call: someone else answers and doesn't hear the message
- [ ] Real call: authenticator code read aloud is accepted
- [ ] Real call: voicemail is recognised and no message is left
- [ ] Tune `CALLME_VOICE_THRESHOLD` from the scores in the debug log
