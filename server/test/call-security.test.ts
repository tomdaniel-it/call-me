/** Who can reach a call, and when the tunnel is open (docs/fork/changes/004-call-security.md) */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac, generateKeyPairSync, sign } from 'crypto';
import WebSocket from 'ws';
import { CallManager, type ServerConfig } from '../src/phone-call';
import { CallTunnel } from '../src/call-tunnel';
import { validateProviderConfig, loadProviderConfig } from '../src/providers';
import { validateTwilioSignature } from '../src/webhook-security';
import { BargeInDetector, loadBargeInSettings } from '../src/turn-taking';

const PUBLIC_URL = 'https://unit-test.ngrok-free.dev';  // the address upstream left unlocked
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const rawPublicKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');

function setup() {
  const log: string[] = [];
  let port = 0;
  let streamUrl = '';
  let say: (t: string) => void = () => {};
  const tunnel = new CallTunnel(
    async () => { log.push('tunnel open'); return PUBLIC_URL; },
    async () => { log.push('tunnel closed'); },
    50
  );
  const config = {
    publicUrl: '', port: 0, phoneNumber: '+10000000000', userPhoneNumber: '+32400000000',
    transcriptTimeoutMs: 3000,
    bargeIn: loadBargeInSettings({}),
    tunnel,
    providerConfig: { telnyxPublicKey: rawPublicKey } as any,
    providers: {
      phone: {
        name: 'telnyx', initialize() {},
        async initiateCall() { log.push('dial'); return 'v3:real-call'; },
        async hangup() { log.push('hangup'); },
        async startStreaming(id: string, url: string) { log.push(`stream ${id}`); streamUrl = url; },
        getStreamConnectXml() { return ''; },
      },
      tts: { name: 'fake', initialize() {}, async synthesize() { return Buffer.alloc(4800); } },
      stt: {
        name: 'fake', initialize() {},
        createSession: () => ({
          async connect() {}, sendAudio() {}, close() {}, isConnected: () => true, onPartial() {},
          waitForTranscript: async () => '', onSpeechStarted() {}, onSpeechStopped() {},
          onTranscript(cb: (t: string) => void) { say = cb; },
        }),
      },
    },
  } as ServerConfig;
  const manager = new CallManager(config);

  const webhook = (event_type: string, opts: { id?: string; signWith?: typeof privateKey | null; ageSeconds?: number } = {}) => {
    const body = JSON.stringify({ data: { event_type, payload: { call_control_id: opts.id ?? 'v3:real-call' } } });
    const timestamp = String(Math.floor(Date.now() / 1000) - (opts.ageSeconds ?? 0));
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.signWith !== null) {
      headers['telnyx-timestamp'] = timestamp;
      headers['telnyx-signature-ed25519'] =
        sign(null, Buffer.from(`${timestamp}|${body}`), opts.signWith ?? privateKey).toString('base64');
    }
    return fetch(`http://127.0.0.1:${port}/twiml`, { method: 'POST', headers, body }).then((r) => r.status);
  };
  const openSocket = (path: string) => new Promise<WebSocket | null>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', () => resolve(null));
  });
  return {
    log, manager, tunnel, webhook, openSocket, config,
    get port() { return port; },
    get streamPath() { return new URL(streamUrl).pathname; },
    get streamHost() { return new URL(streamUrl).host; },
    say: (t: string) => say(t),
    async start() { port = await manager.startServer(); },
  };
}

let current: ReturnType<typeof setup> | null = null;
afterEach(async () => {
  await current?.manager.shutdown();
  await current?.tunnel.shutdown();
  current = null;
});

