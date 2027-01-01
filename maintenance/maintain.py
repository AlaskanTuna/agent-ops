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
import shutil
import socket
import subprocess
import sys
import time
import uuid

if 'selftest' in sys.argv:
    sys.dont_write_bytecode = True
SOURCE = Path(__file__).resolve().parent
sys.path.insert(0, str(SOURCE))
import docs_sync
import release_install
from files import atomic, flush
from inventory import collect
from probes import tick
from policy import render
from signed import Repo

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


def save(name, obj):
    atomic(STATE / name, json.dumps(obj, sort_keys=True).encode())


# Reports that the next run writes again. Losing one must not stop a device.
REPORTS = dict(health=dict, queue=dict, alerts=list, inventory=dict)


def read(name):
    path = STATE / name
    if not path.exists():
        return {}
    try:
        value = json.loads(path.read_bytes())
        if value and not isinstance(value, REPORTS.get(name, object)):
            raise ValueError('schema')
        return value
    except ValueError:
        if name not in REPORTS:
            raise
        os.replace(path, STATE / (name + '.damaged'))
        return {}


def fetch(host=None):
    repo = Repo(STATE, CFG)
    repo.fetch()
    return repo if host is None else verified_policy(repo, host)


def verified_policy(repo, host):
    policy, sha = repo.verified('policy.json', 'agent-ops')
    require(policy['schema'] == 1 and type(policy['revision']) is int and
            profile(host) in policy['devices'] and set(policy['devices']) <= set(HOSTS), 'schema')
    return policy, sha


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


def sync_docs(repo, health, now, adopt=False, dry=False):
    try:
        options = dict(adopt=True, dry=dry) if adopt else {}
        result = dict(docs_sync.sync(repo, HOME, STATE, CFG, **options))
        if (CFG/'device').read_text().strip() == 'wsl2':
            result['revision'] = read('docs-published.json').get('revision', 0)
        result['missing_skills'] = len(result.get('missing_skills', []))
        if adopt:
            backup = HOME/'.agents/backups'
            if result['state'] == 'adopted':
                active = read('docs-active.json')
                backup /= f"docs-{active['revision']}-{active['transaction']}"
            result['backup'] = str(backup)
    except Exception as exc:
        reason = str(exc) if type(exc) == ValueError and str(exc) in (
            'unsafe path', 'hash mismatch', 'oversize', 'schema', 'stale revision', 'disk pressure'
        ) else type(exc).__name__
        result = dict(state='held', error=reason, revision=health.get('docs', {}).get('revision', 0))
    if not dry:
        health['docs'] = dict(result, attempt=now)
    return result


def releases_off():
    return (CFG/'releases-off').exists()


def unit_dir():
    return Path(os.environ.get('XDG_CONFIG_HOME') or HOME/'.config')/'systemd/user'


def check_recovery_unit():
    # The previous build may predate the switch. Only systemd can stop it.
    unit = unit_dir()/'agent-ops-recover.service'
    condition = 'ConditionPathExists=!%h/.config/agent-ops/maintenance/releases-off'
    try:
        lines = unit.read_text().splitlines() if unit.is_file() else []
    except (OSError, UnicodeError):
        lines = []
    in_unit = guarded = False
    for line in lines:
        line = line.strip()
        if line.startswith('['):
            in_unit = line == '[Unit]'
        elif in_unit and line == condition:
            guarded = True
        elif in_unit and re.fullmatch(r'Condition\w+\s*=', line):
            guarded = False
    if not guarded or (STATE/'units/reload-needed').exists():
        sys.exit(f'Update and reload {unit.name} before turning releases off')


def switch_releases(action):
    import release_publish as publisher
    if action == 'status':
        return dict(state='off' if releases_off() else 'on')
    root = STATE.parent/'release'
    root.mkdir(exist_ok=True, mode=0o700)
    switch = CFG/'releases-off'
    try:
        with publisher._lock(STATE, 'releaser.lock'), publisher._lock(root), publisher._lock(STATE):
            if action == 'on':
                switch.unlink(missing_ok=True)
                flush(CFG)
                return dict(state='on')
            if releases_off():
                sys.exit('releases are off')
            builds = release_install._builds(STATE)
            for key in ('pending', 'restoring', 'probation'):
                if key in builds:
                    sys.exit('release ' + key)
            candidate = release_install._read(root/'candidate.json')
            if candidate.get('status') not in (None, 'public', 'held'):
                sys.exit('release ' + candidate['status'])
            check_recovery_unit()
            atomic(switch, b'')
            return dict(state='off')
    except publisher.Busy:
        sys.exit('release or maintenance busy')


