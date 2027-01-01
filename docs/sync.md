# Share your setup with your other machines

Set up one machine, the source. Every other machine joins with one command and then follows the source by itself.

## Start

On the source:

```sh
fanout sync init                # makes a private GitHub repository with gh
fanout sync init <address>      # or uses a private Git repository you have
```

It lists everything that will be shared and what is left out, then asks once. At the end it prints a `fanout join` command. Run that on each other machine, where fanout is installed:

```sh
fanout join ao1_...
```

Joining shows every file that differs and asks whether to keep yours or take the shared one. A replaced file is saved first. The code gives no access: the new machine makes its own key, and you allow it to read the repository. Sign in to your agents on each machine yourself.

## What is shared

- Instructions: `~/.claude/*.md`, `~/.claude/agents`, `~/.claude/commands`, `~/.agents/AGENTS.md`, and the instruction files of Codex, OpenCode and Gemini
- Documents in `~/.agents/docs`
- Whole skills in `~/.agents/skills`, `~/.claude/skills` and `~/.codex/skills`, with their scripts, and links between them
- Your changes to the model list, without billing

Logins, API keys, settings and accounts stay on each machine. So does `~/.config/agent-ops/local.md`: write notes about one machine there, and sync adds them to the end of its instructions.

A skill that is a link to a folder somewhere else, such as a project, is not shared. `fanout sync` says where it lives.

**Skills can run commands.** A machine that joins runs what the source shares. Join only your own machines, and keep the repository private.

## Every day

Each machine checks every 30 minutes, or once an hour when you use fanout on a machine without systemd. An edit is shared after 30 quiet minutes.

| Command                                  | Where         | What it does                                      |
| ---------------------------------------- | ------------- | ------------------------------------------------- |
| `fanout sync`                            | Both          | Shows the state and anything that needs you       |
| `fanout sync now`                        | Both          | Shares or fetches at once                         |
| `fanout sync undo`                       | Source        | Goes back to the version before, on every machine |
| `fanout sync ok <item>`                  | Source        | Shares a held item, in exactly this version       |
| `fanout sync code`                       | Source        | Prints the join command again                     |
| `fanout sync take <item>`, `keep <item>` | Other machine | Takes the shared version, or keeps yours          |
| `fanout sync pause`, `resume`, `leave`   | Both          | `leave` keeps every file                          |

## When something is held

One held item never stops the rest.

On a receiver, `fanout sync` shows how many of your versions it saved in
`~/.local/share/agent-ops/sync/backups/`. It keeps those backups indefinitely
and the ten newest routine backups.

- **Possible secret, or a login file.** The last shared version stays in use. Remove the secret, or run `fanout sync ok <item>` when it is harmless. A login file such as `.env` is never shared. With [gitleaks](https://github.com/gitleaks/gitleaks) installed, the check finds more.
- **You changed the file on another machine.** Your version stays until you `take` the shared one.
- **Many files disappeared at once.** Nothing is shared until you run `fanout sync now`.

## A lost source

On a machine that joined, run `fanout sync init --new-key`. It becomes the source with a new signing key. Then run the new `fanout join` command on the others. Until then they still trust the old key, so remove its access in the repository's settings.
