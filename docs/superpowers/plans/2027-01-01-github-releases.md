# agent-ops releases from GitHub: phase 3 plan

Spec: [product direction](../specs/2027-01-01-product-direction-design.md), phase 3. Herdr Chibi already releases this way.

**Done when:** a merge to `main` reaches every device without the laptop publisher. A changed file is rejected. A broken version rolls back by itself, even when the new program cannot start.

## What exists on the devices

| Device | Fanout            | Python maintenance                           |
| ------ | ----------------- | -------------------------------------------- |
| wsl2   | JavaScript bundle | Settings, docs, catalog, publisher, releases |
| dev1   | JavaScript bundle | Settings, docs, releases                     |
| dev2   | None              | Settings, docs, releases                     |

Commands, Claude Code hooks and the upkeep unit go through `~/.local/lib/agent-ops/fanout/current`. Skill links point at a version folder. The download from phase 2 has the same layout as a bundle.

The old tools can still change that link: the receiver, its recovery service (which runs the **previous** Python build), the publisher, and the bundle's own `install.sh`, which also deletes older bundles. So the new version lives in its own folder, and only the new updater writes there:

```
~/.local/lib/agent-ops/app/
  versions/<version>/   one download each
  active, previous      links into versions/
  skill/                a real folder, refreshed on each switch, so links to it stay valid
  update.sh             recovery, outside the versions
  state.json            pending switch, highest version accepted, failed versions
  lock                  one lock for install, update, recovery and rollback
```

Moving a device changes `fanout/current` once, to `app/active`. Going back changes it once more.

Docs, settings and catalog stay on the Python until phases 5 and 6.

## Tasks

### 1. Off switch in the Python, shipped first

One file, `~/.config/agent-ops/maintenance/releases-off`. When it exists:

- the receiver skips every `release_install` path: sync, paused and deferred recovery, probation, cleanup and `recover-build`;
- `agent-ops-recover.service` does not start. The unit itself has the condition, because it runs the previous Python build;
- the publisher skips its release step, and `release now`, `revert` and `accept-main` refuse. It still publishes docs;
- `agent-ops devices` shows `releases: moved`.

`agent-ops releases off` sets it. The command takes the releaser, release and maintenance locks in that order. It refuses while a release is pending, restoring, on probation or soaking here, and while the installed recovery unit lacks the condition. This is the last change to the Python. It ships through the old release flow before anything else moves.

### 2. Build and publish from GitHub

`.github/workflows/release.yml`, on a push to `main`:

1. **checks:** the existing CI. No secrets. Release runs are never cancelled. A **build** job then packs each platform on its own runner and uses that exact archive in the clean container.
2. **publish:** environment `release`, limited to `main`. It has no checkout, installs nothing and never runs code from the archives. It checks each archive's hash, commit and build attestation, signs `release.json`, uploads to a draft, and publishes only when both platforms are there. Runs go one at a time. Inside that turn it checks again that the commit is newer than the last release.
3. **confirm:** no login. In a temporary home it installs the previous public version, updates to Latest and rolls back.

- Nothing is published when only tests, docs or the Python changed since the last tag.
- The old publisher must be off before the workflow merges. Both would mark their release as GitHub's latest, and updates read the latest release.
- Versions are `v0.2.0`, `v0.2.1` and so on. The old `r1`, `r2` tags stay, because old receivers find them by number.
- `release.json`: product, schema, version, commit, and name, size and SHA-256 for each platform. Signature namespace: `agent-ops-app`. It differs from the old `agent-ops-release`, so neither updater accepts the other's files.
- **New key**, used only here. The policy key stays on the laptop. An offline copy must exist before the key goes to GitHub.

**Accepted risk:** a merged change to the workflow can reach the key. Required review would stop that, but there is one maintainer and releases must need no approval. The spec already states this limit.

### 3. `fanout update` and recovery

TypeScript, in the program. Commands: `update`, `update --check`, `update --rollback`, `update auto on|off`. Hidden: `self-check`.

