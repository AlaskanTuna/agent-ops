# agent-ops onboarding

Status: proposed. Part of the [product direction](2027-01-01-product-direction-design.md). Setup is built in phase 4, sharing and joining in phase 5.

## Intent

A new user installs agent-ops, answers a few questions and sees one real job finish. A second machine gets the same setup by pasting one command. Nobody edits a config file.

The look follows the Vercel Skills CLI: one connected line, one question at a time, answers that fold away, and a summary before anything is written.

## Approaches

|      | 1. Guided prompts (chosen)                                     | 2. Full-screen terminal app                             | 3. Commands and a guide         |
| ---- | -------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------- |
| Good | Familiar, works over SSH, leaves a readable record             | Can show everything at once                             | Least to build                  |
| Bad  | One direction only, so changing an answer means starting again | More code, harder with small windows and screen readers | The user must know what to type |

## The journeys

| Journey                       | Command                                           | Questions                                              |
| ----------------------------- | ------------------------------------------------- | ------------------------------------------------------ |
| First machine, one agent      | `agent-ops setup`                                 | Confirm, test job, share                               |
| First machine, several agents | `agent-ops setup`                                 | Start, accounts, agents, confirm, test job, share      |
| Share                         | `agent-ops sync init`, or the last setup question | Where, what, confirm                                   |
| Another machine               | `agent-ops join <code>`                           | One per file that differs, accounts, confirm, test job |
| Come back later               | `agent-ops setup`                                 | A menu of changes                                      |

Running `agent-ops` with no config shows the start screen and points to `setup`. The install script offers to start it.

### First machine

1. **Look.** Find supported agents and whether each is signed in. Name the command for any that is not. Do not list every agent that is missing.
2. **Accounts.** Tick the signed-in ones. Claude Code starts unticked, because it shares a limit with the user's own sessions. If chosen, it opens its own sign-in. Skip this step when there is only one account.
3. **Agents that hand out work.** Say what each one adds, such as one skill and two hooks.
4. **Summary.** List every file it will create or change, the timer, and "Paid APIs: none". Ask once.
5. **Test job.** One small job that only reads. Show which account ran it, the time, the cost and which account is next if that one hits its limit.
6. **Share.** Offer it, with No as the default.

The ending gives one sentence to say to an agent.

### Share

Offer a new private GitHub repository when `gh` is signed in, or take any Git address. Show what is shared, what never is, and what needs doing by hand. Mark skills that can run commands. Say that later edits reach the other machines by themselves. End with the join command.

### Another machine

1. **Check the code.** It holds the repository address, the setup ID, the full key fingerprint, the key number, the revision and the manifest hash. It is about 150 characters, so it is copied, not typed. An old code is refused with the command that makes a new one. It gives no access by itself.
2. **Get read access.** If `gh` is signed in, add a read-only key for this machine. If not, show one `agent-ops sync allow` command to paste on the first machine. There is no server between them, so a short pairing code is not possible.
3. **Differences.** For each file that differs, take the shared one, keep mine, or show the difference. Back up before replacing.
4. **Accounts, summary, test job,** as on the first machine. The summary names anything that is waiting for an agent that is not installed.

## Rules

- **Nothing is written before the summary is accepted.** The exception is a sign-in the user starts. Cancelling earlier says "Nothing was changed."
- **Stopping later is safe.** Running `setup` again continues from what is already done.
- **Paid providers are never part of first setup.** They live in the menu, and each needs an explicit yes.
- **Keys** are typed into a hidden field or a browser sign-in. They are never printed, logged or put in the join code.
- **Without a person at the keyboard,** nothing waits for an answer. `setup --yes` accepts only safe defaults, and `--json` prints the plan. An agent gets the exact flags to use. `--yes` never adds a paid provider, starts sharing or replaces a file that differs.
- **Errors** say what failed, why, and the next command.

## Look and words

- `@clack/prompts`, the same library the Skills CLI uses, MIT licensed.
- The large name shows at 74 columns or wider. Below that it is plain text. Text wraps to the window.
- Colour carries no meaning alone. `NO_COLOR` works. No emoji.
- Say "agent", "account", "setup" and "machine". Avoid "harness", "provider", "publisher" and "revision" on screen.

## Done when

- On a clean Linux container with one fake agent, a script finishes setup and a test job in under 5 minutes without editing a file.
- Tests drive each journey through a real terminal: accept, cancel at every step, run again, 56 columns, no colour, and no terminal at all.
- Cancelling before the summary leaves the home folder unchanged, byte for byte.
- Three outside users finish without help (phase 7).

## Left to the builder

Exact wording, spinner timing, flag names and the encoding of the join code.
