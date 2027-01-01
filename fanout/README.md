# Fanout

One CLI dispatches a chunk of bulk work to the right worker model from any harness, falls back automatically on quota and credit walls, and records every job in an append-only ledger.

Contents

1.  [Install](#install)
1.  [Commands](#commands)
1.  [Data layout](#data-layout)
1.  [Catalog layers](#catalog-layers)
1.  [OMP provider routing](#omp-provider-routing)
1.  [Account quotas and API spend](#account-quotas-and-api-spend)
1.  [How to add an adapter](#how-to-add-an-adapter)
1.  [Upkeep](#upkeep)

## Install

Build from the repository root. Replace `BUILD_ID` with the build ID printed by the first command.

```bash
bash fanout/install/build.sh
bash ~/.local/lib/agent-ops/fanout/BUILD_ID/install.sh
```

To build the single download instead, which needs neither Bun nor DuckDB on the machine that runs it:

```sh
bun fanout/install/compile.ts --out <dir>   # the program, lib/, hooks, skill and units
bash fanout/install/clean/run.sh            # build it and use it in a clean Ubuntu container
```

Nothing installs this download yet. Devices still use the bundle above.

The installer links the built copy onto `PATH`, adds the skill links, and wires a daily upkeep timer. Roll back by running an older build's `install.sh`.

## Commands

- `fanout pick --brief <f> --dir <d> --kind <k>` — show the ranked chain.
- `fanout run --brief <f> --dir <d> --kind <k> --expect <h>/<m>` — run it.
- `fanout wait <job>` — block up to 9 minutes for a detached chain.
- `fanout status [--brief]`, `fanout ack <job>`, `fanout verdict <job> accepted|rejected`.
- `fanout report [--since 30d]` — DuckDB analytics over the ledger.
- `fanout usage [--watch [minutes]] [--json]` — inspect [account quotas and API spend](#account-quotas-and-api-spend). Watch mode defaults to ten minutes.
- `fanout insights [--since 7d]`: how much context Claude Code sessions read, this period against the one before, plus success, cache hits and cost per worker harness. The single download keeps an index of these counts in `<data dir>/index`, so a repeat run reads only the transcripts that changed. It stores no message text. Delete it at any time.
- `fanout doctor`, `fanout upkeep`, `fanout benchmarks import <file>`.

## Data layout

Runtime data lives under `~/.local/share/agent-ops/fanout/` (`events/`, `learned/`, `run/`, `logs/`, `worktrees/`, `patches/`, `smoke/`, `mined/`, `status.json`, `errors.log`). `FANOUT_HOME` overrides it. Never commit ledger data.

## Catalog layers

`~/.config/agent-ops/catalog.csv` (private) over `fanout/catalog/catalog.default.csv` (public data only) over auto-discovered rows. A private row overrides only its non-empty cells; `model` of `*` applies to a whole harness. Change a tier, retire a model, or add a note in the private file, never in the repo.

## OMP provider routing

Use the same `omp` harness for both paid providers. The worker uses an isolated profile under `omp-agent/` in the fanout data directory. Each job receives only the key for its selected provider. Configure credentials locally on each machine, outside the repository.

| Fanout model   | OMP receives         | Credential source                                                                                                       |
| -------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `omp/claude-…` | `anthropic/claude-…` | First valid `claude-api-key` entry in `~/.cli-proxy-api/config.yaml`. Set `FANOUT_PROXY_DIR` to override the directory. |
| `omp/gpt-…`    | `openai/gpt-…`       | `~/.config/tolong/omp-openai.key` (mode `600`), falling back to `OPENAI_API_KEY` when the file is empty or unreadable.  |

1.  Install a provider-aware build before adding GPT rows to a shared catalog. Older builds send all OMP models to Anthropic.
1.  Use the bare model ID in the `model` column. For a new paid route, specify `harness=omp`, `billing=paid`, `status=active`, supported efforts, tier, `price_in` and `price_out`. Add `price_cached` when available. Use USD per million tokens for these prices. Discovery includes GPT IDs already named in the catalog and checks the newest supported Claude families.
1.  Preview selection with `fanout pick --brief <file> --dir <dir> --kind review --model omp/<model> --pin --all`. Check the model, billing and status. A pick runs no inference. It cannot verify the provider accepts the key.

The adapter skips candidates with an unsupported model family, an inactive or missing catalog entry, or a missing provider key. Account limits for a specific OMP model cool down that provider's routes. An Anthropic limit leaves OpenAI routes available and vice versa. Harness-wide limits still cover both providers.

## Account quotas and API spend

`fanout usage` records snapshots in `usage/YYYY-MM.jsonl`. The board reads subscription windows through each CLI. It shows Claude model windows such as Fable whenever reported. The **Runs Out** estimate weights recent days more heavily for weekly quotas and uses the current window for five-hour quotas.

Fanout pins `CODEX_HOME` for worker launches and quota checks, including calls from a nested session. The `codex` account uses `~/.codex` and `codex2` uses `~/.codex-2`. They have separate quota and cooldown records. So do `claude` (short name `cc`) and `claude2` (`cc2`), which need [one token each](/README.md#supported-workers). OpenAI API spend belongs to OMP's `openai-api` row.

OpenRouter supplies provider readings through its API. AgentRun uses its configured CLI. For Meta, River and the two OMP providers, monthly spend comes from this machine's ledger. OMP reports costs in assistant message usage. Set a balance in USD with `fanout usage --credit openai-api=20` if the provider currently shows $20 left. Use `anthropic-api`, `meta` or `river` for the other rows. Fanout saves the amount and timestamp in `~/.config/agent-ops/usage.json` and subtracts subsequent local spend. Refresh the baseline after top-ups or activity outside this ledger, including another machine sharing the key.

## How to add an adapter

Add `fanout/src/adapters/<name>.ts` implementing the adapter contract (`fanout/src/adapters/types.ts`): build the argv, classify the outcome, read usage, list models, preflight. Add `fanout/patterns/<name>.json` with the error rules, catalog rows, and CLI-level tests with stub executables on `PATH`.

## Upkeep

`fanout upkeep` runs daily from a systemd timer. It uses only free or subscription models, never spends paid USD, and refreshes benchmarks, learned patterns, and the auto catalog.

[Harness maintenance](/maintenance/README.md) has a separate installer and timer. It checks signed preferences and local skill inventories. It leaves fanout dispatch, quota accounting and API credentials under their existing owners. See [automatic releases](/maintenance/README.md#automatic-releases) for the soak and rollback procedure.

Benchmark data: [Artificial Analysis](https://artificialanalysis.ai/).
