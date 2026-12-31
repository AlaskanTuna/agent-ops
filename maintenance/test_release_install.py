import hashlib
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
        script(self.src/'maintenance/maintain.py', 'test "$*" = "sync --dry-run --local"')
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
        script(self.root/'gh', """
test "$1 $2 $3" = "release download r7"
echo "$*" >> "$HOME/downloads"
cat "$HOME/../bundle.tar.gz"
""")
        self.enterContext(patch.dict(os.environ, PATH=str(self.root) + os.pathsep + os.environ['PATH']))
        return repo

    def test_same_bad_revision_is_not_retried(self):
        script(self.src/'fanout/fanout', 'echo "FAIL path: missing"; exit 1')
        self.bundle()
        repo = self.repo()
        for _ in range(2):
            self.assertEqual(release.sync(repo, self.home, self.state)['state'], 'rolled back')
            self.assert_old()
        repo.verified.assert_called_with('release.json', 'agent-ops-release')
        downloads = (self.home/'downloads').read_text().splitlines()
        self.assertEqual(len(downloads), 1)
        self.assertIn('agent-ops-new.tar.gz', downloads[0])

    def test_device_without_fanout_gets_maintenance_only(self):
        self.device('minimal', fanout=False)
        self.assertEqual(self.install(), 'installed')
        self.assertFalse(self.current.parent.exists())
        self.assertNotEqual(self.agent.resolve(), self.old)
        subprocess.run([self.agent, 'sync', '--dry-run', '--local'], check=True)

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
        self.assertEqual(release.rollback(self.home, self.state), 'old')
        self.assert_old()

    def test_revert_keeps_only_live_and_previous_archives(self):
        for build in ('new', 'next', 'new'):
            result = release.install(self.archive, build, self.home, self.state)
            self.assertEqual(result['state'], 'installed')
            self.assertEqual(self.current.resolve().name, build)
        self.assertEqual(len(list(self.state.glob('*.tar.gz'))), 2)
        shutil.rmtree(self.lib/'fanout/next')
        shutil.rmtree(self.lib/'maintenance/next')
        self.assertEqual(release.rollback(self.home, self.state), 'next')
        self.assertEqual(self.agent.resolve().parent.name, 'next')
        self.assertTrue((self.current/'fanout').is_file())

    def test_existing_directory_cannot_substitute_for_bundle(self):
        script(self.lib/'maintenance/new/maintain.py', 'touch "$HOME/ran"')
        with self.assertRaises(ValueError):
            self.install()
        self.assertFalse((self.home/'ran').exists())
        self.assert_old()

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
            run([self.agent, 'sync', '--dry-run', '--local'], check=True)
            run([self.current/'fanout', 'doctor'], check=True)
            self.assertEqual(self.install(), 'installed')
            self.assertEqual(self.current.resolve().name, 'new')
            self.assertNotEqual(self.agent.resolve(), self.old)
            self.assertEqual(release.rollback(self.home, self.state), 'old')
            self.assert_old()
        else:
            self.fail('install never finished')
