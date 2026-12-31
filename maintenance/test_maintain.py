import fcntl
import json
import os
import socket
import subprocess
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
        override = patch.multiple(m, HOME=root, STATE=root/'state')
        override.start()
        self.addCleanup(override.stop)
        m.STATE.mkdir()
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
            self.assertEqual(json.loads(result.stdout)['dev1']['state'], 'no policy')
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
        with patch.object(m,'fetch',return_value=(self.policy,'one')):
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
