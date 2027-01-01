#!/bin/sh
# Install agent-ops for the current user: sh install.sh [version]
# It writes only to ~/.local/lib/agent-ops/app, two links in ~/.local/bin, one systemd user timer and an empty account record for new users.
set -eu
umask 077
KEY='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIF9jE8rsYfAsp0Xe0rTpCIkDVt+BuIrYLuQACv8pllGi'
BASE='https://github.com/AlaskanTuna/agent-ops/releases'

fail() {
  echo "agent-ops: $1" >&2
  exit 1
}
get() { curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --max-time 600 --max-filesize 600000000 -o "$2" "$BASE$1" || fail "cannot download $1"; }

for tool in curl tar git ssh-keygen sha256sum flock timeout; do
  command -v "$tool" >/dev/null || fail "$tool is required"
done
[ "$(uname -s)" = Linux ] || fail 'only Linux and WSL2 are supported'
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "$(uname -m) is not supported" ;;
esac
wanted=${1-}
if [ -z "$wanted" ]; then
  from=/latest/download
else
  echo "$wanted" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || fail 'usage: sh install.sh [version, such as 0.2.0]'
  from=/download/v$wanted
fi
app=$HOME/.local/lib/agent-ops/app

mkdir -p "$app/versions" "$app/skill"
exec 9>>"$app/lock"
flock -n 9 || fail 'another install or update is running'
install_program() {
  rm -rf "$app"/stage.*
  stage=$(mktemp -d "$app/stage.XXXXXX")
  trap 'rm -rf "$stage"' EXIT
  trap 'exit 1' INT TERM

  get "$from/release.json" "$stage/release.json"
  get "$from/release.json.sig" "$stage/release.json.sig"
  echo "agent-ops $KEY" >"$stage/signers"
  ssh-keygen -Y verify -f "$stage/signers" -I agent-ops -n agent-ops-app -s "$stage/release.json.sig" \
    <"$stage/release.json" >/dev/null 2>&1 || fail 'the release signature is not valid'

  # The signed file is one line of JSON that our own workflow writes.
  pattern='^{"product":"agent-ops","schema":1,"version":"\([0-9.]*\)",.*"linux-'$arch'":{"name":"\([A-Za-z0-9._-]*\)","size":[0-9]*,"sha256":"\([0-9a-f]*\)"}.*$'
  set -- $(sed -n "s/$pattern/\1 \2 \3/p" "$stage/release.json")
  [ $# = 3 ] || fail "this release has no download for linux-$arch"
  [ -z "$wanted" ] || [ "$wanted" = "$1" ] || fail "asked for $wanted but the release is $1"
  version=$1
  get "/download/v$version/$2" "$stage/archive"
  echo "$3  $stage/archive" | sha256sum -c --quiet - >/dev/null 2>&1 || fail 'the download does not match the release'
  tar -xzf "$stage/archive" --no-same-owner -C "$stage"
  new=$stage/agent-ops-$version-linux-$arch
  [ "$(sed -n 's/^version=//p' "$new/BUILD")" = "$version" ] && [ -z "$(find "$new" ! -type f ! -type d)" ] ||
    fail 'the download is not what the release describes'
  timeout -k 5 60 "$new/fanout" self-check >/dev/null || fail 'the program does not run on this machine'

  rm -rf "$app/versions/$version" "$app/previous" "$app/misses"
  mv "$new" "$app/versions/$version"
  cp "$app/versions/$version/update.sh" "$app/update.sh"
  cp "$app/versions/$version/skill/SKILL.md" "$app/skill/SKILL.md"
  hash=$(sha256sum "$stage/release.json" | cut -c1-64)
  auto=false
  grep -qs '"auto":true' "$app/state.json" && auto=true
  printf '{"pending":"","highest":"%s","hash":"%s","auto":%s,"failed":[]}' "$version" "$hash" "$auto" >"$app/state.json"
  # Everything is on the disk before the link makes it count as installed.
  sync -f "$app"
  ln -sfnT "versions/$version" "$app/active"
  sync -f "$app"
  rm -rf "$stage"
  trap - EXIT
  echo "Installed agent-ops $version."
}

# Running this again finishes or repairs an install that was cut off. Naming another version installs that one.
installed=$(sed -n 's/^version=//p' "$app/active/BUILD" 2>/dev/null || :)
if [ "${wanted:-$installed}" = "$installed" ] && [ -s "$app/update.sh" ] && [ -s "$app/state.json" ] && timeout -k 5 60 "$app/active/fanout" self-check >/dev/null 2>&1; then
  echo 'agent-ops is already installed.'
else
  install_program
fi

bin=$HOME/.local/bin
if grep -q '^links()' "$app/active/update.sh"; then
  sh "$app/active/update.sh" links
else
  # An explicitly requested older release has no link repair command.
  mkdir -p "$bin"
  for name in fanout agent-ops; do
    if [ ! -e "$bin/$name" ] && [ ! -L "$bin/$name" ]; then
      ln -s "$app/active/fanout" "$bin/$name"
    elif [ "$(readlink "$bin/$name" 2>/dev/null)" != "$app/active/fanout" ]; then
      echo "Kept the existing $bin/$name. The new program is $app/active/fanout."
    fi
  done
fi
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Add $bin to your PATH to use agent-ops and fanout." ;;
esac

units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$units"
  cat >"$units/agent-ops-update.service" <<'UNIT'
[Unit]
Description=Check for an agent-ops update

[Service]
Type=oneshot
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
Nice=10
TimeoutStartSec=900
ExecStart=/bin/sh %h/.local/lib/agent-ops/app/update.sh
UNIT
  cat >"$units/agent-ops-update.timer" <<'UNIT'
[Unit]
Description=Check for an agent-ops update every hour

[Timer]
OnCalendar=hourly
RandomizedDelaySec=15min
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now agent-ops-update.timer >/dev/null 2>&1 || echo 'The update timer could not start. agent-ops checks once a day when you use it.'
else
  echo 'No systemd user session here. agent-ops checks for updates once a day when you use it.'
fi

data=${FANOUT_HOME:-$HOME/.local/share/agent-ops/fanout}
history=false
for file in "$data"/events/*.jsonl; do
  if [ -s "$file" ]; then history=true; break; fi
done
if [ "$history" = false ] && [ ! -e "$HOME/.config/agent-ops/config.toml" ] &&
  [ ! -L "$HOME/.config/agent-ops/config.toml" ] && [ ! -e "$data/accounts.json" ] && [ ! -L "$data/accounts.json" ]; then
  mkdir -p "$data"
  (set -C; printf '{}\n' >"$data/accounts.json")
fi
command=agent-ops
[ "$bin/agent-ops" -ef "$app/active/fanout" ] || command="$app/active/fanout"
echo "Updates are manual: $command update. To make them automatic: $command update auto on"
echo "Next: $command setup"
if [ -t 0 ] && [ -t 1 ]; then
  printf 'Start setup now? [Y/n] '
  if read -r answer; then
    case "$answer" in
      '' | y | Y | yes | Yes) exec 9>&-; exec "$app/active/fanout" setup ;;
    esac
  fi
fi
