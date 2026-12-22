import WebSocket, { WebSocketServer } from 'ws';
import { createServer, IncomingMessage, ServerResponse } from 'http';
import {
  loadProviderConfig,
  createProviders,
  validateProviderConfig,
  type ProviderRegistry,
  type ProviderConfig,
  type RealtimeSTTSession,
} from './providers/index.js';
import {
  validateTwilioSignature,
  validateTelnyxSignature,
  generateWebSocketToken,
  validateWebSocketToken,
} from './webhook-security.js';
import {
  BargeInDetector,
  TranscriptInbox,
  estimateHeardText,
  loadBargeInSettings,
  type BargeInSettings,
  type Interruption,
} from './turn-taking.js';
import type { CallTunnel } from './call-tunnel.js';
import type { CallerCheck, CheckLine, Level, Purpose } from './caller-check.js';
import { SpeechRecorder } from './voice-id.js';

/** Audio Claude is currently playing to the caller */
interface PlaybackState {
  text: string;
  interruptible: boolean;
  aborted: boolean;
  msSent: number;
  totalMs: number | null;   // known for pre-generated audio, null while streaming
  firstChunkAt: number | null;
}

/** How long after Claude stops talking a caller utterance may still be echo */
const ECHO_WINDOW_MS = 1000;

/** The phone rings for up to 60s (Telnyx timeout_secs) before the provider gives up */
const ANSWER_TIMEOUT_MS = 65000;

/** Telnyx retries a dropped media stream for about 30s; after this the call is gone */
const STREAM_LOST_MS = 35000;

/** Limits for anything arriving through the public tunnel */
const MAX_WEBHOOK_BYTES = 256 * 1024;
const MAX_WS_MESSAGE_BYTES = 1024 * 1024;

const MEDIA_STREAM_PATH = '/media-stream/';

interface CallState {
  callId: string;
  callControlId: string | null;
  userPhoneNumber: string;
  ws: WebSocket | null;
  streamSid: string | null;  // Twilio media stream ID (required for sending audio)
  streamingReady: boolean;  // True when streaming.started event received (Telnyx)
  wsToken: string;  // Security token for WebSocket authentication
  conversationHistory: Array<{ speaker: 'claude' | 'user'; message: string }>;
  startTime: number;
  hungUp: boolean;
  failure: string | null;          // why the call broke, if it wasn't a normal hang-up
  releaseTunnel: () => void;
  sttSession: RealtimeSTTSession | null;
  inbox: TranscriptInbox;          // every finished caller utterance, nothing dropped
  bargeIn: BargeInDetector;        // detects the caller talking over Claude
  playback: PlaybackState | null;  // audio playing right now
  lastPlayback: { text: string; endedAt: number } | null;
  recorder: SpeechRecorder;        // caller audio during a caller check
  machine: boolean;                // the provider heard an answering machine
  passed: Level;                   // caller check passed in this call
}

export interface ServerConfig {
  publicUrl: string;
  port: number;
  phoneNumber: string;
  userPhoneNumber: string;
  providers: ProviderRegistry;
  providerConfig: ProviderConfig;  // For webhook signature verification
  transcriptTimeoutMs: number;
  bargeIn: BargeInSettings;
  tunnel?: CallTunnel;  // opened per call; without it publicUrl is used as is
  callerCheck?: CallerCheck;  // who answered? Inactive until set up
}

export function loadServerConfig(publicUrl: string): ServerConfig {
  const providerConfig = loadProviderConfig();
  const errors = validateProviderConfig(providerConfig);

  if (!process.env.CALLME_USER_PHONE_NUMBER) {
    errors.push('Missing CALLME_USER_PHONE_NUMBER (where to call you)');
  }

  if (errors.length > 0) {
    throw new Error(`Missing required configuration:\n  - ${errors.join('\n  - ')}`);
  }

  const providers = createProviders(providerConfig);

  // Default 3 minutes for transcript timeout
  const transcriptTimeoutMs = parseInt(process.env.CALLME_TRANSCRIPT_TIMEOUT_MS || '180000', 10);

  return {
    publicUrl,
    port: parseInt(process.env.CALLME_PORT || '0', 10),
    phoneNumber: providerConfig.phoneNumber,
    userPhoneNumber: process.env.CALLME_USER_PHONE_NUMBER!,
    providers,
    providerConfig,
    transcriptTimeoutMs,
    bargeIn: loadBargeInSettings(),
  };
}

export class CallManager {
  private activeCalls = new Map<string, CallState>();
  private callControlIdToCallId = new Map<string, string>();
  private wsTokenToCallId = new Map<string, string>();  // For WebSocket auth
  private httpServer: ReturnType<typeof createServer> | null = null;
  private wss: WebSocketServer | null = null;
  private config: ServerConfig;
  private currentCallId = 0;

  constructor(config: ServerConfig) {
    this.config = config;
  }

  setPublicUrl(url: string): void {
    this.config.publicUrl = url;
  }

