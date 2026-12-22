/**
 * Simulated phone calls: a fake phone provider connects a real WebSocket to
 * the CallManager (like Twilio Media Streams does), fake TTS produces audio,
 * and a fake STT session lets the test play the caller (VAD + transcripts).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import WebSocket from 'ws';
import { CallManager, type ServerConfig } from '../src/phone-call';
import type {
  PhoneProvider,
  RealtimeSTTProvider,
  RealtimeSTTSession,
  TTSProvider,
} from '../src/providers/types';
import { createHmac } from 'crypto';
import { TwilioPhoneProvider } from '../src/providers/phone-twilio';
import { loadBargeInSettings } from '../src/turn-taking';

// ---- fakes -----------------------------------------------------------------

class FakeSTTSession implements RealtimeSTTSession {
  private t: Array<(s: string) => void> = [];
  private start: Array<() => void> = [];
  private stop: Array<() => void> = [];
  audioMs = 0;
  async connect() {}
  sendAudio(a: Buffer) { this.audioMs += a.length / 8; }
  waitForTranscript(): Promise<string> { throw new Error('not used by the fork'); }
  onPartial() {}
  onTranscript(cb: (s: string) => void) { this.t.push(cb); }
  onSpeechStarted(cb: () => void) { this.start.push(cb); }
  onSpeechStopped(cb: () => void) { this.stop.push(cb); }
  close() {}
  isConnected() { return true; }
  // caller simulation
  say(text: string) { this.start.forEach((f) => f()); this.stop.forEach((f) => f()); this.t.forEach((f) => f(text)); }
  speechStarted() { this.start.forEach((f) => f()); }
  speechStopped() { this.stop.forEach((f) => f()); }
  transcript(text: string) { this.t.forEach((f) => f(text)); }
}

/** 24 kHz 16-bit PCM tone of the given length */
function pcm(ms: number): Buffer {
  const n = Math.round((24000 * ms) / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin((2 * Math.PI * 440 * i) / 24000)), i * 2);
  return b;
}

class FakeTTS implements TTSProvider {
  readonly name = 'fake';
  streamStoppedEarly = false;
  initialize() {}
  async synthesize(text: string) { return pcm(text.split(' ').length * 380); }
  async *synthesizeStream(text: string): AsyncGenerator<Buffer> {
    const total = pcm(text.split(' ').length * 380);
    let done = false;
    try {
      for (let i = 0; i < total.length; i += 4800) { // 100ms pieces, delivered faster than real time
        await Bun.sleep(5);
        yield total.subarray(i, i + 4800);
      }
      done = true;
    } finally {
      if (!done) this.streamStoppedEarly = true;
    }
  }
}

interface Client { ws: WebSocket; mediaMs: number; clears: number; mediaAfterClearMs: number; }

