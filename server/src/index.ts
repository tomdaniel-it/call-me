#!/usr/bin/env bun

/**
 * CallMe MCP Server
 *
 * A stdio-based MCP server that lets Claude call you on the phone.
 * Opens an ngrok tunnel for phone provider webhooks, only while a call is on.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CallManager, loadServerConfig } from './phone-call.js';
import { describeInterruption } from './turn-taking.js';
import { startNgrok, stopNgrok } from './ngrok.js';
import { CallTunnel } from './call-tunnel.js';
import { ensureKokoroRunning } from './providers/tts-kokoro.js';
import { loadProviderConfig } from './providers/index.js';
import { CallerCheck, PURPOSES, loadCallerCheckSettings, parsePurpose } from './caller-check.js';
import { SecurityStore } from './security-store.js';
import { SherpaVoiceModel } from './voice-id.js';
import { PURPOSE_HELP, STEP_UP_HELP, describeClearance, enrollVoiceTool, parseLabel } from './caller-check-tools.js';

async function main() {
  // Get port for HTTP server (default 0 = ephemeral, OS picks free port)
  const port = parseInt(process.env.CALLME_PORT || '0', 10);

  // Auto-setup Kokoro Docker container if needed (before config validation)
  const providerConfig = loadProviderConfig();
  if (providerConfig.ttsProvider === 'kokoro' && !providerConfig.kokoroUrl) {
    try {
      const kokoroBaseUrl = await ensureKokoroRunning();
      process.env.CALLME_KOKORO_URL = `${kokoroBaseUrl}/v1`;
    } catch (error) {
      console.error('Kokoro setup failed:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  }

  // Load server config (validates env vars, no network needed)
  let serverConfig;
  try {
    serverConfig = loadServerConfig('');
    if (!process.env.CALLME_NGROK_AUTHTOKEN) {
      throw new Error('Missing CALLME_NGROK_AUTHTOKEN (https://dashboard.ngrok.com/get-started/your-authtoken)');
    }
  } catch (error) {
    console.error('Configuration error:', error instanceof Error ? error.message : error);
    process.exit(1);
  }

  // Who answered the phone? Inactive until a voiceprint or authenticator is set up
  const securityStore = new SecurityStore();
  serverConfig.callerCheck = new CallerCheck(
    securityStore, new SherpaVoiceModel(securityStore.dir), loadCallerCheckSettings()
  );

  // Create call manager and bind HTTP server FIRST (before ngrok)
  const callManager = new CallManager(serverConfig);
  let actualPort: number;
  try {
    actualPort = await callManager.startServer();
  } catch (error) {
    console.error('Failed to start HTTP server:', error instanceof Error ? error.message : error);
    process.exit(1);
  }

  // The tunnel opens when a call starts and closes after it ends
  const tunnel = new CallTunnel(
    () => startNgrok(actualPort, (newUrl) => {
      console.error(`[ngrok] Updating public URL to: ${newUrl}`);
      tunnel.urlChanged(newUrl);
      callManager.setPublicUrl(newUrl);
    }),
    stopNgrok
  );
  serverConfig.tunnel = tunnel;

  // Create stdio MCP server
  const mcpServer = new Server(
    { name: 'callme', version: '3.0.0' },
    { capabilities: { tools: {} } }
  );

  // List available tools
  mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: 'initiate_call',
          description: 'Start a phone call with the user. Use when you need voice input, want to report completed work, or need real-time discussion.',
          inputSchema: {
            type: 'object',
            properties: {
              message: {
                type: 'string',
                description: 'What you want to say to the user. Be natural and conversational.',
              },
              purpose: { type: 'string', enum: [...PURPOSES], description: PURPOSE_HELP },
            },
            required: ['message'],
          },
        },
        {
          name: 'continue_call',
          description: 'Continue an active call with a follow-up message. The user can interrupt you mid-sentence; if they do, the result says so and includes what they said.',
          inputSchema: {
            type: 'object',
            properties: {
              call_id: { type: 'string', description: 'The call ID from initiate_call' },
              message: { type: 'string', description: 'Your follow-up message' },
              purpose: { type: 'string', enum: [...PURPOSES], description: STEP_UP_HELP },
            },
            required: ['call_id', 'message'],
          },
        },
        {
          name: 'speak_to_user',
          description: 'Speak a message on an active call without waiting for a response. Use this to acknowledge requests or provide status updates before starting time-consuming operations.',
          inputSchema: {
            type: 'object',
            properties: {
              call_id: { type: 'string', description: 'The call ID from initiate_call' },
              message: { type: 'string', description: 'What to say to the user' },
              purpose: { type: 'string', enum: [...PURPOSES], description: STEP_UP_HELP },
            },
            required: ['call_id', 'message'],
          },
        },
        {
          name: 'end_call',
          description: 'End an active call with a closing message.',
          inputSchema: {
            type: 'object',
            properties: {
              call_id: { type: 'string', description: 'The call ID from initiate_call' },
              message: { type: 'string', description: 'Your closing message (say goodbye!)' },
            },
            required: ['call_id', 'message'],
          },
        },
        enrollVoiceTool,
      ],
    };
  });

  // Handle tool calls
  mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      if (request.params.name === 'initiate_call') {
        const { message, purpose } = request.params.arguments as { message: string; purpose?: string };
        const result = await callManager.initiateCall(message, parsePurpose(purpose));

        return {
          content: [{
            type: 'text',
            text: `Call initiated successfully.\n\nCall ID: ${result.callId}\n\nUser's response:\n${result.response}${describeInterruption(result.interruption)}${describeClearance(callManager.clearance(result.callId))}\n\nUse continue_call to ask follow-ups or end_call to hang up.`,
          }],
        };
      }

      if (request.params.name === 'continue_call') {
        const { call_id, message, purpose } = request.params.arguments as { call_id: string; message: string; purpose?: string };
        const { response, interruption } = await callManager.continueCall(call_id, message, purpose ? parsePurpose(purpose) : undefined);

        return {
          content: [{ type: 'text', text: `User's response:\n${response}${describeInterruption(interruption)}${describeClearance(callManager.clearance(call_id))}` }],
        };
      }

      if (request.params.name === 'speak_to_user') {
        const { call_id, message, purpose } = request.params.arguments as { call_id: string; message: string; purpose?: string };
        const { interruption } = await callManager.speakOnly(call_id, message, purpose ? parsePurpose(purpose) : undefined);

        return {
          content: [{
            type: 'text',
            text: interruption
              ? `The user interrupted this message after about ${interruption.playedSeconds.toFixed(1)}s ` +
                `(they heard roughly "${interruption.heardText}..."). Their words will be returned by your next ` +
                `continue_call; consider calling continue_call now to hear them.`
              : `Message spoken: "${message}"`,
          }],
        };
      }

      if (request.params.name === 'end_call') {
        const { call_id, message } = request.params.arguments as { call_id: string; message: string };
        const { durationSeconds } = await callManager.endCall(call_id, message);

        return {
          content: [{ type: 'text', text: `Call ended. Duration: ${durationSeconds}s` }],
        };
      }

      if (request.params.name === 'enroll_voice') {
        const label = parseLabel((request.params.arguments as { label?: unknown } | undefined)?.label);
        const { seconds, consistency } = await callManager.enrollVoice(label);

        return {
          content: [{
            type: 'text',
            text: `Voiceprint "${label}" saved from ${Math.round(seconds)}s of speech (consistency ${consistency.toFixed(2)}).`,
          }],
        };
      }

      throw new Error(`Unknown tool: ${request.params.name}`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        content: [{ type: 'text', text: `Error: ${errorMessage}` }],
        isError: true,
      };
    }
  });

  // Connect MCP server via stdio
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  console.error('');
  console.error('CallMe MCP server ready');
  console.error(`Phone: ${serverConfig.phoneNumber} -> ${serverConfig.userPhoneNumber}`);
  console.error(`Providers: phone=${serverConfig.providers.phone.name}, tts=${serverConfig.providers.tts.name}, stt=${serverConfig.providers.stt.name}`);
  console.error('');

  // Idempotent graceful shutdown
  let shutdownPromise: Promise<void> | null = null;
  const shutdownOnce = (reason: string, exitCode = 0): Promise<void> => {
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        console.error(`\nShutting down (${reason})...`);
        await callManager.shutdown();
        await tunnel.shutdown();
        process.exit(exitCode);
      })();
    }
    return shutdownPromise;
  };

  process.on('SIGINT', () => shutdownOnce('SIGINT'));
  process.on('SIGTERM', () => shutdownOnce('SIGTERM'));
  process.on('SIGHUP', () => shutdownOnce('SIGHUP'));
  process.stdin.on('close', () => shutdownOnce('stdin closed'));
  process.stdin.on('end', () => shutdownOnce('stdin ended'));
  process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err);
    shutdownOnce('uncaughtException', 1);
  });
  process.on('unhandledRejection', (err) => {
    console.error('Unhandled rejection:', err);
    shutdownOnce('unhandledRejection', 1);
  });
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
