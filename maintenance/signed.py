"""Read and sign detached SSH-signed JSON files."""
import hashlib
import json
from pathlib import Path
import shlex
import subprocess
import tempfile

from files import atomic


BLOB_LIMIT = 262144


class Repo:
    """Private repository cache. Callers hold the maintenance flock."""

    def __init__(self, state: Path, cfg: Path):
        self.state = state
        self.cfg = cfg
        self.cache = state/'repo.git'
        self.env = dict(HOME=str(Path.home()), PATH='/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1',
                        GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0',
                        GIT_SSH_COMMAND='ssh -F /dev/null -o IdentitiesOnly=yes -o BatchMode=yes '
                        '-o StrictHostKeyChecking=yes -o ConnectTimeout=10 -i ' + shlex.quote(str(cfg/'reader')))

    def _run(self, *args, data=None):
        return subprocess.run(args, input=data, env=self.env, cwd=self.state, timeout=55,
                              check=True, capture_output=True).stdout

    def _git(self, *args):
        return self._run('git', '--git-dir', self.cache, *args)

    def fetch(self) -> None:
        if not (self.cache/'HEAD').exists():
            self._run('git', 'init', '--bare', self.cache)
        (self.cache/'shallow.lock').unlink(missing_ok=True)
        url = (self.cfg/'origin').read_text().strip()
        if not (url.partition(':')[0].split('@') == ['git', 'github.com'] and url.endswith('.git')):
            raise ValueError('origin')
        self._git('fetch', '--no-tags', '--depth=1', url, 'refs/heads/main')

    def blob(self, name: str, limit: int = BLOB_LIMIT) -> bytes:
        ref = 'FETCH_HEAD:' + name
        if int(self._git('cat-file', '-s', ref)) >= limit:
            raise ValueError('oversize')
        return self._git('cat-file', 'blob', ref)

    def verified(self, name: str, namespace: str) -> tuple[dict, str]:
        data = self.blob(name)
        with tempfile.NamedTemporaryFile(dir=self.state) as signature:
            signature.write(self.blob(name + '.sig'))
            signature.flush()
            self._run('ssh-keygen', '-Y', 'verify', '-f', self.cfg/'signers', '-I', 'release',
                      '-n', namespace, '-s', signature.name, data=data)
        obj = json.loads(data)
        if not isinstance(obj, dict):
            raise ValueError('schema')
        return obj, hashlib.sha256(data).hexdigest()


def accept(new: dict, sha: str, active: dict) -> bool:
    revision = new.get('revision')
    if type(revision) is not int or revision < 1:
        raise ValueError('schema')
    if revision > active.get('revision', 0):
        return True
    if revision == active.get('revision') and sha == active['sha']:
        return False
    raise ValueError('stale revision')


def sign(path: Path, namespace: str, key: Path) -> None:
    result = subprocess.run(['ssh-keygen', '-Y', 'sign', '-f', key, '-n', namespace],
                            input=path.read_bytes(), capture_output=True, check=True, timeout=55)
    atomic(Path(str(path) + '.sig'), result.stdout)
