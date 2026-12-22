# 001: Barge-in (interrupt Claude mid-sentence)

| | |
| --- | --- |
| Status | Active, in fork since `1.0.3-fork.1` |
| Upstream base | `v1.0.3` (`4e0aa20`) |
| Upstream PR | Not submitted |
| Tested on a real call | Not yet: simulated calls only |

## What it does

While Claude is talking on a call, the user can start speaking and Claude stops, like in Claude's own voice mode.

1. The speech-to-text service reports "speech started" (since change 003: the first recognised words from Telnyx, which trail the voice, so audio from the last 1.5 s counts too), and at least `CALLME_BARGE_IN_MIN_SPEECH_MS` (default 250 ms) of caller audio louder than `CALLME_BARGE_IN_ENERGY` (default 900 RMS) confirms it.
2. Playback stops and a `clear` frame tells Twilio/Telnyx to drop buffered audio. Any unplayed audio is gone within about one 20 ms chunk.
3. The text-to-speech download is cancelled.
4. The tool result tells Claude it was interrupted and roughly what the user heard, plus what they said:
   `[The user interrupted you after about 1.6s. They heard roughly "So here is the..." and did not hear the rest. ...]`

It also fixes an upstream bug: words spoken while Claude was talking, or while Claude was thinking between tool calls, were silently dropped. A transcript was only kept if `waitForTranscript` happened to be waiting at that moment. Every finished utterance is now queued in a `TranscriptInbox` and returned on the next listen.

Transcripts that are Claude's own voice coming back through a speakerphone are dropped. That means 5 or more of Claude's words in the same order, with 75% or more of the transcript being Claude's words, heard during playback or within 1 s after it. Repeating an option back ("the full checkout flow") still counts as an answer.

`end_call` goodbyes are not interruptible.

## Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `CALLME_BARGE_IN` | `on` | `off` restores upstream's turn-by-turn behaviour; the transcript inbox stays on |
| `CALLME_BARGE_IN_MIN_SPEECH_MS` | `250` | Loud caller audio needed before Claude stops. Raise to 400–600 if Claude stops on noise or its own echo; `0` stops on the first VAD event |
| `CALLME_BARGE_IN_ENERGY` | `900` | Loudness that counts as the user talking. Raise to about 1500 in a noisy car |
| `CALLME_STT_VAD_THRESHOLD` | `0.5` | OpenAI VAD sensitivity (0–1); no effect with Telnyx speech (change 003) |
| `CALLME_TTS_WORDS_PER_SECOND` | `2.6` | Speaking rate for the "what they heard" estimate (streaming TTS) |

Car tuning: if Claude cuts itself off without you speaking, it is hearing its own voice. Raise the first two settings.

## Files touched

New files (no conflict risk):

- `server/src/turn-taking.ts`: `BargeInDetector`, `TranscriptInbox`, `isLikelyEcho`, `estimateHeardText`, `describeInterruption`
- `server/test/turn-taking.test.ts`, `server/test/call-flow.test.ts`

Upstream files changed (**conflict hotspots** when syncing):

| File | Change | Risk |
| --- | --- | --- |
| `server/src/phone-call.ts` | `CallState` gets `inbox`, `bargeIn`, `playback`, `lastPlayback`; `ServerConfig.bargeIn`; STT listeners wired in `initiateCall`; inbound audio also fed to `bargeIn`; playback goes through `beginPlayback`/`playChunk`/`endPlayback`; `sendClear`; `speak`/`sendAudio`/`sendPreGeneratedAudio`/`speakStreaming` return or accept the interruption; `listen` uses the inbox; `continueCall`/`speakOnly`/`initiateCall` return `interruption`; `endCall` speaks non-interruptibly | **High**: core of the change, and upstream edits this file most |
| `server/src/providers/types.ts` | `RealtimeSTTSession` gains `onTranscript`, `onSpeechStarted`, `onSpeechStopped`; `STTConfig.vadThreshold` | Medium: **any new STT provider upstream adds must implement these three** |
| `server/src/providers/stt-openai-realtime.ts` | Listener arrays, VAD threshold setting, emits the three events | Medium |
| `server/src/providers/index.ts` | Reads `CALLME_STT_VAD_THRESHOLD` and passes it to the STT provider | Low |
| `server/src/providers/tts-openai.ts` | `synthesizeStream` cancels the HTTP body when the consumer stops early | Low |
| `server/src/index.ts` | Tool results append `describeInterruption(...)`; `speak_to_user` reports interruptions; `continue_call` description mentions interruptions | Medium |
| `skills/phone-input/SKILL.md` | New section "Interruptions (barge-in)" before "Best Practices" | Low |
| `.claude-plugin/plugin.json` | Version `-fork.N`; new env vars passed to the MCP server | Low (version line conflicts every release) |
| `.claude-plugin/marketplace.json` | Marketplace name `callme-fork`, owner, version | Low |
| `.env.example` | "Barge-in (this fork)" section appended | Low |
| `README.md` | Fork banner at the top only | Low |

## How it works (for resolving conflicts)

- **Playback** always goes through `beginPlayback(state, text, interruptible, totalMs)` → `playChunk(...)` for each 20 ms chunk → `endPlayback(...)` in a `finally`. `playChunk` returns `false` once interrupted, and the loops `break`.
  If upstream adds a new way of playing audio, route it through these three, or barge-in won't work for it.
- **Listening** must use `state.inbox.waitForUtterance(...)`, never `sttSession.waitForTranscript(...)` directly. The latter only catches transcripts while it is waiting, which is the upstream bug.
- **Echo filter context:** `overlappingPlaybackText(state)` gives the inbox the text Claude is or was just saying.

## Tests

- `server/test/turn-taking.test.ts`: detector thresholds, enable/disable, inbox queueing and joining, echo filter including false positives, heard-text estimate
- `server/test/call-flow.test.ts`: full simulated calls over a real WebSocket, Twilio-style:
  - interrupting a long streamed message (audio stops, one `clear`, at most 20 ms after it, TTS cancelled, Claude told)
  - interrupting the pre-generated opening line
  - words said while Claude is thinking are delivered
  - quiet echo doesn't interrupt and echo transcripts are dropped
  - `CALLME_BARGE_IN=off` plays the full message
  - `end_call` can't be interrupted

## Retest after upstream sync

Automated (all must pass):

- [ ] `cd server && bun install && bun test`
- [ ] Typecheck (see CLAUDE.md)
- [ ] Every class implementing `RealtimeSTTSession` has `onTranscript`, `onSpeechStarted` and `onSpeechStopped` (the typecheck catches a missing one)
- [ ] `grep -n "waitForTranscript" server/src/phone-call.ts` returns nothing (all listening goes through the inbox)
- [ ] Every audio-sending loop in `phone-call.ts` calls `playChunk`. Look for `sendMediaChunk` calls outside `playChunk`.

Manual (one real call, about 3 minutes, before merging to `main`):

- [ ] Ask Claude to call you with a long status update; interrupt after 2 seconds. Audio stops within about half a second, and Claude's reply responds to what you said.
- [ ] Stay silent through a whole message: no false interruption (on speakerphone too).
- [ ] While Claude is "thinking" after you answer, say "also check X": Claude hears it on the next turn.
- [ ] Hang up mid-sentence: no errors in `claude --debug` logs.
- [ ] Telnyx **and** Twilio, if you use both (the `clear` frame differs: Twilio needs `streamSid`).
