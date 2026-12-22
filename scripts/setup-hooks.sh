#!/usr/bin/env bash
# Point git at the repo's hooks (.githooks). Safe to run any number of times.
# Claude Code runs this on every session start (see .claude/settings.json).
ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
cd "$ROOT" || exit 0
chmod +x .githooks/* scripts/*.sh 2>/dev/null
# The pre-push hook skips commits that already exist upstream (they are public
# there), so make sure the upstream remote is known.
if ! git remote get-url upstream >/dev/null 2>&1; then
  git remote add upstream https://github.com/ZeframLou/call-me.git 2>/dev/null &&
    echo "Added remote 'upstream' (ZeframLou/call-me)."
fi
current=$(git config --local --get core.hooksPath || true)
if [ "$current" != ".githooks" ]; then
  git config --local core.hooksPath .githooks
  echo "Secret guardrails: git hooks installed (core.hooksPath=.githooks)."
else
  echo "Secret guardrails: git hooks active."
fi
