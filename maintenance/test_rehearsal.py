"""Exercise two receiver upgrades through the installed command."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tarfile
import tempfile
import unittest

from signed import sign
from test_release_install import script


class Rehearsal(unittest.TestCase):
    def test_receiver(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        cfg = home/'.config/agent-ops/maintenance'
        state = home/'.local/state/agent-ops/maintenance'
        lib = home/'.local/lib/agent-ops'
        agent = home/'.local/bin/agent-ops'
        cfg.mkdir(parents=True)
        agent.parent.mkdir(parents=True)
        for tool in ('systemctl', 'loginctl'):
            script(agent.parent/tool, 'echo yes')
        (agent.parent/'bun').symlink_to(shutil.which('bun'))
        env = dict(HOME=str(home), XDG_RUNTIME_DIR=str(home), PATH=f'{agent.parent}:/usr/bin:/bin',
                   GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull)

        def run(*args, cwd=home):
            result = subprocess.run(args, cwd=cwd, env=env, capture_output=True, timeout=15)
            self.assertEqual(result.returncode, 0, (args, result.stdout, result.stderr))
            return result.stdout.decode().strip()

        # Make a clean fixture checkout including working-copy changes.
        root = Path(__file__).resolve().parents[1]
        source = home/'source'
        for name in run('git', 'ls-files', 'fanout', 'maintenance', cwd=root).splitlines():
            if (root/name).is_file():
                (source/name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(root/name, source/name)
        with (source/'maintenance/release_install.py').open('a') as stream:
            stream.write("""
def _download(url, archive, size):
    shutil.copy(Path.home()/archive.name, archive)
