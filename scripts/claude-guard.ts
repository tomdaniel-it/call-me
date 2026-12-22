/**
 * Claude Code PreToolUse guard for this public repository.
 *
 *   claude-guard.sh bash   - checks Bash tool commands
 *   claude-guard.sh write  - checks Write / Edit / MultiEdit / NotebookEdit
 *
 * Denies: skipping git hooks, force-adding ignored files, changing
 * core.hooksPath, and writing secrets or credential files into tracked
 * (non-gitignored) files. Asks the owner first before anyone edits the
 * guardrails themselves.
 *
 * Reads the hook payload as JSON on stdin; answers with hookSpecificOutput.
 */
import { spawnSync } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';

type Decision = 'allow' | 'deny' | 'ask';

function answer(decision: Decision, reason: string): never {
  if (decision !== 'allow') {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: decision,
          permissionDecisionReason: reason,
        },
      })
    );
  }
  process.exit(0);
}

const mode = process.argv[2];
const raw = await Bun.stdin.text();
let payload: any = {};
try {
  payload = JSON.parse(raw || '{}');
} catch {
  answer('deny', 'Guardrail could not read the tool call; refusing to be safe.');
}
const input = payload.tool_input ?? {};
const root = (process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd()) as string;

// Files that make up the guardrails: editing them needs the owner's OK
const PROTECTED = [
  /^\.githooks\//,
  /^scripts\/secret-/,
  /^scripts\/claude-guard\./,
  /^scripts\/setup-hooks\.sh$/,
  /^\.secretsallow$/,
  /^\.gitignore$/,
  /^\.claude\/settings\.json$/,
  /^\.github\/workflows\//,
];

function rel(p: string): string | null {
  const abs = isAbsolute(p) ? p : resolve(root, p);
  const r = relative(root, abs);
  return r.startsWith('..') || isAbsolute(r) ? null : r.split('\\').join('/');
}

function isGitIgnored(r: string): boolean {
  const res = spawnSync('git', ['check-ignore', '-q', '--', r], { cwd: root });
  return res.status === 0;
}

function scan(r: string, content: string): { ok: boolean; report: string } {
  const res = spawnSync('bash', [`${root}/scripts/secret-scan.sh`, '--stdin', r], {
    cwd: root,
    input: content,
    encoding: 'utf8',
  });
  if (res.status === 2 || res.error) {
    return { ok: false, report: `secret scanner failed to run: ${res.stderr || res.error}` };
  }
  return { ok: res.status === 0, report: (res.stderr || '').split('\n\nsecret-scan:')[0].trim() };
}

// ---------------------------------------------------------------------------
if (mode === 'bash') {
  const cmd: string = String(input.command ?? '');
  // Look at each git invocation separately (split on ; && || | and newlines)
  const parts = cmd.split(/;|&&|\|\||\||\n/).map((s) => s.trim());

  for (const part of parts) {
    if (!/(^|\s|\/)git(\s|$)/.test(part)) continue;

    if (/--no-verify\b/.test(part)) {
      answer('deny', 'Skipping git hooks (--no-verify) is not allowed in this public repo: the hooks block secrets from being committed or pushed.');
    }
    if (/\bgit\b(\s+-[cC]\s+\S+)*\s+commit\b/.test(part) && /\s-[a-zA-Z]*n[a-zA-Z]*(\s|$)/.test(part.replace(/(["']).*?\1/g, ''))) {
      answer('deny', '`git commit -n` skips the secret-scanning hooks and is not allowed in this repo.');
    }
    if (/core\.hookspath/i.test(part) && !/core\.hookspath\s+\.githooks\s*$/i.test(part)) {
      answer('deny', 'Changing core.hooksPath would disable the secret-scanning hooks. Run scripts/setup-hooks.sh instead.');
    }
    if (/\bgit\b.*\badd\b/.test(part) && /(\s-f\b|\s--force\b|\s-[a-zA-Z]*f[a-zA-Z]*\b)/.test(part)) {
      answer('deny', 'Force-adding (git add -f) can commit gitignored secret files. Not allowed in this repo.');
    }
    if (/\bgit\b.*\b(update-index)\b.*--(assume-unchanged|skip-worktree)/.test(part)) {
      answer('ask', 'This hides file changes from git; confirm it is not used to sneak a secret past the hooks.');
    }
  }

  // Deleting or moving guardrail files from the shell
  if (/\b(rm|mv|unlink|truncate|chmod)\b/.test(cmd) &&
      /(\.githooks|secret-scan|secret-patterns|secret-forbidden|\.secretsallow|claude-guard|setup-hooks|\.claude\/settings\.json)/.test(cmd)) {
    answer('ask', 'This command touches the secret guardrails. The repo owner must approve changes to them.');
  }
  answer('allow', '');
}

if (mode === 'write') {
  const filePath: string = String(input.file_path ?? input.notebook_path ?? '');
  const r = filePath ? rel(filePath) : null;
  if (!r) answer('allow', ''); // outside this repo: not our concern

  if (PROTECTED.some((re) => re.test(r!))) {
    answer('ask', `${r} is part of the secret guardrails; the repo owner must approve changes to it.`);
  }

  const ignored = isGitIgnored(r!);

  // Collect the text being written
  const pieces: string[] = [];
  if (typeof input.content === 'string') pieces.push(input.content);
  if (typeof input.new_string === 'string') pieces.push(input.new_string);
  if (typeof input.new_source === 'string') pieces.push(input.new_source);
  if (Array.isArray(input.edits)) for (const e of input.edits) if (typeof e?.new_string === 'string') pieces.push(e.new_string);
  const content = pieces.join('\n');

  if (ignored) answer('allow', ''); // e.g. .env: local only, never committed

  const { ok, report } = scan(r!, content);
  if (!ok) {
    answer(
      'deny',
      `Blocked: this would put a secret, a real phone number or a credential file into ${r}, ` +
        `which is tracked in a PUBLIC repo.\n${report}\n` +
        `Keep secrets in ~/.claude/settings.json (env) or a gitignored .env file, and use placeholders in tracked files.`
    );
  }
  answer('allow', '');
}

answer('allow', '');
