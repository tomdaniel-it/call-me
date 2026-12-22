/**
 * Caller check: is it really the owner who picked up?
 *
 * Claude says what a call is for; that decides how strict the check is:
 *   public_info   nothing private, no instructions   -> no check
 *   private_info  private, but no instructions       -> short voice check
 *   instructions  Claude will act on the answer      -> full voice check, or a
 *                 short one while an earlier full check today still counts
 * If the voice doesn't match twice, an authenticator code read aloud counts as
 * a full check. If that fails too, the call ends and nothing has been revealed.
 *
 * Kept free of telephony code; phone-call.ts provides the CheckLine.
 */
import { randomInt } from 'crypto';
import type { SecurityStore } from './security-store.js';
import { spokenDigits } from './totp.js';
import { bestMatch, similarity, type SpeechRecorder, type VoiceModel } from './voice-id.js';

export const PURPOSES = ['public_info', 'private_info', 'instructions'] as const;
export type Purpose = (typeof PURPOSES)[number];

/** Anything missing or unknown gets the strictest treatment */
export function parsePurpose(value: unknown): Purpose {
  return PURPOSES.includes(value as Purpose) ? (value as Purpose) : 'instructions';
}

export type Level = 'none' | 'short' | 'full';
const STRENGTH: Record<Level, number> = { none: 0, short: 1, full: 2 };

/** What the check needs from a phone call */
export interface CheckLine {
  /** Speak, without letting the caller cut in; resolves when they have heard it */
  say(text: string): Promise<void>;
  /** The caller's next words, or null if they stay silent. Rejects on hang-up. */
  listen(timeoutMs: number): Promise<string | null>;
  /** Words already transcribed but not returned by listen yet */
  drain(): string[];
  recorder: SpeechRecorder;
  /** The phone provider heard an answering machine */
  isMachine(): boolean;
}

export interface CallerCheckSettings {
  enabled: boolean;
  /** Voice score (-1 to 1) from which it counts as the owner */
  threshold: number;
  /** How long a full check keeps later checks short */
  fullCheckHours: number;
  /** For "Hello <name>" after a check */
  userName: string;
}

