import hashlib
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
            with self.assertRaises(ValueError):
                self.install()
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
        with self.assertRaises(ValueError):
            self.install()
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
        replace, run = os.replace, subprocess.run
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

                def execute(*args, **kwargs):
                    result = run(*args, **kwargs)
                    if 'install.sh' in str(args[0]):
                        checkpoint()
                    return result

                try:
                    with patch('os.replace', publish), patch('subprocess.run', execute):
                        os._exit(0 if self.install() == 'installed' else 1)
                finally:
                    os._exit(2)
            code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
            if code == 0:
                self.assertGreater(stop, 4)
                break
            self.assertEqual(code, 77)
            run([self.agent, 'selftest', '--local'], check=True)
            run([self.current/'fanout', 'doctor'], check=True)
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
        self.assertEqual(release.install(self.archive, 'next', self.home, self.state)['state'], 'installed')
        shutil.rmtree(self.old.parent)
        shutil.rmtree(self.lib/'fanout/new')
        release.rollback(self.home, self.state, 'next')
        self.assertEqual(self.agent.resolve(strict=True), self.old)
        self.assertEqual(self.current.resolve(strict=True).name, 'new')

    def test_interrupt_restores_and_reraises(self):
        original = subprocess.run
        def interrupt(args, **kwargs):
            result = original(args, **kwargs)
            if 'install.sh' in str(args[0]):
                raise SystemExit(143)
            return result
        with patch('subprocess.run', interrupt), self.assertRaises(SystemExit):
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
            with patch('subprocess.run', side_effect=error):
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
        stray = self.lib/'.install-stray'
        stray.mkdir()
        synced = []
        original = os.fsync
        def record(fd):
            synced.append(Path(os.readlink(f'/proc/self/fd/{fd}')))
            original(fd)
        with patch('os.fsync', record):
            self.assertEqual(self.install(), 'installed')
        self.assertFalse(stray.exists())
        staged = next(p for p in synced if p.name == 'maintain.py')
        self.assertIn(staged.parent, synced)
        self.assertTrue(staged.parent.parent.name.startswith('.'))

    def test_commands_share_deadline(self):
        original = subprocess.run
        timeouts = []
        def record(args, **kwargs):
            timeouts.append(kwargs['timeout'])
            return original(args, **kwargs)
        with patch('subprocess.run', record):
            self.assertEqual(self.install(), 'installed')
        self.assertLessEqual(timeouts[0], 240)
        self.assertLess(timeouts[-1], timeouts[0])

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
        self.assertEqual(result['state'], 'rolled back')
        self.assertIn('restore', result['reason'])
        self.assertIsNone(release.recover(self.home, self.state))

    def test_stale_executable_mode_is_repaired(self):
        shutil.copytree(self.src/'maintenance', self.lib/'maintenance/new')
        (self.lib/'maintenance/new/maintain.py').chmod(0o600)
        self.assertEqual(self.install(), 'installed')

    def test_timeout_after_activation_retries_within_deadline(self):
        repo = self.repo()
        original = subprocess.run
        script(self.current/'install.sh', 'exit 0')
        timeouts = []
        def run(args, **kwargs):
            if 'install.sh' in str(args[0]):
                timeouts.append(kwargs['timeout'])
            if self.current.resolve().name == 'new' and args[-1] == 'doctor':
                raise subprocess.TimeoutExpired('doctor', 1)
            return original(args, **kwargs)
        with patch('subprocess.run', run):
            result = release.sync(repo, self.home, self.state)
        self.assertEqual(result['state'], 'retry')
        self.assert_old()
        self.assertLess(timeouts[0], timeouts[1])  # reserve time for restoration
        self.assertLessEqual(timeouts[1], 240)
        self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'installed')
