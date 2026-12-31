"""Install a verified bundle under the caller's maintenance lock."""
from contextlib import contextmanager
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tarfile
import tempfile
import urllib.request
import uuid
from urllib.parse import urlsplit

from files import atomic, flush
from signed import accept


def _busy(home):
    for lease in (home/'.local/share/agent-ops/fanout/run').glob('*.lease'):
        try:
            job = json.loads(lease.read_bytes())
            pid = job['pid']
            if type(pid) is int and pid > 0:
                try:
                    os.kill(pid, 0)
                except PermissionError:
                    pass
                if not job.get('startTicks'):
                    return True
                stat = Path(f'/proc/{pid}/stat').read_bytes()
                if int(stat.rsplit(b')', 1)[1].split()[19]) == job['startTicks']:
                    return True
        except PermissionError:
            return True
        except (IndexError, FileNotFoundError, ProcessLookupError, ValueError, KeyError, TypeError, OverflowError):
            continue
    return False


class _DeadlineExpired(TimeoutError):
    pass


@contextmanager
def _deadline():
    # The maintenance CLI runs on the main thread. Cover blocking reads and
    # signature checks as well as the commands we launch ourselves.
    def expired(signum, frame):
        raise _DeadlineExpired('install deadline')

    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, 240)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def _run(home, *args, restoring=False):
    remaining = signal.getitimer(signal.ITIMER_REAL)[0]
    # Keep time for the old installer if a candidate command hangs.
    timeout = remaining if restoring else remaining - 20
    if remaining and timeout <= 0:
        raise _DeadlineExpired('install deadline')
    return subprocess.run(args, cwd=home, env=dict(os.environ, HOME=str(home)),
                          capture_output=True, timeout=timeout if remaining else 30)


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
    with tempfile.TemporaryDirectory(dir=link.parent, prefix='.install-') as tmp:
        new = Path(tmp)/'link'
        new.symlink_to(target)
        os.replace(new, link)
        flush(link.parent)


def _same_tree(source, dest):
    for item in source.rglob('*'):
        other = dest/item.relative_to(source)
        if other.is_symlink() or item.is_dir() != other.is_dir():
            return False
        if item.is_file() and (not other.is_file()
                               or (item.stat().st_mode ^ other.stat().st_mode) & 0o111
                               or item.read_bytes() != other.read_bytes()):
            return False
    return all((source/item.relative_to(dest)).exists() or '__pycache__' in item.parts
               for item in dest.rglob('*'))


def _extract(archive, lib, entry):
    # Stage on the destination filesystem. Only complete trees become visible.
    with tempfile.TemporaryDirectory(dir=lib, prefix='.install-') as tmp:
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
                if dest.is_symlink():
                    raise ValueError('invalid destination')
                if dest.exists() and not _same_tree(root/part, dest):
                    if dest in ((lib/'fanout/current').resolve(),
                                (lib.parent.parent/'bin/agent-ops').resolve().parent):
                        raise ValueError('live destination')
                    shutil.rmtree(dest)
                if not dest.exists():
                    for directory, _, files in os.walk(root/part, topdown=False):
                        for file in files:
                            with (Path(directory)/file).open('rb') as stream:
                                os.fsync(stream.fileno())
                        flush(directory)
                    os.replace(root/part, dest)
                    flush(dest.parent)


def _read(path):
    return json.loads(path.read_bytes()) if path.exists() else {}


def _save(path, data):
    atomic(path, json.dumps(data).encode())


def _snapshot(maintenance, fanout, state):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode='w:gz', dereference=True) as tar:
        tar.add(maintenance, 'maintenance')
        if fanout:
            tar.add(fanout, 'fanout')
    name = f'snapshot-{uuid.uuid4().hex}.tar.gz'
    atomic(state/name, data.getvalue())
    return dict(build=fanout.name if fanout else maintenance.name,
                maintenance=maintenance.name, fanout=fanout.name if fanout else None,
                archive=name)


