import hashlib
import http.client
import signal
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

import release_install as release


def script(path, body):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('#!/bin/sh\nset -eu\n' + body + '\n')
    path.chmod(0o700)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.src = self.root/'source'
        self.archive = self.root/'bundle.tar.gz'
        script(self.src/'maintenance/maintain.py', 'test "$*" = "selftest --local"')
        script(self.src/'fanout/fanout', 'test "$1" = doctor')
        script(self.src/'fanout/install.sh', """
dir=$(dirname "$0")
ln -s "$dir" "$dir/../.next"
mv -Tf "$dir/../.next" "$dir/../current"
""")
        self.bundle()
        self.device('home')

    def device(self, name, fanout=True):
        self.home = self.root/name
        self.state = self.home/'state'
        self.lib = self.home/'.local/lib/agent-ops'
        self.current = self.lib/'fanout/current'
        self.agent = self.home/'.local/bin/agent-ops'
        self.agent.parent.mkdir(parents=True)
        self.old = self.lib/'maintenance/initial/maintain.py'
        script(self.old, 'exit 0')
        self.agent.symlink_to(self.old)
        if fanout:
            script(self.lib/'fanout/old/fanout', 'exit 0')
            self.current.symlink_to(self.lib/'fanout/old')

    def bundle(self, extra=None):
        with tarfile.open(self.archive, 'w:gz') as tar:
            for part in ('fanout', 'maintenance'):
                tar.add(self.src/part, part)
            if extra:
                tar.addfile(extra)

    def install(self):
        return release.install(self.archive, 'new', self.home, self.state)['state']

    def lease(self, pid):
        run = self.home/'.local/share/agent-ops/fanout/run'
        run.mkdir(parents=True)
        (run/'job.lease').write_text(json.dumps({'pid': pid}))

    def assert_old(self):
        self.assertEqual(self.current.resolve(), self.lib/'fanout/old')
        self.assertEqual(self.agent.resolve(), self.old)
        self.assertTrue((self.current/'fanout').is_file())

    def test_previous_recovers_broken_launcher_after_three_failures(self):
        for path in Path(__file__).parent.glob('*.py'):
            if not path.name.startswith('test_'):
                shutil.copy(path, self.old.parent/path.name)
        repo = self.repo()
        self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'installed')
        self.agent.resolve().write_text('import broken_updater')
        shutil.rmtree(self.lib/'fanout/old')
        previous = self.lib/'previous'
        self.assertEqual(previous.resolve(), self.old.parent)
        for attempt in range(4):
            subprocess.run(['/usr/bin/python3', '-B', '-c', 'import sys; from pathlib import Path; '
                            'import release_install as r; r.recover_build(*map(Path, sys.argv[1:]))',
                            self.home, self.state], check=True, cwd=previous, capture_output=True)
            if attempt < 2:
                self.assertEqual(self.agent.resolve().parent.name, 'new')
        self.assert_old()
        result = release.sync(repo, self.home, self.state)
        self.assertEqual((result['state'], result['reason']), ('rolled back', 'upkeep failed'))

    def test_recovery_with_another_activation_pending(self):
        repo = self.repo()
        self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'installed')
        builds = json.loads((self.state/'builds.json').read_bytes())
        builds['pending'] = dict(builds['live'], id='other', build='other', maintenance='other', archive='other.tar.gz')
        (self.state/'builds.json').write_text(json.dumps(builds))
        for _ in range(3):
            result = release.recover_build(self.home, self.state)
        self.assertEqual((result['state'], result['reason']), ('rolled back', 'upkeep failed'))
        self.assert_old()

    def test_killed_recovery_finishes(self):
        self.assertEqual(release.sync(self.repo(), self.home, self.state)['state'], 'installed')
        for _ in range(2):
            release.recover_build(self.home, self.state)
        with patch.object(release, '_rollback', side_effect=SystemExit), self.assertRaises(SystemExit):
            release.recover_build(self.home, self.state)
        self.assertEqual(json.loads((self.state/'release.json').read_bytes())['state'], 'rolled back')
        release.recover_build(self.home, self.state)
        self.assert_old()

    def test_damaged_archive_is_rejected(self):
        data = self.archive.read_bytes()
        with tarfile.open(self.archive, 'w:gz') as tar:
            tar.add(self.src/'maintenance', 'maintenance')
        cut = self.archive.read_bytes()
        for damaged in (cut, data[:len(data)//2], data[:40], data[:-60] + bytes(60)):
            self.archive.write_bytes(damaged)
            result = release.install(self.archive, 'new', self.home, self.state)
            self.assertEqual((result['state'], result['reason']), ('rolled back', 'damaged archive'))
            self.assert_old()

    def test_live_lease_waits(self):
        self.lease(os.getpid())
        self.assertEqual(self.install(), 'waiting')
        self.assert_old()

    def test_dead_lease_does_not_block(self):
        self.lease(2147483647)
        self.assertEqual(self.install(), 'installed')
        self.assertEqual(self.current.resolve().name, 'new')

    def test_new_doctor_failure_rolls_back(self):
        script(self.src/'fanout/fanout', 'echo "FAIL path: missing"; exit 1')
        self.bundle()
        self.assertEqual(self.install(), 'rolled back')
        self.assert_old()

    def test_old_doctor_failure_is_ignored(self):
        script(self.current/'fanout', 'echo "FAIL path: missing"; exit 1')
        self.assertEqual(release.doctor_failures(self.home), {'path'})
        script(self.src/'fanout/fanout', 'echo "FAIL path: still missing"; exit 1')
        self.bundle()
        self.assertEqual(self.install(), 'installed')

    def repo(self, **changes):
        data = self.archive.read_bytes()
        manifest = dict(schema=1, revision=7, build='new', commit='a'*40,
                        size=len(data), sha256=hashlib.sha256(data).hexdigest())
        manifest.update(changes)
        repo = Mock()
        repo.verified.return_value = manifest, hashlib.sha256(json.dumps(manifest).encode()).hexdigest()
        opener = self.enterContext(patch('urllib.request.build_opener'))
        self.download = opener.return_value.open
        self.download.side_effect = lambda url, timeout: io.BytesIO(data)
        return repo

    def test_same_bad_revision_is_not_retried(self):
        script(self.src/'fanout/fanout', 'echo "FAIL path: missing"; exit 1')
        self.bundle()
        repo = self.repo()
        for _ in range(2):
            self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'rolled back')
            self.assert_old()
        repo.verified.assert_called_with('release.json', 'agent-ops-release')
        self.download.assert_called_once_with(
            'https://github.com/AlaskanTuna/agent-ops/releases/download/r7/agent-ops-new.tar.gz',
            timeout=55)

    def test_device_without_fanout_gets_maintenance_only(self):
        self.device('minimal', fanout=False)
        self.assertEqual(self.install(), 'installed')
        self.assertFalse(self.current.parent.exists())
        self.assertNotEqual(self.agent.resolve(), self.old)
        subprocess.run([self.agent, 'selftest', '--local'], check=True)

    def test_wrong_hash_or_size_installs_nothing(self):
        for changes in ({'sha256': '0'*64}, {'size': 1}):
            with self.assertRaisesRegex(ValueError, '^hash mismatch$'):
                release.sync(self.repo(**changes), self.home, self.state)
            self.assert_old()

    def test_archive_with_parent_path_or_link_is_rejected(self):
        for name, kind in (('../escape', tarfile.REGTYPE), ('fanout/link', tarfile.SYMTYPE),
                           ('maintenance/link', tarfile.LNKTYPE)):
            entry = tarfile.TarInfo(name)
            entry.type = kind
            entry.linkname = 'fanout/fanout'
            self.bundle(entry)
            result = release.install(self.archive, 'new', self.home, self.state)
            self.assertIn('unsafe archive', result['reason'])
            self.assert_old()
            self.assertFalse(list(self.home.rglob('escape')))

    def test_rollback_after_pruning(self):
        self.assertEqual(self.install(), 'installed')
        shutil.rmtree(self.lib/'fanout/old')
        self.assertEqual(release.rollback(self.home, self.state, 'new'), 'old')
        self.assert_old()

    def test_revert_keeps_only_live_and_previous_archives(self):
        for build in ('new', 'next', 'new'):
            result = release.install(self.archive, build, self.home, self.state)
            self.assertEqual(result['state'], 'installed')
            self.assertEqual(self.current.resolve().name, build)
        self.assertEqual(len(list(self.state.glob('*.tar.gz'))), 2)
        shutil.rmtree(self.lib/'fanout/next')
        shutil.rmtree(self.lib/'maintenance/next')
        self.assertEqual(release.rollback(self.home, self.state, 'new'), 'next')
        self.assertEqual(self.agent.resolve().parent.name, 'next')
        self.assertTrue((self.current/'fanout').is_file())

    def test_existing_directory_cannot_substitute_for_bundle(self):
        script(self.lib/'maintenance/new/maintain.py', 'touch "$HOME/ran"')
        self.assertEqual(self.install(), 'installed')
        self.assertFalse((self.home/'ran').exists())
        script(self.agent.resolve(), 'exit 1')
        result = release.install(self.archive, 'new', self.home, self.state)
        self.assertIn('live destination', result['reason'])
        self.assertEqual(self.agent.read_text().splitlines()[-1], 'exit 1')

    def test_failed_installer_after_swap(self):
        installer = self.src/'fanout/install.sh'
        with installer.open('a') as f:
            f.write('exit 1\n')
        self.bundle()
        self.assertEqual(self.install(), 'rolled back')
        self.assert_old()

    def test_failure_only_after_activation_restores_pruned_build(self):
        script(self.src/'fanout/fanout', """
if [ "$(basename "$(readlink "$HOME/.local/lib/agent-ops/fanout/current")")" = new ]; then
    echo "FAIL path: missing"
    exit 1
fi
""")
        with (self.src/'fanout/install.sh').open('a') as f:
            f.write('mv "$dir/../old" "$HOME/pruned"\n')
        self.bundle()
        self.assertEqual(self.install(), 'rolled back')
        self.assertTrue((self.home/'pruned').exists())
        self.assert_old()
        self.assertEqual(len(list(self.state.glob('*.tar.gz'))), 1)

    def test_failed_maintenance_check(self):
        script(self.src/'maintenance/maintain.py', 'exit 1')
        self.bundle()
        self.assertEqual(self.install(), 'rolled back')
        self.assert_old()

    def test_kill_between_steps_then_retry(self):
        # End a child immediately after each published write, including the
        # installer's own current swap. No exception handlers get to run.
        replace, run = os.replace, release._run
        for stop in range(1, 30):
            self.device(str(stop))
            pid = os.fork()
            if pid == 0:
                writes = []

                def checkpoint():
                    writes.append(1)
                    if len(writes) == stop:
                        os._exit(77)

                def publish(*args, **kwargs):
                    replace(*args, **kwargs)
                    checkpoint()

                def execute(home, *args, **kwargs):
                    result = run(home, *args, **kwargs)
                    if 'install.sh' in str(args[0]):
                        checkpoint()
                    return result

                try:
                    with patch('os.replace', publish), patch.object(release, '_run', execute):
                        os._exit(0 if self.install() == 'installed' else 1)
                finally:
                    os._exit(2)
            code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
            if code == 0:
                self.assertGreater(stop, 4)
                break
            self.assertEqual(code, 77)
            subprocess.run([self.agent, 'selftest', '--local'], check=True)
            subprocess.run([self.current/'fanout', 'doctor'], check=True)
            self.assertEqual(self.install(), 'installed')
            self.assertEqual(self.current.resolve().name, 'new')
            self.assertNotEqual(self.agent.resolve(), self.old)
            self.assertEqual(release.rollback(self.home, self.state, 'new'), 'old')
            self.assert_old()
        else:
            self.fail('install never finished')

    def test_real_installer_restores_skills_and_repeat_is_safe(self):
        installer = Path(__file__).resolve().parents[1]/'fanout/install/install.sh'
        for directory in (self.src/'fanout', self.current.resolve()):
            shutil.copy(installer, directory/'install.sh')
            (directory/'BUILD').touch()
            (directory/'skill').mkdir()
        self.bundle()
        skill = self.home/'.agents/skills/fanout'
        with patch.dict(os.environ, FANOUT_INSTALL_NO_SYSTEMD='1'):
            self.assertEqual(self.install(), 'installed')
            self.assertEqual(skill.resolve(), self.lib/'fanout/new/skill')
            for _ in range(2):
                self.assertEqual(release.rollback(self.home, self.state, 'new'), 'old')
                self.assert_old()
                self.assertEqual(skill.resolve(), self.lib/'fanout/old/skill')

    def test_restore_script_failure_still_restores_links(self):
        script(self.current/'install.sh', 'exit 1')
        self.assertEqual(self.install(), 'installed')
        with self.assertRaises(subprocess.CalledProcessError):
            release.rollback(self.home, self.state, 'new')
        self.assert_old()

    def test_hand_install_is_archived_before_next_install(self):
        self.assertEqual(self.install(), 'installed')
        self.agent.unlink()
        self.agent.symlink_to(self.old)
        kept = release.install(self.archive, 'next', self.home, self.state)
        self.assertEqual(kept['reason'], 'hand install kept')
        self.assertEqual(self.agent.resolve(), self.old)
        self.assertEqual(release.install(self.archive, 'next', self.home, self.state)['state'], 'installed')
        shutil.rmtree(self.old.parent)
        shutil.rmtree(self.lib/'fanout/new')
        release.rollback(self.home, self.state, 'next')
        self.assertEqual(self.agent.resolve(strict=True), self.old)
        self.assertEqual(self.current.resolve(strict=True).name, 'new')

    def test_interrupt_restores_and_reraises(self):
        original = release._run
        def interrupt(home, *args, **kwargs):
            result = original(home, *args, **kwargs)
            if 'install.sh' in str(args[0]):
                raise SystemExit(143)
            return result
        with patch.object(release, '_run', interrupt), self.assertRaises(SystemExit):
            self.install()
        self.assert_old()
        self.assertIsNone(release.recover(self.home, self.state))

    def test_recover_before_signature_or_busy_check(self):
        self.assertEqual(self.install(), 'installed')
        path = self.state/'builds.json'
        builds = json.loads(path.read_bytes())
        path.write_text(json.dumps(dict(live=builds['previous'], pending=builds['live'])))
        self.lease(os.getpid())
        repo = Mock()
        repo.verified.side_effect = ValueError('signature')
        with self.assertRaisesRegex(ValueError, 'signature'):
            release.sync(repo, self.home, self.state)
        self.assert_old()
        self.assertIsNone(release.recover(self.home, self.state))

    def test_missing_old_doctor_uses_empty_baseline(self):
        (self.current/'fanout').unlink()
        self.assertEqual(self.install(), 'installed')

    def test_local_fault_retries(self):
        for error in (OSError(), subprocess.TimeoutExpired('doctor', 1)):
            with patch.object(release, '_run', side_effect=error):
                result = release.install(self.archive, 'new', self.home, self.state)
            self.assertEqual(result['state'], 'retry')
            self.assertTrue(result['reason'])
            self.assert_old()
        self.assertEqual(self.install(), 'installed')

    def test_start_ticks_and_late_job(self):
        pid = os.getpid()
        self.lease(pid)
        lease = self.home/'.local/share/agent-ops/fanout/run/job.lease'
        ticks = int(Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19])
        lease.write_text(json.dumps(dict(pid=pid, startTicks=ticks+1)))
        script(self.src/'fanout/fanout', f"""echo '{{"pid":{pid},"startTicks":{ticks}}}' > "{lease}" """)
        self.bundle()
        result = release.install(self.archive, 'new', self.home, self.state)
        self.assertEqual(result['state'], 'waiting')
        self.assertTrue(result['reason'])
        self.assertEqual(json.loads(lease.read_bytes())['startTicks'], ticks)
        self.assert_old()

    def test_staging_is_hidden_synced_and_cleaned(self):
        stray = self.lib/'.agent-ops-install-stray'
        unrelated = self.agent.parent/'.install-stray'
        download = self.state/'.download-old'
        orphan = self.state/'snapshot-old.tar.gz'
        for directory in (stray, unrelated, download):
            directory.mkdir(parents=True)
        orphan.touch()
        synced = []
        original = os.fsync
        def record(fd):
            synced.append(Path(os.readlink(f'/proc/self/fd/{fd}')))
            original(fd)
        with patch('os.fsync', record):
            self.assertEqual(self.install(), 'installed')
        self.assertTrue(unrelated.exists())
        self.assertFalse(stray.exists())
        self.assertFalse(download.exists())
        self.assertFalse(orphan.exists())
        staged = next(p for p in synced if p.name == 'maintain.py')
        self.assertIn(staged.parent, synced)
        self.assertTrue(staged.parent.parent.name.startswith('.agent-ops-install-'))

    def test_candidate_timeouts_count_before_activation(self):
        original = release._run
        for step in ('selftest', 'doctor'):
            self.device(step)
            repo = self.repo()
            def run(home, command, *args, **kwargs):
                if command.parent.name == 'new' and args[0] == step:
                    raise subprocess.TimeoutExpired(step, 1)
                return original(home, command, *args, **kwargs)
            with self.subTest(step=step), patch.object(release, '_run', run):
                for attempt in range(1, 4):
                    result = release.sync(repo, self.home, self.state)
                    self.assertEqual(result['attempts'], attempt)
                    self.assertEqual(result['state'], 'retry' if attempt < 3 else 'rolled back')
                    self.assert_old()

    def test_baseline_timeout_retries_without_counting_candidate(self):
        original = release._run
        def run(home, command, *args, **kwargs):
            if command == self.current/'fanout' and self.current.resolve().name == 'old':
                raise subprocess.TimeoutExpired('doctor', 1)
            return original(home, command, *args, **kwargs)
        with patch.object(release, '_run', run):
            result = release.sync(self.repo(), self.home, self.state)
        self.assertEqual(result['state'], 'retry')
        self.assertEqual(result['attempts'], 0)
        self.assert_old()

    def test_late_activation_waits_for_full_install_doctor_and_restore(self):
        repo = self.repo()
        with patch('signal.getitimer', return_value=(184, 0)):
            result = release.sync(repo, self.home, self.state)
        self.assertEqual(result['state'], 'retry')
        self.assertEqual(result['reason'], 'install deadline')
        self.assertEqual(result['attempts'], 0)
        self.assertNotIn('pending', json.loads((self.state/'builds.json').read_bytes()))
        self.assert_old()
        with patch('signal.getitimer', return_value=(185, 0)):
            self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'installed')

    def test_commands_share_deadline(self):
        original = subprocess.Popen.communicate
        timeouts = []
        def record(proc, *args, **kwargs):
            timeout = kwargs.get('timeout')
            if timeout:
                timeouts.append(timeout)
            return original(proc, *args, **kwargs)
        with patch.object(subprocess.Popen, 'communicate', record):
            self.assertEqual(self.install(), 'installed')
        self.assertEqual(timeouts, [30, 45, 45, 60, 45])

    def test_timeout_kills_session(self):
        script(self.src/'maintenance/maintain.py', 'sleep 5 & wait')
        self.bundle()
        with patch('signal.getitimer', return_value=(20.1, 0)), patch(
                'os.killpg', wraps=os.killpg) as kill:
            self.assertEqual(self.install(), 'retry')
            kill.assert_called_once()
            self.assertEqual(kill.call_args.args[1], signal.SIGKILL)

    def test_signal_and_deadline_retry(self):
        script(self.src/'maintenance/maintain.py', 'kill -TERM $$')
        self.bundle()
        self.assertEqual(self.install(), 'retry')
        self.assertFalse(issubclass(release._DeadlineExpired, OSError))
        with patch.object(release, '_run', side_effect=release._DeadlineExpired):
            self.assertEqual(self.install(), 'retry')

    def test_busy_or_oversize_skips_download(self):
        repo = self.repo(size=20*1024*1024+1)
        with self.assertRaises(ValueError):
            release.sync(repo, self.home, self.state)
        self.download.assert_not_called()
        repo = self.repo()
        self.lease(os.getpid())
        result = release.sync(repo, self.home, self.state)
        self.assertEqual(result['state'], 'waiting')
        self.assertTrue(result['reason'])
        self.download.assert_not_called()

    def test_download_timeout_retries_same_revision(self):
        repo = self.repo()
        self.download.side_effect = [TimeoutError(), io.BytesIO(self.archive.read_bytes())]
        result = release.sync(repo, self.home, self.state)
        self.assertEqual(result['state'], 'retry')
        self.assertTrue(result['reason'])
        self.assertEqual(json.loads((self.state/'release.json').read_bytes()), result)
        self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'installed')

    def test_download_stops_at_first_excess_byte(self):
        repo = self.repo(size=3)
        body = io.BytesIO(b'123456789')
        self.download.side_effect = None
        self.download.return_value = body
        with patch.object(body, 'close'), self.assertRaisesRegex(ValueError, 'hash mismatch'):
            release.sync(repo, self.home, self.state)
        self.assertEqual(body.tell(), 4)

    def test_https_only(self):
        with self.assertRaises(ValueError):
            release._download('http://example.invalid/file', self.root/'file', 1)
        with self.assertRaises(ValueError):
            release._HTTPSRedirect().redirect_request(None, None, 302, '', {}, 'http://example.invalid')

    def test_bundle_tracked_files_ownership_and_limit(self):
        bundle = Path(__file__).resolve().parent/'install/bundle.sh'
        script(self.src/'fanout/install/build.sh', 'mkdir -p "$2/new"')
        script(self.src/'maintenance/untracked.py', 'exit 1')
        script(self.root/'git', """test "$1" = ls-files
printf 'maintain.py\\0test_ignore.py\\0'""")
        script(self.src/'maintenance/test_ignore.py', 'exit 1')
        env = dict(os.environ, PATH=str(self.root)+os.pathsep+os.environ['PATH'])
        command = ['bash', bundle, self.src, self.root]
        subprocess.run(command, env=env, check=True, capture_output=True)
        archive = self.root/'agent-ops-new.tar.gz'
        with tarfile.open(archive) as tar:
            self.assertIn('maintenance/maintain.py', tar.getnames())
            self.assertNotIn('maintenance/untracked.py', tar.getnames())
            self.assertNotIn('maintenance/test_ignore.py', tar.getnames())
            self.assertTrue(all((item.uid, item.gid) == (0, 0) for item in tar))
        script(self.root/'tar', """while [ "$1" != -czf ]; do shift; done
truncate -s 20971521 "$2" """)
        self.assertNotEqual(subprocess.run(command, env=env, capture_output=True).returncode, 0)
        self.assertLess(archive.stat().st_size, 20971521)

    def test_interrupt_after_live_record_restores_previous(self):
        replace = os.replace
        def interrupt(src, dest):
            replace(src, dest)
            if Path(dest).name == 'builds.json' and json.loads(Path(dest).read_bytes())['live']['build'] == 'new':
                raise SystemExit(143)
        with patch('os.replace', interrupt), self.assertRaises(SystemExit):
            self.install()
        self.assert_old()
        self.assertEqual(json.loads((self.state/'builds.json').read_bytes())['live']['build'], 'old')

    def test_added_fanout_survives_revert_and_archive_cleanup(self):
        self.device('later', fanout=False)
        self.assertEqual(self.install(), 'installed')
        script(self.lib/'fanout/manual/fanout', 'exit 0')
        self.current.symlink_to(self.lib/'fanout/manual')
        self.assertEqual(release.recover(self.home, self.state), 'manual')
        result = release.install(self.archive, 'next', self.home, self.state)
        self.assertEqual(result['state'], 'installed')
        self.assertEqual(len(list(self.state.glob('*.tar.gz'))), 2)
        shutil.rmtree(self.lib/'fanout/manual')
        self.assertEqual(release.rollback(self.home, self.state, 'next'), 'manual')
        self.assertEqual(self.current.resolve(strict=True).name, 'manual')
        self.assertEqual(self.agent.resolve(strict=True).parent.name, 'new')

    def test_restore_error_is_reported_without_losing_bad_release_status(self):
        script(self.current/'install.sh', 'exit 1')
        with (self.src/'fanout/install.sh').open('a') as installer:
            installer.write('exit 1\n')
        self.bundle()
        result = release.install(self.archive, 'new', self.home, self.state)
        self.assert_old()
        self.assertEqual(result['state'], 'retry')
        self.assertIn('restore', result['reason'])
        self.assertEqual(json.loads((self.state/'builds.json').read_bytes())['restoring'], 1)

    def test_stale_executable_mode_is_repaired(self):
        shutil.copytree(self.src/'maintenance', self.lib/'maintenance/new')
        (self.lib/'maintenance/new/maintain.py').chmod(0o600)
        self.assertEqual(self.install(), 'installed')

    def test_timeout_after_activation_retries_within_deadline(self):
        repo = self.repo()
        original = release._run
        script(self.current/'install.sh', 'exit 0')
        def run(home, *args, **kwargs):
            if self.current.resolve().name == 'new' and args[-1] == 'doctor':
                raise subprocess.TimeoutExpired('doctor', 1)
            return original(home, *args, **kwargs)
        with patch.object(release, '_run', run):
            result = release.sync(repo, self.home, self.state)
        self.assertEqual(result['state'], 'retry')
        self.assert_old()
        self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'installed')

    def pending(self, repo=None):
        if repo:
            self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'installed')
        else:
            self.assertEqual(self.install(), 'installed')
        path = self.state/'builds.json'
        builds = json.loads(path.read_bytes())
        path.write_text(json.dumps(dict(live=builds['previous'], pending=builds['live'])))
        return path

    def manual(self):
        script(self.lib/'fanout/manual/fanout', 'exit 0')
        self.current.unlink()
        self.current.symlink_to(self.lib/'fanout/manual')

    def test_hand_install_during_download_retries_before_activation(self):
        self.assertEqual(self.install(), 'installed')
        repo = self.repo(build='next')
        def download(url, timeout):
            self.manual()
            return io.BytesIO(self.archive.read_bytes())
        self.download.side_effect = download
        result = release.sync(repo, self.home, self.state)
        self.assertEqual(result['state'], 'retry')
        self.assertEqual(result['attempts'], 0)
        self.assertEqual(self.current.resolve().name, 'manual')
        self.assertEqual(self.agent.resolve().parent.name, 'new')
        self.assertEqual(release.sync(repo, self.home, self.state)['reason'], 'hand install kept')
        self.download.assert_called_once()

    def test_sync_remembers_hand_install_after_rollback(self):
        script(self.src/'fanout/fanout', 'echo "FAIL path: missing"; exit 1')
        self.bundle()
        repo = self.repo()
        failed = release.sync(repo, self.home, self.state)
        self.assertEqual(failed['state'], 'rolled back')
        self.manual()
        kept = release.sync(repo, self.home, self.state)
        self.assertEqual(kept['reason'], 'hand install kept')
        saved = json.loads((self.state/'release.json').read_bytes())
        self.assertEqual(saved, dict(failed, state='installed', build='manual',
                                     reason='hand install kept'))
        self.assertEqual(release.sync(repo, self.home, self.state), saved)
        self.download.assert_called_once()

    def test_hand_install_during_recovery(self):
        for action in ('recover', 'sync', 'install', 'rollback'):
            with self.subTest(action=action):
                self.device(action)
                path = self.pending()
                self.manual()
                if action == 'sync':
                    result = release.sync(self.repo(), self.home, self.state)
                elif action == 'install':
                    result = release.install(self.archive, 'next', self.home, self.state)
                elif action == 'recover':
                    self.assertEqual(release.recover(self.home, self.state), 'manual')
                else:
                    self.assertEqual(release.rollback(self.home, self.state, 'new'), 'manual')
                if action in ('sync', 'install'):
                    self.assertEqual(result['reason'], 'hand install kept')
                self.assertEqual(self.current.resolve().name, 'manual')
                self.assertEqual(self.agent.resolve().parent.name, 'new')
                builds = json.loads(path.read_bytes())
                self.assertNotIn('pending', builds)
                self.assertEqual(builds['live']['build'], 'manual')
                self.assertTrue(builds['live']['archive'].startswith('snapshot-'))

    def test_manual_maintenance_link_blocks_both_moves(self):
        self.assertEqual(self.install(), 'installed')
        self.agent.unlink()
        self.agent.symlink_to(self.old)
        self.assertEqual(release.rollback(self.home, self.state, 'new'), 'new')
        self.assertEqual(self.current.resolve().name, 'new')
        self.assertEqual(self.agent.resolve(), self.old)

    def test_restore_retries_unfinished_script(self):
        for error in (OSError(), subprocess.TimeoutExpired('install.sh', 1)):
            self.device(type(error).__name__)
            script(self.current/'install.sh', 'touch "$HOME/restored"')
            path = self.pending()
            with patch.object(release, '_run', side_effect=error), self.assertRaises(type(error)):
                release.recover(self.home, self.state)
            self.assertTrue(json.loads(path.read_bytes())['restoring'])
            self.assertEqual(release.recover(self.home, self.state), 'old')
            self.assertTrue((self.home/'restored').exists())
            self.assertNotIn('restoring', json.loads(path.read_bytes()))
            self.assert_old()

    def test_failed_activation_keeps_live_maintenance_edits(self):
        with (self.src/'fanout/install.sh').open('a') as installer:
            installer.write('touch "$HOME/.local/lib/agent-ops/maintenance/initial/extra"\nexit 1\n')
        self.bundle()
        self.assertEqual(self.install(), 'rolled back')
        self.assert_old()
        self.assertTrue((self.old.parent/'extra').is_file())

    def test_restore_unpack_error_still_moves_links(self):
        self.pending()
        with patch.object(tarfile.TarFile, 'extractall', side_effect=OSError('full')), self.assertRaises(OSError):
            release.recover(self.home, self.state)
        self.assert_old()

    def test_restore_replaces_changed_directories(self):
        self.assertEqual(self.install(), 'installed')
        script(self.old, 'exit 9')
        script(self.lib/'fanout/old/install.sh', 'touch "$HOME/unexpected"')
        release.rollback(self.home, self.state, 'new')
        self.assertFalse((self.home/'unexpected').exists())
        self.assertTrue(self.old.read_text().endswith('exit 0\n'))
        saved, = self.old.parent.parent.glob('.initial-edited-*')
        self.assertTrue((saved/'maintain.py').read_text().endswith('exit 9\n'))
        saved, = self.current.parent.glob('.old-edited-*')
        self.assertIn('unexpected', (saved/'install.sh').read_text())

    def test_same_build_name_rollback_does_not_toggle(self):
        self.assertEqual(self.install(), 'installed')
        self.agent.unlink()
        self.agent.symlink_to(self.old)
        self.assertEqual(release.recover(self.home, self.state), 'new')
        self.assertEqual(self.install(), 'installed')
        builds = json.loads((self.state/'builds.json').read_bytes())
        self.assertNotEqual(builds['live']['id'], builds['previous']['id'])
        for _ in range(2):
            self.assertEqual(release.rollback(self.home, self.state, 'new'), 'new')
            self.assertEqual(self.agent.resolve(), self.old)

    def test_rollback_writes_unresolved_home(self):
        alias = self.root/'alias'
        alias.symlink_to(self.home)
        self.assertEqual(release.install(self.archive, 'new', alias, self.state)['state'], 'installed')
        release.rollback(alias, self.state, 'new')
        self.assert_old()
        self.assertEqual(self.agent.readlink(), alias/self.old.relative_to(self.home))
        self.assertEqual(self.current.readlink(), alias/'.local/lib/agent-ops/fanout/old')

    def test_hand_install_keeps_previous_for_other_build(self):
        self.assertEqual(self.install(), 'installed')
        path = self.state/'builds.json'
        previous = json.loads(path.read_bytes())['previous']
        self.manual()
        self.assertEqual(release.recover(self.home, self.state), 'manual')
        self.assertEqual(json.loads(path.read_bytes())['previous'], previous)
        self.assertTrue((self.state/previous['archive']).exists())
        shutil.rmtree(self.old.parent)
        release.rollback(self.home, self.state, 'manual')
        self.assertEqual(self.agent.resolve(strict=True), self.old)

    def test_symlink_home_protects_live_directory(self):
        self.assertEqual(self.install(), 'installed')
        alias = self.root/'alias'
        alias.symlink_to(self.home)
        script(self.agent.resolve(), 'exit 9')
        result = release.install(self.archive, 'new', alias, self.state)
        self.assertTrue(self.agent.read_text().endswith('exit 9\n'))
        self.assertIn('reason', result)

    def test_retry_since_follows_revision(self):
        repo = self.repo()
        with patch('time.time', return_value=100.5), patch.object(release, '_busy', return_value=True):
            first = release.sync(repo, self.home, self.state)
        self.assertEqual(first['retry_since'], 100)
        with patch('time.time', return_value=200), patch.object(release, '_download', side_effect=OSError):
            self.assertEqual(release.sync(repo, self.home, self.state)['retry_since'], 100)
            repo = self.repo(revision=8)
            self.assertEqual(release.sync(repo, self.home, self.state)['retry_since'], 200)
        self.assertNotIn('retry_since', release.sync(repo, self.home, self.state))
        self.assertNotIn('retry_since', json.loads((self.state/'release.json').read_bytes()))

    def test_signature_hold_ends_retry_period(self):
        repo = self.repo()
        with patch.object(release, '_busy', return_value=True):
            release.sync(repo, self.home, self.state)
        repo.verified.side_effect = subprocess.CalledProcessError(1, 'verify')
        self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'held')
        self.assertNotIn('retry_since', json.loads((self.state/'release.json').read_bytes()))
        repo.verified.side_effect = None
        self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'installed')

    def test_sigterm_during_activation_counts(self):
        repo = self.repo()
        original = release._run
        def interrupt(home, *args, **kwargs):
            if not kwargs.get('restoring') and args[0].name == 'install.sh':
                raise SystemExit(143)
            return original(home, *args, **kwargs)
        for attempt in range(1, 4):
            with patch.object(release, '_run', interrupt), self.assertRaises(SystemExit):
                release.sync(repo, self.home, self.state)
            self.assertEqual(json.loads((self.state/'release.json').read_bytes())['attempts'], attempt)
            self.assert_old()
        self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'rolled back')

    def test_damaged_release_fields(self):
        self.state.mkdir()
        (self.state/'release.json').write_text('{"revision": 7}')
        result = release.sync(self.repo(), self.home, self.state)
        self.assertEqual(result['state'], 'held')
        self.assertIn('release.json', result['reason'])

    def test_damaged_receiver_state(self):
        self.state.mkdir()
        for name in ('builds.json', 'release.json'):
            path = self.state/name
            for data in ('{', 'null', '[]'):
                path.write_text(data)
                result = release.sync(self.repo(), self.home, self.state)
                self.assertEqual(result['state'], 'held')
                self.assertIn(name, result['reason'])
            path.unlink()

    def test_third_activation_retry_stops_per_revision(self):
        script(self.src/'fanout/install.sh', 'kill -TERM $$')
        self.bundle()
        repo = self.repo()
        for attempt in range(1, 4):
            with patch.object(release, '_download', side_effect=http.client.IncompleteRead(b'')):
                self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'retry')
            result = release.sync(repo, self.home, self.state)
            self.assertEqual(result['state'], 'retry' if attempt < 3 else 'rolled back')
            self.assertEqual(result['attempts'], attempt)
            self.assertTrue(result['reason'])
            self.assert_old()
        self.assertEqual(release.sync(repo, self.home, self.state), result)
        self.assertEqual(self.download.call_count, 3)
        result = release.sync(self.repo(revision=8), self.home, self.state)
        self.assertEqual(result['attempts'], 1)

    def test_local_exceptions_have_reasons(self):
        for error in (tarfile.ReadError(), subprocess.CalledProcessError(2, 'child'),
                      http.client.HTTPException(), RuntimeError()):
            with self.subTest(error=error), patch.object(release, '_extract', side_effect=error):
                for result in (release.install(self.archive, 'new', self.home, self.state),
                               release.sync(self.repo(), self.home, self.state)):
                    self.assertTrue(result['reason'])
                    self.assertNotEqual(result['state'], 'installed')
        repo = self.repo()
        repo.verified.side_effect = subprocess.CalledProcessError(1, 'verify')
        self.assertEqual(release.sync(repo, self.home, self.state),
                         dict(state='held', reason='bad signature'))

    def test_hanging_installers_stop_after_three_restores(self):
        script(self.current/'install.sh', 'exit 0')
        repo = self.repo()
        path = self.state/'builds.json'
        original = release._run
        counts = []
        def run(home, command, *args, **kwargs):
            result = original(home, command, *args, **kwargs)
            if command.name == 'install.sh':
                if kwargs.get('restoring'):
                    counts.append(json.loads(path.read_bytes())['restoring'])
                raise subprocess.TimeoutExpired(command, 1)
            return result
        with patch.object(release, '_run', run):
            for attempt in range(1, 4):
                result = release.sync(repo, self.home, self.state)
                self.assertEqual(result['state'], 'retry' if attempt < 3 else 'rolled back')
                self.assert_old()
        self.assertEqual(counts, [1, 2, 3])
        self.assertIn('restore', result['reason'])
        self.assertEqual(json.loads((self.state/'release.json').read_bytes()), result)
        self.assertFalse({'pending', 'restoring'} & json.loads(path.read_bytes()).keys())
        self.download.assert_called_once()
        result = release.sync(self.repo(revision=8, build='next'), self.home, self.state)
        self.assertEqual(result['state'], 'installed')
        self.assertEqual(self.current.resolve().name, 'next')

    def test_restore_limit_requires_old_links(self):
        repo = self.repo()
        path = self.pending(repo)
        builds = json.loads(path.read_bytes())
        path.write_text(json.dumps(dict(builds, restoring=3)))
        with patch.object(release, '_link', side_effect=OSError('full')):
            self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'retry')
        self.assertIn('pending', json.loads(path.read_bytes()))
        self.assertEqual(self.current.resolve().name, 'new')
        with patch.object(release, '_extract', side_effect=OSError('full')):
            release.sync(repo, self.home, self.state)
        self.assert_old()
        self.assertNotIn('pending', json.loads(path.read_bytes()))

    def test_exhausted_restore_recovers_pruned_directory_before_new_release(self):
        path = self.pending(self.repo())
        builds = json.loads(path.read_bytes())
        path.write_text(json.dumps(dict(builds, restoring=3)))
        shutil.rmtree(self.lib/'fanout/old')
        repo = self.repo(revision=8, build='next')
        result = release.sync(repo, self.home, self.state)
        self.assertEqual(result['state'], 'installed')
        self.assertEqual(self.current.resolve().name, 'next')
        self.assertEqual(release.rollback(self.home, self.state, 'next'), 'old')
        self.assert_old()

    def test_install_stops_after_three_failed_restores(self):
        script(self.current/'install.sh', 'exit 1')
        script(self.src/'fanout/install.sh', 'exit 1')
        self.bundle()
        self.assertEqual(self.install(), 'retry')
        self.assertEqual(self.install(), 'retry')
        result = release.install(self.archive, 'new', self.home, self.state)
        self.assertEqual(result['state'], 'rolled back')
        self.assertIn('restore', result['reason'])
        self.assert_old()
        self.assertIsNone(release.recover(self.home, self.state))
        script(self.src/'fanout/install.sh', 'exit 0')
        self.bundle()
        self.assertEqual(release.install(self.archive, 'next', self.home, self.state)['state'], 'installed')
        self.assertEqual(self.current.resolve().name, 'next')

    def test_restore_count_save_failure_moves_links(self):
        path = self.pending()
        with patch.object(release, '_save', side_effect=OSError('full')):
            self.assertEqual(self.install(), 'retry')
        self.assert_old()
        self.assertIn('pending', json.loads(path.read_bytes()))

    def test_failed_first_restore_counts_once_per_activation(self):
        script(self.src/'fanout/install.sh', 'exit 1')
        self.bundle()
        repo = self.repo()
        original = release._extract
        def extract(*args, **kwargs):
            if kwargs.get('restoring'):
                raise OSError('full')
            return original(*args, **kwargs)
        path = self.state/'builds.json'
        for attempt in range(1, 4):
            if attempt > 1:
                self.assertEqual(release.recover(self.home, self.state), 'old')
            with patch.object(release, '_extract', extract):
                result = release.sync(repo, self.home, self.state)
            self.assertEqual(result['state'], 'retry')
            self.assertEqual(result['attempts'], attempt)
            self.assertIn('pending', json.loads(path.read_bytes()))
        result = release.sync(repo, self.home, self.state)
        self.assertEqual(result['state'], 'rolled back')
        self.assertNotIn('pending', json.loads(path.read_bytes()))
        self.assert_old()
        self.assertEqual(self.download.call_count, 3)

    def test_restore_maintenance_only_keeps_added_fanout(self):
        self.device('later', fanout=False)
        self.assertEqual(self.install(), 'installed')
        script(self.lib/'fanout/manual/fanout', 'exit 0')
        self.current.symlink_to(self.lib/'fanout/manual')
        self.assertEqual(release.recover(self.home, self.state), 'manual')
        self.assertEqual(release.rollback(self.home, self.state, 'manual'), 'initial')
        self.assertEqual(self.agent.resolve(), self.old)
        self.assertEqual(self.current.resolve().name, 'manual')
        self.assertNotIn('pending', json.loads((self.state/'builds.json').read_bytes()))

    def test_hand_install_keeps_last_live_while_pending(self):
        self.assertEqual(self.install(), 'installed')
        path = self.state/'builds.json'
        builds = json.loads(path.read_bytes())
        self.assertEqual(release.install(self.archive, 'next', self.home, self.state)['state'], 'installed')
        builds['pending'] = json.loads(path.read_bytes())['live']
        path.write_text(json.dumps(builds))
        self.manual()
        self.assertEqual(release.recover(self.home, self.state), 'manual')
        self.assertEqual(json.loads(path.read_bytes())['previous'], builds['live'])
        self.assertEqual(release.rollback(self.home, self.state, 'manual'), 'new')
        self.assertEqual(self.current.resolve().name, 'new')

    def test_shortened_step_timeout_does_not_count(self):
        for step in ('maintenance/maintain.py', 'fanout/install.sh'):
            with self.subTest(step=step):
                self.device(Path(step).name)
                command = self.src/step
                original = command.read_text()
                script(command, 'sleep 5')
                self.bundle()
                command.write_text(original)
                with patch('signal.getitimer', return_value=(20.1, 0)):
                    result = release.sync(self.repo(), self.home, self.state)
                self.assertEqual(result['state'], 'retry')
                self.assertEqual(result['attempts'], 0)
                self.assert_old()

    def test_shortened_restore_timeout_does_not_count(self):
        script(self.current/'install.sh', 'sleep 5')
        path = self.pending()
        with patch('signal.getitimer', return_value=(0.1, 0)):
            self.assertEqual(self.install(), 'retry')
        self.assert_old()
        self.assertEqual(json.loads(path.read_bytes()).get('restoring', 0), 0)

    def test_restore_must_clear_pending_before_recording_rollback(self):
        script(self.current/'install.sh', 'exit 1')
        script(self.src/'fanout/install.sh', 'exit 1')
        self.bundle()
        repo = self.repo()
        for _ in range(2):
            self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'retry')
        save = release._save
        def fail_clear(path, data):
            if path.name == 'builds.json' and 'pending' not in data:
                raise OSError('full')
            save(path, data)
        with patch.object(release, '_save', fail_clear):
            self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'retry')
        self.assertIn('pending', json.loads((self.state/'builds.json').read_bytes()))
        self.assertEqual(json.loads((self.state/'release.json').read_bytes())['state'], 'retry')
        self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'rolled back')
        self.assert_old()

    def test_completed_restore_failure_is_final(self):
        script(self.current/'install.sh', 'exit 2')
        repo = self.repo()
        self.pending(repo)
        for _ in range(2):
            self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'retry')
        result = release.sync(repo, self.home, self.state)
        self.assertIn('restore', result['reason'])
        self.assertEqual(result['state'], 'rolled back')
        self.assertIsNone(release.recover(self.home, self.state))
        self.assert_old()
