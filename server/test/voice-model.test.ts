/**
 * The real voice model on phone-quality audio, with macOS system voices.
 * Skipped where the model isn't installed (bun run security setup) or `say` is missing.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { defaultDataDir } from '../src/security-store';
import { SherpaVoiceModel, modelPath, similarity } from '../src/voice-id';

const ready = process.platform === 'darwin' && existsSync(modelPath(defaultDataDir()));

function toMuLaw(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  const value = Math.min(Math.abs(sample), 32635) + 132;
  const exponent = Math.floor(Math.log2(value)) - 7;
  return ~(sign | (exponent << 4) | ((value >> (exponent + 3)) & 0x0f)) & 0xff;
}

test.skipIf(!ready)('the same voice scores above the pass mark, other voices below', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'callme-voices-'));
  const speak = async (voice: string, text: string) => {
    const file = join(dir, `${voice}-${text.length}.wav`);
    await Bun.spawn(['say', '-v', voice, '-o', file, '--data-format=LEI16@8000', text]).exited;
    const wav = readFileSync(file);
    const data = wav.subarray(wav.indexOf('data') + 8);
    return Buffer.from(Array.from({ length: data.length >> 1 }, (_, i) => toMuLaw(data.readInt16LE(i * 2))));
  };
  const model = new SherpaVoiceModel(defaultDataDir());
  const pizza = 'My favourite pizza has a thin crust with fresh tomatoes, plenty of mozzarella and some basil on top.';
  const coast = 'Last summer we drove to the coast and walked along the beach for hours in lovely weather.';
  const [enrolled, same, ...others] = (await Promise.all([
    speak('Daniel', pizza), speak('Daniel', coast), speak('Samantha', coast), speak('Moira', coast), speak('Karen', coast),
  ])).map((audio) => model.embed(audio));
  expect(similarity(enrolled, same)).toBeGreaterThan(0.75);
  for (const other of others) expect(similarity(enrolled, other)).toBeLessThan(0.5);
}, 30000);
