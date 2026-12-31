import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from docs_sync import render, sync, target


class DocsTests(unittest.TestCase):
    def setUp(self):
        self.new_device()

    def new_device(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.cfg = self.home/'cfg'
        self.state = self.home/'state'
        self.cfg.mkdir()
        self.state.mkdir()
        (self.cfg/'device').write_text('receiver')
        (self.cfg/'local.md').write_bytes(b'local note\n')
        self.agents = self.home/'.agents/AGENTS.md'
        self.agents.parent.mkdir()
        self.agents.write_text('old\n')
        self.release(1)

    def release(self, revision, both_changed=False, remove=False):
        self.data = {'agents/AGENTS.md': b'see @HOME@/.agents/docs\n',
                     'agents/docs/b.md': b'b2' if both_changed else b'b1'}
        if not remove:
            self.data['agents/docs/a.md'] = b'a2' if both_changed else b'a1'
        files = {key: {'sha256': hashlib.sha256(data).hexdigest(), 'mode': 420}
                 for key, data in self.data.items()}
        self.manifest = dict(schema=1, revision=revision, files=files, third_party=['demo'])

    def verified(self, name, namespace):
        self.assertEqual((name, namespace), ('docs.json', 'agent-ops-docs'))
        return self.manifest, hashlib.sha256(json.dumps(self.manifest).encode()).hexdigest()

    def blob(self, name):
        self.assertTrue(name.startswith('files/'))
        return self.data[name[6:]]

    def sync(self, **kwargs):
        return sync(self, self.home, self.state, self.cfg, **kwargs)

    def edit(self, key, text):
        target(key, self.home).write_text(text)

    def read(self, key):
        return target(key, self.home).read_text()

    def test_nothing_is_written_before_adopt(self):
        self.assertEqual(self.sync()['state'], 'not adopted')
        self.assertEqual(self.agents.read_text(), 'old\n')
        self.assertFalse(any(self.state.iterdir()))

    def test_adopt_backs_up_and_renders_home_and_local(self):
        self.assertEqual(self.sync(adopt=True)['state'], 'adopted')
        self.assertEqual(self.agents.read_text(), f'see {self.home}/.agents/docs\n\nlocal note\n')
        self.assertEqual(next(self.home.glob('.agents/backups/docs-*/agents/AGENTS.md')).read_text(), 'old\n')
        active = json.loads((self.state/'docs-active.json').read_bytes())
        self.assertEqual(active['files']['agents/AGENTS.md'], hashlib.sha256(self.agents.read_bytes()).hexdigest())
        self.assertEqual(self.sync()['state'], 'current')

    def test_one_local_edit_stops_the_whole_update(self):
        self.sync(adopt=True)
        self.edit('agents/docs/a.md', 'mine')
        self.release(2, both_changed=True)
        result = self.sync()
        self.assertEqual((result['state'], result['conflicts']), ('held', ['agents/docs/a.md']))
        self.assertEqual(self.read('agents/docs/b.md'), 'b1')

    def test_removed_file_goes_only_if_unedited(self):
        self.sync(adopt=True)
        self.edit('agents/docs/a.md', 'mine')
        self.release(2, remove=True)
        self.assertEqual(self.sync()['state'], 'held')
        self.assertEqual(self.read('agents/docs/a.md'), 'mine')
        self.edit('agents/docs/a.md', 'a1')
        self.assertEqual(self.sync()['state'], 'applied')
        self.assertFalse((self.home/'.agents/docs/a.md').exists())
        backup = next(self.home.glob('.agents/backups/docs-2-*/agents/docs/a.md'))
        self.assertEqual(backup.read_bytes(), b'a1')

    def test_unlisted_file_is_never_touched(self):
        extra = self.home/'.agents/docs/extra/README.md'
        extra.parent.mkdir(parents=True)
        extra.write_bytes(b'private\r\n')
        self.sync(adopt=True)
        self.assertEqual(extra.read_bytes(), b'private\r\n')
        self.release(2, both_changed=True)
        self.assertEqual(self.sync()['state'], 'applied')
        self.assertEqual(extra.read_bytes(), b'private\r\n')

    def test_unsafe_targets(self):
        for key in ('agents/../x', 'agents/bin/x', 'claude/settings.json', '/etc/x', 'agents/docs/x.sh',
                    'agents/docs/extra/README.md', 'agents/skills/../SKILL.md'):
            with self.assertRaisesRegex(ValueError, 'unsafe path'):
                target(key, self.home)
        (self.home/'.agents/docs').symlink_to(self.home)
        with self.assertRaisesRegex(ValueError, 'unsafe path'):
            target('agents/docs/x.md', self.home)

    def test_bad_blob_hash_writes_nothing(self):
        self.data['agents/docs/a.md'] = b'bad'
        with self.assertRaisesRegex(ValueError, 'hash mismatch'):
            self.sync(adopt=True)
        self.assertEqual(self.agents.read_text(), 'old\n')
        self.assertEqual(list(self.agents.parent.iterdir()), [self.agents])
        self.assertFalse(any(self.state.iterdir()))

    def test_preview_and_publisher_do_not_write(self):
        result = self.sync(adopt=True, dry=True)
        self.assertEqual(result['state'], 'preview')
        self.assertEqual(result['missing_skills'], ['demo'])
        self.assertEqual(sorted(result['changes']), sorted(self.data))
        (self.cfg/'device').write_text('wsl2\n')
        self.assertEqual(self.sync(adopt=True)['state'], 'current')
        self.assertEqual(self.agents.read_text(), 'old\n')
        self.assertFalse(any(self.state.iterdir()))

    def test_skill_and_claude_paths_and_local_notes(self):
        key = 'agents/skills/demo/SKILL.md'
        self.assertEqual(target(key, self.home), self.home/'.agents/skills/demo/SKILL.md')
        self.assertEqual(render(key, b'body', self.home, b'note'), b'body')
        self.assertEqual(render('claude/CLAUDE.md', b'body', self.home, b'note'), b'body\n\nnote')
        self.assertEqual(target('claude/RTK.md', self.home), self.home/'.claude/RTK.md')

    def test_runs_executable_after_apply(self):
        script = self.home/'.agents/bin/sync-harnesses.sh'
        script.parent.mkdir()
        script.write_text('#!/bin/sh\ntouch "$0.done"\n')
        script.chmod(0o700)
        self.sync(adopt=True)
        self.assertTrue(script.with_suffix('.sh.done').exists())

    def test_adopt_applies_mode_even_when_bytes_match(self):
        path = self.home/'.agents/docs/a.md'
        path.parent.mkdir()
        path.write_bytes(b'a1')
        path.chmod(0o600)
        self.sync(adopt=True)
        self.assertEqual(path.stat().st_mode & 0o777, 420)

    def interrupt_adoption(self, path):
        replace = os.replace

        def interrupt(src, dest):
            replace(src, dest)
            if dest == path:
                raise InterruptedError

        with patch('os.replace', interrupt), self.assertRaises(InterruptedError):
            self.sync(adopt=True)

    def test_missing_restore_backup_holds_key(self):
        key = 'agents/docs/a.md'
        path = target(key, self.home)
        path.parent.mkdir()
        path.write_text('mine')
        self.interrupt_adoption(path)
        next(self.home.glob('.agents/backups/docs-*/' + key)).unlink()
        self.release(2, remove=True)
        pending = self.state/'docs-pending.json'
        before = pending.read_bytes()
        result = self.sync()
        self.assertEqual((result['state'], result['conflicts']), ('held', [key]))
        self.assertEqual(path.read_bytes(), b'a1')
        self.assertEqual(pending.read_bytes(), before)

    def test_restore_original_mode(self):
        key = 'agents/docs/a.md'
        for mode in (0o600, 0o755):
            for original in (b'mine', b'a1'):
                with self.subTest(mode=mode, original=original):
                    self.new_device()
                    path = target(key, self.home)
                    path.parent.mkdir()
                    path.write_bytes(original)
                    path.chmod(mode)
                    self.interrupt_adoption(path)
                    self.release(2, remove=True)
                    self.assertEqual(self.sync()['state'], 'adopted')
                    self.assertEqual(path.read_bytes(), original)
                    self.assertEqual(path.stat().st_mode & 0o777, mode)

    def test_interrupted_adoption_drops_files(self):
        key = 'agents/docs/a.md'
        for written, original in ((False, 'mine'), (True, 'mine'), (True, None)):
            with self.subTest(written=written, original=original):
                self.new_device()
                path = target(key, self.home)
                path.parent.mkdir()
                if original:
                    path.write_text(original)
                self.interrupt_adoption(path if written else self.agents)
                self.release(2, remove=True)
                result = self.sync()
                self.assertEqual(result['state'], 'adopted')
                if not written:
                    self.assertNotIn(key, result['changes'])
                self.assertEqual(path.read_text() if path.exists() else None, original)
                self.assertEqual(self.sync()['state'], 'current')

    def test_retry_adoption_leaves_unknown_dropped_file_untracked(self):
        key = 'agents/docs/a.md'
        self.interrupt_adoption(target(key, self.home))
        self.edit(key, 'mine')
        self.release(2, remove=True)
        self.assertEqual(self.sync()['state'], 'held')
        self.assertEqual(self.sync(adopt=True)['state'], 'adopted')
        self.assertEqual(self.read(key), 'mine')
        active = json.loads((self.state/'docs-active.json').read_bytes())
        self.assertNotIn(key, active['files'])

    def test_retry_adoption_accepts_local_changes(self):
        for case in ('edit', 'delete', 'new'):
            with self.subTest(case=case):
                self.new_device()
                self.release(1, remove=True)
                self.interrupt_adoption(self.agents)
                key = 'agents/AGENTS.md'
                if case == 'new':
                    self.release(2)
                    key = 'agents/docs/a.md'
                    target(key, self.home).parent.mkdir()
                if case == 'delete':
                    self.agents.unlink()
                else:
                    self.edit(key, 'mine')
                self.assertEqual(self.sync()['state'], 'held')
                self.assertEqual(self.sync(adopt=True)['state'], 'adopted')
                self.assertEqual(target(key, self.home).read_bytes(),
                                 render(key, self.data[key], self.home, b'local note\n'))
                backups = self.home/'.agents/backups'
                if case != 'delete':
                    self.assertIn('mine', [p.read_text() for p in backups.glob('docs-*/' + key)])
                self.assertIn('old\n', [p.read_text() for p in backups.glob('docs-*/agents/AGENTS.md')])

    def add_skill(self, key):
        self.data[key] = b'asset'
        self.manifest['files'][key] = dict(sha256=hashlib.sha256(b'asset').hexdigest(), mode=420)

    def test_skill_path_conflicts_hold_before_writes(self):
        key = 'agents/skills/demo/assets'
        child = key + '/nested/file'
        for old, new in ((key, child), (child, key)):
            with self.subTest(old=old):
                self.new_device()
                self.add_skill(old)
                self.sync(adopt=True)
                self.release(2, both_changed=True)
                self.add_skill(new)
                backups = list(self.home.glob('.agents/backups/docs-*'))
                result = self.sync()
                self.assertEqual((result['state'], result['conflicts']), ('held', [key]))
                self.assertEqual(self.read(old), 'asset')
                self.assertEqual(self.read('agents/docs/a.md'), 'a1')
                self.assertEqual(list(self.home.glob('.agents/backups/docs-*')), backups)
                self.assertFalse((self.state/'docs-pending.json').exists())

    def test_skill_path_conflict_clears_once_user_moves_it(self):
        key = 'agents/skills/demo/assets'
        child = key + '/nested/file'
        for old, new in ((key, child), (child, key)):
            with self.subTest(old=old):
                self.new_device()
                self.add_skill(old)
                self.sync(adopt=True)
                self.release(2)
                self.add_skill(new)
                self.assertEqual(self.sync()['state'], 'held')
                target(key, self.home, allow_directory=True).rename(self.home/'moved')
                self.assertEqual(self.sync()['state'], 'applied')
                self.assertEqual(self.read(new), 'asset')

    def test_path_conflict_also_reports_edits(self):
        key = 'agents/skills/demo/assets'
        self.add_skill(key)
        self.sync(adopt=True)
        self.release(2)
        self.add_skill(key + '/one')
        self.add_skill(key + '/two')
        self.edit(key, 'mine')
        self.edit('agents/docs/a.md', 'mine')
        result = self.sync()
        self.assertEqual((result['state'], result['conflicts']),
                         ('held', ['agents/docs/a.md', key]))

    def test_killed_write_leaves_no_temporary_file(self):
        self.sync(adopt=True)
        for remove in (False, True):
            with self.subTest(remove=remove):
                self.release(2 if not remove else 4, both_changed=True)
                pid = os.fork()
                if not pid:
                    def killed(source, dest):
                        if Path(dest).suffix == '.md' and 'backups' not in Path(dest).parts:
                            os._exit(0)
                        os.rename(source, dest)
                    with patch('os.replace', killed):
                        self.sync()
                    os._exit(1)
                self.assertEqual(os.waitpid(pid, 0)[1], 0)
                left = lambda: list((self.home/'.agents').rglob('.*.agent-ops'))
                self.assertTrue(left())
                if remove:
                    self.release(5, remove=True)
                self.assertEqual(self.sync()['state'], 'applied')
                self.assertEqual(left(), [])
                if not remove:
                    self.release(3)
                    self.sync()

    def test_file_deleted_here_and_upstream_applies(self):
        self.sync(adopt=True)
        target('agents/docs/a.md', self.home).unlink()
        self.release(2, remove=True)
        self.assertEqual(self.sync()['state'], 'applied')
        self.assertEqual(self.sync()['state'], 'current')

    def test_prune_removed_skill_even_after_unlink_crash(self):
        key = 'agents/skills/demo/assets/nested/file'
        for crash in (False, True):
            with self.subTest(crash=crash):
                self.new_device()
                self.add_skill(key)
                self.sync(adopt=True)
                self.release(2)
                if crash:
                    with patch.object(Path, 'rmdir', side_effect=RuntimeError):
                        with self.assertRaises(RuntimeError):
                            self.sync()
                    self.assertFalse(target(key, self.home).exists())
                    target(key, self.home).parent.rmdir()
                self.assertEqual(self.sync()['state'], 'applied')
                skills = self.home/'.agents/skills'
                self.assertFalse((skills/'demo').exists())
                self.assertTrue(skills.is_dir())

    def test_removed_skill_file_already_directory(self):
        key = 'agents/skills/demo/assets'
        self.data[key] = b'asset'
        self.manifest['files'][key] = dict(sha256=hashlib.sha256(b'asset').hexdigest(), mode=420)
        self.sync(adopt=True)
        path = target(key, self.home)
        path.unlink()
        path.mkdir()
        (path/'private').write_text('mine')
        self.release(2)
        child = key + '/file'
        self.data[child] = b'child'
        self.manifest['files'][child] = dict(sha256=hashlib.sha256(b'child').hexdigest(), mode=420)
        self.assertEqual(self.sync()['state'], 'applied')
        self.assertEqual(self.read(child), 'child')
        self.assertEqual((path/'private').read_text(), 'mine')

    def test_unavailable_harness_clears_pending(self):
        for missing in (True, False):
            with self.subTest(missing=missing):
                self.new_device()
                script = self.home/'.agents/bin/sync-harnesses.sh'
                script.parent.mkdir()
                script.write_text('#!/bin/sh\nexit 1\n')
                script.chmod(0o700)
                self.assertTrue(self.sync(adopt=True)['harness_error'])
                if missing:
                    script.unlink()
                else:
                    script.chmod(0o600)
                self.assertNotIn('harness_error', self.sync())
                active = json.loads((self.state/'docs-active.json').read_bytes())
                self.assertNotIn('harness_pending', active)

    def test_dropped_file_after_second_interruption_restores_readopted_original(self):
        key = 'agents/docs/a.md'
        self.release(1, remove=True)
        self.interrupt_adoption(self.agents)
        self.release(2)
        path = target(key, self.home)
        path.parent.mkdir()
        path.write_text('original')
        self.interrupt_adoption(path)
        path.unlink()
        self.assertEqual(self.sync()['state'], 'held')
        path.write_text('edited')
        self.interrupt_adoption(path)
        self.release(3, remove=True)
        self.assertEqual(self.sync()['state'], 'adopted')
        self.assertEqual(path.read_text(), 'edited')

    def test_plain_run_resumes_repeated_adopt_before_replace(self):
        self.interrupt_adoption(self.agents)
        self.agents.write_text('mine')
        self.interrupt_adoption(self.state/'docs-pending.json')
        self.assertEqual(self.sync()['state'], 'adopted')
        self.assertEqual(self.sync()['state'], 'current')

    def test_held_retries_reuse_pending_backups(self):
        self.sync(adopt=True)
        self.release(2, both_changed=True)
        backups = self.home/'.agents/backups'
        replace = os.replace

        def edit_after_journal(src, dest):
            replace(src, dest)
            if dest == self.state/'docs-pending.json':
                self.edit('agents/docs/a.md', 'mine')

        with patch('os.replace', edit_after_journal):
            self.assertEqual(self.sync()['state'], 'held')
            folders = set(backups.iterdir())
            for _ in range(2):
                self.edit('agents/docs/a.md', 'a1')
                self.assertEqual(self.sync()['state'], 'held')
                self.assertEqual(set(backups.iterdir()), folders)

    def test_interrupted_sync(self):
        for operation in ('replace', 'unlink', 'adopt'):
            for retry in ('same', 'newer', 'edit'):
                with self.subTest(operation=operation, retry=retry):
                    self.new_device()
                    adopt = operation == 'adopt'
                    if not adopt:
                        self.sync(adopt=True)
                        self.release(2, both_changed=True, remove=operation == 'unlink')
                    key = 'agents/AGENTS.md' if adopt else 'agents/docs/a.md'
                    path = target(key, self.home)
                    replace, unlink = os.replace, Path.unlink

                    def interrupt_replace(src, dest):
                        replace(src, dest)
                        if dest == path:
                            raise InterruptedError

                    def interrupt_unlink(dest, **kwargs):
                        unlink(dest, **kwargs)
                        if dest == path:
                            raise InterruptedError

                    with patch('os.replace', interrupt_replace), patch.object(Path, 'unlink', interrupt_unlink):
                        with self.assertRaises(InterruptedError):
                            self.sync(adopt=adopt)
                    if retry == 'edit':
                        self.edit(key, 'mine')
                        result = self.sync()
                        self.assertEqual((result['state'], result['conflicts']), ('held', [key]))
                        self.assertEqual(self.read(key), 'mine')
                        continue
                    if retry == 'newer':
                        self.release(3, both_changed=adopt)
                        (self.cfg/'local.md').write_bytes(b'new note')
                    self.assertEqual(self.sync()['state'], 'adopted' if adopt else 'applied')
                    self.assertEqual(self.sync()['state'], 'current')
                    self.assertEqual(path.exists(), key in self.data)
                    for name, data in self.data.items():
                        expected = render(name, data, self.home, (self.cfg/'local.md').read_bytes())
                        self.assertEqual(target(name, self.home).read_bytes(), expected)
                    if key in self.data:
                        self.edit(key, 'mine')
                        self.assertEqual(self.sync()['state'], 'held')

    def test_new_file_collision_and_deleted_managed_file_hold(self):
        self.release(1, remove=True)
        self.sync(adopt=True)
        self.release(2)
        self.edit('agents/docs/a.md', 'mine')
        target('agents/docs/b.md', self.home).unlink()
        result = self.sync()
        self.assertEqual(result['state'], 'held')
        self.assertEqual(result['conflicts'], ['agents/docs/a.md', 'agents/docs/b.md'])
        self.assertEqual(self.read('agents/docs/a.md'), 'mine')

    def test_already_rendered_update_is_current_on_disk(self):
        self.sync(adopt=True)
        self.release(2, both_changed=True)
        self.edit('agents/docs/a.md', 'a2')
        result = self.sync()
        self.assertEqual((result['state'], result['changes']), ('applied', ['agents/docs/b.md']))

    def test_edit_during_apply_stops_replace_and_unlink(self):
        for remove in (False, True):
            with self.subTest(remove=remove):
                self.new_device()
                self.sync(adopt=True)
                self.release(2, both_changed=True, remove=remove)
                (self.cfg/'local.md').write_bytes(b'changed')
                key = 'agents/docs/a.md'
                replace = os.replace

                def edit_after_first_write(src, dest):
                    replace(src, dest)
                    if dest == self.agents:
                        self.edit(key, 'mine')

                with patch('os.replace', edit_after_first_write):
                    result = self.sync()
                self.assertEqual((result['state'], result['conflicts']), ('held', [key]))
                self.assertEqual(self.read(key), 'mine')
                self.assertEqual(self.read('agents/docs/b.md'), 'b1')
                self.assertEqual(self.sync()['state'], 'held')
                self.edit(key, 'a1')
                self.assertEqual(self.sync()['state'], 'applied')

    def test_failed_harness_retries_until_success(self):
        script = self.home/'.agents/bin/sync-harnesses.sh'
        script.parent.mkdir()
        script.write_text('#!/bin/sh\necho run >> "$0.log"\necho output\necho private >&2\nexit 1\n')
        script.chmod(0o700)
        result = self.sync(adopt=True)
        self.assertEqual((result['state'], result['harness_error']), ('adopted', True))
        self.assertEqual(result['harness_detail'], 1)
        self.assertNotIn('output', json.dumps(result))
        self.assertNotIn('private', json.dumps(result))
        self.assertTrue(self.sync()['harness_error'])
        script.write_text('#!/bin/sh\necho success >> "$0.log"\n')
        result = self.sync()
        self.assertEqual(result['state'], 'current')
        self.assertNotIn('harness_error', result)
        self.sync()
        self.assertEqual(script.with_suffix('.sh.log').read_text(), 'run\nrun\nsuccess\n')

    def test_harness_timeout_omits_output(self):
        script = self.home/'.agents/bin/sync-harnesses.sh'
        script.parent.mkdir()
        script.touch(mode=0o700)
        timeout = subprocess.TimeoutExpired([script], 55, output=b'private', stderr=b'private')
        with patch('subprocess.run', side_effect=timeout):
            result = self.sync(adopt=True)
        self.assertTrue(result['harness_error'])
        self.assertEqual(result['harness_detail'], 'timeout')
        self.assertNotIn('private', json.dumps(result))

    def test_whole_skill_paths(self):
        key = 'agents/skills/demo.v2/assets/sample file.json'
        path = self.home/('.' + key)
        self.assertEqual(target(key, self.home), path)
        path.mkdir(parents=True)
        for invalid in ('demo.v2/assets/sample file.json', 'demo/.hidden', '.demo/file', 'demo/.dir/file', 'demo//file',
                        'demo/../file', 'demo/file\\name', 'demo/'):
            with self.assertRaisesRegex(ValueError, 'unsafe path'):
                target('agents/skills/' + invalid, self.home)

    def test_third_party_names_are_paths_only(self):
        self.manifest['third_party'] = ['vendor:demo.v2', 'other.skill']
        self.assertEqual(self.sync(dry=True)['missing_skills'], ['other.skill', 'vendor:demo.v2'])
        for name in ('', '.', '..', '../bad', '/bad', 'a/../bad', 'a\\bad', 'a\x00bad'):
            self.manifest['third_party'] = [name]
            with self.assertRaisesRegex(ValueError, 'schema'):
                self.sync(dry=True)

    def test_disk_pressure_before_adoption(self):
        with patch('shutil.disk_usage') as usage:
            usage.return_value.free = 32 * 1024**2 - 1
            with self.assertRaisesRegex(ValueError, '^disk pressure$'):
                self.sync(adopt=True)
            self.assertFalse(any(self.state.iterdir()))
            self.assertEqual(self.agents.read_text(), 'old\n')
            usage.return_value.free += 1
            self.assertEqual(self.sync(adopt=True)['state'], 'adopted')

    def test_created_directories_and_unlinks_flush_parents(self):
        with patch('files.flush') as flush:
            self.sync(adopt=True)
            flush.assert_any_call(self.agents.parent)
            flush.assert_any_call(self.agents.parent/'backups')
            flush.reset_mock()
            self.release(2, remove=True)
            self.sync()
            flush.assert_any_call(self.agents.parent/'docs')
            flush.assert_any_call(self.state)
