# Automatic release and docs sync

A merge to `main` reaches every machine without a second approval. The publishing workstation runs each build first. It promotes the build only after a clean soak. Agent instructions and docs follow a shorter path of their own.

Contents

1.  [Goals](#goals)
1.  [Trust and storage](#trust-and-storage)
1.  [Release path](#release-path)
1.  [Soak rules](#soak-rules)
1.  [Docs path](#docs-path)
1.  [Failures and notices](#failures-and-notices)
1.  [Out of scope](#out-of-scope)

## Goals

- Merging a pull request is the only routine manual step.
- Every device gets the exact bundle that soaked. Nothing is rebuilt after the soak.
- A bad build never reaches a second device automatically. A device that fails its own check returns to its old build.
- No cloud service. The job ledger, crash records and signing key are all on the publisher, so the publisher decides.

## Trust and storage

The publisher is the device labelled `wsl2`. It alone holds the signing key at `~/.config/agent-ops/maintenance/publisher`.

| Item                               | Where it lives                                       | Signature namespace    |
| ---------------------------------- | ---------------------------------------------------- | ---------------------- |
| `policy.json`                      | Private policy repository                            | `agent-ops`            |
| `release.json`                     | Private policy repository                            | `agent-ops-release`    |
| `docs.json` and the files it lists | Private policy repository, files under `files/`      | `agent-ops-docs`       |
| `agent-ops-<build>.tar.gz`         | Release asset `r<revision>` on the public repository | Hash in `release.json` |

Separate namespaces stop one signed file from being served as another. Each file has its own `revision`. A receiver rejects a lower revision, and rejects changed content under the same revision.

Agent instructions and docs never enter the public repository.

## Release path

1.  Every 30 minutes the publisher fetches `main` into its own clone. A commit counts only if it changes `fanout/` or `maintenance/` since the last public build.
1.  It runs the full test suite in four parallel parts. A test file that fails runs once more alone. A second failure holds the release.
1.  It runs `fanout/install/verify.sh` in sandbox mode, which uses fake workers and spends nothing.
1.  It builds one bundle, records the failing `fanout doctor` checks as a baseline, waits until no fanout job is running, and installs the bundle on itself.
1.  The soak runs under the rules below.
1.  It uploads the bundle, then signs and pushes `release.json`. Each step can be repeated after a crash.
1.  Each receiver verifies the signature, downloads the bundle, checks size and SHA-256, waits for idle fanout, installs, and checks itself.

A receiver installs only the parts it already has. A device without fanout gets the maintenance part only.

CI and the release gate run `test_rehearsal.py` with the maintenance tests. In under 40 seconds it builds two bundles, signs policy and release files in a local repository and runs the installed `agent-ops upkeep` twice in a temporary home. Build one installs build two, then build two installs build three. Only systemctl, loginctl and the asset download are stubbed.

Activation points `~/.local/lib/agent-ops/previous` at the previous maintenance directory. Cleanup preserves that directory independently of fanout pruning. The `probation` entry in `builds.json` names the new `build` and its `previous` maintenance build. Only a complete upkeep by the new build ends probation. The maintain unit's `OnFailure=` runs the previous build's `maintain.py recover-build` under the maintenance lock. It does nothing outside probation. It first fetches the policy itself: if the previous build cannot do that either, the failure is an outage and does not count. On the third failure it restores both parts from the saved rollback data and records `rolled back` with reason `upkeep failed`.

Merges during a soak wait. A commit newer than a held release replaces it at once.

## Soak rules

At the end of an upkeep that completed every step without an exception, maintenance writes the completion time and its own directory name to `upkeep.json` as `time` and `build`. A timer run with nothing due proves nothing and does not count. An outage does not count either way. An expected hold, such as a local edit, still proves the build. A run that switches the launcher still credits the build that ran it.

Both promotion rules below require the candidate's own upkeep after `started` and within the last 3 hours. Without it, the soak waits with reason `maintenance has not completed`. After 30 hours of waiting for upkeep, the publisher holds and rolls back with that reason. A gap of more than two hours between soak checks, such as a publisher that was off or paused, does not count. A doctor timeout delays the decision until the next tick. Two consecutive timeouts count as a new failure named `doctor`.

The publisher checks both the fanout and maintenance links. It keeps a hand install of either part. After rollback it checks both links again. If a hand install left either candidate part live, the hold and notice say `hand install kept, candidate still live`.

An incident counts only if its `fanout_build` equals the candidate's build ID and it is unresolved.

| Signal during the soak                                                                                 | Result                                          |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| Open crash with `source=fanout`, regardless of date                                                    | Hold, reinstall the last public build           |
| `fanout doctor` check fails that passed at baseline                                                    | Hold, reinstall the last public build           |
| Other incident: `high`, or `medium` with kind `tooling`, `dispatch` or `cost`                          | Restart the 24 h clock from the incident        |
| Harness with 3 or more finished jobs and none `ok`, that had an `ok` job in the 7 days before the soak | Restart the 24 h clock from its last failed job |
| 7 days since the start and the clock is still less than 24 h old                                       | Hold, reinstall the last public build           |
| 24 h clean, 10 jobs since start (every finished attempt), one `ok` with `caller` other than `upkeep`   | Promote                                         |
| 24 h on the clock, 72 h since the start, and at least one `ok` job                                     | Promote                                         |

Jobs that end `rate_limited`, `quota_exhausted`, `credits_exhausted` or `auth_error` do not count towards the harness rule. Provider results never hold a release by themselves, because provider outages are common and say nothing about the build.

A missing login is a setup message. It is not a crash and records no incident.

A replay over the ledger from 19 November to 24 December 2026, with 141 start times, promoted 97% without help. The median was 38 h, the 90th percentile 68 h and the longest 93 h. The replay cannot cover failed tests or doctor checks.

## Docs path

The publisher owns these files. Other devices receive them.

- `~/.agents/AGENTS.md` and `~/.agents/docs/*.md`
- `~/.claude/CLAUDE.md` and `~/.claude/RTK.md`
- Skills named in `~/.config/agent-ops/maintenance/doc-skills`, one per line

Rules:

- Publish automatically once every changed file has been still for 30 minutes.
- Hold instead if gitleaks finds a secret or is missing, a local link is broken, a file is empty or over 200 KB, or more than 3 files disappear at once.
- Replace the publisher's home directory with `@HOME@` in stored files. Each receiver writes its own home directory.
- A receiver appends its own `~/.config/agent-ops/maintenance/local.md`, if present, to `AGENTS.md` and `CLAUDE.md`. Machine-specific notes live there and are never published.
- A device takes part only after one `agent-ops adopt-docs`, which backs up the current files first.
- After that, a managed file edited on the device stops the whole docs update and is reported. Nothing is overwritten. Files that the manifest does not list are never touched.

## Failures and notices

On a receiver, a missing policy repository `release.json` means `none`. A missing or invalid signature on an existing manifest means `held` with reason `bad signature`. Damaged release state reports `held` and names the file.

The receiver's local `release.json` keeps `retry_since` in integer seconds from the first `retry` or `waiting` for a revision until the revision or state leaves that retry period. SIGTERM during activation counts as one try. `agent-ops devices` shows reasons for every release state except `installed`, where it shows only unit edits. `sync --all` allows 600 seconds per SSH device.

Maintenance runs `timer.sh --refresh` under the maintenance lock. Exit code 3 sets the release reason in health to `unit has local edits` and preserves the release state.

- Holds and failed devices appear as `RELEASE`, `DOCS` and `DEVICE` lines at the start of the next Claude Code session on the publisher.
- To clear a held release, merge a fix, or run `fanout incident resolve` on the incident that caused it. Resolving reinstalls the candidate and restarts the clock.
- `agent-ops release revert` signs the previous public bundle under a new revision. Devices then move back on their normal timer.
- `systemctl --user stop agent-ops-release.timer` pauses new releases.
- Policy, docs and release run separately on a receiver. A failure in one does not block the others.

## Out of scope

- Installing third-party skills on other devices. Their content is not signed. `agent-ops devices` reports the names that are missing.
- `settings.json`, credentials, MCP servers, hooks and proxy routes.
- Promotion while the publisher is off.
