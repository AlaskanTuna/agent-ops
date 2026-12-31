"""Receive signed instructions and docs after explicit device adoption."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import time

from files import atomic
from signed import Repo, accept


INSTRUCTIONS = ('agents/AGENTS.md', 'claude/CLAUDE.md')
SKILL = r'[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*'


def target(key: str, home: Path) -> Path:
    if ('..' in key or not (key in INSTRUCTIONS or key == 'claude/RTK.md'
            or re.fullmatch(r'agents/docs/[^/\\\x00]+\.md', key)
            or re.fullmatch(rf'agents/skills/{SKILL}/SKILL\.md', key))):
        raise ValueError('unsafe path')
    path = home
    if path.is_symlink():
        raise ValueError('unsafe path')
    for part in ('.' + key).split('/'):
        path = path/part
        if path.is_symlink():
            raise ValueError('unsafe path')
    return path


def render(key: str, data: bytes, home: Path, local: bytes) -> bytes:
    data = data.replace(b'@HOME@', os.fsencode(home))
    if local and key in INSTRUCTIONS:
        data = data.rstrip(b'\n') + b'\n\n' + local
    return data


def _hash(data):
    return hashlib.sha256(data).hexdigest()


def sync(repo: Repo, home: Path, state: Path, cfg: Path, adopt: bool = False,
         dry: bool = False) -> dict:
    record = state/'docs-active.json'
    active = json.loads(record.read_bytes()) if record.exists() else {}
    result = dict(state='not adopted', revision=active.get('revision', 0),
                  changes=[], conflicts=[], missing_skills=[])
    if (cfg/'device').read_text().strip() == 'wsl2':
        return dict(result, state='current')
    if not active and not adopt and not dry:
        return result

    manifest, sha = repo.verified('docs.json', 'agent-ops-docs')
    files = manifest.get('files')
    skills = manifest.get('third_party')
    if (type(manifest.get('schema')) is not int or manifest['schema'] != 1
            or not isinstance(files, dict) or not isinstance(skills, list)
            or any(not isinstance(name, str) or not re.fullmatch(SKILL, name) for name in skills)):
        raise ValueError('schema')
    changed = accept(manifest, sha, active)
    revision = result['revision'] = manifest['revision']
    result['missing_skills'] = sorted(name for name in skills
                                      if not (home/'.agents/skills'/name/'SKILL.md').is_file())

    previous = active.get('files', {})
    paths = {key: target(key, home) for key in sorted(files.keys() | previous.keys())}
    note = cfg/'local.md'
    local = note.read_bytes() if note.exists() else b''
    rendered = {}
    for key, info in files.items():
        if not isinstance(info, dict) or type(info.get('mode')) is not int or info['mode'] != 0o644:
            raise ValueError('schema')
        data = repo.blob('files/' + key)
        if _hash(data) != info.get('sha256'):
            raise ValueError('hash mismatch')
        rendered[key] = render(key, data, home, local)

    before = {}
    for key, path in paths.items():
        data = path.read_bytes() if path.exists() else None
        if key in previous and (data is None or _hash(data) != previous[key]):
            result['conflicts'].append(key)
        elif active and key not in previous and data is not None and data != rendered[key]:
            result['conflicts'].append(key)
        mode_changed = (key in files and data is not None
                        and path.stat().st_mode & 0o7777 != files[key]['mode'])
        if data != rendered.get(key) or mode_changed:
            result['changes'].append(key)
            if data is not None:
                before[key] = data
    if result['conflicts']:
        return dict(result, state='held')
    if dry:
        return dict(result, state='preview')
    if not changed and not result['changes']:
        return dict(result, state='current')

    backups = home/'.agents/backups'
    if (home/'.agents').is_symlink() or backups.is_symlink():
        raise ValueError('unsafe path')
    backup = backups/f'docs-{revision}-{time.time_ns()}'
    if before:
        backup.mkdir(parents=True, mode=0o700)
        for key, data in before.items():
            dest = backup/key
            dest.parent.mkdir(parents=True, exist_ok=True)
            atomic(dest, data)
    for key in result['changes']:
        path = paths[key]
        if key in rendered:
            path.parent.mkdir(parents=True, exist_ok=True)
            atomic(path, rendered[key], files[key]['mode'])
        else:
            path.unlink()

    hashes = {key: _hash(data) for key, data in rendered.items()}
    atomic(record, json.dumps(dict(revision=revision, sha=sha, files=hashes), sort_keys=True).encode())
    script = home/'.agents/bin/sync-harnesses.sh'
    if script.is_file() and os.access(script, os.X_OK):
        subprocess.run([script], check=True, timeout=55)
    return dict(result, state='applied' if active else 'adopted')
