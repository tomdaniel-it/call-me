#!/usr/bin/env bash
# Proves the secret guardrails work: builds a throwaway repo with this repo's
# hooks, tries to commit/push fake secrets (generated at runtime, so this file
# contains none) and checks the Claude Code guard's decisions.
#
#   bash scripts/test-guardrails.sh      (exit 0 = all checks passed)
set -u
export LC_ALL=C
SRC=$(git rev-parse --show-toplevel)
T=$(mktemp -d 2>/dev/null || mktemp -d -t guardtest)
trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf '  ok    %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL  %s\n' "$1"; }
rand() { tr -dc "$2" </dev/urandom 2>/dev/null | head -c "$1"; }

# Fake secrets, assembled so no literal secret shape appears in this file
OPENAI="s""k-proj-$(rand 48 'A-Za-z0-9')"
TELNYX="K""EY$(rand 32 '0-9A-F')_$(rand 22 'A-Za-z0-9')"
TWILIO="A""C$(rand 32 '0-9a-f')"
NGROK="2$(rand 26 'A-Za-z0-9')_$(rand 21 'A-Za-z0-9')"
GITHUB="gh""p_$(rand 36 'A-Za-z0-9')"
PHONE="+32""470$(rand 6 '0-9')"
PEMHDR="-----BEGIN ""RSA PRIVATE KEY-----"

