"""Rotate local tool checks. Interruption costs one turn per outstanding probe."""
from pathlib import Path
import shutil


def rotate(queue, resources, probe, now, limit=5):
    order = [i for i in queue.get('order', []) if i in resources]
    order.extend(i for i in resources if i not in order)
    state = queue.setdefault('resources', {})
    done = 0
    alerts = []
    for _ in range(len(order)):
        item = order.pop(0)
        order.append(item)
        entry = state.setdefault(item, {})
        if entry.get('due', 0) > now:
            continue
        result = probe(item)
        if result == 'deferred':
            since = entry.setdefault('since', now)
            if now - since >= 86400 and not entry.get('alerted'):
                alerts.append([item, 'deferred'])
                entry['alerted'] = True
            continue
        if entry.pop('alerted', False):
            alerts.append([item, 'recovered'])
        entry.pop('since', None)
        entry.update(status=result, checked=now, due=now+86400)
        done += 1
        if done == limit:
            break
    queue['order'] = order
    return alerts


def probe(name):
    exe = shutil.which(name)
    if not exe:
        return 'absent'
    try:
        stat = Path(exe).stat()
        return dict(size=stat.st_size, mtime=stat.st_mtime_ns)
    except OSError:
        return 'deferred'


def tick(queue, now):
    return rotate(queue, ['codex','claude','gemini','agy','antigravity','opencode',
                          'devin','hermes','copilot','omp','playwright','bun'], probe, now)
