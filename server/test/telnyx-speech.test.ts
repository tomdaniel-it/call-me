/**
 * Telnyx speech providers against a local fake of Telnyx's WebSocket API,
 * following the message shapes in developers.telnyx.com (read 2026-12-22).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage } from 'http';
import type { AddressInfo } from 'net';
import { TelnyxSTTSession } from '../src/providers/stt-telnyx';
import { TelnyxTTSProvider, upsample8kTo24k } from '../src/providers/tts-telnyx';

let server: WebSocketServer | null = null;
let session: TelnyxSTTSession | null = null;
afterEach(() => {
  session?.close();
  session = null;
  server?.clients.forEach((c) => c.terminate());
  server?.close();
  server = null;
});

async function fake(onConnect: (ws: WebSocket, req: IncomingMessage) => void): Promise<string> {
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  server.on('connection', onConnect);
  await new Promise((r) => server!.once('listening', r));
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function listenTo(s: TelnyxSTTSession): string[] {
  const events: string[] = [];
  s.onSpeechStarted(() => events.push('start'));
  s.onSpeechStopped(() => events.push('stop'));
  s.onTranscript((t) => events.push(`text:${t}`));
  return events;
}

async function connect(onConnect: (ws: WebSocket, req: IncomingMessage) => void, stalledMs?: number) {
  const endpoint = await fake(onConnect);
  session = new TelnyxSTTSession({ apiKey: 'test-key', silenceDurationMs: 800, endpoint, stalledMs });
  const events = listenTo(session);
  await session.connect();
  return events;
}

describe('Telnyx speech-to-text', () => {
  test('asks for phone audio in English and sends raw bytes', async () => {
    let query = new URLSearchParams();
    let auth: string | undefined;
    const received: Buffer[] = [];
    await connect((ws, req) => {
      query = new URL(req.url!, 'http://x').searchParams;
      auth = req.headers.authorization;
      ws.on('message', (d: Buffer, binary: boolean) => { if (binary) received.push(d); });
    });
    session!.sendAudio(Buffer.from([1, 2, 3]));
    await Bun.sleep(50);
    expect(auth).toBe('Bearer test-key');
    expect(Object.fromEntries(query)).toMatchObject({
      transcription_engine: 'Deepgram', model: 'nova-3', language: 'en-US',
      input_format: 'mulaw', sample_rate: '8000', interim_results: 'true', endpointing: '800',
    });
    expect(Buffer.concat(received)).toEqual(Buffer.from([1, 2, 3]));
  });

  test('joins the parts of one utterance and reports start and stop once', async () => {
    let ws!: WebSocket;
    const events = await connect((c) => { ws = c; });
    const say = (m: object) => ws.send(JSON.stringify(m));
    say({ transcript: '', is_final: false });            // silence: nothing happens
    say({ transcript: 'stop', is_final: false });
    say({ transcript: 'Stop there.', is_final: true, speech_final: false });
    say({ transcript: 'Check prod.', is_final: true, speech_final: true });
    say({ transcript: '', is_final: true, utterance_end: true });  // arrives after speech_final
    await Bun.sleep(50);
    expect(events).toEqual(['start', 'stop', 'text:Stop there. Check prod.']);
  });

  test('utterance_end finishes the utterance when speech_final never comes', async () => {
    let ws!: WebSocket;
    const events = await connect((c) => { ws = c; });
    ws.send(JSON.stringify({ transcript: 'Yes please.', is_final: true, speech_final: false }));
    ws.send(JSON.stringify({ transcript: '', is_final: true, utterance_end: true }));
    await Bun.sleep(50);
    expect(events).toEqual(['start', 'stop', 'text:Yes please.']);
  });

  test('words are delivered even if the engine never marks the end', async () => {
    let ws!: WebSocket;
    const events = await connect((c) => { ws = c; }, 150);
    ws.send(JSON.stringify({ transcript: 'Hello?', is_final: true }));
    await Bun.sleep(50);
    expect(events).toEqual(['start']);
    await Bun.sleep(200);
    expect(events).toEqual(['start', 'stop', 'text:Hello?']);
  });

  test('a rejected setting fails the connection with the reason', async () => {
    const attempt = connect((ws) => {
      ws.send(JSON.stringify({ errors: [{ code: '40002', title: 'Unsupported format', detail: 'no mulaw here' }] }));
      ws.close();
    });
    await expect(attempt).rejects.toThrow('40002 no mulaw here');
  });

  test('reconnects when the line drops, keeping what was said', async () => {
    const sockets: WebSocket[] = [];
    const events = await connect((ws) => { sockets.push(ws); });
    sockets[0].send(JSON.stringify({ transcript: 'First part.', is_final: true }));
    await Bun.sleep(30);
    sockets[0].terminate();
    await Bun.sleep(1100);
    expect(sockets.length).toBe(2);
    expect(session!.isConnected()).toBe(true);
    sockets[1].send(JSON.stringify({ transcript: 'Second part.', is_final: true, speech_final: true }));
    await Bun.sleep(30);
    expect(events.filter((e) => e.startsWith('text'))).toEqual(['text:First part.', 'text:Second part.']);
  });

  test('keeps the connection alive while the phone is still ringing', async () => {
    const texts: string[] = [];
    await connect((ws) => ws.on('message', (d: Buffer, binary: boolean) => { if (!binary) texts.push(d.toString()); }));
    await Bun.sleep(4600);
    expect(texts).toContain('{"type":"KeepAlive"}');
  }, 8000);
});

describe('Telnyx text-to-speech', () => {
  const pcm8k = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) pcm8k.writeInt16LE(i * 100 - 8000, i * 2);

  async function provider(onConnect: (ws: WebSocket, req: IncomingMessage) => void) {
    const tts = new TelnyxTTSProvider();
    tts.initialize({ apiKey: 'test-key', apiUrl: await fake(onConnect) });
    return tts;
  }

  test('speaks every sentence, even with a final frame in between', async () => {
    const sent: any[] = [];
    let query = new URLSearchParams();
    const tts = await provider((ws, req) => {
      query = new URL(req.url!, 'http://x').searchParams;
      ws.on('message', async (d: Buffer) => {
        const msg = JSON.parse(d.toString());
        sent.push(msg.text);
        if (msg.text !== '') return;
        // An odd split in the middle of a sample must not corrupt the audio
        ws.send(JSON.stringify({ audio: pcm8k.subarray(0, 101).toString('base64'), text: 'One.', isFinal: false }));
        ws.send(JSON.stringify({ audio: null, text: '', isFinal: true }));
        await Bun.sleep(150);
        ws.send(JSON.stringify({ audio: pcm8k.subarray(101).toString('base64'), text: 'Two.', isFinal: false }));
        ws.send(JSON.stringify({ audio: null, text: '', isFinal: true }));
        ws.close();
      });
    });
    const audio = await tts.synthesize('One. Two.');
    expect(sent).toEqual([' ', 'One. Two.', '']);
    expect(query.get('audio_format')).toBe('linear16');
    expect(query.get('sample_rate')).toBe('8000');
    expect(query.get('disable_cache')).toBe('true');
    expect(audio).toEqual(upsample8kTo24k(pcm8k));
  });

  test('stopping early closes the connection', async () => {
    let closed = false;
    const tts = await provider((ws) => {
      ws.on('close', () => { closed = true; });
      ws.on('message', () => ws.send(JSON.stringify({ audio: pcm8k.toString('base64'), isFinal: false })));
    });
    for await (const _ of tts.synthesizeStream('A long story.')) break;
    await Bun.sleep(50);
    expect(closed).toBe(true);
  });

  test('errors and empty audio are reported, not played as silence', async () => {
    const failing = await provider((ws) => ws.on('message', () => ws.send(JSON.stringify({ error: 'unknown voice' }))));
    await expect(failing.synthesize('Hi.')).rejects.toThrow('unknown voice');
    server!.close();
    const dropped = await provider((ws) => ws.close());
    await expect(dropped.synthesize('Hi.')).rejects.toThrow('closed early');
  });
});
