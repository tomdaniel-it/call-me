#!/usr/bin/env bash
# Helper for syncing this fork with ZeframLou/call-me. See docs/fork/SYNC.md.
#
#   scripts/sync-upstream.sh --check    what's new upstream, and which files both sides changed
#   scripts/sync-upstream.sh --merge    merge upstream/main into a new sync/upstream-<date> branch
#   scripts/sync-upstream.sh --verify   run every automated check (secrets, guardrails, tests, types)
set -u
ROOT=$(git rev-parse --show-toplevel) || exit 1
cd "$ROOT" || exit 1
UPSTREAM_URL=https://github.com/ZeframLou/call-me.git

ensure_upstream() {
  git remote get-url upstream >/dev/null 2>&1 || git remote add upstream "$UPSTREAM_URL"
  git fetch --quiet --tags upstream || { echo "Could not fetch upstream." >&2; exit 1; }
}

version_of() { git show "$1:.claude-plugin/plugin.json" 2>/dev/null | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' | head -1; }

# Which fork change pages mention a file
pages_for() {
  grep -l -F -- "$1" docs/fork/changes/[0-9]*.md 2>/dev/null | sed 's#docs/fork/changes/##' | tr '\n' ' '
}

check() {
  ensure_upstream
  local new base
  new=$(git rev-list --count HEAD..upstream/main)
  echo "Fork version:      $(version_of HEAD)"
  echo "Upstream version:  $(version_of upstream/main)"
  echo "New upstream commits not in this branch: $new"
  [ "$new" -gt 0 ] || { echo "Up to date."; return 0; }
  echo
  git log --format='  %h %ad %s' --date=short HEAD..upstream/main
  base=$(git merge-base HEAD upstream/main)
  echo
  echo "Files changed by BOTH upstream and this fork (conflict risk, retest):"
  comm -12 <(git diff --name-only "$base" HEAD | sort) <(git diff --name-only "$base" upstream/main | sort) |
    while IFS= read -r f; do echo "  $f   -> $(pages_for "$f")"; done
  echo
  echo "Files changed only upstream:"
  comm -13 <(git diff --name-only "$base" HEAD | sort) <(git diff --name-only "$base" upstream/main | sort) | sed 's/^/  /'
}

merge() {
  ensure_upstream
  [ -z "$(git status --porcelain)" ] || { echo "Working tree not clean; commit or stash first." >&2; exit 1; }
  local branch="sync/upstream-$(date +%Y%m%d)" short
  short=$(git rev-parse --short upstream/main)
  git checkout -q main && git checkout -q -b "$branch" || exit 1
  echo "On $branch. Merging upstream/main ($short)..."
  if git merge --no-ff --no-edit -m "sync: merge upstream $short ($(version_of upstream/main))" upstream/main; then
    echo
    echo "Merged without conflicts. Next: bump versions if upstream's changed (<upstream>-fork.1),"
    echo "then run: bash scripts/sync-upstream.sh --verify"
  else
    echo
    echo "Conflicts in:"
    git diff --name-only --diff-filter=U | while IFS= read -r f; do echo "  $f   -> $(pages_for "$f")"; done
    echo
    echo "Resolve them using each change page's 'How it works' section (docs/fork/changes/),"
    echo "then: git add <files> && git commit, then: bash scripts/sync-upstream.sh --verify"
    exit 3
  fi
}

verify() {
  local fail=0
  step() { echo; echo "== $1"; }
  step "Secret scan (all tracked files)";  bash scripts/secret-scan.sh --all || fail=1
  step "Guardrail tests";                  bash scripts/test-guardrails.sh || fail=1
  step "Server tests";                     (cd server && bun install --silent && bun test) || fail=1
  step "Typecheck"
  (cd server && bunx -p typescript tsc --noEmit --target es2022 --module esnext --moduleResolution bundler \
    --strict --skipLibCheck --types bun-types src/index.ts) || fail=1
  step "Barge-in invariant: listening goes through the transcript inbox"
  if grep -n "waitForTranscript" server/src/phone-call.ts; then echo "FAIL: phone-call.ts calls waitForTranscript directly"; fail=1; else echo "ok"; fi
  echo
  if [ "$fail" -eq 0 ]; then
    echo "All automated checks passed. Now do the manual 'Retest after upstream sync' items in docs/fork/changes/."
  else
    echo "Some checks FAILED. Fix them before merging to main."
  fi
  return $fail
}

case "${1:-}" in
  --check) check ;;
  --merge) merge ;;
  --verify) verify ;;
  *) sed -n '2,7p' "$0"; exit 2 ;;
esac
