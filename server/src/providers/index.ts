/**
 * Provider Factory
 *
 * Creates and configures providers based on environment variables.
 * Supports Telnyx or Twilio for phone, OpenAI for TTS and Realtime STT.
 */

import type { PhoneProvider, TTSProvider, RealtimeSTTProvider, ProviderRegistry } from './types.js';
import { TelnyxPhoneProvider } from './phone-telnyx.js';
import { TwilioPhoneProvider } from './phone-twilio.js';
import { OpenAITTSProvider } from './tts-openai.js';
import { KokoroTTSProvider } from './tts-kokoro.js';
import { OpenAIRealtimeSTTProvider } from './stt-openai-realtime.js';
import { TelnyxSTTProvider } from './stt-telnyx.js';
import { TelnyxTTSProvider } from './tts-telnyx.js';

export * from './types.js';

export type PhoneProviderType = 'telnyx' | 'twilio';
export type TTSProviderType = 'telnyx' | 'openai' | 'kokoro';
export type STTProviderType = 'telnyx' | 'openai';

export interface ProviderConfig {
  // Phone provider selection
  phoneProvider: PhoneProviderType;

  // TTS provider selection
  ttsProvider: TTSProviderType;

  // STT provider selection
  sttProvider: STTProviderType;

  // Telnyx speech (the phone's API key when the phone provider is Telnyx)
  telnyxApiKey?: string;

  // Phone credentials (interpretation depends on provider)
  // Telnyx: accountSid = Connection ID, authToken = API Key
  // Twilio: accountSid = Account SID, authToken = Auth Token
  phoneAccountSid: string;
  phoneAuthToken: string;
  phoneNumber: string;

  // Telnyx webhook public key (for signature verification)
  // Get from: Mission Control > Account Settings > Keys & Credentials > Public Key
  telnyxPublicKey?: string;

  // OpenAI (STT, and TTS when ttsProvider is 'openai')
  openaiApiKey: string;
  ttsVoice?: string;
  sttModel?: string;
  sttSilenceDurationMs?: number;
  sttVadThreshold?: number;

  // Kokoro TTS (when ttsProvider is 'kokoro')
  kokoroUrl?: string;
}

export function loadProviderConfig(): ProviderConfig {
  const sttSilenceDurationMs = process.env.CALLME_STT_SILENCE_DURATION_MS
    ? parseInt(process.env.CALLME_STT_SILENCE_DURATION_MS, 10)
    : undefined;

  const sttVadThreshold = process.env.CALLME_STT_VAD_THRESHOLD
    ? parseFloat(process.env.CALLME_STT_VAD_THRESHOLD)
    : undefined;

  // Default to telnyx if not specified
  const phoneProvider = (process.env.CALLME_PHONE_PROVIDER || 'telnyx') as PhoneProviderType;
  // Telnyx does everything by default: calls, speech-to-text and text-to-speech
  const ttsProvider = (process.env.CALLME_TTS_PROVIDER || 'telnyx') as TTSProviderType;
  const sttProvider = (process.env.CALLME_STT_PROVIDER || 'telnyx') as STTProviderType;

  return {
    phoneProvider,
    ttsProvider,
    sttProvider,
    telnyxApiKey: process.env.CALLME_TELNYX_API_KEY ||
      (phoneProvider === 'telnyx' ? process.env.CALLME_PHONE_AUTH_TOKEN : undefined),
    phoneAccountSid: process.env.CALLME_PHONE_ACCOUNT_SID || '',
    phoneAuthToken: process.env.CALLME_PHONE_AUTH_TOKEN || '',
    phoneNumber: process.env.CALLME_PHONE_NUMBER || '',
    telnyxPublicKey: process.env.CALLME_TELNYX_PUBLIC_KEY,
    openaiApiKey: process.env.CALLME_OPENAI_API_KEY || '',
    ttsVoice: process.env.CALLME_TTS_VOICE || undefined,
    sttModel: process.env.CALLME_STT_MODEL || 'gpt-4o-transcribe',
    sttVadThreshold,
    sttSilenceDurationMs,
    kokoroUrl: process.env.CALLME_KOKORO_URL,
  };
}

export function createPhoneProvider(config: ProviderConfig): PhoneProvider {
  let provider: PhoneProvider;

  if (config.phoneProvider === 'twilio') {
    provider = new TwilioPhoneProvider();
  } else {
    provider = new TelnyxPhoneProvider();
  }

  provider.initialize({
    accountSid: config.phoneAccountSid,
    authToken: config.phoneAuthToken,
    phoneNumber: config.phoneNumber,
  });

  return provider;
}