export function loadCallerCheckSettings(
  env: Record<string, string | undefined> = process.env
): CallerCheckSettings {
  const number = (value: string | undefined, fallback: number, min: number, max: number) => {
    const n = value ? Number(value) : NaN;
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  return {
    enabled: !['off', 'false', '0', 'no'].includes((env.CALLME_CALLER_CHECK || 'on').toLowerCase()),
    threshold: number(env.CALLME_VOICE_THRESHOLD, 0.6, 0.2, 0.99),
    fullCheckHours: number(env.CALLME_FULL_CHECK_HOURS, 4, 0, 24),
    userName: (env.CALLME_USER_NAME || '').trim(),
  };
}

export class CallerNotVerifiedError extends Error {}

/** Seconds of speech needed; the questions invite somewhat more than this */
const SPEECH_SECONDS = { short: 4, full: 8, enroll: 20 };

const TIMING = {
  answerMs: 30_000,     // to start answering a question
  quietMs: 1_500,       // silence that means the caller is done
  maxQuietWaitMs: 4_000,
  codeMs: 75_000,       // to find the phone's authenticator app and read the code
  codePauseMs: 8_000,   // between two halves of a code
  goodbyeMs: 2_000,     // let the last words play before hanging up
};
export type CheckTiming = typeof TIMING;

const CODE_ATTEMPTS = 3;

const SHORT_QUESTIONS = [
  'In a full sentence or two, what did you have for breakfast?',
  'In a full sentence or two, what is the weather like where you are?',
  'In a full sentence or two, what can you see around you?',
  'In a full sentence or two, what is your favourite season, and why?',
  'In a full sentence or two, what would you like to eat tonight?',
];

const FULL_QUESTIONS = [
  'Describe your favourite pizza, and how you would make it.',
  'Describe the largest animal you can think of, and where it lives.',
  'Describe your ideal weekend, from morning to evening.',
  'Describe the room or place you are in right now.',
  'Describe a film or book you like, and what it is about.',
  'Describe how you make your favourite breakfast.',
];

const ENROLL_QUESTIONS = [
  'Describe your favourite pizza, and how you would make it.',
  'Tell me about a holiday you enjoyed: where you went and what you did.',
  'Describe what a normal working day looks like for you.',
  'Describe your home, as if I were about to visit for the first time.',
];

/** Recorded greetings can even be the owner's own voice, so they never count as an answer */
const VOICEMAIL_PHRASES =
  /\b(voice ?mail|(leave|record) (me )?(a|your) (short )?message|(after|at) the (tone|beep)|(can't|cannot|unable to) (take|answer) (your|the) call|not available (right now|at the moment|to take))\b/i;

export class CallerCheck {
  private lastQuestion = '';

  constructor(
    readonly store: SecurityStore,
    private model: VoiceModel,
    readonly settings: CallerCheckSettings,
    private timing: CheckTiming = TIMING
  ) {}

  /** Off until a voiceprint or authenticator is set up */
  isActive(): boolean {
    return this.settings.enabled && this.store.isSetUp();
  }

  levelFor(purpose: Purpose): Level {
    if (purpose === 'public_info') return 'none';
    if (purpose === 'private_info') return 'short';
    return this.store.fullCheckStillCounts(this.settings.fullCheckHours) ? 'short' : 'full';
  }

  /** Does what this caller already passed cover the purpose? */
  covers(passed: Level, purpose: Purpose): boolean {
    return !this.isActive() || STRENGTH[passed] >= STRENGTH[this.levelFor(purpose)];
  }

  /**
   * Check the caller. Returns the level passed; otherwise says goodbye without
   * giving anything away and throws CallerNotVerifiedError.
   */
  async verify(line: CheckLine, purpose: Purpose, midCall = false): Promise<Level> {
    const level = this.levelFor(purpose);
    if (level === 'none') return 'none';

    let suspicious = false;
    try {
      const opening = midCall ? 'Before I go on, a quick check.' : 'Hi, quick check first.';
      const canUseVoice = this.store.voiceprints().length > 0;

      if (canUseVoice) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const question = this.pick(level === 'full' ? FULL_QUESTIONS : SHORT_QUESTIONS);
          const intro = attempt === 0 ? opening : "Sorry, I didn't quite get that. One more.";
          const matched = await this.askForVoice(line, `${intro} ${question}`, SPEECH_SECONDS[level]);
          if (matched) {
            if (level === 'full') this.store.recordFullCheck();
            return level;
          }
          suspicious = true;
        }
      }

      if (this.store.hasTotp()) {
        const intro = canUseVoice ? "I couldn't recognise your voice." : opening;
        if (await this.askForCode(line, intro)) {
          this.store.recordFullCheck();
          return 'full';
        }
        suspicious = true;
      }
    } catch (error) {
      // Also when someone hangs up halfway through a failing check
      if (suspicious) this.store.cancelFullCheck();
      throw error;
    }

    this.store.cancelFullCheck();
    await line.say("Sorry, I couldn't confirm who I'm speaking to, so I'll leave it there. Goodbye.");
    await sleep(this.timing.goodbyeMs);
    throw new CallerNotVerifiedError(
      'The person who answered could not be verified as the user, so the call was ended.'
    );
  }

  /**
   * Record a voiceprint. The first one is accepted from whoever answers the
   * owner's phone; after that the caller must first pass a check, preferably
   * the authenticator, because a new situation may not match yet.
   */
  async enroll(line: CheckLine, label: string): Promise<{ seconds: number; consistency: number }> {
    if (this.store.hasTotp()) {
      if (!(await this.askForCode(line, "Hi, let's record your voice."))) {
        this.store.cancelFullCheck();
        await line.say("That didn't work, so I haven't recorded anything. Goodbye.");
        await sleep(this.timing.goodbyeMs);
        throw new CallerNotVerifiedError('No valid authenticator code was given, so no voiceprint was recorded.');
      }
    } else if (this.store.voiceprints().length > 0) {
      await this.verify(line, 'instructions');
    }

    await line.say('I will ask you a few questions. Please answer each one in a few sentences, in your normal voice.');
    const parts: Buffer[] = [];
    let seconds = 0;
    for (const question of ENROLL_QUESTIONS) {
      const answer = await this.hear(line, question, SPEECH_SECONDS.full);
      parts.push(answer.speech);
      seconds += answer.seconds;
      if (seconds >= SPEECH_SECONDS.enroll) break;
    }

    // Two halves of the same recording must sound alike, or the line was too
    // noisy (or two people were talking) and the voiceprint would be useless
    const speech = Buffer.concat(parts);
    const middle = Math.floor(speech.length / 2);
    const enough = seconds >= SPEECH_SECONDS.enroll * 0.75;
    const consistency = enough
      ? similarity(this.model.embed(speech.subarray(0, middle)), this.model.embed(speech.subarray(middle)))
      : 0;
    if (!enough || consistency < this.settings.threshold) {
      await line.say("Sorry, that recording wasn't clear enough, so I haven't saved it. Goodbye.");
      await sleep(this.timing.goodbyeMs);
      throw new Error(
        enough
          ? `The recording was not consistent enough to use (${consistency.toFixed(2)}): try again somewhere quieter.`
          : `Only ${Math.round(seconds)}s of speech was recorded; about ${SPEECH_SECONDS.enroll}s is needed.`
      );
    }

    this.store.saveVoiceprint({
      label,
      model: this.model.id,
      vector: Array.from(this.model.embed(speech)),
      seconds: Math.round(seconds),
      createdAt: new Date().toISOString(),
    });
    await line.say('Thank you, your voice is saved. Goodbye.');
    await sleep(this.timing.goodbyeMs);
    return { seconds, consistency };
  }

  // -------------------------------------------------------------------------

  private async askForVoice(line: CheckLine, question: string, minSeconds: number): Promise<boolean> {
    const answer = await this.hear(line, question, minSeconds);
    if (answer.seconds < minSeconds) {
      console.error(`[check] Only ${answer.seconds.toFixed(1)}s of speech, ${minSeconds}s needed`);
      return false;
    }
    try {
      const match = bestMatch(this.model, answer.speech, this.store.voiceprints());
      // Scores only: they help tune CALLME_VOICE_THRESHOLD and reveal nothing
      console.error(
        `[check] Voice score ${match ? `${match.score.toFixed(2)} (${match.label})` : 'n/a'}, ` +
        `needed ${this.settings.threshold}, from ${answer.seconds.toFixed(1)}s of speech`
      );
      return match !== null && match.score >= this.settings.threshold;
    } catch (error) {
      console.error('[check] Voice check unavailable:', error instanceof Error ? error.message : error);
      return false;
    }
  }

  /** Ask, then record until there is enough speech, encouraging the caller twice at most */
  private async hear(
    line: CheckLine,
    question: string,
    minSeconds: number
  ): Promise<{ speech: Buffer; seconds: number }> {
    await line.say(question);
    line.drain();  // a "Hello?" from picking up is not the answer
    line.recorder.start();
    try {
      for (let nudges = 0; ; nudges++) {
        const words: string[] = [];
        let heard: string | null;
        do {
          heard = await line.listen(this.timing.answerMs);
          if (heard) words.push(heard);
        } while (heard !== null && line.recorder.seconds < 0.5);  // late transcript of earlier words
        await line.recorder.waitForQuiet(this.timing.quietMs, this.timing.maxQuietWaitMs);
        words.push(...line.drain());
        this.refuseMachine(line, words.join(' '));

        if (line.recorder.seconds >= minSeconds || nudges === 2) break;
        line.recorder.pause();
        await line.say(nudges === 0 ? 'Go on, tell me a bit more.' : 'And a little more, please.');
        line.recorder.resume();
      }
    } finally {
      line.recorder.pause();
    }
    return { speech: line.recorder.speech(), seconds: line.recorder.seconds };
  }

  private async askForCode(line: CheckLine, intro: string): Promise<boolean> {
    await line.say(`${intro} Please read out the six digit code from your authenticator app. Take your time.`);
    for (let attempt = 1; attempt <= CODE_ATTEMPTS; attempt++) {
      const code = await this.hearCode(line);
      if (code === null) return false;
      if (this.store.useCode(code)) return true;
      console.error(`[check] Authenticator code not accepted (attempt ${attempt} of ${CODE_ATTEMPTS})`);
      if (attempt < CODE_ATTEMPTS) await line.say('That code is not right. Please read it again, one digit at a time.');
    }
    return false;
  }

  /** The digits read out, possibly in two halves; null if none came */
  private async hearCode(line: CheckLine): Promise<string | null> {
    const deadline = Date.now() + this.timing.codeMs;
    let digits = '';
    while (digits.length < 6) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const words = await line.listen(digits ? Math.min(left, this.timing.codePauseMs) : left);
      if (words === null) break;
      this.refuseMachine(line, words);
      digits += spokenDigits(words);
    }
    // Someone who corrects themselves says the right digits last
    return digits ? digits.slice(-6) : null;
  }

  private refuseMachine(line: CheckLine, words: string): void {
    if (line.isMachine() || VOICEMAIL_PHRASES.test(words)) {
      throw new CallerNotVerifiedError('Voicemail answered, so the call was ended without leaving a message.');
    }
  }

  private pick(questions: string[]): string {
    const options = questions.filter((q) => q !== this.lastQuestion);
    return (this.lastQuestion = options[randomInt(options.length)]);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