function makeHarness(env: Record<string, string> = {}) {
  const stt = new FakeSTTSession();
  const tts = new FakeTTS();
  const client: Client = { ws: null as unknown as WebSocket, mediaMs: 0, clears: 0, mediaAfterClearMs: 0 };
  let port = 0;
  let hangups = 0;
  const phone: PhoneProvider = {
    name: 'fake-twilio',
    initialize() {},
    async initiateCall(_to: string, _from: string, webhookUrl: string) {
      setTimeout(async () => {
        // Like Twilio: a signed webhook, whose answer holds the stream address
        const params = { AccountSid: 'AC-test', CallSid: 'CA-test', CallStatus: 'in-progress', Called: '+10000000000' };
        const signed = webhookUrl + Object.entries(params).map(([k, v]) => k + v).join('');
        const xml = await fetch(`http://127.0.0.1:${port}/twiml`, {
          method: 'POST',
          headers: { 'x-twilio-signature': createHmac('sha1', 'x').update(signed).digest('base64') },
          body: new URLSearchParams(params),
        }).then((res) => res.text());
        const stream = new URL(xml.match(/<Stream url="([^"]+)"/)![1]);
        const ws = new WebSocket(`ws://127.0.0.1:${port}${stream.pathname}`);
        client.ws = ws;
        ws.on('open', () => ws.send(JSON.stringify({ event: 'start', streamSid: 'MZtest' })));
        ws.on('message', (m) => {
          const msg = JSON.parse(m.toString());
          if (msg.event === 'media') {
            const ms = Buffer.from(msg.media.payload, 'base64').length / 8;
            client.mediaMs += ms;
            if (client.clears > 0) client.mediaAfterClearMs += ms;
          }
          if (msg.event === 'clear') {
            expect(msg.streamSid).toBe('MZtest');
            client.clears++;
          }
        });
      }, 10);
      return 'CA-test';
    },
    async hangup() { hangups++; },
    async startStreaming() {},
    getStreamConnectXml: (url: string) => new TwilioPhoneProvider().getStreamConnectXml(url),
  };
  const sttProvider: RealtimeSTTProvider = { name: 'fake', initialize() {}, createSession: () => stt };
  const config: ServerConfig = {
    publicUrl: 'https://unit-test.ngrok-free.dev',
    port: 0,
    phoneNumber: '+10000000000',
    userPhoneNumber: '+32400000000',
    providers: { phone, tts, stt: sttProvider },
    providerConfig: { phoneAuthToken: 'x' } as any,
    transcriptTimeoutMs: 8000,
    bargeIn: loadBargeInSettings(env),
  };
  const manager = new CallManager(config);
  return {
    stt, tts, client, manager,
    get hangups() { return hangups; },
    async start() { port = await manager.startServer(); },
    /** Caller talks: inbound audio frames on the media stream */
    async callerAudio(ms: number, loud = true) {
      const frame = Buffer.alloc(160, loud ? 0x00 : 0xff).toString('base64');
      for (let t = 0; t < ms; t += 20) {
        client.ws.send(JSON.stringify({ event: 'media', media: { track: 'inbound', payload: frame } }));
        await Bun.sleep(20);
      }
    },
  };
}

let current: ReturnType<typeof makeHarness> | null = null;
afterEach(async () => { await current?.manager.shutdown(); current = null; });

const LONG = 'So here is the full status report. ' + 'The build is green and the tests pass. '.repeat(6);

// ---- tests -----------------------------------------------------------------

