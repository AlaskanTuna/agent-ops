#!/usr/bin/env bash
set -euo pipefail
umask 077
src=$(cd "$(dirname "$0")/../systemd" && pwd)
dest=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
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
if $dry; then
  for name in "${names[@]}"; do
    echo "$action $dest/$name.{service,timer}"
  done
  exit 0
fi

if [[ $action == uninstall ]]; then
  for name in "${names[@]}"; do
    if [[ -e $dest/$name.timer ]]; then
      systemctl --user disable --now "$name.timer"
    fi
    rm -f "$dest/$name.timer" "$dest/$name.service"
  done
  systemctl --user daemon-reload
  exit 0
fi

[[ -x $HOME/.local/bin/agent-ops ]] || { echo "Missing executable $HOME/.local/bin/agent-ops" >&2; exit 1; }
if [[ $action == refresh && ! -e $dest/agent-ops-maintain.timer ]]; then
  exit 0
fi
changed=()
for name in "${names[@]}"; do
  for unit in "$name.service" "$name.timer"; do
    cmp -s "$src/$unit" "$dest/$unit" || changed+=("$unit")
  done
done
if (( ${#changed[@]} == 0 )); then
  [[ $action == refresh ]] && exit 0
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
for name in "${names[@]}"; do
  systemd-analyze --user verify "$src/$name.service" "$src/$name.timer"
done
for unit in "${changed[@]}"; do
  install -m 0644 "$src/$unit" "$dest/$unit"
done
systemctl --user daemon-reload
[[ $action == refresh ]] && exit 0
for name in "${names[@]}"; do
  systemctl --user enable --now "$name.timer"
  systemctl --user is-enabled "$name.timer"
  systemctl --user is-active "$name.timer"
  next=$(systemctl --user show "$name.timer" --property=NextElapseUSecRealtime --value)
  [[ -n $next && $next != n/a ]] || { echo "No next calendar firing" >&2; exit 1; }
  echo "Next calendar firing: $next"
done
