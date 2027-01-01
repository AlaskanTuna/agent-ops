---
name: fanout
description: Dispatch bulk mechanical chunks to cheap worker models from any harness with automatic fallback. Use fanout pick and fanout run. Replaces the per-backend *-fanout skills.
---

# Fanout

`fanout` is the routing name for `agent-ops`. It routes each chunk of bulk work to the right worker model, falls back on quota or credit walls, and records every job. The old `*-fanout` skills stay as the manual path.

Use `agent-ops setup` to configure this machine, `agent-ops doctor` to check it and `agent-ops usage` to see quotas. For shared instructions, docs, skills, model overrides and selected settings, check `agent-ops sync`. The source prints an `agent-ops join` command for the other machines. Accounts and keys stay local.

## 1. When

By kind, never by size. Mechanical, fully specified work only: transcribe, reformat, rename, summarize, extract, inventory, edit, refactor, test, issue, and `review` (a read-only second-opinion report you then check yourself). Never design work, and never let a worker's review stand in for your own verification.

## 2. Preflight

Run `command -v fanout`. If missing, stop and say so. Then run `fanout status --brief` and act on whatever it lists. Harnesses without hooks get status this way.

## 3. Ask the user once

Write the brief files first. Run `fanout pick --brief <f> --dir <d> --kind <k>`. Then ask one question naming the chunks, the `PICK` line, and the `PAID` line (the estimate of the first paid model in the chain, or "no paid model"). The answer covers automatic fallbacks, retries, and escalations of that dispatch.

## 4. Brief

A work order: name every file and say "and nothing else". Inputs as paths. Concrete output format. House rules. Preserve verbatim. Short report at the end. Add "Do not run git" and "Do not write report or notes files". Bundle related small files into one large brief: the picker sends only large briefs to ModelScope.

Workers run in a per-job worktree and cannot read other absolute paths (Claude Code workers are denied Read outside it). Pass reference files or dirs as `--attach <path>` (repeatable, 20 MB total): each is copied to `.fanout/inputs/<name>` before the worker starts, named in the brief, and left out of the patch. `fanout run` prints a `NOTE` when the brief mentions an existing outside path you did not attach. Outside Git, the folder is `.fanout/inputs-<job>` and the brief is changed to match. `FAILED no safe copy` means Git could not make the worktree and nothing ran: fix the repository, or choose a folder that it does not ignore. Pass `--in-place` only when the user agrees that the worker may edit their files directly. `--allow <tool>` is separate: it only adds a Claude Code `--allowedTools` entry, and other harnesses ignore it.

## 5. Dispatch

Run `fanout run --brief <f> --dir <d> --kind <k> --expect <harness>/<model>` with the harness and model copied from the `PICK` line. One background command per chunk, at most 6 at once, at most 3 to 6 heavy workers (memory). Workers do not run builds or e2e. For a chain that may take more than a few minutes use `--detach`, then call `fanout wait <job>` again and again (each call waits up to 9 minutes; exit 4 means still running). Whole-issue runs add `--timeout 7200 --max-turns 500`. `--model` is a starting point, `--pin` forbids fallback, `--public` and `--private` override the data class. When the user names a model as `<harness>/<model>` (for example "use omp/claude-fable-5-2 xhigh"), dispatch it as `fanout run --model <harness>/<model> --pin --effort <effort>`. Never call the harness CLI (`omp`, `codex`, `agy`, `opencode`) directly for delegated work: a raw call skips the isolated worker config, the time cap and the cost ledger. The `omp` harness runs Claude models on Anthropic API credits (real money, tier 3): its `COST` line is the cost OMP itself reports, cache writes included. On the Claude Code workers (`meta`, `river`, `openrouter-fanout`) the `COST` line is tokens times the catalog price, never the worker log's `total_cost_usd`: Claude Code does not know those models (`costBasis unknown`) and prices them at Opus rates, which overstates the bill about 50 to 100 times for Muse. Do not file an incident over that gap.
One agent can have several accounts, and each account is its own harness name with its own quota and cooldown. Run `agent-ops account list` to see the names on this machine. A machine without `~/.config/agent-ops/config.toml` has the built-in names, such as `codex` and `claude`. Pin one as `--model <account>/<model>`. An account marked `reserve` ranks after every other subscription account of its tier and before paid rows. Keep the main Claude account in reserve, because it spends the quota of the user's own sessions.

To add an account, the user signs in to a separate folder, then you run `agent-ops account add codex --id work --home ~/.codex-work`. A Claude account needs its own token from `claude setup-token`; the user saves it in the secrets file in their own terminal, never in the chat. Add `--paid` only when the user says that account may spend money.

`cc` is short for `claude` in `--model`, `--harness` and `--expect`. Another account can set its own short name with `--alias`. Output, the ledger and the private catalog use the full names. Model IDs take dashes: `cc/claude-opus-5-6`, not `5.6`.

## 6. Result block rules (hard)

For every `FALLBACK` line (including `not started`, a pre-start reroute) and every `COST` line, tell the user in the next message (fallback: from, to, why; cost: estimate and actual, calls and MC for per-call), then run `fanout ack <job>`. `ack` is refused while the chain still runs, so use `fanout wait`. Never present an estimate as an actual. `FAILED job_error` means the chunk is too large or malformed (split it). `FAILED no_effect` means the worker changed nothing, even after the one nudged retry that fanout makes on the same model (read `LOG=`, re-brief; `--no-nudge` turns the retry off). `NOTE worker says no change is needed: <reason>` means the retry answered `NO_CHANGE_NEEDED:`; the ledger still says `no_effect`, so check the claim yourself. `RETRY`, `NOTE`, and `DENIALS` are informational. A desktop notification repeats each `FALLBACK` and `COST` line, but the user still hears it from you.

## 6b. Report what went wrong

When something goes wrong that you did not expect, record it before you move on: a `FAILED` line, a fallback for no clear reason, a cost far above the estimate, a worker that did something odd, or a fanout command that errored or misbehaved. Run `fanout incident add --title "<short>" --what "<what happened, with the exact error text>" [--job <id>] [--kind dispatch|worker|cost|limit|tooling|other] [--severity low|medium|high] [--expected "<what you expected>"] [--tried "<what you already tried>"]`. Pass `--job` whenever a job is involved: it links the chain, logs and patch. Do not paste secrets or private file contents. Then tell the user the `INCIDENT` id. A crash inside fanout records itself. The user reviews with `fanout incident list` and `fanout incident show <id>`, and closes with `fanout incident resolve <id> --note "<fix>"`.

## 7. Verify, then record

Open `PATCH=` or `WORKTREE=`. Check artifacts against the brief (an exit code is not proof: agy exits 0 on timeout, opencode exits 0 having done nothing). Apply the patch yourself after review. Then run `fanout verdict <job> accepted|rejected`. On rejection write a new brief naming the defect and run `fanout run --escalate-from <job>`.

## 8. Benchmarks

When the user has fresh Arena WebDev or FrontierCode 2.0 figures, produce a CSV `name,metric,value,as_of` (metric `arena_webdev` or `frontiercode2`) and run `fanout benchmarks import <file>`.

## 9. Never

Paste keys. Hand-pick a `public-only` model for private data (the CLI refuses). Skip the ack. Run `fanout` from inside a worker (the CLI refuses a nested run).
