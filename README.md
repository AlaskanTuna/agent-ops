<a id="readme-top"></a>

<!-- PROJECT LOGO -->

<br />
<div align="center">
  <a href="https://github.com/AlaskanTuna/agent-ops">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="/docs/readme/banner-dark.png">
      <source media="(prefers-color-scheme: light)" srcset="/docs/readme/banner-light.png">
      <img src="/docs/readme/banner-light.png" alt="agent-ops: one dispatcher, every model. Model mascots in black suits and sunglasses line up like agents: Codex, Muse, Clawd at the centre, Gemini, DeepSeek and GLM.">
    </picture>
  </a>

  <h3>agent-ops</h3>

  <p>
    Route coding tasks across model providers, track usage and manage harness settings across machines.
    <br />
    <a href="#getting-started"><strong>Get Started &rarr;</strong></a>
    &middot;
    <a href="/fanout/README.md">Fanout guide</a>
    &middot;
    <a href="/maintenance/README.md">Maintenance guide</a>
    &middot;
    <a href="https://github.com/AlaskanTuna/agent-ops/issues/new?labels=needs-triage">Report a Bug</a>
    <br />
  </p>

[![Bun][bun-badge]][bun-url]
[![TypeScript][typescript-badge]][typescript-url]
[![DuckDB][duckdb-badge]][duckdb-url]
[![systemd][systemd-badge]][systemd-url]
[![Claude Code][claude-badge]][claude-url]
[![License][license-badge]][license-url]

</div>

<!-- TABLE OF CONTENTS -->

## Table of Contents

<details>
  <summary>Expand</summary>
  <ol>
    <li>
      <a href="#about-the-project">About The Project</a>
      <ul>
        <li><a href="#how-it-works">How It Works</a></li>
        <li><a href="#features">Features</a></li>
        <li><a href="#supported-workers">Supported Workers</a></li>
        <li><a href="#tech-stack">Tech Stack</a></li>
      </ul>
    </li>
    <li>
      <a href="#getting-started">Getting Started</a>
      <ul>
        <li><a href="#prerequisites">Prerequisites</a></li>
        <li><a href="#installation">Installation</a></li>
        <li><a href="#usage">Usage</a></li>
      </ul>
    </li>
    <li><a href="#signed-harness-maintenance">Signed Harness Maintenance</a></li>
    <li><a href="#license">License</a></li>
    <li><a href="#acknowledgments">Acknowledgments</a></li>
  </ol>
</details>

<!-- ABOUT THE PROJECT -->

## About The Project

agent-ops includes two tools you can install separately.

- **[fanout](/fanout/README.md)** runs a task such as a refactor, test or review through a worker CLI. It ranks eligible models, retries on another route when a limit intervenes and records attempts in a local ledger. Preview the route and estimated cost before dispatch. Check the result for fallback and billing details.
- **[agent-ops](/maintenance/README.md)** checks installed harnesses and skills. In the optional multi-machine setup, each Linux or WSL2 host fetches a signed policy from private Git storage, applies selected Codex and OMP preferences and keeps local backups.

<p align="right"><a href="#readme-top">&uarr;</a></p>

### How It Works

The diagram follows one `fanout` job from a lead agent to the worker and the ledger.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="/docs/readme/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="/docs/readme/architecture-light.svg">
  <img src="/docs/readme/architecture-light.svg" alt="agent-ops architecture: the developer asks a lead agent to fan out work; the fanout CLI ranks models from the catalog, runs worker CLIs per worktree against model providers, and appends events to a JSONL ledger that report hooks, daily upkeep and fanout report read.">
</picture>

