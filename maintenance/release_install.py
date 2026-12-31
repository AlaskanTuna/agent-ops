"""Install a verified bundle under the caller's maintenance lock."""
from contextlib import contextmanager
import gzip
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
import time
import urllib.request
import uuid
import zlib
from urllib.parse import urlsplit

from files import atomic, flush
from signed import accept

_INSTALL_LIMIT = 60
_DOCTOR_LIMIT = 45
_MARGIN = 20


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


class _DeadlineExpired(Exception):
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
    timeout = remaining if restoring else remaining - _MARGIN
    if remaining and timeout <= 0:
        raise _DeadlineExpired('install deadline')
    limit = {'selftest': 30, 'doctor': _DOCTOR_LIMIT}.get(
        args[1] if len(args) > 1 else None, _INSTALL_LIMIT)
    with subprocess.Popen(args, cwd=home, env=dict(os.environ, HOME=str(home)),
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          start_new_session=True) as child:
        try:
            out, err = child.communicate(timeout=min(limit, timeout) if remaining else limit)
        except BaseException as error:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            if isinstance(error, subprocess.TimeoutExpired) and remaining and timeout < limit:
                raise _DeadlineExpired('install deadline') from error
            raise
        if child.returncode < 0:
            raise InterruptedError('child killed by signal')
        return subprocess.CompletedProcess(args, child.returncode, out, err)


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
    with tempfile.TemporaryDirectory(dir=link.parent, prefix='.agent-ops-install-') as tmp:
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


def _extract(archive, lib, entry, restoring=False):
    # Stage on the destination filesystem. Only complete trees become visible.
    with tempfile.TemporaryDirectory(dir=lib, prefix='.agent-ops-install-') as tmp:
        root = Path(tmp)
        with tarfile.open(archive) as tar:
            for item in tar:
                path = Path(item.name)
                if (not (item.isfile() or item.isdir()) or '..' in path.parts
                        or not path.parts or path.parts[0] not in ('fanout', 'maintenance')):
                    raise ValueError('unsafe archive')
            tar.extractall(root, filter='data')
        # An archive cut between two entries unpacks without an error.
        for part, name in (('maintenance', 'maintain.py'), ('fanout', 'fanout')):
            if entry.get(part) and not (root/part/name).is_file():
                raise ValueError('damaged archive')
        for part in ('maintenance', 'fanout'):
            if entry.get(part):
                dest = lib/part/entry[part]
                if dest.is_symlink():
                    raise ValueError('invalid destination')
                if dest.exists():
                    live = dest.resolve() in ((lib/'fanout/current').resolve(),
                                               (lib.parent.parent/'bin/agent-ops').resolve().parent)
                    if (restoring and live) or _same_tree(root/part, dest):
                        continue
                    if live:
                        raise ValueError('live destination')
                for directory, _, files in os.walk(root/part, topdown=False):
                    for file in files:
                        with (Path(directory)/file).open('rb') as stream:
                            os.fsync(stream.fileno())
                    flush(directory)
                if dest.exists():
                    dest.rename(dest.with_name(f'.{dest.name}-edited-{uuid.uuid4().hex}'))
                os.replace(root/part, dest)
                flush(dest.parent)


class Damaged(Exception):
    pass


def _read(path):
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_bytes())
        if not isinstance(data, dict):
            raise ValueError
        if path.name == 'upkeep.json' and not {'build', 'time'} <= data.keys():
            raise ValueError
        if path.name == 'candidate.json' and not isinstance(data.get('status'), str):
            raise ValueError
        if path.name == 'published.json' and any(not isinstance(data.get(k, {}), dict)
                                                 for k in ('public', 'previous')):
            raise ValueError
        for key in ('revision', 'attempts', 'retry_since', 'restoring', 'time', 'since', 'highest', 'reserved'):
            if key in data and type(data[key]) not in (float, int):
                raise ValueError
        return data
    except (ValueError, RecursionError) as error:
        raise Damaged('damaged ' + path.name) from error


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
    return dict(id=uuid.uuid4().hex, build=fanout.name if fanout else maintenance.name,
                maintenance=maintenance.name, fanout=fanout.name if fanout else None,
                archive=name)


