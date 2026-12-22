/** The caller check inside simulated phone calls: what is spoken, and when */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import WebSocket from 'ws';
import { CallerCheck, loadCallerCheckSettings } from '../src/caller-check';
import { describeClearance } from '../src/caller-check-tools';
import { CallManager, type ServerConfig } from '../src/phone-call';
import { TwilioPhoneProvider } from '../src/providers/phone-twilio';
import { SecurityStore } from '../src/security-store';
import { loadBargeInSettings } from '../src/turn-taking';

const OWNER = 0x00;
const STRANGER = 0x80;
const SECRET_NEWS = 'The offer from the client was accepted.';

function setup() {
  const store = new SecurityStore(mkdtempSync(join(tmpdir(), 'callme-test-')));
  store.saveVoiceprint({ label: 'handset', model: 'fake', vector: [1, 0], seconds: 20, createdAt: '' });
  const spoken: string[] = [];
  let hangups = 0;
  let port = 0;
  let ws: WebSocket;
  let say: (t: string) => void = () => {};
  let start = () => {};
  let stop = () => {};

  /** The caller talks for `seconds` (sent faster than real time), then the transcript arrives */
  const talk = (text: string, voice: number, seconds: number) => {
    start();
    for (let i = 0; i < 10; i++) frame(0xff);
    for (let ms = 0; ms < seconds * 1000; ms += 20) frame(voice);
    setTimeout(() => { stop(); say(text); }, 60);
  };
  const frame = (value: number) => ws.send(JSON.stringify({
    event: 'media', media: { track: 'inbound', payload: Buffer.alloc(160, value).toString('base64') },
  }));

  /** What the caller does after each thing Claude says */
  let react: (text: string) => void = () => {};
  const config = {
    publicUrl: 'https://unit-test.ngrok-free.dev', port: 0,
    phoneNumber: '+10000000000', userPhoneNumber: '+32400000000',
    transcriptTimeoutMs: 3000,
    bargeIn: loadBargeInSettings({}),
    providerConfig: { phoneAuthToken: 'x' } as any,
    callerCheck: new CallerCheck(
      store,
      { id: 'fake', embed: (a) => Float32Array.from([OWNER, STRANGER].map((v) => a.filter((b) => b === v).length)) },
      loadCallerCheckSettings({ CALLME_USER_NAME: 'Alex' }),
      { answerMs: 1000, quietMs: 150, maxQuietWaitMs: 500, codeMs: 1000, codePauseMs: 300, goodbyeMs: 0 }
    ),
    providers: {
      phone: {
        name: 'fake-twilio', initialize() {}, async startStreaming() {},
        async hangup() { hangups++; },
        getStreamConnectXml: (url: string) => new TwilioPhoneProvider().getStreamConnectXml(url),
        async initiateCall(_to: string, _from: string, webhookUrl: string) {
          setTimeout(async () => {
            const params = { CallSid: 'CA-test', CallStatus: 'in-progress' };
            const signed = webhookUrl + Object.entries(params).map(([k, v]) => k + v).join('');
            const xml = await fetch(`http://127.0.0.1:${port}/twiml`, {
              method: 'POST',
              headers: { 'x-twilio-signature': createHmac('sha1', 'x').update(signed).digest('base64') },
              body: new URLSearchParams(params),
            }).then((r) => r.text());
            ws = new WebSocket(`ws://127.0.0.1:${port}${new URL(xml.match(/<Stream url="([^"]+)"/)![1]).pathname}`);
            ws.on('open', () => ws.send(JSON.stringify({ event: 'start', streamSid: 'MZtest' })));
          }, 5);
          return 'CA-test';
        },
      },
      tts: {
        name: 'fake', initialize() {},
        async synthesize(text: string) {  // 100 ms of audio per message
          spoken.push(text);
          setTimeout(() => react(text), 450);
          return Buffer.alloc(4800);
        },
      },
      stt: {
        name: 'fake', initialize() {},
        createSession: () => ({
          async connect() {}, sendAudio() {}, close() {}, isConnected: () => true, onPartial() {},
          waitForTranscript: async () => '',
          onSpeechStarted(cb: () => void) { start = cb; },
          onSpeechStopped(cb: () => void) { stop = cb; },
          onTranscript(cb: (t: string) => void) { say = cb; },
        }),
      },
    },
  } as ServerConfig;
  const manager = new CallManager(config);
  return {
    manager, spoken, talk, store,
    get hangups() { return hangups; },
    onSpoken(f: (text: string) => void) { react = f; },
    async start() { port = await manager.startServer(); },
  };
}

