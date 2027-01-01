# agent-ops product direction

Status: proposed. Nothing here is built until the owner approves it. Each phase then gets its own short design and plan.

## Intent

agent-ops started as one person's setup. It should become an open source tool that anyone can install, with the harnesses, providers and accounts they choose.

**In one sentence:** agent-ops sends coding tasks to the agent CLIs you already pay for, and gives every machine you own the same agent setup.

**For:** one person with two or more agent CLIs, two or more machines, or both.

**Promises**

1. When one account hits a limit, the work moves to the next one, and you are told what it cost.
2. You set up machine A once. Machines B, C and D get the same setup with one join command each.
3. agent-ops never silently overwrites a file you edited.

**Never:** sync secrets, logins or history. Run a hosted service. Manage general dotfiles. Support teams.

**Why not something else?** For sync alone, chezmoi is mature. For routing alone, other routers exist. agent-ops is worth choosing when you want both. Try two rivals before inviting outside users, and say plainly in the README when they fit better.

## Goals

- A new user with one harness on clean Linux finishes a first job within 5 minutes, without editing a file.
- A third account of a supported harness needs config only.
- A release needs no machine owned by the maintainer, and no soak.
- The maintainer's three working devices keep working through every phase.

## Approaches

The owner chose approach 1.

|      | 1. One program (chosen)                                                         | 2. Improve in place                                    | 3. Split into two products          |
| ---- | ------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------- |
| Idea | Move sync, release and update from Python to TypeScript, then delete the Python | Keep both engines and remove what is tied to one owner | Publish routing and sync separately |
| Good | One language, one install, nothing else to set up                               | Smallest change                                        | Each is simpler to explain          |
| Bad  | Replaces about 3,700 lines of tested file-safety code                           | Two languages stay                                     | Sync stops being part of agent-ops  |

The risk of approach 1 is losing what the Python already handles, such as a crash halfway through an update. So the 4,992 lines of Python tests become the checklist for the new code, and the old receiver stays installed until the new one passes it.

## Stack

One TypeScript program in one download per platform: the compiled program, with the DuckDB library beside it. Users install nothing else except Git, OpenSSH and the agent CLIs they choose.

| Layer                         | Choice                                                          | Why                                                                                             |
| ----------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Language                      | TypeScript 7, strict                                            | Fanout already uses it                                                                          |
| Runtime                       | Bun 1.4, pinned, built with `bun build --compile`               | No Bun or Python needed. Loading `.env` and `bunfig.toml` from the current folder is turned off |
| Platforms                     | Linux and WSL2, x64 and arm64                                   | macOS later                                                                                     |
| Commands                      | The existing parser                                             | No framework needed                                                                             |
| Guided setup                  | `@clack/prompts`                                                | The look of the Skills CLI. See [onboarding](2027-01-01-onboarding-design.md)                   |
| Checking config and manifests | Zod                                                             | These files cross a trust boundary                                                              |
| Editing user config           | `@decimalturn/toml-patch`, `yaml`, `jsonc-parser`               | Change one key and keep the user's comments                                                     |
| Job records                   | JSONL files, append only                                        | Already in use. The source of truth                                                             |
| Reports and analysis          | DuckDB 2.0, through `@duckdb/node-api`, shipped in the download | The owner wants it for future features. It reads JSONL in place and is fast on large files      |
| Setup storage                 | The user's private Git repository, through system `git`         | Works with any host                                                                             |
| Signing                       | Ed25519 SSH keys through `ssh-keygen`                           | Already in use and already installed                                                            |
| Secret check                  | Built-in patterns, plus gitleaks when installed                 | A new user should not need gitleaks                                                             |
| Schedule                      | systemd user timers                                             | Without systemd, check when a command runs                                                      |
| Build and release             | GitHub Actions, GitHub Releases, build attestations             | Free for a public repository                                                                    |
| Tests                         | `bun test`, the fake harness, clean containers                  | No accounts or quota needed                                                                     |
| Code checks                   | `tsc`, Prettier, commitlint, husky, gitleaks                    | Already in use                                                                                  |
| Optional                      | CLIProxyAPI, for providers that need it                         | Off unless the user turns it on                                                                 |

There is no server, hosted database service, web dashboard or background daemon.

**Tried on 1 January 2027:** fanout compiled for Linux x64 and arm64 at about 81 MB each, before DuckDB. The x64 file started in 0.04 seconds with neither Bun nor Python on its path. The TOML and YAML libraries kept comments in a compiled program. The arm64 file was built but not run. A test program loaded DuckDB from a `lib` folder beside it, with neither Bun nor DuckDB installed. That download is 65 MB compressed and 171 MB on disk, against 37 MB compressed without DuckDB. The test covered x64 with glibc only.

