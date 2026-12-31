#!/usr/bin/env bash
# Run in the private policy checkout. Only the policy and detached signature are committed.
set -euo pipefail
umask 077
cfg="$HOME/.config/agent-ops/maintenance"
[[ $(cat "$cfg/device") == wsl2 && $(git branch --show-current) == main ]]
[[ $(git remote get-url origin) == "https://github.com/$(cut -d: -f2 "$cfg/origin")" ]]
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' pull --ff-only
git diff --cached --quiet
python3 - <<'PY'
import json,subprocess
p=json.load(open('policy.json'))
old=json.loads(subprocess.check_output(['git','show','HEAD:policy.json']))
if (p['revision']!=old['revision']+1 or p['devices']!=old['devices'] or
    p['schema']!=1 or set(p)!=set(old) or set(p['omp'])!=set(old['omp']) or
    set(p['codex'])-set(old['codex'])-{'output_style_sha256'}):
    raise SystemExit("Check revision, schema, devices or field names")
PY
tmp=$(mktemp -d)
cp policy.json "$tmp/policy"
ssh-keygen -Y sign -f "$cfg/publisher" -n agent-ops "$tmp/policy"
ssh-keygen -Y verify -f "$cfg/signers" -I release -n agent-ops -s "$tmp/policy.sig" <policy.json
mv "$tmp/policy.sig" policy.json.sig
git -c user.name=Maintenance -c user.email=maintenance@users.noreply.github.com commit -m 'Publish signed policy revision' -- policy.json policy.json.sig
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin main
