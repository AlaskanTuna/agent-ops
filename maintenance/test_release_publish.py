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
elif action in ('create', 'upload'):
    if action == 'create':
        assert '--draft' in args and not path.exists()
        data = dict(isDraft=True, targetCommitish=value('--target'), body=value('--notes'))
    else:
        data = json.loads(path.read_bytes())
        assert '--clobber' in args and data['isDraft']
    asset = Path(args[0])
    shutil.copy(asset, home/(tag+'.asset'))
    digest = hashlib.sha256(asset.read_bytes()).hexdigest()
    if (home/'bad').exists():
        digest = '0'*64
    entry = dict(name=asset.name, digest='sha256:'+digest, size=asset.stat().st_size)
    entry['state'] = 'uploaded'
    data['assets'] = [entry]
    if action == 'create' and (home/'partial').exists():
        mode = (home/'partial').read_text()
        if mode == 'missing':
            data['assets'] = []
        elif mode == 'digest':
            del entry['digest']
        else:
            entry['state'] = 'starter'
    path.write_text(json.dumps(data))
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
        self.clock = lambda: self.now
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
if [ "$1" = install ]; then test ! -f "$root/deps"; test "$2" = --frozen-lockfile; exit; fi
test "$1" = test
case "$*" in
  *e.test.ts*)
    if [ "$#" = 2 ] && [ -f "$root/flake" ]; then
      rm "$root/flake"
      exit 1
    fi
    if [ "$#" != 2 ] && [ -f "$root/outside" ]; then
      echo "error: outside test"
    fi
    if [ -f "$root/import" ]; then
      echo "error: Cannot find module"
      echo "1 error"
      if [ "$#" = 2 ]; then exit 1; fi
    fi;;
esac
case "$*" in
  *a.test.ts*)
    if [ -f "$root/kill" ]; then kill -9 $$; fi
    if [ -f "$root/once" ] || [ -f "$root/twice" ]; then
      rm -f "$root/once"
      echo 'fanout/tests/a.test.ts:' >&2
      echo 'error: expect(received).toBe(expected)' >&2
      echo '(fail) example' >&2
      echo ' 1 fail' >&2
      exit 1
    fi;;
esac""")
        self.run_cmd('git', 'init', '-b', 'main')
        script(self.repo/'maintenance/maintain.py', 'exit 0')
        self.write("maintenance/test_fixture.py", """import os, unittest
