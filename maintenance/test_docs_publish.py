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

import docs_sync
from signed import Repo
from docs_publish import InvalidDoc, check, collect, push, tick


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
        self.now = int(time.time()) + 60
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

    def test_moved_publisher_still_publishes_docs_and_notices(self):
        import maintain as m
        import releaser

        (self.cfg/'releases-off').touch()
        root = self.home/'release'
        root.mkdir()
        (root/'candidate.json').write_text('{')
        (root/'notice.json').write_text('{"release":"old","devices":["dev1: local edit"]}')
        with patch.multiple(m, HOME=self.home, CFG=self.cfg, STATE=self.state), patch.object(
                time, 'time', return_value=self.now + 1800):
            releaser.tick()
        self.assertEqual(self.read('files/agents/docs/a.md'), b'initial')
        notice = json.loads((root/'notice.json').read_bytes())
        self.assertEqual(notice, dict(release='', docs='', devices=['dev1: local edit']))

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
        (skill/'__pycache__').mkdir()
        (skill/'__pycache__/cached').write_text('cache')
        (skill/'module.pyc').write_bytes(b'compiled')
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
        self.assertEqual(self.publish(0)['state'], 'waiting')
        self.doc.write_text('initial')
        self.assertEqual(self.publish(1)['state'], 'current')
        self.doc.unlink()
        self.assertEqual(self.publish(2)['state'], 'waiting')
        self.assertEqual(self.publish(1801)['state'], 'waiting')
        self.assertEqual(self.publish(1802)['state'], 'published')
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
        result = self.publish()
        self.assertEqual(result['state'], 'retry')
        self.assertIn('push', result['reason'])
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

    def held(self, *parts):
        result = self.publish()
        self.assertEqual(result['state'], 'held', result)
        for part in parts:
            self.assertIn(part, result['reason'])

    def test_receiver_adopts_then_current(self):
        (self.cfg/'doc-skills').write_text('mine')
        skill = self.home/'.agents/skills/mine'
        for name in ('SKILL.md', 'references/x.md', '.hidden', '.cache/x.md'):
            path = skill/name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(name)
        self.assertEqual(self.publish()['state'], 'published')
        device = self.home/'receiver'
        device.mkdir()
        (self.cfg/'device').write_text('receiver')
        repo = Repo(self.state, self.cfg)
        self.run_cmd('git', 'init', '--bare', repo.cache)
        self.run_cmd('git', '--git-dir', repo.cache, 'fetch', self.remote, 'main')
        args = repo, device, self.state, self.cfg
        self.assertEqual(docs_sync.sync(*args, adopt=True)['state'], 'adopted')
        self.assertEqual(docs_sync.sync(*args)['state'], 'current')
        self.assertEqual((device/'.agents/skills/mine/references/x.md').read_text(),
                         'references/x.md')

    def test_receiver_rejects_key(self):
        self.doc.with_name('a..b.md').write_text('bad')
        self.held('a..b.md')

    def test_receiver_rejects_skill_name(self):
        (self.home/'.agents/.skill-lock.json').write_text('{"skills":{"../bad":{}}}')
        self.held('../bad')

    def test_missing_and_locked_skills(self):
        (self.cfg/'doc-skills').write_text('mine')
        self.held('mine')
        skill = self.home/'.agents/skills/mine'
        skill.mkdir(parents=True)
        (skill/'SKILL.md').write_text('mine')
        (self.home/'.agents/.skill-lock.json').write_text('{"skills":{"mine":{}}}')
        self.held('mine', 'lock')

    def test_symlink_source(self):
        self.doc.unlink()
        self.doc.symlink_to('b.md')
        self.held('symlink', 'a.md')

    def test_unreadable_source(self):
        self.doc.chmod(0)
        self.held('unreadable', 'a.md')

    def test_backdated_edit(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.edit()
        os.utime(self.doc, (1, 1))
        self.assertEqual(self.publish(0)['state'], 'waiting')

    def test_offline(self):
        self.remote.rename(self.home/'offline')
        result = self.publish()
        self.assertEqual(result['state'], 'retry')
        self.assertTrue(result['reason'])

    def test_crlf_ignores_global_config(self):
        config = self.home/'config'
        config.write_text('[core]\n autocrlf = true\n[commit]\n gpgsign = true\n')
        self.edit('line\r\n')
        with patch.dict(os.environ, GIT_CONFIG_GLOBAL=str(config)):
            self.assertEqual(self.publish()['state'], 'published')
        self.assertEqual(self.read('files/agents/docs/a.md'), b'line\r\n')

    def change_remote(self, name, data):
        work = Path(tempfile.mkdtemp(dir=self.home))
        self.run_cmd('git', 'clone', self.remote, work)
        path = work/name
        if data is None:
            path.unlink()
        else:
            path.write_text(data)
        self.run_cmd('git', '-C', work, 'add', name)
        self.run_cmd('git', '-C', work, '-c', 'user.name=Test', '-c', 'user.email=test',
                     'commit', '-m', 'fixture')
        self.run_cmd('git', '-C', work, 'push', 'origin', 'main')

    def test_attributes_rewrite(self):
        self.change_remote('.gitattributes', '*.md text eol=lf\n')
        self.doc.write_bytes(b'line\r\n')
        os.utime(self.doc, (self.now, self.now))
        self.assertEqual(self.publish()['state'], 'published')
        self.assertEqual(self.read('files/agents/docs/a.md'), b'line\r\n')
        self.change_remote('.gitattributes', '*.md text eol=crlf\n')
        self.assertEqual(self.publish()['state'], 'current')

    def test_bad_remote_signature(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.change_remote('docs.json.sig', 'bad')
        self.held('signature', 'docs.json')

    def test_lost_manifest(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.change_remote('docs.json', None)
        self.held('docs.json', 'missing')

    def test_rollback(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.edit()
        self.assertEqual(self.publish()['state'], 'published')
        self.run_cmd('git', '--git-dir', self.remote, 'update-ref', 'refs/heads/main', 'main^')
        self.held('revision')

    def test_code_and_reference_links(self):
        self.edit('~~~md\n[x](missing)\n~~~\n`[x](missing)`\n```\n[x]: missing\n```')
        self.assertEqual(self.publish()['state'], 'published')
        self.edit('[x]: missing.md')
        self.held('broken link', 'a.md')

    def test_unpublished_links_and_exceptions(self):
        agents = self.home/'.agents'
        (agents/'.skill-lock.json').write_text('{"skills":{"external":{}}}')
        for name in ('bin/run.sh', 'skills/external/SKILL.md', 'private.md'):
            path = agents/name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('local')
        self.edit('[run](../bin/run.sh) [skill](~/.agents/skills/external/SKILL.md)')
        self.assertEqual(self.publish()['state'], 'published')
        self.edit('[local](../private.md)')
        self.held('a.md', 'private.md')

    def test_gitleaks_allow_still_reported(self):
        secret = 'gh' + 'p_' + string.ascii_letters[::2] + string.digits
        self.edit('token = ' + secret + ' # gitleaks:allow')
        self.held('secret in agents/docs/a.md')

    def test_fixed_shallow_clone_cleared(self):
        self.assertEqual(self.publish()['state'], 'published')
        clones = list(self.state.glob('*/.git'))
        self.assertEqual(len(clones), 1)
        clone = clones[0].parent
        (clone/'stale').touch()
        self.assertEqual(self.publish()['state'], 'current')
        self.assertFalse((clone/'stale').exists())
        self.assertTrue((clone/'.git/shallow').exists())

    def test_pull_credentials(self):
        script = Path(__file__).parent/'install/publish.sh'
        self.assertIn("git -c credential.helper= -c 'credential.helper=!gh auth git-credential' "
                      "pull --ff-only", script.read_text().splitlines())

    def test_repair_changed_blob(self):
        self.assertEqual(self.publish()['state'], 'published')
        name = 'files/agents/docs/b.md'
        self.change_remote(name, 'different')
        self.assertEqual(self.publish()['state'], 'published')
        self.assertEqual(json.loads(self.read('docs.json'))['revision'], 2)
        self.assertEqual(self.read(name), b'initial')

    def test_push_release_without_docs(self):
        work = self.home/'release'
        self.run_cmd('git', 'clone', self.remote, work)
        data = b'{"revision": 1}\n'
        (work/'release.json').write_bytes(data)
        push(work, {'release.json': data}, 'Publish release')
        self.assertEqual(self.read('release.json'), data)
        (work/'release.json').write_bytes(b'changed')
        with self.assertRaisesRegex(InvalidDoc, 'release.json'):
            push(work, {'release.json': data}, 'Reject mismatch')
        self.assertEqual(self.read('release.json'), data)

    def test_manifest_at_blob_limit(self):
        entries = {key: {'sha256': '0' * 64, 'mode': 420} for key in collect(self.home, [])}
        obj = {'schema': 1, 'revision': 1, 'files': entries, 'third_party': ['']}
        name = 'x' * (262144 - len(json.dumps(obj)) - 1)
        (self.home/'.agents/.skill-lock.json').write_text(json.dumps({'skills': {name: {}}}))
        with patch('docs_publish.sign') as sign:
            result = self.publish()
            sign.assert_not_called()
        self.assertEqual(result['state'], 'held')
        self.assertIn('docs.json', result['reason'])
        self.assertIn('too large', result['reason'])

    def test_removal_requires_recent_observation(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.doc.unlink()
        self.assertEqual(self.publish(2000)['state'], 'waiting')
        self.assertEqual(self.publish(9201)['state'], 'waiting')
        self.assertEqual(self.publish(11000)['state'], 'waiting')
        self.assertEqual(self.publish(11001)['state'], 'published')

    def test_git_ignores_inherited_settings_and_attributes(self):
        attrs = self.home/'.config/git/attributes'
        attrs.parent.mkdir(parents=True)
        attrs.write_text('*.md text eol=lf\n')
        self.edit('line\r\n')
        with patch.dict(os.environ, GIT_DIR=str(self.home/'absent')):
            self.assertEqual(self.publish()['state'], 'published')
        self.assertEqual(self.read('files/agents/docs/a.md'), b'line\r\n')

    def test_link_boundaries(self):
        for text in ('[^1]: note', '[x]: missing.md trailing text', '[x]: <missing.md> "title" more'):
            with self.subTest(text=text):
                self.edit(text)
                self.assertEqual(self.publish()['state'], 'published')
        for text in ('[x]: missing.md "title"', "[x]: <missing.md> 'title'",
                     '```info`bad\n[x](missing.md)', '`code\n \n[x](missing.md)\n`'):
            with self.subTest(text=text):
                self.edit(text)
                self.held('a.md', 'missing.md')

    def test_indented_fence_is_code(self):
        self.edit('1. Step\n\n    ```js\n    a = 1\n\n    handlers[name](event)\n    ```\n')
        self.assertEqual(self.publish()['state'], 'published')
        self.edit('    ```\n    code\n    ```\n[x](missing.md)')
        self.held('a.md', 'missing.md')

    def test_secret_in_link_is_not_printed(self):
        secret = 'gh' + 'p_' + string.ascii_letters[::2] + string.digits
        self.edit(f'[x]({secret})')
        result = self.publish()
        self.assertEqual(result, {'state': 'held', 'reason': 'secret in agents/docs/a.md'})

    def test_push_same_files_twice(self):
        clone = self.home/'again'
        self.assertEqual(self.publish()['state'], 'published')
        self.run_cmd('git', 'clone', '-q', self.remote, clone)
        for _ in range(2):
            (clone/'release.json').write_bytes(b'one')
            push(clone, {'release.json': b'one'}, 'Release')
        self.assertEqual(self.read('release.json'), b'one')

    def test_rejected_push_is_held_despite_edits(self):
        self.assertEqual(self.publish()['state'], 'published')
        hook = self.remote/'hooks/pre-receive'
        hook.parent.mkdir(exist_ok=True)
        hook.write_text('#!/bin/sh\nexit 1\n')
        hook.chmod(0o755)
        self.edit()
        self.assertEqual(self.publish(2000)['state'], 'retry')
        later = self.now + 2000 + 23 * 3600
        self.doc.write_text('edited again')
        os.utime(self.doc, (later, later))
        self.assertEqual(self.publish(2000 + 23 * 3600)['state'], 'waiting')
        # An edit in its quiet period must not hide the failed push.
        later = self.now + 2000 + 86400
        os.utime(self.doc, (later, later))
        self.assertEqual(self.publish(2000 + 86400),
                         {'state': 'held', 'reason': 'could not push docs revision'})

    def test_future_mtime_still_checks_ctime(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.edit()
        future = self.now + 86400
        os.utime(self.doc, (future, future))
        self.assertEqual(self.publish(0)['state'], 'waiting')
        self.assertEqual(self.publish()['state'], 'published')

    def test_retry_expires_and_success_resets_clock(self):
        self.assertEqual(self.publish()['state'], 'published')
        offline = self.home/'offline'
        self.remote.rename(offline)
        first = self.publish(2000)
        self.assertEqual(first['state'], 'retry')
        self.assertEqual(self.publish(2000 + 86399), first)
        self.assertEqual(self.publish(2000 + 86400), dict(first, state='held'))
        self.assertEqual(self.publish(2000 + 86401), dict(first, state='held'))
        offline.rename(self.remote)
        self.assertEqual(self.publish(90000)['state'], 'current')
        self.remote.rename(offline)
        self.assertEqual(self.publish(90001), first)

    def test_only_backup_names_are_skipped(self):
        docs = self.doc.parent
        for name in ('notes.bakery.md', 'old.bak.md', 'old.bak2.md', 'old.bak-20270101.md'):
            (docs/name).write_text('text')
        names = {key.rpartition('/')[2] for key in collect(self.home, [])}
        self.assertEqual({name for name in names if 'bak' in name}, {'notes.bakery.md'})

    def test_only_the_whole_home_path_is_replaced(self):
        home = str(self.home)
        self.edit(f'{home}/x {home}2/y {home}-old {home}.old /mnt{home}/z file://{home}/f in {home}.')
        self.assertEqual(collect(self.home, [])['agents/docs/a.md'].decode(),
                         f'@HOME@/x {home}2/y {home}-old {home}.old /mnt{home}/z file://@HOME@/f in @HOME@.')

    def test_folder_in_place_of_a_doc_is_held(self):
        self.assertEqual(self.publish()['state'], 'published')
        self.doc.unlink()
        self.doc.mkdir()
        self.held('folder in place of', 'a.md')

    def test_sample_fence_inside_markdown(self):
        for indent in ('    ', '\t'):
            with self.subTest(indent=indent):
                sample = f'```md\n{indent}```\n{indent}[sample](missing.md)\n{indent}```\n```\n'
                self.edit(sample)
                self.assertEqual(self.publish()['state'], 'published')
                self.edit(sample + '[real](gone.md)')
                self.held('a.md', 'gone.md')
        self.edit('1. Step\n\n\t```\n\tcode\n\t```\n\n[real](gone.md)')
        self.held('a.md', 'gone.md')

    def test_skip_absent_deletion(self):
        self.assertEqual(self.publish()['state'], 'published')
        before = self.run_cmd('git', '--git-dir', self.remote, 'rev-parse', 'main')
        clone = self.home/'again'
        self.run_cmd('git', 'clone', '-q', self.remote, clone)
        push(clone, {'gone.md': None}, 'Remove')
        self.assertEqual(self.run_cmd('git', '--git-dir', self.remote, 'rev-parse', 'main'), before)

    def test_short_clone_outages_on_different_days(self):
        self.assertEqual(self.publish()['state'], 'published')
        offline = self.home/'offline'
        self.remote.rename(offline)
        self.assertEqual(self.publish(2000)['state'], 'retry')
        offline.rename(self.remote)
        self.edit()
        os.utime(self.doc, (self.now + 2060, self.now + 2060))
        self.assertEqual(self.publish(2060)['state'], 'waiting')
        self.remote.rename(offline)
        self.assertEqual(self.publish(2000 + 86401)['state'], 'retry')

    def test_legacy_retry_since(self):
        self.state.mkdir()
        (self.state/'docs-published.json').write_text('{"retry_since": 1}')
        self.remote.rename(self.home/'offline')
        self.assertEqual(self.publish()['state'], 'retry')