def _builds(state):
    builds = _read(state/'builds.json')
    for key in ('live', 'previous', 'pending'):
        if key in builds and (not isinstance(builds[key], dict)
                              or not {'maintenance', 'fanout', 'archive', 'build'} <= builds[key].keys()):
            raise Damaged('damaged builds.json')
        if key in builds and 'id' not in builds[key]:
            builds[key]['id'] = uuid.uuid4().hex
    if 'probation' in builds:
        probation = builds['probation']
        if (not isinstance(probation, dict) or type(probation.get('failures', 0)) is not int
                or not {'build', 'previous'} <= probation.keys()):
            raise Damaged('damaged builds.json')
    return builds


def _links(home):
    agent = home/'.local/bin/agent-ops'
    current = home/'.local/lib/agent-ops/fanout/current'
    return agent.resolve(), current.resolve() if current.is_symlink() else None


def _targets(home, entry):
    lib = home/'.local/lib/agent-ops'
    agent = lib/'maintenance'/entry['maintenance']/'maintain.py'
    current = lib/'fanout'/entry['fanout'] if entry['fanout'] else None
    return agent, current


def _resolved_targets(home, entry):
    agent, current = _targets(home, entry)
    return agent.resolve(), current.resolve() if current else None


def _restore(home, state, builds):
    entry = builds['live']
    path = state/'builds.json'
    lib = home/'.local/lib/agent-ops'
    agent, fanout = _targets(home, entry)
    attempts = builds.get('restoring', 0)
    exhausted = attempts >= 3
    failure = InterruptedError('restore interrupted') if exhausted else None
    try:
        if not exhausted:
            builds['restoring'] = attempts + 1
            _save(path, builds)
            attempts += 1
        if not exhausted or not agent.parent.is_dir() or (fanout and not fanout.is_dir()):
            _extract(state/entry['archive'], lib, entry, restoring=True)
        if not exhausted and fanout and (fanout/'install.sh').exists():
            _run(home, fanout/'install.sh', restoring=True).check_returncode()
    except Exception as error:
        failure = error
    finally:
        if fanout and fanout.is_dir():
            _link(lib/'fanout/current', fanout)
        if agent.parent.is_dir():
            _link(home/'.local/bin/agent-ops', agent)
    actual, current = _links(home)
    if (not agent.parent.is_dir() or actual != agent.resolve()
            or (fanout and (not fanout.is_dir() or current != fanout.resolve()))):
        raise OSError('restore links incomplete')
    result = release = None
    if failure:
        if isinstance(failure, _DeadlineExpired) and not exhausted:
            builds['restoring'] -= 1
            _save(path, builds)
            raise failure
        if attempts < 3:
            raise failure
        result = dict(state='rolled back', build=builds.get('pending', {}).get('build'),
                      reason='restore ' + type(failure).__name__)
        active = _read(state/'release.json')
        if active and active.get('build') == result['build']:
            # Preserve the limit across a crash between the two state writes.
            release = dict(active, state='retry', attempts=attempts, reason=result['reason'])
            _save(state/'release.json', release)
    builds.pop('restoring', None)
    builds.pop('pending', None)
    _save(path, builds)
    if release:
        release.pop('retry_since', None)
        _save(state/'release.json', dict(release, **result))
    return result


def _rollback(home, state, leaving=None):
    builds = _builds(state)
    pending = builds.get('pending')
    if 'live' not in builds:
        return None, None
    live = builds['live']
    agent, current = _links(home)
    allowed = [_resolved_targets(home, live)]
    if pending:
        allowed.append(_resolved_targets(home, pending))
    if agent not in [a for a, _ in allowed] or current not in [c for _, c in allowed]:
        actual = _snapshot(agent.parent, current, state)
        kept = dict(live=actual)
        if 'previous' in builds or pending:
            kept['previous'] = live if pending else builds['previous']
        _save(state/'builds.json', kept)
        for key in ('previous', 'live', 'pending'):
            if key in builds and builds[key]['archive'] != kept.get('previous', {}).get('archive'):
                (state/builds[key]['archive']).unlink(missing_ok=True)
        return actual['build'], dict(state='installed', build=actual['build'], reason='hand install kept')

    if not pending and leaving is None and not builds.get('restoring'):
        return None, None
    source = pending or live
    if leaving is not None and leaving not in (source['id'], source['build']):
        return live['build'], None
    if not pending and not builds.get('restoring'):
        previous = builds.get('previous')
        if not previous or previous['id'] == live['id']:
            return live['build'], None
        # Consume the previous entry. Repeating rollback cannot swap it back.
        builds = dict(live=previous, pending=live)
    return builds['live']['build'], _restore(home, state, builds)


