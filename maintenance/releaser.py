"""Publish docs and refresh the publisher's session notices."""
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import docs_publish
import maintain as m
import release_publish
from files import atomic


ERRORS = (
    'stale revision', 'local edit', 'concurrent edit', 'unsupported config', 'disk pressure',
    'recovery conflict', 'recovery required', 'backup mismatch', 'verification', 'host', 'unsafe path', 'hash mismatch', 'oversize', 'schema',
    'OSError', 'PermissionError', 'FileNotFoundError', 'TimeoutError', 'CalledProcessError',
    'TimeoutExpired', 'ValueError', 'KeyError', 'TypeError', 'JSONDecodeError', 'SSH',
)
RELEASE_ERRORS = (
    'CalledProcessError', 'TimeoutExpired', 'OSError', 'PermissionError', 'FileNotFoundError',
    'ValueError', 'TypeError', 'KeyError', 'JSONDecodeError', 'InterruptedError', 'TimeoutError',
)
RELEASE_REASONS = (
    'selftest failed', 'baseline failed', 'doctor failed', 'install.sh failed', 'timer.sh failed',
    'unsafe archive', 'damaged archive', 'upkeep failed',
    'upkeep failed, build still live', 'invalid destination', 'live destination', 'invalid build',
    'hash mismatch', 'schema', 'stale revision', 'oversize', 'install deadline',
    'fanout busy', 'links changed', 'unit has local edits', *RELEASE_ERRORS,
) + tuple('restore ' + error for error in RELEASE_ERRORS)
UNKNOWN = 'unknown problem'
KEEP_NOTICE = object()
INVALID_WORKSTATIONS = 'workstations file is invalid'


def conflict_names():
    path = m.STATE/'docs-clone/docs.json'
    try:
        if path.is_symlink():
            return set()
        docs_publish._verify(path, m.CFG)
        manifest = json.loads(path.read_bytes())
    except (OSError, subprocess.SubprocessError, ValueError, RecursionError):
        return set()
    if not isinstance(manifest, dict) or not isinstance(manifest.get('files'), dict):
        return set()
    names = set(manifest['files'])
    for key in manifest['files']:
        while '/' in key:
            key = key.rpartition('/')[0]
            names.add(key)
    return names


def clean(value):
    if not isinstance(value, str):
        return UNKNOWN
    return ''.join(c for c in value if c.isprintable())[:200]


