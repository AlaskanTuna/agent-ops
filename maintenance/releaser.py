"""Publish docs and refresh the publisher's session notices."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import docs_publish
import maintain as m
from files import atomic


def device_notices(output):
    notices = []
    for line in output.splitlines():
        for device, health in json.loads(line).items():
            if health.get('state') == 'unreachable':
                continue
            problems = []
            if health.get('state') in ('held', 'failed'):
                problems.append(health.get('error') or health['state'])
            docs = health.get('docs', {})
            if docs.get('state') in ('held', 'failed'):
                reason = ', '.join(docs.get('conflicts', [])) or docs.get('error') or docs['state']
                problems.append('docs ' + reason)
            if docs.get('harness_error'):
                problems.append('harness error ' + str(docs.get('harness_detail', '')).strip())
            if problems:
                notices.append(device + ': ' + ', '.join(problems))
    return notices


def publish(now):
    release = m.STATE.parent/'release'
    release.mkdir(exist_ok=True)
    path = release/'notice.json'
    try:
        notice = json.loads(path.read_bytes())
    except (OSError, ValueError):
        notice = {}
    result = docs_publish.tick(m.HOME, m.CFG, m.STATE, now)
    docs = 'held: ' + result['reason'] if result['state'] == 'held' else ''
    devices = notice.get('devices', [])
    last = m.read('devices-checked')
    if not last or now >= last + 3600:
        m.save('devices-checked', now)
        try:
            response = subprocess.run([m.HOME/'.local/bin/agent-ops', 'devices', '--json'],
                                      capture_output=True, text=True, timeout=30)
            devices = device_notices(response.stdout)
        except (OSError, subprocess.TimeoutExpired, ValueError):
            pass
    atomic(path, json.dumps(dict(release=notice.get('release', ''), docs=docs, devices=devices)).encode())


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
    os.umask(0o077)
    tick()