  startServer(): Promise<number> {
    return new Promise((resolve, reject) => {
    this.httpServer = createServer((req, res) => {
      // Not new URL(): it throws on requests like "//", which would stop the server
      const pathname = (req.url || '').split('?')[0];

      if (pathname === '/twiml') {
        this.handlePhoneWebhook(req, res);
        return;
      }

      if (pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });

    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE_BYTES });

    this.httpServer.on('upgrade', (request: IncomingMessage, socket: any, head: Buffer) => {
      socket.on('error', () => {});  // a client that vanishes mid-handshake must not stop the server
      // The token is the only way in: it is random, new for every call, and
      // only ever given to the phone provider.
      const pathname = (request.url || '').split('?')[0];
      const token = pathname.startsWith(MEDIA_STREAM_PATH) ? pathname.slice(MEDIA_STREAM_PATH.length) : '';
      const callId = token ? this.wsTokenToCallId.get(token) : undefined;
      const state = callId ? this.activeCalls.get(callId) : undefined;

      if (!state || state.hungUp || !validateWebSocketToken(state.wsToken, token)) {
        console.error('[Security] Rejecting WebSocket: missing or invalid token');
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss!.handleUpgrade(request, socket, head, (ws) => {
        this.wss!.emit('connection', ws, request, state.callId);
      });
    });

    this.wss.on('connection', (ws: WebSocket, _request: IncomingMessage, callId: string) => {
      console.error(`Media stream WebSocket connected for call ${callId}`);

      // Associate the WebSocket with the call immediately (token already validated)
      const state = this.activeCalls.get(callId);
      if (state) {
        state.ws = ws;
      }

      ws.on('error', (error) => console.error(`[${callId}] Media stream error: ${error.message}`));

      ws.on('message', (message: Buffer | string) => {
        const msgBuffer = Buffer.isBuffer(message) ? message : Buffer.from(message);

        // Parse JSON messages from Twilio to capture streamSid and handle events
        if (msgBuffer.length > 0 && msgBuffer[0] === 0x7b) {
          try {
            const msg = JSON.parse(msgBuffer.toString());
            const msgState = this.activeCalls.get(callId);

            // Capture streamSid from "start" event (required for sending audio back)
            if (msg.event === 'start' && msg.streamSid && msgState) {
              msgState.streamSid = msg.streamSid;
              console.error(`[${callId}] Captured streamSid: ${msg.streamSid}`);
            }

            // Handle "stop" event when call ends
            if (msg.event === 'stop' && msgState) {
              console.error(`[${callId}] Stream stopped`);
              this.finishCall(msgState);
            }
          } catch { }
        }

        // Forward audio to realtime transcription session
        const audioState = this.activeCalls.get(callId);
        if (audioState?.sttSession) {
          const audioData = this.extractInboundAudio(msgBuffer);
          if (audioData) {
            audioState.sttSession.sendAudio(audioData);
            audioState.bargeIn.inboundAudio(audioData);
            audioState.recorder.push(audioData);
          }
        }
      });

      ws.on('close', () => {
        console.error('Media stream WebSocket closed');
        // The provider may reconnect. If it doesn't, don't leave the call and tunnel open.
        const watchdog = setTimeout(() => {
          if (state && state.ws === ws && !state.hungUp) void this.abortCall(state, 'The call audio was lost');
        }, STREAM_LOST_MS);
        watchdog.unref?.();
      });
    });

    this.httpServer.once('error', (err: NodeJS.ErrnoException) => {
      reject(err);
    });

    // Loopback only: the tunnel runs on this machine, nothing else needs access
    this.httpServer.listen(this.config.port, '127.0.0.1', () => {
      const addr = this.httpServer!.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : this.config.port;
      console.error(`HTTP server listening on port ${boundPort}`);
      resolve(boundPort);
    });
    }); // end Promise
  }

  /**
   * Extract INBOUND audio data from WebSocket message (filters out outbound/TTS audio)
   */
  private extractInboundAudio(msgBuffer: Buffer): Buffer | null {
    if (msgBuffer.length === 0) return null;

    // Binary audio (doesn't start with '{') - can't determine track, skip
    if (msgBuffer[0] !== 0x7b) {
      return null;
    }

    // JSON format - only extract inbound track (user's voice)
    try {
      const msg = JSON.parse(msgBuffer.toString());
      if (msg.event === 'media' && msg.media?.payload) {
        const track = msg.media?.track;
        if (track === 'inbound' || track === 'inbound_track') {
          return Buffer.from(msg.media.payload, 'base64');
        }
      }
    } catch { }

    return null;
  }