def problem(device, health):
    state = health.get('state', 'current')
    docs = health.get('docs', {})
    if (state not in ('applied', 'current', 'held', 'paused', 'rolled back')
            or not isinstance(docs, dict) or type(health.get('stale', False)) is not bool):
        return UNKNOWN
    status = docs.get('state', 'current')
    if (status not in ('current', 'applied', 'held', 'failed', 'not adopted', 'adopted', 'paused', 'retry')
            or type(docs.get('harness_error', False)) is not bool):
        return UNKNOWN

    if any('error' in item and item['error'] not in ERRORS for item in (health, docs)):
        return UNKNOWN

    problems = []
    if state == 'held':
        problems.append(health.get('error', state))
    if health.get('stale'):
        problems.append('no successful sync for 48 hours')
    release = health.get('release', {})
    if not isinstance(release, dict):
        problems.append('release problem')
    elif release.get('state') in ('retry', 'waiting'):
        since = release.get('retry_since')
        if type(since) is int and time.time() - since > 86400:
            reason = release.get('reason')
            problems.append('release waiting: ' + reason if reason in RELEASE_REASONS else 'release problem')
    elif release.get('state') == 'installed':
        if release.get('reason') == 'unit has local edits':
            problems.append('unit has local edits')
    elif release.get('state') in ('held', 'rolled back'):
        reason = release.get('reason')
        build = release.get('build')
        if (reason in RELEASE_REASONS and isinstance(build, str)
                and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{4,40}-[0-9]{14}', build)):
            problems.append('release ' + reason)
        else:
            problems.append('release problem')
    harness = ''
    if docs.get('harness_error'):
        harness = 'harness error'
        if 'harness_detail' in docs:
            detail = docs['harness_detail']
            if type(detail) is not int and detail != 'timeout':
                return UNKNOWN
            harness += f' {detail}'
    if status == 'retry' and not problems and not harness:
        return KEEP_NOTICE
    if status in ('held', 'failed'):
        names = docs.get('conflicts', [])
        if not isinstance(names, list):
            return UNKNOWN
        reason = docs.get('error', status)
        if names:
            allowed = conflict_names()
            shown = [name for name in names if isinstance(name, str) and name in allowed][:5]
            prefix = device + ': ' + ''.join(item + ', ' for item in problems) + 'docs '
            suffix = ', ' + harness if harness else ''
            while True:
                remaining = len(names) - len(shown)
                parts = shown.copy()
                if remaining:
                    parts.append('1 other file' if remaining == 1 else f'{remaining} other files')
                reason = ', '.join(parts)
                if not shown or len(prefix + reason + suffix) <= 200:
                    break
                shown.pop()
        problems.append('docs ' + reason)
    if harness:
        problems.append(harness)
    return ', '.join(problems)


def check_device(device):
    try:
        response = subprocess.run([m.HOME/'.local/bin/agent-ops', 'devices', '--device', device, '--json'],
                                  capture_output=True, text=True, timeout=20)
        report = json.loads(response.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError, RecursionError):
        return None
    health = report.get(device) if isinstance(report, dict) else None
    if not isinstance(health, dict) or not any(key in health for key in ('state', 'docs', 'release', 'stale', 'error')):
        return None
    if health.get('state') in ('unreachable', 'busy', 'failed'):
        return None
    # The devices command exits 1 for a valid policy hold.
    if response.returncode and not (response.returncode == 1 and health.get('state') == 'held'):
        return None
    return problem(device, health)


def read_notice(path):
    try:
        notice = json.loads(path.read_bytes())
    except (OSError, ValueError, RecursionError):
        return {}
    return notice if isinstance(notice, dict) else {}


def publish(now):
    release = m.STATE.parent/'release'
    release.mkdir(exist_ok=True)
    path = release/'notice.json'
    notice = read_notice(path)
    if m.releases_off():
        notice.pop('release', None)
    if m.read('pause'):
        result = dict(state='paused')
    else:
        try:
            result = docs_publish.tick(m.HOME, m.CFG, m.STATE, now)
        except Exception:
            result = dict(state='held', reason='could not publish docs')
    docs = ''
    if result['state'] == 'held':
        docs = 'held: ' + clean(result.get('reason'))
    elif result['state'] in ('retry', 'paused'):
        docs = notice.get('docs', '')
    previous = notice.get('devices', [])
    devices = {}
    if isinstance(previous, list):
        for line in previous:
            if isinstance(line, str) and ': ' in line:
                devices[line.partition(': ')[0]] = clean(line)

    try:
        targets = m.HOSTS + m.workstations()
    except (OSError, ValueError):
        # The devices command reads the list before it parses --device.
        targets = ()
        devices[None] = INVALID_WORKSTATIONS

    def write():
        data = dict(release=clean(notice.get('release', '')), docs=clean(docs), devices=list(devices.values()))
        atomic(path, json.dumps(data).encode())

    write()
    if not targets:
        return
    last = m.read('devices-checked')
    if type(last) is int and last <= now < last + 3600:
        return
    seen = m.read('devices-last-seen')
    if not isinstance(seen, dict):
        seen = {}
    devices = {name: devices[name] for name in targets if name in devices}
    for name in targets:
        message = check_device(name)
        if message is None:
            if type(seen.get(name)) is not int:
                seen[name] = now
            if now - seen[name] < 7*86400:
                continue
            message = 'not reached for 7 days'
        else:
            seen[name] = now
            if message is KEEP_NOTICE:
                continue
        if message:
            devices[name] = clean(f'{name}: {message}')
        else:
            devices.pop(name, None)
        write()
    m.save('devices-last-seen', seen)
    m.save('devices-checked', now)


def tick():
    device = m.CFG/'device'
    if not device.is_file() or device.read_text().strip() != 'wsl2' or not (m.CFG/'publisher').is_file():
        return
    m.STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    # The timer lock spans both phases. The publisher acquires maintenance itself.
    with (m.STATE/'releaser.lock').open('a') as timer, (m.STATE/'lock').open('a') as lock:
        try:
            fcntl.flock(timer, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        try:
            publish(int(time.time()))
        except Exception as exc:
            print('Docs and device checks failed', type(exc).__name__, file=sys.stderr)
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
        if m.releases_off() or m.read('pause'):
            return
        try:
            result = release_publish.tick(m.HOME, m.CFG, m.STATE, int(time.time()))
        except Exception as exc:
            print('Release check failed', type(exc).__name__, file=sys.stderr)
            result = dict(notice=f'release check failed ({type(exc).__name__})')
        path = m.STATE.parent/'release/notice.json'
        path.parent.mkdir(exist_ok=True)
        notice = read_notice(path)
        notice.setdefault('docs', '')
        notice.setdefault('devices', [])
        notice['release'] = clean(result['notice'])
        atomic(path, json.dumps(notice).encode())
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        m.refresh_units()


if __name__ == '__main__':
    if sys.argv[1:] != ['tick']:
        sys.exit('usage: releaser.py tick')
    def terminate(signum, frame):
        raise SystemExit(128 + signum)
    signal.signal(signal.SIGTERM, terminate)
    os.umask(0o077)
    tick()
