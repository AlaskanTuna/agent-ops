# Signed harness maintenance

Each machine pulls signed Codex and OMP preferences from a separate private GitHub repository. The scheduler runs locally and needs no inference calls or GitHub Actions jobs. Run `agent-ops devices` on the workstation to check both machines.

Contents

1.  [Scope and trust](#scope-and-trust)
1.  [Prepare the policy repository](#prepare-the-policy-repository)
1.  [Install each receiver](#install-each-receiver)
1.  [Automatic releases](#automatic-releases)
1.  [Sync instructions and docs](#sync-instructions-and-docs)
1.  [Publish and inspect changes](#publish-and-inspect-changes)
1.  [Recover from failures](#recover-from-failures)

## Scope and trust

[The receiver](maintain.py) uses two signed policy profiles, `wsl2` and `dev1`. Each machine fetches independently, including when the publisher is offline. Only the primary `wsl2` host issues remote commands. Each remote needs a verified SSH host key and noninteractive login.

To add a workstation that follows the same `wsl2` policy, list its local SSH alias in `~/.config/agent-ops/maintenance/workstations` on both the publisher and the new machine. Use one lowercase alias per line, mode `0600`. Put that alias in the new machine's `device` file and its own hostname in `machine`. Give it its own read-only key. The alias selects the workstation profile and keeps a distinct receipt. The signed repository cannot add SSH targets. Remove the alias from the publisher to stop remote dispatch. Revoke that machine's deploy key to stop its independent fetches.

The receiver fetches the tip of `main` into a local bare cache. It reads `policy.json` and `policy.json.sig`, verifies the detached OpenSSH signature against a locally trusted public key and checks the device list. It rejects older revisions and changed content under the same revision. The receiver checks separate signatures for settings, docs and releases.

[The policy adapter](policy.py) edits existing files only.

- `~/.codex/config.toml` supports low verbosity, targeted skill exclusions and selected browser MCP exclusions. The receiver preserves browser MCPs on `dev1`. Optional output instructions require a matching local skill digest and an empty developer instruction slot.
- `~/.omp/agent/config.yml` supports model roles and the enabled model list. The adapter checks for Anthropic and OpenAI provider configuration in `models.yml`. It cannot verify credentials, model access or billing. Provision credentials separately on each machine.
- [Inventory](inventory.py) reports visible manifests and local tools. Duplicate files do not establish runtime activation. Skill updates remain review candidates. Maintenance never installs third-party updates or copies transcripts, API keys or account logins.

## Prepare the policy repository

Use a private repository for portable preferences, managed docs, release manifests and their signatures. Every reader can access the repository history. Keep credentials, signing keys, full configuration files and recovery data outside Git.

1.  Create `~/.config/agent-ops/maintenance` on each receiver with mode `0700`. Give each device a separate OpenSSH private key named `reader` with mode `0600`. Register its public key as a read-only deploy key on the policy repository. Verify GitHub's SSH host key independently and put it in the user's `known_hosts`. Fetches bypass SSH config and cannot prompt.
1.  In that directory, write the label to `device`, the exact hostname to `machine` and the repository SSH URL to `origin`. Use the SCP-style GitHub URL with SSH user `git` and a path ending in `.git`.
1.  Keep the private signing key `publisher` on the workstation only. On each device create an OpenSSH allowed signers file named `signers` with a line of the form `release ssh-ed25519 PUBLIC_KEY_BASE64`. Verify the signing key fingerprint separately from the policy repository.
1.  In a clean private checkout, start with a reviewed schema 1 policy. This minimal example requests only low Codex verbosity. Choose the fields before the first commit because the publisher checks later changes against the existing field names.

    ```json
    {
      "schema": 1,
      "revision": 1,
      "devices": ["wsl2", "dev1"],
      "codex": { "verbosity": "low" },
      "omp": {}
    }
    ```

1.  Sign the first revision on the workstation. Commit only `policy.json` and the generated `policy.json.sig` and push them to the private repository's `main` branch before installing the receiver.

    ```bash
    ssh-keygen -Y sign -f "$HOME/.config/agent-ops/maintenance/publisher" \
      -n agent-ops policy.json
    ```

## Install each receiver

Use Linux with Bash, Git, OpenSSH with signing support, Python 3.11 or later at `/usr/bin/python3` and a systemd user manager. Put `~/.local/bin` on your shell path. The receiver expects regular, user-owned settings files with no extra hard links or symlinked paths. Secondary profiles can point at the primary file.

On shared Unix accounts, all users of the same login can access that login's credentials and backups. Use a separate OS account if those users must have different access. A file mode of `0600` limits access by other Unix users.

Run these commands from `maintenance/` in the reviewed source tree. The release installer reruns the fixture tests, copies a versioned bundle and previews the signed policy before switching the launcher. Check the preview before applying changes or enabling the timer.

```bash
/usr/bin/python3 -B -m unittest discover
bash install/release.sh
agent-ops sync
bash install/timer.sh
systemctl --user status agent-ops-maintain.timer
```

The persistent timer checks for due work every 30 minutes with up to three minutes of jitter. After a successful sync, the next routine fetch is due in an hour. The installer reports lingering status and leaves it unchanged. Without lingering, logout can stop the user timer. Use `bash install/timer.sh --uninstall` to remove the Linux schedule while retaining state.

For WSL, run a Windows-local copy of [the task installer](/maintenance/install/windows-task.ps1) in PowerShell. Supply `-Distribution` and `-LinuxUser`. Preview with `-DryRun`, register without that flag and remove with `-Uninstall`. The task starts the selected distribution at sign-in and daily at 09:00 while signed in.

For daily skill checks, install a reviewed Vercel Skills CLI with Bun under `~/.local/lib/agent-ops/checker`. The receiver looks for `node_modules/.bin/skills` there and requires version 1.12.2 or newer. Use a compatible Node in the checker's `bin` directory or the service path. The interactive global CLI stays independent.

## Automatic releases

Run `bash install/release.sh` once and enable the timer as shown above. Later versions arrive automatically.

If you see `unit <name> has local edits`, save the edited file from `~/.config/systemd/user/` elsewhere. Move your settings into a drop-in with `systemctl --user edit <name>`. Restore the original unit from the installed build under `~/.local/lib/agent-ops/maintenance/<build>/systemd/` or `~/.local/lib/agent-ops/fanout/current/systemd/`. Run `systemctl --user daemon-reload`. Automatic updates preserve disabled timers.

1.  Merge a change to a watched path into `main`. The watched paths are `fanout/`, `maintenance/`, `package.json` and `bun.lock`. Every 30 minutes, the publisher on `wsl2` checks for changes. It runs the tests and sandbox verification. A test that fails twice or a failed verification holds the release.
1.  The publisher builds one bundle. It waits for fanout to go idle, installs the bundle and starts the soak. Later merges wait until the soak ends.
1.  Promotion requires 24 clean hours and 10 finished job attempts since the start. At least one job outside upkeep must succeed. After 72 hours, one successful job and 24 clean hours suffice.
1.  The publisher uploads that same bundle and signs `release.json`. Each receiver checks the signature, size and SHA-256. It waits for idle fanout and updates only the components it already runs. If a local check fails, it keeps or restores the old build.

An open fanout crash on the candidate or a new `fanout doctor` failure holds the release and restores the last public build. High-severity incidents and medium-severity tooling, dispatch or cost incidents restart the clock. So can three failed jobs on a previously working harness with no success during the soak. Provider outages alone do not count. Seven days without a clean 24 hours also triggers a hold and restore.

Run these commands on `wsl2` with the publisher key.

- Run `agent-ops release` or `agent-ops release status` to inspect the candidate and reason. Run `agent-ops devices` to check each receiver's build and state.
- A new commit under any watched path clears a hold without an incident. If you resolved the reported incident, run `fanout incident resolve <id> --note "what changed"`. Once you resolve all blocking incidents, the publisher reinstalls the candidate and restarts the soak.
- Run `agent-ops release now` to skip the wait for an urgent or already proven change. It switches to the newest commit on `main` and drops the 24 hours and the job count for that build only. The tests, its own maintenance run, one successful job outside upkeep, the crash check and the doctor check still apply. A serious incident brings the 24 hours back.
- Run `agent-ops release revert` to sign the previous public bundle under a new revision. This requires two public releases. Receivers move back on their next sync. If a revert returns `waiting` while paused, it continues after `agent-ops resume`.
- If the publisher reports `main was rewritten`, inspect the new history first. Run `agent-ops release accept-main` only if you trust the new tip.
- Run `agent-ops pause` to hold settings, docs and releases on this device. Recovery still runs. You can still use `revert` and `accept-main`. Run `agent-ops resume` to continue.

### Turn off releases on one device

Run `agent-ops releases off` on the device. Wait for any release or recovery to finish first.
If the command names `agent-ops-recover.service`, restore the updated unit and reload it as described above.

The switch file is `~/.config/agent-ops/maintenance/releases-off`.
Settings, docs, catalog, inventory and notices keep running.
Check with `agent-ops releases status` or look for `releases: moved` in `agent-ops devices`.
Run `agent-ops releases on` to remove the switch and resume releases.

## Sync instructions and docs

On `wsl2` with the signing key present, `bash install/timer.sh` also enables `agent-ops-release.timer`. It checks every 30 minutes and publishes signed docs to the private repository after 30 minutes without edits. The source files are `~/.agents/AGENTS.md`, `~/.agents/docs/*.md`, `~/.claude/CLAUDE.md` and `~/.claude/RTK.md`. List additional local skills by directory name, one per line, in `~/.config/agent-ops/maintenance/doc-skills` on the publisher. Receivers report the count of missing third-party skills and leave installation to you.

1.  Compare each receiver's files with the source. Merge shared edits on the publisher. Put device-specific notes in `~/.config/agent-ops/maintenance/local.md` on the receiver. The receiver appends them to both instruction files and keeps them private.
1.  On the receiver, run `agent-ops adopt-docs --dry-run`. Review each changed path and conflict. Adoption replaces existing managed files.
1.  Run `agent-ops adopt-docs` locally. It fetches again and backs up existing files under `~/.agents/backups/` before replacement. An interrupted adoption resumes from its journal on the next timer run.
1.  Check `agent-ops devices` for the docs revision and state. The hourly receiver uses the policy fetch and retries docs independently.

For a `DOCS` hold in `fanout status --brief`, fix the reported source file or restore the missing tool on the publisher. Restore unintended deletions and remove at most three files per revision. For a `DEVICE` conflict, save local edits elsewhere and restore the last synced contents of each named file. If a file or folder blocks a managed path, move it out of the way. The next successful check clears the hold. The publisher refreshes device notices hourly.

## Publish and inspect changes

The policy applies only to the interactive OMP profile. [Fanout routes](/fanout/README.md#omp-provider-routing) have their own catalog and provider checks. Adding a provider to the interactive profile does not create new fanout catalog rows.

For subsequent revisions, use the private checkout on the workstation. The publisher expects a clean index, the matching HTTPS GitHub origin, an authenticated `gh` CLI and branch `main`. Keep the device list unchanged, increment `revision` by one and review the diff. Run [the publisher](/maintenance/install/publish.sh) by its absolute path from the private checkout. It signs, verifies, commits and pushes the policy and signature. Scheduled receivers can apply a release as soon as it is published.

| Command                             | Result                                                 |
| ----------------------------------- | ------------------------------------------------------ |
| `agent-ops devices --json`          | One status record per device                           |
| `agent-ops sync --dry-run --all`    | Fetch and verify, preview changed paths and warnings   |
| `agent-ops sync --all`              | Request an immediate sync on each reachable device     |
| `agent-ops doctor --offline --json` | Local inventory, probes, alerts and last receipt       |
| `agent-ops optimize --report --all` | Cached duplicate and drift counts with recommendations |
| `agent-ops review --all`            | Cached skill update candidates and available digests   |
| `agent-ops skills --check --json`   | Live local inventory and bounded global skill check    |

A sync preview writes the fetch cache. The live apply also checks local edits and free space. A successful preview alone cannot guarantee an apply.

## Recover from failures

1.  Inspect `agent-ops devices` and the affected host's `journalctl --user -u agent-ops-maintain.service`. Failed syncs retry after 30 minutes, two hours, eight hours and then daily. A receipt older than 48 hours is stale.
1.  Run `agent-ops pause --device dev1` to hold settings, docs and releases while checks and recovery continue. Substitute `wsl2` for the workstation. Review any local edits before applying a replacement.
1.  Run `agent-ops rollback --device dev1 --dry-run` to list paths from the active transaction. To restore those files, run the same command without `--dry-run`. Rollback checks the original backups and current files before writing. Unexpected edits can block it.
1.  Keep `~/.local/state/agent-ops/maintenance` private and intact. It contains full settings backups and the pending journal. Each file replacement is atomic. A later locked run handles an interrupted transaction. Preserve the journal and compare local files with the backups if recovery reports a conflict.
1.  Run `agent-ops resume --device dev1` after resolving the issue. A rolled-back policy remains held until a higher revision arrives. Rollback covers only the active settings transaction. Worker builds, catalogs, schedules and credentials have separate lifecycles.
