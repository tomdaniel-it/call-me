/** Caller check rules, codes and storage (docs/fork/changes/005-caller-check.md) */
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  CallerCheck, CallerNotVerifiedError, loadCallerCheckSettings, parsePurpose, type CheckLine,
} from '../src/caller-check';
import { SecurityStore } from '../src/security-store';
import { codeForStep, encodeBase32, matchingStep, spokenDigits, stepAt } from '../src/totp';
import { SpeechRecorder, installModel, type VoiceModel } from '../src/voice-id';

const RFC_KEY = encodeBase32(Buffer.from('1234567890'.repeat(2)));  // RFC 6238 appendix B
const HOUR = 3600_000;

const OWNER = 0x00;     // loud mu-law values standing in for two voices
const STRANGER = 0x80;
const model: VoiceModel = {
  id: 'fake',
  embed: (audio) => Float32Array.from([OWNER, STRANGER].map((voice) => audio.filter((b) => b === voice).length)),
};
const print = (label: string) => ({ label, model: 'fake', vector: [1, 0], seconds: 20, createdAt: '2026-01-01' });

type Turn = { text: string; voice?: number; seconds?: number } | 'silence' | 'hangup';

function fakeLine(turns: Turn[], machine = false) {
  const said: string[] = [];
  const recorder = new SpeechRecorder();
  const line: CheckLine = {
    recorder,
    async say(text) { said.push(text); },
    async listen() {
      const turn = turns.shift() ?? 'silence';
      if (turn === 'silence') return null;
      if (turn === 'hangup') throw new Error('Call was hung up by user');
      const { voice = OWNER, seconds = 0 } = turn;
      for (let i = 0; i < 10; i++) recorder.push(Buffer.alloc(160, 0xff));
      for (let ms = 0; ms < seconds * 1000; ms += 20) recorder.push(Buffer.alloc(160, voice));
      return turn.text;
    },
    drain: () => [],
    isMachine: () => machine,
  };
  return { line, said, left: turns };
}

let store: SecurityStore;
let check: CallerCheck;
beforeEach(() => {
  store = new SecurityStore(mkdtempSync(join(tmpdir(), 'callme-test-')));
  check = new CallerCheck(store, model, loadCallerCheckSettings({}), {
    answerMs: 50, quietMs: 1, maxQuietWaitMs: 5, codeMs: 200, codePauseMs: 50, goodbyeMs: 0,
  });
});
const currentCode = (offset = 0) => codeForStep(RFC_KEY, stepAt(Date.now()) + offset);
const owner = (seconds: number): Turn => ({ text: 'pizza hawaii', seconds });
const stranger = (seconds: number): Turn => ({ text: 'pizza hawaii', voice: STRANGER, seconds });

describe('authenticator codes', () => {
  test('match the RFC 6238 test values', () => {
    for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']] as const) {
      expect(codeForStep(RFC_KEY, stepAt(seconds * 1000))).toBe(code);
    }
  });

  test('one step early or late is fine, more is not', () => {
    const now = 1234567890_000;
    const at = (offset: number) => codeForStep(RFC_KEY, stepAt(now) + offset);
    expect([-1, 0, 1].every((o) => matchingStep(RFC_KEY, at(o), now) !== null)).toBe(true);
    expect([-2, 2].every((o) => matchingStep(RFC_KEY, at(o), now) === null)).toBe(true);
    expect(matchingStep(RFC_KEY, '', now)).toBeNull();
  });

  test('a code works once', () => {
    store.saveTotp(RFC_KEY);
    const code = currentCode();
    expect(store.useCode(code)).toBe(true);
    expect(store.useCode(code)).toBe(false);
  });

  test.each([
    ['one two three four five six', '123456'],
    ['It is 123 456.', '123456'],
    ['1-2-3-4-5-6', '123456'],
    ['oh one double four, five six', '014456'],
    ['twelve thirty four fifty six', '123456'],
    ['twenty, nineteen, eighty', '201980'],
    ['one too three for five six', '123456'],
    ['triple seven zero zero 1', '777001'],
    ['hold on, I need to open the app for that', ''],
  ])('hears "%s"', (speech, digits) => expect(spokenDigits(speech)).toBe(digits));
});

