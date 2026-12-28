#!/usr/bin/python3 -I
"""Pull signed data only. Every device owns its own state and credentials."""
import argparse
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import signal
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from inventory import collect
from probes import tick
from policy import render

HOME = Path.home()
CFG = HOME / '.config/agent-ops/maintenance'
STATE = HOME / '.local/state/agent-ops/maintenance'
HOSTS = ('wsl2', 'dev1')
FILES = ('.codex/config.toml', '.omp/agent/config.yml')
digest = lambda data: hashlib.sha256(data).hexdigest()


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def workstations():
    """Only the local operator can add an SSH target, never a policy download."""
    path = CFG/'workstations'
    if not path.exists():
        return ()
    require(not path.is_symlink() and path.is_file() and path.stat().st_uid == os.getuid()
            and not path.stat().st_mode & 0o022, 'unsafe workstation list')
    aliases = tuple(path.read_text().splitlines())
    require(len(set(aliases)) == len(aliases) and all(
        re.fullmatch(r'[a-z][a-z0-9-]{0,62}', alias) and alias not in HOSTS
        for alias in aliases), 'invalid workstation name')
    return aliases


def profile(host):
    if host in HOSTS:
        return host
    require(host in workstations(), 'unregistered workstation')
    return 'wsl2'


def atomic(path, data, mode=0o600):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as f:
            os.fchmod(fd, mode)
            f.write(data)
            f.flush()
            os.fsync(fd)
        os.replace(name, path)
        flush(path.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def flush(directory):
    fd = os.open(directory, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save(name, obj):
    atomic(STATE / name, json.dumps(obj, sort_keys=True).encode())


def read(name):
    path = STATE / name
    return json.loads(path.read_bytes()) if path.exists() else {}


def fetch(host):
    env = dict(HOME=str(HOME), PATH='/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1',
               GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0',
               GIT_SSH_COMMAND='ssh -F /dev/null -o IdentitiesOnly=yes -o BatchMode=yes '
               '-o StrictHostKeyChecking=yes -o ConnectTimeout=10 -i ' + shlex.quote(str(CFG/'reader')))
    def run(*args, data=None):
        return subprocess.run(args, input=data, env=env, cwd=STATE, timeout=55,
                              check=True, capture_output=True).stdout
    cache = str(STATE/'repo.git')
    if not (Path(cache)/'HEAD').exists():
        run('git', 'init', '--bare', cache)
    def git(*args):
        return run('git', '--git-dir', cache, *args)
    url = (CFG/'origin').read_text().strip()
    require(url.partition(':')[0].split('@') == ['git', 'github.com'] and url.endswith('.git'), 'origin')
    git('fetch', '--no-tags', '--depth=1', url, 'refs/heads/main')
    def blob(name):
        ref = 'FETCH_HEAD:' + name
        require(int(git('cat-file', '-s', ref)) < 262144, 'oversize')
        return git('cat-file', 'blob', ref)
    data = blob('policy.json')
    atomic(STATE/'signature', blob('policy.json.sig'))
    run('ssh-keygen', '-Y', 'verify', '-f', str(CFG/'signers'), '-I', 'release',
        '-n', 'agent-ops', '-s', str(STATE/'signature'), data=data)
    policy = json.loads(data)
    require(policy['schema'] == 1 and type(policy['revision']) is int and
            profile(host) in policy['devices'] and set(policy['devices']) <= set(HOSTS), 'schema')
    return policy, digest(data)


def snapshot():
    out = {}
    for name in FILES:
        path = HOME/name
        if path.exists():
            require(path.resolve() == path and path.is_file() and path.stat().st_nlink == 1
                    and path.stat().st_uid == os.getuid(), 'unsafe path')
            out[path] = path.read_bytes()
    return out


def restoration(tx, strict):
    live = snapshot()
    planned = []
    for name, info in tx['files'].items():
        path = HOME/name
        current = digest(live[path]) if path in live else None
        if current not in (info['old'], info['new']):
            require(not strict, 'rollback conflict')
            continue  # Aborted apply never owns an unexpected user edit.
        backup = (STATE/info['backup']).read_bytes()
        require(digest(backup) == info['old'], 'backup mismatch')
        if current == info['new']:
            planned.append((path, backup, info))
    return planned


def restore(tx, strict=True):
    for path, backup, info in restoration(tx, strict):
        require(digest(snapshot()[path]) == info['new'], 'concurrent edit')
        atomic(path, backup, info['mode'])


def recover():
    pending = read('pending')
    if pending:
        if read('active').get('id') != pending['target']['id']:
            restore(pending['transaction'], pending['rollback'])
            if pending['rollback']:
                save('active', pending['target'])
        (STATE/'pending').unlink()
        flush(STATE)


def install(policy, sha, host, dry=False):
    active = read('active')
    revision = policy['revision']
    require(revision > active.get('revision', 0) or
            (revision == active.get('revision') and sha == active['sha']), 'stale revision')
    if active.get('held') and active['sha'] == sha:
        return {'state': 'rolled back'}
    if host == 'dev1' and policy.get('codex', {}).get('disable_mcp'):
        policy = dict(policy, codex=dict(policy['codex'], disable_mcp=[]))
    before = snapshot()
    changes, warnings = render(HOME, policy, host)
    require(not any('unsafe' in w for w in warnings), 'unsupported config')
    result = dict(revision=revision, warnings=warnings,
                  changes=[str(p.relative_to(HOME)) for p in changes])
    if dry:
        return dict(result, state='preview')
    for path in changes:
        name = str(path.relative_to(HOME))
        if active:
            require(active.get('hashes', {}).get(name) == digest(before[path]), 'local edit')
    if not changes and active.get('sha') == sha:
        return dict(result, state='current')
    require(shutil.disk_usage(STATE).free > 32*1024**2, 'disk pressure')
    uid = uuid.uuid4().hex
    tx = dict(id=uid, sha=sha, revision=revision, files={}, previous=active.get('id'),
              hashes={str(p.relative_to(HOME)): digest(changes.get(p, b)) for p,b in before.items()})
    for i, (path, data) in enumerate(changes.items()):
        backup = uid + '-' + str(i)
        atomic(STATE/backup, before[path])
        tx['files'][str(path.relative_to(HOME))] = dict(
            old=digest(before[path]), new=digest(data), backup=backup, mode=path.stat().st_mode & 0o700)
    save(uid, tx)
    save('pending', dict(target=tx, transaction=tx, rollback=False))
    try:
        for path, data in changes.items():
            require(snapshot()[path] == before[path], 'concurrent edit')
            atomic(path, data)
        require(all(snapshot()[p] == b for p,b in changes.items()) and
                not render(HOME, policy, host)[0], 'verification')
        save('active', tx)
    finally:
        recover()
    return dict(result, state='applied')


def rollback():
    tx = read('active')
    require(tx and not tx.get('held'), 'no release')
    restoration(tx, True)
    target = dict(tx, held=True, id=uuid.uuid4().hex, files={})
    for name, item in tx['files'].items():
        target['hashes'][name] = item['old']
    save('pending', dict(transaction=tx, target=target, rollback=True))
    recover()
    return dict(state='rolled back', revision=tx['revision'])


def local(host, args):
    if args.command == 'review':
        return read('inventory').get('updates', {})
    if args.command == 'devices':
        health = read('health')
        age = int(time.time()) - health.get('success', 0)
        return dict(health, revision=read('active').get('revision'),
                    paused=bool(read('pause')), stale=age>172800,
                    recovery=(STATE/'pending').exists())
    if args.command == 'optimize':
        inventory = read('inventory')
        return dict(recommendations=inventory.get('recommendations', []),
                    counts={k:len(v) for k,v in inventory.get('skills',{}).items() if isinstance(v,list)},
                    updates=read('health').get('updates', {}))
    if args.command == 'doctor':
        return dict(collect(HOME, args.deep), health=read('health'),
                    recovery=(STATE/'pending').exists(), paused=bool(read('pause')),
                    probes=read('queue'), alerts=read('alerts') or [])
    if args.command == 'skills':
        return collect(HOME, args.check)
    if args.command == 'rollback' and args.dry_run:
        active = read('active')
        return dict(state='preview', revision=active.get('revision'), changes=list(active.get('files',{})))
    with (STATE/'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.dry_run:
            require(not read('pending'), 'recovery required')
            return install(*fetch(host), host, True)
        try:
            recover()
        except (ValueError, KeyError, OSError):
            health = read('health')
            health.update(state='held', error='recovery conflict', recovery=True)
            save('health', health)
            return health
        if args.command in ('pause','resume'):
            paused = args.command == 'pause'
            save('pause', paused)
            return dict(paused=paused)
        if args.command == 'rollback':
            result = rollback()
            save('health', result)
            return result
        now = int(time.time())
        health = read('health')
        queue = read('queue')
        previous = json.dumps(queue,sort_keys=True)
        alerts = tick(queue, now)
        if json.dumps(queue,sort_keys=True)!=previous:
            save('queue', queue)
        if alerts:
            save('alerts', (read('alerts') or [])[-90:] + alerts)
        if args.due and health.get('attempt', 0) <= now < health.get('next', 0) and now < health.get('scan', 0)+86400:
            return dict(state='deferred', next=health['next'])
        try:
            paused = bool(read('pause'))
            result = install(*fetch(host), host, paused)
            if paused:
                result['state'] = 'paused'
            health.update(result, failures=0, success=now, next=now+3600)
            health.pop('error', None)
        except Exception as exc:
            failures = health.get('failures', 0)+1
            delay = (1800,7200,28800,86400)[min(3,failures-1)]
            reason = str(exc) if type(exc) == ValueError and str(exc) in (
                'stale revision','local edit','concurrent edit','unsupported config','disk pressure'
            ) else type(exc).__name__
            health.update(state='held', error=reason, failures=failures, next=now+delay)
        incident = health.get('error')
        if incident != health.get('incident'):
            event = [now, incident or 'recovered']
            save('alerts', (read('alerts') or [])[-90:] + [event])
            health['incident'] = incident
            print('Maintenance event', *event, file=sys.stderr)
        health['attempt'] = now
        save('health', health)
        if args.deep or now >= health.get('scan', 0)+86400:
            inventory = collect(HOME, True)
            save('inventory', inventory)
            updates = {k:v for k,v in inventory['updates'].items() if k != 'review'}
            health.update(scan=now, updates=updates, surfaces=len(inventory['harnesses']))
            save('health', health)
        return health


def main():
    def terminate(signum, frame):
        raise SystemExit(128 + signum)
    signal.signal(signal.SIGTERM, terminate)
    os.umask(0o077)
    # Noninteractive SSH and user timers lack the login shell PATH.
    paths = [str(HOME / root / 'bin') for root in ('.local','.agents','.bun')]
    os.environ['PATH'] = os.pathsep.join(paths+['/usr/local/bin','/usr/bin','/bin'])
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['pause','resume','skills','optimize','review','devices','doctor','sync','upkeep','rollback'])
    hosts = HOSTS + workstations()
    parser.add_argument('--device', choices=hosts)
    for option in ('all','due','dry-run','deep','local','offline','json','check','report'):
        parser.add_argument('--'+option, action='store_true')
    args = parser.parse_args()
    if args.offline and (args.command!='doctor' or args.deep or args.device or args.all):
        parser.error('offline requires local doctor')
    if args.dry_run and args.command not in ('sync','rollback'):
        parser.error('preview supports sync or rollback')
    host = (CFG/'device').read_text().strip()
    require(host in hosts and socket.gethostname() == (CFG/'machine').read_text().strip(), 'host')
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    require(not (args.all and args.device) and not (args.command=='rollback' and args.all), 'one device')
    targets = [args.device or host]
    if host == 'wsl2' and (args.all or (args.command=='devices' and not args.local and not args.device)):
        targets = hosts
    failed = False
    for target in targets:
        try:
            if target == host:
                result = local(host, args)
            else:
                require(host=='wsl2' and target in hosts[1:], 'target')
                cmd = ['ssh','-oBatchMode=yes','-oForwardAgent=no','-oConnectTimeout=8',
                       '-oStrictHostKeyChecking=yes',target,'~/.local/bin/agent-ops',args.command,'--local']
                cmd.extend('--'+opt.replace('_','-') for opt in ('dry_run','deep','due','check') if getattr(args,opt))
                response = subprocess.run(cmd, capture_output=True, timeout=120)
                if response.returncode == 255:
                    result = dict(state='unreachable', error='SSH')
                else:
                    result = json.loads(response.stdout)[target]
                failed |= bool(response.returncode)
        except Exception as exc:
            result = dict(state='busy' if isinstance(exc, BlockingIOError) else 'failed',
                          error=type(exc).__name__)
        if args.command == 'devices' and not (args.json or args.local):
            updates = result.get('updates', {})
            counts = updates.get('counts', {})
            missing = 0 if updates.get('status') == 'checked' else '?'
            flags = [name for name in ('paused','stale','recovery') if result.get(name)]
            if result.get('error'):
                flags.append(result['error'])
            print(target, 'revision', result.get('revision','?'), result.get('state','unknown'),
                  *flags, '|', counts.get('outdated',missing), 'outdated,', counts.get('skipped',missing), 'skipped')
            for warning in result.get('warnings',[]):
                print('  ',warning)
        else:
            print(json.dumps({target:result}), flush=True)
        failed |= result.get('state') in ('held','failed') or (result.get('state')=='busy' and not args.due)
    return int(failed)


if __name__ == '__main__':
    sys.exit(main())