let current: ReturnType<typeof setup> | null = null;
afterEach(async () => { await current?.manager.shutdown(); current = null; });

/** Answers questions with this voice, and everything else with "okay" */
const answering = (h: ReturnType<typeof setup>, voice: number) => (text: string) =>
  /Goodbye/.test(text) ? undefined : h.talk(/quick check|One more/.test(text) ? 'pizza hawaii' : 'okay', voice, 9);

describe('caller check in a call', () => {
  test('the owner is checked, greeted by name, and only then hears the message', async () => {
    const h = (current = setup());
    await h.start();
    h.onSpoken(answering(h, OWNER));
    const { callId, response } = await h.manager.initiateCall(SECRET_NEWS, 'instructions');
    expect(h.spoken).toHaveLength(2);
    expect(h.spoken[0]).toStartWith('Hi, quick check first.');
    expect(h.spoken[0]).not.toContain('Alex');
    expect(h.spoken[1]).toBe(`Hello Alex. ${SECRET_NEWS}`);
    expect(response).toBe('okay');  // the security answer stays out of Claude's sight
    expect(describeClearance(h.manager.clearance(callId))).toContain('Caller verified');
  }, 15000);

  test('a stranger hears nothing of the message and the call ends', async () => {
    const h = (current = setup());
    await h.start();
    h.onSpoken(answering(h, STRANGER));
    await expect(h.manager.initiateCall(SECRET_NEWS, 'private_info')).rejects.toThrow('could not be verified');
    expect(h.spoken.join(' ')).not.toContain('client');
    expect(h.spoken.join(' ')).not.toContain('Alex');
    expect(h.hangups).toBe(1);
  }, 15000);

  test('a public call starts unchecked and steps up before acting on a request', async () => {
    const h = (current = setup());
    await h.start();
    h.onSpoken(answering(h, OWNER));
    const { callId } = await h.manager.initiateCall('The build is done.', 'public_info');
    expect(h.spoken).toEqual(['The build is done.']);
    expect(describeClearance(h.manager.clearance(callId))).toContain('NOT verified');

    h.talk('and mail the team', OWNER, 1);  // said while Claude is thinking
    await Bun.sleep(150);
    const next = await h.manager.continueCall(callId, 'Shall I deploy it?', 'instructions');
    expect(h.spoken[1]).toStartWith('Before I go on, a quick check.');
    expect(h.spoken[2]).toBe('Thank you. Shall I deploy it?');
    expect(next.response).toContain('and mail the team');
    expect(describeClearance(h.manager.clearance(callId))).toContain('Caller verified');

    await h.manager.continueCall(callId, 'Anything else?', 'instructions');
    expect(h.spoken).toHaveLength(4);  // no second check in the same call
  }, 15000);

  test('failing the step-up ends the call', async () => {
    const h = (current = setup());
    await h.start();
    h.onSpoken(answering(h, STRANGER));
    const { callId } = await h.manager.initiateCall('The build is done.', 'public_info');
    await expect(h.manager.continueCall(callId, SECRET_NEWS, 'instructions')).rejects.toThrow('could not be verified');
    expect(h.spoken.join(' ')).not.toContain('client');
    expect(h.hangups).toBe(1);
    await expect(h.manager.continueCall(callId, 'Hello?')).rejects.toThrow('No active call');
  }, 15000);

  test('recording another voiceprint over the phone', async () => {
    const h = (current = setup());
    await h.start();
    h.onSpoken((text) => { if (/\?|Describe|Tell me about/.test(text)) h.talk('a long story', OWNER, 11); });
    await h.manager.enrollVoice('car');
    expect(h.store.voiceprints().map((p) => p.label)).toEqual(['handset', 'car']);
    expect(h.hangups).toBe(1);
  }, 20000);
});
