"""Receive signed instructions and docs after explicit device adoption."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time

import files
from signed import Repo, accept


INSTRUCTIONS = ('agents/AGENTS.md', 'claude/CLAUDE.md')


def _safe_name(name):
    return (isinstance(name, str) and '\\' not in name and '\x00' not in name
            and all(part not in ('', '.', '..') for part in name.split('/')))


def target(key: str, home: Path) -> Path:
    skill = key.removeprefix('agents/skills/')
    skill_file = (skill != key and '/' in skill and _safe_name(skill)
                  and not any(part.startswith('.') for part in skill.split('/')))
    if ('..' in key or not (key in INSTRUCTIONS or key == 'claude/RTK.md'
            or re.fullmatch(r'agents/docs/[^/\\\x00]+\.md', key)
            or skill_file)):
        raise ValueError('unsafe path')
    path = home
    if path.is_symlink():
        raise ValueError('unsafe path')
    for part in ('.' + key).split('/'):
        path = path/part
        if path.is_symlink():
            raise ValueError('unsafe path')
    if skill_file and path.exists() and not path.is_file():
        raise ValueError('unsafe path')
    return path


def render(key: str, data: bytes, home: Path, local: bytes) -> bytes:
    data = data.replace(b'@HOME@', os.fsencode(home))
    if local and key in INSTRUCTIONS:
        data = data.rstrip(b'\n') + b'\n\n' + local
    return data


def _hash(data):
    return hashlib.sha256(data).hexdigest()


def _mkdir(path, mode=0o777):
    if not path.exists():
        _mkdir(path.parent)
        path.mkdir(mode=mode)
        files.flush(path.parent)


def _unchanged(key, home, before):
    try:
        path = target(key, home)
        return (path.read_bytes() if path.exists() else None) == before
    except (ValueError, OSError):
        return False


def _apply(key, home, path, before, data):
    if data is None:
        if not _unchanged(key, home, before):
            return False
        path.unlink()
        files.flush(path.parent)
        return True

    if not _unchanged(key, home, before):
        return False
    _mkdir(path.parent)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as staged:
        temp = Path(staged.name)
        try:
            os.fchmod(staged.fileno(), 0o644)
            staged.write(data)
            staged.flush()
            os.fsync(staged.fileno())
            if not _unchanged(key, home, before):
                return False
            os.replace(temp, path)
            files.flush(path.parent)
        finally:
            temp.unlink(missing_ok=True)
    return True


def sync(repo: Repo, home: Path, state: Path, cfg: Path, adopt: bool = False,
         dry: bool = False) -> dict:
    record = state/'docs-active.json'
    active = json.loads(record.read_bytes()) if record.exists() else {}
    result = dict(state='not adopted', revision=active.get('revision', 0),
                  changes=[], conflicts=[], missing_skills=[])
    if (cfg/'device').read_text().strip() == 'wsl2':
        return dict(result, state='current')
    journal = state/'docs-pending.json'
    pending = json.loads(journal.read_bytes()) if journal.exists() else {}
    if (active or pending or adopt) and not dry and shutil.disk_usage(state).free < 32 * 1024**2:
        raise ValueError('disk pressure')
    # A crash can leave the journal behind after the active write.
    if pending and pending['transaction'] == active.get('transaction'):
        if not dry:
            journal.unlink()
            files.flush(state)
        pending = {}
    if not active and not pending and not adopt and not dry:
        return result

    manifest, sha = repo.verified('docs.json', 'agent-ops-docs')
    entries = manifest.get('files')
    skills = manifest.get('third_party')
    if (type(manifest.get('schema')) is not int or manifest['schema'] != 1
            or not isinstance(entries, dict) or not isinstance(skills, list)
            or any(not _safe_name(name) for name in skills)):
        raise ValueError('schema')
    changed = accept(manifest, sha, active)
    if pending:
        accept(manifest, sha, pending)
    revision = result['revision'] = manifest['revision']
    result['missing_skills'] = sorted(name for name in skills
                                      if not (home/'.agents/skills'/name/'SKILL.md').is_file())

    previous = active.get('files', {})
    allowed = pending.get('files', {})
    keys = entries.keys() | previous.keys() | allowed.keys()
    paths = {key: target(key, home) for key in sorted(keys)}
    note = cfg/'local.md'
    local = note.read_bytes() if note.exists() else b''
    rendered = {}
    for key, info in entries.items():
        if not isinstance(info, dict) or type(info.get('mode')) is not int or info['mode'] != 0o644:
            raise ValueError('schema')
        data = repo.blob('files/' + key)
        if _hash(data) != info.get('sha256'):
            raise ValueError('hash mismatch')
        rendered[key] = render(key, data, home, local)

    hashes = {key: _hash(data) for key, data in rendered.items()}
    before = {}
    for key, path in paths.items():
        data = path.read_bytes() if path.exists() else None
        current = _hash(data) if data is not None else 'absent'
        initial = current if not active and not pending else previous.get(key, 'absent')
        valid = allowed.setdefault(key, [initial])
        # Only a pending removal can explain an already missing managed file.
        if current not in valid and current != hashes.get(key):
            result['conflicts'].append(key)
        desired = hashes.get(key, 'absent')
        if desired not in valid:
            valid.append(desired)
        mode_changed = (key in entries and data is not None
                        and path.stat().st_mode & 0o7777 != entries[key]['mode'])
        if data != rendered.get(key) or mode_changed:
            result['changes'].append(key)
            if data is not None:
                before[key] = data

    script = home/'.agents/bin/sync-harnesses.sh'

    def finish(status):
        result['state'] = status
        if active.get('harness_pending') and not dry:
            try:
                subprocess.run([script], check=True, timeout=55, capture_output=True)
            except (OSError, subprocess.SubprocessError):
                result['harness_error'] = True
            else:
                del active['harness_pending']
                files.atomic(record, json.dumps(active, sort_keys=True).encode())
        return result

    if result['conflicts']:
        return finish('held')
    if dry:
        return dict(result, state='preview')
    if not pending and not changed and not result['changes']:
        return finish('current')

    backups = home/'.agents/backups'
    if (home/'.agents').is_symlink() or backups.is_symlink():
        raise ValueError('unsafe path')
    transaction = time.time_ns()
    update = dict(revision=revision, sha=sha, transaction=transaction)
    files.atomic(journal, json.dumps(dict(update, files=allowed), sort_keys=True).encode())
    backup = backups/f'docs-{revision}-{transaction}'
    if before:
        _mkdir(backup, 0o700)
        for key, data in before.items():
            dest = backup/key
            _mkdir(dest.parent)
            files.atomic(dest, data)
    for key in result['changes']:
        if not _apply(key, home, paths[key], before.get(key), rendered.get(key)):
            result['conflicts'].append(key)
            return finish('held')

    status = 'applied' if active else 'adopted'
    run_script = active.get('harness_pending') or (script.is_file() and os.access(script, os.X_OK))
    active = dict(update, files=hashes)
    if run_script:
        active['harness_pending'] = True
    files.atomic(record, json.dumps(active, sort_keys=True).encode())
    journal.unlink()
    files.flush(state)
    return finish(status)
