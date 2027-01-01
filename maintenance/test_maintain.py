from argparse import Namespace
import docs_sync
import fcntl
import json
import os
import socket
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import maintain as m


class Release(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        override = patch.multiple(m, HOME=root, STATE=root/'state', CFG=root/'cfg')
        override.start()
        self.addCleanup(override.stop)
        m.STATE.mkdir()
        m.CFG.mkdir()
        (m.CFG/'device').write_text('dev1')
        self.file = root/m.FILES[0]
        self.file.parent.mkdir()
        self.file.write_text('# keep\n')
        self.policy = {'revision':1, 'codex':{'verbosity':'low'}}

    def apply(self):
        return m.install(self.policy, 'one', 'dev1')['state']

    def test_duplicate_and_rollback(self):
        self.assertEqual(self.apply(), 'applied')
        self.assertEqual(self.apply(), 'current')
        self.assertEqual(m.read('active')['revision'],1)
        with self.assertRaises(ValueError):
            m.install(self.policy, 'other', 'dev1')
        m.rollback()
        self.assertEqual(self.apply(), 'rolled back')
        self.assertEqual(self.file.read_text(), '# keep\n')

    def test_drift(self):
        self.apply()
        self.file.write_text('# user\n')
        with self.assertRaises(ValueError):
            self.apply()
        with self.assertRaises(ValueError):
            m.rollback()
        self.assertEqual(self.file.read_text(), '# user\n')

    def test_crash(self):
        original = m.save
        def save(name, data):
            if name == 'active':
                raise OSError('disk full')
            original(name, data)
        with patch.object(m,'save',save), patch.object(m,'recover'), self.assertRaises(OSError):
            self.apply()
        self.assertTrue(m.read('pending'))
        m.recover()
        self.assertEqual(self.file.read_text(), '# keep\n')
        self.assertEqual(self.apply(), 'applied')

    def test_selftest_under_lock(self):
        cfg = m.HOME/'.config/agent-ops/maintenance'
        cfg.mkdir(parents=True)
        (cfg/'device').write_text('dev1')
        (cfg/'machine').write_text(socket.gethostname())
        state = m.HOME/'.local/state/agent-ops/maintenance'
        state.mkdir(parents=True)
        with (state/'lock').open('a') as owner:
            fcntl.flock(owner, fcntl.LOCK_EX)
            result = subprocess.run(['/usr/bin/python3', '-IB', m.__file__, 'selftest', '--local'],
                                    env=dict(os.environ, HOME=str(m.HOME)), capture_output=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            response = json.loads(result.stdout)['dev1']
            self.assertEqual(response['state'], 'no policy')
            self.assertTrue(response['note'])
            self.assertEqual(list(state.iterdir()), [state/'lock'])

    def test_selftest_previews_cached_policy(self):
        (m.STATE/'repo.git').mkdir()
        (m.STATE/'repo.git/FETCH_HEAD').touch()
        policy = dict(self.policy, schema=1, devices=['dev1'])
        with patch.object(m.Repo, 'fetch', side_effect=AssertionError), patch.object(
                m.Repo, 'verified', return_value=(policy, 'one')) as verified:
            result = m.local('dev1', type('Args', (), {'command':'selftest'}))
            verified.assert_called_once_with('policy.json', 'agent-ops')
            self.assertEqual(result['state'], 'preview')
            self.assertEqual(self.file.read_text(), '# keep\n')
            self.assertFalse(m.read('active'))

    def test_selftest_notes_local_problems_but_detects_crashes(self):
        cache = m.STATE/'repo.git'
        cache.mkdir()
        (cache/'FETCH_HEAD').touch()
        args = type('Args', (), {'command':'selftest'})
        policy = dict(self.policy, schema=1, devices=['dev1'])
        with patch.object(m.Repo, 'verified', return_value=(policy, 'one')) as verify:
            self.file.write_text('[')
            self.assertIn('note', m.local('dev1', args))
            self.file.unlink()
            self.assertIn('note', m.local('dev1', args))
            self.file.symlink_to(cache/'FETCH_HEAD')
            self.assertIn('note', m.local('dev1', args))
            self.file.unlink()
            m.save('active', dict(revision=2))
            self.assertIn('stale', m.local('dev1', args)['note'])
            verify.side_effect = subprocess.CalledProcessError(1, ['git'])
            self.assertIn('note', m.local('dev1', args))
            verify.side_effect = subprocess.CalledProcessError(1, ['ssh-keygen', '-Y', 'verify'])
            self.assertIn('note', m.local('dev1', args))
            verify.side_effect = RuntimeError()
            with self.assertRaises(RuntimeError):
                m.local('dev1', args)

    def test_lock(self):
        with (m.STATE/'lock').open('a') as owner:
            fcntl.flock(owner,fcntl.LOCK_EX)
            for _ in range(50):
                with self.assertRaises(BlockingIOError):
                    m.local('dev1',type('Args',(),{'command':'sync','dry_run':False}))


    def test_busy(self):
        from probes import rotate
        for interrupted in range(24):
            queue, seen = {}, []
            def probe(i):
                if i % 5 == 0:
                    return 'deferred'
                seen.append(i)
                return 'ok'
            for tick in range(5):
                rotate(queue, range(30), probe, tick)
            self.assertEqual(len(set(seen)), 24)
            queue['resources'][seen[interrupted]]['due'] = 0
            rotate(queue, range(30), probe, 5)
            self.assertEqual(len(seen), 25)
        self.assertEqual(len(rotate(queue, range(30), lambda _: 'deferred', 86500)),6)
        self.assertFalse(rotate(queue, range(30), lambda _: 'deferred', 86501))
        self.assertEqual(len(rotate(queue, range(30), lambda _: 'ok', 86502, 30)),6)


    def test_pause_and_resume(self):
        from argparse import Namespace
        args = Namespace(command='pause', dry_run=False, due=False, deep=False)
        m.local('dev1', args)
        m.save('health', {'scan':int(m.time.time())})
        args.command='sync'
        with patch.object(m.Repo, 'fetch'), patch.object(m, 'verified_policy', return_value=(self.policy,'one')):
            self.assertEqual(m.local('dev1', args)['state'],'paused')
            self.assertFalse(m.read('active'))
            args.command='resume'
            m.local('dev1', args)
            args.command='sync'
            self.assertEqual(m.local('dev1',args)['state'],'applied')
            args.command='rollback'
            args.dry_run=True
            self.assertEqual(m.local('dev1',args)['changes'],[m.FILES[0]])
            self.assertIn('model_verbosity',self.file.read_text())

    def test_outage(self):
        from argparse import Namespace
        args = Namespace(command='upkeep', dry_run=False, due=True, deep=False)
        self.apply()
        now = int(m.time.time())
        m.save('health', {'scan':now})
        with patch.object(m,'fetch',side_effect=TimeoutError), patch.object(m.time,'time',return_value=now):
            self.assertEqual(m.local('dev1',args)['next'],now+1800)
            self.assertEqual(m.local('dev1',args)['state'],'deferred')
            self.assertIn('model_verbosity',self.file.read_text())

    def test_signed_fetch_with_forged_commit(self):
        import subprocess
        cfg=m.HOME/'trust'
        cfg.mkdir()
        key=cfg/'test'
        def run(*args):
            return subprocess.run(args, capture_output=True, check=True)
        run('ssh-keygen','-t','ed25519','-q','-N','','-f',key)
        (cfg/'signers').write_text('release '+(cfg/'test.pub').read_text())
        (cfg/'origin').write_text('git'+'@'+'github.com:fixture/policy.git')
        policy=cfg/'policy.json'
        policy.write_text('{"schema":1,"devices":["dev1"],"revision":1}')
        run('ssh-keygen','-Y','sign','-f',key,'-n','agent-ops',policy)
        run('git','init','-q','-b','main',cfg)
        def commit():
            run('git','-C',cfg,'add','policy.json','policy.json.sig')
            run('git','-C',cfg,'-c','user.name=Fixture','-c','user.email=test@example.invalid',
                '-c','commit.gpgsign=false','commit','-qm','fixture')
        commit()
        orig=subprocess.run
        def intercept(args, **kwargs):
            if args[0]=='git' and 'fetch' in args:
                args=list(args)
                args[-2]=str(cfg)
            return orig(args, **kwargs)
        with patch.object(m,'CFG',cfg),patch.object(subprocess,'run',intercept):
            self.assertEqual(m.fetch('dev1')[0]['revision'],1)
            (cfg/'workstations').write_text('extra-workstation\n')
            with self.assertRaises(ValueError):
                m.fetch('extra-workstation')
            with self.assertRaises(ValueError):
                m.fetch('wsl2')
        policy.write_text('{"schema":1,"devices":["dev1"],"revision":2}')
        commit()
        with patch.object(m,'CFG',cfg),patch.object(subprocess,'run',intercept):
            with self.assertRaises(subprocess.CalledProcessError):
                m.fetch('dev1')

    def test_rollback_preflights_both_files(self):
        other=m.HOME/m.FILES[1]
        other.parent.mkdir(parents=True)
        other.write_bytes(b'old')
        with patch.object(m,'render',side_effect=[({self.file:b'new',other:b'new'},[]),({},[])]):
            self.apply()
        other.write_bytes(b'user')
        with self.assertRaises(ValueError):
            m.rollback()
        self.assertEqual(self.file.read_bytes(),b'new')
        self.assertEqual(other.read_bytes(),b'user')
        self.assertFalse(m.read('pending'))

    def test_crash_with_external_edit(self):
        with patch.object(m,'recover'), patch.object(m,'save',wraps=m.save) as save:
            original = save._mock_wraps
            def stop(name, obj):
                if name == 'active':
                    raise OSError('simulated crash')
                original(name,obj)
            save.side_effect=stop
            with self.assertRaises(OSError):
                self.apply()
        self.file.write_bytes(b'local edit')
        m.recover()
        self.assertEqual(self.file.read_bytes(),b'local edit')
        self.assertFalse(m.read('pending'))

    def test_workstation_opt_in(self):
        with patch.object(m,'CFG',m.HOME):
            self.assertEqual(m.workstations(), ())
            with self.assertRaises(ValueError):
                m.profile('other')
            names=m.HOME/'workstations'
            names.write_text('laptop-1\n')
            names.chmod(0o600)
            self.assertEqual(m.profile('laptop-1'), 'wsl2')
            self.assertEqual(m.profile('dev1'), 'dev1')
            for invalid in ['dev1','wsl2','-oBad','bad name','a/b','a\na','user@host']:
                names.write_text(invalid)
                with self.assertRaises(ValueError):
                    m.workstations()


class Docs(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.enterContext(patch.multiple(m, HOME=home, STATE=home/'state', CFG=home/'cfg'))
        m.STATE.mkdir()
        m.CFG.mkdir()
        (m.CFG/'device').write_text('dev1')
        self.now = 200000
        self.enterContext(patch.object(m.time, 'time', side_effect=lambda: self.now))
        m.save('health', dict(scan=self.now))
        self.repo = self.enterContext(patch.object(m, 'Repo')).return_value
        self.repo.verified.return_value = (dict(schema=1, devices=['dev1'], revision=1), 'one')
        self.args = Namespace(command='upkeep', dry_run=False, due=True, deep=False)

    def test_only_complete_upkeep_counts(self):
        self.repo.fetch.side_effect = OSError
        m.local('dev1', self.args)
        self.assertFalse(m.read('upkeep.json'))
        self.now += 1
        self.assertEqual(m.local('dev1', self.args)['state'], 'deferred')
        self.assertFalse(m.read('upkeep.json'))
        self.now += 5000
        self.repo.fetch.side_effect = None
        m.local('dev1', self.args)
        self.assertEqual(m.read('upkeep.json'), dict(time=self.now, build=Path(m.__file__).parent.name))
        self.now += 5000
        self.args.deep = True
        with patch.object(m, 'collect', side_effect=RuntimeError), self.assertRaises(RuntimeError):
            m.local('dev1', self.args)
        self.assertLess(m.read('upkeep.json')['time'], self.now)

    def test_run_outcomes_on_probation(self):
        build = Path(m.__file__).parent.name
        for reason, incomplete, proven in (
                ('KeyError', True, False), ('restore TypeError', True, False),
                ('URLError', False, False), ('TimeoutExpired', False, False),
                ('bad signature', False, False), ('schema', False, False),
                ('install.sh failed', False, True), (None, False, True)):
            with self.subTest(reason=reason):
                m.save('builds.json', dict(probation=dict(build=build, previous='old')))
                self.now += 5000
                with patch.object(m.release_install, 'sync', return_value=dict(state='retry', reason=reason)):
                    result = m.local('dev1', self.args)
                self.assertEqual(bool(result.get('incomplete')), incomplete)
                self.assertEqual('probation' not in m.read('builds.json'), proven)
                self.assertNotIn('incomplete', m.read('health'))

    def test_docs_crash_is_blamed_despite_a_bad_release_signature(self):
        m.save('builds.json', dict(probation=dict(build=Path(m.__file__).parent.name, previous='old')))
        with patch.object(m.release_install, 'sync', return_value=dict(state='held', reason='bad signature')):
            with patch.object(docs_sync, 'sync', side_effect=KeyError):
                self.assertTrue(m.local('dev1', self.args)['incomplete'])

    def test_unit_edits_do_not_hide_a_broken_build(self):
        def edited(release):
            release['reason'] = release.get('reason') or 'unit has local edits'
        m.save('builds.json', dict(probation=dict(build=Path(m.__file__).parent.name, previous='old')))
        with patch.object(m, 'refresh_units', side_effect=edited):
            with patch.object(m.release_install, 'sync', side_effect=KeyError):
                self.assertTrue(m.local('dev1', self.args)['incomplete'])
            self.assertIn('probation', m.read('builds.json'))
            self.assertEqual(m.read('health')['release']['reason'], 'KeyError')

    def test_symlinked_config_does_not_blame_the_build(self):
        config = m.HOME/'.codex/config.toml'
        config.parent.mkdir()
        (m.HOME/'dotfile').write_text('')
        config.symlink_to(m.HOME/'dotfile')
        (m.CFG/'device').write_text('wsl2')
        self.repo.verified.return_value = (dict(schema=1, devices=['wsl2'], revision=1), 'one')
        with patch.object(m, 'FILES', ['.codex/config.toml']), patch.object(
                m, 'install', side_effect=lambda *_: m.snapshot()), patch.object(
                m, 'sync_docs', side_effect=lambda repo, health, now: health.update(docs=dict(state='current'))):
            result = m.local('wsl2', self.args)
        self.assertEqual(result.get('error'), 'unsafe path')
        self.assertTrue(m.read('upkeep.json'))

    def test_damaged_report_files_do_not_stop_a_device(self):
        for name in ('health', 'queue', 'alerts'):
            for text in ('{broken', '[1]' if name != 'alerts' else '{"a": 1}'):
                with self.subTest(name=name, text=text):
                    (m.STATE/name).write_text(text)
                    self.now += 5000
                    result = m.local('dev1', self.args)
                    self.assertIn(result['state'], ('applied', 'current'), result)
                    self.assertFalse(m.read(name) if name == 'alerts' else None)
                    self.assertEqual((m.STATE/(name + '.damaged')).read_text(), text)

    def test_policy_hold_still_proves_the_build(self):
        with patch.object(m, 'install', side_effect=ValueError('local edit')):
            self.assertEqual(m.local('dev1', self.args)['error'], 'local edit')
        self.assertTrue(m.read('upkeep.json'))

    def test_recovery_does_not_count_an_outage(self):
        m.save('builds.json', dict(probation=dict(build='new', previous='old')))
        self.args.command = 'recover-build'
        self.repo.fetch.side_effect = OSError
        self.assertEqual(m.local('dev1', self.args)['reason'], 'policy unavailable')
        self.assertNotIn('failures', m.read('builds.json')['probation'])
        self.repo.fetch.side_effect = None
        m.local('dev1', self.args)
        self.assertEqual(m.read('builds.json')['probation']['failures'], 1)

    def test_sync_all_timeout(self):
        import sys
        (m.CFG/'device').write_text('wsl2')
        (m.CFG/'machine').write_text(socket.gethostname())
        with patch.dict(os.environ), patch('signal.signal'), patch('os.umask'), patch.object(
                sys, 'argv', ['agent-ops', 'sync', '--all']), patch.object(m, 'local', return_value={}), \
                patch('subprocess.run') as ssh:
            ssh.return_value = subprocess.CompletedProcess([], 0, b'{"dev1": {}}')
            self.assertEqual(m.main(), 0)
            self.assertEqual(ssh.call_args.kwargs['timeout'], 600)

    def test_paused_damaged_builds(self):
        m.save('pause', True)
        (m.STATE/'builds.json').write_text('{')
        result = m.local('dev1', self.args)['release']
        self.assertEqual(result['state'], 'held')
        self.assertIn('builds.json', result['reason'])

    def test_real_refresh_exit_three(self):
        agent = m.HOME/'.local/bin/agent-ops'
        agent.parent.mkdir(parents=True)
        agent.symlink_to(m.HOME/'maintain.py')
        (m.HOME/'install').mkdir()
        (m.HOME/'install/timer.sh').write_text('exit 3')
        units = m.HOME/'.config/systemd/user'
        units.mkdir(parents=True)
        (units/'agent-ops-maintain.timer').touch()
        m.save('health', dict(release=dict(state='installed')))
        with patch.dict(os.environ, XDG_CONFIG_HOME=str(m.HOME/'.config')):
            m.refresh_units()
        self.assertEqual(m.read('health')['release'], dict(state='installed', reason='unit has local edits'))
        release = dict(state='held', reason='KeyError')
        m.refresh_units(release)
        self.assertEqual(release['reason'], 'KeyError')

    def test_unit_edits_keep_release_state(self):
        self.pending_activation()
        units = m.HOME/'.config/systemd/user'
        units.mkdir(parents=True)
        (units/'agent-ops-maintain.timer').touch()
        script = (m.HOME/'.local/bin/agent-ops').resolve().parent/'install/timer.sh'
        script.write_text('exit 3')
        with patch('release_install.sync', return_value=dict(state='installed')):
            m.local('dev1', self.args)
        result = m.read('health')['release']
        self.assertEqual((result['state'], result['reason']), ('installed', 'unit has local edits'))

    def test_release_after_failures_under_lock(self):
        def interrupted(repo, home, state):
            with (state/'lock').open('a') as other, self.assertRaises(BlockingIOError):
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            raise SystemExit

        self.args.command = 'sync'
        self.repo.verified.side_effect = ValueError('schema')
        with patch('docs_sync.sync', side_effect=OSError), patch('release_install.sync', interrupted):
            with self.assertRaises(SystemExit):
                m.local('dev1', self.args)
        health = m.read('health')
        self.assertEqual(health['state'], 'held')
        self.assertEqual(health['docs']['error'], 'OSError')

    def test_release_during_policy_backoff_and_pending(self):
        m.save('health', dict(attempt=self.now, next=self.now+86400, scan=self.now))
        with patch('release_install.sync', return_value=dict(state='installed', build='one')) as sync:
            self.now += 1800
            m.local('dev1', self.args)
            sync.assert_not_called()
            self.now += 1800
            m.local('dev1', self.args)
            sync.assert_called_once_with(self.repo, m.HOME, m.STATE)
            self.assertEqual(m.read('health')['release']['build'], 'one')
            m.save('builds.json', dict(pending=dict(build='two')))
            self.now += 1
            sync.side_effect = ValueError('hash mismatch')
            m.local('dev1', self.args)
            result = m.read('health')['release']
            self.assertEqual((result['state'], result['reason']), ('held', 'hash mismatch'))
            self.repo.verified.assert_not_called()

    def pending_activation(self):
        self.enterContext(patch.dict(os.environ, XDG_CONFIG_HOME=str(m.HOME/'.config')))
        lib = m.HOME/'.local/lib/agent-ops/maintenance'
        agent = m.HOME/'.local/bin/agent-ops'
        agent.parent.mkdir(parents=True)
        (lib/'new').mkdir(parents=True)
        (lib/'new/maintain.py').touch(mode=0o700)
        agent.symlink_to(lib/'new/maintain.py')
        (lib/'new/install').mkdir()
        (lib/'new/install/timer.sh').write_text('echo "$1" > "$HOME/refreshed"')
        with tarfile.open(m.STATE/'old.tar.gz', 'w:gz') as archive:
            archive.add(lib/'new', 'maintenance')
        m.save('builds.json', dict(live=dict(build='old', maintenance='old', fanout=None,
                                             archive='old.tar.gz'),
                                   pending=dict(build='new', maintenance='new', fanout=None, archive='new.tar.gz')))
        m.save('health', dict(scan=self.now, attempt=self.now, next=self.now+3600))
        return agent, lib/'old/maintain.py'

    def test_moved_skips_pending_recovery_even_when_paused(self):
        agent, _ = self.pending_activation()
        before = m.read('builds.json')
        (m.CFG/'releases-off').touch()
        for paused in (False, True):
            m.save('pause', paused)
            self.assertEqual(m.local('dev1', self.args)['state'], 'deferred')
            self.assertEqual(agent.resolve().parent.name, 'new')
            self.assertEqual(m.read('builds.json'), before)
            self.repo.fetch.assert_not_called()

    def test_moved_upkeep_leaves_probation_and_cleanup_alone(self):
        (m.CFG/'releases-off').touch()
        stray = m.STATE/'.download-old'
        stray.mkdir()
        builds = dict(probation=dict(build=m.SOURCE.name, previous='old', failures=2))
        m.save('builds.json', builds)
        result = m.local('dev1', self.args)
        self.assertEqual(result['state'], 'applied')
        self.assertEqual(result['docs']['state'], 'not adopted')
        self.assertTrue(stray.exists())
        self.assertEqual(m.read('upkeep.json')['time'], self.now)
        self.args.command = 'recover-build'
        self.assertEqual(m.local('dev1', self.args)['state'], 'moved')
        self.assertEqual(m.read('builds.json'), builds)
        self.repo.verified.assert_called_once_with('policy.json', 'agent-ops')

    def test_recovery_refreshes_units_even_when_manifest_is_rejected(self):
        agent, old = self.pending_activation()
        units = m.HOME/'.config/systemd/user'
        units.mkdir(parents=True)
        (units/'agent-ops-maintain.timer').touch()
        self.repo.verified.side_effect = ValueError('schema')
        m.local('dev1', self.args)
        self.assertTrue(agent.samefile(old))
        self.assertEqual(m.read('health')['release']['reason'], 'schema')
        self.assertEqual((m.HOME/'refreshed').read_text().strip(), '--refresh')

    def test_paused_recovery_restores_old_launcher_without_fetch(self):
        agent, old = self.pending_activation()
        m.save('pause', True)
        m.local('dev1', self.args)
        self.assertTrue(agent.samefile(old))
        self.assertNotIn('pending', m.read('builds.json'))
        self.assertEqual(m.read('health')['release']['state'], 'paused')
        self.repo.fetch.assert_not_called()

    def test_release_commands_require_local_publisher_even_while_paused(self):
        import io
        import sys

        def command(*args):
            output = io.StringIO()
            with patch.object(sys, 'argv', ['agent-ops', 'release', *args]), patch.object(
                    sys, 'stdout', output), patch.object(sys, 'stderr', output):
                try:
                    code = m.main()
                except SystemExit as exc:
                    code = exc.code
            return code, output.getvalue()

        self.enterContext(patch.dict(os.environ))
        self.enterContext(patch('signal.signal'))
        self.enterContext(patch('os.umask'))
        (m.CFG/'machine').write_text(socket.gethostname())
        (m.CFG/'publisher').touch()
        m.save('pause', True)
        self.assertIn('publisher', command()[1])
        (m.CFG/'device').write_text('wsl2')
        (m.CFG/'publisher').unlink()
        self.assertIn('publisher', command('revert')[1])
        (m.CFG/'publisher').touch()
        candidate = m.STATE.parent/'release/candidate.json'
        candidate.parent.mkdir()
        candidate.write_text(json.dumps(dict(status='held', reason='main was rewritten')))
        for args in ([], ['status']):
            self.assertIn('main was rewritten', command(*args)[1])
        for action in ('revert', 'accept-main'):
            with patch('release_publish.' + action.replace('-', '_'),
                       return_value=dict(state='waiting', reason='release busy')) as run:
                def refresh():
                    with (m.STATE/'lock').open('a') as lock, self.assertRaises(BlockingIOError):
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with patch.object(m, 'refresh_units', refresh):
                    code, text = command(action)
                self.assertEqual(code, 0)
                self.assertIn('waiting', text)
                self.assertIn('release busy', text)
                run.assert_called_once_with(m.HOME, m.CFG, m.STATE, self.now)

    def test_publisher_never_receives(self):
        (m.CFG/'device').write_text('wsl2')
        with patch('release_install.sync') as sync:
            m.local('wsl2', self.args)
            sync.assert_not_called()

    def test_pause_and_resume_before_failed_recovery(self):
        with patch.object(m, 'recover', side_effect=ValueError), patch.object(docs_sync, 'sync') as sync:
            self.args.command = 'pause'
            self.assertEqual(m.local('dev1', self.args), dict(paused=True))
            self.assertTrue(m.read('pause'))
            self.args.command = 'upkeep'
            self.assertEqual(m.local('dev1', self.args)['docs']['state'], 'paused')
            sync.assert_not_called()
            self.args.command = 'resume'
            self.assertEqual(m.local('dev1', self.args), dict(paused=False))
            self.assertFalse(m.read('pause'))

    def test_pause_holds_docs_even_during_recovery(self):
        m.save('pause', True)
        with patch.object(docs_sync, 'sync', return_value=dict(state='applied')) as sync:
            self.assertEqual(m.local('dev1', self.args)['docs']['state'], 'paused')
            m.save('docs-pending.json', dict(revision=3))
            self.now += 10
            m.local('dev1', self.args)
            self.assertEqual(m.read('health')['docs']['state'], 'paused')
            self.args.command = 'adopt-docs'
            self.assertEqual(m.local('dev1', self.args)['state'], 'paused')
            sync.assert_not_called()
            self.assertTrue(m.read('docs-pending.json'))

    def test_policy_saved_before_interrupted_docs(self):
        with patch.object(docs_sync, 'sync', side_effect=SystemExit), self.assertRaises(SystemExit):
            m.local('dev1', self.args)
        self.assertEqual(m.read('health')['state'], 'applied')
        self.assertEqual(m.read('health')['attempt'], self.now)

    def test_docs_only_fetch_failure_replaces_old_success(self):
        m.save('health', dict(attempt=self.now-3600, next=self.now+60, scan=self.now,
                              docs=dict(state='current', revision=3)))
        self.repo.fetch.side_effect = OSError('private details')
        m.local('dev1', self.args)
        self.assertEqual(m.read('health')['docs'],
                         dict(state='retry', error='OSError', attempt=self.now, revision=3))

    def test_docs_exception_leaves_policy_applied(self):
        with patch.object(docs_sync, 'sync', side_effect=ValueError('hash mismatch')) as sync:
            health = m.local('dev1', self.args)
            self.assertEqual(health['state'], 'applied')
            self.assertEqual(health['next'], self.now+3600)
            self.assertEqual(health['docs']['error'], 'hash mismatch')
            self.repo.fetch.assert_called_once()
            sync.assert_called_once_with(self.repo, m.HOME, m.STATE, m.CFG)

    def test_policy_exception_leaves_docs_applied(self):
        self.repo.verified.side_effect = ValueError('schema')
        m.save('health', dict(scan=self.now, failures=1))
        with patch.object(docs_sync, 'sync', return_value=dict(state='applied', revision=3)) as sync:
            health = m.local('dev1', self.args)
            self.assertEqual(health['state'], 'held')
            self.assertEqual(health['docs']['state'], 'applied')
            self.assertEqual(health['next'], self.now+7200)
            self.now += 3600
            m.local('dev1', self.args)
            self.assertEqual(sync.call_count, 2)
            self.assertEqual(self.repo.fetch.call_count, 2)
            self.assertEqual([call.args[0] for call in self.repo.verified.call_args_list],
                             ['policy.json', 'release.json', 'release.json'])
            self.assertEqual(m.read('health')['next'], health['next'])

    def test_docs_details(self):
        result = dict(state='held', revision=5, conflicts=['agents/docs/a.md'],
                      missing_skills=['one','two'], harness_error=True, harness_detail=7)
        with patch.object(docs_sync, 'sync', return_value=result):
            docs = m.local('dev1', self.args)['docs']
            self.assertEqual(docs['missing_skills'], 2)
            self.assertEqual(docs['conflicts'], result['conflicts'])
            self.assertTrue(docs['harness_error'])
            self.assertEqual(docs['harness_detail'], 7)

    def test_adopt_docs(self):
        key = 'agents/AGENTS.md'
        path = m.HOME/('.'+key)
        path.parent.mkdir()
        path.write_bytes(b'old')
        self.repo.verified.return_value = (dict(schema=1, revision=4, third_party=[],
            files={key:dict(mode=420, sha256=m.digest(b'new'))}), 'four')
        self.repo.blob.return_value = b'new'
        self.args.command = 'adopt-docs'
        self.args.dry_run = True
        self.assertEqual(m.local('dev1', self.args)['changes'], [key])
        self.assertEqual(path.read_bytes(), b'old')
        self.args.dry_run = False
        result = m.local('dev1', self.args)
        self.assertEqual(path.read_bytes(), b'new')
        self.assertEqual((Path(result['backup'])/key).read_bytes(), b'old')
        self.assertEqual(self.repo.fetch.call_count, 2)

    def test_docs_during_policy_recovery_conflict(self):
        with patch.object(m, 'recover', side_effect=ValueError):
            result = m.local('dev1', self.args)
            self.assertEqual(result['error'], 'recovery conflict')
            self.assertEqual(result['docs']['state'], 'not adopted')
            self.repo.fetch.assert_called_once()

    def test_device_output(self):
        def devices(*options):
            return subprocess.run(['/usr/bin/python3', '-IB', m.__file__, 'devices', *options],
                                  env=dict(os.environ, HOME=str(m.HOME)), capture_output=True)
        with patch.object(m, 'STATE', m.HOME/'.local/state/agent-ops/maintenance'), patch.object(
                m, 'CFG', m.HOME/'.config/agent-ops/maintenance'):
            m.STATE.mkdir(parents=True)
            m.CFG.mkdir(parents=True)
            (m.CFG/'device').write_text('dev1')
            (m.CFG/'machine').write_text(socket.gethostname())
            self.assertNotIn(b'docs', devices().stdout)
            docs = dict(revision=2, state='held', conflicts=['agents/docs/a.md'])
            release = dict(build='one', state='rolled back', reason='doctor failed')
            m.save('health', dict(state='applied', docs=docs, release=release))
            self.assertIn(b'build one rolled back doctor failed', devices().stdout)
            self.assertEqual(json.loads(devices('--json').stdout)['dev1']['release'], release)
            self.assertIn(b'docs 2 held agents/docs/a.md', devices().stdout)
            self.assertEqual(json.loads(devices('--json').stdout)['dev1']['docs'], docs)
            m.save('health', dict(release=dict(state='waiting', reason='fanout busy')))
            self.assertIn(b'waiting fanout busy', devices().stdout)

    def test_failed_fetch_does_not_repeat_on_deferred_tick(self):
        m.save('health', dict(scan=self.now, failures=1, docs=dict(attempt=self.now-3600)))
        self.repo.fetch.side_effect = TimeoutError
        with patch.object(docs_sync, 'sync') as sync:
            self.assertEqual(m.local('dev1', self.args)['next'], self.now+7200)
            self.now += 1800
            self.assertEqual(m.local('dev1', self.args)['state'], 'deferred')
            self.repo.fetch.assert_called_once()
            self.now += 1800
            m.local('dev1', self.args)
            self.assertEqual(self.repo.fetch.call_count, 2)
            sync.assert_not_called()


class ReleaseSwitch(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cfg = self.home/'.config/agent-ops/maintenance'
        self.state = self.home/'.local/state/agent-ops/maintenance'
        self.root = self.state.parent/'release'
        self.unit = self.home/'custom/systemd/user/agent-ops-recover.service'
        for directory in (self.cfg, self.state, self.root, self.unit.parent):
            directory.mkdir(parents=True)
        self.unit.write_bytes((m.SOURCE/'systemd'/self.unit.name).read_bytes())
        (self.cfg/'device').write_text('dev1')
        (self.cfg/'machine').write_text(socket.gethostname())
        self.switch = self.cfg/'releases-off'

    def cli(self, *args, ok=True):
        result = subprocess.run(['/usr/bin/python3', '-IB', m.__file__, *args],
                                env=dict(HOME=str(self.home), XDG_CONFIG_HOME=str(self.home/'custom')),
                                capture_output=True, text=True, timeout=5)
        output = (result.stdout + result.stderr).strip()
        self.assertEqual(result.returncode == 0, ok, output)
        if not ok:
            self.assertEqual(len(output.splitlines()), 1, output)
        return output

    def test_local_switch_and_status(self):
        (self.state/'health').write_text('{"release":{"state":"held"}}')
        self.cli('releases', 'off')
        self.assertTrue(self.switch.is_file())
        self.assertIn('releases: moved', self.cli('devices'))
        self.assertIn('off', self.cli('release', 'status'))
        self.assertIn('off', self.cli('release'))
        self.assertIn('off', self.cli('releases', 'status'))
        (self.cfg/'device').write_text('wsl2')
        (self.cfg/'publisher').touch()
        self.cli('release', 'status')
        for command in ('release', 'releases'):
            for action in ('now', 'revert', 'accept-main', 'off'):
                self.assertIn('releases are off', self.cli(command, action, ok=False))
        self.cli('releases', 'on')
        self.assertFalse(self.switch.exists())
        self.assertIn('on', self.cli('releases', 'status'))

    def test_refuse_unsafe_switch(self):
        builds = self.state/'builds.json'
        candidate = self.root/'candidate.json'
        for path, data in [
            (builds, dict(pending=dict(maintenance='new', build='new', fanout=None, archive='new.tar.gz'))),
            (builds, dict(restoring=1)), (builds, dict(probation=dict(build='new', previous='old'))),
            (candidate, dict(status='soaking', phase='soak')),
        ]:
            path.write_text(json.dumps(data))
            self.cli('releases', 'off', ok=False)
            self.assertFalse(self.switch.exists())
            path.unlink()
        original = self.unit.read_text()
        for edited in (original.replace('ConditionPathExists=!', '# ConditionPathExists=!'),
                       original.replace('[Unit]', '[Service]'), None):
            if edited is None:
                self.unit.unlink()
            else:
                self.unit.write_text(edited)
            self.assertIn(self.unit.name, self.cli('releases', 'off', ok=False))
            self.assertFalse(self.switch.exists())

    def test_both_directions_require_all_locks(self):
        for action in ('off', 'on'):
            if action == 'on':
                self.switch.touch()
            for path in (self.state/'releaser.lock', self.root/'lock', self.state/'lock'):
                with path.open('a') as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.assertIn('busy', self.cli('releases', action, ok=False))
                    self.assertEqual(self.switch.exists(), action == 'on')