### Code layout

```
harness/   one file per CLI: identity, worker part, setup part
provider/  endpoint, error rules, prices
accounts/  reads config.toml
route/     pick, run, classify, cooldown, ledger
sync/      init, publish, join, apply, undo
trust/     sign, verify, revision check
update/    download, verify, switch, roll back
insight/   DuckDB index, reports, usage
schedule/  systemd, or check on use
```

Working files move only when a phase changes them.

## Local data and telemetry

agent-ops sends no usage data to its maintainer or anyone else. All records stay on the machine. Network calls go only to GitHub, the user's Git host, and the providers and price or benchmark sources the user turned on.

- **Ledger:** JSONL, one file per month. Jobs, outcomes, tokens, cost, verdicts and incidents. Never synced. The current format stays readable.
- **Index:** one DuckDB file built from the ledger and from harness transcripts. It stores counts, times, models and token totals, never prompt text. It reads only files that changed since the last run. It can be deleted and rebuilt at any time.
- **DuckDB stays, and ships with agent-ops.** Users no longer install it. In a test on 2.5 GB of real transcripts, the first build took 4.5 seconds and used about 1 GB of memory. A weekly query then took 0.01 seconds. SQLite took 24 seconds for a similar build.
- **DuckDB never affects routing.** It loads only for reports and analysis. If it is missing, damaged or unsupported, `pick`, `run` and `sync` still work.
- **One process at a time.** DuckDB locks its file while a process writes to it. A second report waits briefly, then says the index is busy. Memory, threads and temporary disk space are capped. Because a cap can fail, reports run in a separate process.
- **Changed files:** the index notices files that were replaced, shortened or deleted, because ledger repair rewrites files. A test compares it with a full rebuild.
- **Loading it safely:** the library is checked against the signed file list first. DuckDB may not download extensions. Supported systems need glibc; the lowest version is set by testing on the oldest Ubuntu LTS still supported. Alpine is not supported yet.

Issues #1 to #4 (skill, memory, usage and tool-error audits) can use this index later. They are not in this plan.

## What happens to each existing part

| Part                                               | Plan                                                                                      |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Pick, run, fallback, cooldowns, worktrees          | Keep, with the phase 0 fixes                                                              |
| Ledger, verdicts, incidents, `ack`                 | Keep                                                                                      |
| Fanout skill and Claude Code hooks                 | Keep. `setup` offers to install the hooks                                                 |
| Model catalog                                      | Keep. Shared rows travel with sync, and private rows stay local                           |
| `usage` quota board                                | Keep. Each harness reports its own accounts                                               |
| `report`, `insights`, DuckDB                       | Keep. DuckDB moves inside the download, with an index so reports do not reread everything |
| Discovery, error-pattern learning, housekeeping    | Keep, for configured accounts only                                                        |
| Benchmarks                                         | Keep, off until the user adds a key                                                       |
| Daily model tests                                  | Keep, off by default because they spend quota                                             |
| Catalog push over SSH                              | Replace with sync                                                                         |
| Signed settings and docs sync                      | Rewrite in TypeScript as one sync                                                         |
| Device status                                      | Keep for the owner of the machines, read over SSH as now                                  |
| Release install, rollback and recovery             | Rewrite in TypeScript as `update`                                                         |
| Laptop publisher and soak                          | Delete. GitHub Actions replaces them                                                      |
| Skill inventory, tool probes, skill-update checker | Delete. `doctor` and `sync status` cover what is needed                                   |
| Transcript mining tool                             | Delete. It was a one-time tool                                                            |
| ModelScope, OpenRouter, River, Meta                | Keep as providers, off by default                                                         |

## Design

### One command

`agent-ops` is the public command. `fanout` keeps working as an alias. Until phase 6 the new commands live under `fanout`, because the Python launcher owns the name `agent-ops`. Routing and sync never depend on each other.

### Harnesses, providers and accounts

- **Harness:** a CLI such as Codex. One definition has identity, an optional worker part and an optional setup part. The setup part is plain data, and the sync engine does all the file work.
- **Provider:** an endpoint with its own errors, prices and data rules, such as Meta.
- **Account:** the user's login. It lives in `~/.config/agent-ops/config.toml` on that machine, under any name.

Today `codex2` and `claude2` are harnesses in code. They become accounts and keep their IDs, so the ledger, cooldowns and Herdr Chibi keep working. The ledger gains one field for the real harness.

