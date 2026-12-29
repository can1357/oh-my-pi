Block until a **background job you started** prints a line matching a regex — instead of returning every turn to `sleep` or `tail`.

- Use after `bash` backgrounds work (`cmd &`) or when a prior call returned a job id. Pass that `proc://` id as `job`.
- `pattern` uses grep-style regex (linear-time; no look-around). Match only lines you would act on.
- Optional `timeout` (seconds, default 300): return once elapsed even if the pattern never matched.
- Optional `reason`: short label for the UI (like bash `notify`).
- Optional `debounce_ms` (default 200): batch nearby matching lines into one result.
- The tool does **not** start or background commands; pair with `bash` or `wait` for job lifecycle.
- NEVER poll with `sleep; tail`, `pgrep`, or repeated `read proc://` in a loop — use `monitor` once.
- Job finished without a match? Read `proc://<id>` or act on the exit; do not spin on `monitor` again without a new condition.
- Waiting on CI, deploy, or wall-clock time with no job output? Use a blocking CLI (`gh run watch`, `pidwait`) or one async bash watcher that exits when the condition holds, then `wait`.