def refresh_units(release=None):
    # Activation can replace the launcher while this process still runs the old code.
    agent = HOME/'.local/bin/agent-ops'
    if agent.is_symlink() and (unit_dir()/'agent-ops-maintain.timer').is_file():
        script = agent.resolve().parent/'install/timer.sh'
        result = subprocess.run(['bash', script, '--refresh'], env=dict(os.environ, HOME=str(HOME)),
                                stdout=subprocess.DEVNULL, timeout=30)
        if result.returncode == 3:
            health = read('health')
            target = health.setdefault('release', dict(state='none')) if release is None else release
            # Never hide the reason of a real problem.
            target['reason'] = target.get('reason') or 'unit has local edits'
            if release is None:
                save('health', health)
        else:
            result.check_returncode()
            health = read('health')
            if release is None and health.get('release', {}).get('reason') == 'unit has local edits':
                del health['release']['reason']
                save('health', health)


BUGS = {'AttributeError', 'ImportError', 'IndexError', 'KeyError', 'ModuleNotFoundError', 'NameError',
        'RecursionError', 'RuntimeError', 'TypeError', 'UnboundLocalError', 'ValueError'}


def outcome(*reasons):
    """True proves the running build, False blames it, None says nothing, such as an outage."""
    errors = [reason.split()[-1] for reason in reasons if reason]
    if BUGS.intersection(errors):
        return False
    # Every other error type starts with a capital. Expected reasons do not.
    return None if any(error[0].isupper() for error in errors) else True


def sync_updates(host, health, now, repo, paused, fetch_error=None):
    if paused or repo is None:
        docs = dict(state='paused' if paused else 'retry', attempt=now,
                    revision=health.get('docs', {}).get('revision', 0))
        if not paused:
            docs['error'] = fetch_error
        health['docs'] = docs
    else:
        sync_docs(repo, health, now)
    moved = releases_off()
    if moved:
        health.pop('release', None)
    save('health', health)
    if host == 'wsl2' or moved:
        return None if paused else outcome(health['docs'].get('error'))
    broken = False
    build = health.get('release', {}).get('build')
    refresh = False
    try:
        if paused or repo is None:
            builds = release_install._builds(STATE)
            if 'pending' in builds or builds.get('restoring'):
                refresh = True
                build = release_install.recover(HOME, STATE) or build
            result = dict(state='paused' if paused else 'retry', build=build)
            if not paused:
                result['reason'] = fetch_error
        else:
            refresh = True
            result = release_install.sync(repo, HOME, STATE)
    except Exception as exc:
        reason = str(exc) if isinstance(exc, ValueError) and str(exc) in (
            'hash mismatch', 'invalid build', 'schema', 'stale revision', 'oversize'
        ) else type(exc).__name__
        if isinstance(exc, release_install.Damaged):
            reason = str(exc)
            broken = True
        result = dict(state='held', build=build, reason=reason)
    # Recovery may have switched builds before a manifest check failed.
    if refresh:
        try:
            refresh_units(result)
        except (OSError, subprocess.SubprocessError):
            broken = True
            result = dict(result, state='held', reason='timer.sh failed')
    health['release'] = dict(result, attempt=now)
    save('health', health)
    if broken:
        return False
    verdict = outcome(health['docs'].get('error'), result.get('reason'))
    # Nothing could be read from an unverified manifest, so the release step is unproven.
    if verdict and (paused or result.get('reason') in ('bad signature', 'schema')):
        return None
    return verdict


def deferred_updates(host, health, now):
    if read('pause'):
        return sync_updates(host, health, now, None, True)
    last = max(health.get('attempt', 0), health.get('docs', {}).get('attempt', 0))
    if last <= now < last + 3600 and not (STATE/'docs-pending.json').exists():
        if releases_off():
            return None
        try:
            builds = release_install._read(STATE/'builds.json')
        except (OSError, release_install.Damaged):
            builds = dict(pending=True)
        if 'pending' not in builds and not builds.get('restoring'):
            return None
    try:
        repo = fetch()
    except Exception as exc:
        return sync_updates(host, health, now, None, False, type(exc).__name__)
    else:
        return sync_updates(host, health, now, repo, False)


def finish_upkeep(args, result, complete):
    if args.command != 'upkeep' or complete is None:
        return result
    if complete:
        if releases_off() or clear_probation():
            save('upkeep.json', dict(time=int(time.time()), build=SOURCE.name))
        return result
    if releases_off():
        return result
    try:
        probation = release_install._builds(STATE).get('probation', {})
    except release_install.Damaged:
        return result
    # The failed exit starts recover-build from the previous build.
    return dict(result, incomplete=True) if probation.get('build') == SOURCE.name else result