""")

        def snapshot(repo, tree):
            def git(*args):
                return run('git', '--git-dir', repo, '--work-tree', tree,
                           '-c', 'user.name=fixture', '-c', 'user.email=fixture', *args, cwd=tree)
            git('add', '.')
            head = git('commit-tree', git('write-tree'), '-m', 'fixture')
            git('update-ref', 'refs/heads/main', head)
            return head

        run('git', 'init', '-b', 'main', source)
        commit = snapshot(source/'.git', source)
        # Stands in for `bun install`. The checkout is committed, so the link stays out of it.
        (source/'node_modules').symlink_to((root/'node_modules').resolve())
        with (source/'.git/info/exclude').open('a') as stream:
            stream.write('node_modules\n')
        bundles = []
        for day in (2, 3):
            env['FANOUT_NOW'] = f'2027-01-0{day}'
            _, build, path = run('bash', 'maintenance/install/bundle.sh', source, home,
                                 cwd=source).split(' ', 2)
            bundles.append((build, Path(path)))
        with tarfile.open(bundles[0][1]) as archive:
            archive.extractall(home/'first', filter='data')
        for part in ('maintenance', 'fanout'):
            (lib/part).mkdir(parents=True)
            (home/'first'/part).rename(lib/part/'one')
        agent.symlink_to(lib/'maintenance/one/maintain.py')
        run(lib/'fanout/one/install.sh')
        (cfg/'device').write_text('dev1')
        (cfg/'machine').write_text(socket.gethostname())
        run('bash', lib/'maintenance/one/install/timer.sh')

        remote = home/'policy.git'
        cache = state/'repo.git'
        for repo in (remote, cache):
            run('git', 'init', '--bare', '-b', 'main', repo)
        origin = 'git' + '@' + 'github' + '.com:fixture/policy.git'
        (cfg/'origin').write_text(origin)
        run('git', '--git-dir', cache, 'config', f'url.{remote}.insteadOf', origin)
        key = home/'fixture'
        run('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'fixture', '-f', key)
        (cfg/'signers').write_text('release ' + (home/'fixture.pub').read_text())
        policy = home/'policy'
        policy.mkdir()
        (policy/'policy.json').write_text(json.dumps(dict(schema=1, revision=1, devices=['dev1'])))
        sign(policy/'policy.json', 'agent-ops', key)
        snapshot(remote, policy)
        self.assertEqual(json.loads(run(agent, 'sync'))['dev1']['release']['state'], 'none')
        previous = 'one'
        for revision, (build, archive) in enumerate(bundles, 1):
            manifest = dict(schema=1, revision=revision, build=build, commit=commit,
                            size=archive.stat().st_size, sha256=hashlib.sha256(archive.read_bytes()).hexdigest())
            (policy/'release.json').write_text(json.dumps(manifest))
            if revision == 1:
                for signature in (None, 'invalid'):
                    if signature:
                        (policy/'release.json.sig').write_text(signature)
                    snapshot(remote, policy)
                    release = json.loads(run(agent, 'sync'))['dev1']['release']
                    self.assertEqual((release['state'], release['reason']), ('held', 'bad signature'))
            sign(policy/'release.json', 'agent-ops-release', key)
            snapshot(remote, policy)
            if revision == 1:
                run(agent, 'releases', 'off')
                (state/'builds.json').write_text('{')
                result = json.loads(run(agent, 'upkeep'))['dev1']
                self.assertEqual(result['state'], 'current')
                self.assertEqual((lib/'fanout/current').resolve().name, previous)
                self.assertEqual((state/'builds.json').read_text(), '{')
                self.assertEqual(json.loads((state/'upkeep.json').read_bytes())['build'], previous)
                run(agent, 'recover-build')
                (state/'builds.json').unlink()
                run(agent, 'releases', 'on')
            result = json.loads(run(agent, 'upkeep'))['dev1']
            self.assertEqual(result['release']['state'], 'installed', result)
            self.assertEqual(agent.resolve(), lib/'maintenance'/build/'maintain.py')
            self.assertEqual((lib/'fanout/current').resolve().name, build)
            self.assertEqual(json.loads((state/'upkeep.json').read_bytes())['build'], previous)
            self.assertEqual((lib/'previous').resolve(), lib/'maintenance'/previous)
            probation = json.loads((state/'builds.json').read_bytes())['probation']
            self.assertEqual(probation, dict(build=build, previous=previous))
            previous = build
        run(agent, 'upkeep')
        self.assertNotIn('probation', json.loads((state/'builds.json').read_bytes()))

        # The next build cannot start. An outage does not count, then three failures bring this one back.
        good = previous
        with (source/'maintenance/maintain.py').open('a') as stream:
            stream.write("\nif 'upkeep' in sys.argv:\n    import broken_updater\n")
        text = (source/'maintenance/maintain.py').read_text()
        guard = "if __name__ == '__main__':"
        head, tail = text.split(guard)
        extra = tail[tail.index("\nif 'upkeep'"):]
        (source/'maintenance/maintain.py').write_text(head + extra + guard + tail.replace(extra, ''))
        snapshot(source/'.git', source)
        env['FANOUT_NOW'] = '2027-01-04'
        _, build, path = run('bash', 'maintenance/install/bundle.sh', source, home, cwd=source).split(' ', 2)
        archive = Path(path)
        manifest.update(revision=3, build=build, size=archive.stat().st_size,
                        sha256=hashlib.sha256(archive.read_bytes()).hexdigest())
        (policy/'release.json').write_text(json.dumps(manifest))
        sign(policy/'release.json', 'agent-ops-release', key)
        snapshot(remote, policy)
        self.assertEqual(json.loads(run(agent, 'upkeep'))['dev1']['release']['state'], 'installed')
        self.assertNotEqual(subprocess.run([agent, 'upkeep'], env=env, capture_output=True).returncode, 0)
        recover = lib/'previous/maintain.py'
        offline = home/'offline.git'
        remote.rename(offline)
        for _ in range(4):
            run(recover, 'recover-build')
        self.assertEqual(agent.resolve().parent.name, build)
        offline.rename(remote)
        for _ in range(3):
            run(recover, 'recover-build')
        self.assertEqual(agent.resolve().parent.name, good)
        self.assertEqual((lib/'fanout/current').resolve().name, good)
        release = json.loads(run(agent, 'upkeep'))['dev1']['release']
        self.assertEqual((release['state'], release['reason']), ('rolled back', 'upkeep failed'))