The diagram is drawn with [Archify](https://github.com/tt-a1i/archify) from [architecture.json](/docs/readme/architecture.json).

1. **Pick.** Candidates are ranked by tier, then billing (subscription and free before paid), then estimated cost, then benchmark score. After 20 judged jobs for a model and task kind, your own success rate outranks the benchmarks.
1. **Run.** In a Git repository each attempt gets a fresh worktree. If none can be made, the job stops instead of editing your files. Private tasks exclude workers marked public-only.
1. **Fall back.** A limit puts the model or account in cooldown, with a backoff that doubles from 15 minutes to 4 hours, and the chunk moves on. Escalation increases effort before moving up a tier.
1. **Report.** The result block, a Claude Code Stop hook and a desktop toast all make sure the user hears about every fallback and every paid job.
1. **Maintain itself.** A daily systemd timer discovers new and retired models, refreshes Artificial Analysis benchmarks, smoke-tests new models and learns new error patterns from real failures.

<p align="right"><a href="#readme-top">&uarr;</a></p>

### Features

- **One command from any harness.** `fanout run` works the same from Claude Code, Codex, Gemini CLI, Antigravity or Copilot. A shared skill teaches the workflow.
- **Automatic fallback across harnesses**, with every hop reported and acknowledged.
- **Cost before and after** for USD credit (Meta, River, OpenRouter, Anthropic, OpenAI) and per-call billing (ModelScope Magicubes).
- **Fail open.** A broken ledger, DuckDB or upkeep never blocks a worker.
- **Private by default.** A repository with a private remote, or no remote, is private, checked anonymously so your own login cannot make it look public.
- **Append-only, schema-versioned JSONL ledger**, with `fanout report` analytics through DuckDB.
- **Self-maintaining catalog.** Private overrides take precedence over public defaults and discovered models. Keep overrides in `~/.config/agent-ops/catalog.csv`.

<p align="right"><a href="#readme-top">&uarr;</a></p>

### Supported Workers

| Harness           | Worker CLI                            | Billing                        |
| ----------------- | ------------------------------------- | ------------------------------ |
| codex             | `codex exec`, `CODEX_HOME=~/.codex`   | ChatGPT subscription           |
| codex2            | `codex exec`, `CODEX_HOME=~/.codex-2` | Second ChatGPT subscription    |
| agy               | Antigravity `agy -p`                  | Google subscription            |
| meta              | `claude -p` on Meta Model API         | USD credit                     |
| river             | `claude -p` through CLIProxyAPI       | USD credit                     |
| openrouter-fanout | `claude -p` through CLIProxyAPI       | OpenRouter USD credit          |
| modelscope        | `claude -p` through CLIProxyAPI       | Magicubes per call             |
| opencode          | `opencode run`                        | Free Zen and opencode-go       |
| omp               | `omp -p` for Claude and GPT           | Anthropic or OpenAI API credit |
| claude (`cc`)     | `claude -p` on a setup-token          | Main Claude subscription       |
| claude2 (`cc2`)   | `claude -p` on a setup-token          | Second Claude subscription     |

The two Claude accounts each need a long-lived token in `~/.config/tolong/secrets.env` (mode `600`). Run `claude setup-token` while signed in to that account, then save the result as `CLAUDE_OAUTH_TOKEN` for `claude` or `CLAUDE2_OAUTH_TOKEN` for `claude2`. `--model`, `--harness` and `--expect` also accept the short names `cc` and `cc2`; the private catalog takes full names only. Automatic routing holds both in reserve: `claude2` after the other subscription workers of its tier, then `claude`, then paid workers.

OMP selects the API provider from the requested model. Configure credentials locally for each provider you use. The worker requires an active catalog entry and the corresponding key. Fanout tracks OMP costs and account cooldowns separately for Anthropic and OpenAI. The Codex subscription routes use their own login profiles.

<p align="right"><a href="#readme-top">&uarr;</a></p>

### Tech Stack

- [Bun](https://bun.sh/) and TypeScript for the fanout bundle
- Python 3.11+, Git and OpenSSH for optional signed maintenance
- [DuckDB](https://duckdb.org/) for analytics over the JSONL ledger
- Separate systemd user timers for fanout upkeep and signed maintenance
- Claude Code hooks for the report check

<p align="right"><a href="#readme-top">&uarr;</a></p>

<!-- GETTING STARTED -->

## Getting Started

The steps below install fanout. For the optional settings service, see [Signed Harness Maintenance](#signed-harness-maintenance).

### Prerequisites

- Linux or WSL2 with a systemd user session
- [Bun](https://bun.sh/) 1.4 or later
- [DuckDB](https://duckdb.org/) CLI 2.0 or later, for `fanout report`
- At least one configured worker CLI, such as `codex`, `agy`, `claude`, `omp` or `opencode`. Proxied routes also require [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI).

<p align="right"><a href="#readme-top">&uarr;</a></p>

### Installation

1. Clone the repository and install its development tools.

   ```sh
   git clone https://github.com/AlaskanTuna/agent-ops.git
   cd agent-ops
   bun install
   ```

1. Build a copy and run the installer from the directory printed by the build. The installer links `fanout` onto `PATH`, adds the skill links and enables the daily upkeep timer.

   ```sh
   bash fanout/install/build.sh
   bash ~/.local/lib/agent-ops/fanout/BUILD_ID/install.sh  # replace BUILD_ID with the printed ID
   ```

1. Check the install.

   ```sh
   fanout doctor
   bash ~/.local/lib/agent-ops/fanout/current/verify.sh --live
   ```

1. To refresh benchmarks daily, provide an optional [Artificial Analysis](https://artificialanalysis.ai/data-api) key as `AA_API_KEY` in the upkeep service environment. Keep API keys outside the repository.

<p align="right"><a href="#readme-top">&uarr;</a></p>

### Usage

In any harness, ask the agent to fan the work out, for example "fanout this: convert each file in `docs/old/` to the template in `docs/TEMPLATE.md`". The agent picks the model, asks you once, runs the workers and reports back.

To preview a job from a shell, put the instructions in `brief.md` and run the first command. Choose one of the two run modes after reviewing the estimate.

```sh
fanout pick --brief brief.md --dir . --kind edit          # the ranked chain and any cost estimate
fanout run  --brief brief.md --dir . --kind edit          # run one chunk
fanout run  --brief brief.md --dir . --kind edit --detach # long jobs; then: fanout wait <job>
fanout status                                             # cooldowns, new models, anything unreported
fanout report --since 30d                                 # success rate and cost per model
fanout usage                                              # quota and credit left on every account
fanout insights                                           # context use, this week against last week
```

Tier 1 covers `transcribe`, `reformat`, `rename`, `summarize`, `extract` and `inventory`. Tier 2 covers `edit`, `refactor`, `test`, `issue` and `review`. Use `review` for a read-only second opinion. See the [fanout guide](/fanout/README.md) for the data layout, catalog layers and adapter setup.

<p align="right"><a href="#readme-top">&uarr;</a></p>

## Signed Harness Maintenance

The [maintenance guide](/maintenance/README.md) covers the publisher, a Linux peer and additional workstations. Set up the signing key, read-only access for each host and the local launcher before using these commands. See [automatic releases](/maintenance/README.md#automatic-releases) for the soak and rollback procedure.

```sh
agent-ops doctor --offline --json  # inspect the local inventory without a network call
agent-ops devices                  # check enrolled machines from the publisher
agent-ops sync --dry-run --all     # verify the policy and preview affected files
agent-ops review --all             # inspect cached skill update candidates
```

Each host checks for work on its own systemd timer. An optional Windows task starts WSL2 at sign-in and daily. Routine maintenance needs no GitHub Actions runner or model calls. Keep credentials, session history and backup files on their host. The service reports third-party skill updates for review and applies only supported settings from the signed policy.

<p align="right"><a href="#readme-top">&uarr;</a></p>

<!-- LICENSE -->

## License

Distributed under the Apache License 2.0. See [LICENSE](/LICENSE) for more information.

<p align="right"><a href="#readme-top">&uarr;</a></p>

<!-- ACKNOWLEDGMENTS -->

## Acknowledgments

- Benchmark data: [Artificial Analysis](https://artificialanalysis.ai/), required attribution for use of their free API; [Arena](https://arena.ai/) WebDev and FrontierCode 2.0 scores imported by hand
- The agent setup of [m1kulabs](https://github.com/m1kulabs) projects, which this repository follows
- [Matt Pocock's skills](https://github.com/mattpocock/skills) and [Shields.io](https://shields.io)
- The banner is a fan rendition of model mascots (Clawd, Codex, Muse, Gemini, DeepSeek and GLM) in agent suits. agent-ops is not affiliated with or endorsed by any model provider

<p align="right"><a href="#readme-top">&uarr;</a></p>

<!-- MARKDOWN LINKS & IMAGES -->

[bun-badge]: https://img.shields.io/badge/Bun-000000?style=for-the-badge&logo=bun&logoColor=white
[bun-url]: https://bun.sh/
[typescript-badge]: https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white
[typescript-url]: https://www.typescriptlang.org/
[duckdb-badge]: https://img.shields.io/badge/DuckDB-FFF000?style=for-the-badge&logo=duckdb&logoColor=black
[duckdb-url]: https://duckdb.org/
[systemd-badge]: https://img.shields.io/badge/systemd-201A26?style=for-the-badge&logo=linux&logoColor=white
[systemd-url]: https://systemd.io/
[claude-badge]: https://img.shields.io/badge/Claude_Code-D97757?style=for-the-badge&logo=claude&logoColor=white
[claude-url]: https://docs.anthropic.com/en/docs/claude-code
[license-badge]: https://img.shields.io/badge/License-Apache_2.0-blue?style=for-the-badge
[license-url]: /LICENSE