The worker interface keeps its current abilities: upstream identity, allowed environment, defaults, proxy detection and per-call measurement. Privacy and billing rules depend on them.

Only configured accounts get work or probes. Paid routes need an explicit yes. Local config alone owns accounts, keys, endpoints and permission to spend. Shared preferences can never turn on or loosen any of these. An account ID is never reused for another login. Existing providers stay, but are off until the user turns them on.

### Sync

The source machine publishes signed snapshots to the user's own private Git repository. Other machines pull. Plain Git was rejected because any one stolen machine could then change agents on all the others. Direct SSH push was rejected because it cannot reach a sleeping laptop.

- **Joining:** `init` and `sync code` make a join code with the setup ID, repository address, full key fingerprint, key number, revision and manifest hash. The new machine refuses a setup that does not match or is older. The code gives no access by itself. Each machine gets its own read-only key, as the [onboarding design](2027-01-01-onboarding-design.md) describes.
- **What syncs:** instruction files, shared docs, chosen skills, named settings and routing preferences.
- **What does not:** secrets, logins, history, accounts, and the hooks, permissions and MCP servers in a harness's own settings. `join` lists those hooks and MCP servers by name so the user can add them by hand. They often hold secrets or paths that fit one machine only.
- **Skills:** whole folders with their file modes, including third-party ones and any scripts, hooks or permissions inside them. Leaving those out would break the promise of the same setup. `init` marks such skills. When a later edit adds one of these, the other machines show a notice and still apply it. Links that leave the folder and special files are refused.
- **Differences:** stay on the machine that differs. The shared setup names no machine.
- **Missing harness:** its part waits and applies when the harness appears.
- **Conflicts:** hold only the item that changed on both sides, and continue with the rest. A file that agent-ops did not put there counts as the user's. A skill is applied as one unit. Related settings are checked together.
- **One publisher** at first.
- **Lost machine:** revoke its Git key and sign out its AI accounts. If it was the publisher, make a new key with a higher key number and join each machine again. An offline machine trusts the old key until then, and the guide must say so.

The new code must match today's journal, backups, recheck before write and crash recovery. For each item it records the last shared version, what was written and the file mode. It remembers the highest revision seen for each key.

### Publishing is automatic

Running `sync init` is the user's consent to share their own setup with their own machines. After that, changes publish by themselves once the files have been quiet for 30 minutes. There is no passphrase and no approval step, on either side.

These checks stay, because they catch accidents without asking anyone: possible secrets, broken links and the removal of more than three files hold the change and show a notice.

`sync undo` restores the source files first, then publishes them as a newer revision, so the next automatic publish cannot bring the bad edit back. Every machine also keeps its own backup. `sync pause` stops a machine at once.

The publisher checks, signs and verifies the same frozen copy, never the live files. It runs with a fixed environment and Git hooks turned off. Its signing key and its Git key are separate, used for nothing else, and readable only by the user.

**Accepted risk:** agents obey these files. Anything that runs as the user on the source machine can change the setup, or use the key, and reach the other machines within about two hours. The owner accepts this for their own machines, and the README must tell other users.

### Releases

A merge to `main` at green CI builds, tests, signs and publishes from GitHub Actions. There is no soak. Undo a release by reverting it, which makes a new release.

- **Signing:** a new release-only SSH key in a GitHub environment limited to `main`. The device's `signers` line limits it to the release namespace. Devices can then verify with OpenSSH alone. Build attestations are published too, for anyone who wants to check the origin.
- **Separate jobs:** one job builds and tests the archive and has no secrets. Another checks that archive's hash and origin, signs it and publishes it. It never runs code from the archive. Releases run one at a time, and a newer merge never cancels a release halfway.
- **Alternative considered:** attestations only. There is no key to steal, but every user would need `gh` or a new library. Revisit this if that changes.
- **The setup key never goes to GitHub.**
- **Public updates:** the signed manifest is part of the public release. New users are notified and run one command. Automatic updates are a choice.
- **On each device:** verify before activating, run a short check that spends nothing, then switch. Check again after. Return to the old version on failure, and never retry a version that failed. The program and the DuckDB library always switch together.
- **Recovery:** a small launcher that rarely changes starts the active version. It keeps the previous version and can return to it without systemd, a network or a working new version.
- **First install:** the recommended steps check the signature before running anything. The key fingerprint is in the README and in the release. The short `curl` command stays as the quick way, and the README says it trusts GitHub and HTTPS.
- **Key loss or theft:** keep one offline copy. The guide explains how to replace the key and what users must do.

