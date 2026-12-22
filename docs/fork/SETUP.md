# Setting up this fork

You need two accounts: **Telnyx** (calls, speech-to-text and text-to-speech) and **ngrok** (free plan). No OpenAI account.
Calls are in English.

## 1. Telnyx

1. Create an account at [portal.telnyx.com](https://portal.telnyx.com) and raise its level under **Account > Levels**.
   Trial accounts can only call one verified number. The Paid level needs 2FA, a verified mobile number, a service address and a card payment. Paid limits which countries you can call and buy numbers in, so check there whether your country needs the **Verified** level.
2. Buy a phone number **in your own country or region**. From a US number, calling an EU mobile costs several times more. EU numbers need documents (for Belgium: ID and a proof of address less than 3 months old; validation takes about 72 hours).
3. Create a **Voice API application** (webhook API version 2) and assign the number to it. The plugin sends its own webhook address with every call, so any valid URL will do there.
4. Create an **Outbound Voice Profile**, allow your country as a destination, link it to the application, and set a **daily spend limit**.
5. Note the application ID, an API key, and the **Public Key** from **Keys & Credentials**.

## 2. ngrok

Create a free account at [ngrok.com](https://ngrok.com) and copy the authtoken. The tunnel only runs during calls, so the free plan is enough.
The free plan has one address per account: two Claude Code sessions can't be on a call at the same time.

## 3. Settings

Put these in the `env` block of `~/.claude/settings.json`, never in this repo:

```json
{
  "env": {
    "CALLME_PHONE_ACCOUNT_SID": "your_application_id",
    "CALLME_PHONE_AUTH_TOKEN": "your_api_key",
    "CALLME_TELNYX_PUBLIC_KEY": "your_public_key",
    "CALLME_PHONE_NUMBER": "+15551234567",
    "CALLME_USER_PHONE_NUMBER": "+15551234567",
    "CALLME_NGROK_AUTHTOKEN": "your_ngrok_authtoken"
  }
}
```

Optional: `CALLME_TTS_VOICE` (default `aws.Polly.Gregory-Neural`; `aws.Polly.Danielle-Neural` is a female voice) and the interruption settings in [001-barge-in.md](changes/001-barge-in.md).

## 4. Install

```
/plugin marketplace add tomdaniel-it/call-me
/plugin install callme@callme-fork
```

Restart Claude Code and ask Claude to call you.

## Where your data goes

Telnyx receives the call audio, what Claude says and what you say. It runs Deepgram transcription itself and passes the text Claude speaks to Amazon Polly. ngrok carries the call audio between Telnyx and your machine.
Transcripts also appear in the local debug log (`claude --debug`).