def rollback(home: Path, state: Path, leaving: str) -> str:
    return _rollback(home, state, leaving)[0]


def recover(home: Path, state: Path) -> str | None:
    return _rollback(home, state)[0]


def recover_build(home, state):
    builds = _builds(state)
    probation = builds.get('probation')
    if not probation:
        return dict(state='current')
    probation['failures'] = probation.get('failures', 0) + 1
    _save(state/'builds.json', builds)
    if probation['failures'] < 3:
        return dict(state='probation')
    if builds.get('pending') or builds.get('restoring'):
        # Undo an unfinished activation first. It hides the build on probation.
        _, kept = _rollback(home, state)
        if kept and kept['state'] == 'installed':
            _save(state/'release.json', dict(_read(state/'release.json'), **kept))
            return kept
    active = _read(state/'release.json')
    result = dict(active, state='rolled back', build=probation['build'], reason='upkeep failed')
    result.pop('retry_since', None)
    # Written first: a kill during the restore then never leaves the failed build marked as installed.
    _save(state/'release.json', result)
    _, kept = _rollback(home, state, probation['build'])
    if kept and kept['state'] == 'installed':
        _save(state/'release.json', dict(active, **kept))
        return kept
    if (home/'.local/bin/agent-ops').resolve().parent.name == probation['build']:
        result.update(state='held', reason='upkeep failed, build still live')
        _save(state/'release.json', result)
    return result


def _resume(home, state, requested=None):
    _cleanup(home, state)
    try:
        _, result = _rollback(home, state)
    except Damaged:
        raise
    except Exception as error:
        return dict(state='retry', reason='restore ' + type(error).__name__)
    if result and (result['state'] == 'installed' or (requested is not None and result['build'] == requested)):
        return result