  private handlePhoneWebhook(req: IncomingMessage, res: ServerResponse): void {
    const contentType = req.headers['content-type'] || '';

    // Telnyx sends JSON webhooks
    if (contentType.includes('application/json')) {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_WEBHOOK_BYTES) req.destroy();
      });
      req.on('end', async () => {
        try {
          // No key means nothing can be verified, so nothing is accepted
          const telnyxPublicKey = this.config.providerConfig.telnyxPublicKey;
          const signature = req.headers['telnyx-signature-ed25519'] as string | undefined;
          const timestamp = req.headers['telnyx-timestamp'] as string | undefined;

          if (!telnyxPublicKey || !validateTelnyxSignature(telnyxPublicKey, signature, timestamp, body)) {
            console.error('[Security] Rejecting Telnyx webhook: invalid signature');
            res.writeHead(401);
            res.end('Invalid signature');
            return;
          }

          const event = JSON.parse(body);
          await this.handleTelnyxWebhook(event, res);
        } catch (error) {
          console.error('Error parsing webhook:', error);
          res.writeHead(400);
          res.end('Invalid JSON');
        }
      });
      return;
    }

    // Twilio sends form-urlencoded webhooks
    if (contentType.includes('application/x-www-form-urlencoded')) {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_WEBHOOK_BYTES) req.destroy();
      });
      req.on('end', async () => {
        try {
          const params = new URLSearchParams(body);

          // Validate Twilio signature
          const authToken = this.config.providerConfig.phoneAuthToken;
          const signature = req.headers['x-twilio-signature'] as string | undefined;
          // Use the known public URL directly - reconstructing from headers fails with ngrok
          // because ngrok doesn't preserve headers exactly as Twilio sends them
          const webhookUrl = `${this.config.publicUrl}/twiml`;

          if (!validateTwilioSignature(authToken, signature, webhookUrl, params)) {
            console.error('[Security] Rejecting Twilio webhook: invalid signature');
            res.writeHead(401);
            res.end('Invalid signature');
            return;
          }

          await this.handleTwilioWebhook(params, res);
        } catch (error) {
          console.error('Error parsing Twilio webhook:', error);
          res.writeHead(400);
          res.end('Invalid form data');
        }
      });
      return;
    }

    // Fallback: Reject unknown content types
    console.error('[Security] Rejecting webhook with unknown content type:', contentType);
    res.writeHead(400);
    res.end('Invalid content type');
  }

  private async handleTwilioWebhook(params: URLSearchParams, res: ServerResponse): Promise<void> {
    const callSid = params.get('CallSid');
    const callStatus = params.get('CallStatus');

    console.error(`Twilio webhook: CallSid=${callSid}, CallStatus=${callStatus}`);

    // Handle call status updates
    if (callStatus === 'completed' || callStatus === 'busy' || callStatus === 'no-answer' || callStatus === 'failed') {
      // Call ended - find and mark as hung up
      if (callSid) {
        const callId = this.callControlIdToCallId.get(callSid);
        if (callId) {
          const state = this.activeCalls.get(callId);
          if (state) this.finishCall(state);
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }

    // For 'in-progress' or 'ringing' status, return TwiML to start media stream
    // Only for calls we placed; anything else gets no stream and no token
    const callId = callSid ? this.callControlIdToCallId.get(callSid) : undefined;
    const state = callId ? this.activeCalls.get(callId) : undefined;
    if (!state || state.hungUp) {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }

    const xml = this.config.providers.phone.getStreamConnectXml(this.streamUrl(state));
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(xml);
  }

  private async handleTelnyxWebhook(event: any, res: ServerResponse): Promise<void> {
    const eventType = event.data?.event_type;
    const callControlId = event.data?.payload?.call_control_id;

    console.error(`Phone webhook: ${eventType}`);

    // Always respond 200 OK immediately
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));

    // Only act on calls we placed: the ID ends up in Telnyx API URLs
    const callId = callControlId ? this.callControlIdToCallId.get(callControlId) : undefined;
    const state = callId ? this.activeCalls.get(callId) : undefined;
    if (!state || state.hungUp) return;

    try {
      switch (eventType) {
        case 'call.initiated':
          break;

        case 'call.answered':
          try {
            await this.config.providers.phone.startStreaming(callControlId, this.streamUrl(state));
            console.error(`Started streaming for call ${callControlId}`);
          } catch (error) {
            // Don't leave the caller on a silent line
            await this.abortCall(state, error instanceof Error ? error.message : 'Could not start call audio');
          }
          break;

        case 'streaming.failed':
          await this.abortCall(state, `Call audio failed: ${event.data?.payload?.failure_reason || 'unknown reason'}`);
          break;

        case 'call.hangup':
          this.finishCall(state);
          break;

        case 'call.machine.detection.ended':
          const result = event.data?.payload?.result;
          console.error(`AMD result: ${result}`);
          if (String(result).startsWith('machine')) state.machine = true;
          break;

        case 'streaming.started':
          state.streamingReady = true;
          console.error(`[${callId}] Streaming ready`);
          break;

        case 'streaming.stopped':
          break;
      }
    } catch (error) {
      console.error(`Error handling webhook ${eventType}:`, error);
    }
  }

  /** The token is in the path: Twilio drops query strings from stream URLs */
  private streamUrl(state: CallState): string {
    return `wss://${new URL(this.config.publicUrl).host}${MEDIA_STREAM_PATH}${state.wsToken}`;
  }

  /**
   * The phone line is gone: stop listening, void the token and let go of the
   * tunnel. Safe to call more than once. The state stays in activeCalls so the
   * next tool call can say what happened.
   */
  private finishCall(state: CallState): void {
    state.hungUp = true;
    state.sttSession?.close();
    state.ws?.close();
    this.wsTokenToCallId.delete(state.wsToken);
    if (state.callControlId) this.callControlIdToCallId.delete(state.callControlId);
    state.releaseTunnel();
  }

  /** Something broke: hang up instead of leaving the user on a dead line */
  private async abortCall(state: CallState, reason: string): Promise<void> {
    if (state.hungUp) return;
    console.error(`[${state.callId}] Ending call: ${reason}`);
    state.failure = reason;
    this.finishCall(state);
    if (state.callControlId) {
      await this.config.providers.phone.hangup(state.callControlId).catch((error) =>
        console.error(`[${state.callId}] Hang-up failed:`, error)
      );
    }
  }

  /** Look up a call that can still be spoken on */
  private liveCall(callId: string): CallState {
    const state = this.activeCalls.get(callId);
    if (!state) throw new Error(`No active call: ${callId}`);
    if (state.hungUp) {
      this.activeCalls.delete(callId);
      throw new Error(state.failure || 'Call was hung up by user');
    }
    return state;
  }

  async initiateCall(
    message: string,
    purpose: Purpose = 'instructions'
  ): Promise<{ callId: string; response: string; interruption: Interruption | null }> {
    const checkFirst = !this.isCleared('none', purpose);
    let ttsPromise: Promise<Buffer> | null = null;

    return this.placeCall(
      () => {
        if (checkFirst) return;
        // Start TTS generation in parallel with waiting for connection
        // This reduces latency by generating audio while Twilio establishes the stream
        ttsPromise = this.generateTTSAudio(message);
        ttsPromise.catch(() => {});  // handled at the await below; unhandled it would stop the server
      },
      async (state) => {
        let interruption: Interruption | null;
        if (checkFirst) {
          // Nothing of the message is spoken until the caller is verified
          interruption = await this.speak(state, (await this.checkCaller(state, purpose, false)) + message);
        } else {
          // Send the pre-generated audio and listen for response
          interruption = await this.sendPreGeneratedAudio(state, message, await ttsPromise!);
        }
        const response = await this.listen(state);
        state.conversationHistory.push({ speaker: 'claude', message });
        state.conversationHistory.push({ speaker: 'user', message: response });

        return { callId: state.callId, response, interruption };
      }
    );
  }

  /** Dial, connect the audio, then run `converse`. Hangs up if anything fails. */
  private async placeCall<T>(whileRinging: () => void, converse: (state: CallState) => Promise<T>): Promise<T> {
    const callId = `call-${++this.currentCallId}-${Date.now()}`;

    // Create realtime transcription session via provider
    const sttSession = this.config.providers.stt.createSession();
    const inbox = new TranscriptInbox();
    const bargeIn = new BargeInDetector(this.config.bargeIn);

    let releaseTunnel = () => {};
    if (this.config.tunnel) {
      const lease = await this.config.tunnel.acquire();
      this.config.publicUrl = lease.url;
      releaseTunnel = lease.release;
    }
    try {
      await sttSession.connect();
    } catch (error) {
      sttSession.close();
      releaseTunnel();
      throw error;
    }
    console.error(`[${callId}] STT session connected`);

    // Generate secure token for WebSocket authentication
    const wsToken = generateWebSocketToken();

    const state: CallState = {
      callId,
      callControlId: null,
      userPhoneNumber: this.config.userPhoneNumber,
      ws: null,
      streamSid: null,
      streamingReady: false,
      wsToken,
      conversationHistory: [],
      startTime: Date.now(),
      hungUp: false,
      failure: null,
      releaseTunnel,
      sttSession,
      inbox,
      bargeIn,
      playback: null,
      lastPlayback: null,
      recorder: new SpeechRecorder(),
      machine: false,
      passed: 'none',
    };

    // Turn-taking: keep every utterance, and let the caller cut Claude off
    sttSession.onSpeechStarted(() => {
      state.inbox.speechStarted(this.overlappingPlaybackText(state));
      state.bargeIn.vadSpeechStarted(sttSession.speechStartLagMs);
    });
    sttSession.onSpeechStopped(() => {
      state.inbox.speechStopped();
      state.bargeIn.vadSpeechStopped();
    });
    sttSession.onTranscript((transcript) => {
      if (!state.inbox.push(transcript)) {
        console.error(`[${callId}] Ignored transcript (echo of Claude's own voice?): ${transcript}`);
      }
    });

    this.activeCalls.set(callId, state);
    this.wsTokenToCallId.set(wsToken, callId);

    try {
      const callControlId = await this.config.providers.phone.initiateCall(
        this.config.userPhoneNumber,
        this.config.phoneNumber,
        `${this.config.publicUrl}/twiml`
      );

      state.callControlId = callControlId;
      this.callControlIdToCallId.set(callControlId, callId);

      console.error(`Call initiated: ${callControlId} -> ${this.config.userPhoneNumber}`);

      whileRinging();
      await this.waitForConnection(callId, ANSWER_TIMEOUT_MS);
      return await converse(state);
    } catch (error) {
      // Also stops the phone ringing or an open line if we can't go on
      await this.abortCall(state, error instanceof Error ? error.message : 'Call failed');
      this.finishCall(state);
      this.activeCalls.delete(callId);
      throw error;
    }
  }

  // ---- Caller check (fork; docs/fork/changes/005-caller-check.md) ----

  private isCleared(passed: Level, purpose: Purpose): boolean {
    return this.config.callerCheck?.covers(passed, purpose) ?? true;
  }

  /** What Claude must know about who is on the line, added to tool results */
  clearance(callId: string): { active: boolean; instructions: boolean; privateInfo: boolean } {
    const passed = this.activeCalls.get(callId)?.passed ?? 'none';
    return {
      active: this.config.callerCheck?.isActive() ?? false,
      instructions: this.isCleared(passed, 'instructions'),
      privateInfo: this.isCleared(passed, 'private_info'),
    };
  }

  /** Verify the caller; returns the greeting to put before the message */
  private async checkCaller(state: CallState, purpose: Purpose, midCall: boolean): Promise<string> {
    const check = this.config.callerCheck!;
    state.passed = await check.verify(this.checkLine(state), purpose, midCall);
    const name = check.settings.userName;
    return midCall ? 'Thank you. ' : name ? `Hello ${name}. ` : 'Hello. ';
  }

  /** Check first if this message needs more than the caller has passed; ends the call if that fails */
  private async clearCaller(state: CallState, purpose?: Purpose): Promise<string> {
    if (!purpose || this.isCleared(state.passed, purpose)) return '';
    const saidBefore = state.inbox.drain();  // for Claude, not an answer to the check
    try {
      const greeting = await this.checkCaller(state, purpose, true);
      state.inbox.restore(saidBefore);
      return greeting;
    } catch (error) {
      await this.abortCall(state, error instanceof Error ? error.message : 'Caller check failed');
      this.activeCalls.delete(state.callId);
      throw error;
    }
  }

  private checkLine(state: CallState): CheckLine {
    return {
      say: async (text) => {
        state.recorder.pause();
        await this.speak(state, text, false);
      },
      listen: async (timeoutMs) => {
        try {
          return await Promise.race([state.inbox.waitForUtterance(timeoutMs), this.waitForHangup(state)]);
        } catch (error) {
          state.inbox.cancelWait();
          if (state.hungUp) throw new Error(state.failure || 'Call was hung up by user');
          return null;
        }
      },
      drain: () => state.inbox.drain(),
      recorder: state.recorder,
      isMachine: () => state.machine,
    };
  }

  /** Call the user to record a voiceprint for one situation (handset, car, ...) */
  async enrollVoice(label: string): Promise<{ seconds: number; consistency: number }> {
    const check = this.config.callerCheck;
    if (!check) throw new Error('The caller check is not available');
    return this.placeCall(() => {}, async (state) => {
      const result = await check.enroll(this.checkLine(state), label);
      await this.abortCall(state, 'Voiceprint recorded');
      this.activeCalls.delete(state.callId);
      return result;
    });
  }

  async continueCall(
    callId: string,
    message: string,
    purpose?: Purpose
  ): Promise<{ response: string; interruption: Interruption | null }> {
    const state = this.liveCall(callId);
    message = (await this.clearCaller(state, purpose)) + message;

    const { response, interruption } = await this.speakAndListen(state, message);
    state.conversationHistory.push({ speaker: 'claude', message });
    state.conversationHistory.push({ speaker: 'user', message: response });

    return { response, interruption };
  }

  async speakOnly(callId: string, message: string, purpose?: Purpose): Promise<{ interruption: Interruption | null }> {
    const state = this.liveCall(callId);
    message = (await this.clearCaller(state, purpose)) + message;

    const interruption = await this.speak(state, message);
    state.conversationHistory.push({ speaker: 'claude', message });
    return { interruption };
  }

  async endCall(callId: string, message: string): Promise<{ durationSeconds: number }> {
    const state = this.activeCalls.get(callId);
    if (!state) throw new Error(`No active call: ${callId}`);

    try {
      if (!state.hungUp) {
        // Goodbyes are not interruptible: hanging up mid-sentence feels broken
        await this.speak(state, message, false);
        state.inbox.cancelWait();

        // Wait for audio to finish playing before hanging up (prevent cutoff)
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } finally {
      // Hang up even if the goodbye failed: an open line costs money
      if (!state.hungUp && state.callControlId) {
        await this.config.providers.phone.hangup(state.callControlId).catch((error) =>
          console.error(`[${callId}] Hang-up failed:`, error)
        );
      }

      // Close sessions and clean up mappings
      this.finishCall(state);
      this.activeCalls.delete(callId);
    }

    const durationSeconds = Math.round((Date.now() - state.startTime) / 1000);

    return { durationSeconds };
  }

  private async waitForConnection(callId: string, timeout: number): Promise<void> {
    const startTime = Date.now();
    while (Date.now() - startTime < timeout) {
      const state = this.activeCalls.get(callId);
      if (state?.hungUp) throw new Error(state.failure || 'The call was not answered, or was hung up');
      // Wait for WebSocket AND streaming to be ready:
      // - Twilio: streamSid is set from "start" WebSocket event
      // - Telnyx: streamingReady is set from "streaming.started" webhook
      const wsReady = state?.ws && state.ws.readyState === WebSocket.OPEN;
      const streamReady = state?.streamSid || state?.streamingReady;
      if (wsReady && streamReady) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('The call was not answered in time');
  }

  /**
   * Pre-generate TTS audio (can run in parallel with connection setup)
   * Returns mu-law encoded audio ready to send to Twilio
   */
  private async generateTTSAudio(text: string): Promise<Buffer> {
    console.error(`[TTS] Generating audio for: ${text.substring(0, 50)}...`);
    const tts = this.config.providers.tts;
    const pcmData = await tts.synthesize(text);
    const resampledPcm = this.resample24kTo8k(pcmData);
    const muLawData = this.pcmToMuLaw(resampledPcm);
    console.error(`[TTS] Audio generated: ${muLawData.length} bytes`);
    return muLawData;
  }

  /**
   * Send a single audio chunk to the phone via WebSocket
   */
  private sendMediaChunk(state: CallState, audioData: Buffer): void {
    if (state.ws?.readyState !== WebSocket.OPEN) return;
    const message: Record<string, unknown> = {
      event: 'media',
      media: { payload: audioData.toString('base64') },
    };
    if (state.streamSid) {
      message.streamSid = state.streamSid;
    }
    state.ws.send(JSON.stringify(message));
  }

  /**
   * Tell the phone provider to drop any audio it has buffered (Twilio and
   * Telnyx both support a "clear" frame on bidirectional streams).
   */
  private sendClear(state: CallState): void {
    if (state.ws?.readyState !== WebSocket.OPEN) return;
    const message: Record<string, unknown> = { event: 'clear' };
    if (state.streamSid) {
      message.streamSid = state.streamSid;
    }
    state.ws.send(JSON.stringify(message));
  }

  /** Text Claude is saying now, or said a moment ago (for the echo filter) */
  private overlappingPlaybackText(state: CallState): string | null {
    if (state.playback) return state.playback.text;
    const echoWindowMs = ECHO_WINDOW_MS + (state.sttSession?.speechStartLagMs ?? 0);
    if (state.lastPlayback && Date.now() - state.lastPlayback.endedAt < echoWindowMs) {
      return state.lastPlayback.text;
    }
    return null;
  }

  private beginPlayback(
    state: CallState,
    text: string,
    interruptible: boolean,
    totalMs: number | null
  ): PlaybackState {
    const playback: PlaybackState = {
      text,
      interruptible,
      aborted: false,
      msSent: 0,
      totalMs,
      firstChunkAt: null,
    };
    state.playback = playback;
    if (interruptible) {
      state.bargeIn.arm(() => this.interruptPlayback(state, playback));
    }
    return playback;
  }

  private interruptPlayback(state: CallState, playback: PlaybackState): void {
    if (playback.aborted || state.playback !== playback) return;
    playback.aborted = true;
    this.sendClear(state);
    console.error(`[${state.callId}] Barge-in: caller interrupted after ${(playback.msSent / 1000).toFixed(1)}s`);
  }

  /** Finish a playback; returns what the caller heard if they cut it off */
  private endPlayback(state: CallState, playback: PlaybackState): Interruption | null {
    state.bargeIn.disarm();
    if (state.playback === playback) state.playback = null;
    state.lastPlayback = { text: playback.text, endedAt: Date.now() };
    if (!playback.aborted) return null;
    // Audio is paced in real time, so wall-clock since the first chunk is the
    // best estimate of what actually reached the caller's ear.
    const playedMs = playback.firstChunkAt
      ? Math.min(playback.msSent, Date.now() - playback.firstChunkAt)
      : 0;
    return {
      heardText: estimateHeardText(playback.text, playedMs, playback.totalMs, this.config.bargeIn.wordsPerSecond),
      playedSeconds: playedMs / 1000,
    };
  }

  /** Send one 20ms chunk as part of a playback; false once interrupted */
  private async playChunk(state: CallState, playback: PlaybackState, chunk: Buffer): Promise<boolean> {
    if (playback.aborted || state.hungUp) return false;
    this.sendMediaChunk(state, chunk);
    if (playback.firstChunkAt === null) playback.firstChunkAt = Date.now();
    playback.msSent += chunk.length / 8;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return !playback.aborted;
  }

  private async sendPreGeneratedAudio(
    state: CallState,
    text: string,
    muLawData: Buffer
  ): Promise<Interruption | null> {
    console.error(`[${state.callId}] Sending pre-generated audio...`);
    const playback = this.beginPlayback(state, text, true, muLawData.length / 8);
    let interruption: Interruption | null = null;
    try {
      const chunkSize = 160;  // 20ms at 8kHz
      for (let i = 0; i < muLawData.length; i += chunkSize) {
        if (!(await this.playChunk(state, playback, muLawData.subarray(i, i + chunkSize)))) break;
      }
      if (!playback.aborted) {
        // Small delay to ensure audio finishes playing before listening
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    } finally {
      interruption = this.endPlayback(state, playback);
    }
    console.error(`[${state.callId}] Audio ${interruption ? 'interrupted' : 'sent'}`);
    return interruption;
  }

  private async speakAndListen(
    state: CallState,
    text: string
  ): Promise<{ response: string; interruption: Interruption | null }> {
    const interruption = await this.speak(state, text);
    const response = await this.listen(state);
    return { response, interruption };
  }

  private async speak(state: CallState, text: string, interruptible = true): Promise<Interruption | null> {
    console.error(`[${state.callId}] Speaking: ${text.substring(0, 50)}...`);

    const tts = this.config.providers.tts;
    let interruption: Interruption | null = null;

    // Use streaming if available for lower latency
    if (tts.synthesizeStream) {
      const playback = this.beginPlayback(state, text, interruptible, null);
      try {
        await this.speakStreaming(state, playback, tts.synthesizeStream.bind(tts));
      } finally {
        interruption = this.endPlayback(state, playback);
      }
    } else {
      const pcmData = await tts.synthesize(text);
      interruption = await this.sendAudio(state, text, pcmData, interruptible);
    }

    if (!interruption) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    console.error(`[${state.callId}] Speaking ${interruption ? 'interrupted' : 'done'}`);
    return interruption;
  }

  private async speakStreaming(
    state: CallState,
    playback: PlaybackState,
    synthesizeStream: (text: string) => AsyncGenerator<Buffer>
  ): Promise<void> {
    const text = playback.text;
    let pendingPcm = Buffer.alloc(0);
    let pendingMuLaw = Buffer.alloc(0);
    const OUTPUT_CHUNK_SIZE = 160; // 20ms at 8kHz
    const SAMPLES_PER_RESAMPLE = 6; // 6 bytes (3 samples) at 24kHz -> 1 sample at 8kHz

    // Jitter buffer: accumulate audio before starting playback to smooth out
    // timing variations from network latency and burst delivery patterns
    const JITTER_BUFFER_MS = 100; // Buffer 100ms of audio before starting
    // 8000 samples/sec ÷ 1000 ms/sec = 8 samples per ms; mu-law is 1 byte per sample
    const JITTER_BUFFER_SIZE = (8000 / 1000) * JITTER_BUFFER_MS; // 800 bytes at 8kHz mu-law
    let playbackStarted = false;

    // Helper to drain and send buffered mu-law audio in chunks
    const drainBuffer = async () => {
      while (pendingMuLaw.length >= OUTPUT_CHUNK_SIZE) {
        const chunk = pendingMuLaw.subarray(0, OUTPUT_CHUNK_SIZE);
        pendingMuLaw = pendingMuLaw.subarray(OUTPUT_CHUNK_SIZE);
        if (!(await this.playChunk(state, playback, chunk))) return;
      }
    };

    for await (const chunk of synthesizeStream(text)) {
      // Caller cut in: leaving the loop also stops the TTS download
      if (playback.aborted || state.hungUp) break;
      pendingPcm = Buffer.concat([pendingPcm, chunk]);

      const completeUnits = Math.floor(pendingPcm.length / SAMPLES_PER_RESAMPLE);
      if (completeUnits > 0) {
        const bytesToProcess = completeUnits * SAMPLES_PER_RESAMPLE;
        const toProcess = pendingPcm.subarray(0, bytesToProcess);
        pendingPcm = pendingPcm.subarray(bytesToProcess);

        const resampled = this.resample24kTo8k(toProcess);
        const muLaw = this.pcmToMuLaw(resampled);
        pendingMuLaw = Buffer.concat([pendingMuLaw, muLaw]);

        // Wait for jitter buffer to fill before starting playback
        if (!playbackStarted && pendingMuLaw.length < JITTER_BUFFER_SIZE) {
          continue;
        }
        playbackStarted = true;

        await drainBuffer();
      }
    }

    if (playback.aborted || state.hungUp) return;

    // Send remaining audio (including any buffered audio for short messages)
    await drainBuffer();

    // Send any final partial chunk
    if (pendingMuLaw.length > 0 && !playback.aborted) {
      await this.playChunk(state, playback, pendingMuLaw);
    }
  }

  private async sendAudio(
    state: CallState,
    text: string,
    pcmData: Buffer,
    interruptible: boolean
  ): Promise<Interruption | null> {
    const resampledPcm = this.resample24kTo8k(pcmData);
    const muLawData = this.pcmToMuLaw(resampledPcm);

    const playback = this.beginPlayback(state, text, interruptible, muLawData.length / 8);
    let interruption: Interruption | null = null;
    try {
      const chunkSize = 160;
      for (let i = 0; i < muLawData.length; i += chunkSize) {
        if (!(await this.playChunk(state, playback, muLawData.subarray(i, i + chunkSize)))) break;
      }
    } finally {
      interruption = this.endPlayback(state, playback);
    }
    return interruption;
  }

  private async listen(state: CallState): Promise<string> {
    console.error(`[${state.callId}] Listening...`);

    if (!state.sttSession) {
      throw new Error('STT session not available');
    }

    // Race between getting a transcript and detecting hangup. The inbox also
    // returns anything said while Claude was speaking or thinking.
    let transcript: string;
    try {
      transcript = await Promise.race([
        state.inbox.waitForUtterance(this.config.transcriptTimeoutMs),
        this.waitForHangup(state),
      ]);
    } catch (error) {
      state.inbox.cancelWait();
      throw error;
    }

    if (state.hungUp) {
      throw new Error(state.failure || 'Call was hung up by user');
    }

    console.error(`[${state.callId}] User said: ${transcript}`);
    return transcript;
  }

  /**
   * Returns a promise that rejects when the call is hung up.
   * Used to race against transcript waiting.
   */
  private waitForHangup(state: CallState): Promise<never> {
    return new Promise((_, reject) => {
      const checkInterval = setInterval(() => {
        if (state.hungUp) {
          clearInterval(checkInterval);
          reject(new Error(state.failure || 'Call was hung up by user'));
        }
      }, 100);  // Check every 100ms

      // Clean up interval after transcript timeout to avoid memory leaks
      setTimeout(() => {
        clearInterval(checkInterval);
      }, this.config.transcriptTimeoutMs + 1000);
    });
  }

  private resample24kTo8k(pcmData: Buffer): Buffer {
    const inputSamples = pcmData.length / 2;
    const outputSamples = Math.floor(inputSamples / 3);
    const output = Buffer.alloc(outputSamples * 2);

    for (let i = 0; i < outputSamples; i++) {
      // Use linear interpolation instead of point-sampling to reduce artifacts
      // For each output sample, average the 3 surrounding input samples
      // This acts as a simple anti-aliasing low-pass filter
      const baseIdx = i * 3;
      const s0 = pcmData.readInt16LE(baseIdx * 2);
      const s1 = baseIdx + 1 < inputSamples ? pcmData.readInt16LE((baseIdx + 1) * 2) : s0;
      const s2 = baseIdx + 2 < inputSamples ? pcmData.readInt16LE((baseIdx + 2) * 2) : s1;
      const interpolated = Math.round((s0 + s1 + s2) / 3);
      output.writeInt16LE(interpolated, i * 2);
    }

    return output;
  }

  private pcmToMuLaw(pcmData: Buffer): Buffer {
    const muLawData = Buffer.alloc(Math.floor(pcmData.length / 2));
    for (let i = 0; i < muLawData.length; i++) {
      const pcm = pcmData.readInt16LE(i * 2);
      muLawData[i] = this.pcmToMuLawSample(pcm);
    }
    return muLawData;
  }

  private pcmToMuLawSample(pcm: number): number {
    const BIAS = 0x84;
    const CLIP = 32635;
    let sign = (pcm >> 8) & 0x80;
    if (sign) pcm = -pcm;
    if (pcm > CLIP) pcm = CLIP;
    pcm += BIAS;
    let exponent = 7;
    for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; exponent--) {
      expMask >>= 1;
    }
    const mantissa = (pcm >> (exponent + 3)) & 0x0f;
    return (~(sign | (exponent << 4) | mantissa)) & 0xff;
  }

  getHttpServer() {
    return this.httpServer;
  }

  private _shutdownPromise: Promise<void> | null = null;

  shutdown(): Promise<void> {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._shutdownPromise = this._doShutdown();
    return this._shutdownPromise;
  }

  private async _doShutdown(): Promise<void> {

    // End active calls with 5s timeout
    const endPromises = Array.from(this.activeCalls.keys()).map(callId =>
      this.endCall(callId, 'Goodbye!').catch(err =>
        console.error(`[shutdown] Failed to end ${callId}:`, err)
      )
    );
    const timeout = new Promise<void>(resolve => setTimeout(resolve, 5000));
    await Promise.race([Promise.allSettled(endPromises), timeout]);

    // Terminate all WebSocket clients
    this.wss?.clients.forEach(ws => ws.terminate());
    this.wss?.close();

    // Close HTTP server
    await new Promise<void>(resolve => {
      if (this.httpServer) {
        this.httpServer.close(() => resolve());
      } else {
        resolve();
      }
    });
  }
}