def _restore(home, state, builds):
    entry = builds['live']
    lib = home/'.local/lib/agent-ops'
    missing = {part: entry[part] for part in ('fanout', 'maintenance')
               if entry[part] and not (lib/part/entry[part]).exists()}
    if missing:
        _extract(state/entry['archive'], lib, missing)
    fanout = lib/'fanout'/entry['fanout'] if entry['fanout'] else None
    failure = None
    try:
        if fanout and (fanout/'install.sh').exists():
            _run(home, fanout/'install.sh', restoring=True).check_returncode()
    except (OSError, subprocess.SubprocessError) as error:
        failure = error
    finally:
        if fanout:
            _link(lib/'fanout/current', fanout)
        _link(home/'.local/bin/agent-ops', lib/'maintenance'/entry['maintenance']/'maintain.py')
    _save(state/'builds.json', builds)
    if failure:
        raise failure


def rollback(home: Path, state: Path, leaving: str) -> str:
    path = state/'builds.json'
    builds = _read(path)
    if 'pending' in builds:
        if builds['pending']['build'] != leaving:
            return builds['live']['build']
        builds.pop('pending')
    elif builds['live']['build'] == leaving and 'previous' in builds:
        builds['live'], builds['previous'] = builds['previous'], builds['live']
    else:
        return builds['live']['build']
    _restore(home, state, builds)
    return builds['live']['build']


def recover(home: Path, state: Path) -> str | None:
    pending = _read(state/'builds.json').get('pending')
    if pending:
        return rollback(home, state, pending['build'])
    return None


