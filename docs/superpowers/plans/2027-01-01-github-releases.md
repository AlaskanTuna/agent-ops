# agent-ops releases from GitHub: phase 3 plan

Spec: [product direction](../specs/2027-01-01-product-direction-design.md), phase 3. Herdr Chibi already releases this way.

**Done when:** a merge to `main` reaches every device without the laptop publisher. A changed file is rejected. A broken version rolls back by itself, even when the new program cannot start.

## What exists on the devices

| Device | Fanout            | Python maintenance                           |
| ------ | ----------------- | -------------------------------------------- |
| wsl2   | JavaScript bundle | Settings, docs, catalog, publisher, releases |
| dev1   | JavaScript bundle | Settings, docs, releases                     |
| dev2   | None              | Settings, docs, releases                     |

Commands, Claude Code hooks, skill links and the upkeep unit all go through `~/.local/lib/agent-ops/fanout/current`. The download from phase 2 has the same layout as a bundle. So one link decides which version runs, and the old bundle stays beside the new one.

Docs, settings and catalog stay on the Python until phases 5 and 6.

## Tasks

### 1. Build and publish from GitHub

`.github/workflows/release.yml`, on a push to `main`:

1. **checks:** the existing CI workflow.
2. **build**, on x64 and arm64: compile, run the clean container check on the packed archive, upload it. No secrets.
3. **publish:** environment `release`, limited to `main`. It has no checkout and never runs code from the archives. It checks each archive's hash and commit, writes one signed `release.json`, and creates the release. It stops if the commit is older than the last release.
4. **confirm:** no login. In a temporary home it installs the previous public version, updates to Latest and runs the check.

- Nothing is published when no file under `fanout/`, `package.json` or `bun.lock` changed since the last tag.
- Versions follow the commit types, as in Herdr Chibi, and start at `v0.2.0`. The old `r1`, `r2` tags stay, because old receivers find them by number.
- `release.json`: schema, version, commit, and name, size and SHA-256 for each platform. Signature namespace: `agent-ops-app`. It differs from the old `agent-ops-release`, so neither updater can accept the other's files.
- **New key**, used only here. The policy key stays on the laptop. An offline copy must exist before the key goes to GitHub.

### 2. `fanout update`

TypeScript, in the program. Commands: `update`, `update --check`, `update --rollback`, `update auto on|off`.

1. Take a lock. Download `release.json` and its signature from the latest public release.
2. Verify with `ssh-keygen` and the built-in public key. Then check product, platform, size and hash. Refuse a version that is not newer, or one that already failed here.
3. Extract to a new folder beside the others. Refuse links, absolute paths, `..` and unexpected file types.
4. Run the new program's `self-check`: load DuckDB, the catalog and the ledger, and write nothing.
5. Record the previous version, then replace `current` in one rename. Run `self-check` again through the link. On failure, put the old link back and record the version as failed.
6. Keep the active and previous versions, and any version that a running process uses. Delete older ones.

Running jobs are safe, because each job restarts itself from its own version folder.

Automatic updates are off for new users until they turn them on. They are on for the maintainer's devices.

### 3. Recovery without the new program

`~/.local/lib/agent-ops/update.sh` is a short shell script outside the version folders. The hourly timer runs it.

- It runs `current/fanout update --auto`. Exit codes 126, 127 and above 128 mean that the program could not run. After three in a row it switches `current` to the previous version and records the bad one.
- `update.sh rollback` does the same by hand. It needs no network, no systemd and no working program.
- It changes only when its text changes, and the updater writes it in one rename.

### 4. Installer for new machines

`install.sh` in the release downloads, verifies and runs the same steps. The README shows the verified way first and the short `curl` way second. It adds the command link and the timer, and nothing else. Hooks and skills wait for guided setup in phase 4. The existing links on the maintainer's devices stay as they are.

### 5. Off switch in the Python

One file, `~/.config/agent-ops/maintenance/releases-off`. When it exists:

- the receiver skips `release_install` completely, including recovery, probation and cleanup, so it cannot move `current` back;
- the publisher skips the release step and still publishes docs.

`agent-ops devices` shows `releases: moved`. This is the last change to the Python, and it ships through the old release flow.

### 6. Move the devices

dev2 first, then dev1, then wsl2. For each:

1. Check that no job runs, no update or rollback is pending, and the off switch is supported.
2. Create the off switch. Wait for the maintenance lock, and check that the next timer run skips releases.
3. Install the public version with `install.sh`. dev2 gets fanout for the first time, with automatic model tests off and no accounts.
4. Run `self-check`, both hooks and one job with the fake harness. On dev1 and wsl2, also run one small real job.
5. Prove an update, a rollback and another update, using two real public versions.
6. Write down how to go back: point `current` at the old bundle and delete the off switch.

After all three, disable the release part of the laptop publisher and delete its release code in phase 6.

## Tests

- Throwaway keys and a local file server. Temporary homes only.
- Refused: a changed archive, a changed manifest, a wrong key, the wrong namespace, an older version, the wrong platform, an unsafe path in the archive.
- Killed at each step of an update: the next run finishes or undoes it, and `fanout --version` works at every moment.
- A new version that does not start, one that fails `self-check`, and one whose updater crashes each time. The old version returns and the bad one is not tried again.
- No disk space, no network, and a second update at the same time.
- A job that runs during an update finishes.
- An old bundle updates to the download, and rolls back to the bundle.
- The Python tests for the off switch: a pending recovery does not move the link.

## Order

Tasks 2 and 3 together, then 1, 4 and 5. Task 6 starts after the first public version passes `confirm`. Opus reviews the whole branch. Muse workers try to break updates in the offline container before task 6.
