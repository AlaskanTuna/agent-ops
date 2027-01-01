#!/usr/bin/env bash
# Runs inside the clean container. /app is the download, /fx the test files.
set -euo pipefail

fail() {
  echo "FAIL $1"
  [ -z "${2:-}" ] || echo "$2"
  exit 1
}
has() { grep -qF -- "$2" <<<"$1" || fail "$3: no '$2'" "$1"; }

for tool in bun node python3 duckdb; do
  ! command -v "$tool" >/dev/null || fail "$tool is installed, so this proves nothing"
done

export PATH="/app:$PATH" FANOUT_HOME="$HOME/fanout" FANOUT_FAKE=1 FANOUT_NO_SLEEP=1 FANOUT_SESSION=V1
export FANOUT_CALLER=verify FANOUT_CATALOG_FILE=/fx/catalog.csv FANOUT_FAKE_WORKER=/fx/fake-worker.sh
export FANOUT_FAKE_SCRIPT="$HOME/script.json" FANOUT_NO_LAZY=1
mkdir -p "$FANOUT_HOME" "$HOME/repo" "$HOME/.claude/projects/p"
cd "$HOME/repo"
git init -q
git config user.email clean
git config user.name clean
echo hello >a.txt
git add a.txt
git commit -qm initial
echo 'Rename foo in a.txt to bar, nothing else.' >"$HOME/brief.txt"
job=(--brief "$HOME/brief.txt" --dir "$HOME/repo" --kind transcribe)

ln -s /app/fanout "$HOME/agent-ops"
export PATH="$HOME:$PATH"
has "$(agent-ops --version)" 'agent-ops ' version
has "$(fanout --version)" 'fanout ' version
has "$(fanout self-check)" 'Self-check passed.' self-check
[ -z "$(ls -A "$FANOUT_HOME")" ] || fail 'self-check wrote files'
has "$(fanout pick "${job[@]}")" 'PICK harness=fake model=f1-a' pick

echo '{"fake/f1-a": ["rate_limited"]}' >"$FANOUT_FAKE_SCRIPT"
out=$(fanout run "${job[@]}")
has "$out" 'FALLBACK fake/f1-a rate_limited' fallback
has "$out" 'outcome=ok' run
id=$(sed -n 's/^FANOUT job=\([^ ]*\).*/\1/p' <<<"$out")

payload='{"session_id":"V1","stop_hook_active":false}'
export CLAUDE_PROJECT_DIR=/tmp
has "$(fanout-stop-hook <<<"$payload")" '"decision":"block"' 'stop hook'
has "$(fanout-session-hook <<<"$payload")" 'SessionStart' 'session hook'
has "$(fanout ack "$id")" 'ACKED' ack
[ -z "$(fanout-stop-hook <<<"$payload")" ] || fail 'the stop hook still blocks after ack'

echo '{}' >"$FANOUT_FAKE_SCRIPT"
out=$(fanout run "${job[@]}" --detach)
id=$(sed -n 's/^JOB //p' <<<"$out")
has "$(fanout wait "$id")" 'outcome=ok' detach

has "$(fanout report)" 'TOTAL' report
printf '{"type":"assistant","timestamp":"%s","sessionId":"s","message":{"id":"m%s","model":"c","usage":{"input_tokens":1000,"output_tokens":5}}}\n' \
  "$(date -u +%FT%TZ)" 1 "$(date -u +%FT%TZ)" 2 >"$HOME/.claude/projects/p/s.jsonl"
out=$(fanout insights)
grep -Eq '^ +sessions +1 ' <<<"$out" || fail insights "$out"
[ "$(fanout insights)" = "$out" ] || fail 'insights from the saved index'

fanout upkeep --only housekeeping >/dev/null || fail housekeeping
has "$(agent-ops doctor || true)" 'PASS duckdb: library' doctor
fanout status >/dev/null || fail status
fanout incident list >/dev/null || fail 'incident list'

# A background upkeep run starts the program again by itself.
rm -f "$FANOUT_HOME/status.json"
env -u FANOUT_NO_LAZY FANOUT_TEST_STEPS=ok fanout status --brief >/dev/null
for _ in $(seq 50); do
  [ ! -f "$FANOUT_HOME/status.json" ] || break
  sleep 0.1
done
[ -f "$FANOUT_HOME/status.json" ] || fail 'background upkeep did not run'
echo 'ALL PASS'
