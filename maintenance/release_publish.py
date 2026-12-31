"""Test, soak and publish one immutable bundle at a time."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

import docs_publish
from docs_publish import _git
from files import atomic
import release_install
import signed
import soak


NAMESPACE = 'agent-ops-release'
PROJECT = 'AlaskanTuna/agent-ops'
FIELDS = ('build', 'commit', 'sha256', 'size')


class Hold(Exception):
    pass


class Busy(Exception):
    pass


@contextmanager
def _lock(directory):
    with (directory/'lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Busy
        yield


def _read(path):
    return json.loads(path.read_bytes()) if path.exists() else {}


def _save(path, data):
    atomic(path, json.dumps(data).encode())


def _policy_origin(cfg):
    origin = (cfg/'origin').read_text().strip()
    if origin.startswith('git@'):
        host, repo = origin[4:].split(':', 1)
        return f'https://{host}/{repo}'
    return origin


def _public_origin(cfg):
    host = urlsplit(_policy_origin(cfg)).hostname
    if not host:
        raise Hold('missing public origin')
    return f'https://{host}/{PROJECT}.git'


def _verify(path, cfg):
    try:
        subprocess.run(['ssh-keygen', '-Y', 'verify', '-f', cfg/'signers', '-I', 'release',
                        '-n', NAMESPACE, '-s', str(path) + '.sig'], input=path.read_bytes(),
                       check=True, capture_output=True, timeout=55)
    except subprocess.CalledProcessError:
        raise Hold('bad signature for release.json')


def _changed(clone, base, head):
    if not base:
        return True
    try:
        _git(clone, 'diff', '--quiet', base, head, '--', 'fanout', 'maintenance',
             'package.json', 'bun.lock')
        return False
    except subprocess.CalledProcessError as error:
        if error.returncode != 1:
            raise
        return True


def _events(home):
    for path in sorted((home/'.local/share/agent-ops/fanout/events').glob('*.jsonl')):
        with path.open('rb') as stream:
            for line in stream:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if isinstance(event, dict) and event.get('v', 1) == 1:
                    yield event


def _run(cwd, *args, timeout=600):
    with tempfile.TemporaryDirectory() as home:
        result = subprocess.run(args, cwd=cwd, env=dict(HOME=home, PATH=os.environ['PATH']),
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
    if result.returncode < 0 or result.returncode in (124, 137, 143):
        raise InterruptedError
    return result


def _fanout(clone):
    files = sorted(str(p.relative_to(clone)) for p in (clone/'fanout/tests').rglob('*.test.ts'))
    parts = [files[i::4] for i in range(4) if files[i::4]]
    if not parts:
        raise Hold('no fanout tests')
    with ThreadPoolExecutor(max_workers=4) as pool:
        runs = [pool.submit(_run, clone, 'bun', 'test', *part) for part in parts]
    for part, run in zip(parts, runs):
        result = run.result()
        if not result.returncode:
            continue
        failed = set()
        current = None
        for line in result.stdout.decode(errors='replace').splitlines():
            if line.endswith('.test.ts:'):
                current = line[:-1].removeprefix('./')
            elif '(fail)' in line and current in part:
                failed.add(current)
        for name in sorted(failed or part):
            if _run(clone, 'bun', 'test', name, timeout=180).returncode:
                raise Hold('failed twice: ' + name)


def _maintenance(clone):
    args = ('/usr/bin/python3', '-B', '-m', 'unittest', 'discover')
    result = _run(clone/'maintenance', *args)
    if result.returncode:
        names = re.findall(rb'^(?:FAIL|ERROR): .*?\((test_\w+)[.)]', result.stdout, re.M)
        if not names:
            raise Hold('maintenance tests failed')
        for name in sorted(set(names)):
            file = name.decode() + '.py'
            if _run(clone/'maintenance', *args, '-p', file).returncode:
                raise Hold('failed twice: ' + file)


def _digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _gh(clone, action, tag, *args):
    return subprocess.run(['gh', 'release', action, tag, *args], cwd=clone, check=True,
                          capture_output=True, timeout=90).stdout


def _view(clone, tag):
    try:
        return json.loads(_gh(clone, 'view', tag, '--json', 'isDraft,assets,targetCommitish'))
    except subprocess.CalledProcessError as error:
        if b'release not found' not in error.stderr.lower():
            raise


class Publisher:
    def __init__(self, home, cfg, state, now):
        self.home, self.cfg, self.state = home, cfg, state
        self.now = now
        self.root = state.parent/'release'
        self.clone = self.root/'clone'
        self.record = self.root/'published.json'
        self.path = self.root/'candidate.json'
        self.saved = _read(self.record)
        self.c = _read(self.path)
        self.resume_push = self.c.get('phase') == 'push'
        self.deadline = time.monotonic() + 900

    def save(self, phase, **changes):
        self.c.update(phase=phase, **changes)
        _save(self.path, self.c)

    def fetch(self):
        if not (self.clone/'.git').exists():
            with tempfile.TemporaryDirectory(dir=self.root) as tmp:
                _git(self.root, 'clone', '--no-checkout', '--single-branch', '-b', 'main',
                     '--', _public_origin(self.cfg), Path(tmp)/'clone')
                (Path(tmp)/'clone').rename(self.clone)
        _git(self.clone, 'fetch', '--no-tags', 'origin', 'main')
        head = _git(self.clone, 'rev-parse', 'FETCH_HEAD').decode().strip()
        previous = self.saved.get('head') or self.saved.get('public', {}).get('commit')
        if previous:
            try:
                _git(self.clone, 'merge-base', '--is-ancestor', previous, head)
            except subprocess.CalledProcessError:
                raise Hold('main was rewritten')
        self.saved['head'] = head
        _save(self.record, self.saved)
        return head

    @contextmanager
    def policy(self):
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            clone = Path(tmp)
            _git(clone, 'clone', '--quiet', '--depth', '1', '--no-local', '--',
                 _policy_origin(self.cfg), '.')
            if _git(clone, 'branch', '--remotes'):
                _git(clone, 'switch', 'main')
            path = docs_publish._safe(clone, 'release.json')
            docs_publish._safe(clone, 'release.json.sig')
            if path.exists():
                _verify(path, self.cfg)
            remote = _read(path)
            revision = remote.get('revision', 0)
            public = self.saved.get('public', {})
            if revision < max(self.saved.get('highest', 0), public.get('revision', 0)):
                raise Hold('remote release.json revision went backwards')
            if revision and revision == public.get('revision') and remote != public:
                raise Hold('remote release.json changed at same revision')
            if revision > public.get('revision', 0):
                release_install._validate_build(remote['build'])
                self.saved.update(previous=public, public=remote, highest=revision)
                _save(self.record, self.saved)
            yield clone, remote

    def select(self, reverting):
        with self.policy() as (_, public):
            if reverting:
                return self.start_revert(public)
        head = self.fetch()
        base = public.get('commit')
        if not _changed(self.clone, base, head):
            return False
        skipped = self.saved.get('skipped')
        if skipped and not _changed(self.clone, skipped, head):
            return False
        if self.c.get('status') == 'held' and not _changed(self.clone, self.c.get('commit'), head):
            ids = self.c['incidents']
            resolved = {e.get('incident') for e in _events(self.home)
                        if e.get('event') == 'incident_resolved' and soak._event_time(e)}
            if not ids or not set(ids) <= resolved:
                return False
            self.save('install', status='waiting', reason='', incidents=[], baseline=None)
            return True
        self.c = dict(commit=head, status='testing', build='', sha256='', started=None,
                      clock=None, baseline=None, incidents=[], reason='')
        self.save('checkout')
        return True

    def start_revert(self, public):
        previous = self.saved.get('previous')
        if not previous:
            raise Hold('no previous public release')
        self.c = {key: previous[key] for key in FIELDS}
        self.save('download', status='waiting', reason='', incidents=[], baseline=None,
                  started=None, clock=None, source=previous['revision'], skip=public['commit'])
        return True

    def checkout(self):
        # Only the owner of the release lock writes this private checkout.
        (self.clone/'.git/index.lock').unlink(missing_ok=True)
        _git(self.clone, 'checkout', '--force', '--detach', self.c['commit'])
        _git(self.clone, 'clean', '-ffdx')
        _run(self.clone, 'bun', 'install', '--frozen-lockfile').check_returncode()

    def test(self):
        phase = self.c['phase']
        if self.c.get('tries', 0) >= 3:
            raise Hold(phase + ' interrupted three times')
        self.save(phase, tries=self.c.get('tries', 0) + 1)
        try:
            self.run_phase(phase)
        except (InterruptedError, subprocess.TimeoutExpired) as error:
            if self.c['tries'] >= 3:
                raise Hold(phase + ' interrupted three times') from error
            raise

    def run_phase(self, phase):
        if phase == 'checkout':
            self.checkout()
        elif phase == 'fanout':
            _fanout(self.clone)
        elif phase == 'maintenance':
            _maintenance(self.clone)
        elif phase == 'verify':
            if _run(self.clone, 'bash', 'fanout/install/verify.sh').returncode:
                raise Hold('fanout/install/verify.sh failed')
        else:
            return self.bundle()
        phases = ['checkout', 'fanout', 'maintenance', 'verify', 'bundle']
        self.save(phases[phases.index(phase) + 1], tries=0)

    def bundle(self):
        result = _run(self.clone, 'bash', 'maintenance/install/bundle.sh', self.clone, self.root)
        result.check_returncode()
        line = result.stdout.decode().splitlines()[-1]
        marker, build, name = line.split(' ', 2)
        release_install._validate_build(build)
        archive = Path(name)
        if marker != 'BUNDLE' or archive != self.root/f'agent-ops-{build}.tar.gz':
            raise Hold('invalid bundle')
        self.save('install', status='waiting', build=build, sha256=_digest(archive),
                  size=archive.stat().st_size, tries=0)

    @property
    def archive(self):
        return self.root/('agent-ops-' + self.c['build'] + '.tar.gz')

    def check_archive(self):
        if self.archive.stat().st_size != self.c['size'] or _digest(self.archive) != self.c['sha256']:
            raise Hold('archive hash mismatch')

    def download(self):
        if not self.archive.exists():
            with tempfile.TemporaryDirectory(dir=self.root) as tmp:
                path = Path(tmp)/self.archive.name
                _gh(self.clone, 'download', 'r' + str(self.c['source']), '--pattern',
                    path.name, '--output', path)
                if _digest(path) != self.c['sha256']:
                    raise Hold('archive hash mismatch')
                path.replace(self.archive)
        self.check_archive()
        self.save('install')

    def install(self):
        self.check_archive()
        with _lock(self.state):
            if self.c['baseline'] is None:
                self.save('install', baseline=sorted(release_install.doctor_failures(self.home)))
            result = release_install.install(self.archive, self.c['build'], self.home, self.state)
        reason = result.get('reason', '')
        if reason == 'hand install kept' or result['state'] == 'rolled back':
            raise Hold(reason)
        if result['state'] != 'installed':
            self.save('install', reason=reason, baseline=None)
            return self.result(result['state'], reason)
        stamp = datetime.fromtimestamp(self.now, timezone.utc).isoformat()
        self.save('revision' if 'source' in self.c else 'soak', status='soaking',
                  started=stamp, clock=stamp, reason='')

    def live(self):
        current = self.home/'.local/lib/agent-ops/fanout/current'
        if current.resolve() != current.parent/self.c['build']:
            raise Hold('hand install kept')

    def soak(self, promote='revision'):
        self.live()
        new = release_install.doctor_failures(self.home) - set(self.c['baseline'])
        now = datetime.fromtimestamp(self.now, timezone.utc)
        decision = soak.decide(self.c, list(_events(self.home)), now, sorted(new))
        reason = decision.reason
        if decision.incidents:
            reason += ': ' + ', '.join(decision.incidents)
        phase = dict(wait='soak', hold='rollback', promote=promote)[decision.kind]
        self.save(phase, reason=reason, incidents=decision.incidents, clock=decision.clock.isoformat())
        if phase == 'soak':
            return self.result()

    def rollback(self):
        with _lock(self.state):
            release_install.rollback(self.home, self.state, self.c['build'])
        self.save('held', status='held')

    def revision(self):
        self.fetch()
        with self.policy() as (_, public):
            revision = max(public.get('revision', 0), self.saved.get('highest', 0),
                           _read(self.state/'release.json').get('revision', 0)) + 1
        self.save('upload', revision=revision)

    def upload(self):
        self.live()
        self.check_archive()
        tag = 'r' + str(self.c['revision'])
        release = _view(self.clone, tag)
        if not release:
            base = self.saved.get('public', {}).get('commit')
            commits = (base + '..' if base else '') + self.c['commit']
            notes = _git(self.clone, 'log', '--format=%s', commits).decode().rstrip()
            _gh(self.clone, 'create', tag, self.archive, '--draft', '--target',
                self.c['commit'], '--notes', notes)
        self.save('verify_asset')

    def verify_asset(self):
        self.live()
        tag = 'r' + str(self.c['revision'])
        release = _view(self.clone, tag)
        if not release:
            raise OSError('missing release')
        if release['targetCommitish'] != self.c['commit']:
            raise Hold('release target mismatch')
        asset = next((a for a in release['assets'] if a['name'] == self.archive.name), None)
        if not asset:
            raise Hold('release asset missing')
        if not asset.get('digest'):
            raise OSError('release digest unavailable')
        if asset['digest'] != 'sha256:' + self.c['sha256'] or asset['size'] != self.c['size']:
            raise Hold('release asset hash or size mismatch')
        if release['isDraft']:
            self.save('publish')
            _gh(self.clone, 'edit', tag, '--draft=false')
        self.save('push')

    def push(self):
        manifest = {key: self.c[key] for key in FIELDS}
        manifest.update(schema=1, revision=self.c['revision'])
        with self.policy() as (clone, public):
            if public != manifest:
                self.live()
                if public.get('revision', 0) >= manifest['revision']:
                    raise Hold('release revision already used')
                if self.resume_push and 'source' not in self.c:
                    result = self.soak(promote='push')
                    if self.c['phase'] != 'push':
                        return result
                self.sign_push(clone, manifest)
                self.saved.update(previous=public, public=manifest, highest=manifest['revision'])
        self.saved['skipped'] = self.c.get('skip')
        _save(self.record, self.saved)
        self.save('public', status='public', reason='')

    def sign_push(self, clone, manifest):
        path = clone/'release.json'
        path.write_bytes((json.dumps(manifest, sort_keys=True) + '\n').encode())
        signed.sign(path, NAMESPACE, self.cfg/'publisher')
        files = {name: (clone/name).read_bytes() for name in ('release.json', 'release.json.sig')}
        with _lock(self.state):
            docs_publish.push(clone, files, 'Publish release revision ' + str(manifest['revision']),
                              lambda: _verify(path, self.cfg))

    def result(self, state=None, reason=None):
        state = state or self.c.get('status', 'current')
        reason = self.c.get('reason', '') if reason is None else reason
        notify = state == 'held' or (state == 'retry' and
                                    self.now - self.saved.get('retry_since', self.now) >= 86400)
        return dict(state=state, reason=reason, notice=reason if notify else '')

    def advance(self, reverting):
        if reverting or self.c.get('status') in (None, 'public', 'held'):
            if not self.select(reverting):
                return self.result()
        elif self.c['phase'] in ('revision', 'upload', 'verify_asset', 'publish') and 'source' not in self.c:
            # New incidents can arrive while an upload is waiting for the network.
            result = self.soak(promote=self.c['phase'])
            if result:
                return result
        steps = dict(download=self.download, install=self.install, soak=self.soak,
                     rollback=self.rollback, revision=self.revision, upload=self.upload,
                     verify_asset=self.verify_asset, publish=self.verify_asset, push=self.push)
        while self.c['status'] not in ('held', 'public'):
            if time.monotonic() >= self.deadline:
                break
            result = steps.get(self.c['phase'], self.test)()
            if result:
                return result
        return self.result()

    def run(self, reverting):
        try:
            result = self.advance(reverting)
        except Busy:
            return self.result('waiting', 'maintenance busy')
        except (Hold, docs_publish.InvalidDoc) as error:
            if self.c and not (reverting and 'source' not in self.c):
                self.save('held', status='held', reason=str(error), incidents=[])
            return self.result('held', str(error))
        except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
            self.saved.setdefault('retry_since', self.now)
            _save(self.record, self.saved)
            return self.result('retry', 'could not complete release ' + self.c.get('phase', 'fetch'))
        if self.saved.pop('retry_since', None) is not None:
            _save(self.record, self.saved)
        return result


def _run_locked(home, cfg, state, now, reverting):
    root = state.parent/'release'
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        with _lock(root):
            return Publisher(home, cfg, state, now).run(reverting)
    except Busy:
        return dict(state='waiting', reason='release busy', notice='')


def tick(home, cfg, state, now):
    return _run_locked(home, cfg, state, now, False)


def revert(home, cfg, state, now):
    return _run_locked(home, cfg, state, now, True)


def status(state):
    return _read(state.parent/'release/candidate.json')
