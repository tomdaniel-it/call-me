/**
 * Telnyx speech-to-text (fork-only, see docs/fork/changes/003-telnyx-speech.md)
 *
 * Streams the caller's audio to wss://api.telnyx.com/v2/speech-to-text and
 * gets transcripts back, using the same API key as the phone calls.
 * Engine: Deepgram nova-3, English. It accepts the phone's 8 kHz mu-law
 * directly; Telnyx's own whisper engine does not.
 *
 * Telnyx sends no "speech started" event, so the first recognised words count
 * as the start of speech. That lags the audio, hence `speechStartLagMs`.
 */

import WebSocket from 'ws';
import type { RealtimeSTTProvider, RealtimeSTTSession, STTConfig } from './types.js';

const ENDPOINT = 'wss://api.telnyx.com/v2/speech-to-text/transcription';
const CONNECT_TIMEOUT_MS = 10000;
/** Bad parameters are only reported after the socket opens */
const SETTLE_MS = 250;
/** Deepgram drops a silent connection after ~12s, e.g. while the phone rings */
const KEEPALIVE_MS = 4000;
const MAX_RECONNECTS = 5;

export interface TelnyxSTTOptions {
  apiKey: string;
  silenceDurationMs: number;
  /** Overridable for tests */
  endpoint?: string;
  /** Deliver what we have if the engine never marks the end of an utterance */
  stalledMs?: number;
}

export class TelnyxSTTProvider implements RealtimeSTTProvider {
  readonly name = 'telnyx';
  private options: TelnyxSTTOptions | null = null;

  initialize(config: STTConfig): void {
    if (!config.apiKey) throw new Error('Telnyx API key required for speech-to-text');
    this.options = {
      apiKey: config.apiKey,
      silenceDurationMs: config.silenceDurationMs || 800,
      endpoint: config.apiUrl,
    };
    console.error(`STT provider: Telnyx (Deepgram nova-3, en-US, silence: ${this.options.silenceDurationMs}ms)`);
  }

  createSession(): RealtimeSTTSession {
    if (!this.options) throw new Error('Telnyx STT not initialized');
    return new TelnyxSTTSession(this.options);
  }
}

export class TelnyxSTTSession implements RealtimeSTTSession {
  readonly speechStartLagMs = 1500;

  private ws: WebSocket | null = null;
  private connected = false;
  private closed = false;
  private rejected = false;  // Telnyx refused our settings: retrying won't help
  private reconnects = 0;
  private lastSentAt = 0;
  private keepAlive: ReturnType<typeof setInterval> | null = null;

  private speaking = false;
  private finals: string[] = [];
  private stalled: ReturnType<typeof setTimeout> | null = null;

  private partialListener: ((partial: string) => void) | null = null;
  private transcriptListeners: Array<(transcript: string) => void> = [];
  private startListeners: Array<() => void> = [];
  private stopListeners: Array<() => void> = [];

  constructor(private options: TelnyxSTTOptions) {}

  async connect(): Promise<void> {
    this.closed = false;
    this.rejected = false;
    this.reconnects = 0;
    await this.open();
  }

