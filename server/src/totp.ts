/**
 * Authenticator codes (TOTP, RFC 6238) with the settings Google Authenticator
 * uses: SHA-1, 6 digits, 30 seconds. Includes reading a code from speech.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

const STEP_SECONDS = 30;
const DIGITS = 6;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function encodeBase32(data: Buffer): string {
  let bits = '';
  for (const byte of data) bits += byte.toString(2).padStart(8, '0');
  return (bits.match(/.{1,5}/g) ?? []).map((b) => BASE32[parseInt(b.padEnd(5, '0'), 2)]).join('');
}

export function decodeBase32(text: string): Buffer {
  let bits = '';
  for (const char of text.toUpperCase().replace(/[\s=]/g, '')) {
    const value = BASE32.indexOf(char);
    if (value < 0) throw new Error('Not a valid base32 key');
    bits += value.toString(2).padStart(5, '0');
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

/** A new 160-bit key, as RFC 4226 recommends */
export function newTotpKey(): string {
  return encodeBase32(randomBytes(20));
}

export function codeForStep(base32: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', decodeBase32(base32)).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS).padStart(DIGITS, '0');
}

export function stepAt(now: number): number {
  return Math.floor(now / 1000 / STEP_SECONDS);
}

/** The time step a code belongs to, or null. Reading aloud takes time, so one step either side counts. */
export function matchingStep(base32: string, code: string, now: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  let match: number | null = null;
  for (const step of [stepAt(now) - 1, stepAt(now), stepAt(now) + 1]) {
    if (timingSafeEqual(Buffer.from(codeForStep(base32, step)), Buffer.from(code))) match = step;
  }
  return match;
}

// ---------------------------------------------------------------------------
// Digits from speech
// ---------------------------------------------------------------------------

const ONES: Record<string, number> = {
  zero: 0, oh: 0, o: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
};
/** Only digits when the rest of the sentence is digits too ("to" is usually just "to") */
const SOUNDS_LIKE: Record<string, number> = { won: 1, to: 2, too: 2, for: 4, fore: 4, ate: 8 };
const TEENS: Record<string, number> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

/** "one two three, double four 56", "twelve thirty four fifty six" -> the digits, in order */
export function spokenDigits(transcript: string): string {
  const tokens = transcript.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  const isDigitWord = (t: string) => t in ONES || t in TEENS || t in TENS || /^\d+$/.test(t);
  const mostlyDigits = tokens.filter(isDigitWord).length * 2 >= tokens.length;

  let digits = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (/^\d+$/.test(token)) {
      digits += token;
    } else if ((token === 'double' || token === 'triple') && next !== undefined) {
      const digit = next in ONES ? String(ONES[next]) : /^\d$/.test(next) ? next : null;
      if (digit !== null) {
        digits += digit.repeat(token === 'double' ? 2 : 3);
        i++;
      }
    } else if (token in ONES) {
      digits += ONES[token];
    } else if (token in TEENS) {
      digits += TEENS[token];
    } else if (token in TENS) {
      const one = next !== undefined ? ONES[next] : undefined;
      if (one) {
        digits += TENS[token] + one;
        i++;
      } else {
        digits += TENS[token];
      }
    } else if (mostlyDigits && token in SOUNDS_LIKE) {
      digits += SOUNDS_LIKE[token];
    }
  }
  return digits;
}
