import subprocess
import tempfile
import unittest
from pathlib import Path

from signed import Repo, accept, sign


class SignedTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        state = Path(tmp.name)
        cfg = state/'trust'
        cfg.mkdir()
        key = cfg/'test'

        def run(*args):
            return subprocess.run(args, cwd=cfg, capture_output=True, check=True).stdout

        run('ssh-keygen', '-t', 'ed25519', '-q', '-N', '', '-C', 'fixture', '-f', key)
        (cfg/'signers').write_text('release ' + (cfg/'test.pub').read_text())
        docs = cfg/'docs.json'
        docs.write_text('{"revision":1}')
        sign(docs, 'agent-ops-docs', key)
        docs.rename(cfg/'release.json')
        (cfg/'docs.json.sig').rename(cfg/'release.json.sig')
        (cfg/'policy.json').write_text('{"revision":2}')

        # Point FETCH_HEAD at the fixture tree without creating a commit.
        cache = state/'repo.git'
        run('git', 'init', '--bare', cache)
        git = ('git', '--git-dir', cache, '--work-tree', cfg)
        run(*git, 'add', 'release.json', 'release.json.sig', 'policy.json')
        (cache/'FETCH_HEAD').write_bytes(run(*git, 'write-tree'))
        self.repo = Repo(state, cfg)

    def test_wrong_namespace_is_rejected(self):
        data, _ = self.repo.verified('release.json', 'agent-ops-docs')
        self.assertEqual(data, {'revision': 1})
        with self.assertRaises(subprocess.CalledProcessError):
            self.repo.verified('release.json', 'agent-ops-release')

    def test_revision_rules(self):
        active = {'revision': 4, 'sha': 'a'}
        self.assertFalse(accept({'revision': 4}, 'a', active))
        self.assertTrue(accept({'revision': 5}, 'b', active))
        for revision, sha in ((3, 'c'), (4, 'b')):
            with self.assertRaisesRegex(ValueError, 'stale revision'):
                accept({'revision': revision}, sha, active)

    def test_oversize_blob_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'oversize'):
            self.repo.blob('policy.json', limit=4)