describe('which check is needed', () => {
  test('follows the purpose; unknown means strictest', () => {
    expect(check.levelFor('public_info')).toBe('none');
    expect(check.levelFor('private_info')).toBe('short');
    expect(check.levelFor('instructions')).toBe('full');
    expect(parsePurpose(undefined)).toBe('instructions');
    expect(parsePurpose('whatever')).toBe('instructions');
  });

  test('a full check keeps later ones short for 4 hours, same day only', () => {
    const noon = new Date(2026, 5, 1, 12).getTime();
    store.recordFullCheck(noon);
    expect(store.fullCheckStillCounts(4, noon + 3.9 * HOUR)).toBe(true);
    expect(store.fullCheckStillCounts(4, noon + 4 * HOUR)).toBe(false);
    expect(store.fullCheckStillCounts(4, noon - HOUR)).toBe(false);
    const evening = new Date(2026, 5, 1, 23).getTime();
    store.recordFullCheck(evening);
    expect(store.fullCheckStillCounts(4, evening + 0.5 * HOUR)).toBe(true);
    expect(store.fullCheckStillCounts(4, evening + 2 * HOUR)).toBe(false);
  });

  test('inactive until set up, and with CALLME_CALLER_CHECK=off', () => {
    expect(check.isActive()).toBe(false);
    expect(check.covers('none', 'instructions')).toBe(true);
    store.saveVoiceprint(print('handset'));
    expect(check.isActive()).toBe(true);
    expect(check.covers('none', 'instructions')).toBe(false);
    expect(check.covers('short', 'private_info')).toBe(true);
    const off = new CallerCheck(store, model, loadCallerCheckSettings({ CALLME_CALLER_CHECK: 'off' }));
    expect(off.isActive()).toBe(false);
  });
});

describe('checking the caller', () => {
  beforeEach(() => store.saveVoiceprint(print('handset')));

  test('the owner passes a full check, which counts for later', async () => {
    const { line, said } = fakeLine([owner(9)]);
    expect(await check.verify(line, 'instructions')).toBe('full');
    expect(said).toHaveLength(1);
    expect(check.levelFor('instructions')).toBe('short');
  });

  test('a short check does not extend the 4 hours', async () => {
    const { line } = fakeLine([owner(5)]);
    expect(await check.verify(line, 'private_info')).toBe('short');
    expect(check.levelFor('instructions')).toBe('full');
  });

  test('an answer that is too short is drawn out', async () => {
    const { line, said } = fakeLine([owner(2), owner(3), owner(4)]);
    expect(await check.verify(line, 'instructions')).toBe('full');
    expect(said).toHaveLength(3);
    expect(said[1]).toContain('Go on');
  });

  test('words from before the answer (no audio with them) do not count as one', async () => {
    const { line, said } = fakeLine([{ text: 'Hello?' }, owner(5)]);
    expect(await check.verify(line, 'private_info')).toBe('short');
    expect(said).toHaveLength(1);
  });

  test('a stranger gets two questions, then goodbye; an earlier check is cancelled', async () => {
    store.recordFullCheck();
    const { line, said } = fakeLine([stranger(6), stranger(6)]);
    await expect(check.verify(line, 'instructions')).rejects.toBeInstanceOf(CallerNotVerifiedError);
    expect(said).toHaveLength(3);
    expect(said.at(-1)).toContain('Goodbye');
    expect(check.levelFor('instructions')).toBe('full');
  });

  test('hanging up during a failing check cancels the earlier check too; a plain hang-up does not', async () => {
    store.recordFullCheck();
    await expect(check.verify(fakeLine(['hangup']).line, 'instructions')).rejects.toThrow('hung up');
    expect(check.levelFor('instructions')).toBe('short');
    await expect(check.verify(fakeLine([stranger(6), 'hangup']).line, 'instructions')).rejects.toThrow('hung up');
    expect(check.levelFor('instructions')).toBe('full');
  });

  test('voicemail never passes, even with the owner\'s recorded voice', async () => {
    const greeting: Turn = { text: "Hi, I can't take your call, please leave a message after the beep", seconds: 9 };
    await expect(check.verify(fakeLine([greeting]).line, 'private_info')).rejects.toThrow('Voicemail');
    await expect(check.verify(fakeLine([owner(9)], true).line, 'private_info')).rejects.toThrow('Voicemail');
  });

  test('the authenticator code is the way in when the voice fails', async () => {
    store.saveTotp(RFC_KEY);
    const [a, b] = [currentCode().slice(0, 3), currentCode().slice(3)];
    const { line, said } = fakeLine([
      stranger(9), stranger(9), { text: 'hold on, I need to open the app' }, { text: a }, { text: b },
    ]);
    expect(await check.verify(line, 'instructions')).toBe('full');
    expect(said[2]).toContain('authenticator');
    expect(check.levelFor('instructions')).toBe('short');
  });

  test('three wrong codes end the call', async () => {
    store.saveTotp(RFC_KEY);
    const wrong = [2, 3, 4].map((o) => ({ text: currentCode(o * 10) }));
    const { line, left } = fakeLine([stranger(9), stranger(9), ...wrong, { text: currentCode() }]);
    await expect(check.verify(line, 'instructions')).rejects.toBeInstanceOf(CallerNotVerifiedError);
    expect(left).toHaveLength(1);
  });

  test('without a working voice model nobody passes on voice', async () => {
    const broken = new CallerCheck(store, { id: 'fake', embed() { throw new Error('no model'); } }, check.settings, (check as any).timing);
    await expect(broken.verify(fakeLine([owner(9), owner(9)]).line, 'instructions')).rejects.toBeInstanceOf(CallerNotVerifiedError);
  });

  test('damaged files make the check fail instead of switching it off', () => {
    writeFileSync(join(store.dir, 'voiceprints.json'), '{oops');
    expect(() => check.isActive()).toThrow('damaged');
  });
});

