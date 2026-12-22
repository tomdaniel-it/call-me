#!/usr/bin/env bash
# Entry point for the Claude Code PreToolUse hooks in .claude/settings.json.
# Fails CLOSED: if bun is missing, the tool call is blocked with an explanation.
if ! command -v bun >/dev/null 2>&1; then
  echo "This repo's secret guardrails need bun (brew install oven-sh/bun/bun)." >&2
  exit 2
fi
exec bun "$(dirname "$0")/claude-guard.ts" "$@"
