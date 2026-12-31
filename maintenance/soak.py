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


def _event_time(event):
    try:
        ts = _time(event.get('ts'))
    except (ValueError, TypeError):
        return None
    return ts if ts.tzinfo else None


def maintenance(candidate, upkeep, now):
    stamp = upkeep.get('time', 0)
    if (upkeep.get('build') == candidate['build']
            and _time(candidate['started']).timestamp() < stamp
            and 0 <= now - stamp <= 3*3600):
        return None
    since = candidate.get('missing_since') or now
    # Time without soak checks, such as a publisher that was off or paused, does not count.
    gap = now - candidate.get('checked', now)
    return min(now, since + gap) if gap > 2*3600 else since


def decide(candidate: dict, events: list[dict], now: datetime, doctor_new: list[str]) -> Decision:
    started = _time(candidate['started'])
    saved_clock = clock = _time(candidate['clock'])
    resolved = set()
    incidents = []
    recent_ok = set()
    soak_ok = set()
    failures = {}
    finished = 0
    non_upkeep_ok = False

    for event in events:
        name = event.get('event')
        if name == 'incident':
            if event.get('fanout_build') == candidate['build']:
                incidents.append(event)
            continue
        if name == 'incident_resolved':
            if event.get('incident') and _event_time(event) is not None:
                resolved.add(event['incident'])
            continue
        if name != 'job_end' or not event.get('harness') or not event.get('outcome'):
            continue
        ts = _event_time(event)
        if ts is None or ts > now:
            continue
        harness = event['harness']
        if ts < started:
            if ts >= started - WEEK and event['outcome'] == 'ok':
                recent_ok.add(harness)
            continue
        finished += 1
        if event['outcome'] == 'ok':
            soak_ok.add(harness)
            if event.get('caller') and event['caller'] != 'upkeep':
                non_upkeep_ok = True
        elif event['outcome'] not in PROVIDER_RESULTS:
            failures.setdefault(harness, []).append(ts)

    crashes = []
    restarts = []
    for event in incidents:
        if event.get('id') in resolved:
            continue
        if event.get('source') == 'fanout':
            crashes.append(event.get('id', 'unknown'))
        elif event.get('severity') == 'high' or (
            event.get('severity') == 'medium' and event.get('kind') in ('tooling', 'dispatch', 'cost')
        ):
            ts = _event_time(event) or now
            if ts >= saved_clock:
                clock = max(clock, min(ts, now))
                restarts.append(event.get('id', 'unknown'))

    if crashes:
        return Decision('hold', 'fanout crash', clock, crashes)
    if doctor_new:
        return Decision('hold', 'new doctor failures: ' + ', '.join(doctor_new), clock, [])

    restarting = []
    for harness, times in failures.items():
        if len(times) >= 3 and harness in recent_ok and harness not in soak_ok:
            latest = max(times)
            if latest >= saved_clock:
                clock = max(clock, latest)
                restarting.append(harness)

    if candidate.get('now') and clock == started and not restarts:
        # An operator skipped the wait. The crash, doctor and maintenance checks still apply.
        if non_upkeep_ok:
            return Decision('promote', 'soak skipped by operator', clock, [])
        return Decision('wait', 'waiting for a successful job', clock, [])
    if now - clock < timedelta(hours=24):
        detail = ' after failures on ' + ', '.join(restarting) if restarting else ''
        if now - started >= WEEK:
            return Decision('hold', 'no clean 24 hours after 7 days' + detail, clock, restarts)
        return Decision('wait', 'waiting for 24 clean hours' + detail, clock, restarts)
    if finished >= 10 and non_upkeep_ok:
        return Decision('promote', '10 finished jobs', clock, [])
    if now - started >= timedelta(hours=72) and soak_ok:
        return Decision('promote', '72 hours with a successful job', clock, [])
    return Decision('wait', 'waiting for more jobs', clock, [])
