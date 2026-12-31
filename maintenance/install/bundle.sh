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
git ls-files -z -- '*.py' 'install/*.sh' 'install/*.ps1' 'systemd/*' > "$stage/files"
while IFS= read -r -d '' file; do
  [[ $file == test_*.py || ! -f $file ]] && continue
  mode=600
  if [[ $file == maintain.py || $file == *.sh ]]; then mode=700; fi
  install -D -m "$mode" "$file" "$stage/maintenance/$file"
done < "$stage/files"
archive="$out/agent-ops-$build.tar.gz"
tar --owner=0 --group=0 --numeric-owner -C "$stage" -czf "$stage/archive" fanout maintenance
if (( $(stat -c %s "$stage/archive") > 20 * 1024 * 1024 )); then
  echo 'Bundle exceeds 20 MB' >&2
  exit 1
fi
mv -T "$stage/archive" "$archive"
echo "BUNDLE $build $archive"
