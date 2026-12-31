"""Publish a signed snapshot of the workstation's managed docs.

The caller holds the maintenance flock.
"""
from collections.abc import Callable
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
from signed import BLOB_LIMIT, sign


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
            dirs[:] = [part for part in dirs if not part.startswith('.') and part != '__pycache__']
            for part in dirs:
                _safe(home, str((Path(directory)/part).relative_to(home)))
            keys.extend(str((Path(directory)/part).relative_to(home))[1:]
                        for part in names if not part.startswith('.') and not part.endswith('.pyc'))
    files = {}
    # Leave longer paths alone, such as a sibling folder with the same prefix.
    whole_home = re.compile(rb'(?<![\w.-])' + re.escape(os.fsencode(home)) + rb'(?![\w-]|\.\w)')
    for key in sorted(keys):
        if re.search(r'\.bak(?![A-Za-z])', key):
            continue
        path = _source(home, key)
        if path.is_dir():
            raise InvalidDoc(f'folder in place of {key}')
        if path.is_file():
            if path.stat().st_size > 200 * 1024:
                raise InvalidDoc(f'file too large: {key}')
            data = path.read_bytes()
            if b'@HOME@' in data:
                raise InvalidDoc(f'literal @HOME@ in {key}')
            files[key] = whole_home.sub(b'@HOME@', data)
    return files


def _links(data):
    lines = []
    fence = None
    for line in os.fsdecode(data).expandtabs(4).splitlines():
        if fence:
            if fence.fullmatch(line):
                fence = None
            continue
        start = re.match(r'\s*(`{3,}|~{3,})', line)
        if start and (start[1][0] == '~' or '`' not in line[start.end():]):
            fence = re.compile(r' {0,%d}%s{%d,}\s*' % (start.start(1) + 3, start[1][0], len(start[1])))
        else:
            lines.append(line)
    code = re.compile(r'(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)', re.S)
    target = r'(?:<([^>\n]+)>|([^\s)<>]+))'
    title = r"""(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*$"""
    for paragraph in re.split(r'\n[ \t]*\n', '\n'.join(lines)):
        text = code.sub('', paragraph)
        yield from re.findall(r'\]\(\s*' + target, text)
        yield from re.findall(r'^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*' + target + title, text, re.M)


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
            return f'missing file {url.path}'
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
        if not data.strip():
            return f'empty file {key}'
        if len(data) > 200 * 1024:
            return f'file too large: {key}'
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
    # A link reason quotes the doc, so it must follow the secret scan.
    for key, data in files.items():
        if key.endswith('.md'):
            broken = _broken_link(data, _source(home, key), home, files, third_party)
            if broken:
                return f'broken link in {key}: {broken}'
    return None


def _git(cwd, *args):
    keep = ('HOME', 'PATH', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME')
    env = {key: os.environ[key] for key in keep if key in os.environ}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_ATTR_NOSYSTEM='1',
               GIT_TERMINAL_PROMPT='0', GIT_LITERAL_PATHSPECS='1')
    return subprocess.run(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
                           '-c', 'core.attributesFile=/dev/null', '-c', 'core.autocrlf=false',
                           '-c', 'credential.helper=', '-c',
                           'credential.helper=!gh auth git-credential', *args],
                          cwd=cwd, check=True, capture_output=True, timeout=55, env=env).stdout


def _exact(clone):
    # This file outranks a tracked .gitattributes, so git stores and checks out exact bytes.
    (clone/'.git/info').mkdir(exist_ok=True)
    (clone/'.git/info/attributes').write_text('* -text -eol -ident -filter -working-tree-encoding\n')


def push(clone: Path, files: dict[str, bytes | None], message: str,
         verify: Callable[[], None] | None = None) -> None:
    files = {name: data for name, data in files.items()
             if data is not None or _git(clone, 'ls-files', '--', name)
             or _git(clone, 'ls-tree', 'HEAD', '--', name)}
    _exact(clone)
    if files:
        _git(clone, 'add', '-f', '--', *files)
    if files and _git(clone, 'diff', '--cached', '--name-only', '--', *files):
        _git(clone, '-c', 'user.name=Maintenance', '-c', 'user.email=maintenance',
             'commit', '-m', message, '--', *files)
    for name, intended in files.items():
        if intended is None:
            if _git(clone, 'ls-tree', 'HEAD', '--', name):
                raise InvalidDoc(f'unexpected blob for {name}')
        elif _blob(clone, name) != intended:
            raise InvalidDoc(f'hash mismatch for {name}')
    if verify is not None:
        verify()
    _git(clone, 'push', 'origin', 'HEAD:main')


def _blob(clone, name):
    try:
        return _git(clone, 'cat-file', 'blob', 'HEAD:' + name)
    except subprocess.CalledProcessError:
        raise InvalidDoc(f'missing blob for {name}')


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


PUSH_REASON = 'could not push docs revision'


