# Automatic release and docs sync implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A merge to `main` soaks on the publisher and then reaches every device by itself, and agent docs sync through the private repository.

**Architecture:** Small Python modules join the existing signed receiver in `maintenance/`. A new publisher timer builds, soaks, signs and uploads. Receivers keep their current timer and gain two independent steps, docs and release. Decision logic is a pure function over ledger events.

**Tech Stack:** Python 3.11+ standard library at `/usr/bin/python3`, Bash, systemd user units, OpenSSH signatures, `gh`, gitleaks, Bun for fanout.

**Spec:** [Automatic release and docs sync](/docs/superpowers/specs/2027-01-01-automatic-release-design.md)

Contents

1.  [Global constraints](#global-constraints)
1.  [Review focus](#review-focus)
1.  [File map](#file-map)
1.  [Phase A: foundation](#phase-a-foundation)
1.  [Phase B: docs sync](#phase-b-docs-sync)
1.  [Phase C: automatic release](#phase-c-automatic-release)

## Global constraints

- No new runtime dependency. Python uses the standard library only.
- This repository is public. No absolute home path, email, hostname, key or private doc text in any tracked file. `fanout/tests/hygiene.test.ts` enforces part of this.
- `main` accepts pull requests only. Work on a branch. One pull request per phase.
- Commit headers have at most 50 characters and pass `bunx commitlint`.
- Never overwrite a file whose hash is neither the last installed nor the new one.
- Every step that changes a machine takes the existing `flock`, writes state atomically with `maintain.atomic`, and can run again after a crash.
- Values: soak 24 h, 10 jobs, quiet route 72 h, cap 7 days, harness rule 3 jobs and 7 days, docs quiet time 30 min, doc file limit 200 KB, at most 3 removals, bundle limit 20 MB.
- Python tests run from `maintenance/` with `/usr/bin/python3 -B -m unittest discover`. Fanout tests drive the CLI with the fake adapter.

## Review focus

1.  The publisher was off for days in the middle of a soak. On return the release waits for jobs and is not held by the 7-day cap. (Task 6)
1.  A crash or power loss between the asset upload and the push of `release.json`. The next tick finishes the same revision and does not create another. (Task 8)
1.  A receiver has fanout jobs running for hours. The install waits and the running jobs keep their files. (Task 7)
1.  A doc is edited on a receiver at the same time as on the publisher. Neither edit is lost, and the notice names the file. (Task 3)
1.  A signed `docs.json` is copied over `release.json`, or an old signed file is served again. Both are rejected. (Task 2)

## File map

| File                                            | Responsibility                                              |
| ----------------------------------------------- | ----------------------------------------------------------- |
| `maintenance/signed.py` (new)                   | Fetch the private repository, verify and read signed files  |
| `maintenance/docs_sync.py` (new)                | Receiver: compare, adopt and apply docs                     |
| `maintenance/docs_publish.py` (new)             | Publisher: collect, check, sign and push docs               |
| `maintenance/soak.py` (new)                     | Pure soak decision                                          |
| `maintenance/release_install.py` (new)          | Install a bundle, self-check, roll back. Used by both roles |
| `maintenance/releaser.py` (new)                 | Publisher tick: candidate, soak, promote, hold, revert      |
| `maintenance/install/bundle.sh` (new)           | Build one archive from a clean checkout                     |
| `maintenance/systemd/agent-ops-release.*` (new) | Publisher timer, every 30 min                               |
| `maintenance/maintain.py`                       | Call docs and release steps, new commands, device output    |
| `maintenance/install/release.sh`, `publish.sh`  | Ship every module, pull before publishing a policy          |
| `fanout/src/cli.ts`, `run.ts`, `status.ts`      | Setup errors, steady durations, notice lines                |

## Phase A: foundation

### Task 1: Make the test suite fit to be a gate

**Files:**

- Modify: `fanout/tests/helpers/sandbox.ts:100-102`, `fanout/src/cli.ts:75-95`, `fanout/src/run.ts:695,809,833,891`
- Test: `fanout/tests/terminal.test.ts`, `fanout/tests/incident.test.ts`

**Interfaces:**

- Produces: a suite that passes inside and outside an agent session. A `SkipCandidate` that reaches `main()` prints its message, exits 1 and records no incident.

- [ ] **Step 1: Write the failing test** in `incident.test.ts`, named `a missing login is a setup message, not a crash`. Run the `claude` harness pinned, with the real adapter and no token on file. Reproduce the ledger incident titled `fanout crashed: claude: no CLAUDE_OAUTH_TOKEN` first with `fanout incident show`, and use its argv.

```ts
expect(r.code).toBe(1)
expect(r.stderr).toContain('no CLAUDE_OAUTH_TOKEN on file')
expect(sb.ledger().filter((e) => e.event === 'incident')).toEqual([])
```

- [ ] **Step 2: Run both failing tests.** `CLAUDECODE=1 bun test fanout/tests/terminal.test.ts fanout/tests/incident.test.ts`. Expected: 2 fail.
- [ ] **Step 3: Implement.** In `main().catch`, handle `SkipCandidate` before the incident code. In the sandbox, delete every variable that `detectHarness` in `caller.ts` reads from the inherited environment. Import that list from `caller.ts`, do not copy it. Measure `duration_s` with `performance.now()` unless `FANOUT_NOW` is set or `FANOUT_NO_SLEEP=1` moved the virtual clock. The wall clock can step back on WSL.
- [ ] **Step 4: Run the full suite** in four parallel parts, once with `CLAUDECODE=1` and once without. Expected: 0 fail both times. Run `process.test.ts` five more times beside a full run. Expected: 0 fail.
- [ ] **Step 5: Commit** `test(fanout): make the suite safe as a gate`

### Task 2: Signed file reader

**Files:**

- Create: `maintenance/signed.py`, `maintenance/test_signed.py`
- Modify: `maintenance/maintain.py` `fetch()`, `maintenance/install/release.sh` file list

**Interfaces:**

- Produces:
  - `class Repo(state: Path, cfg: Path)` with `fetch() -> None`, `blob(name: str, limit: int = 262144) -> bytes`
  - `Repo.verified(name: str, namespace: str) -> tuple[dict, str]` returns the parsed object and the SHA-256 of its bytes
  - `accept(new: dict, sha: str, active: dict) -> bool` returns `False` when current, `True` when newer, raises `ValueError('stale revision')` otherwise
  - `sign(path: Path, namespace: str, key: Path) -> None` writes `<path>.sig`

- [ ] **Step 1: Write failing tests** with a throwaway key, reusing the fixture style of `test_signed_fetch_with_forged_commit`:

```python
def test_wrong_namespace_is_rejected(self):      # docs.json served as release.json
    with self.assertRaises(subprocess.CalledProcessError):
        self.repo.verified('release.json', 'agent-ops-release')

def test_revision_rules(self):
    active = {'revision': 4, 'sha': 'a'}
    self.assertFalse(accept({'revision': 4}, 'a', active))
    self.assertTrue(accept({'revision': 5}, 'b', active))
    for revision, sha in ((3, 'c'), (4, 'b')):
        with self.assertRaisesRegex(ValueError, 'stale revision'):
            accept({'revision': revision}, sha, active)

def test_oversize_blob_is_rejected(self):
    with self.assertRaisesRegex(ValueError, 'oversize'):
        self.repo.blob('policy.json', limit=4)
```

- [ ] **Step 2: Run them.** Expected: FAIL with `No module named 'signed'`.
- [ ] **Step 3: Implement** by moving the body of `maintain.fetch()`. Keep its environment and SSH options unchanged. `maintain.fetch()` calls `Repo` and keeps its own schema and device checks. Change `release.sh` to ship every `*.py` except `test_*.py`.
- [ ] **Step 4: Run all maintenance tests.** Expected: PASS, with the existing tests unedited.
- [ ] **Step 5: Commit** `refactor: share signed file checks`

## Phase B: docs sync

### Task 3: Docs receiver

**Files:**

- Create: `maintenance/docs_sync.py`, `maintenance/test_docs_sync.py`

**Interfaces:**

- Consumes: `Repo`, `accept`, `maintain.atomic`
- Produces:
  - Manifest `docs.json`: `{"schema": 1, "revision": int, "files": {"agents/AGENTS.md": {"sha256": hex, "mode": 420}}, "third_party": [str]}`. Stored bytes are at `files/<key>`.
  - `target(key: str, home: Path) -> Path` maps `agents/` to `~/.agents/` and `claude/` to `~/.claude/`. It raises `ValueError('unsafe path')` for anything outside the spec's list, for `..`, and for a symlink in the path.
  - `render(key: str, data: bytes, home: Path, local: bytes) -> bytes`
  - `sync(repo: Repo, home: Path, state: Path, cfg: Path, adopt: bool = False, dry: bool = False) -> dict` with `state` in `not adopted`, `current`, `applied`, `adopted`, `held`, `preview`, plus `revision`, `changes`, `conflicts`, `missing_skills`

- [ ] **Step 1: Write failing tests:**

```python
def test_nothing_is_written_before_adopt(self):
    self.assertEqual(self.sync()['state'], 'not adopted')
    self.assertEqual(self.agents.read_text(), 'old\n')

def test_adopt_backs_up_and_renders_home_and_local(self):
    self.assertEqual(self.sync(adopt=True)['state'], 'adopted')
    self.assertEqual(self.agents.read_text(), f'see {self.home}/.agents/docs\n\nlocal note\n')
    self.assertEqual(next(self.home.glob('.agents/backups/docs-*/agents/AGENTS.md')).read_text(), 'old\n')

def test_one_local_edit_stops_the_whole_update(self):
    self.sync(adopt=True); self.edit('agents/docs/a.md', 'mine'); self.release(2, both_changed=True)
    result = self.sync()
    self.assertEqual((result['state'], result['conflicts']), ('held', ['agents/docs/a.md']))
    self.assertEqual(self.read('agents/docs/b.md'), 'b1')

def test_removed_file_goes_only_if_unedited(self): ...   # unedited: gone and in backup. Edited: held.
def test_unlisted_file_is_never_touched(self): ...       # docs/extra/README.md has the same bytes after adopt and sync
def test_unsafe_targets(self):
    for key in ('agents/../x', 'agents/bin/x', 'claude/settings.json', '/etc/x', 'agents/docs/x.sh'):
        with self.assertRaisesRegex(ValueError, 'unsafe path'):
            target(key, self.home)
def test_bad_blob_hash_writes_nothing(self): ...         # raises ValueError('hash mismatch'), no file changed
```

- [ ] **Step 2: Run them.** Expected: FAIL with `No module named 'docs_sync'`.
- [ ] **Step 3: Implement.** Read and check every blob first, then compare every target, then write. Record rendered hashes in `docs-active.json`. Back up to `~/.agents/backups/docs-<revision>-<time>/`. Run `~/.agents/bin/sync-harnesses.sh` afterwards if it is executable. The publisher returns `current` without writing, because its files are the source.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: receive signed docs on each device`

### Task 4: Docs publisher

**Files:**

- Create: `maintenance/docs_publish.py`, `maintenance/test_docs_publish.py`
- Modify: `maintenance/install/publish.sh` (add `git pull --ff-only` before its checks)

**Interfaces:**

- Consumes: `signed.sign`, the manifest from Task 3
- Produces:
  - `collect(home: Path, skills: list[str]) -> dict[str, bytes]` with `@HOME@` applied
  - `check(files: dict[str, bytes], previous: dict, home: Path) -> str | None` returns the first problem in plain words, or `None`
  - `tick(home: Path, cfg: Path, state: Path, now: float) -> dict` with `state` in `current`, `waiting`, `published`, `held`, and a `reason` that names the file but never prints a secret
  - `push(clone: Path, paths: list[str], message: str) -> None`, used again in Task 8

- [ ] **Step 1: Write failing tests.** Use a local bare repository as the remote. Assert these results for `tick`:

```python
CASES = [                      # change, age in seconds, state, reason contains
    ('edit a doc',          1799, 'waiting',   ''),
    ('edit a doc',          1800, 'published', ''),
    ('no change',           9999, 'current',   ''),
    ('add a fake key',      1800, 'held',      'secret in agents/docs/a.md'),
    ('gitleaks missing',    1800, 'held',      'gitleaks'),
    ('link to missing.md',  1800, 'held',      'broken link in agents/docs/a.md'),
    ('empty a doc',         1800, 'held',      'empty'),
    ('201 KB doc',          1800, 'held',      'too large'),
    ('remove 4 docs',       1800, 'held',      '4 files removed'),
    ('doc says @HOME@',     1800, 'held',      '@HOME@'),
]
```

Also assert that `*.bak*` files are not collected, that no stored byte contains the publisher's home path, and that a rejected push leaves `revision` unchanged for the next tick.

- [ ] **Step 2: Run them.** Expected: FAIL with `No module named 'docs_publish'`.
- [ ] **Step 3: Implement.** Use a clone in the state directory, never the operator's checkout. Build the fake key inside the test from parts, so the hygiene test stays green. `third_party` lists the names in `~/.agents/.skill-lock.json`.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: publish docs from the workstation`

### Task 5: Wire docs in and roll them out

**Files:**

- Create: `maintenance/releaser.py` (docs tick and notices only), `maintenance/systemd/agent-ops-release.service`, `maintenance/systemd/agent-ops-release.timer`
- Modify: `maintenance/maintain.py`, `maintenance/install/timer.sh`, `maintenance/README.md`, `fanout/src/status.ts`
- Test: `maintenance/test_maintain.py`, `fanout/tests/incident.test.ts`

**Interfaces:**

- Consumes: `docs_sync.sync`, `docs_publish.tick`
- Produces:
  - `agent-ops adopt-docs [--dry-run]`
  - `health['docs']`, shown by `agent-ops devices` as `docs <revision> <state>`
  - `~/.local/state/agent-ops/release/notice.json`: `{"release": str, "docs": str, "devices": [str]}`, with empty values when all is well
  - `fanout status --brief` prints `RELEASE <text>`, `DOCS <text>` and `DEVICE <text>` from that file
  - `releaser.py tick`, which exits 0 and does nothing unless the device is `wsl2` and the signing key exists

- [ ] **Step 1: Write failing tests.** A docs exception leaves the policy result `applied`, and the reverse. `status --brief` with `{"docs": "held: secret in agents/docs/a.md"}` prints `DOCS held: secret in agents/docs/a.md`. A missing or damaged notice file prints nothing and exits 0.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** The service sets `TimeoutStartSec=20min`. `timer.sh` installs the release timer only on the publisher.
- [ ] **Step 4: Run both suites and commit** `feat: sync docs on the existing timer`
- [ ] **Step 5: Open the phase A and B pull request.** Merge after the operator agrees.
- [ ] **Step 6: Merge device differences by hand.** Compare each receiver's `AGENTS.md`, `CLAUDE.md` and `docs/` with the publisher's. Move machine-specific text to that device's `local.md`. Show the operator every line that would otherwise be lost, and get a yes.
- [ ] **Step 7: Install on each device, then adopt.** Run `agent-ops adopt-docs --dry-run`, read the list, then run it without `--dry-run`.
- [ ] **Step 8: Prove it.** Add one line to a doc on the publisher. Within 2.5 h `agent-ops devices` shows the same docs revision on every online device, and the line is there. Edit a doc on a receiver and confirm the hold and the `DEVICE` notice. Undo both.

## Phase C: automatic release

### Task 6: Soak decision

**Files:**

- Create: `maintenance/soak.py`, `maintenance/test_soak.py`

**Interfaces:**

- Produces: `decide(candidate: dict, events: list[dict], now: datetime, doctor_new: list[str]) -> Decision`, where `candidate` has `build`, `started` and `clock`, and `Decision` is a named tuple `(kind, reason, clock, incidents)` with `kind` in `wait`, `promote`, `hold`. A restart is `wait` with a later `clock`.

- [ ] **Step 1: Write one failing test per row of the spec's soak table,** plus these boundaries. Times are hours after `started`:

```python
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

def test_publisher_was_off(self):          # 9 days later, old clock, too few jobs
    self.check(now=216, jobs=2, ok=0, kind='wait')

def test_provider_outage_never_holds_alone(self):
    self.check(now=24, jobs=10, failed_harness=3, failed_at=23, kind='wait', clock=23)
    self.check(now=24, jobs=10, failed_harness=2, failed_at=23, kind='promote')
    self.check(now=24, jobs=10, failed_harness=3, outcome='quota_exhausted', kind='promote')
```

- [ ] **Step 2: Run them.** Expected: FAIL with `No module named 'soak'`.
- [ ] **Step 3: Implement** with no clock, file or network access inside `decide`.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Replay the real ledger** from a scratch script that is not committed. Treat every past incident as this build, step 30 minutes at a time, start every 6 h. Expected: at least 90% promoted.
- [ ] **Step 6: Commit** `feat: decide when a soaked build is ready`

### Task 7: Bundle, install and roll back

**Files:**

- Create: `maintenance/install/bundle.sh`, `maintenance/release_install.py`, `maintenance/test_release_install.py`
- Modify: `maintenance/maintain.py`

**Interfaces:**

- Consumes: `Repo.verified('release.json', 'agent-ops-release')`, `accept`
- Produces:
  - `bundle.sh <checkout> <outdir>` prints `BUNDLE <build> <path>`. The archive holds `fanout/` from `build.sh` and `maintenance/`.
  - Manifest `release.json`: `{"schema": 1, "revision": int, "build": str, "commit": hex40, "sha256": hex64, "size": int}`
  - `install(archive: Path, build: str, home: Path, state: Path) -> dict` with `state` in `installed`, `waiting` (jobs running), `rolled back`
  - `rollback(home: Path, state: Path) -> str` returns the build that is live again
  - `doctor_failures(home: Path) -> set[str]` returns the names on `FAIL` lines of `fanout doctor`
  - `sync(repo, home, state) -> dict`, which downloads from the public repository's release `r<revision>`

- [ ] **Step 1: Write failing tests** with a small fake bundle whose `install.sh` and `fanout` are stubs:

```python
def test_live_lease_waits(self): ...            # lease with a running pid: 'waiting', current unchanged
def test_dead_lease_does_not_block(self): ...   # lease with an unused pid: 'installed'
def test_new_doctor_failure_rolls_back(self): ...  # old build is current again, state 'rolled back'
def test_old_doctor_failure_is_ignored(self): ...  # FAIL before and after: 'installed'
def test_same_bad_revision_is_not_retried(self): ...  # second sync: no download, still 'rolled back'
def test_device_without_fanout_gets_maintenance_only(self): ...  # 'installed', no fanout directory created
def test_wrong_hash_or_size_installs_nothing(self): ...  # ValueError('hash mismatch'), links unchanged
def test_archive_with_parent_path_or_link_is_rejected(self): ...  # raises, nothing outside the new directory
def test_kill_between_steps_then_retry(self): ...  # stop after each write: next run ends 'installed'
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Extract with `filter='data'` into a new directory, then rename it into place. Before the first install, archive the hand-installed live build, so there is always one to return to. Keep the archives of the live and previous builds in the state directory, because `fanout/install/install.sh` deletes old build directories. Check maintenance with `<new>/maintain.py sync --dry-run --local` before moving its link. Move the maintenance link last.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: install release bundles with rollback`

### Task 8: Publisher tick

**Files:**

- Modify: `maintenance/releaser.py`
- Test: `maintenance/test_releaser.py`

**Interfaces:**

- Consumes: `soak.decide`, `release_install.install`, `release_install.rollback`, `docs_publish.push`, `signed.sign`
- Produces: `releaser.py tick`, `releaser.py revert`, `releaser.py status`, and `candidate.json` with `commit`, `build`, `sha256`, `started`, `clock`, `baseline`, `status` (`testing`, `waiting`, `soaking`, `held`, `public`), `reason`, `incidents`

- [ ] **Step 1: Write failing tests** with a local Git remote, a stub `gh` and a fixed clock:

```python
def test_docs_only_commit_makes_no_release(self): ...           # no candidate.json, gh never called
def test_commit_during_soak_waits_then_becomes_next(self): ...  # r1 has commit 1, then candidate has commit 2
def test_commit_after_hold_replaces_it(self): ...               # next tick: candidate has the new commit
def test_file_that_fails_twice_holds_without_install(self): ... # 'held', reason names the file, current unchanged
def test_file_that_fails_once_continues(self): ...              # 'soaking'
def test_crash_holds_and_restores_last_public(self): ...        # 'held', reason has the incident id, old build live
def test_first_release_falls_back_to_the_manual_build(self): ...  # no public build yet: the build before install is live
def test_resolving_the_incident_restarts_the_soak(self): ...   # same build, new clock
def test_kill_after_upload_finishes_same_revision(self): ...   # one release r1, release.json revision 1
def test_existing_asset_with_other_hash_stops(self): ...        # 'held', release.json not pushed
def test_revert_publishes_previous_bundle_as_next_revision(self): ...  # revision 3 has the sha256 of revision 1
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** The clone lives in the state directory and needs `bun install --frozen-lockfile`. Give tests a clean environment. Upload order: asset, digest check through `gh release view`, `release.json`, push. Write notices for holds and for devices that report `rolled back` or `held`.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: soak and promote builds from main`

### Task 9: Commands, guide and rollout

**Files:**

- Modify: `maintenance/maintain.py`, `maintenance/README.md`, `README.md`, `fanout/README.md`

**Interfaces:**

- Consumes: everything above
- Produces: `agent-ops release [status|revert]` on the publisher, and `build <id> <state>` in `agent-ops devices`

- [ ] **Step 1: Write failing tests** that `release` is refused on any device but the publisher, and that a release error leaves policy and docs results unchanged.
- [ ] **Step 2: Implement, run both suites and commit** `feat: add release commands and guide`
- [ ] **Step 3: Open the phase C pull request.** Merge after the operator agrees.
- [ ] **Step 4: Install by hand once on each device** with `bash install/release.sh`. This is the last manual install.
- [ ] **Step 5: Run three drills on the publisher before the first real release,** each on a branch through a test remote, never on `main`: a failing test, a build that crashes on `fanout status`, and a build that fails `doctor`. Expected each time: held, the last public build is live, and the next session shows the reason.
- [ ] **Step 6: Let the first real release soak and promote by itself.** Expected: `agent-ops devices` shows the same build on every online device that has fanout.
