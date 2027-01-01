# Any accounts and guided setup: phase 4 plan

Specs: [product direction](../specs/2027-01-01-product-direction-design.md), phase 4, and [onboarding](../specs/2027-01-01-onboarding-design.md).

**Done when:** on a clean Linux container with one fake agent, a script finishes setup and a first job in under 5 minutes without editing a file. A third Codex account works from config alone. On wsl2 and dev1, routing is the same before and after they move to the config.

## What is fixed in the code today

| Place                                    | What it fixes                                             |
| ---------------------------------------- | --------------------------------------------------------- |
| `adapters/siblings.ts`                   | `codex2` and its folder                                   |
| `adapters/claude.ts`, `claude2.ts`       | Two Claude accounts, their token names and folders        |
| `adapters/index.ts`                      | One branch per account                                    |
| `rank.ts`                                | Which accounts are held in reserve, and their model order |
| `harness-alias.ts`                       | `cc`, `cc2`                                               |
| `usage.ts`, `usage-board.ts`             | The quota list and the names on screen                    |
| `upkeep/discover.ts`, `upkeep/doctor.ts` | The accounts they probe                                   |
| Five files                               | Keys in `~/.config/tolong/`                               |
| Herdr Chibi collector and sidebar        | Five named accounts and a fixed panel height              |

Behaviour that depends on an ID by accident is listed in the worker brief: rule IDs in `claude-account.ts`, provider cooldowns in `omp.ts`, `cost.ts` multipliers, `discovery-ignore.txt`, `dataclass.ts`, and usage credits. The ID names history. The agent decides behaviour.

`siblings.ts` already has the right model: same rows, separate quota, ledger key and cooldown. This phase fills it from a file and applies it to every agent.

## The config

`~/.config/agent-ops/config.toml`, mode 0600, read with Bun's own TOML parser.

```toml
version = 1
secrets = "~/.config/agent-ops/secrets.env"
model_tests = false          # the daily tests use quota

[accounts.codex]
agent = "codex"
home = "~/.codex"

[accounts.work]
agent = "codex"
home = "~/.codex-work"
name = "Codex (work)"

[accounts.claude]
agent = "claude"
home = "~/.claude"           # read for quota
token = "CLAUDE_OAUTH_TOKEN" # the name of the variable, never the value
reserve = true               # used after the other accounts
alias = "cc"

[accounts.meta]
agent = "meta"
paid = true                  # an explicit yes, or it is never used
```

- The ID is the ledger, cooldown and `--model` name. It matches `[a-z][a-z0-9-]{0,31}`, and cannot be the name of another agent or an alias.
- Order in the file is the order among accounts of one agent, and among reserves.
- **Spending is decided in code, not in the catalog.** Meta, River, OpenRouter, ModelScope and OMP always need `paid = true`. So do OpenCode models outside its free and Go lists, and a Codex folder signed in with an API key. A catalog line cannot change that, because the catalog is copied between machines.
- An invalid file stops routing with the line and the fix, and never quotes the value.

**The record.** `accounts.json` in the data folder is written with the config. It binds each ID to its agent, folder and token name, and keeps the IDs of removed accounts. An ID cannot be given to another login, and two IDs cannot share a folder or token. Old ledger entries of a removed account still find their agent there.

| Record | Config            | Result                                                            |
| ------ | ----------------- | ----------------------------------------------------------------- |
| no     | no                | Today's built-in accounts. An automatic update changes nothing    |
| yes    | valid             | The config                                                        |
| yes    | missing or broken | Nothing runs or probes. History, `update` and rollback still work |

From the setup version on, `install.sh` writes an empty record on a new machine. So a new user gets nothing until they choose it, and a deleted config never brings paid accounts back.

## Tasks

### 1. Herdr Chibi reads any account list

Its own repository and release, before agent-ops sends anything new. `fanout usage --json` entries gain `name` and `agent`. Chibi shows each subscription entry in the given order. Without those fields it uses today's five names, so old and new versions work in any pairing. The sidebar matches an agent by `agent`, not by a name list. The panel grows with the rows, and the cast gets the height that is left. When there is not enough room, it shows the accounts with the least quota left and says how many it left out.

### 2a. Close the spending gap

Found in review, and true today: a model on trial skips `--no-paid`, its cooldown and the minimum brief size (`run.ts`, `commands/pick.ts`). The daily tests use this to start per-call models. One gate decides whether a row may run. It is asked when the list is made and again before every attempt, including retries, waits and detached jobs. A trial skips only the proof of compatibility. Missing cost in OMP output stays unknown instead of zero.

### 2b. Accounts from config

One new module, `src/accounts.ts`, owns reading, checking and writing the file. Everything in the table above asks it.

