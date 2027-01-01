#!/usr/bin/env bash
# Build the download, or take a packed one, and use it on a machine with no Bun, no DuckDB and no network.
set -euo pipefail
here="$(dirname "$(readlink -f "$0")")"
app="$(mktemp -d)"
trap 'rm -rf "$app"' EXIT
if [ $# -gt 0 ]; then
  tar -xzf "$1" --strip-components=1 -C "$app"
else
  bun "$here/../compile.ts" --out "$app"
fi
chmod 755 "$app"
docker build -q -t agent-ops-clean "$here" >/dev/null
docker run --rm --network none -v "$app:/app:ro" \
  -v "$here/check.sh:/fx/check.sh:ro" -v "$here/fake-worker.sh:/fx/fake-worker.sh:ro" \
  -v "$here/../../tests/fixtures/catalog.fake.csv:/fx/catalog.csv:ro" \
  agent-ops-clean bash /fx/check.sh
docker run --rm --network none -v "$app:/app:ro" -v "$here/setup.sh:/fx/setup.sh:ro" \
  agent-ops-clean timeout 300 bash /fx/setup.sh