describe('recording voiceprints', () => {
  test('the first one needs no check, a second one does', async () => {
    const saved = await check.enroll(fakeLine([owner(11), owner(11)]).line, 'handset');
    expect(saved.seconds).toBeGreaterThan(20);
    expect(store.voiceprints().map((p) => p.label)).toEqual(['handset']);

    const intruder = fakeLine([stranger(9), stranger(9), stranger(11), stranger(11)]);
    await expect(check.enroll(intruder.line, 'car')).rejects.toBeInstanceOf(CallerNotVerifiedError);
    expect(store.voiceprints()).toHaveLength(1);

    await check.enroll(fakeLine([owner(9), owner(11), owner(11)]).line, 'car');
    expect(store.voiceprints()).toHaveLength(2);
  });

  test('with an authenticator, only its code opens enrollment', async () => {
    store.saveTotp(RFC_KEY);
    await expect(check.enroll(fakeLine([owner(11), owner(11)]).line, 'car')).rejects.toThrow('No valid authenticator code');
    await check.enroll(fakeLine([{ text: currentCode() }, owner(11), owner(11)]).line, 'car');
    expect(store.voiceprints()).toHaveLength(1);
  });

  test('two voices in one recording are refused', async () => {
    await expect(check.enroll(fakeLine([owner(11), stranger(11)]).line, 'x')).rejects.toThrow('consistent');
    expect(store.voiceprints()).toHaveLength(0);
  });

  test('at most 5, replaced by label, and files are private', () => {
    for (const label of ['a', 'b', 'c', 'd', 'e', 'a']) store.saveVoiceprint(print(label));
    expect(() => store.saveVoiceprint(print('f'))).toThrow('already 5');
    expect(store.removeVoiceprint('a')).toBe(true);
    store.saveTotp(RFC_KEY);
    for (const file of readdirSync(store.dir)) expect(statSync(join(store.dir, file)).mode & 0o077).toBe(0);
  });

  test('a voice model with another checksum is refused', () => {
    expect(() => installModel(store.dir, Buffer.from('not the model'))).toThrow('checksum');
  });
});