  private open(): Promise<void> {
    const url = new URL(this.options.endpoint || ENDPOINT);
    url.search = new URLSearchParams({
      transcription_engine: 'Deepgram',
      model: 'nova-3',
      language: 'en-US',
      input_format: 'mulaw',
      sample_rate: '8000',
      interim_results: 'true',
      endpointing: String(this.options.silenceDurationMs),
    }).toString();

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url.toString(), {
        headers: { Authorization: `Bearer ${this.options.apiKey}` },
      });
      this.ws = ws;
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) {
          ws.terminate();
          reject(error);
          return;
        }
        this.connected = true;
        this.reconnects = 0;
        this.startKeepAlive();
        console.error('[TelnyxSTT] Connected');
        resolve();
      };
      const timeout = setTimeout(() => settle(new Error('Telnyx speech-to-text connection timeout')), CONNECT_TIMEOUT_MS);

      ws.on('open', () => setTimeout(() => settle(), SETTLE_MS));

      ws.on('message', (data: Buffer) => {
        let msg: any;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (Array.isArray(msg.errors)) {
          const detail = msg.errors.map((e: any) => `${e.code ?? '?'} ${e.detail || e.title || ''}`.trim()).join('; ');
          console.error(`[TelnyxSTT] Error: ${detail}`);
          this.rejected = true;
          settle(new Error(`Telnyx speech-to-text rejected the session: ${detail}`));
          return;
        }
        this.handleTranscript(msg);
      });

      ws.on('error', (error: Error) => {
        console.error(`[TelnyxSTT] WebSocket error: ${error.message}`);
        settle(new Error(`Telnyx speech-to-text: ${error.message}`));
      });

      ws.on('close', (code: number) => {
        const wasConnected = this.ws === ws && this.connected;
        if (this.ws === ws) {
          this.connected = false;
          this.stopKeepAlive();
        }
        settle(new Error(`Telnyx speech-to-text closed the connection (code ${code})`));
        if (wasConnected && !this.closed) {
          console.error(`[TelnyxSTT] Connection lost (code ${code})`);
          this.finishUtterance();
          void this.reconnect();
        }
      });
    });
  }

  private async reconnect(): Promise<void> {
    while (!this.closed && !this.rejected && this.reconnects < MAX_RECONNECTS) {
      const delay = 500 * 2 ** this.reconnects++;
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (this.closed) return;
      try {
        await this.open();
        if (this.closed) this.close();
        return;
      } catch {
        // Logged in open(); try again
      }
    }
    if (!this.closed) console.error('[TelnyxSTT] Giving up: transcription is unavailable for this call');
  }

  private handleTranscript(msg: any): void {
    const text = typeof msg.transcript === 'string' ? msg.transcript.trim() : '';

    if (text) {
      if (!this.speaking) {
        this.speaking = true;
        for (const l of this.startListeners) l();
      }
      if (msg.is_final) this.finals.push(text);
      else this.partialListener?.([...this.finals, text].join(' '));
      this.watchForStall();
    }

    // One utterance can span several finals; it ends at speech_final, or at
    // utterance_end when background noise kept speech_final from firing.
    if (msg.speech_final || msg.utterance_end) this.finishUtterance();
  }

  private watchForStall(): void {
    if (this.stalled) clearTimeout(this.stalled);
    this.stalled = setTimeout(
      () => this.finishUtterance(),
      this.options.stalledMs ?? this.options.silenceDurationMs + 2500
    );
  }

  private finishUtterance(): void {
    if (this.stalled) clearTimeout(this.stalled);
    this.stalled = null;
    if (!this.speaking) return;
    this.speaking = false;
    const transcript = this.finals.join(' ');
    this.finals = [];
    for (const l of this.stopListeners) l();
    if (transcript) for (const l of this.transcriptListeners) l(transcript);
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    this.lastSentAt = Date.now();
    this.keepAlive = setInterval(() => {
      if (Date.now() - this.lastSentAt >= KEEPALIVE_MS) this.send(JSON.stringify({ type: 'KeepAlive' }));
    }, KEEPALIVE_MS / 2);
  }

  private stopKeepAlive(): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
  }

  private send(data: Buffer | string): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(data);
    this.lastSentAt = Date.now();
  }

  sendAudio(audio: Buffer): void {
    if (this.connected) this.send(audio);
  }

  onPartial(callback: (partial: string) => void): void {
    this.partialListener = callback;
  }

  onTranscript(callback: (transcript: string) => void): void {
    this.transcriptListeners.push(callback);
  }

  onSpeechStarted(callback: () => void): void {
    this.startListeners.push(callback);
  }

  onSpeechStopped(callback: () => void): void {
    this.stopListeners.push(callback);
  }

  /** Interface requirement; the fork listens through TranscriptInbox instead */
  waitForTranscript(timeoutMs = 30000): Promise<string> {
    return new Promise((resolve, reject) => {
      const done = (transcript: string) => {
        clearTimeout(timer);
        this.transcriptListeners = this.transcriptListeners.filter((l) => l !== done);
        resolve(transcript);
      };
      const timer = setTimeout(() => {
        this.transcriptListeners = this.transcriptListeners.filter((l) => l !== done);
        reject(new Error('Transcript timeout'));
      }, timeoutMs);
      this.transcriptListeners.push(done);
    });
  }

  close(): void {
    this.closed = true;
    if (this.stalled) clearTimeout(this.stalled);
    this.stalled = null;
    this.stopKeepAlive();
    this.send(JSON.stringify({ type: 'CloseStream' }));
    this.ws?.close();
    this.ws = null;
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }
}
