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

`siblings.ts` already has the right model: same rows, separate quota, ledger key and cooldown. This phase fills it from a file and applies it to every agent.

## The config

`~/.config/agent-ops/config.toml`, mode 0600, read with Bun's own TOML parser.

```toml
version = 1
secrets = "~/.config/agent-ops/secrets.env"
model_tests = false          # the daily tests use quota
retired = []                 # IDs of removed accounts, never used again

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
- A paid agent without `paid = true` is refused, with the exact command that allows it.
- An invalid file stops routing with the line and the fix. It never falls back to other accounts.
- **No file:** on a machine that already has a job ledger, today's built-in accounts keep working, so the automatic update changes nothing. On a new machine, `run`, `pick` and `upkeep` say to run `fanout setup`.

## Tasks

### 1. Herdr Chibi reads any account list

Its own repository and release, before agent-ops sends anything new. `fanout usage --json` entries gain `name` and `agent`. Chibi shows each subscription entry in the given order. Without those fields it uses today's five names, so old and new versions work in any pairing. The sidebar matches an agent by `agent`, not by a name list. The panel grows with the rows, and the cast gets the height that is left. When there is not enough room, it shows the accounts with the least quota left and says how many it left out.

### 2. Accounts from config

One new module, `src/accounts.ts`, owns reading, checking and writing the file. Everything in the table above asks it.

- `siblings.ts`, `claude2.ts` and `Codex2Adapter` go. `adapterFor(id)` finds the account, then its agent's adapter, and passes the account in.
- A second account with no catalog rows of its own copies the rows of its agent, as `codex2` does now. `claude2` keeps its own rows. Private catalog lines for an ID still win.
- The built-in accounts are one constant in the same format, and include today's reserve order.
- Ledger events gain `agent`. Old events without it still load.
- Keys come from `secrets`, default `~/.config/agent-ops/secrets.env`. Built-in mode keeps the `tolong` path.
- Each Claude account gets its own worker folder. Existing ones keep theirs.
- `model_tests = false` skips the daily `smoke` and `benchmarks` steps.

Commands: `fanout account list`, `add <agent> [--id --home --name --reserve --paid]`, `remove <id>`, and `adopt`, which writes today's built-in accounts to the file, leaving out those that are not set up here. `remove` retires the ID and keeps the login, keys and history.

Release it as its own version. Then on dev2, dev1 and wsl2: let the timer install it, and prove a rollback and another update on dev2, which closes phase 3. Save `pick --all` for every kind, run `adopt`, and compare. They must be equal.

### 3. One contract for every agent

One table-driven test file runs each adapter against recorded output: not installed, two accounts kept apart (environment, folder, cooldown, ledger), no key in arguments, logs or incidents, a recorded success, each recorded failure classified, and unknown usage never shown as zero. Adding an agent without a fixture fails the test. Keep the provider tests that cover real differences.

### 4. Guided setup

`fanout setup`, from the approved prototype, with `@clack/prompts` built in. Until phase 5 there is no sharing or joining, so those questions are left out.

1. Look for Codex, Claude Code, Antigravity and OpenCode, and whether each is signed in. Extra Codex and Claude folders beside the main one count as more accounts.
2. Choose accounts. Claude Code starts unticked. If chosen, run `claude setup-token` in the same terminal, then take the token in a hidden field.
3. Choose which agents hand out work. Claude Code gets one skill link and two hooks. The others get one skill link.
4. Show every file it will change. Ask once.
5. Run one small job that only reads a sample folder. Show the account, time, cost and the next account.

One function returns the plan as data: the files, their new content and the hash of what was there. The screen prints it, `--json` prints it, and one apply step writes it. Apply stops if a file changed since the plan was made. It keeps a backup, writes each file in one step, and merges hooks into `~/.claude/settings.json` without touching anything else. Applying twice changes nothing.

Without a terminal it prints what to run and exits 2. `--yes` takes the signed-in accounts except Claude Code, never a paid one. A second run opens the menu.

`install.sh` ends with "Next: fanout setup", and asks to start it when a person is there.

### 5. Words

README for a new user: install, setup, first job. The skill stops naming `codex2` and `claude2`, and says how to read the accounts. `docs/` and the user's guide get the config.

## Tests

- **Parity:** a captured copy of the maintainer's shape, with made-up names, gives the same ranked list in built-in mode and after `adopt`.
- A third Codex account from config alone: discovered, ranked after the second, cooled alone, shown on the board.
- Bad files: wrong type, unknown agent, doubled alias, retired ID, a home outside the user's folder, a value that looks like a key.
- Setup through a real terminal: accept, cancel at each question, run again, 56 columns, no colour, no terminal. Cancelled before the summary, the home folder is the same byte for byte.
- Setup killed between two writes, then run again.
- The whole path from `install.sh` to a finished job in the offline container.
- No test reads the real home, network or accounts.

## Order

1 ships first. 2 and 3 ship together, then the devices move. 4 and 5 ship together. Each part gets an Opus review, and setup also gets the Muse testers in the container.

## Way back

`fanout update --rollback`. v0.2.0 ignores the config file and uses its built-in accounts, so a rollback needs no other step. An account that only the config knows is then not used.
