#!/usr/bin/env bun
/**
 * Owner's setup for the caller check. Run it yourself, in a terminal:
 *   bun run security setup            voice model + authenticator app
 *   bun run security status           what is set up
 *   bun run security remove <label>   delete a voiceprint
 *
 * The authenticator key is shown in a dialog on macOS, not in the terminal:
 * terminal output can end up in a Claude conversation.
 */
import { existsSync } from 'fs';
import { createInterface } from 'readline/promises';
import { SecurityStore } from './security-store.js';
import { matchingStep, newTotpKey } from './totp.js';
import { downloadModel, modelPath } from './voice-id.js';

const store = new SecurityStore();
const [command = 'status', argument] = process.argv.slice(2);

/** A macOS text dialog; the script goes in through stdin, so nothing shows up in the process list */
async function dialog(text: string, prefilled: string): Promise<string | null> {
  const quote = (s: string) => `"${s.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`;
  const script =
    `text returned of (display dialog ${quote(text)} default answer ${quote(prefilled)} ` +
    `with title "CallMe" buttons {"Cancel", "OK"} default button "OK" cancel button "Cancel")`;
  const child = Bun.spawn(['osascript', '-'], { stdin: new Blob([script]), stdout: 'pipe', stderr: 'ignore' });
  const answer = (await new Response(child.stdout).text()).trim();
  return (await child.exited) === 0 ? answer : null;
}

async function terminal(text: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${text}\n> `);
  rl.close();
  return answer.trim();
}

async function setUpAuthenticator(): Promise<void> {
  if (store.hasTotp() && argument !== '--replace') {
    console.log('Authenticator: already set up (add --replace to start over with a new key)');
    return;
  }
  const base32 = newTotpKey();
  const grouped = base32.match(/.{4}/g)!.join(' ');
  const steps =
    'In Google Authenticator: tap +, then "Enter a setup key".\n' +
    'Account: CallMe. Type of key: Time based. Key:';
  const askCode = 'Now enter the 6-digit code the app shows for CallMe:';

  const mac = process.platform === 'darwin';
  if (mac) {
    console.log('Authenticator: follow the dialog on your screen...');
    if ((await dialog(`${steps}\n\n${grouped}\n\n(or copy it from the field below)`, base32)) === null) return console.log('Authenticator: cancelled, nothing changed');
  } else {
    console.log(`${steps} ${grouped}`);
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const text = attempt === 0 ? askCode : `That code is not right. ${askCode}`;
    const code = mac ? await dialog(text, '') : await terminal(text);
    if (code === null) break;
    if (matchingStep(base32, code.replace(/\s/g, ''), Date.now()) !== null) {
      store.saveTotp(base32);
      console.log('Authenticator: set up');
      return;
    }
  }
  console.log('Authenticator: not set up, nothing changed');
}

async function main(): Promise<void> {
  if (command === 'setup') {
    if (existsSync(modelPath(store.dir))) {
      console.log('Voice model: already installed');
    } else {
      console.log('Voice model: downloading (about 30 MB)...');
      await downloadModel(store.dir);
      console.log('Voice model: installed');
    }
    await setUpAuthenticator();
    console.log('\nNext: ask Claude to "record my voice for handset" and answer the call.');
  } else if (command === 'status') {
    const prints = store.voiceprints();
    console.log(`Folder:        ${store.dir}`);
    console.log(`Voice model:   ${existsSync(modelPath(store.dir)) ? 'installed' : 'not installed'}`);
    console.log(`Authenticator: ${store.hasTotp() ? 'set up' : 'not set up'}`);
    console.log(`Voiceprints:   ${prints.length ? prints.map((p) => `${p.label} (${p.seconds}s, ${p.createdAt.slice(0, 10)})`).join(', ') : 'none'}`);
    console.log(`Caller check:  ${store.isSetUp() ? 'active' : 'inactive until something is set up'}`);
  } else if (command === 'remove' && argument) {
    console.log(store.removeVoiceprint(argument.toLowerCase()) ? `Removed "${argument}"` : `No voiceprint called "${argument}"`);
  } else {
    console.log('Usage: bun run security setup [--replace] | status | remove <label>');
    process.exitCode = 1;
  }
}

await main();
