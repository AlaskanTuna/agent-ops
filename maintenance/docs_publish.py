"""Publish a signed snapshot of the workstation's managed docs.

The caller holds the maintenance flock.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from urllib.parse import unquote, urlsplit

import docs_sync
from files import atomic
from signed import sign


NAMESPACE = 'agent-ops-docs'
MAX_REMOVALS = 3


class InvalidDoc(ValueError):
    """A diagnostic safe to display without exposing file contents."""


def _safe(root, key):
    path = root
    for part in key.split('/'):
        path = path/part
        if path.is_symlink():
            raise InvalidDoc(f'symlink in {key}')
        if part in ('', '.', '..', '.git'):
            raise ValueError('unsafe path')
    return path


def _source(home, key):
    _safe(home, '.' + key)
    try:
        return docs_sync.target(key, home)
    except ValueError:
        raise InvalidDoc(f'invalid source {key}')


def collect(home: Path, skills: list[str]) -> dict[str, bytes]:
    keys = ['agents/AGENTS.md', 'claude/CLAUDE.md', 'claude/RTK.md']
    docs = _safe(home, '.agents/docs')
    if docs.exists():
        keys.extend('agents/docs/' + path.name for path in docs.iterdir()
                    if path.name.endswith('.md'))

    def unreadable(error):
        raise error

    for name in skills:
        if not docs_sync._safe_name(name) or name.startswith('.'):
            raise InvalidDoc(f'invalid doc-skills entry {name}')
        root = _safe(home, '.agents/skills/' + name)
        if not _safe(home, f'.agents/skills/{name}/SKILL.md').is_file():
            raise InvalidDoc(f'missing skill {name}/SKILL.md')
        for directory, dirs, names in os.walk(root, onerror=unreadable):
            dirs[:] = [part for part in dirs if not part.startswith('.')]
            for part in dirs:
                _safe(home, str((Path(directory)/part).relative_to(home)))
            keys.extend(str((Path(directory)/part).relative_to(home))[1:]
                        for part in names if not part.startswith('.'))
    files = {}
    for key in sorted(keys):
        if '.bak' in key:
            continue
        path = _source(home, key)
        if path.is_file():
            if path.stat().st_size > 200 * 1024:
                raise InvalidDoc(f'file too large: {key}')
            data = path.read_bytes()
            if b'@HOME@' in data:
                raise InvalidDoc(f'literal @HOME@ in {key}')
            files[key] = data.replace(os.fsencode(home), b'@HOME@')
    return files


def _links(data):
    lines = []
    fence = None
    for line in os.fsdecode(data).splitlines():
        if fence:
            if re.fullmatch(r' {0,3}' + fence[0] + '{%d,}' % len(fence) + r'\s*', line):
                fence = None
            continue
        start = re.match(r' {0,3}(`{3,}|~{3,})', line)
        if start:
            fence = start[1]
        else:
            lines.append(line)
    text = re.sub(r'(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)', '', '\n'.join(lines), flags=re.S)
    return re.findall(r'(?:\]\(|^ {0,3}\[[^\]]+\]:)\s*(?:<([^>]+)>|([^\s)]+))', text, re.M)


def _broken_link(data, path, home, files, third_party):
    for bracketed, plain in _links(data):
        url = urlsplit(bracketed or plain)
        if url.scheme or url.netloc or not url.path:
            continue
        target = unquote(url.path).replace('@HOME@', str(home))
        if target.startswith('~/'):
            target = str(home/target[2:])
        dest = Path(os.path.normpath(path.parent/target))
        if not dest.exists():
            return 'missing file'
        if not dest.is_file() or not dest.is_relative_to(home):
            continue
        name = dest.relative_to(home).as_posix()
        if not name.startswith(('.agents/', '.claude/')) or name[1:] in files:
            continue
        if name.startswith(('.agents/bin/', '.claude/bin/')):
            continue
        if any(name.startswith(f'{base}/skills/{skill}/')
               for base in ('.agents', '.claude') for skill in third_party):
            continue
        return name


def check(files: dict[str, bytes], previous: dict, home: Path, third_party=()) -> str | None:
    removed = len(previous.get('files', {}).keys() - files.keys())
    if removed > MAX_REMOVALS:
        return f'{removed} files removed'
    for key, data in files.items():
        path = _source(home, key)
        if not data.strip():
            return f'empty file {key}'
        if len(data) > 200 * 1024:
            return f'file too large: {key}'
        if key.endswith('.md'):
            broken = _broken_link(data, path, home, files, third_party)
            if broken:
                return f'broken link in {key}: {broken}'
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        for key, data in files.items():
            target = _safe(root, key)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        try:
            scan = subprocess.run(['gitleaks', 'dir', '--redact', '--ignore-gitleaks-allow',
                                   '--exit-code', '42', '--report-format', 'json',
                                   '--report-path', '-', '.'],
                                  cwd=root, capture_output=True, timeout=55)
        except (OSError, subprocess.TimeoutExpired):
            return 'gitleaks unavailable for docs.json'
        if scan.returncode == 42:
            for finding in json.loads(scan.stdout):
                key = str(Path(finding['File']))
                if key in files:
                    return f'secret in {key}'
        if scan.returncode:
            return 'gitleaks failed for docs.json'
    return None


def _git(cwd, *args):
    env = dict(os.environ, GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null',
               GIT_TERMINAL_PROMPT='0', GIT_LITERAL_PATHSPECS='1')
    return subprocess.run(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
                           '-c', 'core.autocrlf=false', '-c', 'credential.helper=', '-c',
                           'credential.helper=!gh auth git-credential', *args],
                          cwd=cwd, check=True, capture_output=True, timeout=55, env=env).stdout


def push(clone: Path, paths: list[str], message: str) -> None:
    _git(clone, 'add', '-f', '--', *paths)
    _git(clone, '-c', 'user.name=Maintenance', '-c', 'user.email=maintenance',
         'commit', '-m', message, '--', *paths)
    manifest = json.loads((clone/'docs.json').read_bytes())
    for key, entry in manifest['files'].items():
        try:
            data = _git(clone, 'cat-file', 'blob', 'HEAD:files/' + key)
        except subprocess.CalledProcessError:
            raise InvalidDoc(f'missing blob for {key}')
        if hashlib.sha256(data).hexdigest() != entry['sha256']:
            raise InvalidDoc(f'hash mismatch for {key}')
    _git(clone, 'push', 'origin', 'HEAD:main')


def _verify(path, cfg):
    subprocess.run(['ssh-keygen', '-Y', 'verify', '-f', cfg/'signers', '-I', 'release',
                    '-n', NAMESPACE, '-s', str(path) + '.sig'], input=path.read_bytes(),
                   check=True, capture_output=True, timeout=55)


def _inputs(home, cfg):
    lock = _safe(home, '.agents/.skill-lock.json')
    third_party = list(json.loads(lock.read_bytes())['skills']) if lock.exists() else []
    for name in third_party:
        if not docs_sync._safe_name(name):
            raise InvalidDoc(f'invalid third_party name {name}')
    third_party.sort()
    config = cfg/'doc-skills'
    skills = config.read_text().splitlines() if config.exists() else []
    skills = [name.strip() for name in skills if name.strip()]
    for name in skills:
        if name in third_party:
            raise InvalidDoc(f'{name} in both doc-skills and skill lock')
    return collect(home, skills), third_party


def _publish(home, cfg, clone, now):
    origin = (cfg/'origin').read_text().strip()
    if origin.startswith('git@') and ':' in origin:
        host, repo = origin[4:].split(':', 1)
        origin = f'https://{host}/{repo}'
    # Only remote main counts. A failed push or crash leaves no local revision to reuse.
    try:
        _git(clone, 'clone', '--quiet', '--depth', '1', '--no-single-branch',
             '--no-local', '--', origin, '.')
    except subprocess.SubprocessError:
        return {'state': 'retry', 'reason': 'could not clone docs remote'}
    if _git(clone, 'branch', '--remotes'):
        _git(clone, 'switch', 'main')
    manifest = _safe(clone, 'docs.json')
    _safe(clone, 'docs.json.sig')
    previous = {'revision': 0, 'files': {}}
    if manifest.exists():
        try:
            _verify(manifest, cfg)
        except subprocess.CalledProcessError:
            raise InvalidDoc('bad remote signature for docs.json.sig')
        previous = json.loads(manifest.read_bytes())

    record = clone.parent/'docs-published.json'
    saved = json.loads(record.read_bytes()) if record.exists() else {}
    highest = saved.get('revision', 0)
    if highest and not manifest.exists():
        raise InvalidDoc('missing remote docs.json')
    if previous['revision'] < highest:
        raise InvalidDoc('remote docs.json revision went backwards')
    if previous['revision'] > highest:
        saved['revision'] = previous['revision']
        atomic(record, json.dumps(saved).encode())

    try:
        files, third_party = _inputs(home, cfg)
    except OSError as error:
        name = Path(error.filename or 'docs')
        if name.is_relative_to(home):
            name = name.relative_to(home)
        else:
            name = name.name
        raise InvalidDoc(f'unreadable source {name}')
    entries = {key: {'sha256': hashlib.sha256(data).hexdigest(), 'mode': 420}
               for key, data in files.items()}
    old = previous['files']
    missing = saved.get('missing', {})
    removed = {key: missing.get(key, now) for key in sorted(old.keys() - entries.keys())}
    if removed != missing:
        saved['missing'] = removed
        atomic(record, json.dumps(saved).encode())
    if entries == old and third_party == previous.get('third_party', []):
        return {'state': 'current', 'reason': ''}
    # Mass removals need an immediate hold, even during the quiet period.
    if len(removed) <= MAX_REMOVALS:
        for key, since in removed.items():
            if now - since < 1800:
                return {'state': 'waiting', 'reason': f'recent removal of {key}'}
        for key, entry in entries.items():
            if entry == old.get(key):
                continue
            info = _source(home, key).stat()
            if now - max(info.st_mtime, info.st_ctime) < 1800:
                return {'state': 'waiting', 'reason': f'recent edit in {key}'}
    problem = check(files, previous, home, third_party)
    if problem:
        return {'state': 'held', 'reason': problem}

    paths = ['docs.json', 'docs.json.sig']
    for key in old.keys() | files.keys():
        if entries.get(key) == old.get(key):
            continue
        name = 'files/' + key
        target = _safe(clone, name)
        if key in files:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(files[key])
        else:
            target.unlink()
        paths.append(name)
    revision = previous['revision'] + 1
    obj = {'schema': 1, 'revision': revision, 'files': entries, 'third_party': third_party}
    manifest.write_text(json.dumps(obj, sort_keys=True) + '\n')
    sign(manifest, NAMESPACE, cfg/'publisher')
    _verify(manifest, cfg)
    try:
        push(clone, paths, f'Publish docs revision {revision}')
    except subprocess.SubprocessError as error:
        if 'push' not in error.cmd:
            raise
        return {'state': 'retry', 'reason': 'could not push docs revision'}
    atomic(record, json.dumps({'revision': revision}).encode())
    return {'state': 'published', 'reason': ''}


def tick(home: Path, cfg: Path, state: Path, now: float) -> dict:
    """Return published, current, waiting, held or retry with a reason."""
    try:
        clone = state/'docs-clone'
        if clone.exists():
            shutil.rmtree(clone)
        clone.mkdir(parents=True)
        return _publish(home, cfg, clone, now)
    except InvalidDoc as error:
        return {'state': 'held', 'reason': str(error)}
    except ValueError:
        return {'state': 'held', 'reason': 'invalid docs.json or docs input'}
    except (OSError, subprocess.SubprocessError, KeyError, TypeError):
        return {'state': 'held', 'reason': 'could not publish or verify docs.json'}
