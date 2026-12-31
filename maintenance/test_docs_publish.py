import hashlib
import json
import os
from pathlib import Path
import string
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from docs_publish import collect, tick


CASES = [
    ('edit a doc',          1799, 'waiting',   ''),
    ('edit a doc',          1800, 'published', ''),
    ('no change',           9999, 'current',   ''),
    ('add a fake key',      1800, 'held',      'secret in agents/docs/a.md'),
    ('gitleaks missing',    1800, 'held',      'gitleaks'),
    ('link to missing.md',  1800, 'held',      'broken link in agents/docs/a.md'),
    ('empty a doc',         1800, 'held',      'empty'),
    ('201 KB doc',          1800, 'held',      'too large'),
    ('remove 4 docs',       1800, 'held',      '4 files removed'),
    ('doc says @HOME@',     1800, 'held',      '@HOME@'),
]


class PublishTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.cfg = self.home/'cfg'
        self.cfg.mkdir()
        self.state = self.home/'state'
        self.remote = self.home/'policy.git'
        env = patch.dict(os.environ, HOME=str(self.home), GIT_CONFIG_GLOBAL=os.devnull)
        env.start()
        self.addCleanup(env.stop)
        self.run_cmd('git', 'init', '--bare', '-b', 'main', self.remote)
        (self.cfg/'origin').write_text(str(self.remote))
        (self.cfg/'device').write_text('wsl2')
        self.run_cmd('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'fixture',
                     '-f', self.cfg/'publisher')
        (self.cfg/'signers').write_text('release ' + (self.cfg/'publisher.pub').read_text())
        docs = self.home/'.agents/docs'
        docs.mkdir(parents=True)
        self.doc = docs/'a.md'
        self.now = int(time.time())
        for name in 'abcde':
            path = docs/(name + '.md')
            path.write_text('initial')
            os.utime(path, (self.now, self.now))

    def run_cmd(self, *args):
        return subprocess.run(args, cwd=self.home, check=True, capture_output=True).stdout

    def read(self, path):
        return self.run_cmd('git', '--git-dir', self.remote, 'show', 'main:' + path)

    def publish(self, age=1800):
        return tick(self.home, self.cfg, self.state, self.now + age)

    def edit(self, data='edited'):
        self.doc.write_text(data)
        os.utime(self.doc, (self.now, self.now))

    def test_cases(self):
        secret = 'gh' + 'p_' + string.ascii_letters[::2] + string.digits
        for change, age, expected, reason in CASES:
            with self.subTest(change=change):
                if change == 'doc says @HOME@':
                    for name in 'bcde':
                        self.doc.with_name(name + '.md').write_text('initial')
                if change == 'remove 4 docs':
                    self.edit('edit a doc1800')
                    for name in 'bcde':
                        self.doc.with_name(name + '.md').unlink()
                elif change != 'no change':
                    self.edit({
                        'add a fake key': 'token = ' + secret,
                        'link to missing.md': '[missing](missing.md)',
                        'empty a doc': '',
                        '201 KB doc': 'x' * (201 * 1024),
                        'doc says @HOME@': 'literal @HOME@',
                    }.get(change, change + str(age)))
                path = os.environ['PATH']
                if change == 'gitleaks missing':
                    for tool in ('git', 'ssh-keygen'):
                        (self.cfg/tool).symlink_to(Path('/usr/bin')/tool)
                    path = str(self.cfg)
                with patch.dict(os.environ, PATH=path):
                    result = self.publish(age)
                self.assertNotIn(secret, str(result))
                self.assertEqual(result['state'], expected, result)
                self.assertIn(reason, result['reason'])

    def test_manifest_and_stored_bytes(self):
        agents = self.home/'.agents'
        (agents/'docs/a.bak1.md').write_text('backup')
        (agents/'.skill-lock.json').write_text('{"skills":{"external":{}}}')
        (self.cfg/'doc-skills').write_text('mine\n')
        skill = agents/'skills/mine'
        skill.mkdir(parents=True)
        (skill/'SKILL.md.bak').write_text('backup')
        (self.home/'.claude').mkdir()
        for path in (agents/'AGENTS.md', self.home/'.claude/CLAUDE.md',
                     self.home/'.claude/RTK.md', skill/'SKILL.md'):
            path.write_text(f'[doc]({self.doc})')
        files = collect(self.home, ['mine'])
        self.assertEqual(set(files), {'agents/AGENTS.md', 'claude/CLAUDE.md', 'claude/RTK.md',
                                     'agents/skills/mine/SKILL.md'} |
                         {f'agents/docs/{name}.md' for name in 'abcde'})
        self.assertEqual(self.publish(1900)['state'], 'published')
        manifest = json.loads(self.read('docs.json'))
        self.assertEqual(manifest, {
            'schema': 1, 'revision': 1, 'third_party': ['external'],
            'files': {key: {'sha256': hashlib.sha256(data).hexdigest(), 'mode': 420}
                      for key, data in files.items()},
        })
        for key in files:
            data = self.read('files/' + key)
            self.assertNotIn(os.fsencode(self.home), data)
            self.assertEqual(data, files[key])
        self.assertEqual(files['agents/AGENTS.md'], b'[doc](@HOME@/.agents/docs/a.md)')

    def test_small_removal_and_recent_unchanged_file(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.doc.unlink()
        self.doc.with_name('b.md').write_text('initial')
        self.assertEqual(self.publish(0)['state'], 'published')
        self.assertNotIn('agents/docs/a.md', json.loads(self.read('docs.json'))['files'])
        self.assertEqual(self.run_cmd('git', '--git-dir', self.remote, 'ls-tree',
                                      'main', 'files/agents/docs/a.md'), b'')

    def test_rejected_push_retries_same_revision(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.run_cmd('git', '--git-dir', self.remote, 'symbolic-ref', 'HEAD', 'refs/heads/other')
        self.edit()
        hook = self.remote/'hooks/pre-receive'
        hook.write_text('#!/bin/sh\nexit 1\n')
        hook.chmod(0o755)
        self.assertEqual(self.publish()['state'], 'held')
        self.assertEqual(json.loads(self.read('docs.json'))['revision'], 1)
        hook.unlink()
        self.assertEqual(self.publish()['state'], 'published')
        self.assertEqual(json.loads(self.read('docs.json'))['revision'], 2)

    def test_crash_before_push_retries_revision(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.edit()
        run = subprocess.run

        def interrupt(args, **kwargs):
            if args[0] == 'git' and 'push' in args:
                raise SystemExit
            return run(args, **kwargs)

        with patch('subprocess.run', interrupt), self.assertRaises(SystemExit):
            self.publish()
        self.assertEqual(self.publish()['state'], 'published')
        self.assertEqual(json.loads(self.read('docs.json'))['revision'], 2)
        self.assertEqual(self.read('files/agents/docs/a.md'), b'edited')

    def test_untrusted_signature_holds_before_push(self):
        (self.cfg/'signers').write_text('')
        self.assertEqual(self.publish()['state'], 'held')
        self.assertEqual(self.run_cmd('git', '--git-dir', self.remote, 'branch'), b'')