describe('simulated calls', () => {
  test('caller interrupts a long message: audio stops, Claude is told', async () => {
    const h = (current = makeHarness());
    await h.start();

    // Opening line, then the caller answers normally
    const first = h.manager.initiateCall('Hi Tom, quick update.');
    setTimeout(() => h.stt.say('go ahead'), 1600);
    const opened = await first;
    expect(opened.response).toBe('go ahead');
    expect(opened.interruption).toBeNull();

    // Long message (~15s of audio). Caller cuts in after ~1.5s.
    const mediaBefore = h.client.mediaMs;
    const t0 = Date.now();
    const cont = h.manager.continueCall(opened.callId, LONG);
    await Bun.sleep(1500);
    h.stt.speechStarted();
    await h.callerAudio(400);          // sustained speech confirms the barge-in
    const cutAt = Date.now();
    h.stt.speechStopped();
    h.stt.transcript('stop, just tell me if prod is down');

    const result = await cont;
    const elapsed = Date.now() - t0;
    expect(result.response).toBe('stop, just tell me if prod is down');
    expect(result.interruption).not.toBeNull();
    expect(h.client.clears).toBe(1);
    // No more than one stray 20ms chunk after the clear
    expect(h.client.mediaAfterClearMs).toBeLessThanOrEqual(20);
    // Played ~1.5-2.1s of a ~15s message, then stopped
    const played = h.client.mediaMs - mediaBefore;
    expect(played).toBeGreaterThan(1200);
    expect(played).toBeLessThan(2600);
    expect(elapsed).toBeLessThan(4000);
    expect(result.interruption!.playedSeconds).toBeGreaterThan(1.2);
    expect(result.interruption!.heardText.length).toBeGreaterThan(5);
    expect(LONG.startsWith(result.interruption!.heardText)).toBe(true);
    expect(h.tts.streamStoppedEarly).toBe(true);   // TTS download cancelled
    console.log(`barge-in: cut ${cutAt - t0}ms in, audio played ${played}ms, heard "${result.interruption!.heardText}"`);
  }, 20000);

  test('words said while Claude is thinking are not lost', async () => {
    const h = (current = makeHarness());
    await h.start();
    const first = h.manager.initiateCall('Hello.');
    setTimeout(() => h.stt.say('check the invoice'), 900);
    const opened = await first;

    // Claude is "thinking" (no tool call active) and the caller adds something
    h.stt.say('and the contract too');
    await Bun.sleep(100);

    const cont = await h.manager.continueCall(opened.callId, 'Okay.');
    expect(cont.response).toBe('and the contract too');
    expect(cont.interruption).toBeNull();
  }, 20000);

  test("Claude's own voice echoing back is ignored and does not interrupt", async () => {
    const h = (current = makeHarness());
    await h.start();
    const first = h.manager.initiateCall('Hello.');
    setTimeout(() => h.stt.say('yes'), 900);
    const opened = await first;

    const msg = 'There is an urgent email from the client about the production outage this morning.';
    const cont = h.manager.continueCall(opened.callId, msg);
    await Bun.sleep(800);
    // VAD hears speech-like audio, but it is quiet echo, not the caller
    h.stt.speechStarted();
    await h.callerAudio(400, false);
    h.stt.speechStopped();
    h.stt.transcript('urgent email from the client about the production');
    // After Claude finishes, the caller really answers
    await Bun.sleep(3600);
    h.stt.say('read me the summary');

    const result = await cont;
    expect(h.client.clears).toBe(0);
    expect(result.interruption).toBeNull();
    expect(result.response).toBe('read me the summary');
  }, 20000);

  test('CALLME_BARGE_IN=off keeps the old behaviour (no interruption)', async () => {
    const h = (current = makeHarness({ CALLME_BARGE_IN: 'off' }));
    await h.start();
    const first = h.manager.initiateCall('Hello.');
    setTimeout(() => h.stt.say('ok'), 900);
    const opened = await first;

    const msg = 'one two three four five six seven eight';
    const before = h.client.mediaMs;
    const cont = h.manager.continueCall(opened.callId, msg);
    await Bun.sleep(600);
    h.stt.speechStarted();
    await h.callerAudio(400);
    h.stt.speechStopped();
    h.stt.transcript('hang on');
    const result = await cont;
    expect(h.client.clears).toBe(0);
    expect(result.interruption).toBeNull();
    expect(h.client.mediaMs - before).toBeGreaterThan(2900); // full ~3s message played
    expect(result.response).toBe('hang on');
  }, 20000);

  test('the opening line can be interrupted too', async () => {
    const h = (current = makeHarness());
    await h.start();
    const first = h.manager.initiateCall(LONG); // pre-generated (non-streaming) audio
    await Bun.sleep(1200);
    h.stt.speechStarted();
    await h.callerAudio(400);
    h.stt.speechStopped();
    h.stt.transcript('who is this');
    const opened = await first;
    expect(opened.response).toBe('who is this');
    expect(opened.interruption).not.toBeNull();
    expect(h.client.clears).toBe(1);
  }, 20000);

  test('goodbye is not interruptible and the call hangs up', async () => {
    const h = (current = makeHarness());
    await h.start();
    const first = h.manager.initiateCall('Hello.');
    setTimeout(() => h.stt.say('bye'), 900);
    const opened = await first;
    const end = h.manager.endCall(opened.callId, 'Talk soon, bye bye now Tom.');
    await Bun.sleep(400);
    h.stt.speechStarted();
    await h.callerAudio(400);
    await end;
    expect(h.client.clears).toBe(0);
    expect(h.hangups).toBe(1);
  }, 20000);
});