describe('Telnyx call', () => {
  test('only signed events and the secret stream address get in; tunnel closes afterwards', async () => {
    const h = (current = setup());
    await h.start();
    expect(h.log).toEqual([]);  // nothing public before a call

    const call = h.manager.initiateCall('Hello.');
    await Bun.sleep(50);
    expect(h.log).toEqual(['tunnel open', 'dial']);

    // Forged, unsigned, replayed and unknown-call events do nothing
    const stranger = generateKeyPairSync('ed25519').privateKey;
    expect(await h.webhook('call.answered', { signWith: null })).toBe(401);
    expect(await h.webhook('call.answered', { signWith: stranger })).toBe(401);
    expect(await h.webhook('call.answered', { ageSeconds: 3600 })).toBe(401);
    expect(await h.webhook('call.answered', { id: '../../v2/messages?x=' })).toBe(200);
    await Bun.sleep(30);
    expect(h.log).toEqual(['tunnel open', 'dial']);

    // No token, the old query form and a wrong token are all refused
    expect(await h.openSocket('/media-stream')).toBeNull();
    expect(await h.openSocket('/media-stream?token=x')).toBeNull();
    expect(await h.openSocket('/media-stream/wrong')).toBeNull();

    expect(await h.webhook('call.answered')).toBe(200);
    await Bun.sleep(30);
    expect(h.log.at(-1)).toBe('stream v3:real-call');
    expect(h.streamHost).toBe('unit-test.ngrok-free.dev');
    const ws = await h.openSocket(h.streamPath);
    expect(ws).not.toBeNull();
    await h.webhook('streaming.started');
    setTimeout(() => h.say('hi there'), 600);
    const { callId, response } = await call;
    expect(response).toBe('hi there');

    const usedPath = h.streamPath;
    await h.webhook('call.hangup');
    await Bun.sleep(150);
    expect(h.log.at(-1)).toBe('tunnel closed');
    expect(await h.openSocket(usedPath)).toBeNull();  // token is dead
    await expect(h.manager.continueCall(callId, 'Still there?')).rejects.toThrow('hung up');
  }, 10000);

  test('nobody answers: clear error and the tunnel closes', async () => {
    const h = (current = setup());
    await h.start();
    const call = h.manager.initiateCall('Hello.');
    call.catch(() => {});
    await Bun.sleep(50);
    await h.webhook('call.hangup');
    await expect(call).rejects.toThrow('not answered');
    await Bun.sleep(100);
    expect(h.log.at(-1)).toBe('tunnel closed');
  });

  test('broken audio hangs up instead of leaving a silent line', async () => {
    const h = (current = setup());
    await h.start();
    const call = h.manager.initiateCall('Hello.');
    call.catch(() => {});
    await Bun.sleep(50);
    await h.webhook('streaming.failed');
    await expect(call).rejects.toThrow('Call audio failed');
    expect(h.log.filter((l) => l === 'hangup').length).toBe(1);
  });

  test('odd requests cannot stop the server, and /health reveals nothing', async () => {
    const h = (current = setup());
    await h.start();
    const { connect } = await import('net');
    for (const line of ['GET // HTTP/1.1', 'GET //[ HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade']) {
      await new Promise<void>((resolve) => {
        const s = connect(h.port, '127.0.0.1', () => s.write(`${line}\r\nHost: x\r\n\r\n`));
        s.on('data', () => s.destroy());
        s.on('error', () => {});
        s.on('close', () => resolve());
      });
    }
    const health = await fetch(`http://127.0.0.1:${h.port}/health`);
    expect(await health.json()).toEqual({ status: 'ok' });
  });
});

describe('CallTunnel', () => {
  test('is shared by overlapping calls and reopens for the next one', async () => {
    const log: string[] = [];
    const t = new CallTunnel(async () => { log.push('open'); return 'u'; }, async () => { log.push('close'); }, 30);
    const [a, b] = await Promise.all([t.acquire(), t.acquire()]);
    a.release();
    a.release();  // a second release must not close b's tunnel
    await Bun.sleep(60);
    expect(log).toEqual(['open']);
    b.release();
    await Bun.sleep(60);
    expect(log).toEqual(['open', 'close']);
    const c = await t.acquire();
    expect(log).toEqual(['open', 'close', 'open']);
    c.release();
    await t.shutdown();
    expect(t.isOpen()).toBe(false);
  });

  test('a failed start is cleaned up and can be retried', async () => {
    let fail = true;
    let closes = 0;
    const t = new CallTunnel(async () => { if (fail) throw new Error('no network'); return 'u'; }, async () => { closes++; }, 10);
    await expect(t.acquire()).rejects.toThrow('no network');
    expect(closes).toBe(1);
    fail = false;
    expect((await t.acquire()).url).toBe('u');
    await t.shutdown();
  });
});