export function createTTSProvider(config: ProviderConfig): TTSProvider {
  if (config.ttsProvider === 'telnyx') {
    const provider = new TelnyxTTSProvider();
    provider.initialize({ apiKey: config.telnyxApiKey, voice: config.ttsVoice });
    return provider;
  }

  if (config.ttsProvider === 'kokoro') {
    const provider = new KokoroTTSProvider();
    provider.initialize({
      apiUrl: config.kokoroUrl,
      voice: config.ttsVoice || 'af_bella',
    });
    return provider;
  }

  const provider = new OpenAITTSProvider();
  provider.initialize({
    apiKey: config.openaiApiKey,
    voice: config.ttsVoice,
  });
  return provider;
}

export function createSTTProvider(config: ProviderConfig): RealtimeSTTProvider {
  if (config.sttProvider === 'telnyx') {
    const provider = new TelnyxSTTProvider();
    provider.initialize({ apiKey: config.telnyxApiKey, silenceDurationMs: config.sttSilenceDurationMs });
    return provider;
  }

  const provider = new OpenAIRealtimeSTTProvider();
  provider.initialize({
    apiKey: config.openaiApiKey,
    model: config.sttModel,
    silenceDurationMs: config.sttSilenceDurationMs,
    vadThreshold: config.sttVadThreshold,
  });
  return provider;
}

export function createProviders(config: ProviderConfig): ProviderRegistry {
  return {
    phone: createPhoneProvider(config),
    tts: createTTSProvider(config),
    stt: createSTTProvider(config),
  };
}

/** Ed25519 public key: 32 bytes in base64, or a full PEM block */
function isTelnyxPublicKey(key: string | undefined): boolean {
  if (!key) return false;
  return key.includes('-----BEGIN') || Buffer.from(key, 'base64').length === 32;
}

/**
 * Validate that required config is present
 */
export function validateProviderConfig(config: ProviderConfig): string[] {
  const errors: string[] = [];

  // Provider-specific credential descriptions
  const credentialDesc = config.phoneProvider === 'twilio'
    ? { accountSid: 'Twilio Account SID', authToken: 'Twilio Auth Token' }
    : { accountSid: 'Telnyx Connection ID', authToken: 'Telnyx API Key' };

  if (!config.phoneAccountSid) {
    errors.push(`Missing CALLME_PHONE_ACCOUNT_SID (${credentialDesc.accountSid})`);
  }
  if (!config.phoneAuthToken) {
    errors.push(`Missing CALLME_PHONE_AUTH_TOKEN (${credentialDesc.authToken})`);
  }
  if (!config.phoneNumber) {
    errors.push('Missing CALLME_PHONE_NUMBER');
  }
  if (!['telnyx', 'twilio'].includes(config.phoneProvider)) {
    errors.push(`Unknown CALLME_PHONE_PROVIDER "${config.phoneProvider}" (use telnyx or twilio)`);
  }
  if (!['telnyx', 'openai', 'kokoro'].includes(config.ttsProvider)) {
    errors.push(`Unknown CALLME_TTS_PROVIDER "${config.ttsProvider}" (use telnyx, kokoro or openai)`);
  }
  if (!['telnyx', 'openai'].includes(config.sttProvider)) {
    errors.push(`Unknown CALLME_STT_PROVIDER "${config.sttProvider}" (use telnyx or openai)`);
  }
  // Without this key anyone who finds the tunnel address could send fake call events
  if (config.phoneProvider === 'telnyx' && !isTelnyxPublicKey(config.telnyxPublicKey)) {
    errors.push(
      `${config.telnyxPublicKey ? 'Invalid' : 'Missing'} CALLME_TELNYX_PUBLIC_KEY ` +
      '(Telnyx portal > Keys & Credentials > Public Key)'
    );
  }
  const usesTelnyxSpeech = config.sttProvider === 'telnyx' || config.ttsProvider === 'telnyx';
  if (usesTelnyxSpeech && config.phoneProvider !== 'telnyx' && !config.telnyxApiKey) {
    errors.push('Missing CALLME_TELNYX_API_KEY (speech runs on Telnyx, also when calling through Twilio)');
  }
  const usesOpenAI = config.sttProvider === 'openai' || config.ttsProvider === 'openai';
  if (usesOpenAI && !config.openaiApiKey) {
    errors.push('Missing CALLME_OPENAI_API_KEY (required when CALLME_STT_PROVIDER or CALLME_TTS_PROVIDER is openai)');
  }

  return errors;
}