def _validate_build(build):
    if not isinstance(build, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*', build) or build == 'current':
        raise ValueError('invalid build')


def _cleanup(home, state):
    lib = home/'.local/lib/agent-ops'
    for parent in (lib, lib/'fanout', home/'.local/bin'):
        _remove_dirs(parent, '.agent-ops-install-*')
    _remove_dirs(state, '.download-*')
    builds = _builds(state)
    listed = {builds[key]['archive'] for key in ('previous', 'live', 'pending') if key in builds}
    for snapshot in state.glob('snapshot-*.tar.gz'):
        if snapshot.name not in listed and snapshot.is_file():
            snapshot.unlink()


def _remove_dirs(parent, pattern):
    for stray in parent.glob(pattern):
        if stray.is_dir() and not stray.is_symlink():
            shutil.rmtree(stray)


class ActivationTerminated(SystemExit):
    pass


def _failure(error):
    if isinstance(error, Damaged):
        return dict(state='held', reason=str(error))
    if isinstance(error, (SystemExit, KeyboardInterrupt)):
        raise error
    if isinstance(error, _DeadlineExpired):
        return dict(state='retry', reason='install deadline')
    # The hash already matched, so a bundle that cannot be unpacked was built that way.
    if isinstance(error, (EOFError, zlib.error, gzip.BadGzipFile, tarfile.TarError)):
        return dict(state='rolled back', reason='damaged archive')
    if isinstance(error, ValueError):
        return dict(state='rolled back', reason=str(error) or type(error).__name__)
    return dict(state='retry', reason=type(error).__name__)


def install(archive: Path, build: str, home: Path, state: Path) -> dict:
    try:
        with _deadline():
            return _resume(home, state, build) or _install(archive, build, home, state)
    except BaseException as error:
        return dict(_failure(error), build=build)


def _install(archive, build, home, state):
    _validate_build(build)
    lib = home/'.local/lib/agent-ops'
    agent = home/'.local/bin/agent-ops'
    current = lib/'fanout/current'
    state.mkdir(parents=True, exist_ok=True)
    path = state/'builds.json'
    builds = _builds(state)
    live = builds.get('live')
    if live and _links(home) != _resolved_targets(home, live):
        return dict(state='retry', build=build, reason='links changed')
    maintenance = agent.resolve(strict=True).parent
    fanout = current.resolve(strict=True) if current.is_symlink() else None
    waiting = dict(state='waiting', build=build, reason='fanout busy')
    if fanout and _busy(home):
        return waiting
    name = 'agent-ops-' + build + '.tar.gz'
    candidate = dict(build=build, archive=name, maintenance=build,
                     fanout=build if fanout else None)
    _extract(archive, lib, candidate)
    if not live:
        live = _snapshot(maintenance, fanout, state)
        builds['live'] = live
        _save(path, builds)
    if all(live[key] == value for key, value in candidate.items()):
        return dict(state='installed', build=build)
    candidate['id'] = uuid.uuid4().hex
    result = _activate(home, state, archive, builds, candidate)
    if result:
        return result
    old = builds.get('previous')
    if old and old['archive'] not in (name, live['archive']):
        (state/old['archive']).unlink(missing_ok=True)
    return dict(state='installed', build=build)


def _baseline(home):
    try:
        return doctor_failures(home)
    except (OSError, subprocess.CalledProcessError, UnicodeError):
        return set()


def _activate(home, state, archive, builds, candidate):
    build = candidate['build']
    lib = home/'.local/lib/agent-ops'
    path = state/'builds.json'
    maintain = lib/'maintenance'/build/'maintain.py'
    dest = lib/'fanout'/build
    activating = False
    step = 'selftest'
    try:
        _run(home, maintain, 'selftest', '--local').check_returncode()
        if candidate['fanout']:
            step = 'baseline'
            baseline = _baseline(home)
            step = 'doctor'
            if _doctor(home, dest/'fanout') - baseline:
                raise ValueError('doctor regression')
        atomic(state/candidate['archive'], archive.read_bytes())
        if candidate['fanout']:
            needed = 2 * _INSTALL_LIMIT + _DOCTOR_LIMIT + _MARGIN
            if signal.getitimer(signal.ITIMER_REAL)[0] < needed:
                raise _DeadlineExpired('install deadline')
        _save(path, dict(builds, pending=candidate))
        if candidate['fanout'] and _busy(home):
            _save(path, builds)
            return dict(state='waiting', build=build, reason='fanout busy')
        activating = True
        if candidate['fanout']:
            step = 'install.sh'
            _run(home, dest/'install.sh').check_returncode()
            _link(lib/'fanout/current', dest)
            step = 'doctor'
            if doctor_failures(home) - baseline:
                raise ValueError('doctor regression')
        previous = builds['live']
        _link(lib/'previous', lib/'maintenance'/previous['maintenance'])
        _link(home/'.local/bin/agent-ops', maintain)
        probation = dict(build=build, previous=previous['maintenance'])
        _save(path, dict(previous=previous, live=candidate, probation=probation))
    except BaseException as error:
        result = _activation_failure(home, state, candidate, step, error, activating)
        if result['state'] == 'rolled back' and candidate['archive'] != builds.get('previous', {}).get('archive'):
            (state/candidate['archive']).unlink(missing_ok=True)
        return result


def _activation_failure(home, state, candidate, step, error, activating):
    build = candidate['build']
    reason = step + ' failed'
    count = not isinstance(error, _DeadlineExpired) and (
        activating or (step != 'baseline' and isinstance(error, subprocess.TimeoutExpired)))
    if activating:
        if isinstance(error, SystemExit) and error.code == 128 + signal.SIGTERM:
            error = ActivationTerminated(error.code)
        try:
            _, result = _rollback(home, state, candidate['id'])
            if result and isinstance(error, Exception):
                return result
        except Exception as failure:
            if isinstance(error, (SystemExit, KeyboardInterrupt)):
                raise error from failure
            return dict(state='retry', build=build, reason='restore ' + type(failure).__name__,
                        count=count)
    if isinstance(error, subprocess.CalledProcessError) and error.returncode > 0 or isinstance(error, ValueError):
        return dict(state='rolled back', build=build, reason=reason)
    return dict(_failure(error), build=build, count=count)


class _HashMismatch(ValueError):
    pass


class _Rejected(Exception):
    """Only manifest verification errors cross the sync boundary."""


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
                raise _HashMismatch('hash mismatch')
            output.write(chunk)


def sync(repo, home, state) -> dict:
    try:
        with _deadline():
            result = _resume(home, state)
            if result and result.get('reason') == 'hand install kept':
                path = state/'release.json'
                result = dict(_read(path), **result)
                result.pop('retry_since', None)
                _save(path, result)
            return result or _sync(repo, home, state)
    except _Rejected as rejected:
        raise rejected.__cause__
    except _HashMismatch:
        raise
    except BaseException as error:
        return _failure(error)


def _manifest(repo, active):
    manifest, sha = repo.verified('release.json', 'agent-ops-release')
    if not isinstance(manifest, dict):
        raise ValueError('schema')
    build = manifest.get('build')
    _validate_build(build)
    if (manifest.get('schema') != 1 or type(manifest.get('schema')) is not int
            or type(manifest.get('revision')) is not int or type(manifest.get('size')) is not int
            or not 1 <= manifest['size'] <= 20 * 1024 * 1024 or not isinstance(manifest.get('commit'), str)
            or not re.fullmatch('[0-9a-f]{40}', manifest['commit'])
            or not isinstance(manifest.get('sha256'), str)
            or not re.fullmatch('[0-9a-f]{64}', manifest['sha256'])):
        raise ValueError('schema')
    return manifest, sha, accept(manifest, sha, active)


def _sync(repo, home, state):
    path = state/'release.json'
    active = _read(path)
    if 'revision' in active and not {'sha', 'state'} <= active.keys():
        raise Damaged('damaged release.json')
    try:
        manifest, sha, fresh = _manifest(repo, active)
    except (ValueError, subprocess.CalledProcessError) as error:
        if active.pop('retry_since', None) is not None:
            _save(path, active)
        if isinstance(error, ValueError):
            raise _Rejected from error
        if 'cat-file' in error.cmd and not repo._git('ls-tree', 'FETCH_HEAD', '--', 'release.json'):
            return dict(state='none')
        return dict(state='held', reason='bad signature')
    if not fresh and active['state'] not in ('waiting', 'retry'):
        return active
    attempts = 0 if fresh else active.get('attempts', 0)
    if attempts >= 3:
        # Recovery has now cleared the pending activation.
        active['state'] = 'rolled back'
        active.pop('retry_since', None)
        _save(path, active)
        return active
    build = manifest['build']
    revision = manifest['revision']
    name = 'agent-ops-' + build + '.tar.gz'
    url = f'https://github.com/AlaskanTuna/agent-ops/releases/download/r{revision}/{name}'
    state.mkdir(parents=True, exist_ok=True)
    terminated = None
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
                        raise _HashMismatch('hash mismatch')
                result = _install(archive, build, home, state)
    except _HashMismatch:
        raise
    except ActivationTerminated as error:
        terminated = error
        result = dict(state='retry', build=build, reason='SIGTERM', count=True)
    except BaseException as error:
        result = dict(_failure(error), build=build)
    if result.pop('count', False) and result['state'] == 'retry':
        attempts += 1
        if attempts >= 3 and 'pending' not in _builds(state):
            result['state'] = 'rolled back'
    result.update(revision=revision, sha=sha, attempts=attempts)
    if result['state'] in ('retry', 'waiting'):
        since = None if fresh else active.get('retry_since')
        result['retry_since'] = int(time.time()) if since is None else since
    _save(path, result)
    if terminated:
        raise terminated
    return result
