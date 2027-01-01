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
def _lock(directory, name='lock'):
    with (directory/name).open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Busy
        yield


_read = release_install._read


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
        # systemd-analyze needs a runtime directory. Never the real one.
        env = dict(HOME=home, XDG_RUNTIME_DIR=home, PATH=os.environ['PATH'])
        result = subprocess.run(args, cwd=cwd, env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
    if result.returncode < 0 or result.returncode in (124, 137, 143):
        raise InterruptedError
    return result


def _rerun(files, failed, total, run):
    explained = failed and len(failed) == total and set(failed) <= set(files)
    # An unattributed part failure gives no evidence against a particular file.
    broken = [name for name in sorted(set(failed) if explained else files)
              if run(name).returncode and (name in failed or run(name).returncode)]
    if broken:
        raise Hold('failed twice: ' + ', '.join(broken))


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
        failed = []
        current = None
        errors = pending_error = False
        output = result.stdout.decode(errors='replace')
        for line in output.splitlines():
            if line.endswith('.test.ts:'):
                errors |= pending_error
                pending_error = False
                current = line[:-1].removeprefix('./')
            elif '(fail)' in line:
                failed.append(current)
                pending_error = False
            elif line.lstrip().lower().startswith('error:'):
                pending_error = True
        counts = re.findall(r'^\s*(\d+) fail\s*$', output, re.M)
        errors = errors or pending_error or re.search(
            r'^\s*(?:[1-9]\d* errors?\b|.*Unhandled error)', output, re.M | re.I)
        total = int(counts[0]) if len(counts) == 1 and not errors else None
        _rerun(part, failed, total, lambda name: _run(clone, 'bun', 'test', name, timeout=180))


def _maintenance(clone):
    cwd = clone/'maintenance'
    args = ('/usr/bin/python3', '-B', '-m', 'unittest', 'discover')
    result = _run(cwd, *args)
    if result.returncode:
        files = [p.name for p in cwd.glob('test*.py')]
        output = result.stdout.decode(errors='replace')
        headers = re.findall(r'^(?:FAIL|ERROR): (.*)$', output, re.M)
        names = re.findall(r'^(?:FAIL|ERROR): test\w* \((test\w*)\.', output, re.M)
        summary = re.search(r'^FAILED \((.*)\)\s*$', output, re.M)
        total = None
        if summary and len(headers) == len(names) and 'unexpected successes' not in summary[1]:
            total = sum(map(int, re.findall(r'(?:failures|errors)=(\d+)', summary[1])))
        if not files:
            raise Hold('maintenance tests failed')
        _rerun(files, [name + '.py' for name in names], total,
               lambda name: _run(cwd, *args, '-p', name))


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
    def __init__(self, home, cfg, state, now, clock=None):
        self.home, self.cfg, self.state = home, cfg, state
        self.now = now
        self.clock = clock or time.time
        self.root = state.parent/'release'
        self.clone = self.root/'clone'
        self.record = self.root/'published.json'
        self.path = self.root/'candidate.json'
        self.saved = _read(self.record)
        self.c = _read(self.path)
        skipped = self.saved.get('skipped') or []
        self.saved['skipped'] = [skipped] if isinstance(skipped, str) else skipped
        if self.c.get('phase') == 'publish':
            self.c['phase'] = 'verify_asset'
        self.resume = self.c.get('phase') if 'source' not in self.c else None
        self.deadline = time.monotonic() + 900

    def save(self, phase, **changes):
        self.c.update(phase=phase, **changes)
        _save(self.path, self.c)

    def fetch(self, accept=False):
        if not (self.clone/'.git').exists():
            with tempfile.TemporaryDirectory(dir=self.root) as tmp:
                _git(self.root, 'clone', '--no-checkout', '--single-branch', '-b', 'main',
                     '--', _public_origin(self.cfg), Path(tmp)/'clone')
                (Path(tmp)/'clone').rename(self.clone)
        _git(self.clone, 'fetch', '--no-tags', 'origin', 'main')
        head = _git(self.clone, 'rev-parse', 'FETCH_HEAD').decode().strip()
        previous = self.saved.get('head') or self.saved.get('public', {}).get('commit')
        if previous and not accept:
            try:
                _git(self.clone, 'merge-base', '--is-ancestor', previous, head)
            except subprocess.CalledProcessError as error:
                if error.returncode != 1:
                    raise
                raise Hold('main was rewritten')
        self.saved['head'] = head
        _save(self.record, self.saved)
        return head

    def remember(self, manifest):
        history = [self.saved.get('public'), self.saved.get('previous'),
                   *self.saved.get('older', [])]
        exclude = set(self.saved['skipped']) | {manifest['commit']}
        good = [item for item in history if item and item['commit'] not in exclude]
        self.saved.update(public=manifest, highest=manifest['revision'],
                          previous=good[0] if good else {}, older=good[1:])
        _save(self.record, self.saved)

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
                self.remember(remote)
            yield clone, remote

    def select(self, reverting):
        with self.policy() as (_, public):
            if reverting:
                return self.start_revert(public)
        if self.c.get('status') == 'held' and 'source' in self.c:
            if public.get('revision', 0) <= self.c.get('base_revision', self.saved.get('highest', 0)):
                return False
            self.path.unlink()
            self.c = {}
        head = self.fetch()
        base = public.get('commit')
        if not _changed(self.clone, base, head):
            if self.c.get('status') == 'held':
                self.path.unlink()
                self.c = {}
            return False
        if any(not _changed(self.clone, commit, head) for commit in self.saved['skipped']):
            return False
        if self.c.get('status') == 'held' and not _changed(self.clone, self.c.get('commit'), head):
            ids = self.c['incidents']
            resolved = {e.get('incident') for e in _events(self.home)
                        if e.get('event') == 'incident_resolved' and soak._event_time(e)}
            if not ids or not set(ids) <= resolved:
                return False
            self.save('install', status='waiting', reason='', incidents=[], baseline=None,
                      started=None, clock=None, now=False)
            return True
        self.c = dict(commit=head, status='testing', build='', sha256='', started=None,
                      clock=None, baseline=None, incidents=[], reason='')
        self.save('checkout')
        return True

    def start_revert(self, public):
        history = [self.saved.get('previous'), *self.saved.get('older', [])]
        skipped = self.saved['skipped'].copy()
        held = self.c.get('status') == 'held' and 'source' not in self.c
        for commit in (public.get('commit'), self.c.get('commit') if held else None):
            if commit and commit not in skipped:
                skipped.append(commit)
        previous = next((r for r in history if r and r['commit'] not in skipped), None)
        if not previous:
            raise Hold('no previous public release')
        if (self.c.get('status') == 'soaking' or self.c.get('phase') == 'install') and (
                self.c['build'] != public['build']):
            with _lock(self.state):
                release_install.rollback(self.home, self.state, self.c['build'])
        self.c = {key: previous[key] for key in FIELDS}
        self.save('download', status='waiting', reason='', incidents=[], baseline=None,
                  started=None, clock=None, source=previous['revision'], skipped=skipped,
                  base_revision=public['revision'])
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
        except Exception:
            self.save(phase, tries=self.c['tries'] - 1)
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
        lines = result.stdout.decode(errors='replace').strip().splitlines()
        if result.returncode:
            reason = re.sub(r'\S*/\S*', '', lines[-1]).strip() if lines else ''
            raise Hold(reason or 'bundle.sh failed')
        line = lines[-1]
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
        if not self.archive.exists() or _digest(self.archive) != self.c['sha256']:
            with tempfile.TemporaryDirectory(dir=self.root) as tmp:
                path = Path(tmp)/self.archive.name
                _gh(self.clone, 'download', 'r' + str(self.c['source']), '--pattern',
                    path.name, '--output', path)
                if _digest(path) != self.c['sha256']:
                    raise Hold('archive hash mismatch')
                path.replace(self.archive)
        self.check_archive()
        self.save('install')

    def doctor(self):
        try:
            command = self.home/'.local/lib/agent-ops/fanout/current/fanout'
            if not command.exists():
                return None
            return release_install.doctor_failures(self.home)
        except (OSError, subprocess.CalledProcessError, UnicodeError):
            return None

    def install(self):
        self.check_archive()
        with _lock(self.state):
            if self.c['baseline'] is None:
                failures = self.doctor()
                self.save('install', baseline=sorted(failures or []), doctor_available=failures is not None)
            try:
                result = release_install.install(self.archive, self.c['build'], self.home, self.state)
            except release_install.ActivationTerminated:
                tries = self.c.get('tries', 0) + 1
                self.save('rollback' if tries >= 3 else 'install', tries=tries, reason='SIGTERM')
                raise
        reason = result.get('reason', '')
        if reason == 'hand install kept' or result['state'] in ('held', 'rolled back'):
            raise Hold(reason)
        if result['state'] != 'installed':
            tries = self.c.get('tries', 0) + int(result.get('count', False))
            if tries >= 3:
                self.save('rollback', reason=reason, incidents=[], tries=tries)
                return
            self.save('install', reason=reason, baseline=None, tries=tries)
            return self.result(result['state'], reason)
        self.now = self.clock()
        stamp = datetime.fromtimestamp(self.now, timezone.utc).isoformat()
        self.save('revision' if 'source' in self.c else 'soak', status='soaking',
                  started=stamp, clock=stamp, reason='', tries=0, missing_since=None, checked=self.now,
                  doctor_timeout=False)

    def live_links(self):
        lib = self.home/'.local/lib/agent-ops'
        build = self.c['build']
        return ((lib/'fanout/current').resolve() == lib/'fanout'/build,
                (self.home/'.local/bin/agent-ops').resolve() == lib/'maintenance'/build/'maintain.py')

    def live(self):
        if not all(self.live_links()):
            raise Hold('hand install kept')

    def soak(self, promote='revision'):
        self.live()
        events = list(_events(self.home))
        now = datetime.fromtimestamp(self.now, timezone.utc)
        decision = soak.decide(self.c, events, now, [])
        if decision.kind != 'hold':
            try:
                failures = self.doctor()
            except subprocess.TimeoutExpired:
                if not self.c.get('doctor_timeout'):
                    self.save('soak', doctor_timeout=True, clock=decision.clock.isoformat())
                    return self.result()
                new = {'doctor'}
            else:
                self.c['doctor_timeout'] = False
                new = failures - set(self.c['baseline']) if failures is not None else set()
                if failures is None and self.c.get('doctor_available', True):
                    new = {'doctor'}
            if new:
                decision = soak.decide(self.c, events, now, sorted(new))
        if decision.kind != 'hold':
            missing = soak.maintenance(self.c, _read(self.state/'upkeep.json'), self.now)
            self.c.update(missing_since=missing, checked=self.now)
            if missing is not None:
                # A lasting policy hold makes upkeep daily, so allow more than a day.
                kind = 'hold' if self.now - missing >= 30*3600 else 'wait'
                decision = soak.Decision(kind, 'maintenance has not completed', decision.clock, [])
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
            if any(self.live_links()):
                self.c['reason'] = 'hand install kept, candidate still live'
        self.save('held', status='held')

    def revision(self):
        if 'source' not in self.c:
            self.fetch()
        with self.policy() as (_, public):
            revision = max(self.saved.get('reserved', 0), self.saved.get('highest', 0),
                           public.get('revision', 0),
                           _read(self.state/'release.json').get('revision', 0)) + 1
        self.saved['reserved'] = revision
        _save(self.record, self.saved)
        self.save('upload', revision=revision)

    def upload(self):
        self.live()
        self.check_archive()
        tag = 'r' + str(self.c['revision'])
        release = _view(self.clone, tag)
        if not release:
            base = self.saved.get('public', {}).get('commit')
            commits = (base + '..' if base else '') + self.c['commit']
            notes = '' if 'source' in self.c else _git(
                self.clone, 'log', '--format=%s', commits).decode().rstrip()
            _gh(self.clone, 'create', tag, self.archive, '--draft', '--target',
                self.c['commit'], '--notes', notes)
        self.save('verify_asset')

    def asset(self, tag):
        release = _view(self.clone, tag)
        if not release:
            raise OSError('missing release')
        if release['targetCommitish'] != self.c['commit']:
            raise Hold('release target mismatch')
        asset = next((a for a in release['assets'] if a['name'] == self.archive.name), None)
        if asset and asset.get('digest') and asset.get('state') == 'uploaded':
            return release, asset
        return release, None

    def verify_asset(self):
        self.live()
        tag = 'r' + str(self.c['revision'])
        release, asset = self.asset(tag)
        if not asset and release['isDraft']:
            self.check_archive()
            _gh(self.clone, 'upload', tag, self.archive, '--clobber')
            release, asset = self.asset(tag)
        if not asset:
            raise OSError('release asset incomplete')
        if asset['digest'] != 'sha256:' + self.c['sha256'] or asset['size'] != self.c['size']:
            raise Hold('release asset hash or size mismatch')
        if release['isDraft']:
            self.save('publish')
        else:
            self.save('push')

    def publish(self):
        self.live()
        tag = 'r' + str(self.c['revision'])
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
                if self.resume == 'push':
                    result = self.soak(promote='push')
                    if self.c['phase'] != 'push' or time.monotonic() >= self.deadline:
                        return result
                if 'source' not in self.c:
                    self.now = self.clock()
                    if soak.maintenance(self.c, _read(self.state/'upkeep.json'), self.now) is not None:
                        return self.soak(promote='push')
                self.sign_push(clone, manifest)
                self.remember(manifest)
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
        if self.c.get('phase') == 'rollback':
            reason = self.c['reason']
            return dict(state=state, reason=reason, notice=reason)
        if state in ('retry', 'waiting'):
            self.saved.setdefault('retry_since', self.now)
            _save(self.record, self.saved)
        notify = state == 'held' or (state in ('retry', 'waiting') and
                                     self.now - self.saved['retry_since'] >= 86400)
        notice = reason if notify else ''
        if state == 'retry' and self.c.get('status') == 'held':
            notice = self.c['reason'] + (' — ' + notice if notice else '')
        return dict(state=state, reason=reason, notice=notice)

    def advance(self, reverting):
        if reverting and self.c.get('phase') == 'rollback':
            self.rollback()
        pending = 'source' in self.c and self.c.get('status') not in ('public', 'held')
        if (reverting and not pending) or self.c.get('status') in (None, 'public', 'held'):
            if not self.select(reverting):
                return self.result()
            self.resume = None
        if 'source' in self.c and self.c.get('skipped') != self.saved['skipped']:
            # The candidate is written first. Replay this after a kill between the two saves.
            skipped = self.c.get('skipped') or [self.c['skip']]
            self.saved['skipped'] = list(dict.fromkeys(self.saved['skipped'] + skipped))
            _save(self.record, self.saved)
        return self.work()

    def work(self):
        steps = dict(download=self.download, install=self.install, soak=self.soak,
                     rollback=self.rollback, revision=self.revision, upload=self.upload,
                     verify_asset=self.verify_asset, publish=self.publish, push=self.push)
        while self.c['status'] not in ('held', 'public'):
            if time.monotonic() >= self.deadline:
                break
            try:
                if self.resume in ('revision', 'upload', 'verify_asset', 'publish'):
                    # Recheck the ledger after an outage before continuing promotion.
                    phase, self.resume = self.resume, None
                    result = self.soak(promote=phase)
                else:
                    result = steps.get(self.c['phase'], self.test)()
            except (Hold, docs_publish.InvalidDoc) as error:
                reason = str(error)
                if self.c.get('started') and reason != 'hand install kept':
                    self.save('rollback', reason=reason, incidents=[])
                    continue
                self.save('held', status='held', reason=reason, incidents=[])
                break
            if result:
                return result
        return self.result()

    def drop_discarded(self, head):
        if self.c.get('status') in (None, 'public', 'held') or 'source' in self.c:
            return
        try:
            _git(self.clone, 'merge-base', '--is-ancestor', self.c['commit'], head)
            return
        except subprocess.CalledProcessError as error:
            if error.returncode != 1:
                raise
        if self.c['status'] == 'soaking' or self.c['phase'] == 'install':
            self.save('rollback', reason='commit is no longer on main', incidents=[])
            self.rollback()
            if self.c['reason'].endswith('still live'):
                return True
        self.path.unlink()
        self.c = {}

    def hurry(self):
        """Pick the newest commit and skip its soak. Return a result when there is nothing to hurry."""
        if 'source' in self.c and self.c.get('status') not in ('public', 'held'):
            return self.result()
        if self.c.get('phase') in ('checkout', 'fanout', 'maintenance', 'verify', 'bundle', 'install', 'soak'):
            if _changed(self.clone, self.c['commit'], self.fetch()):
                if self.c['phase'] in ('install', 'soak'):
                    self.save('rollback', reason='replaced by a newer commit', incidents=[])
                    self.rollback()
                    if self.c['reason'].endswith('still live'):
                        return self.result()
                self.path.unlink()
                self.c = {}
        if self.c.get('status') in (None, 'public', 'held'):
            if not self.select(False):
                return self.result()
            self.resume = None
        self.save(self.c['phase'], now=True)

    def prune(self):
        releases = (self.c, self.saved.get('public'), self.saved.get('previous'))
        keep = {f"agent-ops-{item['build']}.tar.gz" for item in releases if item and item.get('build')}
        for path in self.root.glob('agent-ops-*.tar.gz'):
            if (path.name not in keep and path.is_file() and not path.is_symlink()
                    and re.fullmatch(r'agent-ops-[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar\.gz', path.name)):
                path.unlink()

    def run(self, reverting, accept=False, hurry=False):
        try:
            if hurry and (result := self.hurry()):
                return result
            if accept:
                live = self.drop_discarded(self.fetch(accept=True))
                return self.result() if live else self.result('accepted', '')
            result = self.advance(reverting)
            if time.monotonic() < self.deadline:
                self.prune()
        except Busy:
            return self.result('waiting', 'maintenance busy')
        except (Hold, docs_publish.InvalidDoc, release_install.Damaged) as error:
            return self.result('held', str(error))
        except Exception:
            if self.c.get('status') in ('public', 'held'):
                return self.result('retry', 'could not check release or main')
            return self.result('retry', 'could not complete release ' + self.c.get('phase', 'fetch'))
        if result['state'] not in ('retry', 'waiting') and self.saved.pop('retry_since', None) is not None:
            _save(self.record, self.saved)
        return result


def _run_locked(home, cfg, state, now, reverting, accept=False, clock=None, hurry=False):
    try:
        return _locked(home, cfg, state, now, reverting, accept, clock, hurry)
    except release_install.Damaged as error:
        return dict(state='held', reason=str(error), notice=str(error))


def _locked(home, cfg, state, now, reverting, accept, clock, hurry):
    root = state.parent/'release'
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    busy = root/'busy.json'
    try:
        with _lock(root):
            # A manual release may have started before the switch took the lock.
            if (cfg/'releases-off').exists():
                return dict(state='moved', notice='')
            _read(busy)
            busy.unlink(missing_ok=True)
            return Publisher(home, cfg, state, now, clock).run(reverting, accept, hurry)
    except Busy:
        # The lock owner alone may write published.json.
        since = _read(root/'published.json').get('retry_since', _read(busy).get('since', now))
        _save(busy, dict(since=since))
        return dict(state='waiting', reason='release busy',
                    notice='release busy' if now - since >= 86400 else '')


def tick(home, cfg, state, now, *, clock=None):
    return _run_locked(home, cfg, state, now, False, clock=clock)


def revert(home, cfg, state, now, *, clock=None):
    return _run_locked(home, cfg, state, now, True, clock=clock)


def hurry(home, cfg, state, now, *, clock=None):
    return _run_locked(home, cfg, state, now, False, clock=clock, hurry=True)


def accept_main(home, cfg, state, now):
    return _run_locked(home, cfg, state, now, False, accept=True)


def status(state):
    try:
        return _read(state.parent/'release/candidate.json')
    except release_install.Damaged as error:
        return dict(status='held', reason=str(error))
