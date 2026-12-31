import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from test_release_install import script


GH = """#!/usr/bin/python3
import hashlib, json, sys, shutil
from pathlib import Path
home = Path.home()
_, _, action, tag, *args = sys.argv
def value(flag):
    return args[args.index(flag)+1]
path = home/tag
with (home/'calls').open('a') as log:
    print(action, tag, file=log)
if (home/'offline').exists():
    sys.exit(1)
if action == 'view':
    if not path.exists():
        sys.exit('release not found')
    print(path.read_text())
elif action == 'create':
    assert '--draft' in args and not path.exists()
    asset = Path(args[0])
    shutil.copy(asset, home/(tag+'.asset'))
    digest = hashlib.sha256(asset.read_bytes()).hexdigest()
    if (home/'bad').exists():
        digest = '0'*64
    entry = dict(name=asset.name, digest='sha256:'+digest, size=asset.stat().st_size)
    path.write_text(json.dumps(dict(isDraft=True, assets=[entry],
        targetCommitish=value('--target'), body=value('--notes'))))
    if (home/'interrupt').exists():
        sys.exit(1)
elif action == 'edit':
    data = json.loads(path.read_bytes())
    assert data['isDraft'] and '--draft=false' in args
    path.write_text(json.dumps(dict(data, isDraft=False)))
elif action == 'download':
    shutil.copy(home/(tag+'.asset'), value('--output'))
else:
    sys.exit(2)
"""


