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
import docs_sync
import maintain as m
from files import atomic


ERRORS = (
    'stale revision', 'local edit', 'concurrent edit', 'unsupported config', 'disk pressure',
    'recovery conflict', 'unsafe path', 'hash mismatch', 'oversize', 'schema',
    'OSError', 'PermissionError', 'FileNotFoundError', 'TimeoutError', 'CalledProcessError',
    'TimeoutExpired', 'ValueError', 'KeyError', 'TypeError', 'JSONDecodeError', 'SSH',
)
UNKNOWN = 'unknown problem'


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
    if status in ('held', 'failed'):
        names = docs.get('conflicts', [])
        if not isinstance(names, list):
            return UNKNOWN
        for name in names[:5]:
            if not isinstance(name, str) or not re.fullmatch(r'[\w./-]+', name):
                return UNKNOWN
            try:
                docs_sync.target(name, m.HOME, allow_directory=True)
            except (ValueError, OSError):
                return UNKNOWN
        reason = docs.get('error', status)
        if names:
            prefix = device + ': ' + ''.join(item + ', ' for item in problems) + 'docs '
            for count in range(min(5, len(names)), -1, -1):
                remaining = len(names) - count
                reason = ', '.join(names[:count])
                if remaining:
                    reason = f'{reason} +{remaining} more'.strip()
                if len(prefix) + len(reason) <= 200:
                    break
        problems.append('docs ' + reason)
    if docs.get('harness_error'):
        detail = docs.get('harness_detail')
        if type(detail) is not int and detail != 'timeout':
            return UNKNOWN
        problems.append(f'harness error {detail}')
    return ', '.join(problems)


def check_device(device):
    try:
        response = subprocess.run([m.HOME/'.local/bin/agent-ops', 'devices', '--device', device, '--json'],
                                  capture_output=True, text=True, timeout=20)
        report = json.loads(response.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError, RecursionError):
        return None
    health = report.get(device) if isinstance(report, dict) else None
    if not isinstance(health, dict) or not any(key in health for key in ('state', 'docs', 'stale', 'error')):
        return None
    if health.get('state') in ('unreachable', 'busy', 'failed'):
        return None
    # The devices command exits 1 for a valid policy hold.
    if response.returncode and not (response.returncode == 1 and health.get('state') == 'held'):
        return None
    return problem(device, health)


def publish(now):
    release = m.STATE.parent/'release'
    release.mkdir(exist_ok=True)
    path = release/'notice.json'
    try:
        notice = json.loads(path.read_bytes())
    except (OSError, ValueError):
        notice = {}
    if not isinstance(notice, dict):
        notice = {}
    if m.read('pause'):
        result = dict(state='paused')
    else:
        result = docs_publish.tick(m.HOME, m.CFG, m.STATE, now)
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

    def write():
        data = dict(release=clean(notice.get('release', '')), docs=clean(docs), devices=list(devices.values()))
        atomic(path, json.dumps(data).encode())

    write()
    last = m.read('devices-checked')
    if type(last) is int and last <= now < last + 3600:
        return
    seen = m.read('devices-last-seen')
    if not isinstance(seen, dict):
        seen = {}
    try:
        targets = m.HOSTS + m.workstations()
    except (OSError, ValueError):
        targets = m.HOSTS
    else:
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
    with (m.STATE/'lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        publish(int(time.time()))


if __name__ == '__main__':
    if sys.argv[1:] != ['tick']:
        sys.exit('usage: releaser.py tick')
    def terminate(signum, frame):
        raise SystemExit(128 + signum)
    signal.signal(signal.SIGTERM, terminate)
    os.umask(0o077)
    tick()
