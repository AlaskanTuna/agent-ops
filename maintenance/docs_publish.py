"""Publish a signed snapshot of the workstation's managed docs."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import unquote, urlsplit

from signed import sign


NAMESPACE = 'agent-ops-docs'


class InvalidDoc(ValueError):
    """A diagnostic safe to display without exposing file contents."""


def _safe(root, key):
    path = root
    for part in key.split('/'):
        path = path/part
        if part in ('', '.', '..', '.git') or path.is_symlink():
            raise ValueError('unsafe path')
    return path


def _source(home, key):
    return _safe(home, '.' + key)


def collect(home: Path, skills: list[str]) -> dict[str, bytes]:
    keys = ['agents/AGENTS.md', 'claude/CLAUDE.md', 'claude/RTK.md']
    docs = _safe(home, '.agents/docs')
    keys.extend('agents/docs/' + path.name for path in docs.glob('*.md'))
    for name in skills:
        if not re.fullmatch(r'[\w.-]+', name):
            raise ValueError('invalid doc-skills')
        root = _safe(home, '.agents/skills/' + name)
        keys.extend(str(path.relative_to(home))[1:] for path in root.rglob('*')
                    if not path.is_dir())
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


def _broken_link(data, path, home):
    for link in re.findall(rb'\]\(\s*<?([^\s>)]+)', data):
        url = urlsplit(os.fsdecode(link))
        if url.scheme or url.netloc or not url.path:
            continue
        target = unquote(url.path).replace('@HOME@', str(home))
        if target.startswith('~/'):
            target = str(home/target[2:])
        if not (path.parent/target).exists():
            return True
    return False


def check(files: dict[str, bytes], previous: dict, home: Path) -> str | None:
    removed = len(previous.get('files', {}).keys() - files.keys())
    if removed > 3:
        return f'{removed} files removed'
    for key, data in files.items():
        path = _source(home, key)
        if not data.strip():
            return f'empty file {key}'
        if len(data) > 200 * 1024:
            return f'file too large: {key}'
        if key.endswith('.md') and _broken_link(data, path, home):
            return f'broken link in {key}'
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        for key, data in files.items():
            target = _safe(root, key)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        try:
            scan = subprocess.run(['gitleaks', 'dir', '--redact', '--exit-code', '42',
                                   '--report-format', 'json', '--report-path', '-', '.'],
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
    env = dict(os.environ, GIT_TERMINAL_PROMPT='0', GIT_LITERAL_PATHSPECS='1')
    return subprocess.run(['git', '-c', 'credential.helper=', '-c',
                           'credential.helper=!gh auth git-credential', *args],
                          cwd=cwd, check=True, capture_output=True, timeout=55, env=env).stdout


def push(clone: Path, paths: list[str], message: str) -> None:
    _git(clone, 'add', '-f', '--', *paths)
    _git(clone, '-c', 'user.name=Maintenance', '-c', 'user.email=maintenance',
         'commit', '-m', message, '--', *paths)
    _git(clone, 'push', 'origin', 'HEAD:main')


def _verify(path, cfg):
    subprocess.run(['ssh-keygen', '-Y', 'verify', '-f', cfg/'signers', '-I', 'release',
                    '-n', NAMESPACE, '-s', str(path) + '.sig'], input=path.read_bytes(),
                   check=True, capture_output=True, timeout=55)


def _publish(home, cfg, clone, now):
    origin = (cfg/'origin').read_text().strip()
    if origin.startswith('git@') and ':' in origin:
        host, repo = origin[4:].split(':', 1)
        origin = f'https://{host}/{repo}'
    # Only remote main counts. A failed push or crash leaves no local revision to reuse.
    _git(clone, 'clone', '--quiet', '--', origin, '.')
    if _git(clone, 'branch', '--remotes'):
        _git(clone, 'switch', 'main')
    manifest = _safe(clone, 'docs.json')
    _safe(clone, 'docs.json.sig')
    previous = {'revision': 0, 'files': {}}
    if manifest.exists():
        _verify(manifest, cfg)
        previous = json.loads(manifest.read_bytes())

    lock = _safe(home, '.agents/.skill-lock.json')
    third_party = sorted(json.loads(lock.read_bytes())['skills']) if lock.exists() else []
    config = cfg/'doc-skills'
    skills = config.read_text().split() if config.exists() else []
    files = collect(home, [name for name in skills if name not in third_party])
    entries = {key: {'sha256': hashlib.sha256(data).hexdigest(), 'mode': 420}
               for key, data in files.items()}
    old = previous['files']
    if entries == old and third_party == previous.get('third_party', []):
        return {'state': 'current', 'reason': ''}
    for key, entry in entries.items():
        if entry != old.get(key) and now - _source(home, key).stat().st_mtime < 1800:
            return {'state': 'waiting', 'reason': f'recent edit in {key}'}
    problem = check(files, previous, home)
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
    push(clone, paths, f'Publish docs revision {revision}')
    return {'state': 'published', 'reason': ''}


def tick(home: Path, cfg: Path, state: Path, now: float) -> dict:
    try:
        state.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=state) as directory:
            return _publish(home, cfg, Path(directory), now)
    except InvalidDoc as error:
        return {'state': 'held', 'reason': str(error)}
    except ValueError:
        return {'state': 'held', 'reason': 'invalid docs.json or docs input'}
    except (OSError, subprocess.SubprocessError, KeyError, TypeError):
        return {'state': 'held', 'reason': 'could not publish or verify docs.json'}
