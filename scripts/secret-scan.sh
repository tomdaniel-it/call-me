#!/usr/bin/env bash
# Secret scanner for this public repository. No dependencies beyond git,
# grep, sed and awk (works with macOS's bash 3.2 and BSD tools).
#
#   scripts/secret-scan.sh --staged          what `git commit` is about to record
#   scripts/secret-scan.sh --range <revs...>  commits about to be pushed (git log args)
#   scripts/secret-scan.sh --all             every tracked file at HEAD (CI)
#   scripts/secret-scan.sh --stdin <path>    content on stdin, as if written to <path>
#
# Exit 0 = clean, 1 = secret or forbidden file found, 2 = usage/setup error.
# Rules: scripts/secret-patterns.txt, scripts/secret-forbidden-files.txt
# Allowlist: .secretsallow (narrow regexes for placeholders only)
#
# There is intentionally no bypass flag or environment variable.

set -u
export LC_ALL=C

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "secret-scan: not in a git repository" >&2; exit 2; }
PATTERNS="$ROOT/scripts/secret-patterns.txt"
FORBIDDEN="$ROOT/scripts/secret-forbidden-files.txt"
ALLOW="$ROOT/.secretsallow"
for f in "$PATTERNS" "$FORBIDDEN"; do
  [ -f "$f" ] || { echo "secret-scan: missing $f" >&2; exit 2; }
done

TMP=$(mktemp -d 2>/dev/null || mktemp -d -t secretscan)
trap 'rm -rf "$TMP"' EXIT

# Strip comments and blank lines from a rules file
rules() { grep -v -E '^[[:space:]]*(#|$)' "$1" 2>/dev/null || true; }

rules "$PATTERNS" > "$TMP/patterns"
rules "$FORBIDDEN" > "$TMP/forbidden"
if [ -f "$ALLOW" ]; then rules "$ALLOW" > "$TMP/allow"; else : > "$TMP/allow"; fi

# Paths that may look forbidden but are fine
is_exempt_path() {
  case "$1" in
    .env.example|*/.env.example|.env.sample|*/.env.sample) return 0 ;;
  esac
  return 1
}

# ---------------------------------------------------------------------------
# Collect "path<TAB>line" records into $TMP/lines and paths into $TMP/paths
# ---------------------------------------------------------------------------

# Turn unified-diff text (with "+++ b/path" headers) into path<TAB>added-line
diff_to_records() {
  awk '
    /^\+\+\+ / { p = substr($0, 5); sub(/^b\//, "", p); next }
    /^\+/      { if (p != "" && p != "/dev/null") print p "\t" substr($0, 2) }
  '
}

MODE=${1:-}
case "$MODE" in
  --staged)
    git diff --cached --no-color --no-ext-diff -U0 --diff-filter=ACMRT | diff_to_records > "$TMP/lines"
    git diff --cached --name-only --diff-filter=ACMRT > "$TMP/paths"
    ;;
  --range)
    shift
    [ $# -gt 0 ] || { echo "secret-scan: --range needs git log arguments" >&2; exit 2; }
    git log --no-color --no-ext-diff -p -U0 --format='commit %H' --diff-filter=ACMRT "$@" | diff_to_records > "$TMP/lines"
    git log --no-color --format= --name-only --diff-filter=ACMRT "$@" | sort -u | grep -v '^$' > "$TMP/paths" || true
    ;;
  --all)
    git ls-files > "$TMP/paths"
    : > "$TMP/lines"
    while IFS= read -r p; do
      [ -f "$ROOT/$p" ] || continue
      grep -Iq . "$ROOT/$p" 2>/dev/null || continue   # skip binary/empty files
      awk -v p="$p" '{ print p "\t" $0 }' "$ROOT/$p" >> "$TMP/lines"
    done < "$TMP/paths"
    ;;
  --stdin)
    p=${2:-stdin}
    printf '%s\n' "$p" > "$TMP/paths"
    awk -v p="$p" '{ print p "\t" $0 }' > "$TMP/lines"
    ;;
  *)
    sed -n '2,14p' "$0" >&2
    exit 2
    ;;
esac

FOUND=0

# ---------------------------------------------------------------------------
# 1. Forbidden files
# ---------------------------------------------------------------------------
while IFS= read -r p; do
  [ -n "$p" ] || continue
  is_exempt_path "$p" && continue
  if printf '%s\n' "$p" | grep -E -q -f "$TMP/forbidden"; then
    echo "  BLOCKED FILE  $p  (this kind of file must never be committed; keep it gitignored)" >&2
    FOUND=1
  fi
done < "$TMP/paths"

# ---------------------------------------------------------------------------
# 2. Secret patterns in content (after removing allowlisted placeholders)
# ---------------------------------------------------------------------------
# Split into a paths column and a text column with matching line numbers,
# then remove allowlisted placeholders from the text column only
cut -f1 "$TMP/lines" > "$TMP/clean.paths"
awk '{ t=$0; sub(/^[^\t]*\t/, "", t); print t }' "$TMP/lines" > "$TMP/clean.text"
while IFS= read -r a; do
  [ -n "$a" ] || continue
  sed -E "s#${a//#/\\#}##g" "$TMP/clean.text" > "$TMP/clean.next" 2>/dev/null && mv "$TMP/clean.next" "$TMP/clean.text"
done < "$TMP/allow"

# Candidate lines that match any pattern (one grep for all patterns)
grep -n -E -f "$TMP/patterns" "$TMP/clean.text" | cut -d: -f1 > "$TMP/hitlines" || true
if [ -s "$TMP/hitlines" ]; then
  FOUND=1
  while IFS= read -r n; do
    path=$(sed -n "${n}p" "$TMP/clean.paths")
    text=$(sed -n "${n}p" "$TMP/clean.text")
    while IFS= read -r pat; do
      [ -n "$pat" ] || continue
      hit=$(printf '%s\n' "$text" | grep -E -o -e "$pat" | head -1)
      [ -n "$hit" ] || continue
      # Never print the secret itself: first 4 characters only
      shown=$(printf '%s' "$hit" | sed -E 's/^[^A-Za-z0-9+]*//' | cut -c1-4)
      echo "  SECRET        $path  matches /$pat/  (starts with \"$shown...\")" >&2
      break
    done < "$TMP/patterns"
  done < "$TMP/hitlines"
fi

if [ "$FOUND" -ne 0 ]; then
  cat >&2 <<'EOF'

secret-scan: BLOCKED. This repository is public: secrets, personal phone numbers
and credential files must never be committed.
  - Put keys in ~/.claude/settings.json (env) or a gitignored .env file.
  - Remove the value from the change (git restore --staged <file>, edit, re-add).
  - Already committed locally? Rewrite that commit before pushing; never push it.
  - Real false positive? Add a NARROW regex to .secretsallow and have the
    repo owner review it. There is no bypass switch.
EOF
  exit 1
fi
exit 0