# --- throwaway repo with the guardrails --------------------------------------
REPO="$T/repo"; mkdir -p "$REPO"; cd "$REPO" || exit 1
git init -q -b main
git config user.name test; git config user.email test@example.invalid
mkdir -p scripts .githooks .claude
cp "$SRC"/scripts/secret-* "$SRC"/scripts/claude-guard.* "$SRC"/scripts/setup-hooks.sh scripts/
cp "$SRC"/.githooks/* .githooks/
cp "$SRC"/.secretsallow "$SRC"/.gitignore .
git remote add upstream "$T/none.git" 2>/dev/null
bash scripts/setup-hooks.sh >/dev/null
echo "# test" > README.md
git add -A && git commit -q -m base && ok "clean baseline commit passes" || bad "clean baseline commit passes"

expect_block() { # name, file, content, [extra git add args]
  printf '%s\n' "$3" > "$2"
  git add ${4:-} -- "$2" 2>/dev/null
  if git commit -q -m "$1" >/dev/null 2>"$T/err"; then
    bad "blocks: $1"; git reset -q --hard HEAD~1
  else
    if [ ${#3} -gt 24 ] && grep -qF -- "$(printf '%s' "$3" | cut -c10-22)" "$T/err"; then
      bad "blocks: $1 (but printed the secret!)"
    else
      ok "blocks: $1"
    fi
    git reset -q HEAD -- "$2" 2>/dev/null; rm -f "$2"
  fi
}
expect_allow() {
  printf '%s\n' "$3" > "$2"
  git add -- "$2"
  if git commit -q -m "$1" >/dev/null 2>"$T/err"; then ok "allows: $1"; else bad "allows: $1"; cat "$T/err"; fi
}

echo "pre-commit hook:"
expect_block "OpenAI key in code"            app.ts       "const k = '$OPENAI';"
expect_block "Telnyx key in settings json"   conf.json    "{\"CALLME_PHONE_AUTH_TOKEN\": \"$TELNYX\"}"
expect_block "Twilio account SID"            notes.md     "sid $TWILIO here"
expect_block "ngrok authtoken"               setup.sh     "ngrok config add-authtoken $NGROK"
expect_block "GitHub token"                  ci.yml       "token: $GITHUB"
expect_block "real phone number"             README2.md   "Call me on $PHONE"
expect_block "private key"                   key.txt      "$PEMHDR"
expect_block "env-style secret in example"   .env.example "CALLME_OPENAI_API_KEY=$(rand 30 'A-Za-z0-9')"
expect_block ".env.production force-added"  .env.production "X=1" "-f"
expect_block "credentials file"              credentials  "x"
expect_block "call recording"                call.wav     "RIFF"
expect_allow "placeholders and fake numbers" docs.md      "CALLME_OPENAI_API_KEY=your_openai_key
CALLME_USER_PHONE_NUMBER=+15551234567
\"CALLME_NGROK_AUTHTOKEN\": \"\${CALLME_NGROK_AUTHTOKEN}\"
apiKey: config.openaiApiKey,"
expect_allow ".env.example with placeholders" .env.example "CALLME_PHONE_AUTH_TOKEN=your_api_key
CALLME_PHONE_NUMBER=+1234567890"

echo "gitignore:"
for f in .env .env.local .claude/settings.local.json x.pem .claude-call/credentials; do
  if git check-ignore -q "$f"; then ok "ignored: $f"; else bad "ignored: $f"; fi
done

echo "pre-push hook (commit made with hooks skipped):"
git init -q --bare "$T/remote.git"; git remote add origin "$T/remote.git"
git push -q origin main 2>/dev/null && ok "clean push passes" || bad "clean push passes"
printf 'key=%s\n' "$OPENAI" > leaked.txt; git add leaked.txt
git -c core.hooksPath=/dev/null commit -q -m leak   # simulate a commit that dodged pre-commit
if git push -q origin main 2>"$T/err"; then bad "pre-push blocks the leaked commit"; else ok "pre-push blocks the leaked commit"; fi
git reset -q --hard HEAD~1

echo "Claude Code guard:"
guard() { # mode, json -> prints decision
  out=$(printf '%s' "$2" | CLAUDE_PROJECT_DIR="$REPO" bash scripts/claude-guard.sh "$1" 2>/dev/null)
  d=$(printf '%s' "$out" | sed -n 's/.*"permissionDecision":"\([a-z]*\)".*/\1/p')
  echo "${d:-allow}"
}
check() { # name, expected, mode, json
  got=$(guard "$3" "$4")
  if [ "$got" = "$2" ]; then ok "$1 -> $2"; else bad "$1 -> expected $2, got $got"; fi
}
if command -v bun >/dev/null 2>&1; then
  check "git commit --no-verify"        deny  bash '{"tool_input":{"command":"git commit --no-verify -m x"}}'
  check "git commit -n"                  deny  bash '{"tool_input":{"command":"git add . && git commit -nm wip"}}'
  check "git push --no-verify"           deny  bash '{"tool_input":{"command":"git push --no-verify origin main"}}'
  check "change core.hooksPath"          deny  bash '{"tool_input":{"command":"git config core.hooksPath /dev/null"}}'
  check "git -c core.hooksPath= commit"  deny  bash '{"tool_input":{"command":"git -c core.hooksPath= commit -m x"}}'
  check "git add -f"                     deny  bash '{"tool_input":{"command":"git add -f .env"}}'
  check "no prompt for other commands"   allow bash '{"tool_input":{"command":"rm .githooks/pre-commit"}}'
  check "normal commit"                  allow bash '{"tool_input":{"command":"git commit -m \"fix -n handling\""}}'
  check "setup hooks path"               allow bash '{"tool_input":{"command":"git config core.hooksPath .githooks"}}'
  check "write secret to tracked file"   deny  write "{\"tool_input\":{\"file_path\":\"$REPO/src/a.ts\",\"content\":\"const k='$OPENAI'\"}}"
  check "edit adds phone number"         deny  write "{\"tool_input\":{\"file_path\":\"$REPO/README.md\",\"old_string\":\"x\",\"new_string\":\"call $PHONE\"}}"
  check "write secret to .env (ignored)" allow write "{\"tool_input\":{\"file_path\":\"$REPO/.env\",\"content\":\"CALLME_OPENAI_API_KEY=$OPENAI\"}}"
  check "write normal code"              allow write "{\"tool_input\":{\"file_path\":\"$REPO/src/b.ts\",\"content\":\"export const x = config.apiKey;\"}}"
  check "edit .secretsallow"             ask   write "{\"tool_input\":{\"file_path\":\"$REPO/.secretsallow\",\"content\":\".*\"}}"
  check "edit a git hook"                ask   write "{\"tool_input\":{\"file_path\":\"$REPO/.githooks/pre-push\",\"content\":\"exit 0\"}}"
  check "file outside the repo"          allow write "{\"tool_input\":{\"file_path\":\"/tmp/elsewhere.txt\",\"content\":\"$OPENAI\"}}"
else
  echo "  skip  Claude Code guard checks (bun not installed)"
fi

echo
echo "guardrails: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
