import { describe, expect, test } from 'bun:test';
import {
  BargeInDetector,
  TranscriptInbox,
  estimateHeardText,
  isLikelyEcho,
  loadBargeInSettings,
  muLawRms,
  describeInterruption,
} from '../src/turn-taking';

const LOUD = Buffer.alloc(160, 0x00);   // mu-law 0x00 decodes to the loudest sample
const QUIET = Buffer.alloc(160, 0xff);  // mu-law 0xFF decodes to ~0
const settings = { enabled: true, minSpeechMs: 250, energyThreshold: 900, wordsPerSecond: 2.6 };

describe('muLawRms', () => {
  test('silence is ~0, full scale is loud', () => {
    expect(muLawRms(QUIET)).toBeLessThan(10);
    expect(muLawRms(LOUD)).toBeGreaterThan(30000);
  });
});

describe('loadBargeInSettings', () => {
  test('defaults', () => {
    expect(loadBargeInSettings({})).toEqual({ enabled: true, minSpeechMs: 250, energyThreshold: 900, wordsPerSecond: 2.6 });
  });
  test('can be turned off and tuned', () => {
    const s = loadBargeInSettings({ CALLME_BARGE_IN: 'off', CALLME_BARGE_IN_MIN_SPEECH_MS: '0', CALLME_BARGE_IN_ENERGY: '1500' });
    expect(s.enabled).toBe(false);
    expect(s.minSpeechMs).toBe(0);
    expect(s.energyThreshold).toBe(1500);
  });
  test('ignores garbage', () => {
    expect(loadBargeInSettings({ CALLME_BARGE_IN_MIN_SPEECH_MS: 'abc' }).minSpeechMs).toBe(250);
  });
});

describe('BargeInDetector', () => {
  test('fires only after VAD start plus 250ms of loud audio', () => {
    const d = new BargeInDetector(settings);
    let fired = 0;
    d.arm(() => fired++);
    for (let i = 0; i < 20; i++) d.inboundAudio(LOUD); // loud but no VAD event yet
    expect(fired).toBe(0);
    d.vadSpeechStarted();
    for (let i = 0; i < 12; i++) d.inboundAudio(LOUD); // 240ms
    expect(fired).toBe(0);
    d.inboundAudio(LOUD); // 260ms
    expect(fired).toBe(1);
    for (let i = 0; i < 20; i++) d.inboundAudio(LOUD);
    expect(fired).toBe(1); // only once per playback
    expect(d.isArmed()).toBe(false);
  });

  test('quiet audio after a VAD start does not interrupt', () => {
    const d = new BargeInDetector(settings);
    let fired = 0;
    d.arm(() => fired++);
    d.vadSpeechStarted();
    for (let i = 0; i < 50; i++) d.inboundAudio(QUIET);
    expect(fired).toBe(0);
  });

  test('VAD stop resets the count', () => {
    const d = new BargeInDetector(settings);
    let fired = 0;
    d.arm(() => fired++);
    d.vadSpeechStarted();
    for (let i = 0; i < 10; i++) d.inboundAudio(LOUD);
    d.vadSpeechStopped();
    d.vadSpeechStarted();
    for (let i = 0; i < 10; i++) d.inboundAudio(LOUD);
    expect(fired).toBe(0);
  });

  test('minSpeechMs 0 fires on the VAD event', () => {
    const d = new BargeInDetector({ ...settings, minSpeechMs: 0 });
    let fired = 0;
    d.arm(() => fired++);
    d.vadSpeechStarted();
    expect(fired).toBe(1);
  });

  test('disabled never fires', () => {
    const d = new BargeInDetector({ ...settings, enabled: false });
    let fired = 0;
    d.arm(() => fired++);
    d.vadSpeechStarted();
    for (let i = 0; i < 50; i++) d.inboundAudio(LOUD);
    expect(fired).toBe(0);
  });

  test('not armed (Claude silent) never fires', () => {
    const d = new BargeInDetector(settings);
    let fired = 0;
    d.vadSpeechStarted();
    for (let i = 0; i < 50; i++) d.inboundAudio(LOUD);
    expect(fired).toBe(0);
  });
});

