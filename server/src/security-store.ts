/**
 * What the caller check remembers: voiceprints, the authenticator secret and
 * when the last full check passed. Kept in ~/.callme, never in the repo, and
 * readable by the owner only. Shared by every Claude Code session.
 *
 * A file that exists but can't be read throws: the check must then fail, not
 * quietly switch itself off.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { matchingStep } from './totp.js';

export const MAX_VOICEPRINTS = 5;

export interface Voiceprint {
  label: string;
  model: string;        // vectors from different models can't be compared
  vector: number[];
  seconds: number;
  createdAt: string;
}

export function defaultDataDir(env: Record<string, string | undefined> = process.env): string {
  return env.CALLME_DATA_DIR || join(homedir(), '.callme');
}

export class SecurityStore {
  constructor(readonly dir: string = defaultDataDir()) {}

  /** Nothing enrolled yet means there is nothing to check against */
  isSetUp(): boolean {
    return existsSync(this.path('totp')) || this.voiceprints().length > 0;
  }

  // ---- voiceprints ----

  voiceprints(): Voiceprint[] {
    const prints = this.read<Voiceprint[]>('voiceprints') ?? [];
    if (!Array.isArray(prints)) throw new Error(`${this.path('voiceprints')} is damaged`);
    return prints;
  }

  saveVoiceprint(print: Voiceprint): void {
    const others = this.voiceprints().filter((p) => p.label !== print.label);
    if (others.length >= MAX_VOICEPRINTS) {
      throw new Error(`There are already ${MAX_VOICEPRINTS} voiceprints; remove one first`);
    }
    this.write('voiceprints', [...others, print]);
  }

  removeVoiceprint(label: string): boolean {
    const all = this.voiceprints();
    const left = all.filter((p) => p.label !== label);
    if (left.length === all.length) return false;
    this.write('voiceprints', left);
    return true;
  }

  // ---- authenticator codes ----

  hasTotp(): boolean {
    return existsSync(this.path('totp'));
  }

  saveTotp(base32: string): void {
    this.write('totp', { base32, lastStep: 0 });
  }

  /** True once per code: a code someone overheard can't be used again */
  useCode(code: string, now = Date.now()): boolean {
    const totp = this.read<{ base32: string; lastStep: number }>('totp');
    if (!totp) return false;
    if (!totp.base32) throw new Error(`${this.path('totp')} is damaged`);
    const step = matchingStep(totp.base32, code, now);
    if (step === null || step <= totp.lastStep) return false;
    this.write('totp', { ...totp, lastStep: step });
    return true;
  }

  // ---- last full check ----

  recordFullCheck(now = Date.now()): void {
    this.write('last-check', { fullCheckAt: now });
  }

  cancelFullCheck(): void {
    rmSync(this.path('last-check'), { force: true });
  }

  /** Did a full check pass earlier today, less than `hours` ago? */
  fullCheckStillCounts(hours: number, now = Date.now()): boolean {
    let at: unknown;
    try {
      at = this.read<{ fullCheckAt: number }>('last-check')?.fullCheckAt;
    } catch {
      return false;
    }
    if (typeof at !== 'number' || at > now) return false;
    return now - at < hours * 3600_000 && new Date(at).toDateString() === new Date(now).toDateString();
  }

  // ---- files ----

  private path(name: string): string {
    return join(this.dir, `${name}.json`);
  }

  private read<T>(name: string): T | null {
    let text: string;
    try {
      text = readFileSync(this.path(name), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`${this.path(name)} is damaged`);
    }
  }

  private write(name: string, value: unknown): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    // Write and rename, so another session never reads half a file
    const temp = `${this.path(name)}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, this.path(name));
  }
}
