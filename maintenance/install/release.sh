#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ -e ${XDG_CONFIG_HOME:-$HOME/.config}/agent-ops/maintenance/releases-off ]]; then
  echo 'releases are off on this device; run agent-ops releases on first' >&2
  exit 1
fi
cd "$(dirname "$0")/.."
export PYTHONDONTWRITEBYTECODE=1
/usr/bin/python3 -B -m unittest discover
files=()
for item in *.py; do
  [[ $item == test_*.py ]] || files+=("$item")
done
files+=(install/*.sh install/*.ps1 systemd/*)
id=$(sha256sum "${files[@]}" | sha256sum | cut -c1-20)
dest="$HOME/.local/lib/agent-ops/maintenance/$id"
bin="$HOME/.local/bin"
mkdir -p "$dest" "$bin"
for item in "${files[@]}"; do
  if [[ -e "$dest/$item" ]]; then cmp "$dest/$item" "$item"
  else
    mode=600
    if [[ $item == maintain.py || $item == *.sh ]]; then mode=700; fi
    install -D -m "$mode" "$item" "$dest/$item"
  fi
done
if [[ -e "$bin/agent-ops" ]]; then
  [[ $(readlink "$bin/agent-ops") == "$HOME"/.local/lib/agent-ops/maintenance/*/maintain.py ]]
fi
"$dest/maintain.py" sync --dry-run
ln -s "$dest/maintain.py" "$bin/.agent-ops-$$"
mv -Tf "$bin/.agent-ops-$$" "$bin/agent-ops"
echo "Installed $id"
echo "Install the timer once with bash install/timer.sh. Later versions arrive automatically."
