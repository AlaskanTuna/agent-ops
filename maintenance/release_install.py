"""Install a verified bundle under the caller's maintenance lock."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile

from files import atomic, flush
from signed import accept


def _busy(home):
    for lease in (home/'.local/share/agent-ops/fanout/run').glob('*.lease'):
        try:
            pid = json.loads(lease.read_bytes())['pid']
            if type(pid) is int and pid > 0:
                os.kill(pid, 0)
                return True
        except PermissionError:
            return True
        except (FileNotFoundError, ProcessLookupError, ValueError, KeyError, TypeError, OverflowError):
            continue
    return False


def _run(home, *args):
    return subprocess.run(args, cwd=home, env=dict(os.environ, HOME=str(home)),
                          capture_output=True, timeout=90)


def _doctor(home, command):
    result = _run(home, command, 'doctor')
    failures = {line[5:].partition(':')[0].strip()
                for line in result.stdout.decode().splitlines() if line.startswith('FAIL ')}
    if result.returncode != 1 or not failures:
        result.check_returncode()
    return failures


def doctor_failures(home: Path) -> set[str]:
    command = home/'.local/lib/agent-ops/fanout/current/fanout'
    return _doctor(home, command) if command.exists() else set()


def _link(link, target):
    with tempfile.TemporaryDirectory(dir=link.parent) as tmp:
        new = Path(tmp)/'link'
        new.symlink_to(target)
        os.replace(new, link)
        flush(link.parent)


def _same_tree(source, dest):
    for item in source.rglob('*'):
        other = dest/item.relative_to(source)
        if other.is_symlink() or item.is_dir() != other.is_dir():
            return False
        if item.is_file() and (not other.is_file() or item.read_bytes() != other.read_bytes()):
            return False
    return all((source/item.relative_to(dest)).exists() or '__pycache__' in item.parts
               for item in dest.rglob('*'))


def _extract(archive, lib, entry):
    # Stage on the destination filesystem. Only complete trees become visible.
    with tempfile.TemporaryDirectory(dir=lib) as tmp:
        root = Path(tmp)
        with tarfile.open(archive) as tar:
            for item in tar:
                path = Path(item.name)
                if (not (item.isfile() or item.isdir()) or '..' in path.parts
                        or not path.parts or path.parts[0] not in ('fanout', 'maintenance')):
                    raise ValueError('unsafe archive')
            tar.extractall(root, filter='data')
        for part in ('maintenance', 'fanout'):
            if entry.get(part):
                dest = lib/part/entry[part]
                if dest.is_symlink() or (dest.exists() and not _same_tree(root/part, dest)):
                    raise ValueError('invalid destination')
                if not dest.exists():
                    os.replace(root/part, dest)
                    flush(dest.parent)


def _read(path):
    return json.loads(path.read_bytes()) if path.exists() else {}


def _save(path, data):
    atomic(path, json.dumps(data).encode())


def _snapshot(lib, agent, state):
    maintenance = agent.resolve(strict=True).parent
    current = lib/'fanout/current'
    fanout = current.resolve(strict=True) if current.is_symlink() else None
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode='w:gz', dereference=True) as tar:
        tar.add(maintenance, 'maintenance')
        if fanout:
            tar.add(fanout, 'fanout')
    atomic(state/'initial.tar.gz', data.getvalue())
    return dict(build=fanout.name if fanout else maintenance.name,
                maintenance=maintenance.name, fanout=fanout.name if fanout else None,
                archive='initial.tar.gz')


def _restore(home, state, entry):
    lib = home/'.local/lib/agent-ops'
    missing = {part: entry[part] for part in ('fanout', 'maintenance')
               if entry[part] and not (lib/part/entry[part]).exists()}
    if missing:
        _extract(state/entry['archive'], lib, missing)
    if entry['fanout']:
        _link(lib/'fanout/current', lib/'fanout'/entry['fanout'])
    _link(home/'.local/bin/agent-ops', lib/'maintenance'/entry['maintenance']/'maintain.py')


def rollback(home: Path, state: Path) -> str:
    path = state/'builds.json'
    builds = _read(path)
    if 'pending' in builds:
        builds.pop('pending')
    else:
        builds['live'], builds['previous'] = builds['previous'], builds['live']
    _restore(home, state, builds['live'])
    _save(path, builds)
    return builds['live']['build']


def _validate_build(build):
    if not isinstance(build, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*', build) or build == 'current':
        raise ValueError('invalid build')


def install(archive: Path, build: str, home: Path, state: Path) -> dict:
    _validate_build(build)
    lib = home/'.local/lib/agent-ops'
    agent = home/'.local/bin/agent-ops'
    current = lib/'fanout/current'
    state.mkdir(parents=True, exist_ok=True)
    path = state/'builds.json'
    builds = _read(path)
    if current.is_symlink() and _busy(home):
        return dict(state='waiting', build=build)
    # A killed installer may already have switched current and pruned its
    # predecessor. Restore the original baseline before trying again.
    if 'pending' in builds:
        rollback(home, state)
        builds = _read(path)
    live = builds.get('live')
    name = 'agent-ops-' + build + '.tar.gz'
    candidate = dict(build=build, archive=name, maintenance=build,
                     fanout=build if current.is_symlink() else None)
    _extract(archive, lib, candidate)
    if live and live['archive'] == name:
        return dict(state='installed', build=build)
    if not live:
        live = _snapshot(lib, agent, state)
    previous = builds.get('previous', {}).get('archive')
    atomic(state/name, archive.read_bytes())
    _save(path, dict(builds, live=live, pending=candidate))
    maintain = lib/'maintenance'/build/'maintain.py'
    try:
        _run(home, maintain, 'sync', '--dry-run', '--local').check_returncode()
        if candidate['fanout']:
            baseline = doctor_failures(home)
            dest = lib/'fanout'/build
            if _doctor(home, dest/'fanout') - baseline:
                raise ValueError('doctor regression')
            _run(home, dest/'install.sh').check_returncode()
            if current.resolve() != dest:
                _link(current, dest)
            if doctor_failures(home) - baseline:
                raise ValueError('doctor regression')
        _link(agent, maintain)
        _save(path, dict(previous=live, live=candidate))
    except (OSError, subprocess.SubprocessError, ValueError):
        _restore(home, state, live)
        _save(path, dict(builds, live=live))
        if name != previous:
            (state/name).unlink(missing_ok=True)
        return dict(state='rolled back', build=build)
    if previous and previous != name:
        (state/previous).unlink(missing_ok=True)
    return dict(state='installed', build=build)


def sync(repo, home, state) -> dict:
    manifest, sha = repo.verified('release.json', 'agent-ops-release')
    build = manifest.get('build')
    _validate_build(build)
    if (manifest.get('schema') != 1 or type(manifest.get('schema')) is not int
            or type(manifest.get('revision')) is not int or type(manifest.get('size')) is not int
            or manifest['size'] < 1 or not isinstance(manifest.get('commit'), str)
            or not re.fullmatch('[0-9a-f]{40}', manifest['commit'])
            or not isinstance(manifest.get('sha256'), str)
            or not re.fullmatch('[0-9a-f]{64}', manifest['sha256'])):
        raise ValueError('schema')
    path = state/'release.json'
    active = _read(path)
    if not accept(manifest, sha, active) and active['state'] != 'waiting':
        return active
    revision = manifest['revision']
    name = 'agent-ops-' + build + '.tar.gz'
    data = _run(home, 'gh', 'release', 'download', f'r{revision}', '--repo',
                'AlaskanTuna/agent-ops', '--pattern', name, '--output', '-')
    data.check_returncode()
    if len(data.stdout) != manifest['size'] or hashlib.sha256(data.stdout).hexdigest() != manifest['sha256']:
        raise ValueError('hash mismatch')
    state.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=state) as tmp:
        archive = Path(tmp)/name
        archive.write_bytes(data.stdout)
        result = install(archive, build, home, state)
    result.update(revision=revision, sha=sha)
    _save(path, result)
    return result
