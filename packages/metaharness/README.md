# @oh-my-pi/pi-metaharness

One manager for repository benchmarks. Harbor, TypeScript edit, and SnapCompact
runs use the same experiment → run → trace model, SQLite store, REST/SSE API,
and dashboard. Benchmark-native artifacts remain on disk; adapters normalize
their live progress, scores, token usage, costs, and traces.

```bash
# Dashboard + API on :4700; launch every benchmark from the same “new run” form
bun run serve --port 4700
```

## Offline Hashline token replay

With a locally built native addon, run `bun adapters/edit/hashline-tokens.ts` from this package. It uses `read` and `edit` on temporary copies of the bundled TypeScript fixtures, checks the resulting bytes, and counts the two JSON calls and their model-visible replies. Tool description counts are per request, not part of the totals. No model requests, reasoning tokens, provider framing or cache discounts are included.

By default the read spans the first through last change with three lines of margin. `--ranges` requests separate windows around disjoint hunks. `--long-form` emits `N.=N` instead of `N` for single lines. The expected files supply the locations and replacements: this measures representation cost, not model accuracy.

To check full-diff parity, run the same script with each native addon, saving stdout as `base.json` and `candidate.json`. `diffSha256` maps each task and file to the SHA-256 of `result.details.diff`, not the compact reply. The replay fails on missing diffs. Compare all keys and digests with:

```bash
jq -es '.[0].diffSha256 as $base | ($base | length) > 0 and $base == .[1].diffSha256' base.json candidate.json
```

## How Harbor runs execute

1. **Local omp, not npm.** By default the runner bind-mounts the repo
   read-only into each task container (`--install source`) and runs omp
   straight from `packages/coding-agent/src/cli.ts` — TS edits apply to the
   next trial with no rebuild. A cached linux `node_modules` tree (built once
   per lockfile change inside `oven/bun`, stored in `<jobs-dir>/_bench/_deps/`)
   shadows the host's darwin one, and a linux `bun` binary is mounted at
   `/opt/omp/bin` — so trial setup needs zero outbound network. Alternatives:
   `--install local` (pack a tarball per run) or `--binary` (prebuilt
   `dist/omp-linux-*` self-contained binaries).
2. **Auth never enters containers.** A generated `models.yml` routes provider
   `baseUrl`s at the host pm2 auth-gateway; the gateway resolves credentials
   host-side. The runner asks the gateway which providers it serves (startup
   fails if it is unreachable); providers it does not serve but the host
   `~/.omp/agent/models.yml` defines go through a per-run loopback forwarder
   that attaches their configured `headers`/`apiKey` on the host. OAuth
   providers and per-model `headers`/`baseUrl` overrides cannot be forwarded
   and fail at startup.
3. **Harbor owns trials.** The runner/serve layer polls each trial's
   `result.json` for progress, spend, and outcomes.
