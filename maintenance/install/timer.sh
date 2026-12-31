#!/usr/bin/env bash
set -euo pipefail
umask 077
src=$(cd "$(dirname "$0")/../systemd" && pwd)
dest=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
state=$HOME/.local/state/agent-ops/maintenance/units
names=(agent-ops-maintain)
cfg=$HOME/.config/agent-ops/maintenance
if [[ -f $cfg/device && $(<"$cfg/device") == wsl2 && -f $cfg/publisher ]]; then
  names+=(agent-ops-release)
fi
action=install
dry=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=true ;;
    --refresh) action=refresh ;;
    --uninstall) action=uninstall ;;
    *) echo "usage: timer.sh [--dry-run] [--uninstall|--refresh]" >&2; exit 2 ;;
  esac
done
if [[ $action == uninstall && -e $dest/agent-ops-release.timer ]]; then
  names=(agent-ops-maintain agent-ops-release)
fi
units=(agent-ops-recover.service)
for name in "${names[@]}"; do
  units+=("$name.service" "$name.timer")
done
if $dry; then
  for unit in "${units[@]}"; do
    echo "$action $dest/$unit"
  done
  exit 0
fi

if [[ $action == uninstall ]]; then
  for name in "${names[@]}"; do
    if [[ -e $dest/$name.timer ]]; then
      systemctl --user disable --now "$name.timer"
    fi
  done
  for unit in "${units[@]}"; do
    rm -f "$dest/$unit" "$state/$unit.sha256"
  done
  systemctl --user daemon-reload
  rm -f "$state/reload-needed"
  exit 0
fi

[[ -x $HOME/.local/bin/agent-ops ]] || { echo "Missing executable $HOME/.local/bin/agent-ops" >&2; exit 1; }
if [[ $action == refresh && ! -e $dest/agent-ops-maintain.timer ]]; then
  exit 0
fi
mkdir -p "$state"
hash() { sha256sum < "$1" | cut -d ' ' -f1; }
managed() {
  local old
  if [[ -f $state/$1.sha256 ]]; then
    [[ -f $dest/$1 && $(<"$state/$1.sha256") == "$(hash "$dest/$1")" ]]
    return
  fi
  for old in "$HOME"/.local/lib/agent-ops/maintenance/*/systemd/"$1"; do
    if cmp -s "$old" "$dest/$1"; then return 0; fi
  done
  return 1
}

changed=()
status=0
for unit in "${units[@]}"; do
  if cmp -s "$src/$unit" "$dest/$unit"; then
    hash "$src/$unit" > "$state/$unit.sha256"
    continue
  fi
  changed+=("$unit")
done
if (( ${#changed[@]} == 0 )) && [[ ! -e $state/reload-needed ]]; then
  [[ $action == refresh ]] && exit "$status"
  ready=true
  for name in "${names[@]}"; do
    systemctl --user is-enabled "$name.timer" >/dev/null || ready=false
    systemctl --user is-active "$name.timer" >/dev/null || ready=false
  done
  $ready && exit 0
fi

if [[ $action == install ]]; then
  systemctl --user show --property=Version
  linger=$(loginctl show-user "$(id -u)" --property=Linger --value)
  echo "Linger=$linger"
  if [[ $linger != yes ]]; then
    echo "User timers may stop at logout. Lingering is unchanged." >&2
  fi
fi
install -d "$dest"
systemd-analyze --user verify "${units[@]/#/$src/}"
for unit in "${changed[@]}"; do
  tmp=$(mktemp "$dest/.$unit.XXXXXX")
  install -m 0644 "$src/$unit" "$tmp"
  if [[ -e $dest/$unit || -L $dest/$unit ]] && ! managed "$unit"; then
    echo "unit $unit has local edits" >&2
    if [[ $action == refresh ]]; then
      rm -f "$tmp"
      status=3
      continue
    fi
    backup=$(mktemp "$state/$unit.backup.XXXXXX")
    cp "$dest/$unit" "$backup"
    echo "Backed up $unit to $backup"
  fi
  touch "$state/reload-needed"
  mv -Tf "$tmp" "$dest/$unit"
  hash "$src/$unit" > "$state/$unit.sha256"
done
if [[ -e $state/reload-needed ]]; then
  systemctl --user daemon-reload
  rm -f "$state/reload-needed"
fi
[[ $action == refresh ]] && exit "$status"
for name in "${names[@]}"; do
  systemctl --user enable --now "$name.timer"
  systemctl --user is-enabled "$name.timer"
  systemctl --user is-active "$name.timer"
  next=$(systemctl --user show "$name.timer" --property=NextElapseUSecRealtime --value)
  [[ -n $next && $next != n/a ]] || { echo "No next calendar firing" >&2; exit 1; }
  echo "Next calendar firing: $next"
done
