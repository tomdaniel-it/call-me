# 004: Call security

| | |
| --- | --- |
| Status | Active, in fork since `1.0.3-fork.2` |
| Upstream base | `v1.0.3` (`4e0aa20`) |
| Upstream PR | Not submitted |
| Tested on a real call | No: simulated calls only |

## What it does

Upstream left ways into a live call through the public tunnel. They are closed:

- **Audio stream:** on `.ngrok-free.dev` addresses upstream accepted connections without a token. Now the per-call token is always required, and is void once the call ends.
- **Twilio webhooks:** on the same addresses a failed signature check was ignored. Now it is rejected.
- **Telnyx webhooks:** signatures were only checked if a public key was set. The key is now required, and events are only acted on for calls we placed.
- **Tunnel:** open only while a call is on (plus 5 s), instead of all day. This also keeps ngrok's free plan within its 20,000 requests a month, which the 30 s health check could otherwise use up.
- **Local server:** listens on `127.0.0.1` only, limits message sizes, survives malformed requests, and `/health` no longer shows the number of calls.
- **Dependencies:** updated; `bun audit` went from 87 findings to 0 on 22 Dec 2026. Starting the plugin installs exactly what `bun.lock` lists.

Upstream's exceptions hid two bugs, now fixed: Twilio drops query strings from stream URLs, so the token never arrived (it is now in the path), and Twilio signs fields in case-sensitive order, which `localeCompare` doesn't follow.

It also fixes calls that could get stuck:

- The phone may ring for 60 s; upstream gave up after 15 s and left it ringing.
- If audio fails, or the goodbye can't be spoken, the call is hung up instead of left open.

## Settings

`CALLME_TELNYX_PUBLIC_KEY` is now required when calling through Telnyx.

## Files touched

New files: `server/src/call-tunnel.ts`, `server/test/call-security.test.ts`

Upstream files changed:

| File | Change | Risk |
| --- | --- | --- |
| `server/src/phone-call.ts` | Token in path, no fallbacks, unknown calls ignored, `finishCall`/`abortCall`/`liveCall`, tunnel lease in `initiateCall`, 65 s answer timeout, loopback, limits | **High** |
| `server/src/index.ts` | No tunnel at startup; creates the `CallTunnel` | Medium |
| `server/src/ngrok.ts` | `generation` counter so an old tunnel's timers can't touch a new one; forwards to `127.0.0.1` | Medium |
| `server/src/webhook-security.ts` | Twilio field order; constant-time compare; expected signature no longer logged | Low |
| `server/src/providers/index.ts` | Public key required and checked | Low |
| `server/package.json`, `server/bun.lock` | Updates, `--frozen-lockfile` | Medium |

Fork file changed: `server/test/call-flow.test.ts` connects through a signed webhook and the token.

## How it works (for resolving conflicts)

- Nothing may accept a stream or webhook because of the hostname. `grep -rn "ngrok-free" server/src` must return nothing.
- Every way a call can end goes through `finishCall`, which releases the tunnel. A new exit path that skips it leaves the tunnel open.
- After changing dependencies, commit `bun.lock`, or the plugin won't start.

## Tests

`server/test/call-security.test.ts`: forged, unsigned, replayed and unknown-call events; missing, wrong and expired tokens; tunnel lifetime; unanswered and failed calls; malformed requests.

## Retest after upstream sync

- [ ] `cd server && bun install && bun test && bun audit`, and the typecheck
- [ ] `grep -rn "ngrok-free" server/src` returns nothing
- [ ] Real call: after hanging up, the debug log shows `[tunnel] Closed: no active calls`
- [ ] Real call on Twilio, if you use it: the signature and stream address changes were never tested against Twilio itself