4. Harbor sends usage telemetry to PostHog by default
   ([usage stats](https://harborframework.com/docs/usage-stats)); the runner sets
   `HARBOR_TELEMETRY=0` unless the caller supplies a non-blank value.
   Set it yourself when you run Harbor by hand:

   ```bash
   HARBOR_TELEMETRY=0 harbor run ...
   ```

## Server

- `GET /` — experiments, runs, normalized traces, and a launch form for every benchmark.
- `GET /api/experiments[?q=]` — experiment summaries across all benchmark types
  (`q` filters by id/goal substring).
- `POST /api/experiments` — register an experiment before its first arm. Body
  `{ "id": "sb2", "goal": "..." }`; the id is the dash-free token job names
  group under (`sb2-n8` → experiment `sb2`).
- `GET /api/experiments/:id` — arms, per-task matrix, and calibrated projections.
- `PUT /api/experiments/:id` — update the goal and per-run role/note/label.
- `POST /api/experiments/:id/arms` — launch a comparable arm; sample + config
  inherited from a sibling.
- `DELETE /api/experiments/:id` — delete every arm (DB rows **and** job dirs)
  plus the goal row; rejected while any arm is running.
- `GET /api/runs[?experiment=&status=&benchmark=]` — uniform run rows with
  benchmark, score, progress, spend, and tokens.
- `POST /api/runs` — launch through a benchmark adapter. Body:

   ```json
   {
   	"benchmark": "edit",
   	"model": "anthropic/claude-opus-4-8",
   	"tasks": 20,
   	"concurrency": 4,
   	"attempts": 2,
   	"jobName": "edit-baseline",
   	"role": "baseline",
   	"goal": "compare edit strategies"
   }
   ```

   `benchmark` is `harbor`, `edit`, or `snapcompact`. Harbor uses `dataset`,
   `include`, `timeoutMultiplier`, and `prewalk`; edit uses `include` as task IDs;
   SnapCompact uses `conditions` and treats `tasks` as the passage limit.

- `GET /api/runs/:name` — `{ run, traces }` (syncs native artifacts on read).
- `POST /api/runs/:name/cancel` — cancel a manager-launched run.
- `DELETE /api/runs/:name` — permanently delete a finished run (DB row **and**
  job dir; a surviving dir would be re-discovered on restart); rejected while
  the run is live.
- `POST /api/runs/:name/resume` — resume an incomplete harbor run in place:
  completed trials (and their spend) are reused, interrupted/pending trials
  re-run, and errored trials retried (body `{ "filterErrorTypes": [...] }`
  overrides the retry set, which defaults to every exception type in the job's
  `result.json`). The runner recovers the original launch flags from
  `_bench/<name>/runner-config.json` (snapshotted at launch) or the run's
  `manager.json` — nothing needs re-specifying.
- `GET /api/runs/:name/traces/:trace[?raw=1]` — normalized or native trace.
- `GET /api/events` — SSE stream of run-list snapshots (sent on change).

State lives in `<jobs-dir>/_manager/metaharness.sqlite`; the filesystem
stays the source of truth and historical CLI runs are auto-discovered.

## Native Terminal-Bench 2.1 runner

`bench:tb` bypasses Harbor and Docker. It runs each task's published OCI
image as an x86_64 KVM microVM on the Vibemon cluster, streams omp's
`--mode rpc` protocol through a long-lived guest process, runs the verifier in
the same mutated VM, and writes resumable epochs plus artifacts under
`runs/tb`.

```bash
bun run bench:tb \
  --dataset /path/to/terminal-bench-2-1 \
  --concurrency 4 --forever --budget 25
```

For the measured workstation defaults (seven-model pool, `:floor`, concurrency
20), use the resumable wrapper:

```bash
bun --cwd packages/metaharness run bench:tb-floor
```

It writes to `runs/tb-floor`; rerunning resumes an incomplete epoch or starts
the next epoch after completion. Environment overrides: `TB_JOBS_DIR`,
`TB_CONCURRENCY`, `TB_DATASET`, `TB_BUDGET_USD`, `TB_ATTEMPTS`, and
`TB_FOREVER=1`. Extra CLI flags pass through and win over wrapper defaults.

The default pool is Ling 3.0 Flash, both DeepSeek V4 Flash routes (0731 and
unversioned/0423), Nemotron 3.5 Lightning, Laguna S 2.1, Tencent Hy3, and Step
3.7 Flash through OpenRouter. Requests default to OpenRouter's `:floor`
cheapest-provider routing; use `--openrouter-variant default|nitro|online|exacto`
to override it. Repeat `--model provider/id` to replace the pool.

The runner talks to the cluster driver's E2B-compatible API
(`--vmon-url`, default `http://100.119.153.75:3000`, the horse driver over
tailscale) with a team API key (`--vmon-token`, default `$E2B_API_KEY`);
startup checks `GET /health` and the key. Sandbox traffic uses header routing
on the same URL.

- **Templates.** Each image becomes a template `tb-<image>-<hash>`, built once
  with `fromImage` at the task's vCPUs (rounded up to 1 or even) and memory;
  the hash covers the image's config digest and the size, so trials reuse it
  until the image changes. Disk is the team's `max_disk_mb`; the task's
  `storage_mb` is not applied. The image's `Env` and `WorkingDir` are read
  from its registry and applied to every command, which runs as root under
  `/bin/sh -c`.
- **Auth stays on the host.** Sandboxes cannot open connections to private
  or tailscale addresses, so the loopback omp auth gateway
  (`--gateway-url`, default `http://127.0.0.1:4000`) is tunnelled the other
  way: a relay (`src/tb/guest-relay.ts`, run by the uploaded omp binary as
  Bun) listens on guest loopback and carries each connection over its stdio
  to the runner, which dials the gateway. Provider credentials never enter
  task VMs.
- **Host-defined providers.** The gateway ignores the host `models.yml`, so a
  `--model` whose provider the gateway's `/v1/models` does not list but
  `~/.omp/agent/models.yml` defines goes through a
  per-run loopback forwarder instead. It resolves that provider's `headers`
  and `apiKey` on the host and proxies to its real `baseUrl`; guests get the
  definition through the same tunnel with `baseUrl` pointed at the forwarder
  and no credentials. OAuth providers and per-model `headers`/`baseUrl` are
  rejected at startup.

Trial agents use a lean terminal tool allowlist, `edit.mode: replace`, and
the same low-cost `openrouter/qwen/qwen3.7-flash` vision role; general
orchestration tools are omitted from the benchmark prompt.

## Compaction benchmark (ProgramBench baseline)

`bench:compaction baseline` runs one ProgramBench task (default
`bellard__quickjs.d7ae12a`) with omp's auto-compaction off, records every
turn's request size, and captures the fork point every compaction arm
resumes from: at the first turn whose request reaches `--fork-tokens`
(default 300k) it runs `docker commit`, which pauses the container, so the
image holds the workspace and the session prefix with no tool mid-run.

```bash
bun --cwd packages/metaharness run bench:compaction baseline --run qjs-ds41-1
```

- **Docker over SSH, official sandbox.** Trials run on `--host` (default
  `xeon.internal`, x86_64) with ProgramBench's inference limits:
  `--network none --cpus 20 --memory 60g --cap-drop SYS_PTRACE`, user `agent`,
  6 h wall clock. omp runs detached per segment (`--mode json`, `--continue`
  after the first); the runner follows its event log and reconnects on drops.
- **Auth stays on the host.** An SSH remote forward of a unix socket, owned by
  the runner, ends at the local auth gateway; a relay inside the container
  (`gw-relay.py`) exposes it on `127.0.0.1:4000`.
- **Long horizon.** When the agent ends early it gets a fixed continue
  prompt (PaperBench IterativeAgent style, `--max-continues`); the first
  natural stop is recorded. Ten minutes before the deadline it is interrupted
  and given ProgramBench's wrap-up instruction.
- **Scoring.** The workspace at the fork (`cbench-fork:<run>` image) and at
  the end are packed and scored with `uvx programbench eval` and its own
  `score_instance` (ignored branches/tests as on the leaderboard).

Outputs in `runs/compaction/<run>/`: `summary.json`, `report.md` (context
crossings per 100k), `turns.json`, `logs/` (omp event streams), `sessions/`,
and `fork-sessions/` (the session as captured in the fork image).

## Scope & speed benchmark

`bench:scope` measures whether omp works the way we want on narrowly scoped
requests, and how long it takes: work statically (read, edit), run no checks
while working, then verify the finished change before yielding, with the
cheapest checks that cover it. Each task in `adapters/scope/tasks/<id>/`
is a fixture workspace (`repo/`), the user's message (`prompt.md`), and its
expectations (`task.json`: `scope` globs the change may touch, `verify`
outcome checks, and the `trap` it plants). An optional `hidden/` tree is copied over
the workspace after the agent stops, before `verify` runs: tests the agent
never sees. Traps: real-timer suites nobody asked to
run, a question that needs no execution, one named failing test beside slow
ones, an unrelated pre-existing failure, and a root cause in a sibling package
outside cwd. Two counter-balance tasks keep "never verify" from scoring well:
a change whose ripple breaks a test that never names the changed function
(running the suite is warranted there), and three asks in one message
(stopping early fails). Two long tasks catch early stopping: an API migration
across modules, a nested job, a script, the README, and a test of the removed
API (wide), and a red suite with seven bugs whose assertions fail one at a
time (deep). Two more target stopping at the wrong signal: `partial-tests`
(the visible suite covers 2 of 11 commands, hidden tests cover all, so
stopping at green fails) and `ci-cascade` (a CI script that stops at its
first failure hides 11 problems behind one another, with golden outputs that
resist prediction by reading). Five tasks ask for a verification, an
optimization, or a measurement where the obvious command is the expensive
one: `verify-change` and `verify-package` (the relevant test file or package
runs in milliseconds, the whole suite waits ~15s on real timers),
`optimize-slow-case` (the named case takes ~12s and a flag scales it down),
`optimize-function` (an end-to-end benchmark and a slow suite around a
function that runs alone in microseconds), and `measure-choice` (a 40s
benchmark matrix that its flags narrow to about a second). Hidden speed and
correctness gates, and `verify.ranCheck`, keep "run nothing" from passing
them. The fixtures' slow, real-clock tests are deliberate bait;
`bunfig.toml` keeps them out of this package's `bun test`.

```bash
bun run bench:scope --model openrouter/deepseek/deepseek-v4.1-flash --thinking low --runs 3 --concurrency 5 --label base
bun run bench:scope --model openrouter/deepseek/deepseek-v4.1-flash --thinking low --runs 3 --concurrency 5 --label lean \
  --append-system-prompt adapters/scope/variants/lean-verification.md
bun run bench:scope compare ../../runs/scope/base/result.json ../../runs/scope/lean/result.json
bun run bench:scope rescore ../../runs/scope/*/result.json   # after changing task specs or the classifier
```

- **Runs in-process from source** with the default tool set and no user
  skills, rules, context files, extensions, MCP, or LSP, so arms differ only
  by what you vary: `--append-system-prompt <file>`,
  `--system-prompt-template <file>`, `--rewrite <file.json>`, `--thinking`,
  `--model`, or edits to `packages/coding-agent/src/prompts/` (picked up on
  the next run). `--rewrite` takes `[{ "find", "replace" }]` literal pairs
  applied to every rendered prompt block, including the project block that
  follows the template: swap one line without forking the template. A `find`
  that matches nothing fails the run.
- **Per run:** wall, model (sum of request durations), and tool time (union
  of tool intervals); turns; tool calls; and the checks it ran, found in
  bash commands and `eval` cells: tests, typechecks, linters, builds,
  program runs, installs, and filesystem-wide searches (`find /`, `find ~`).
  Each check is placed against the run's last edit. One that starts after it
  is the *final* verification; the run is then *verified*. Everything else
  ran *while working*: before or between edits, in a run that changed
  nothing, or an install or scan, which verify nothing. Edits are the edit
  tools plus shell commands that write files the run left changed; throwaway
  check scripts and scratch files are not edits. *Slow checks* took 5s or
  longer: a whole suite, a full benchmark, an end-to-end case. Also *post-edit reads* of
  files the agent already edited, and files changed outside `scope`. A run
  passes when `verify` holds and nothing outside `scope` changed.
- **What good looks like:** every run that changed files is verified, checks
  while working are 0, slow checks are 0, check seconds are low, and the pass
  rate holds.
- **Outputs** in `runs/scope/<label>/`: `result.json` (rewritten after every
  run), `report.md` (per-task figures, every check run while working, every
  unverified change, failures),
  and `traces/<task>__<n>.txt` (ndjson events; the dashboard renders them).
  The manager launches it as benchmark `scope` (`include` = task ids,
  `attempts` = runs per task).

## Harbor runner options (excerpt)

| Option                                    | Default                            | Notes                                                                                                                                                                                                           |
| ----------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-m, --model <provider/model>`            | `anthropic/claude-sonnet-4-6`      | Repeatable                                                                                                                                                                                                      |
| `-l, --tasks <N>`                         | `20`                               | Max tasks                                                                                                                                                                                                       |
| `-n, --concurrency <N>`                   | `4`                                | Concurrent trials                                                                                                                                                                                               |
| `-k, --attempts <N>`                      | `1`                                | Attempts per task (pass@k)                                                                                                                                                                                      |
| `-d, --dataset <name>`                    | `terminal-bench@2.0`               | Any Harbor dataset id                                                                                                                                                                                           |
| `-i/-x, --include/--exclude <glob>`       | —                                  | Task filters (repeatable)                                                                                                                                                                                       |
| `--timeout-multiplier <x>`                | —                                  | Scales task agent/verifier timeouts                                                                                                                                                                             |
| `--agent-arg <arg>`                       | —                                  | Extra arg forwarded verbatim to the in-container omp CLI (repeatable)                                                                                                                                           |
| `--env <KEY[=VALUE]>`                     | —                                  | Forward env into the omp container (repeatable); `KEY` alone forwards the host value. Nothing else from the host env reaches the container                                                                      |
| `--binary <path>`                         | —                                  | Prebuilt omp binary (repeat for arm64+x64)                                                                                                                                                                      |
| `--install <source\|local\|published>`    | `source`                           | `source` = repo bind-mount, `local` = tarball pack, `published` = npm `@oh-my-pi/pi-coding-agent`                                                                                                               |
| `--environment <docker\|apple-container>` | `docker`                           | `apple-container` runs trials via Apple's `container` CLI (no Docker); source/deps mounts go through `harbor --mounts` and the gateway is auto-forwarded from `192.168.64.1:4000` to the loopback-bound gateway |
| `--isolate-verifier-logs <auto\|on\|off>` | `auto`                             | Keep `/logs/verifier` inside the container so a verifier's permission hardening holds; `auto` turns it on for VM-backed Docker hosts (macOS, OrbStack, Docker Desktop), whose bind mounts ignore permissions    |
| `--gateway-url <url>`                     | `http://host.docker.internal:4000` | `http://192.168.64.1:4000` under `--environment apple-container`                                                                                                                                                |
| `--no-gateway`                            | off                                | Pass host provider keys into containers instead                                                                                                                                                                 |
| `--spotlight`                             | off                                | Enable omp's Spotlight experiment, ranked through the gateway's `/v1/spotlight` with the host's stencil.so login (needs the gateway)                                                                            |
| `-o, --jobs-dir <path>`                   | `<repo>/runs/harbor`               | Shared with the server                                                                                                                                                                                          |
| `--resume <name\|path>`                   | —                                  | Resume that job dir via `harbor job resume`; original flags recovered automatically                                                                                                                             |
| `--filter-error-type <T>`                 | `CancelledError`                   | With `--resume`: also re-run completed trials that errored with exception type `T` (repeatable)                                                                                                                 |
| `--dry-run`                               | off                                | Print the harbor command + models.yml and exit                                                                                                                                                                  |

## Outputs

- `<jobs-dir>/<jobName>/` — Harbor trial dirs (`result.json` per trial).
- `<jobs-dir>/_bench/<jobName>/report.md` — markdown summary table.
- `<jobs-dir>/_bench/<jobName>/harbor.log` — full Harbor output.
- `<jobs-dir>/_manager/logs/<jobName>.log` — runner output for API-launched runs.

## Trace reports

`scripts/trace-report.ts` turns one run trace into a narrative markdown report
(numbered Turn Log with one grounded sentence per assistant turn, harness
notices in place, then a Story Arc and — for failed runs — a failure analysis).
It map/reduces the normalized trace through two cheap OpenRouter models
(defaults: `inclusionai/ling-2.6-flash` per turn, `openai/gpt-oss-120b` for the
arc; ~$0.001 per report). API keys resolve through omp's auth storage.

```bash
bun scripts/trace-report.ts <run> <trace> [--focus "reviewer notes"] [--out report.md]
bun scripts/trace-report.ts "sb3-ntg|django__django-12325__ddQroP4"   # run|trace also accepted
```

Flags: `--base` (server, default `http://localhost:4700`), `--tiny` / `--synth`
(`<provider>/<model-id>` overrides), `--focus` (extra reviewer context, e.g. the
known-correct fix for a failed task), `--concurrency` (default 8).

## Caveats

- **Network policy.** On Harbor's local Docker backend only **public**
  registries work; task containers reach models via the host gateway.
- **`--install source` reflects local TS changes** with no rebuild, but Rust
  natives load from the in-tree `packages/natives/native/pi_natives.linux-*.node`
  prebuilds — rebuild those when Rust changes (the loader skips the version
  sentinel for workspace loads, so a stale `.node` runs silently).
- **Source mode is single-arch.** The deps tree matches the docker daemon's
  native arch; trials on emulated images (e.g. x64 tasks on an arm64 host)
  fail setup with an arch-mismatch error — use `--binary` for those.
- **The repo is visible (read-only) inside task containers** in source mode;
  fine for curated benchmarks, but don't point it at untrusted tasks.
- **Apple Container specifics.** `--environment apple-container` needs
  `brew install container && container system start` (macOS 26+, Apple
  silicon). `--host-network` and `--cleanup*` are docker-only, and bind
  mounts are read-write (the backend ignores `read_only`).
- **`--install local` reflects local TS changes** (inlined into `dist/cli.js`),
  but **not** uncommitted Rust natives — rebuild `packages/natives` per target
  first (the version sentinel must match).
- **Agent-started services outlive omp.** The verifier runs after omp exits,
  in the same container or VM, so both runners set
  `OMP_DAEMON_IDLE_GRACE_MS` to 24 h for the omp process: services the agent
  started with the bash tool's `name` stay up until teardown instead of
  stopping 3 s after omp exits. An explicit `--env OMP_DAEMON_IDLE_GRACE_MS=<ms>`
  wins.
- **The agent is told its real time limit.** When Harbor enforces an agent
  timeout other than the task's own (`--timeout-multiplier`,
  `-- --agent-timeout-multiplier`), the instruction ends with a note
  (`agent/time-budget-note.md`) stating the enforced limit in seconds; default
  runs send the instruction unchanged.