def _retry(record, saved, clock, now, reason):
    if clock not in saved:
        saved[clock] = now
        atomic(record, json.dumps(saved).encode())
    return {'state': 'held' if now - saved[clock] >= 86400 else 'retry', 'reason': reason}


def _publish(home, cfg, clone, now, record, saved):
    origin = (cfg/'origin').read_text().strip()
    if origin.startswith('git@') and ':' in origin:
        host, repo = origin[4:].split(':', 1)
        origin = f'https://{host}/{repo}'
    # Only remote main counts. A failed push or crash leaves no local revision to reuse.
    try:
        _git(clone, 'clone', '--quiet', '--depth', '1', '--no-single-branch',
             '--no-local', '--no-checkout', '--', origin, '.')
    except subprocess.SubprocessError:
        return _retry(record, saved, 'clone_since', now, 'could not clone docs remote')
    if saved.pop('clone_since', None) is not None:
        atomic(record, json.dumps(saved).encode())
    if _git(clone, 'branch', '--remotes'):
        _exact(clone)
        _git(clone, 'checkout', '--quiet', '--force', 'main')
    manifest = _safe(clone, 'docs.json')
    _safe(clone, 'docs.json.sig')
    previous = {'revision': 0, 'files': {}}
    if manifest.exists():
        try:
            _verify(manifest, cfg)
        except subprocess.CalledProcessError:
            raise InvalidDoc('bad remote signature for docs.json.sig')
        previous = json.loads(manifest.read_bytes())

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
    observed = saved.get('observed')
    missing = saved.get('missing', {}) if observed is not None and 0 <= now - observed <= 7200 else {}
    removed = {key: missing.get(key, now) for key in sorted(old.keys() - entries.keys())}
    if removed or saved.get('missing'):
        saved['observed'] = now
        saved['missing'] = removed
        atomic(record, json.dumps(saved).encode())
    changed = set(removed)
    for key, data in files.items():
        target = _safe(clone, 'files/' + key)
        if entries[key] != old.get(key) or not target.is_file() or target.read_bytes() != data:
            changed.add(key)
    if not changed and third_party == previous.get('third_party', []):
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
            if now - info.st_ctime < 1800 or 0 <= now - info.st_mtime < 1800:
                return {'state': 'waiting', 'reason': f'recent edit in {key}'}
    problem = check(files, previous, home, third_party)
    if problem:
        return {'state': 'held', 'reason': problem}

    changes = {}
    for key in sorted(changed):
        name = 'files/' + key
        target = _safe(clone, name)
        if key in files:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(files[key])
        elif target.exists():
            target.unlink()
        else:
            continue
        changes[name] = files.get(key)
    revision = previous['revision'] + 1
    obj = {'schema': 1, 'revision': revision, 'files': entries, 'third_party': third_party}
    changes['docs.json'] = (json.dumps(obj, sort_keys=True) + '\n').encode()
    if len(changes['docs.json']) >= BLOB_LIMIT:
        raise InvalidDoc('file too large: docs.json')
    manifest.write_bytes(changes['docs.json'])
    sign(manifest, NAMESPACE, cfg/'publisher')
    _verify(manifest, cfg)
    changes['docs.json.sig'] = (clone/'docs.json.sig').read_bytes()

    def verify():
        for key, entry in entries.items():
            data = _blob(clone, 'files/' + key)
            if hashlib.sha256(data).hexdigest() != entry['sha256']:
                raise InvalidDoc(f'hash mismatch for {key}')

    try:
        push(clone, changes, f'Publish docs revision {revision}', verify)
    except subprocess.SubprocessError as error:
        if 'push' not in error.cmd:
            raise
        return _retry(record, saved, 'push_since', now, PUSH_REASON)
    saved.clear()
    saved['revision'] = revision
    atomic(record, json.dumps(saved).encode())
    return {'state': 'published', 'reason': ''}


def tick(home: Path, cfg: Path, state: Path, now: float) -> dict:
    """Return published, current, waiting, held or retry with a reason."""
    try:
        clone = state/'docs-clone'
        if clone.exists():
            shutil.rmtree(clone)
        clone.mkdir(parents=True)
        record = state/'docs-published.json'
        saved = json.loads(record.read_bytes()) if record.exists() else {}
        saved.pop('retry_since', None)  # The old clock did not identify the failed operation.
        result = _publish(home, cfg, clone, now, record, saved)
        if result['state'] == 'current' and saved.pop('push_since', None) is not None:
            atomic(record, json.dumps(saved).encode())
        if result['state'] == 'waiting' and now - saved.get('push_since', now) >= 86400:
            return {'state': 'held', 'reason': PUSH_REASON}
        return result
    except InvalidDoc as error:
        return {'state': 'held', 'reason': str(error)}
    except ValueError:
        return {'state': 'held', 'reason': 'invalid docs.json or docs input'}
    except (OSError, subprocess.SubprocessError, KeyError, TypeError):
        return {'state': 'held', 'reason': 'could not publish or verify docs.json'}