describe('isLikelyEcho', () => {
  const said = 'Tom, there is an urgent email from the client about the production outage. Want the summary?';
  test('own words coming back are echo', () => {
    expect(isLikelyEcho('urgent email from the client about the production', said)).toBe(true);
  });
  test('short replies are never echo', () => {
    expect(isLikelyEcho('stop', said)).toBe(false);
    expect(isLikelyEcho('yes the summary', said)).toBe(false);
  });
  test('a real answer reusing a few words is kept', () => {
    expect(isLikelyEcho('no just tell me who sent it and whether I need to call back', said)).toBe(false);
  });
  test('repeating an option back is an answer, not echo', () => {
    const q = 'Do you want the full checkout flow or just a simple button?';
    expect(isLikelyEcho('the full checkout flow', q)).toBe(false);
    expect(isLikelyEcho('yes the full checkout flow please', q)).toBe(false);
    expect(isLikelyEcho('just a simple button for now', q)).toBe(false);
  });
  test('scrambled overlap without a verbatim run is kept', () => {
    expect(isLikelyEcho('production client email urgent about outage', said)).toBe(false);
  });
  test('no playback means no echo', () => {
    expect(isLikelyEcho('urgent email from the client about the production', null)).toBe(false);
  });
});

describe('TranscriptInbox', () => {
  test('words said before anyone waits are kept and returned', async () => {
    const inbox = new TranscriptInbox();
    inbox.speechStarted(null);
    inbox.speechStopped();
    inbox.push('also check the invoice');
    expect(await inbox.waitForUtterance(1000)).toBe('also check the invoice');
  });

  test('several utterances are joined', async () => {
    const inbox = new TranscriptInbox();
    inbox.push('wait');
    inbox.push('skip the details');
    expect(await inbox.waitForUtterance(1000)).toBe('wait skip the details');
  });

  test('does not return while the caller is still talking', async () => {
    const inbox = new TranscriptInbox();
    inbox.push('first part');
    inbox.speechStarted(null);
    let got: string | null = null;
    const p = inbox.waitForUtterance(2000).then((t) => (got = t));
    await Bun.sleep(50);
    expect(got).toBeNull();
    inbox.speechStopped();
    inbox.push('second part');
    await p;
    expect(got as unknown as string).toBe('first part second part');
  });

  test('echo transcripts are dropped', async () => {
    const inbox = new TranscriptInbox();
    const said = 'I finished the refactor and all forty tests pass on the staging branch';
    inbox.speechStarted(said);
    inbox.speechStopped();
    expect(inbox.push('finished the refactor and all forty tests pass')).toBe(false);
    expect(inbox.echoDropped.length).toBe(1);
    inbox.speechStarted(null);
    inbox.speechStopped();
    expect(inbox.push('great ship it')).toBe(true);
    expect(await inbox.waitForUtterance(1000)).toBe('great ship it');
  });

  test('flushes queued words if a speech segment never produces a transcript', async () => {
    const inbox = new TranscriptInbox(100);
    inbox.push('hello');
    inbox.speechStarted(null);
    const p = inbox.waitForUtterance(2000);
    inbox.speechStopped(); // e.g. a cough: no transcript follows
    expect(await p).toBe('hello');
  });

  test('times out', async () => {
    const inbox = new TranscriptInbox();
    await expect(inbox.waitForUtterance(50)).rejects.toThrow('Transcript timeout');
  });
});

describe('estimateHeardText', () => {
  const text = 'one two three four five six seven eight nine ten';
  test('uses known length', () => {
    expect(estimateHeardText(text, 2000, 4000, 2.6)).toBe('one two three four five');
  });
  test('falls back to speaking rate', () => {
    expect(estimateHeardText(text, 1000, null, 3)).toBe('one two three');
  });
  test('clamps', () => {
    expect(estimateHeardText(text, 99999, null, 3)).toBe(text);
    expect(estimateHeardText(text, 0, null, 3)).toBe('');
  });
  test('describeInterruption', () => {
    expect(describeInterruption(null)).toBe('');
    expect(describeInterruption({ heardText: 'one two', playedSeconds: 1.23 })).toContain('"one two..."');
  });
});