1. Take the lock. If a switch is pending from a run that was killed, undo it before using the network.
2. Download `release.json` and its signature. Verify with `ssh-keygen` and the built-in public key. Check product, platform, size and hash. Refuse a version below the highest ever accepted, the same version with different content, or one that failed here.
3. Extract to `versions/`. Refuse links, absolute paths, `..` and unexpected file types. Flush to disk.
4. Run the new program's `self-check` with a time limit: load its own DuckDB library, the catalog and the ledger. It writes nothing and starts no upkeep.
5. Write the pending switch, move `previous`, then replace `active` in one rename. Run `self-check` again through the link, then clear the pending switch. On failure, put the old link back and record the version as failed.
6. Keep the three newest versions, and any version that a running process uses, found through `/proc/<pid>/exe`.

`app/update.sh` is a short shell script. An hourly timer runs it, and `update.sh rollback` works by hand with no network, no systemd and no working program.

- It runs `active/fanout update --auto` under `timeout`. The program writes a marker when a check completes. No network, a busy lock and automatic updates turned off all count as completed.
- No marker after three runs in a row means that this version's updater crashes, hangs or cannot start. The script then returns to `previous` and records the version as failed.
- `fanout update --rollback` calls the same script, so there is one way to roll back.
- The updater replaces the script only after the new version has completed a check of its own.

Without systemd, the same check runs in the background when fanout is used, at most once a day. If a program cannot start there, `update.sh rollback` is the way back.

Automatic updates are off for new users until they turn them on. They are on for the maintainer's devices.

### 4. Installer for new machines

`install.sh` in the release downloads, verifies and runs the same steps. The README shows the verified way first and the short `curl` way second. It adds the command link and the timer, and nothing else. Hooks and skills wait for guided setup in phase 4. It keeps an existing `fanout` command, so on a device with the old bundle it changes nothing that is in use.

### 5. Move the devices

dev2 first, then dev1, then wsl2. For each:

1. Write down the way back, and copy the working bundle to `~/.local/lib/agent-ops/legacy/`, where no old tool deletes it.
2. Run `agent-ops releases off`. Check the recovery unit, and that the next timer run skips releases.
3. Install into `app/` and run `self-check`. Nothing uses it yet.
4. Wait for fanout to be idle. Point `fanout/current` at `app/active` and the skill links at `app/skill`. Run the docs sync and check the links again.
5. Check both hooks and one job with the fake harness.
6. Prove an update, a rollback and another update with real public versions.

dev2 has no fanout today. It gets the program with model tests and the catalog push turned off, and its way back is to remove `app/` and the links.

**Way back:** stop the update timer, point `fanout/current` and the skill links at the legacy copy, and delete the off switch.

After all three, GitHub is the only publisher of fanout. The release code in the Python goes in phase 6.

## Tests

- Throwaway keys and a local file server. Temporary homes only.
- Refused: a changed archive, a changed manifest, a wrong key, the wrong namespace, an older version, the wrong platform, an unsafe path in the archive.
- Killed at each step of an update: the next run finishes or undoes it, and `fanout --version` works at every moment.
- A new version that does not start, one that hangs, one that fails `self-check`, and one whose updater crashes each time. The old version returns and the bad one is not tried again.
- No disk space, no network, and a second update at the same time.
- A background job that runs during two updates finishes.
- An old bundle updates to the download, and rolls back to the bundle.
- The off switch: a failed maintenance run with an older previous build does not move the link.
- Killed during recovery itself.
- Test builds have a throwaway public key compiled in. The released program has no setting that changes the key.

## Order

Tasks 1 and 3 in parallel, then 2 and 4. Opus reviews the branch. Muse workers try to break updates in the offline container. Task 1 reaches every device through the old flow before task 5 starts.

## Review

Astra reviewed the first version and said to change it. Adopted: the separate folder, the recovery unit's condition, recovery by completed checks, the pending switch, one lock, one rollback path, simple version numbers and no duplicate builds. Not adopted: required review of workflow changes, for the reason above, and a launcher around every command, because the timer and the script cover the same failures.
