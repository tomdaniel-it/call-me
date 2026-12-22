/**
 * Turn-taking helpers for barge-in (interrupting Claude while it speaks).
 *
 * - BargeInDetector: decides when the caller has really started talking over
 *   Claude's audio (server VAD "speech started" + sustained loudness locally).
 * - TranscriptInbox: keeps every finished utterance instead of dropping the
 *   ones that complete while Claude is speaking or thinking, and filters out
 *   transcripts that are just Claude's own voice echoing back.
 * - estimateHeardText: best guess of how much of a message the caller heard
 *   before they interrupted.
 *
 * Kept free of network/telephony code so it can be unit tested.
 */

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface BargeInSettings {
  /** Master switch. CALLME_BARGE_IN=off disables interruption entirely. */
  enabled: boolean;
  /**
   * How much loud caller audio (ms) must follow a VAD "speech started" event
   * before Claude stops talking. 0 = stop on the VAD event alone.
   */
  minSpeechMs: number;
  /** RMS level (16-bit PCM scale) that counts as "loud" caller audio. */
  energyThreshold: number;
  /** Words-per-second used to estimate how much the caller heard. */
  wordsPerSecond: number;
}

export function loadBargeInSettings(env: Record<string, string | undefined> = process.env): BargeInSettings {
  const flag = (env.CALLME_BARGE_IN || 'on').toLowerCase();
  const int = (v: string | undefined, d: number) => {
    const n = v === undefined || v === '' ? NaN : Number(v);
    return Number.isFinite(n) && n >= 0 ? n : d;
  };
  return {
    enabled: !['off', 'false', '0', 'no'].includes(flag),
    minSpeechMs: int(env.CALLME_BARGE_IN_MIN_SPEECH_MS, 250),
    energyThreshold: int(env.CALLME_BARGE_IN_ENERGY, 900),
    wordsPerSecond: int(env.CALLME_TTS_WORDS_PER_SECOND, 2.6) || 2.6,
  };
}

// ---------------------------------------------------------------------------
// Audio helpers
// ---------------------------------------------------------------------------

const MULAW_DECODE = (() => {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    const u = ~i & 0xff;
    const sign = u & 0x80;
    const exponent = (u >> 4) & 0x07;
    const mantissa = u & 0x0f;
    let sample = ((mantissa << 3) + 0x84) << exponent;
    sample -= 0x84;
    table[i] = sign ? -sample : sample;
  }
  return table;
})();

/** RMS of a mu-law (G.711 PCMU) buffer, on the 16-bit PCM scale. */
export function muLawRms(buf: Buffer): number {
  if (buf.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const s = MULAW_DECODE[buf[i]];
    sum += s * s;
  }
  return Math.sqrt(sum / buf.length);
}

/** Mu-law to float samples between -1 and 1. */
export function decodeMuLaw(buf: Buffer): Float32Array {
  const samples = new Float32Array(buf.length);
  for (let i = 0; i < buf.length; i++) samples[i] = MULAW_DECODE[buf[i]] / 32768;
  return samples;
}

/** Duration in ms of a mu-law buffer at 8 kHz (1 byte per sample). */
export function muLawDurationMs(buf: Buffer): number {
  return buf.length / 8;
}

// ---------------------------------------------------------------------------
// Barge-in detection
// ---------------------------------------------------------------------------

export class BargeInDetector {
  private armed = false;
  private fired = false;
  private candidate = false;
  private loudMs = 0;
  /** The last couple of seconds of caller audio, for late speech-start events */
  private recent: Array<{ ms: number; loud: boolean }> = [];
  private onBargeIn: (() => void) | null = null;

  constructor(private settings: BargeInSettings) {}

