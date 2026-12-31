"""Decide whether a candidate has soaked long enough on the publisher."""

from datetime import datetime, timedelta
from typing import NamedTuple


class Decision(NamedTuple):
    kind: str
    reason: str
    clock: datetime
    incidents: list[str]


PROVIDER_RESULTS = {'rate_limited', 'quota_exhausted', 'credits_exhausted', 'auth_error'}
WEEK = timedelta(days=7)


def _time(value):
    return value if isinstance(value, datetime) else datetime.fromisoformat(value)


def decide(candidate: dict, events: list[dict], now: datetime, doctor_new: list[str]) -> Decision:
    started = _time(candidate['started'])
    clock = _time(candidate['clock'])
    resolved = set()
    incidents = []
    recent_ok = set()
    soak_ok = set()
    failures = {}
    finished = 0

    for event in events:
        name = event.get('event')
        if name not in ('job_end', 'incident', 'incident_resolved'):
            continue
        ts = _time(event['ts'])
        if ts > now:
            continue
        if ts < started:
            if name == 'job_end' and ts >= started - WEEK and event['outcome'] == 'ok':
                recent_ok.add(event['harness'])
            continue
        if name == 'incident_resolved':
            resolved.add(event['incident'])
        elif name == 'incident':
            if event.get('fanout_build') == candidate['build']:
                incidents.append((ts, event))
        else:
            finished += 1
            harness = event['harness']
            if event['outcome'] == 'ok':
                soak_ok.add(harness)
            elif event['outcome'] not in PROVIDER_RESULTS:
                failures.setdefault(harness, []).append(ts)

    crashes = []
    restarts = []
    for ts, event in incidents:
        if event['id'] in resolved:
            continue
        if event.get('source') == 'fanout':
            crashes.append(event['id'])
        elif event.get('severity') == 'high' or (
            event.get('severity') == 'medium' and event.get('kind') in ('tooling', 'dispatch', 'cost')
        ):
            clock = max(clock, ts)
            restarts.append(event['id'])

    if crashes:
        return Decision('hold', 'fanout crash', clock, crashes)
    if doctor_new:
        return Decision('hold', 'new doctor failures: ' + ', '.join(doctor_new), clock, [])

    for harness, times in failures.items():
        if len(times) >= 3 and harness in recent_ok and harness not in soak_ok:
            clock = max(clock, max(times))

    if now - clock < timedelta(hours=24):
        if now - started >= WEEK:
            return Decision('hold', 'no clean 24 hours after 7 days', clock, restarts)
        return Decision('wait', 'waiting for 24 clean hours', clock, restarts)
    if finished >= 10:
        return Decision('promote', '10 finished jobs', clock, [])
    if now - started >= timedelta(hours=72) and soak_ok:
        return Decision('promote', '72 hours with a successful job', clock, [])
    return Decision('wait', 'waiting for more jobs', clock, [])
