#!/usr/bin/env bash
# A second, empty home. No source tree, toolchain, real accounts or network.
set -euo pipefail
export HOME="$HOME/new-user"
export TMPDIR="$HOME/tmp"
mkdir -p "$HOME/bin" "$HOME/.local/lib/agent-ops/app" "$TMPDIR" "$HOME/sample"
ln -s /app "$HOME/.local/lib/agent-ops/app/active"
ln -s /app/skill "$HOME/.local/lib/agent-ops/app/skill"
cat >"$HOME/bin/codex" <<'FAKE'
#!/bin/sh
case "$1" in
  login) [ "$2" = status ] && echo 'Logged in using ChatGPT' ;;
  exec) echo 'The library opens at nine.' > summary.txt ;;
  *) exit 1 ;;
esac
FAKE
chmod 755 "$HOME/bin/codex"
echo 'The library opens at nine.' >"$HOME/sample/sample.txt"
echo 'Summarize sample.txt in summary.txt.' >"$HOME/brief"
ln -s /app/fanout "$HOME/bin/agent-ops"
export PATH="$HOME/bin:/app"
agent-ops setup --yes
[[ -L "$HOME/.agents/skills/fanout" ]]
job=$(FANOUT_NO_LAZY=1 fanout run --kind summarize --public --dir "$HOME/sample" --brief "$HOME/brief" --max-attempts 1 --timeout 180 --no-paid)
echo "$job"
[[ "$job" == *'harness=codex '* && "$job" == *'outcome=ok'* && -s "$HOME/sample/summary.txt" ]]
echo 'SETUP PASS'