def _validate_build(build):
    if not isinstance(build, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*', build) or build == 'current':
        raise ValueError('invalid build')


def install(archive: Path, build: str, home: Path, state: Path) -> dict:
    with _deadline():
        try:
            recover(home, state)
            return _install(archive, build, home, state)
        except (OSError, subprocess.TimeoutExpired) as error:
            return dict(state='retry', build=build, reason=type(error).__name__)


def _install(archive, build, home, state):
    _validate_build(build)
    lib = home/'.local/lib/agent-ops'
    agent = home/'.local/bin/agent-ops'
    current = lib/'fanout/current'
    for parent in (lib, current.parent, agent.parent):
        for stray in parent.glob('.install-*'):
            if stray.is_dir() and not stray.is_symlink():
                shutil.rmtree(stray)
    state.mkdir(parents=True, exist_ok=True)
    path = state/'builds.json'
    builds = _read(path)
    maintenance = agent.resolve(strict=True).parent
    fanout = current.resolve(strict=True) if current.is_symlink() else None
    waiting = dict(state='waiting', build=build, reason='fanout busy')
    if fanout and _busy(home):
        return waiting
    live = builds.get('live')
    name = 'agent-ops-' + build + '.tar.gz'
    candidate = dict(build=build, archive=name, maintenance=build,
                     fanout=build if fanout else None)
    _extract(archive, lib, candidate)
    if (not live or live['maintenance'] != maintenance.name
            or live['fanout'] != (fanout.name if fanout else None)):
        replaced = live
        live = _snapshot(maintenance, fanout, state)
        builds['live'] = live
        _save(path, builds)
        if replaced and replaced['archive'] != builds.get('previous', {}).get('archive'):
            (state/replaced['archive']).unlink(missing_ok=True)
    if live == candidate:
        return dict(state='installed', build=build)
    maintain = lib/'maintenance'/build/'maintain.py'
    activating = False
    step = 'selftest'
    try:
        _run(home, maintain, 'selftest', '--local').check_returncode()
        if fanout:
            try:
                baseline = doctor_failures(home)
            except _DeadlineExpired:
                raise
            except (OSError, subprocess.SubprocessError, UnicodeError):
                baseline = set()
            dest = lib/'fanout'/build
            step = 'doctor'
            if _doctor(home, dest/'fanout') - baseline:
                raise ValueError('doctor regression')
        atomic(state/name, archive.read_bytes())
        activating = True
        _save(path, dict(builds, pending=candidate))
        if fanout:
            if _busy(home):
                _save(path, builds)
                return waiting
            step = 'install.sh'
            _run(home, dest/'install.sh').check_returncode()
            _link(current, dest)
            step = 'doctor'
            if doctor_failures(home) - baseline:
                raise ValueError('doctor regression')
        _link(agent, maintain)
        _save(path, dict(previous=live, live=candidate))
    except BaseException as error:
        reason = step + ' failed'
        if activating:
            try:
                _restore(home, state, builds)
            except subprocess.CalledProcessError:
                reason += ', restore install.sh failed'
            except (OSError, subprocess.TimeoutExpired) as restore_error:
                if not isinstance(error, Exception):
                    raise error from restore_error
                return dict(state='retry', build=build, reason='restore ' + type(restore_error).__name__)
        if isinstance(error, (subprocess.CalledProcessError, ValueError)):
            if name != builds.get('previous', {}).get('archive'):
                (state/name).unlink(missing_ok=True)
            return dict(state='rolled back', build=build, reason=reason)
        raise
    for old in builds.values():
        if old['archive'] not in (name, live['archive']):
            (state/old['archive']).unlink(missing_ok=True)
    return dict(state='installed', build=build)


class _HTTPSRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urlsplit(newurl).scheme != 'https':
            raise ValueError('https required')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download(url, archive, size):
    if urlsplit(url).scheme != 'https':
        raise ValueError('https required')
    opener = urllib.request.build_opener(_HTTPSRedirect())
    with opener.open(url, timeout=55) as response, archive.open('wb') as output:
        while chunk := response.read(min(65536, size + 1)):
            size -= len(chunk)
            if size < 0:
                raise ValueError('hash mismatch')
            output.write(chunk)


def sync(repo, home, state) -> dict:
    with _deadline():
        try:
            return _sync(repo, home, state)
        except (OSError, subprocess.TimeoutExpired) as error:
            return dict(state='retry', reason=type(error).__name__)


def _sync(repo, home, state):
    recover(home, state)
    manifest, sha = repo.verified('release.json', 'agent-ops-release')
    build = manifest.get('build')
    _validate_build(build)
    if (manifest.get('schema') != 1 or type(manifest.get('schema')) is not int
            or type(manifest.get('revision')) is not int or type(manifest.get('size')) is not int
            or not 1 <= manifest['size'] <= 20 * 1024 * 1024 or not isinstance(manifest.get('commit'), str)
            or not re.fullmatch('[0-9a-f]{40}', manifest['commit'])
            or not isinstance(manifest.get('sha256'), str)
            or not re.fullmatch('[0-9a-f]{64}', manifest['sha256'])):
        raise ValueError('schema')
    path = state/'release.json'
    active = _read(path)
    if not accept(manifest, sha, active) and active['state'] not in ('waiting', 'retry'):
        return active
    revision = manifest['revision']
    name = 'agent-ops-' + build + '.tar.gz'
    url = f'https://github.com/AlaskanTuna/agent-ops/releases/download/r{revision}/{name}'
    state.mkdir(parents=True, exist_ok=True)
    try:
        if _busy(home):
            result = dict(state='waiting', build=build, reason='fanout busy')
        else:
            with tempfile.TemporaryDirectory(dir=state, prefix='.download-') as tmp:
                archive = Path(tmp)/name
                _download(url, archive, manifest['size'])
                with archive.open('rb') as stream:
                    if (archive.stat().st_size != manifest['size']
                            or hashlib.file_digest(stream, 'sha256').hexdigest() != manifest['sha256']):
                        raise ValueError('hash mismatch')
                result = _install(archive, build, home, state)
    except (OSError, subprocess.TimeoutExpired) as error:
        result = dict(state='retry', build=build, reason=type(error).__name__)
    result.update(revision=revision, sha=sha)
    _save(path, result)
    return result
