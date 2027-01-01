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

|      | 1. Rewrite as one program                                                                        | 2. Improve in place (chosen)                        | 3. Split into two products                                        |
| ---- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------- | ----------------------------------------------------------------- |
| Idea | Move sync from Python to TypeScript, then delete the Python                                      | Keep both engines. Remove what is tied to one owner | Publish routing and sync separately                               |
| Good | One language, easier macOS support                                                               | Keeps tested recovery code. Each step is small      | Each is simpler to explain                                        |
| Bad  | Replaces about 3,700 lines of working file-safety code at the same time as releases and accounts | Two languages stay for now                          | Sync stops being part of agent-ops, which the owner does not want |

One program remains a sensible destination, with no deadline. Start it only when keeping Python costs more than replacing it, or when macOS users need it.

## Design

### One command

`agent-ops` is the public command. `fanout` keeps working as it does today. Routing and sync never depend on each other.

### Harnesses, providers and accounts

- **Harness:** a CLI such as Codex. One definition has identity, an optional worker part and an optional setup part. The setup part is plain data, so both engines can read it.
- **Provider:** an endpoint with its own errors, prices and data rules, such as Meta.
- **Account:** the user's login. It lives in `~/.config/agent-ops/config.toml` on that machine, under any name.

Today `codex2` and `claude2` are harnesses in code. They become accounts and keep their IDs, so the ledger, cooldowns and Herdr Chibi keep working. The ledger gains one field for the real harness.

The worker interface keeps its current abilities: upstream identity, allowed environment, defaults, proxy detection and per-call measurement. Privacy and billing rules depend on them.

Only configured accounts get work or probes. Paid routes need an explicit yes. Existing providers stay, but are off until the user turns them on.

### Sync

The source machine publishes signed snapshots to the user's own private Git repository. Other machines pull. Plain Git was rejected because any one stolen machine could then change agents on all the others. Direct SSH push was rejected because it cannot reach a sleeping laptop.

- **Enrolment:** `init` creates a join code with the setup ID, address, full key fingerprint and current revision. The user carries it to the new machine outside the repository. Each machine gets its own read-only access.
- **What syncs:** instruction files, shared docs, chosen skills, named settings and routing preferences.
- **What does not:** secrets, logins, history, accounts, permission grants, hooks and MCP servers. `join` lists hooks and MCP servers by name so the user can add them by hand.
- **Skills:** whole folders with their file modes, including third-party ones. `init` lists every skill and marks those with scripts, hooks or tool permissions. New permissions need their own yes.
- **Differences:** stay on the machine that differs. The shared setup names no machine.
- **Missing harness:** its part waits and applies when the harness appears.
- **Conflicts:** hold only the item that changed on both sides, and continue with the rest. A skill is applied as one unit. Related settings are checked together.
- **One publisher** at first.
- **Lost machine:** revoke its Git access and sign out its AI accounts. If it was the publisher, replace the key on every machine. An offline machine trusts the old key until then, and the guide must say so.

Keep the existing journal, backups, recheck before write and crash recovery.

### Publishing is a human decision

Agents obey these files, so a bad edit on the source can harm every machine. Today edits publish by themselves after 30 quiet minutes. The checks look for secrets and broken links, not for harmful instructions.

Change this to one explicit publish that shows the full difference. A session notice says when changes are waiting. The publishing key has a passphrase, so an agent cannot publish alone. Receiving machines need no approval.

### Releases

A merge to `main` at green CI builds, tests, signs and publishes from GitHub Actions. There is no soak. Undo a release by reverting it, which makes a new release.

- **Signing:** a new release-only SSH key in a GitHub environment limited to `main`. The device's `signers` line limits it to the release namespace. Devices can then verify with OpenSSH alone. Build attestations are published too, for anyone who wants to check the origin.
- **Alternative considered:** attestations only. There is no key to steal, but every user would need `gh` or a new library. Revisit this if that changes.
- **The setup key never goes to GitHub.**
- **Public updates:** the signed manifest is part of the public release. New users are notified and run one command. Automatic updates are a choice.
- **On each device:** verify before activating, check after, return to the old version on failure, and never retry a version that failed. Recovery does not depend on the new version working.

**Honest limit:** someone who controls the GitHub account can ship code to every machine that updates automatically. Released code runs as the user, so separate keys reduce this risk but do not remove it. Today's laptop publisher also signs whatever reaches `main` and passes, so it does not prevent this either. Use a passkey or hardware key, protected `main`, and actions pinned by hash.

### Tests

**Block a release:** routing with the fake harness, accounts, ledger, signing, sync between temporary homes, update and rollback from the last public version, a clean install, and old data that must still load.

**Every harness passes one shared contract:** not installed, two accounts kept apart, no key in arguments, recorded success and failures classified correctly, unknown usage never shown as zero, and setup applied twice changes nothing. Keep provider tests that cover real differences.

**Only warn:** a weekly job installs the newest CLIs without logins and checks that the commands agent-ops uses still exist. No test uses the maintainer's accounts, docs or devices.

### Herdr Chibi

It stays a separate project and works without agent-ops. It shares two documented data formats: account usage and job events. It reads the account list, so any number of accounts appears. It uses the same release pattern and keeps its current signing key, so existing users need no transition. It keeps installing when Herdr closes.

## Phases

Each ships alone and has a way back.

| Phase                      | Work                                                                                             | Done when                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| **0. Fix what is unsafe**  | The defects below. Publish docs only on approval                                                 | Each defect has a test that failed before the fix                                             |
| **1. Release from GitHub** | Both projects. Public manifest. Retire laptop publishing and both soaks                          | A merge reaches every device with the laptop publisher off. A changed file is rejected        |
| **2. Any accounts**        | Config, `setup`, tool detection, install command, harness contract. Chibi reads the account list | A container with only one harness gets only its routes. A third account needs no code         |
| **3. Sync for anyone**     | `init`, `join`, any device name, more harnesses, per-item conflicts                              | A fresh machine joins with one command. Lost key, stale join and interrupted apply are tested |
| **4. Outside users**       | New README. Invite 3 to 5 people on Linux or WSL2                                                | Three finish setup without help                                                               |

**Order rules:** keep the whole current receiver installable until phase 3 passes. Move one channel at a time: releases, docs, settings, then catalog. Each channel has its own off switch, so two writers never run together.

**Later, if users ask:** macOS, MCP and hook sync, one program without Python, several publishers.

## Defects to fix in phase 0

Found in review and confirmed in the code.

1. **A failed worktree falls back to the real folder.** `fanout/src/workspace.ts:196-209`. A job that writes must stop instead, unless the user allows it.
2. **Attachment cleanup can delete the user's own `.fanout/inputs`.** `fanout/src/attach.ts:57-70`, when a job runs without a worktree.
3. **Provider-specific error rules never run.** `fanout/src/run.ts:858` calls the shared classifier, so overrides such as `adapters/river.ts:120-132` are skipped.
4. **Two `doctor` checks can pass without reading anything.** `fanout/src/upkeep/doctor.ts:220,248` look in the current folder when `FANOUT_HOME` is unset.

## Left to the builder

Exact command output, config field names, file layout and test names. Check each harness's file locations in its official docs before adding it to sync.
