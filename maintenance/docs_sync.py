"""Receive signed instructions and docs after explicit device adoption."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time

import files
from signed import Repo, accept


INSTRUCTIONS = ('agents/AGENTS.md', 'claude/CLAUDE.md')


def _safe_name(name):
    return (isinstance(name, str) and '\\' not in name and '\x00' not in name
            and all(part not in ('', '.', '..') for part in name.split('/')))


def target(key: str, home: Path, *, allow_directory=False) -> Path:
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
    if (skill_file and path.exists() and not path.is_file()
            and not (allow_directory and path.is_dir())):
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


def _apply(key, home, path, before, data, mode):
    if not _unchanged(key, home, before):
        return False
    # A fixed name lets the next run remove what a killed run left behind.
    temp = path.with_name(f'.{path.name}.agent-ops')
    if data is None:
        temp.unlink(missing_ok=True)
        path.unlink()
        files.flush(path.parent)
        return True

    _mkdir(path.parent)
    temp.unlink(missing_ok=True)
    with temp.open('xb') as staged:
        try:
            os.fchmod(staged.fileno(), mode)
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
    originals = pending.get('originals', {})
    backups = home/'.agents/backups'
    keys = entries.keys() | previous.keys() | allowed.keys()
    removed = keys - entries.keys()
    paths = {key: target(key, home, allow_directory=True) for key in sorted(keys)}
    for key, path in paths.items():
        if key not in entries:
            continue
        if path.is_dir():
            result['conflicts'].append(key)
        for depth, parent in enumerate(path.parents, 1):
            if parent.is_file():
                result['conflicts'].append(key.rsplit('/', depth)[0])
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
    modes = {key: info['mode'] for key, info in entries.items()}
    before = {}
    to_backup = {}
    for key, path in paths.items():
        if path.is_dir():
            continue
        data = path.read_bytes() if path.exists() else None
        current = _hash(data) if data is not None else 'absent'
        mode = path.stat().st_mode & 0o7777 if data is not None else None
        desired = hashes.get(key, 'absent')
        adopting = adopt and not active and key in entries
        initial = current if adopting or not (active or pending) else previous.get(key, 'absent')
        valid = allowed.setdefault(key, [initial])
        if not active and key in removed:
            original = originals.get(key)
            # Older journals cannot prove we replaced this file.
            if (original is None
                    or (current == original['sha256'] and mode == original.get('mode', mode))
                    or (adopt and current not in valid)):
                allowed.pop(key)
                originals.pop(key, None)
                continue
            desired = original['sha256']
            if desired != 'absent':
                modes[key] = original.get('mode', 0o644)
                saved = data
                if current != desired:
                    try:
                        saved = (backups/original['backup']/key).read_bytes()
                    except (KeyError, FileNotFoundError):
                        result['conflicts'].append(key)
                        continue
                if _hash(saved) != desired:
                    raise ValueError('hash mismatch')
                rendered[key] = saved
        elif not active:
            readopt = adopt and current not in valid
            if readopt:
                valid.append(current)
            if readopt or key not in originals:
                originals[key] = dict(sha256=current)
                if data is not None:
                    originals[key]['mode'] = mode
                    to_backup[key] = data
        if current not in valid and current != desired:
            result['conflicts'].append(key)
        if desired not in valid:
            valid.append(desired)
        if data != rendered.get(key) or mode != modes.get(key):
            result['changes'].append(key)
            if data is not None:
                before[key] = data

    script = home/'.agents/bin/sync-harnesses.sh'

    def finish(status):
        result['state'] = status
        if active.get('harness_pending') and not dry:
            try:
                if script.is_file() and os.access(script, os.X_OK):
                    subprocess.run([script], check=True, timeout=55,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except (OSError, subprocess.SubprocessError) as error:
                result['harness_error'] = True
                if isinstance(error, subprocess.CalledProcessError):
                    result['harness_detail'] = error.returncode
                elif isinstance(error, subprocess.TimeoutExpired):
                    result['harness_detail'] = 'timeout'
            else:
                del active['harness_pending']
                files.atomic(record, json.dumps(active, sort_keys=True).encode())
        return result

    if result['conflicts']:
        result['conflicts'] = sorted(set(result['conflicts']))
        return finish('held')
    if dry:
        return dict(result, state='preview')
    if not pending and not changed and not result['changes']:
        if journal.exists():
            journal.unlink()
            files.flush(state)
        return finish('current')

    if (home/'.agents').is_symlink() or backups.is_symlink():
        raise ValueError('unsafe path')
    transaction = time.time_ns()
    update = dict(revision=revision, sha=sha, transaction=transaction)
    backup = backups/f'docs-{revision}-{transaction}'
    to_backup.update(before)
    saved_files = pending.get('backups', {})
    for key, data in to_backup.items():
        digest = _hash(data)
        copies = saved_files.setdefault(key, {})
        saved = backups/copies[digest]/key if digest in copies else None
        if saved is None or not saved.is_file() or saved.read_bytes() != data:
            _mkdir(backup, 0o700)
            dest = backup/key
            _mkdir(dest.parent)
            files.atomic(dest, data)
            copies[digest] = backup.name
        if not active and digest == originals[key]['sha256']:
            originals[key]['backup'] = copies[digest]
    transaction_data = dict(update, files=allowed, backups=saved_files)
    if not active:
        transaction_data['originals'] = originals
    files.atomic(journal, json.dumps(transaction_data, sort_keys=True).encode())
    for key in result['changes']:
        if not _apply(key, home, paths[key], before.get(key), rendered.get(key), modes.get(key)):
            result['conflicts'].append(key)
            return finish('held')

    for key in removed:
        if key.startswith('agents/skills/'):
            parent = paths[key].parent
            while parent != home/'.agents/skills':
                try:
                    parent.rmdir()
                except FileNotFoundError:
                    pass
                except OSError:
                    break
                else:
                    files.flush(parent.parent)
                parent = parent.parent

    status = 'applied' if active else 'adopted'
    run_script = active.get('harness_pending') or (script.is_file() and os.access(script, os.X_OK))
    active = dict(update, files=hashes)
    if run_script:
        active['harness_pending'] = True
    files.atomic(record, json.dumps(active, sort_keys=True).encode())
    journal.unlink()
    files.flush(state)
    return finish(status)