def clear_probation():
    try:
        builds = release_install._builds(STATE)
    except release_install.Damaged as error:
        health = read('health')
        if health.get('release', {}).get('state') != 'held':
            health['release'] = dict(state='held', reason=str(error))
            save('health', health)
        return
    if builds.get('probation', {}).get('build') == SOURCE.name:
        del builds['probation']
        save('builds.json', builds)
    return True


def local(host, args):
    if args.command == 'selftest':
        from importlib import import_module
        for module in Path(__file__).resolve().parent.glob('*.py'):
            if module.stem != 'maintain' and not module.name.startswith('test_'):
                import_module(module.stem)
        repo = Repo(STATE, CFG)
        head = repo.cache/'FETCH_HEAD'
        if repo.cache.is_symlink() or head.is_symlink() or not head.is_file():
            return dict(state='no policy', note='no regular cached policy')
        try:
            policy, sha = verified_policy(repo, host)
        except subprocess.CalledProcessError as error:
            if error.returncode < 0 or error.cmd[0] not in ('git', 'ssh-keygen'):
                raise
            return dict(state='no policy', note='cached policy unavailable')
        except (ValueError, KeyError, TypeError):
            return dict(state='no policy', note='unsupported cached policy')
        try:
            result = install(policy, sha, host, True)
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
            return dict(state='skipped', note=str(error) or 'unsupported local configuration')
        if result.get('warnings'):
            result['note'] = ', '.join(result['warnings'])
        return result
    if args.command == 'releases':
        return switch_releases(args.action)
    if args.command == 'release':
        import release_publish
        if args.action in (None, 'status'):
            candidate = release_publish.status(STATE)
            return dict(candidate, state=candidate.get('status', 'current'))
        run = {'revert': release_publish.revert, 'now': release_publish.hurry,
               'accept-main': release_publish.accept_main}[args.action]
        result = run(HOME, CFG, STATE, int(time.time()))
        if result['state'] == 'moved':
            sys.exit('releases are off')
        if args.action in ('revert', 'now'):
            with (STATE/'lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                if not releases_off():
                    refresh_units()
        return result
    if args.command == 'review':
        return read('inventory').get('updates', {})
    if args.command == 'devices':
        health = read('health')
        if releases_off():
            health['release'] = dict(state='moved')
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
        if args.command == 'recover-build':
            if releases_off():
                return dict(state='moved')
            if release_install._builds(STATE).get('probation'):
                try:
                    recover()
                    fetch(host)
                except Exception:
                    # This older build cannot sync either, so the new one is not to blame.
                    return dict(state='probation', reason='policy unavailable')
            result = release_install.recover_build(HOME, STATE)
            if result['state'] in ('rolled back', 'held', 'installed'):
                health = read('health')
                health['release'] = result
                save('health', health)
            return result
        if args.command in ('pause','resume'):
            paused = args.command == 'pause'
            save('pause', paused)
            return dict(paused=paused)
        if args.command == 'adopt-docs':
            if read('pause'):
                return dict(state='paused')
            if host == 'wsl2':
                return dict(state='this device is the source')
            health = read('health')
            result = sync_docs(fetch(), health, int(time.time()), adopt=True, dry=args.dry_run)
            if not args.dry_run:
                save('health', health)
            return result
        if args.dry_run:
            require(not read('pending'), 'recovery required')
            return install(*fetch(host), host, True)
        try:
            recover()
        except Exception:
            health = read('health')
            health.update(state='held', error='recovery conflict', recovery=True)
            save('health', health)
            if args.command in ('sync', 'upkeep'):
                deferred_updates(host, health, int(time.time()))
            return health
        if args.command == 'rollback':
            result = rollback()
            health = read('health')
            save('health', dict(result, **{k:health[k] for k in ('docs', 'release') if k in health}))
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
            complete = None if host == 'wsl2' else deferred_updates(host, health, now)
            return finish_upkeep(args, dict(state='deferred', next=health['next']), complete)
        repo = None
        paused = bool(read('pause'))
        try:
            repo = fetch()
            result = install(*verified_policy(repo, host), host, paused)
            if paused:
                result['state'] = 'paused'
            health.update(result, failures=0, success=now, next=now+3600)
            health.pop('error', None)
        except Exception as exc:
            failures = health.get('failures', 0)+1
            delay = (1800,7200,28800,86400)[min(3,failures-1)]
            reason = str(exc) if type(exc) == ValueError and str(exc) in (
                'stale revision','local edit','concurrent edit','unsupported config','disk pressure',
                'unsafe path','schema','oversize','verification','backup mismatch','recovery required','host'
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
        complete = sync_updates(host, health, now, repo, paused, health.get('error'))
        if args.deep or now >= health.get('scan', 0)+86400:
            inventory = collect(HOME, True)
            save('inventory', inventory)
            updates = {k:v for k,v in inventory['updates'].items() if k != 'review'}
            health.update(scan=now, updates=updates, surfaces=len(inventory['harnesses']))
            save('health', health)
        if complete:
            complete = outcome(health.get('error'))
        return finish_upkeep(args, health, complete)


def main():
    def terminate(signum, frame):
        raise SystemExit(128 + signum)
    signal.signal(signal.SIGTERM, terminate)
    os.umask(0o077)
    # Noninteractive SSH and user timers lack the login shell PATH.
    paths = [str(HOME / root / 'bin') for root in ('.local','.agents','.bun')]
    os.environ['PATH'] = os.pathsep.join(paths+['/usr/local/bin','/usr/bin','/bin'])
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['recover-build','release','releases','adopt-docs','selftest','pause','resume','skills','optimize','review','devices','doctor','sync','upkeep','rollback'])
    parser.add_argument('action', nargs='?')
    hosts = HOSTS + workstations()
    parser.add_argument('--device', choices=hosts)
    for option in ('all','due','dry-run','deep','local','offline','json','check','report'):
        parser.add_argument('--'+option, action='store_true')
    args = parser.parse_args()
    if args.command in ('release', 'releases'):
        if args.command == 'release' and args.action is None:
            args.action = 'status'
        if releases_off() and args.action != 'status' and (args.command, args.action) != ('releases', 'on'):
            sys.exit('releases are off')
        if args.command == 'releases':
            if args.device or args.all or args.action not in ('on', 'off', 'status'):
                sys.exit('usage: agent-ops releases on|off|status (local only)')
        elif args.action not in (None, 'status', 'now', 'revert', 'accept-main'):
            parser.error('invalid release action')
    elif args.action:
        parser.error('only release takes an action')
    device = CFG/'device'
    host = device.read_text().strip() if device.is_file() else None
    if args.command == 'release' and (args.all or args.device or host != 'wsl2'
                                      or not (CFG/'publisher').is_file()):
        if args.action == 'status' and releases_off() and not (args.device or args.all):
            args.command = 'releases'
        else:
            parser.error('release requires the local wsl2 publisher with its publisher key')
    if args.command == 'adopt-docs' and (args.device or args.all):
        parser.error('adopt-docs runs locally only')
    if args.offline and (args.command!='doctor' or args.deep or args.device or args.all):
        parser.error('offline requires local doctor')
    if args.dry_run and args.command not in ('sync','rollback','adopt-docs'):
        parser.error('preview supports sync, rollback or adopt-docs')
    require(host in hosts and socket.gethostname() == (CFG/'machine').read_text().strip(), 'host')
    if args.command == 'selftest':
        if not args.local or args.all or args.device:
            parser.error('selftest requires --local')
    else:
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
                response = subprocess.run(cmd, capture_output=True, timeout=600 if args.command == 'sync' else 120)
                if response.returncode == 255:
                    result = dict(state='unreachable', error='SSH')
                else:
                    result = json.loads(response.stdout)[target]
                failed |= bool(response.returncode)
        except release_install.Damaged as exc:
            result = dict(state='held', reason=str(exc))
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
            release = result.get('release')
            if release and release.get('state') == 'moved':
                flags.append('releases: moved')
            elif release:
                flags.extend(['build', release.get('build') or '?', release.get('state', '?')])
                if release.get('reason') and (release.get('state') != 'installed'
                                              or release['reason'] == 'unit has local edits'):
                    flags.append(release['reason'])
            docs = result.get('docs')
            if docs:
                flags.extend(['docs', docs.get('revision', '?'), docs['state']])
                if docs.get('error'):
                    flags.append(docs['error'])
                flags.extend(docs.get('conflicts', []))
                if docs.get('missing_skills'):
                    flags.append(f"{docs['missing_skills']} missing skills")
                if docs.get('harness_error'):
                    flags.append(f"harness error {docs.get('harness_detail', '')}".rstrip())
            print(target, 'revision', result.get('revision','?'), result.get('state','unknown'),
                  *flags, '|', counts.get('outdated',missing), 'outdated,', counts.get('skipped',missing), 'skipped')
            for warning in result.get('warnings',[]):
                print('  ',warning)
        else:
            print(json.dumps({target:result}), flush=True)
        failed |= bool(result.get('incomplete')) or result.get('state') in ('held','failed') or (result.get('state')=='busy' and not args.due)
    return int(failed)


if __name__ == '__main__':
    sys.exit(main())
