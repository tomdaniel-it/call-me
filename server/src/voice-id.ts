/**
 * Recognising the owner's voice. A speaker model (sherpa-onnx, runs on this
 * machine) turns speech into a vector; the closer two vectors, the likelier
 * it is the same person. What is said doesn't matter.
 */
import { createHash } from 'crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { join } from 'path';
import type { Voiceprint } from './security-store.js';
import { decodeMuLaw, muLawDurationMs, muLawRms } from './turn-taking.js';

export interface VoiceModel {
  readonly id: string;
  /** Throws when the model can't be used (not downloaded, unsupported machine) */
  embed(muLaw: Buffer): Float32Array;
}

// ---------------------------------------------------------------------------
// Speech recorder
// ---------------------------------------------------------------------------

const MAX_RECORDING_MS = 90_000;
/** Keep a little after each loud frame: word endings are quiet */
const HANGOVER_MS = 240;

/** Collects what the caller says during a check, without the silences */
export class SpeechRecorder {
  private frames: Array<{ audio: Buffer; rms: number; ms: number }> = [];
  private totalMs = 0;
  private recording = false;
  private lastLoudAt = 0;

  start(): void {
    this.frames = [];
    this.totalMs = 0;
    this.resume();
  }

  resume(): void {
    this.recording = true;
    this.lastLoudAt = Date.now();
  }

  /** While Claude talks: a speakerphone would mix Claude's voice in */
  pause(): void {
    this.recording = false;
  }

  push(muLaw: Buffer): void {
    if (!this.recording || muLaw.length === 0 || this.totalMs >= MAX_RECORDING_MS) return;
    const frame = { audio: Buffer.from(muLaw), rms: muLawRms(muLaw), ms: muLawDurationMs(muLaw) };
    this.frames.push(frame);
    this.totalMs += frame.ms;
    if (frame.rms >= this.threshold()) this.lastLoudAt = Date.now();
  }

  /** The caller's speech so far, silences removed */
  speech(): Buffer {
    const threshold = this.threshold();
    const kept: Buffer[] = [];
    let hangover = 0;
    for (const frame of this.frames) {
      if (frame.rms >= threshold) hangover = HANGOVER_MS;
      else hangover -= frame.ms;
      if (hangover > 0) kept.push(frame.audio);
    }
    return Buffer.concat(kept);
  }

  get seconds(): number {
    return muLawDurationMs(this.speech()) / 1000;
  }

  /** Wait until the caller has been quiet for a moment (or give up: noisy line) */
  async waitForQuiet(quietMs: number, maxMs: number): Promise<void> {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline && Date.now() - this.lastLoudAt < quietMs) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Louder than the background: 3x the quietest tenth, within sane limits */
  private threshold(): number {
    if (this.frames.length === 0) return 250;
    const sorted = this.frames.map((f) => f.rms).sort((a, b) => a - b);
    return Math.min(900, Math.max(250, 3 * sorted[Math.floor(sorted.length / 10)]));
  }
}

// ---------------------------------------------------------------------------
// Comparing
// ---------------------------------------------------------------------------

export function similarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  const score = dot / Math.sqrt(aa * bb);
  return Number.isFinite(score) ? score : 0;
}

/** The voiceprint (handset, car, ...) that sounds most like this speech */
export function bestMatch(
  model: VoiceModel,
  muLaw: Buffer,
  prints: Voiceprint[]
): { label: string; score: number } | null {
  const usable = prints.filter((p) => p.model === model.id);
  if (usable.length === 0) return null;
  const vector = model.embed(muLaw);
  return usable
    .map((p) => ({ label: p.label, score: similarity(vector, p.vector) }))
    .reduce((best, m) => (m.score > best.score ? m : best));
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

export const MODEL_FILE = 'wespeaker_en_voxceleb_CAM++_LM.onnx';
export const MODEL_URL =
  `https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/${MODEL_FILE}`;
export const MODEL_SHA256 = '0be5daa2973ccf935ff75016ac908e78a2b8bba6b0d92a4d51474a6f4e767704';

export function modelPath(dataDir: string): string {
  return join(dataDir, 'models', MODEL_FILE);
}

/** Download the model (about 30 MB) once; anything but the expected file is refused */
export async function downloadModel(dataDir: string): Promise<void> {
  const response = await fetch(MODEL_URL);
  if (!response.ok) throw new Error(`Downloading the voice model failed: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  installModel(dataDir, data);
}

export function installModel(dataDir: string, data: Buffer): void {
  if (createHash('sha256').update(data).digest('hex') !== MODEL_SHA256) {
    throw new Error('The voice model is not the expected file (checksum differs); nothing was installed');
  }
  mkdirSync(join(dataDir, 'models'), { recursive: true, mode: 0o700 });
  const temp = `${modelPath(dataDir)}.${process.pid}.tmp`;
  writeFileSync(temp, data);
  renameSync(temp, modelPath(dataDir));
}

interface SherpaExtractor {
  createStream(): { acceptWaveform(audio: { sampleRate: number; samples: Float32Array }): void; inputFinished(): void };
  compute(stream: unknown, enableExternalBuffer: boolean): Float32Array;
}

export class SherpaVoiceModel implements VoiceModel {
  readonly id = MODEL_FILE;
  private extractor: SherpaExtractor | null = null;

  constructor(private dataDir: string) {}

  embed(muLaw: Buffer): Float32Array {
    this.extractor ??= this.load();
    const stream = this.extractor.createStream();
    stream.acceptWaveform({ sampleRate: 8000, samples: decodeMuLaw(muLaw) });
    stream.inputFinished();
    return this.extractor.compute(stream, false);
  }

  private load(): SherpaExtractor {
    const model = modelPath(this.dataDir);
    if (!existsSync(model)) throw new Error('The voice model is not installed');
    // Loaded on first use, so calls without a voice check never need it
    const sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as {
      SpeakerEmbeddingExtractor: new (config: object) => SherpaExtractor;
    };
    return new sherpa.SpeakerEmbeddingExtractor({ model, numThreads: 2, debug: false });
  }
}