  /** Start watching for interruptions while Claude's audio plays. */
  arm(onBargeIn: () => void): void {
    if (!this.settings.enabled) return;
    this.armed = true;
    this.fired = false;
    this.onBargeIn = onBargeIn;
    // If the caller was already talking when playback began, count it.
    this.loudMs = 0;
    this.recent = [];
    if (this.candidate && this.settings.minSpeechMs === 0) this.fire();
  }

  /** Stop watching (playback finished or was cut). */
  disarm(): void {
    this.armed = false;
    this.onBargeIn = null;
  }

  isArmed(): boolean {
    return this.armed;
  }

  /**
   * Server VAD reported the start of speech. `lagMs` is how far the event can
   * trail the audio: loud audio within that window counts, so a short "stop"
   * still interrupts when its transcript arrives after the word was spoken.
   */
  vadSpeechStarted(lagMs = 0): void {
    this.candidate = true;
    this.loudMs = 0;
    for (let i = this.recent.length - 1, age = 0; i >= 0 && age < lagMs; i--) {
      age += this.recent[i].ms;
      if (this.recent[i].loud) this.loudMs += this.recent[i].ms;
    }
    if (this.armed && this.loudMs >= this.settings.minSpeechMs) this.fire();
  }

  /** Server VAD reported the end of speech. */
  vadSpeechStopped(): void {
    this.candidate = false;
    this.loudMs = 0;
  }

  /** Caller audio frame (mu-law). Confirms a VAD candidate by loudness. */
  inboundAudio(muLaw: Buffer): void {
    if (!this.armed || this.fired) return;
    const ms = muLawDurationMs(muLaw);
    const loud = muLawRms(muLaw) >= this.settings.energyThreshold;
    this.recent.push({ ms, loud });
    if (this.recent.length > 150) this.recent.shift();  // 3s of 20ms frames
    if (!this.candidate) return;
    if (loud) {
      this.loudMs += ms;
      if (this.loudMs >= this.settings.minSpeechMs) this.fire();
    }
  }

  private fire(): void {
    if (!this.armed || this.fired) return;
    this.fired = true;
    const cb = this.onBargeIn;
    this.disarm();
    cb?.();
  }
}

// ---------------------------------------------------------------------------
// Echo filter
// ---------------------------------------------------------------------------

function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** Longest run of consecutive words that appears in both texts, in order. */
function longestCommonRun(a: string[], b: string[]): number {
  let best = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0;
      if (prev[j] > best) best = prev[j];
      diag = tmp;
    }
  }
  return best;
}

/**
 * True when a transcript looks like Claude's own words picked up by the
 * caller's microphone (speakerphone / car audio) rather than the caller.
 *
 * Echo reproduces Claude's sentence verbatim, so we require BOTH:
 *  - 5+ of Claude's words in the same order, and
 *  - 75%+ of the transcript's words appearing in what Claude said.
 * A caller repeating an option ("the full checkout flow") or answering with
 * a few of the same words is never treated as echo.
 */
export function isLikelyEcho(transcript: string, playbackText: string | null): boolean {
  if (!playbackText) return false;
  const t = words(transcript);
  if (t.length < 5) return false;
  const p = words(playbackText);
  const pSet = new Set(p);
  const overlap = t.filter((w) => pSet.has(w)).length / t.length;
  return overlap >= 0.75 && longestCommonRun(t, p) >= 5;
}

// ---------------------------------------------------------------------------
// Transcript inbox
// ---------------------------------------------------------------------------

export class TranscriptInbox {
  private queue: string[] = [];
  private userSpeaking = false;
  private waiter: ((text: string) => void) | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Text Claude was speaking when the current utterance started, if any. */
  private overlappingPlayback: string | null = null;
  private droppedEcho: string[] = [];

  /** How long to wait after speech stops for a late transcript before flushing. */
  constructor(private flushAfterSpeechStopMs = 1500) {}

  /** Server VAD: caller started talking. Pass Claude's current/just-finished text. */
  speechStarted(playbackText: string | null): void {
    this.userSpeaking = true;
    this.overlappingPlayback = playbackText;
    this.clearFlushTimer();
  }

