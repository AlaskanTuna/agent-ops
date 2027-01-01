# One program: plan

Phase 6 of the [product direction](../specs/2027-01-01-product-direction-design.md).

**Goal:** one program, one command, no Python. `agent-ops` is the command, and `fanout` keeps working as its alias.

**Done when:** `maintenance/` is gone, each case in its tests has a new test or a written reason why not, and the maintainer's three devices run only the new program.

## What the Python still does

Releases, docs, skills and the model list have moved. What is left is one job: a few Codex and OMP settings. The rest is deleted: the laptop publisher and its soak, the release receiver, the docs receiver and publisher, the skill inventory, the tool probes, the skill-update checker, and `agent-ops devices`. `agent-ops sync` shows the state of a machine, and a source keeps no list of machines.

## Settings as one shared item

- **Item:** `.config/agent-ops/settings.shared.json`, a file item like any other. The source makes it from its own configs when it scans. It is checked for secrets, signed, held, undone and backed up like the rest.
- **Codex,** from `~/.codex/config.toml`: `model_verbosity`, `developer_instructions`, the names of MCP servers that are turned off, and the skills that are turned off.
- **OMP,** from `~/.omp/agent/config.yml`: the `default`, `smol` and `slow` roles, and `enabledModels`.
- **Nothing else.** The model, sandbox, permissions, hooks, MCP definitions, accounts and paths stay on each machine.
- **Applying is per setting,** with the rule that files follow. Equal: record it. Same as what sync last wrote, or not set: write it. Anything else: the user's own value stays, and `sync` names the setting. `take` and `keep` work on `.config/agent-ops/settings.shared.json` as a whole. A setting that the source drops is left as it is and forgotten.
- **First join:** a setting that is different is a difference like any other.
- **Only an existing config is edited,** and only the lines of that setting. Comments, order and line endings stay. The result is parsed and must equal the expected settings before it replaces the file. If the file changed meanwhile, for example because Codex wrote to it, try once more and then hold.
- **Skip what does not fit:** an MCP server or skill that this machine does not have, browser tools when `browsermcp` is missing or off (they are the fallback), and OMP models of a provider without a key here. An OMP role whose model is skipped stays as it is.
- **An older source or receiver:** from this release on, a receiver leaves out an item ID it does not know and says that it needs an update, instead of refusing the whole setup. The signature covers the manifest as before.

## One command

- The installer and the updater link `~/.local/bin/agent-ops` and `~/.local/bin/fanout` to the same program. An `agent-ops` link that leads to the old Python launcher is replaced only after that launcher's timer is off. Any other file with that name is left alone, with a message.
- Usage, messages and guides say `agent-ops` for `setup`, `account`, `sync`, `join`, `update`, `doctor` and `usage`. Routing keeps saying `fanout run`, `fanout pick`, `fanout wait` and so on: the agent skill and users' habits use it.
- Nothing else is renamed: folders, units, environment variables, the ledger and the repository stay.

## Deleted

`maintenance/`, its CI job and its guide, the catalog push in `fanout/src/upkeep/sync.ts` with `sync-hosts`, the transcript mining tool, the old build installer parts that only `maintenance/` used, and the README section on signed maintenance.

## Moving the devices

One at a time: dev2, dev1, then the source.

1. Keep the backup from phase 5. Compare Codex and OMP configs before and after: byte for byte the same is the expected result.
2. Turn off `agent-ops-maintain.timer`, remove the old units and the old launcher link, and link `agent-ops` to the program.
3. On the source, point the Windows sign-in task at `agent-ops-sync.service`.
4. Leave `~/.local/state/agent-ops`, the old builds and the `agent-ops-config` repository in place until the user says otherwise.

**Way back:** the old units and links are in the phase 5 backup.