- `siblings.ts`, `claude2.ts` and `Codex2Adapter` go. `adapterFor(id)` finds the account, then its agent's adapter, and passes the account in.
- Catalog rows of an agent are a template. A new account gets the models that its own login lists, with the tier and efforts of the template, exactly as `codex2` does now. An agent that cannot list models copies the template. `claude2` keeps its own rows. Private lines for an ID still win.
- The built-in accounts are one constant in the same format, and include today's reserve order.
- Ledger events and leases gain an optional `agent`. The format version stays 1.
- Keys come from `secrets`, default `~/.config/agent-ops/secrets.env`. Built-in mode keeps the `tolong` path, and `adopt` writes that path down.
- Each Claude account gets its own worker folder. Existing ones keep theirs.
- `model_tests = false` skips the daily `smoke` step. The public benchmark refresh is separate. `adopt` writes `true`.

Commands: `fanout account list`, `add <agent> [--id --home --name --reserve --paid]`, `remove <id>`, and `adopt`, which writes all of today's built-in accounts, once. The first `add` on an old machine adopts first, so it cannot switch the others off. `remove` keeps the login, keys and history. Changes wait for running jobs to finish.

**Before publishing:** run the public v0.2.0 program, the new one without a config, and the new one after `adopt` against the same frozen copy of this laptop's data, and then dev1's. Compare the full list for every kind, public and private, with short and long briefs. The only allowed difference is the spending gap.

**Devices:** publish. dev2 updates by timer. Roll it back, then run `fanout update` by hand, because the timer does not retry a version it left. That closes phase 3. Then `adopt` on dev1 and wsl2. Accounts are not added or removed on them until the next version is out, so that a rollback always lands on a version that reads the config.

### 3. One contract for every agent

One table-driven test file runs each adapter against recorded output: not installed, two accounts kept apart (environment, folder, cooldown, ledger), no key in arguments, logs or incidents, a recorded success, each recorded failure classified, and unknown usage never shown as zero. Adding an agent without a fixture fails the test. Keep the provider tests that cover real differences. An old job result, lease and wait from v0.2.0 must finish under the new version.

### 4. Guided setup

`fanout setup`, from the approved prototype, with `@clack/prompts` built in. Until phase 5 there is no sharing or joining, so those questions are left out.

Setup runs before anything that writes: no lazy upkeep, no data folder, no proxy start.

1. Look for Codex, Claude Code, Antigravity and OpenCode, and whether each is signed in. Extra Codex and Claude folders beside the main one count as more accounts, unless they hold the same login. Fanout's own worker folders do not count.
2. Choose accounts. Claude Code starts unticked. If chosen, the user runs `claude setup-token` in another window and pastes the token in a hidden field. Setup never captures the output of a sign-in.
3. Choose which agents hand out work. Claude Code gets one skill link and two hooks. The others get one skill link.
4. Show every file it will change. Ask once.
5. Run one small job on a sample in a temporary folder, one attempt, short limit. A free model on trial may do it, and a success counts as its proof. Show the account, time, cost and the next account. With no account that can do it for free, say what to add.

One function returns the plan: each path, what happens to it, and any conflict. That is all the screen and `--json` show. Contents stay private, because settings files and the token can hold secrets.

Apply takes one lock, checks type, link target, mode and content again, and stops on a change. It saves a small pending note without secrets, then writes the token, the links and hooks, and the config last. A killed setup continues from the note before it shows any menu. Backups are made once. Hooks are added to `~/.claude/settings.json` only when the same command is not there, and the rest of the file stays as it was. A real folder, another link or an unusual file is a conflict for the user, never replaced under `--yes`.

Without a terminal it prints what to run and exits 2. `--yes` takes the signed-in accounts except Claude Code, never a paid one. A second run opens the menu, which uses the same `account add` and `remove`.

`install.sh` ends with "Next: fanout setup", and asks to start it when a person is there.

### 5. Words

README for a new user: install, setup, first job. The skill stops naming `codex2` and `claude2`, and says how to read the accounts. `docs/` and the user's guide get the config.

## Tests

- **Parity:** a captured copy of the maintainer's shape, with made-up names, gives the same ranked list from v0.2.0, in built-in mode and after `adopt`.
- A third Codex account from config alone: discovered, ranked after the second, cooled alone, shown on the board.
- Config deleted after a free job, and after a paid account was removed: nothing runs.
- A refused trial starts no worker.
- A fake token and a secret in existing settings never appear in the screen, JSON, logs or incidents, also after a crash.
- Bad files: wrong type, unknown agent, doubled alias, retired ID, a home outside the user's folder, a value that looks like a key.
- Setup through a real terminal: accept, cancel at each question, run again, 56 columns, no colour, no terminal. Cancelled before the summary, the home folder is the same byte for byte.
- Setup killed between two writes, then run again.
- The whole path from `install.sh` to a finished job in the offline container.
- No test reads the real home, network or accounts.

## Order

1 ships first. 2a, 2b and 3 ship together, then the devices move. 4 and 5 ship together, with the empty record for new machines. Each part gets an Opus review, and setup also gets the Muse testers in the container.

## Way back

`fanout update --rollback`. v0.2.0 ignores the config and uses its built-in accounts. Right after `adopt` that is the same set, which is why other changes wait for the next version.