class Fixture(unittest.TestCase):
    def test_environment(self):
        self.assertNotIn("GH_TOKEN", os.environ)
        self.assertEqual(os.environ["XDG_RUNTIME_DIR"], os.environ["HOME"])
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
        return self.publisher.tick(self.home, self.cfg, self.state, self.now, clock=self.clock)

    def candidate(self):
        return json.loads((self.release/'candidate.json').read_bytes())

    def manifest(self):
        return json.loads(self.run_cmd('git', '-C', self.policy, 'show', 'main:release.json'))

    def event(self, name, **fields):
        ts = datetime.fromtimestamp(self.now, timezone.utc).isoformat()
        with self.events.open('a') as stream:
            print(json.dumps(dict(event=name, ts=ts, **fields)), file=stream)

    def upkeep(self, age=0, build=None):
        (self.state/'upkeep.json').write_text(json.dumps(
            dict(build=build or self.candidate()['build'], time=self.now-age)))

    def test_moved_publisher_never_advances_a_soak(self):
        self.assertEqual(self.tick()['state'], 'soaking')
        before = self.candidate()
        (self.cfg/'releases-off').touch()
        self.promote()
        self.assertEqual(self.candidate(), before)
        self.assertFalse((self.home/'calls').exists())

    def test_damaged_publisher_state(self):
        self.tick()
        for path in (self.release/'candidate.json', self.release/'published.json', self.state/'upkeep.json'):
            saved = path.read_bytes() if path.exists() else None
            for data in ('{', 'null', '[]'):
                path.write_text(data)
                result = self.tick()
                self.assertEqual(result['state'], 'held')
                self.assertIn(path.name, result['notice'])
            if saved:
                path.write_bytes(saved)
            else:
                path.unlink()

    def test_upkeep_required(self):
        self.tick()
        self.now += 1
        self.upkeep()
        self.tick()
        self.event('job_end', caller='agent', harness='fake', outcome='ok')
        self.now += 72*3600
        reason = 'maintenance has not completed'
        for age, build in [(0, 'manual'), (72*3600, None), (10801, None), (-1, None)]:
            self.upkeep(age, build)
            result = self.tick()
            self.assertEqual((result['state'], result['reason']), ('soaking', reason))
        self.upkeep(10800)
        self.assertEqual(self.tick()['state'], 'public')

    def test_upkeep_expires_during_upload(self):
        self.tick()
        upload = self.publisher.Publisher.upload
        def slow_upload(publisher):
            upload(publisher)
            self.now += 10801
        with patch.object(self.publisher.Publisher, 'upload', slow_upload):
            result = self.promote()
        self.assertEqual(result['reason'], 'maintenance has not completed')
        self.assertFalse(self.run_cmd('git', '-C', self.policy, 'branch'))

    def test_damaged_busy_record(self):
        self.release.mkdir()
        (self.release/'busy.json').write_text('{')
        self.assertIn('busy.json', self.tick()['notice'])

    def test_upkeep_missing_for_a_day(self):
        self.tick()
        self.assertEqual(self.tick()['reason'], 'maintenance has not completed')
        # The time a publisher was off or paused does not count.
        self.now += 3*86400
        self.assertEqual(self.tick()['state'], 'soaking')
        # Nights off pause the count. They do not restart it.
        for hours in [2]*7 + [10] + [2]*7:
            self.now += hours*3600
            self.assertEqual(self.tick()['state'], 'soaking')
        self.now += 7200
        self.assertEqual(self.tick()['notice'], 'maintenance has not completed')
        self.assertEqual(self.current.resolve().name, 'manual')

    def test_maintenance_hand_install(self):
        self.tick()
        agent = self.home/'.local/bin/agent-ops'
        agent.unlink()
        agent.symlink_to(self.current.parent.parent/'maintenance/manual/maintain.py')
        self.assertEqual(self.tick()['reason'], 'hand install kept')

    def test_hand_install_during_rollback(self):
        self.tick()
        with (self.state/'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.event('incident', id='bad', source='fanout', fanout_build=self.candidate()['build'])
            self.tick()
        self.current.unlink()
        self.current.symlink_to(self.current.parent/'manual')
        self.assertEqual(self.tick()['notice'], 'hand install kept, candidate still live')

    def promote(self):
        self.event('job_end', caller='agent', harness='fake', outcome='ok')
        self.now += 72*3600
        self.upkeep()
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

    def hurry(self):
        return self.publisher.hurry(self.home, self.cfg, self.state, self.now, clock=self.clock)

    def test_now_skips_the_wait_but_not_the_proof(self):
        self.tick()
        self.assertEqual(self.hurry()['reason'], 'maintenance has not completed')
        self.now += 60
        self.upkeep()
        self.assertEqual(self.tick()['reason'], 'waiting for a successful job')
        self.event('job_end', caller='upkeep', harness='fake', outcome='ok')
        self.assertEqual(self.tick()['state'], 'soaking')
        self.event('job_end', caller='agent', harness='fake', outcome='ok')
        self.assertEqual(self.tick()['state'], 'public')
        self.assertEqual(self.manifest()['commit'], self.first)
        # The next release soaks as usual.
        self.commit('two')
        self.tick()
        self.assertNotIn('now', self.candidate())

    def test_now_replaces_an_older_soaking_commit(self):
        self.tick()
        second = self.commit('two')
        self.assertEqual(self.hurry()['state'], 'soaking')
        self.assertEqual(self.candidate()['commit'], second)
        self.assertTrue(self.candidate()['now'])
        self.assertEqual(self.current.resolve().name, self.candidate()['build'])

    def test_now_still_holds_on_a_crash(self):
        self.tick()
        self.hurry()
        self.crash()
        self.assertEqual(self.hurry()['state'], 'held')
        self.now += 1
        self.event('incident_resolved', incident='crash1')
        self.assertEqual(self.tick()['state'], 'soaking')
        self.assertFalse(self.candidate()['now'])

    def test_now_waits_after_a_serious_incident(self):
        self.tick()
        self.hurry()
        self.now += 60
        self.upkeep()
        self.event('incident', id='bad', source='agent', severity='high', fanout_build=self.candidate()['build'])
        self.event('job_end', caller='agent', harness='fake', outcome='ok')
        self.assertIn('24 clean hours', self.tick()['reason'])

    def test_now_with_nothing_new(self):
        self.publish()
        public = self.manifest()
        self.assertEqual(self.hurry()['state'], 'public')
        self.assertEqual(self.manifest(), public)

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
        self.publisher.revert(self.home, self.cfg, self.state, self.now, clock=self.clock)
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
        self.upkeep()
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
        self.publisher.revert(self.home, self.cfg, self.state, self.now, clock=self.clock)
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

    def revert(self):
        return self.publisher.revert(self.home, self.cfg, self.state, self.now, clock=self.clock)

    def saved(self):
        return json.loads((self.release/'published.json').read_bytes())

    def two_public(self):
        good = self.publish()
        self.commit('two')
        self.publish()
        return good

    def test_replace_held_revert_reuses_good_bundle(self):
        good = self.two_public()
        (self.home/'bad').touch()
        self.assertEqual(self.revert()['state'], 'held')
        (self.home/'bad').unlink()
        self.assertEqual(self.revert()['state'], 'public')
        self.assertEqual(self.current.resolve().name, good['build'])
        self.assertEqual(self.manifest()['sha256'], good['sha256'])

    def test_replace_testing_candidate(self):
        self.two_public()
        head = self.commit('three')
        (self.home/'kill').touch()
        self.assertEqual(self.tick()['state'], 'retry')
        self.assertEqual(self.candidate()['status'], 'testing')
        (self.home/'kill').unlink()
        self.assertEqual(self.revert()['state'], 'public')
        self.assertEqual(self.tick()['state'], 'soaking')
        self.assertEqual(self.candidate()['commit'], head)

    def test_replace_soaking_candidate(self):
        self.two_public()
        head = self.commit('three')
        self.assertEqual(self.tick()['state'], 'soaking')
        self.assertEqual(self.revert()['state'], 'public')
        self.assertEqual(self.tick()['state'], 'soaking')
        self.assertEqual(self.candidate()['commit'], head)

    def test_held_revert_keeps_notice_for_two_ticks(self):
        self.two_public()
        (self.home/'bad').touch()
        held = self.revert()
        self.assertEqual(held['state'], 'held')
        self.assertTrue(held['notice'])
        for _ in range(2):
            self.assertEqual(self.tick(), held)
        candidate = self.candidate()
        (self.home/'bad').unlink()
        self.assertEqual(self.revert()['state'], 'public')
        (self.release/'candidate.json').write_text(json.dumps(candidate))
        self.assertFalse(self.tick()['notice'])

    def test_revert_finishes_pending_rollback(self):
        good = self.two_public()
        self.commit('three')
        self.tick()
        self.event('incident', id='crash1', source='fanout', fanout_build=self.candidate()['build'])
        with patch.object(self.publisher.release_install, 'rollback', side_effect=OSError):
            self.assertEqual(self.tick()['state'], 'retry')
        self.assertEqual(self.candidate()['phase'], 'rollback')
        self.assertEqual(self.revert()['state'], 'public')
        self.assertEqual(self.manifest()['commit'], good['commit'])

    def test_revert_hold_restores_public_after_soak_started(self):
        self.two_public()
        public = self.manifest()
        self.commit('three')
        self.assertEqual(self.tick()['state'], 'soaking')
        (self.home/'bad').touch()
        self.assertEqual(self.revert()['state'], 'held')
        self.assertEqual(self.current.resolve().name, public['build'])

    def test_revert_hold_restores_public_after_install_response_lost(self):
        self.two_public()
        public = self.manifest()
        self.commit('three')
        installer = self.publisher.release_install
        install = installer.install

        def lost(*args):
            install(*args)
            raise OSError

        with patch.object(installer, 'install', lost):
            self.assertEqual(self.tick()['state'], 'retry')
        self.assertEqual(self.current.resolve().name, self.candidate()['build'])
        (self.home/'bad').touch()
        self.assertEqual(self.revert()['state'], 'held')
        self.assertEqual(self.current.resolve().name, public['build'])

    def test_busy_locks_notice_after_a_day(self):
        self.release.mkdir()
        for directory in (self.release, self.state):
            with self.subTest(directory=directory.name), (directory/'lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                self.assertFalse(self.tick()['notice'])
                self.now += 86400
                result = self.tick()
                self.assertEqual(result['state'], 'waiting')
                self.assertEqual(result['notice'], directory.name + ' busy')

    def test_busy_fanout_preserves_retry_since(self):
        (self.home/'deps').touch()
        self.assertEqual(self.tick()['state'], 'retry')
        (self.home/'deps').unlink()
        with patch.object(self.publisher.release_install, '_busy', return_value=True):
            self.now += 3600
            self.assertFalse(self.tick()['notice'])
            self.now += 23*3600
            self.assertEqual(self.tick()['notice'], 'fanout busy')
        self.assertEqual(self.tick()['state'], 'soaking')
        self.assertNotIn('retry_since', self.saved())

    def test_unexplained_part_does_not_hold_a_new_flake(self):
        (self.home/'once').touch()
        (self.home/'outside').touch()
        (self.home/'flake').touch()
        self.assertEqual(self.tick()['state'], 'soaking')
        self.assertFalse((self.home/'flake').exists())

    def test_public_network_failure_retries_for_a_day(self):
        self.publish()
        self.public.rename(self.home/'unavailable')
        result = self.tick()
        self.assertEqual(result['state'], 'retry')
        self.assertFalse(result['notice'])
        self.now += 86400
        self.assertEqual(self.tick()['notice'], result['reason'])

    def test_held_network_failure_keeps_hold_notice(self):
        self.tick()
        self.crash()
        reason = self.candidate()['reason']
        self.policy.rename(self.home/'unavailable')
        result = self.tick()
        self.assertEqual(result['state'], 'retry')
        self.assertEqual(result['notice'], reason)
        self.now += 86400
        notice = self.tick()['notice']
        self.assertIn(reason, notice)
        self.assertIn(result['reason'], notice)

    def test_revert_lost_push_response(self):
        good = self.publish()
        bad = self.commit('two')
        self.publish()
        push = self.publisher.docs_publish.push

        def lost(*args):
            push(*args)
            raise OSError

        with patch.object(self.publisher.docs_publish, 'push', lost):
            self.assertEqual(self.revert()['state'], 'retry')
        self.assertEqual(self.manifest()['revision'], 3)
        with patch.object(self.publisher.release_install, 'install') as install:
            self.assertEqual(self.revert()['state'], 'public')
            install.assert_not_called()
        self.assertEqual(self.saved()['skipped'], [bad])
        self.assertEqual(self.revert()['reason'], 'no previous public release')
        self.assertFalse((self.home/'r4').exists())
        self.assertEqual(self.current.resolve().name, good['build'])

    def test_fix_draft_repairs_incomplete_uploads(self):
        for revision, mode in enumerate(('missing', 'digest', 'starter'), 1):
            with self.subTest(mode=mode):
                (self.home/'partial').write_text(mode)
                self.commit(mode)
                self.publish()
                self.assertIn(f'upload r{revision}', (self.home/'calls').read_text())

    def test_fix_reserve_before_upload_and_rollback_on_asset_hold(self):
        self.tick()
        (self.home/'bad').touch()
        self.assertEqual(self.promote()['state'], 'held')
        self.assertEqual(self.current.resolve().name, 'manual')
        self.assertEqual(self.saved()['reserved'], 1)
        before = (self.home/'r1').read_bytes()
        (self.home/'bad').unlink()
        self.commit('two')
        self.assertEqual(self.publish()['revision'], 2)
        self.assertEqual((self.home/'r1').read_bytes(), before)

    def test_fix_revert_without_main_and_skip_held(self):
        oldest = self.publish()
        self.commit('two')
        good = self.publish()
        bad = self.commit('three')
        self.publish()
        held = self.commit('four')
        self.tick()
        self.crash()
        archive = self.release/('agent-ops-' + good['build'] + '.tar.gz')
        archive.write_bytes(b'broken')
        self.public.rename(self.home/'unavailable')
        self.assertEqual(self.revert()['state'], 'public')
        self.assertEqual(self.manifest()['commit'], good['commit'])
        self.assertCountEqual(self.saved()['skipped'], [bad, held])
        self.assertEqual((self.home/'calls').read_text().count('download r2'), 1)
        self.assertEqual(self.revert()['state'], 'public')
        self.assertEqual(self.manifest()['commit'], oldest['commit'])

    def test_fix_prune_only_bundles(self):
        first = self.publish()
        self.commit('two')
        second = self.publish()
        other = self.release/'agent-ops-!.tar.gz'
        other.touch()
        self.commit('three')
        third = self.publish()
        for item in (second, third):
            self.assertTrue((self.release/('agent-ops-' + item['build'] + '.tar.gz')).exists())
        self.assertTrue(other.exists())
        self.assertFalse((self.release/('agent-ops-' + first['build'] + '.tar.gz')).exists())

    def test_fix_main_accept(self):
        self.publish()
        self.commit('two')
        self.publish()
        self.run_cmd('git', '-C', self.public, 'update-ref', 'refs/heads/main', self.first)
        before = self.candidate()
        self.assertEqual(self.tick()['notice'], 'main was rewritten')
        self.assertEqual(self.candidate(), before)
        self.publisher.accept_main(self.home, self.cfg, self.state, self.now)
        self.assertEqual(self.saved()['head'], self.first)
        self.assertEqual(self.tick()['state'], 'soaking')

    def test_accept_main_drops_a_discarded_candidate(self):
        self.publish()
        public = self.manifest()
        self.commit('two')
        self.assertEqual(self.tick()['state'], 'soaking')
        self.run_cmd('git', '-C', self.public, 'update-ref', 'refs/heads/main', self.first)
        self.publisher.accept_main(self.home, self.cfg, self.state, self.now)
        self.assertFalse((self.release/'candidate.json').exists())
        current = self.home/'.local/lib/agent-ops/fanout/current'
        self.assertEqual(current.resolve().name, public['build'])
        self.now += 80*3600
        self.tick()
        self.assertEqual(self.manifest(), public)

    def test_accept_main_after_a_hold_is_accepted(self):
        self.publish()
        self.commit('two')
        self.tick()
        self.crash()
        self.assertEqual(self.candidate()['status'], 'held')
        self.run_cmd('git', '-C', self.public, 'update-ref', 'refs/heads/main', self.first)
        result = self.publisher.accept_main(self.home, self.cfg, self.state, self.now)
        self.assertEqual((result['state'], result['notice']), ('accepted', ''))

    def test_accept_main_reports_a_candidate_that_stays_live(self):
        self.publish()
        self.commit('two')
        self.tick()
        self.current.unlink()
        self.current.symlink_to(self.current.parent/'manual')
        self.run_cmd('git', '-C', self.public, 'update-ref', 'refs/heads/main', self.first)
        result = self.publisher.accept_main(self.home, self.cfg, self.state, self.now)
        self.assertEqual((result['state'], result['notice']), ('held', 'hand install kept, candidate still live'))
        self.assertEqual(self.candidate()['status'], 'held')

    def test_fix_clear_hold_when_diff_disappears(self):
        self.publish()
        self.commit('two')
        self.tick()
        self.crash()
        before = self.candidate()
        self.public.rename(self.home/'unavailable')
        self.assertTrue(self.tick()['notice'])
        self.assertEqual(self.candidate(), before)
        (self.home/'unavailable').rename(self.public)
        self.commit('one')
        self.assertFalse(self.tick()['notice'])
        self.assertNotEqual(self.publisher.status(self.state).get('status'), 'held')

    def test_fix_import_failure_with_flake(self):
        (self.home/'once').touch()
        (self.home/'import').touch()
        self.assertIn('e.test.ts', self.tick()['notice'])

    def test_fix_maintenance_import_failure_with_flake(self):
        self.write('maintenance/test_import.py', 'raise ImportError()')
        self.write('maintenance/test_flake.py', '''import unittest
from pathlib import Path
class Flake(unittest.TestCase):
    def test_flake(self):
        marker = Path('ran')
        if not marker.exists():
            marker.touch()
            self.fail()
''')
        self.commit('broken')
        self.assertIn('test_import.py', self.tick()['notice'])

    def test_fix_dependencies_retry(self):
        (self.home/'deps').touch()
        for _ in range(4):
            result = self.tick()
            self.assertEqual(result['state'], 'retry')
            self.now += 86400
        self.assertTrue(result['notice'])

    def test_fix_bundle_reason(self):
        script(self.repo/'maintenance/install/bundle.sh', 'echo first; echo "$PWD/build failed"; exit 1')
        self.commit('broken')
        result = self.tick()
        self.assertIn('failed', result['notice'])
        self.assertNotIn('/', result['reason'])

    def test_live_install_clock(self):
        self.clock = lambda: self.now + 120
        self.tick()
        stamp = datetime.fromtimestamp(self.now + 120, timezone.utc).isoformat()
        self.assertEqual(self.candidate()['started'], stamp)
        self.assertEqual(self.candidate()['clock'], stamp)

    def test_live_crash_before_doctor_and_failed_rollback(self):
        self.tick()
        self.event('incident', id='crash1', source='fanout', fanout_build=self.candidate()['build'])
        installer = self.publisher.release_install
        with patch.object(installer, 'doctor_failures', side_effect=OSError), \
                patch.object(installer, 'rollback', side_effect=OSError):
            for _ in range(2):
                result = self.tick()
                self.assertIn('crash1', result['reason'])
                self.assertIn('crash1', result['notice'])
        self.assertEqual(self.tick()['state'], 'held')
        self.assertEqual(self.current.resolve().name, 'manual')

    def test_sigterm_during_publisher_activation(self):
        installer = self.publisher.release_install
        original = installer._run
        def interrupt(home, *args, **kwargs):
            if args[0].name == 'install.sh' and not kwargs.get('restoring'):
                raise SystemExit(143)
            return original(home, *args, **kwargs)
        for attempt in range(1, 4):
            with patch.object(installer, '_run', interrupt), self.assertRaises(SystemExit):
                self.tick()
            self.assertEqual(self.candidate()['tries'], attempt)
        self.assertEqual(self.tick()['state'], 'held')

    def test_live_doctor_timeout(self):
        self.tick()
        with patch.object(self.publisher.release_install, 'doctor_failures',
                          side_effect=subprocess.TimeoutExpired('doctor', 45)):
            self.assertEqual(self.tick()['state'], 'soaking')
            self.assertEqual(self.tick()['notice'], 'new doctor failures: doctor')
        self.assertEqual(self.current.resolve().name, 'manual')

    def test_live_baseline_unavailable(self):
        script(self.current.resolve()/'fanout', 'exit 2')
        self.assertEqual(self.tick()['state'], 'soaking')
        self.assertEqual(self.candidate()['baseline'], [])
        script(self.current.resolve()/'fanout', 'exit 2')
        self.assertEqual(self.tick()['state'], 'soaking')

    def test_live_counted_install_retries(self):
        retry = dict(state='retry', count=True, reason='install deadline')
        installer = self.publisher.release_install
        with patch.object(installer, 'install', return_value=retry), \
                patch.object(installer, 'rollback', wraps=installer.rollback) as rollback:
            self.assertFalse(self.tick()['notice'])
            self.now += 86400
            self.assertEqual(self.tick()['notice'], retry['reason'])
            result = self.tick()
            self.assertEqual(result['state'], 'held')
            self.assertEqual(result['notice'], retry['reason'])
            rollback.assert_called_once_with(self.home, self.state, self.candidate()['build'])

    def test_live_corrupt_archive_retry(self):
        import tarfile
        with patch.object(self.publisher.release_install, 'install',
                          side_effect=[tarfile.ReadError(), SystemExit()]):
            self.assertEqual(self.tick()['state'], 'retry')
            with self.assertRaises(SystemExit):
                self.tick()

    def test_resume_deadline_after_soak_before_push(self):
        self.tick()
        with (self.state/'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.promote()
        elapsed = 0

        def check(home):
            nonlocal elapsed
            elapsed = 900
            return set()

        with patch.object(self.publisher, 'time') as timer, \
                patch.object(self.publisher.release_install, 'doctor_failures', check):
            timer.monotonic.side_effect = lambda: elapsed
            self.tick()
        self.assertFalse(self.run_cmd('git', '-C', self.policy, 'branch'))
        self.assertEqual(self.tick()['state'], 'public')

    def test_resume_upload_hand_install_kept(self):
        self.tick()
        (self.home/'offline').touch()
        self.promote()
        self.current.unlink()
        self.current.symlink_to(self.current.parent/'manual')
        self.assertEqual(self.tick()['reason'], 'hand install kept')
        self.assertEqual(self.candidate()['status'], 'held')

    def test_resume_after_baseline_timeout(self):
        with patch.object(self.publisher.release_install, 'doctor_failures',
                          side_effect=subprocess.TimeoutExpired('doctor', 45)):
            self.assertEqual(self.tick()['state'], 'retry')
        self.assertEqual(self.current.resolve().name, 'manual')
        self.assertEqual(self.tick()['state'], 'soaking')

    def test_error_outside_maintenance_test_reruns_all_files(self):
        self.write('maintenance/test_setup.py', '''import unittest
from pathlib import Path
class Setup(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        marker = Path('setup')
        if not marker.exists():
            marker.touch()
            raise RuntimeError()
    def test_ok(self):
        pass
''')
        self.write('maintenance/test_other.py', '''from pathlib import Path
import unittest
class Other(unittest.TestCase):
    def test_record(self):
        with Path('runs').open('a') as stream:
            print('run', file=stream)
''')
        self.commit('setup error')
        self.assertEqual(self.tick()['state'], 'soaking')
        attempts = self.release/'clone/maintenance/runs'
        self.assertEqual(attempts.read_text().splitlines(), ['run', 'run'])
