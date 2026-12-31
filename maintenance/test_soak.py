import unittest
from datetime import datetime, timedelta, timezone

if __package__:
    from .soak import decide
else:
    from soak import decide


def at(hours):
    return datetime(2026, 11, 19, tzinfo=timezone.utc) + timedelta(hours=hours)


def job(hours, harness='regular', outcome='ok'):
    return dict(event='job_end', ts=at(hours).isoformat(), harness=harness, outcome=outcome)


def incident(hours, severity='high', kind='other', source='agent', build='this'):
    return dict(event='incident', ts=at(hours).isoformat(), id=str(hours),
                fanout_build=build, severity=severity, kind=kind, source=source)


class SoakTest(unittest.TestCase):
    def check(self, now, jobs, kind, *, clock=None, ok=None, crash_build=None,
              resolved=False, high_at=None, failed_harness=0, failed_at=23,
              outcome='worker_error', extra=(), doctor_new=(), previous=0):
        candidate = dict(build='this', started=at(0), clock=at(previous))
        if ok is None:
            ok = jobs
        events = [job(i + 1, outcome='ok' if i < ok else 'timeout') for i in range(jobs)]
        events.extend(extra)
        if crash_build:
            events.append(incident(12, source='fanout', build=crash_build))
            if resolved:
                events.append(dict(event='incident_resolved', ts=at(13).isoformat(), incident='12'))
        if high_at is not None:
            events.append(incident(high_at))
        if failed_harness:
            events.append(job(-1, 'failed'))
            events.extend(job(failed_at - i, 'failed', outcome) for i in range(failed_harness))

        result = decide(candidate, events, at(now), list(doctor_new))
        self.assertEqual(result.kind, kind, result)
        if clock is not None:
            self.assertEqual(result.clock, at(clock))
        return result

    def test_boundaries(self):
        self.check(now=23.9, jobs=10, kind='wait')
        self.check(now=24, jobs=9, kind='wait')
        self.check(now=24, jobs=10, kind='promote')
        self.check(now=71.9, jobs=1, kind='wait')
        self.check(now=72, jobs=1, kind='promote')
        self.check(now=72, jobs=0, kind='wait')

    def test_only_this_build_counts(self):
        self.check(now=24, jobs=10, crash_build='other', kind='promote')
        self.check(now=24, jobs=10, crash_build='this', kind='hold')
        self.check(now=24, jobs=10, crash_build='this', resolved=True, kind='promote')

    def test_restart_then_cap(self):
        self.check(now=24, jobs=10, high_at=20, kind='wait', clock=20)
        self.check(now=44, jobs=10, high_at=20, kind='promote')
        self.check(now=168, jobs=10, high_at=150, kind='hold')

    def test_publisher_was_off(self):
        self.check(now=216, jobs=2, ok=0, kind='wait')

    def test_provider_outage_never_holds_alone(self):
        self.check(now=24, jobs=10, failed_harness=3, failed_at=23, kind='wait', clock=23)
        self.check(now=24, jobs=10, failed_harness=2, failed_at=23, kind='promote')
        self.check(now=24, jobs=10, failed_harness=3, outcome='quota_exhausted', kind='promote')

    def test_fanout_crash_even_low_severity(self):
        result = self.check(24, 10, 'hold', extra=[incident(4, 'low', source='fanout')])
        self.assertEqual(result.incidents, ['4'])

    def test_new_doctor_failure(self):
        result = self.check(1, 0, 'hold', doctor_new=['catalog'])
        self.assertIn('catalog', result.reason)

    def test_medium_restart_kinds(self):
        for kind in ('tooling', 'dispatch', 'cost'):
            self.check(24, 10, 'wait', clock=15, extra=[incident(15, 'medium', kind)])
        self.check(24, 10, 'promote', extra=[incident(15, 'medium'), incident(16, 'low', 'cost')])

    def test_harness_needs_recent_success_and_no_success_during_soak(self):
        failures = [job(i, 'failed', 'timeout') for i in (8, 23, 9)]
        self.check(24, 10, 'promote', extra=failures + [job(-169, 'failed')])
        self.check(24, 10, 'wait', clock=23, extra=failures + [job(-168, 'failed')])
        self.check(24, 10, 'promote', extra=failures + [job(-1, 'failed'), job(2, 'failed')])

    def test_provider_results_count_only_toward_finished_jobs(self):
        for outcome in ('rate_limited', 'quota_exhausted', 'credits_exhausted', 'auth_error'):
            self.check(168, 7, 'promote', failed_harness=3, failed_at=167, outcome=outcome)

    def test_seven_day_cap_uses_saved_clock(self):
        self.check(167.9, 10, 'wait', previous=150, high_at=20, clock=150)
        self.check(168, 10, 'hold', previous=150)
        self.check(168, 10, 'promote', previous=144)

    def test_ten_finished_since_start(self):
        self.check(24, 9, 'wait', extra=[job(-1), job(25), dict(event='job_start', ts=at(1).isoformat())])
        self.check(24, 10, 'promote', ok=0)

    def test_low_volume_needs_success_and_clean_clock(self):
        self.check(72, 1, 'wait', ok=0, extra=[job(-1)])
        self.check(72, 1, 'wait', high_at=49)
        self.check(72, 1, 'promote', high_at=48)
