import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import docs_publish
import maintain as m
import releaser
from signed import sign


class Publisher(unittest.TestCase):
    def setUp(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        cfg = home/'.config/agent-ops/maintenance'
        cfg.mkdir(parents=True)
        self.enterContext(patch.multiple(m, HOME=home, STATE=home/'state', CFG=cfg))
        m.STATE.mkdir()
        (cfg/'device').write_text('wsl2')
        (cfg/'publisher').touch()
        self.now = 200000
        self.enterContext(patch.object(m.time, 'time', side_effect=lambda: self.now))
        self.notice = home/'release/notice.json'
        self.publish = self.enterContext(patch('docs_publish.tick', return_value=dict(state='waiting')))
        self.release = self.enterContext(patch('release_publish.tick', return_value=dict(notice='')))

    def test_release_outside_maintenance_lock_and_no_overlap(self):
        self.publish.side_effect = RuntimeError

        def release(*args):
            with (m.STATE/'lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.release.side_effect = None
            releaser.tick()
            return dict(notice='doctor failed')

        self.release.side_effect = release
        self.check(dict(state='held', error='local edit'), 1)
        self.release.assert_called_once_with(m.HOME, m.CFG, m.STATE, 200000)
        self.publish.assert_called_once()
        self.assertEqual(self.notices()['release'], 'doctor failed')
        self.assertEqual(self.notices()['devices'], ['dev1: local edit'])
        m.save('pause', True)
        self.check(dict(state='current'))
        self.assertEqual(self.release.call_count, 1)
        self.assertEqual(self.notices()['release'], 'doctor failed')
        m.save('pause', False)
        self.publish.side_effect = None
        self.publish.return_value = dict(state='held', reason='missing tool')
        self.release.side_effect = OSError
        self.check(dict(state='current'))
        self.assertEqual(self.notices()['docs'], 'held: missing tool')
        self.release.side_effect = None
        self.check(dict(state='current'))
        self.assertEqual(self.notices()['release'], '')

    def test_release_check_failure_replaces_missing_or_damaged_notice(self):
        for damaged in (None, '{', '[]'):
            def fail(*args):
                if damaged is None:
                    self.notice.unlink()
                else:
                    self.notice.write_text(damaged)
                raise OSError('private')

            self.release.side_effect = fail
            self.check(dict(state='current'))
            self.assertEqual(self.notices()['release'], 'release check failed (OSError)')

    def test_waiting_release_notice_after_one_day(self):
        for state in ('retry', 'waiting'):
            for since in (self.now - 86400, None, True, '1'):
                release = dict(state=state, reason='fanout busy')
                if since is not None:
                    release['retry_since'] = since
                self.assertEqual(self.check(dict(release=release)), [])
            release['retry_since'] = self.now - 86401
            for reason in ('install deadline', 'fanout busy', 'links changed', 'unit has local edits',
                           'restore OSError', 'restore InterruptedError'):
                release['reason'] = reason
                self.assertEqual(self.check(dict(release=release)), ['dev1: release waiting: ' + reason])
            release['reason'] = 'restore private'
            self.assertEqual(self.check(dict(release=release)), ['dev1: release problem'])
            release['state'] = 'none'
            self.assertEqual(self.check(dict(release=release)), [])
        self.assertEqual(self.check(dict(release=dict(state='installed', reason='unit has local edits'))),
                         ['dev1: unit has local edits'])

    def test_release_device_reasons_and_builds(self):
        for state in ('rolled back', 'held'):
            release = dict(state=state, build='1.2.3-abcdef0-20270101000000', reason='doctor failed')
            self.assertEqual(self.check(dict(release=release)), ['dev1: release doctor failed'])
            for change in (dict(reason='private'), dict(build='arbitrary'), dict(reason=[]), dict(build=1)):
                self.assertEqual(self.check(dict(release=dict(release, **change))), ['dev1: release problem'])

    def notices(self):
        return json.loads(self.notice.read_bytes())

    def test_timer_verifies_release_before_copying_maintenance(self):
        bin_dir = m.HOME/'.local/bin'
        bin_dir.mkdir(parents=True)
        for name, body in [('agent-ops', 'exit 0'), ('systemctl', 'exit 0'), ('loginctl', 'echo yes'),
                           ('systemd-analyze', '[[ "$*" != *agent-ops-release* ]]')]:
            path = bin_dir/name
            path.write_text('#!/bin/bash\n' + body)
            path.chmod(0o700)
        result = subprocess.run(['bash', Path(m.__file__).parent/'install/timer.sh'],
                                env=dict(HOME=str(m.HOME), PATH=f'{bin_dir}:/usr/bin:/bin'),
                                capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(list((m.HOME/'.config/systemd/user').glob('agent-ops-*')))

    def timer_fixture(self):
        source = Path(m.__file__).parent
        live = m.HOME/'live'
        shutil.copytree(source/'systemd', live/'systemd')
        (live/'install').mkdir()
        shutil.copy(source/'install/timer.sh', live/'install')
        bin_dir = m.HOME/'.local/bin'
        bin_dir.mkdir(parents=True)
        for name, body in [('systemctl', 'echo "$*" >> "$HOME/log"; echo yes'),
                           ('loginctl', 'echo yes'), ('systemd-analyze', 'exit 0')]:
            path = bin_dir/name
            path.write_text('#!/bin/bash\n' + body)
            path.chmod(0o700)
        agent = bin_dir/'agent-ops'
        agent.touch(mode=0o700)
        env = dict(HOME=str(m.HOME), PATH=f'{bin_dir}:/usr/bin:/bin')
        cmd = ['bash', live/'install/timer.sh']
        return live, agent, cmd, env

    def test_timer_preserves_edits_and_updates_other_units(self):
        live, _, cmd, env = self.timer_fixture()
        dest = m.HOME/'.config/systemd/user'
        dest.mkdir(parents=True)
        timer = dest/'agent-ops-maintain.timer'
        timer.write_text('local')
        old = m.HOME/'.local/lib/agent-ops/maintenance/old/systemd'
        old.mkdir(parents=True)
        service = dest/'agent-ops-maintain.service'
        service.write_text('old')
        (old/service.name).write_text('old')

        def refresh():
            return subprocess.run(cmd + ['--refresh'], env=env, capture_output=True, text=True)

        result = refresh()
        self.assertEqual(result.returncode, 3)
        self.assertIn('unit agent-ops-maintain.timer has local edits', result.stderr)
        self.assertEqual(timer.read_text(), 'local')
        self.assertIn('TimeoutStartSec=600', service.read_text())
        service.write_text('old')
        timer.write_bytes((live/'systemd'/timer.name).read_bytes())
        self.assertEqual(refresh().returncode, 3)
        self.assertEqual(service.read_text(), 'old')
        self.assertNotIn('enable', (m.HOME/'log').read_text())
        subprocess.run(cmd, env=env, capture_output=True, check=True)
        records = m.HOME/'.local/state/agent-ops/maintenance'
        self.assertIn('old', [p.read_text() for p in records.rglob('*') if p.is_file()])
        self.assertEqual(service.read_bytes(), (live/'systemd'/service.name).read_bytes())

    def test_refresh_keeps_edits_made_during_verification(self):
        live, agent, cmd, env = self.timer_fixture()
        subprocess.run(cmd, env=env, capture_output=True, check=True)
        unit = live/'systemd/agent-ops-maintain.service'
        unit.write_text(unit.read_text() + '# changed')
        dest = m.HOME/'.config/systemd/user'/unit.name
        (agent.parent/'systemd-analyze').write_text(f'#!/bin/bash\necho local > "{dest}"')
        result = subprocess.run(cmd + ['--refresh'], env=env, capture_output=True)
        self.assertEqual(result.returncode, 3)
        self.assertEqual(dest.read_text(), 'local\n')

    def test_timer_retries_reload_after_copy(self):
        live, agent, cmd, env = self.timer_fixture()
        subprocess.run(cmd, env=env, capture_output=True, check=True)
        cmd.append('--refresh')
        unit = live/'systemd/agent-ops-maintain.service'
        unit.write_text(unit.read_text() + '# changed')
        ctl = agent.parent/'systemctl'
        original = ctl.read_text()
        ctl.write_text('#!/bin/bash\nexit 1')
        self.assertNotEqual(subprocess.run(cmd, env=env).returncode, 0)
        self.assertEqual((m.HOME/'.config/systemd/user'/unit.name).read_bytes(), unit.read_bytes())
        ctl.write_text(original)
        (m.HOME/'log').write_text('')
        for _ in range(2):
            subprocess.run(cmd, env=env, check=True)
        self.assertEqual((m.HOME/'log').read_text().splitlines(), ['--user daemon-reload'])

    def test_recovery_service_runs_only_on_failure(self):
        live, _, cmd, env = self.timer_fixture()
        subprocess.run(cmd, env=env, capture_output=True, check=True)
        dest = m.HOME/'.config/systemd/user'
        service = (dest/'agent-ops-maintain.service').read_text()
        self.assertIn('OnFailure=agent-ops-recover.service', service)
        recover = (dest/'agent-ops-recover.service').read_text()
        script = '%h/.local/lib/agent-ops/previous/maintain.py'
        for line in ('Type=oneshot', 'TimeoutStartSec=300', 'ConditionPathExists=' + script,
                     'ExecStart=/usr/bin/python3 -B ' + script + ' recover-build'):
            self.assertIn(line, recover.splitlines())
        for line in service.splitlines():
            if line.startswith(('Environment=PATH=', 'UMask=')):
                self.assertIn(line, recover.splitlines())
        self.assertNotIn('recover', (m.HOME/'log').read_text())

    def test_failed_upkeep_cannot_start_old_recovery_when_moved(self):
        _, agent, cmd, env = self.timer_fixture()
        subprocess.run(cmd, env=env, capture_output=True, check=True)
        agent.write_text('#!/bin/sh\nexit 1\n')
        current = m.HOME/'.local/lib/agent-ops/fanout/current'
        current.parent.mkdir(parents=True)
        current.symlink_to('active')
        old = current.parent.parent/'previous/maintain.py'
        old.parent.mkdir()
        old.write_text(f"from pathlib import Path\np = Path({str(current)!r})\np.unlink()\np.symlink_to('old')")
        unit = m.HOME/'.config/systemd/user/agent-ops-recover.service'
        lines = unit.read_text().replace('%h', str(m.HOME)).splitlines()
        conditions = [line for line in lines if line.startswith('ConditionPathExists=')]
        for moved in (True, False):
            switch = m.CFG/'releases-off'
            if moved:
                switch.touch()
            else:
                switch.unlink()
            self.assertEqual(subprocess.run([agent, 'upkeep', '--due'], env=env).returncode, 1)
            if not subprocess.run(['/usr/bin/systemd-analyze', 'condition', *conditions],
                                  env=env, capture_output=True).returncode:
                subprocess.run(['/usr/bin/python3', '-B', old, 'recover-build'], env=env, check=True)
            self.assertEqual(current.readlink().name, 'active' if moved else 'old')

    def test_activation_refreshes_live_units_without_restarting(self):
        live, agent, cmd, env = self.timer_fixture()
        subprocess.run(cmd, env=env, capture_output=True, check=True)
        again = subprocess.run(cmd, env=env, capture_output=True, check=True)
        self.assertEqual((again.stdout, again.stderr), (b'', b''))
        log = m.HOME/'log'
        log.write_text('')
        unit = live/'systemd/agent-ops-release.service'
        self.assertIn('TimeoutStartSec=20min', unit.read_text())
        unit.write_text(unit.read_text() + '# new build\n')

        def activate(*args):
            agent.rename(live/'maintain.py')
            agent.symlink_to(live/'maintain.py')
            return dict(notice='')

        self.release.side_effect = activate
        m.save('devices-checked', self.now)
        with patch.dict(os.environ, env, clear=True):
            releaser.tick()
        self.assertEqual((m.HOME/'.config/systemd/user'/unit.name).read_bytes(), unit.read_bytes())
        self.assertEqual(log.read_text().splitlines(), ['--user daemon-reload'])

    def test_publisher_gate_and_lock(self):
        (m.CFG/'device').write_text('dev1')
        releaser.tick()
        (m.CFG/'device').write_text('wsl2')
        with (m.STATE/'lock').open('a') as owner:
            fcntl.flock(owner, fcntl.LOCK_EX)
            releaser.tick()
        self.publish.assert_not_called()

    def check(self, health, code=0):
        response = subprocess.CompletedProcess([], code, json.dumps({'dev1': health}))

        run = subprocess.run

        def reply(cmd, **options):
            if cmd[0] == 'ssh-keygen':
                return run(cmd, **options)
            if cmd[3] == 'wsl2':
                return subprocess.CompletedProcess(cmd, 0, '{"wsl2":{"state":"current"}}')
            return response

        with patch.object(subprocess, 'run', side_effect=reply):
            releaser.tick()
        self.now += 3600
        return self.notices()['devices']

    def test_receiver_text_and_wrong_types(self):
        for health in [
            dict(state='run this'), dict(state=[]), dict(state='held', error='run this'),
            dict(state='held', error={}), dict(docs=[]), dict(docs=dict(state='run this')),
            dict(docs=dict(state='held', error='run this')),
            dict(docs=dict(state='held', conflicts='a')),
            dict(docs=dict(harness_error=True, harness_detail=True)),
            dict(docs=dict(harness_error=True, harness_detail='run this')),
        ]:
            with self.subTest(health=health):
                self.assertEqual(self.check(health), ['dev1: unknown problem'])

    def manifest(self, names):
        clone = m.STATE/'docs-clone'
        clone.mkdir()
        (clone/'docs.json').write_text(json.dumps(dict(files=dict.fromkeys(names, {}))))
        key = m.CFG/'publisher'
        key.unlink()
        subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'fixture', '-f', key], check=True)
        (m.CFG/'signers').write_text('release ' + key.with_suffix('.pub').read_text())
        sign(clone/'docs.json', docs_publish.NAMESPACE, key)

    def test_only_manifest_names_and_parents_are_shown(self):
        name = 'agents/docs/a file.md'
        docs = dict(state='held', conflicts=['agents/docs/extra.md', name, '../a.md'])
        self.assertEqual(self.check(dict(docs=docs)), ['dev1: docs 3 other files'])
        self.manifest([name])
        self.assertEqual(self.check(dict(docs=docs)), ['dev1: docs ' + name + ', 2 other files'])
        docs['conflicts'] = [{}, 'agents/docs/a\nrun this.md', 'agents/docs']
        self.assertEqual(self.check(dict(docs=docs)), ['dev1: docs agents/docs, 2 other files'])

    def test_unsigned_manifest_names_are_not_shown(self):
        name = 'agents/docs/a.md'
        self.manifest([name])
        path = m.STATE/'docs-clone/docs.json'
        path.write_text(json.dumps(dict(files={name: {}, 'agents/docs/run this.md': {}})))
        self.assertEqual(self.check(dict(docs=dict(state='held', conflicts=[name]))),
                         ['dev1: docs 1 other file'])

    def test_retry_does_not_hide_a_stopped_device(self):
        health = dict(state='held', error='CalledProcessError', stale=True, docs=dict(state='retry'))
        self.assertEqual(self.check(health, 1),
                         ['dev1: CalledProcessError, no successful sync for 48 hours'])

    def test_retry_keeps_device_notice(self):
        previous = self.check(dict(docs=dict(state='held', error='local edit')))
        self.now += 7*86400
        self.assertEqual(self.check(dict(docs=dict(state='retry'))), previous)
        self.assertEqual(self.check(dict(state='unreachable')), previous)

    def test_missing_harness_detail(self):
        docs = dict(harness_error=True)
        self.assertEqual(self.check(dict(docs=docs)), ['dev1: harness error'])
        docs['harness_detail'] = None
        self.assertEqual(self.check(dict(docs=docs)), ['dev1: unknown problem'])

    def test_known_problems_and_limits(self):
        docs = dict(state='held', error='unsafe path', harness_error=True, harness_detail='timeout')
        self.assertEqual(self.check(dict(state='held', error='local edit', docs=docs), 1),
                         ['dev1: local edit, docs unsafe path, harness error timeout'])
        docs.update(conflicts=[f'agents/docs/{i}.md' for i in range(7)], harness_detail=7)
        self.manifest(docs['conflicts'])
        line, = self.check(dict(docs=docs))
        self.assertEqual(line.count('.md'), 5)
        self.assertIn('2 other files', line)
        self.assertIn('harness error 7', line)
        docs.update(conflicts=['agents/docs/' + 'a'*195 + '.md'])
        self.assertLessEqual(len(self.check(dict(docs=docs))[0]), 200)
        self.assertEqual(self.check(dict(stale=True)), ['dev1: no successful sync for 48 hours'])

    def test_docs_first_retry_and_hourly_clock(self):
        self.publish.return_value = dict(state='held', reason='secret in agents/docs/a.md')

        def check(cmd, **options):
            self.assertEqual(self.notices()['docs'], 'held: secret in agents/docs/a.md')
            return subprocess.CompletedProcess(cmd, 0, '{"dev1":{"state":"current"}}')

        with patch.object(subprocess, 'run', side_effect=check) as run:
            releaser.tick()
            self.publish.return_value = dict(state='retry')
            self.now += 3599
            releaser.tick()
            self.assertEqual(self.notices()['docs'], 'held: secret in agents/docs/a.md')
            self.assertEqual(run.call_count, 2)
            self.now -= 3600
            releaser.tick()
            self.assertEqual(run.call_count, 4)
            self.publish.return_value = dict(state='waiting')
            releaser.tick()
            self.assertEqual(self.notices(), dict(release='', docs='', devices=[]))

    def test_separate_checks_and_last_seen(self):
        (m.CFG/'workstations').write_text('other\n')
        (m.CFG/'workstations').chmod(0o600)
        start = self.now
        self.check(dict(state='held', error='local edit'), 1)

        def check(cmd, **options):
            self.assertEqual(cmd[1:], ['devices', '--device', cmd[3], '--json'])
            self.assertEqual(options['timeout'], 20)
            if cmd[3] == 'dev1':
                raise subprocess.TimeoutExpired(cmd, 20)
            return subprocess.CompletedProcess(cmd, 0, '{"other":{"stale":true}}')

        with patch.object(subprocess, 'run', side_effect=check):
            releaser.tick()
        self.assertEqual(self.notices()['devices'],
                         ['dev1: local edit', 'other: no successful sync for 48 hours'])
        self.now += 3600
        for health, code in [(dict(state='unreachable'), 0), (dict(state='failed'), 1),
                             (dict(state='current'), 2)]:
            self.assertEqual(self.check(health, code)[0], 'dev1: local edit')
        self.now = start + 7*86400
        self.assertEqual(self.check(dict(state='unreachable')),
                         ['dev1: not reached for 7 days', 'other: no successful sync for 48 hours'])
        self.assertEqual(self.check(dict(state='current')), ['other: not reached for 7 days'])

    def test_sigterm_unwinds_temporary_directory(self):
        script = """
import os, runpy, signal, sys, tempfile
from pathlib import Path
import docs_publish

def interrupted(*args):
    with tempfile.TemporaryDirectory(dir=Path.home()) as tmp:
        print(tmp, flush=True)
        os.kill(os.getpid(), signal.SIGTERM)

docs_publish.tick = interrupted
sys.argv = ['releaser.py', 'tick']
runpy.run_path('releaser.py', run_name='__main__')
"""
        result = subprocess.run(['/usr/bin/python3', '-B', '-c', script], env=dict(HOME=str(m.HOME)),
                                cwd=Path(m.__file__).parent, capture_output=True, text=True)
        self.assertEqual(result.returncode, 143, result.stderr)
        self.assertFalse(Path(result.stdout.strip()).exists())

    def test_pause_skips_publishing_docs(self):
        m.save('pause', True)
        self.check(dict(state='current'))
        self.publish.assert_not_called()

    def test_failed_or_missing_report_keeps_previous_notice(self):
        previous = self.check(dict(state='held', error='disk pressure'), 1)
        for report in [dict(state='failed', error='OSError'), dict(unrelated=True), {}]:
            with self.subTest(report=report):
                self.assertEqual(self.check(report), previous)

    def test_long_conflicts_still_show_count(self):
        names = [f'agents/docs/{i}' + 'x'*50 + '.md' for i in range(8)]
        self.manifest(names)
        line, = self.check(dict(docs=dict(state='held', conflicts=names)))
        self.assertLessEqual(len(line), 200)
        self.assertIn('6 other files', line)

    def test_invalid_workstations_notice(self):
        path = m.CFG/'workstations'
        path.write_text('invalid device\n')
        path.chmod(0o600)
        with patch.object(subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, '{}')) as run:
            for delay in (0, 60, 3600):
                self.now += delay
                releaser.tick()
                self.assertEqual(self.notices()['devices'], ['workstations file is invalid'])
            run.assert_not_called()
        path.write_text('')
        self.assertEqual(self.check(dict(stale=True)), ['dev1: no successful sync for 48 hours'])

    def test_unknown_error_without_state_is_not_a_success(self):
        self.assertEqual(self.check(dict(docs=dict(error=['text']))), ['dev1: unknown problem'])
        self.assertEqual(self.check(dict(error='text')), ['dev1: unknown problem'])
