# 003: Telnyx for speech, no OpenAI

| | |
| --- | --- |
| Status | Active, in fork since `1.0.3-fork.2` |
| Upstream base | `v1.0.3` (`4e0aa20`) |
| Upstream PR | Not submitted. Upstream's open PR 39 does something similar, see below |
| Tested on a real call | No: simulated calls, and a fake of Telnyx's speech API built from its docs |

## What it does

Speech-to-text and text-to-speech run on Telnyx, with the same API key as the calls. One account, no OpenAI key.

Why: OpenAI lists the realtime interface upstream uses (`OpenAI-Beta: realtime=v1`) as shut down since 12 May 2026, and `tts-1` shuts down on 6 January 2027 ([deprecations](https://developers.openai.com/api/docs/deprecations)).

- **Speech-to-text:** Deepgram nova-3 through Telnyx, English (`en-US`). It takes the phone's 8 kHz mu-law audio as is; Telnyx's own whisper engine doesn't.
- **Text-to-speech:** Amazon Polly Neural through Telnyx, streamed, with Telnyx's audio cache off.

## Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `CALLME_STT_PROVIDER` | `telnyx` | `openai` selects upstream's provider, which OpenAI has shut down |
| `CALLME_TTS_PROVIDER` | `telnyx` | `kokoro` or `openai` select upstream's providers |
| `CALLME_TELNYX_API_KEY` | the phone's key | Only needed when calling through Twilio |
| `CALLME_TTS_VOICE` | `aws.Polly.Gregory-Neural` | Any voice Telnyx offers with `linear16` at 8 kHz |

## Files touched

New files:

- `server/src/providers/stt-telnyx.ts`, `server/src/providers/tts-telnyx.ts`
- `server/test/telnyx-speech.test.ts`
- `docs/fork/SETUP.md`

Upstream files changed:

| File | Change | Risk |
| --- | --- | --- |
| `server/src/providers/index.ts` | `sttProvider`, `telnyxApiKey`, Telnyx as default, OpenAI key only required when used | Medium |
| `server/src/providers/types.ts` | Optional `speechStartLagMs` on `RealtimeSTTSession` | Low |
| `server/src/phone-call.ts` | Passes `speechStartLagMs` to the barge-in detector and the echo window | Low |
| `.claude-plugin/plugin.json` | New variables; the OpenAI key and voice are optional | Low |
| `.env.example`, `README.md` banner | Telnyx setup | Low |

Fork file changed: `server/src/turn-taking.ts` (`vadSpeechStarted(lagMs)` looks back at recent audio).

## How it works (for resolving conflicts)

- Telnyx has no "speech started" event. The first recognised words count as the start, which trails the voice. `speechStartLagMs` tells the detector to also count loud audio from that window, so a short "stop" still interrupts, and widens the echo filter by the same amount.
- One utterance can arrive as several `is_final` parts. They are joined and delivered at `speech_final`, at `utterance_end`, or after a stall.
- `KeepAlive` is sent while the phone rings: Deepgram drops a connection that gets nothing for about 12 s.
- Polly documents only 8 and 16 kHz raw audio, so we ask for 8 kHz and repeat samples to the 24 kHz the interface promises. `resample24kTo8k` restores the original exactly.
- **If upstream merges PR 39** it adds files with the same names. That version (as of 22 Dec 2026) defaults to an engine that doesn't accept mu-law, and lacks the three events barge-in needs. Keep ours unless that has changed.

## Tests

`server/test/telnyx-speech.test.ts`, and "late speech-start events" and "configuration" in `server/test/call-security.test.ts`.

## Retest after upstream sync

- [ ] `cd server && bun install && bun test`, and the typecheck
- [ ] Real call: Claude is understood, sounds normal, and stops within about a second when you say "stop"
- [ ] Real call: let it ring for 20+ seconds before answering; transcription still works