**Honest limit:** someone who controls the GitHub account can ship code to every machine that updates automatically. Released code runs as the user, so separate keys reduce this risk but do not remove it. Today's laptop publisher also signs whatever reaches `main` and passes, so it does not prevent this either. Use a passkey or hardware key, protected `main`, and actions pinned by hash.

### Tests

**Block a release:** routing with the fake harness, accounts, ledger, signing, sync between temporary homes, update and rollback from the last public version, a clean install, and old data that must still load.

**Every harness passes one shared contract:** not installed, two accounts kept apart, no key in arguments, logs or incidents, recorded success and failures classified correctly, unknown usage never shown as zero, and setup applied twice changes nothing. Keep provider tests that cover real differences.

**Only warn, and only after phase 7:** a weekly job installs the newest CLIs without logins and checks that the commands agent-ops uses still exist. No test uses the maintainer's accounts, docs or devices.

### Herdr Chibi

It stays a separate project and works without agent-ops. It shares two documented data formats: account usage and job events. It reads the account list, so any number of accounts appears. It uses the same release pattern and keeps its current signing key, so existing users need no transition. Moving that key to GitHub is a real change in who can ship to them, so an offline copy must exist first. The collector and sidebar learn to read any account list before agent-ops starts sending one. It keeps installing when Herdr closes.

## Moving the live devices

Today's updater refuses downloads over 20 MB and expects two Python-era parts. It cannot install the new version. The publishing machine does not use it at all. So the move is a planned one-time step on each device, done by the maintainer's agent over SSH.

1. Add separate off switches to the Python for releases, docs, settings and catalog. This is the only change allowed to the Python. Today one timer runs docs and releases together.
2. Finish or stop waiting work, under the existing locks.
3. Install the new version beside the old one, with the new release key.
4. Move one channel at a time: releases first, and docs, settings and catalog in the sync phase. Cover systemd timers, the Windows sign-in task, manual runs and the check that runs on use. The Windows task keeps calling the old command until the last phase.
5. Prove an update, a rollback and another update before the next device.

The old version stays installed and able to run until every channel has moved.

## Phases

Each ships alone, has its own plan and has a way back.

| Phase                                 | Work                                                                                                      | Done when                                                                                   |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **0. Fix what is unsafe**             | The defects below                                                                                         | Each defect has a test that failed before the fix                                           |
| **1. Chibi releases from GitHub**     | The small project goes first and proves the release pattern                                               | A merge publishes with the laptop off, and a v1.2.0 install updates to it                   |
| **2. One download**                   | Compile agent-ops with DuckDB beside it. Replace code that expects Bun or a separate DuckDB. Report index | Every command, background job and hook works on a clean machine with no Bun or DuckDB       |
| **3. agent-ops releases from GitHub** | Signing, launcher, `update`, the device move. Retire the laptop publisher and soak                        | A merge reaches every device. A changed file is rejected, and a broken version rolls back   |
| **4. Any accounts**                   | Config, [guided setup](2027-01-01-onboarding-design.md), harness contract. Chibi reads the account list   | A new user finishes a first job in 5 minutes. A third account needs no code                 |
| **5. Sync for anyone**                | `init`, `join`, publish, undo, per-item conflicts. Move the docs, settings and catalog channels           | A fresh machine joins with one command. Lost key, old code and interrupted apply are tested |
| **6. One program**                    | Delete the Python. `agent-ops` becomes the one command                                                    | The Python test checklist is covered, and all devices run only the new program              |
| **7. Outside users**                  | New README. Try two rivals. Invite 3 to 5 people on Linux or WSL2                                         | Three finish setup without help                                                             |

**Later, if users ask:** macOS, MCP and hook sync, several publishers, the audits in issues #1 to #4.

## Defects to fix in phase 0

Found in review and confirmed in the code.

1. **A failed worktree falls back to the real folder.** `fanout/src/workspace.ts:196-209`. A job that writes must stop instead, unless the user allows it.
2. **Attachment cleanup can delete the user's own `.fanout/inputs`.** `fanout/src/attach.ts:57-70`, when a job runs without a worktree. Each job must use its own folder and delete only that.
3. **Provider-specific error rules never run.** `fanout/src/run.ts:858` calls the shared classifier, so overrides such as `adapters/river.ts:120-132` are skipped. Keep the shared rules and the fake harness working. Test that a fake key echoed by a worker does not stay in logs.
4. **Two `doctor` checks can pass without reading anything.** `fanout/src/upkeep/doctor.ts:220,248` look in the current folder when `FANOUT_HOME` is unset.

## Left to the builder

Exact command output, config field names, file layout and test names. Check each harness's file locations in its official docs before adding it to sync.