  /** Server VAD: caller stopped talking. */
  speechStopped(): void {
    this.userSpeaking = false;
    // The transcript for this utterance normally arrives within ~1s and
    // resolves the waiter itself. If it never comes (noise, empty), make sure
    // queued text is still delivered.
    this.clearFlushTimer();
    if (this.queue.length > 0 && this.waiter) {
      this.flushTimer = setTimeout(() => this.tryResolve(), this.flushAfterSpeechStopMs);
    }
  }

  /** A finished transcript. Returns false if it was dropped as echo/empty. */
  push(transcript: string): boolean {
    const text = transcript.trim();
    if (!text) return false;
    if (isLikelyEcho(text, this.overlappingPlayback)) {
      this.droppedEcho.push(text);
      return false;
    }
    this.queue.push(text);
    this.tryResolve();
    return true;
  }

  /** Transcripts dropped as echo (for logging/tests). */
  get echoDropped(): readonly string[] {
    return this.droppedEcho;
  }

  get pending(): readonly string[] {
    return this.queue;
  }

  /**
   * Resolve with everything the caller said since the last call: immediately
   * if something is queued and they are not mid-sentence, otherwise when
   * their next utterance is transcribed.
   */
  waitForUtterance(timeoutMs: number): Promise<string> {
    if (this.waiter) return Promise.reject(new Error('Already waiting for a transcript'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        this.clearFlushTimer();
        reject(new Error('Transcript timeout'));
      }, timeoutMs);
      this.waiter = (text) => {
        clearTimeout(timer);
        resolve(text);
      };
      this.tryResolve();
    });
  }

  /** Take everything queued without waiting, so Claude never sees it. */
  drain(): string[] {
    const texts = this.queue;
    this.queue = [];
    return texts;
  }

  /** Put drained words back in front of anything said since. */
  restore(texts: string[]): void {
    this.queue.unshift(...texts);
    this.tryResolve();
  }

  /** Cancel a pending wait (e.g. hang-up). */
  cancelWait(): void {
    this.waiter = null;
    this.clearFlushTimer();
  }

  private tryResolve(): void {
    if (!this.waiter || this.queue.length === 0 || this.userSpeaking) return;
    this.clearFlushTimer();
    const text = this.queue.join(' ');
    this.queue = [];
    const w = this.waiter;
    this.waiter = null;
    w(text);
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }
}

// ---------------------------------------------------------------------------
// What did the caller hear?
// ---------------------------------------------------------------------------

/**
 * Estimate the part of `text` that was played before an interruption.
 * Uses the known total audio length when available, else a speaking rate.
 */
export function estimateHeardText(
  text: string,
  playedMs: number,
  totalMs: number | null,
  wordsPerSecond: number
): string {
  const all = text.trim().split(/\s+/).filter(Boolean);
  if (all.length === 0) return '';
  let n: number;
  if (totalMs && totalMs > 0) {
    n = Math.round(all.length * Math.min(1, playedMs / totalMs));
  } else {
    n = Math.round((playedMs / 1000) * wordsPerSecond);
  }
  n = Math.max(0, Math.min(all.length, n));
  return all.slice(0, n).join(' ');
}

export interface Interruption {
  /** Approximate words the caller heard before cutting in. */
  heardText: string;
  /** Seconds of audio played before the cut. */
  playedSeconds: number;
}

/** Text appended to a tool result so Claude knows it was cut off. */
export function describeInterruption(i: Interruption | null): string {
  if (!i) return '';
  const heard = i.heardText ? `"${i.heardText}..."` : 'almost nothing';
  return (
    `\n\n[The user interrupted you after about ${i.playedSeconds.toFixed(1)}s. ` +
    `They heard roughly ${heard} and did not hear the rest. ` +
    `Respond to what they said; do not repeat the whole message.]`
  );
}
