#!/usr/bin/env bash
set -euo pipefail
umask 077
checkout=$(realpath "$1")
mkdir -p "$2"
out=$(realpath "$2")
stage=$(mktemp -d "$out/.bundle-XXXXXXXX")
trap 'rm -rf "$stage"' EXIT

"$checkout/fanout/install/build.sh" --out "$stage/build" >&2
builds=("$stage"/build/*)
[[ ${#builds[@]} == 1 && -d ${builds[0]} ]]
build=$(basename "${builds[0]}")
mv "${builds[0]}" "$stage/fanout"

cd "$checkout/maintenance"
for file in *.py install/*.sh install/*.ps1 systemd/*; do
  [[ $file == test_*.py || ! -f $file ]] && continue
  mode=600
  if [[ $file == maintain.py || $file == *.sh ]]; then mode=700; fi
  install -D -m "$mode" "$file" "$stage/maintenance/$file"
done
archive="$out/agent-ops-$build.tar.gz"
tar -C "$stage" -czf "$stage/archive" fanout maintenance
mv -T "$stage/archive" "$archive"
echo "BUNDLE $build $archive"