class PublisherTests(unittest.TestCase):
    def setUp(self):
        import release_publish
        self.publisher = release_publish
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.cfg = self.home/'cfg'
        self.state = self.home/'maintenance'
        self.release = self.home/'release'
        self.policy = self.home/'policy.git'
        self.public = self.home/'public.git'
        self.repo = self.home/'repo'
        self.now = 1800000000
        self.events = self.home/'.local/share/agent-ops/fanout/events/old.jsonl'
        self.events.parent.mkdir(parents=True)
        self.events.write_bytes(b'\xff\nnull\n')
        self.cfg.mkdir()
        self.state.mkdir()
        self.repo.mkdir()
        tools = self.home/'bin'
        tools.mkdir()
        self.enterContext(patch.dict(os.environ, dict(HOME=str(self.home),
            PATH=f'{tools}:/usr/bin:/bin', GIT_CONFIG_GLOBAL=os.devnull,
            FANOUT_HOME='hidden', GH_TOKEN='hidden'), clear=True))
        self.enterContext(patch.object(release_publish, '_public_origin', return_value=str(self.public)))
        for remote in (self.policy, self.public):
            self.run_cmd('git', 'init', '--bare', '-b', 'main', remote)
        (self.cfg/'origin').write_text(str(self.policy))
        self.run_cmd('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'fixture',
                     '-f', self.cfg/'publisher')
        (self.cfg/'signers').write_text('release ' + (self.cfg/'publisher.pub').read_text())
        lib = self.home/'.local/lib/agent-ops'
        self.current = lib/'fanout/current'
        script(lib/'fanout/manual/fanout', 'exit 0')
        self.current.symlink_to(lib/'fanout/manual')
        old = lib/'maintenance/manual/maintain.py'
        script(old, 'exit 0')
        agent = self.home/'.local/bin/agent-ops'
        agent.parent.mkdir(parents=True)
        agent.symlink_to(old)
        (tools/'gh').write_text(GH)
        (tools/'gh').chmod(0o700)
        script(tools/'bun', """
root=$(dirname "$0")/..
test "$HOME" != "$(realpath "$root")"
test -z "${GH_TOKEN-}${FANOUT_HOME-}"
echo "$*" >> "$root/runs"
if [ "$1" = install ]; then test "$2" = --frozen-lockfile; exit; fi
test "$1" = test
case "$*" in
  *a.test.ts*)
    if [ -f "$root/kill" ]; then kill -9 $$; fi
    if [ -f "$root/once" ] || [ -f "$root/twice" ]; then
      rm -f "$root/once"
      echo 'fanout/tests/a.test.ts:' >&2
      echo '(fail) example' >&2
      exit 1
    fi;;
esac""")
        self.run_cmd('git', 'init', '-b', 'main')
        script(self.repo/'maintenance/maintain.py', 'exit 0')
        self.write("maintenance/test_fixture.py", """import os, unittest
class Fixture(unittest.TestCase):
    def test_environment(self):
        self.assertNotIn("GH_TOKEN", os.environ)
        self.assertNotIn("FANOUT_HOME", os.environ)
""")
        script(self.repo/'fanout/install/verify.sh', 'exit 0')
        script(self.repo/'fanout/install/build.sh', """
dest="$2/$(git rev-parse --short HEAD)"
mkdir -p "$dest"
cp maintenance/maintain.py "$dest/fanout"
cp maintenance/maintain.py "$dest/install.sh" """)
        (self.repo/'maintenance/install').mkdir()
        shutil.copy(Path(__file__).parent/"install/bundle.sh", self.repo/'maintenance/install/bundle.sh')
        for name in 'abcde':
            self.write(f'fanout/tests/{name}.test.ts', '')
        self.first = self.commit('one')

    def run_cmd(self, *args):
        return subprocess.run(args, cwd=self.repo, check=True, capture_output=True).stdout.decode().strip()

    def write(self, name, content):
        path = self.repo/name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def commit(self, title, name='fanout/source'):
        self.write(name, title)
        self.run_cmd('git', 'add', '.')
        self.run_cmd('git', '-c', 'user.name=fixture', '-c', 'user.email=fixture',
                     'commit', '-m', title)
        self.run_cmd('git', 'push', self.public, 'main')
        return self.run_cmd('git', 'rev-parse', 'HEAD')

    def tick(self):
        return self.publisher.tick(self.home, self.cfg, self.state, self.now)

    def candidate(self):
        return json.loads((self.release/'candidate.json').read_bytes())

    def manifest(self):
        return json.loads(self.run_cmd('git', '-C', self.policy, 'show', 'main:release.json'))

    def event(self, name, **fields):
        ts = datetime.fromtimestamp(self.now, timezone.utc).isoformat()
        with self.events.open('a') as stream:
            print(json.dumps(dict(event=name, ts=ts, **fields)), file=stream)

    def promote(self):
        self.event('job_end', caller='agent', harness='fake', outcome='ok')
        self.now += 72*3600
        return self.tick()

    def publish(self):
        self.assertEqual(self.tick()['state'], 'soaking')
        self.assertEqual(self.promote()['state'], 'public')
        return self.manifest()

    def crash(self):
        self.now += 1
        self.event('incident', id='crash1', source='fanout', fanout_build=self.candidate()['build'])
        result = self.tick()
        self.assertEqual(result['state'], 'held')
        self.assertIn('crash1', result['notice'])
        self.assertIn('crash1', self.candidate()['reason'])

    def test_docs_only_commit_makes_no_release(self):
        self.publish()
        (self.release/'candidate.json').unlink()
        (self.home/'calls').unlink()
        self.commit('docs', 'README.md')
        self.tick()
        self.assertFalse((self.release/'candidate.json').exists())
        self.assertFalse((self.home/'calls').exists())

    def test_commit_during_soak_waits_then_becomes_next(self):
        self.tick()
        second = self.commit('two')
        self.promote()
        self.assertEqual(self.manifest()['commit'], self.first)
        release = json.loads((self.home/'r1').read_bytes())
        self.assertEqual(release['targetCommitish'], self.first)
        self.assertEqual(release['body'], 'one')
        self.assertFalse(release['isDraft'])
        self.tick()
        self.assertEqual(self.candidate()['commit'], second)

    def test_commit_after_hold_replaces_it(self):
        self.tick()
        self.crash()
        second = self.commit('two')
        self.assertEqual(self.tick()['state'], 'soaking')
        self.assertEqual(self.candidate()['commit'], second)

    def test_file_that_fails_twice_holds_without_install(self):
        (self.home/'twice').touch()
        self.assertEqual(self.tick()['state'], 'held')
        self.assertIn('a.test.ts', self.candidate()['reason'])
        self.assertEqual(self.current.resolve().name, 'manual')
        self.assertEqual((self.home/'runs').read_text().count('a.test.ts'), 2)

    def test_file_that_fails_once_continues(self):
        (self.home/'once').touch()
        self.assertEqual(self.tick()['state'], 'soaking')
        runs = (self.home/'runs').read_text().splitlines()
        self.assertEqual(len(runs), 6)
        self.assertEqual(runs[-1], 'test fanout/tests/a.test.ts')

    def test_crash_holds_and_restores_last_public(self):
        old = self.publish()
        self.commit('two')
        self.tick()
        self.crash()
        self.assertEqual(self.current.resolve().name, old['build'])

    def test_first_release_falls_back_to_the_manual_build(self):
        self.tick()
        self.crash()
        self.assertEqual(self.current.resolve().name, 'manual')

    def test_resolving_the_incident_restarts_the_soak(self):
        self.tick()
        before = self.candidate()
        self.crash()
        self.now += 100
        self.event('incident_resolved', incident='crash1')
        self.assertEqual(self.tick()['state'], 'soaking')
        after = self.candidate()
        self.assertEqual(before['sha256'], after['sha256'])
        self.assertEqual(before['build'], after['build'])
        self.assertNotEqual(before['clock'], after['clock'])
        self.assertEqual(after['clock'], after['started'])

    def test_kill_after_upload_finishes_same_revision(self):
        self.tick()
        (self.home/'interrupt').touch()
        self.assertEqual(self.promote()['state'], 'retry')
        self.tick()
        self.assertEqual(self.manifest()['revision'], 1)
        self.assertEqual((self.home/'calls').read_text().count('create r1'), 1)

    def test_existing_asset_with_other_hash_stops(self):
        self.tick()
        (self.home/'bad').touch()
        self.assertEqual(self.promote()['state'], 'held')
        self.assertFalse(self.run_cmd('git', '-C', self.policy, 'branch'))
        self.assertTrue(json.loads((self.home/'r1').read_bytes())['isDraft'])

    def test_revert_publishes_previous_bundle_as_next_revision(self):
        old = self.publish()
        self.commit('two')
        self.publish()
        self.publisher.revert(self.home, self.cfg, self.state, self.now)
        self.assertEqual(self.manifest()['revision'], 3)
        self.assertEqual(self.manifest()['sha256'], old['sha256'])
        self.assertEqual(self.current.resolve().name, old['build'])
        self.tick()
        self.assertEqual(self.candidate()['status'], 'public')
        third = self.commit('three')
        self.tick()
        self.assertEqual(self.candidate()['commit'], third)

    def test_maintenance_lock_only_defers_install(self):
        with (self.state/'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.tick()
            self.assertTrue(self.candidate()['sha256'])
            self.assertFalse(self.candidate()['started'])
        self.assertEqual(self.tick()['state'], 'soaking')

    def test_killed_tests_stop_after_three_tries(self):
        (self.home/'kill').touch()
        for state in ('retry', 'retry', 'held'):
            self.assertEqual(self.tick()['state'], state)

    def test_hand_install_is_kept(self):
        self.tick()
        self.current.unlink()
        self.current.symlink_to(self.current.parent/'manual')
        self.assertEqual(self.tick()['reason'], 'hand install kept')
        self.assertEqual(self.current.resolve().name, 'manual')

    def test_network_notice_after_a_day(self):
        self.tick()
        (self.home/'offline').touch()
        self.assertFalse(self.promote()['notice'])
        self.now += 86400
        self.assertTrue(self.tick()['notice'])

    def test_rewritten_main_during_soak_blocks_upload(self):
        self.commit('two')
        self.tick()
        self.run_cmd('git', '-C', self.public, 'update-ref', 'refs/heads/main', self.first)
        result = self.promote()
        self.assertEqual(result['reason'], 'main was rewritten')
        self.assertEqual(result['state'], 'held')
        self.assertFalse((self.home/'calls').exists())

    def test_remote_revision_cannot_go_backwards(self):
        self.publish()
        self.commit('two')
        self.publish()
        self.run_cmd('git', '-C', self.policy, 'update-ref', 'refs/heads/main', 'main^')
        result = self.tick()
        self.assertEqual(result['state'], 'held')
        self.assertIn('went backwards', result['notice'])

    def test_release_lock_skips_tick(self):
        self.release.mkdir()
        with (self.release/'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(self.tick()['state'], 'waiting')
        self.assertFalse((self.home/'runs').exists())

    def test_busy_push_resumes_without_repeating_upload(self):
        self.tick()
        with (self.state/'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(self.promote()['state'], 'waiting')
            self.assertFalse(json.loads((self.home/'r1').read_bytes())['isDraft'])
        self.tick()
        self.assertEqual(self.manifest()['revision'], 1)
        self.assertEqual((self.home/'calls').read_text().count('create r1'), 1)

    def test_new_doctor_failure_rolls_back(self):
        script(self.current.resolve()/'fanout', 'echo FAIL old:; exit 1')
        self.tick()
        self.assertEqual(self.candidate()['baseline'], ['old'])
        script(self.current.resolve()/'fanout', 'echo FAIL new:; exit 1')
        result = self.tick()
        self.assertIn('new', result['notice'])
        self.assertEqual(self.current.resolve().name, 'manual')

    def test_invalid_signer_blocks_push(self):
        self.tick()
        (self.cfg/'signers').write_text('')
        self.assertEqual(self.promote()['state'], 'held')
        self.assertFalse(self.run_cmd('git', '-C', self.policy, 'branch'))

    def test_revert_downloads_missing_archive(self):
        old = self.publish()
        self.commit('two')
        self.publish()
        (self.release/('agent-ops-' + old['build'] + '.tar.gz')).unlink()
        self.publisher.revert(self.home, self.cfg, self.state, self.now)
        self.assertEqual(self.manifest()['sha256'], old['sha256'])
        self.assertIn('download r1', (self.home/'calls').read_text())

    def test_crash_during_upload_outage_stops_promotion(self):
        self.tick()
        (self.home/'offline').touch()
        self.assertEqual(self.promote()['state'], 'retry')
        (self.home/'offline').unlink()
        self.crash()
        self.assertEqual(self.current.resolve().name, 'manual')
        self.assertFalse((self.home/'r1').exists())

    def test_maintenance_failure_retries_only_failing_file(self):
        self.write('maintenance/test_break.py', """import unittest
from pathlib import Path
class FailingTest(unittest.TestCase):
    def test_fails(self):
        with Path('attempts').open('a') as stream:
            print('run', file=stream)
        self.fail()
""")
        self.commit('broken')
        self.assertEqual(self.tick()['state'], 'held')
        self.assertIn('test_break.py', self.candidate()['reason'])
        attempts = self.release/'clone/maintenance/attempts'
        self.assertEqual(attempts.read_text().splitlines(), ['run', 'run'])

    def test_lost_push_response_recovers_public_revision(self):
        self.tick()
        with (self.state/'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.promote()
        pending = self.candidate()
        self.tick()
        (self.release/'candidate.json').write_text(json.dumps(pending))
        self.assertEqual(self.tick()['state'], 'public')
        self.assertEqual(self.manifest()['revision'], 1)
        self.assertEqual(self.run_cmd('git', '-C', self.policy, 'rev-list', '--count', 'main'), '1')

    def test_crash_while_manifest_waits_for_lock_stops_push(self):
        self.tick()
        with (self.state/'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.promote()
        self.crash()
        self.assertFalse(self.run_cmd('git', '-C', self.policy, 'branch'))
