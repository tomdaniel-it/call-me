/**
 * Telnyx text-to-speech (fork-only, see docs/fork/changes/003-telnyx-speech.md)
 *
 * Streams speech from wss://api.telnyx.com/v2/text-to-speech, using the same
 * API key as the phone calls. Default voice: Amazon Polly Neural "Gregory".
 *
 * We ask for 8 kHz, because that is what a phone line carries and Polly only
 * documents 8 and 16 kHz for raw PCM. The TTSProvider interface promises
 * 24 kHz, so each sample is repeated 3 times; phone-call.ts averages every 3
 * samples back to 8 kHz, which restores the original exactly.
 */

import WebSocket from 'ws';
import type { TTSProvider, TTSConfig } from './types.js';

const ENDPOINT = 'wss://api.telnyx.com/v2/text-to-speech/speech';
const DEFAULT_VOICE = 'aws.Polly.Gregory-Neural';
/** No message at all for this long means the synthesis is stuck */
const STALL_MS = 15000;
/** After a final frame the server normally closes; don't wait longer than this */
const AFTER_FINAL_MS = 400;

export class TelnyxTTSProvider implements TTSProvider {
  readonly name = 'telnyx';
  private apiKey: string | null = null;
  private voice = DEFAULT_VOICE;
  private endpoint = ENDPOINT;

  initialize(config: TTSConfig): void {
    if (!config.apiKey) throw new Error('Telnyx API key required for text-to-speech');
    this.apiKey = config.apiKey;
    this.voice = config.voice || DEFAULT_VOICE;
    this.endpoint = config.apiUrl || ENDPOINT;
    console.error(`TTS provider: Telnyx (voice: ${this.voice})`);
  }

  async synthesize(text: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of this.synthesizeStream(text)) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  async *synthesizeStream(text: string): AsyncGenerator<Buffer> {
    if (!this.apiKey) throw new Error('Telnyx TTS not initialized');

    const url = new URL(this.endpoint);
    url.search = new URLSearchParams({
      voice: this.voice,
      audio_format: 'linear16',
      sample_rate: '8000',
      disable_cache: 'true',  // don't keep recordings of what Claude said
    }).toString();
    const ws = new WebSocket(url.toString(), { headers: { Authorization: `Bearer ${this.apiKey}` } });

    const queue: Buffer[] = [];
    let ended = false;
    let error: Error | null = null;
    let wake: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (reason?: Error) => {
      if (ended) return;
      ended = true;
      error = reason ?? null;
      if (timer) clearTimeout(timer);
      wake?.();
    };
    const waitAtMost = (ms: number, reason?: Error) => {
      if (ended) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish(reason), ms);
    };
    const stalled = () => waitAtMost(STALL_MS, new Error('Telnyx text-to-speech timeout'));
    let gotFinal = false;

    stalled();
    ws.on('open', () => {
      ws.send(JSON.stringify({ text: ' ' }));  // required first frame
      ws.send(JSON.stringify({ text }));
      ws.send(JSON.stringify({ text: '' }));   // end of input
    });
    ws.on('message', (data: Buffer) => {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.error) {
        finish(new Error(`Telnyx text-to-speech: ${msg.error}`));
        return;
      }
      if (msg.audio) {
        queue.push(Buffer.from(msg.audio, 'base64'));
        wake?.();
      }
      if (msg.isFinal) {
        gotFinal = true;
        waitAtMost(AFTER_FINAL_MS);
      } else {
        stalled();
      }
    });
    ws.on('error', (e: Error) => finish(new Error(`Telnyx text-to-speech: ${e.message}`)));
    ws.on('close', (code: number) =>
      finish(gotFinal ? undefined : new Error(`Telnyx text-to-speech closed early (code ${code})`))
    );

    try {
      let gotAudio = false;
      let carry = Buffer.alloc(0);  // half a sample left over from the last chunk
      while (true) {
        if (queue.length > 0) {
          const bytes = Buffer.concat([carry, queue.shift()!]);
          const usable = bytes.length - (bytes.length % 2);
          carry = bytes.subarray(usable);
          if (usable > 0) {
            gotAudio = true;
            yield upsample8kTo24k(bytes.subarray(0, usable));
          }
          continue;
        }
        if (ended) break;
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = null;
      }
      if (error) throw error;
      if (!gotAudio && text.trim()) throw new Error('Telnyx text-to-speech returned no audio');
    } finally {
      // Also reached when the caller interrupts: stop the synthesis
      finish();
      ws.terminate();
    }
  }
}

/** Repeat every 16-bit sample 3 times */
export function upsample8kTo24k(pcm: Buffer): Buffer {
  const samples = Math.floor(pcm.length / 2);
  const out = Buffer.alloc(samples * 6);
  for (let i = 0; i < samples; i++) {
    const s = pcm.readInt16LE(i * 2);
    out.writeInt16LE(s, i * 6);
    out.writeInt16LE(s, i * 6 + 2);
    out.writeInt16LE(s, i * 6 + 4);
  }
  return out;
}
