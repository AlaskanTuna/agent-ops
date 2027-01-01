# One download: phase 2 plan

Spec: [product direction](../specs/2027-01-01-product-direction-design.md), phase 2.

**Done when:** every command, background job and hook works on a clean machine with no Bun and no DuckDB.

## Limits

- The current release flow still ships the JavaScript bundle to live devices until phase 3. Its archive must stay under 20 MB. So `build.sh`, `bundle.sh` and the `fanout.js` layout keep working, and DuckDB stays out of that bundle.
- The compiled program is a second build output. Nothing installs it on a live device in this phase.
- No new behavior in `pick`, `run` or the ledger.

## Facts from the test on 1 January 2027

- In a compiled program `process.argv[1]` is `/$bunfs/root/<name>`. Restarting with `[execPath, argv[1], ...args]` passes that path as the first argument and breaks background jobs.
- `process.execPath -e <code>` does not work in a compiled program. It runs the program itself.
- `import.meta.dir` is `/$bunfs/root`, so files beside the program must be found from `process.execPath`.
- A build plugin that loads `lib/duckdb.node` from beside the program works on Ubuntu 22.04 and Debian 12 without Bun or DuckDB. `libduckdb.so` is found through `$ORIGIN`. It needs glibc 2.25.
- With `lib` missing, only the report fails.

## Tasks

### 1. Restart itself correctly

New `fanout/src/self.ts`: `selfArgv(args)` returns `[execPath, ...args]` when compiled and `[execPath, script, ...args]` otherwise. `programDir()` returns the folder beside the program. Use them in `run.ts`, `upkeep/lazy.ts` and `build.ts`.

Test: a compiled program runs a detached job with the fake harness to the end, and lazy upkeep starts.

### 2. Remove `-e` scripts

Two hidden commands replace the inline code in `proxy.ts` and `modelscope.ts`: `__probe-tcp <port> <budget-ms>` and `__probe-models`. The token stays in the child's environment and never in its arguments. The hidden commands do not start lazy upkeep and do not appear in help.

Test: port open, port closed, and opened during the wait. Model list with a good token, a refused token and bad JSON. Each runs from source and compiled.

### 3. DuckDB from beside the program

`duckdb.ts` starts a separate process, `__query`, which reads SQL from stdin and prints JSON rows. It gets `PATH` and nothing else from the environment. Limits: 2 threads, 1 GB memory, 2 GB temporary disk space, no extension downloads.

DuckDB reserves buffers for the longest allowed line in each thread. With the current 200 MB line limit, `insights` ran out of memory at 512 MB, 1 GB and 1.5 GB on 2.5 GB of real transcripts. With a 32 MB line limit and insertion order off, it finished in 5 seconds under 1 GB. The longest real line was 4.5 MB. So `insights.sql` uses 32 MB.

Order: the library beside the program, then the `duckdb` command on `PATH`. The second keeps today's bundle working and goes away in phase 3. Separate messages for "not available" and "the query failed", because today both say DuckDB is missing.

Test: both paths give the same `report` and `insights` output on the same data. A missing or damaged library fails only the report. `pick` and `run` never load it.

### 4. Report index

One DuckDB file under the data folder, used by `insights`. It stores session, time, model and token totals per response, never prompt text. Each source file is recorded with its size, modified time and inode. A file that grew is read again, and a file that was replaced, shortened or deleted has its rows removed first. A second process waits up to 5 seconds, then says the index is busy. A damaged index is deleted and rebuilt.

One response can appear in several files, so grouping by message id happens when reading, not when storing.

Test: after appending, shortening, replacing and deleting files, the output matches a full rebuild. No prompt text is in the index file.

### 5. Build and clean-machine check

`fanout/install/compile.ts` builds `agent-ops-linux-<arch>/`: the program, `lib/`, hooks, skill, systemd units, licenses and `BUILD`. `.env` and `bunfig.toml` loading is off. The hook wrappers run the program beside them when it exists, and Bun otherwise.

A CI job builds x64 and runs it in Ubuntu 22.04 with no network, no Bun and no DuckDB: version, pick, a detached run with the fake harness, both hooks, housekeeping, report and insights. arm64 runs the same check on a GitHub arm64 runner.

The fake harness runs its worker through `bun`, so the check uses a shell worker instead.

## Order

Tasks 1 and 2 first, then 3, 4 and 5. Each is one commit with its tests. Review the whole branch once, then merge at green CI.