describe('configuration', () => {
  const env = {
    CALLME_PHONE_ACCOUNT_SID: 'conn', CALLME_PHONE_AUTH_TOKEN: 'k', CALLME_PHONE_NUMBER: '+10000000000',
    CALLME_TELNYX_PUBLIC_KEY: rawPublicKey,
  };
  const names = [...Object.keys(env), 'CALLME_PHONE_PROVIDER', 'CALLME_STT_PROVIDER', 'CALLME_TTS_PROVIDER',
    'CALLME_OPENAI_API_KEY', 'CALLME_TELNYX_API_KEY'];
  const check = (overrides: Record<string, string | undefined>) => {
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) delete process.env[n];
    for (const [k, v] of Object.entries({ ...env, ...overrides })) if (v !== undefined) process.env[k] = v;
    try {
      return validateProviderConfig(loadProviderConfig()).join('\n');
    } finally {
      for (const n of names) saved[n] === undefined ? delete process.env[n] : (process.env[n] = saved[n]);
    }
  };

  test('Telnyx alone is enough: no OpenAI key', () => expect(check({})).toBe(''));
  test('the Telnyx public key is required and must be a real key', () => {
    expect(check({ CALLME_TELNYX_PUBLIC_KEY: undefined })).toContain('Missing CALLME_TELNYX_PUBLIC_KEY');
    expect(check({ CALLME_TELNYX_PUBLIC_KEY: '${CALLME_TELNYX_PUBLIC_KEY}' })).toContain('Invalid CALLME_TELNYX_PUBLIC_KEY');
  });
  test('other setups say what they still need', () => {
    expect(check({ CALLME_PHONE_PROVIDER: 'twilio' })).toContain('CALLME_TELNYX_API_KEY');
    expect(check({ CALLME_TTS_PROVIDER: 'openai' })).toContain('CALLME_OPENAI_API_KEY');
    expect(check({ CALLME_STT_PROVIDER: 'nope' })).toContain('Unknown CALLME_STT_PROVIDER');
  });
});

test('Twilio signatures use case-sensitive field order', () => {
  const params = new URLSearchParams({ Called: '+10000000000', CallSid: 'CA1', CallStatus: 'ringing', AccountSid: 'AC1' });
  const url = `${PUBLIC_URL}/twiml`;
  const signed = createHmac('sha1', 'tok')
    .update(`${url}AccountSidAC1CallSidCA1CallStatusringingCalled+10000000000`).digest('base64');
  expect(validateTwilioSignature('tok', signed, url, params)).toBe(true);
  expect(validateTwilioSignature('other', signed, url, params)).toBe(false);
});

describe('late speech-start events', () => {
  const LOUD = Buffer.alloc(160, 0x00);
  const QUIET = Buffer.alloc(160, 0xff);
  const run = (lag: number, loudFrames: number) => {
    const d = new BargeInDetector(loadBargeInSettings({}));
    let fired = 0;
    d.arm(() => fired++);
    for (let i = 0; i < loudFrames; i++) d.inboundAudio(LOUD);
    for (let i = 0; i < 30; i++) d.inboundAudio(QUIET);  // word is over before its transcript arrives
    d.vadSpeechStarted(lag);
    return fired;
  };
  test('a short "stop" still interrupts', () => expect(run(1500, 20)).toBe(1));
  test('quiet echo does not', () => expect(run(1500, 0)).toBe(0));
  test('older noise outside the window does not count', () => expect(run(500, 20)).toBe(0));
});
