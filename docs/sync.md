# Share your setup with your other machines

Set up one machine, the source. Every other machine joins with one command and then follows the source by itself.

## Start

On the source:

```sh
agent-ops sync init                # makes a private GitHub repository with gh
agent-ops sync init <address>      # or uses a private Git repository you have
```

It lists everything that will be shared and what is left out, then asks once. At the end it prints an `agent-ops join` command. Run that on each other machine, where agent-ops is installed:

```sh
agent-ops join ao1_...
```

Joining lists the files and settings that differ. It shows setting names without values. You can keep your copies or take the shared ones. A replaced file is saved first. The code gives no access: the new machine makes its own key, and you allow it to read the repository. Sign in to your agents on each machine yourself.

## What is shared

- Instructions: `~/.claude/*.md`, `~/.claude/agents`, `~/.claude/commands`, `~/.agents/AGENTS.md`, and the instruction files of Codex, OpenCode and Gemini
- Documents in `~/.agents/docs`
- Whole skills in `~/.agents/skills`, `~/.claude/skills` and `~/.codex/skills`, with their scripts, and links between them
- Your changes to the model list, without billing
- Selected Codex and OMP settings

Logins, API keys, accounts, the Codex model, permissions, sandbox, hooks and MCP server definitions stay on each machine. So does `~/.config/agent-ops/local.md`: write notes about one machine there, and sync adds them to the end of its instructions.

A skill that is a link to a folder somewhere else, such as a project, is not shared. `agent-ops sync` says where it lives.

**Skills can run commands.** A machine that joins runs what the source shares. Join only your own machines, and keep the repository private.

## Shared settings

The source reads two local files. It puts only these settings in the signed item `.config/agent-ops/settings.shared.json`. The config files stay on the machine.

- Codex shares `model_verbosity`, `developer_instructions` and the names of disabled MCP servers and skills from `~/.codex/config.toml`. A home path in the instructions travels as `@HOME@` and expands to the receiving machine’s home.
- OMP shares the `default`, `smol` and `slow` model roles and `enabledModels` from `~/.omp/agent/config.yml`.

Sync edits only existing configs. It skips missing skills and servers. It keeps Playwright and Chrome DevTools available when `browsermcp` is missing or off. OMP skips models whose provider has no key in `~/.omp/agent/models.yml` and leaves their roles alone.

After join, sync checks each setting separately. It records matching values and updates missing settings or values it last wrote. Your other edits stay in place. For example, `agent-ops sync` can report `Codex: model_verbosity` while updating the instructions. When the source drops a setting, sync leaves your value in place and forgets it.

Choose one of these commands for the **whole settings item**.

```sh
agent-ops sync keep .config/agent-ops/settings.shared.json
agent-ops sync take .config/agent-ops/settings.shared.json
```

Before editing a config, sync saves a private backup with mode `600`. It checks the parsed result and retries once if another program changes the file. On the source, `agent-ops sync undo` uses the same checks and backups. On a receiver, `~/.local/share/agent-ops/sync/settings-state.json` stores hashes for the next comparison.

## Every day

Each machine checks every 30 minutes, or once an hour when you use fanout on a machine without systemd. An edit is shared after 30 quiet minutes.

| Command                                     | Where         | What it does                                      |
| ------------------------------------------- | ------------- | ------------------------------------------------- |
| `agent-ops sync`                            | Both          | Shows the state and anything that needs you       |
| `agent-ops sync now`                        | Both          | Shares or fetches at once                         |
| `agent-ops sync undo`                       | Source        | Goes back to the version before, on every machine |
| `agent-ops sync ok <item>`                  | Source        | Shares a held item, in exactly this version       |
| `agent-ops sync code`                       | Source        | Prints the join command again                     |
| `agent-ops sync take <item>`, `keep <item>` | Other machine | Takes the shared version, or keeps yours          |
| `agent-ops sync pause`, `resume`, `leave`   | Both          | `leave` keeps every file                          |

## When something is held

One held item never stops the rest. If a receiver reports an unknown item, update agent-ops there. From v0.2.5 or older, update the receivers before the source: those versions refuse a setup with Codex or OMP settings and say `Invalid setup manifest`. After a rollback to one of them, sync stops until you update again. The receiver checks the signature and all paths before skipping unfamiliar items.

On a receiver, `agent-ops sync` shows how many of your versions it saved in
`~/.local/share/agent-ops/sync/backups/`. It keeps those backups indefinitely
and the ten newest routine backups.

- **Possible secret, or a login file.** The last shared version stays in use. Remove the secret, or run `agent-ops sync ok <item>` when it is harmless. A login file such as `.env` is never shared. With [gitleaks](https://github.com/gitleaks/gitleaks) installed, the check finds more.
- **You changed the file on another machine.** Your version stays until you `take` the shared one.
- **Many files disappeared at once.** Nothing is shared until you run `agent-ops sync now`.

## A lost source

On a machine that joined, run `agent-ops sync init --new-key`. It becomes the source with a new signing key. Then run the new `agent-ops join` command on the others. Until then they still trust the old key, so remove its access in the repository's settings.
