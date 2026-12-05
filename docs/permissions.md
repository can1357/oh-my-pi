# Permissions System

OMP authorizes every tool call, bash command, `cfg://` write, `computer.control` capability, `eval` prelude, Cursor direct write, speculative launch, and ACP permission gate through a single Rego policy engine.

For the generated Rego `input`, `data`, decision output, and `omp.*` builtin reference, see [`crates/permissions/schemas/README.md`](../crates/permissions/schemas/README.md) (regenerated via `bun scripts/gen-permissions-docs.ts`).
For a full guide to building, packaging, and testing permission policy plugins, see [`docs/permission-plugins.md`](./permission-plugins.md).

---

## Quick Start: Zero-Rego Capabilities

Built-in and plugin capability classifiers tag commands with capability IDs (such as `git.read` or `rust.check`) without imposing decisions on their own. You can map any capability ID to an action in `~/.omp/agent/config.yml` without writing Rego:

```yaml
permissions:
  capabilities:
    fs.read: approve
    git.read: approve
    git.destructive: deny
    rust.check: approve
    go.check: approve
    k8s.secrets:
      action: deny
      reason: "Reading Kubernetes secrets via kubectl is disabled."
    git.push:
      action: nudge
      nudge_key: git_push_verify
      reason: "About to push commits to a remote repository."
      directions: "Verify git status, diff, and tests first. Repeat git push to request approval."
```

Each entry in `permissions.capabilities` accepts:
- A shorthand string: `"approve"`, `"deny"`, `"prompt"`, or `"nudge"`.
- A structured object: `{ action: "approve" | "deny" | "prompt" | "nudge", reason?, directions?, suggested_tool?, nudge_key?, prompt? }`.

---

## Configuration & Discovery

### Settings

| Setting | Type | Default | Description |
|---|---|---|---|
| `permissions.policies` | `string[]` | `[]` | Extra operator `.rego` file or directory paths (read from operator/grant-authority config only). |
| `permissions.capabilities` | `Record<string, CapabilityPolicyValue>` | `{}` | Maps capability IDs to `"approve" \| "deny" \| "prompt" \| "nudge"` or a decision object. |
| `permissions.executionTimeoutMs` | `number` | `50` | Per-evaluation Rego execution timeout in milliseconds (clamped `5..5000`). |

### CLI Flag

- `--policy <path>` (repeatable): loads additional operator `.rego` files or directories for the session, appended to `permissions.policies`.

### Policy Directories

Policies (`*.rego`, sorted recursively) are discovered automatically from:
- **Operator layer:** `~/.omp/agent/policies/`, `permissions.policies` / `--policy` paths, and user-scoped plugins/extensions.
- **Project layer:** `<cwd>/.omp/policies/` and project-scoped plugins/extensions.

### Commands

- `/forget-approvals` clears all persistent grants in `<agentDir>/permissions.redb` (and legacy `approval-cache.db` if present) and all in-memory session grants.

---

## Trust Layers & Precedence

Each request is evaluated in up to two isolated Rego engines and merged using an **operator-wins (`tighten_only`)** lattice:

- **Operator engine:** bundled policies, `~/.omp/agent/policies/`, `--policy` paths, user-scoped plugins/extensions. `data.config` and `data.authority` both reflect operator settings.
- **Project engine** (when project policies, plugins, or settings exist): bundled policies, `<cwd>/.omp/policies/`, project-scoped plugins/extensions. `data.config` has merged project settings; `data.authority` still holds operator settings.

**Security rank:** `approve < nudge < prompt < deny`.
- The project layer may tighten an operator decision (e.g. `approve` → `prompt`/`nudge`/`deny`, or suppress an operator `nudge` into a direct `prompt`), and can **never** weaken an operator `deny`, `prompt`, or `nudge` into `approve`.
- If a project `.rego` file fails to load or compile, the operator engine still evaluates normally and combines with a fail-closed project error, so a broken project policy can never downgrade an operator `deny`.

### Priority Bands Within a Layer

Within a single layer, the candidate with the highest `priority * 100 + action_weight` wins (stricter action breaks ties within a band):

| Priority | Source |
|---|---|
| `950` | Hard denies: tool hint `policy: deny`, `tools.approval` `deny` |
| `900` | `bashInterceptor`, `bash.patterns` deny, `cfg://` without a UI |
| `851–949` | Custom `deny` rules (default `900`), capability `deny` (`851`) |
| `850` | Fail-closed invalid action, ACP pre-approved bypass, `toolInterceptor` deny |
| `800` | Restricted folders |
| `651–799` | Custom non-deny rules (default `700`) |
| `650` | `permissions.capabilities` non-deny |
| `600` | Forced tool-hint prompt, `bash.patterns` prompt, critical bash patterns |
| `500` | Tool hint prompt/allow, `bash.patterns` allow, `cfg://` session grant |
| `400` | `tools.approval` prompt/allow, `cfg://` prompt |
| `350` | `computer.control` prompt |
| `300` | Active grants chosen in earlier prompts (`input.grants`) |
| `200` | Approval-mode defaults (`always-ask`, `always-ask-cached`, `write`, `yolo`) |

### Post-Combine Invariants

1. **Provider safety checks:** if `provider_safety_checks` is non-empty and the action is not `deny`, the decision is forced to an uncacheable `prompt` (`override: true`, `options: []`).
2. **Nudge loop-breaker:** if the decision is `nudge` and its `nudge_key` is already in the session's nudge store, the runtime escalates it to `prompt`.
3. **Named secrets (`private_approval`):** when a tool call carries named secrets, OMP omits `input.grants` during evaluation and forces `cacheable: false`, `tool_wide_reusable: false`, and `options: []` on any prompt so secret-bearing calls never consume or record cached grants.

---

## Built-in Bash Capabilities

`crates/permissions/policies/bash_capabilities.rego` provides **35 built-in bash capability IDs** (28 leaf + 7 aggregate groups) that opt in via `permissions.capabilities` or custom Rego rules:

| Group | Capability IDs | Notes |
|---|---|---|
| Aggregate | `builtin.read` | Matches every built-in `*.read` capability (`fs.read`, `shell.read`, `git.read`, `gh.read`, `glab.read`, `docker.read`, `k8s.read`, `brew.read`, `apk.read`, `ssh.read`). Stricter per-capability rules (e.g. `k8s.read: prompt`, `docker.read: deny`) still override `builtin.read: approve`. |
| Aggregate | `builtin.check` | Matches every built-in `*.check` capability (`go.check`, `rust.check`, `js.check`, `python.check`). |
| Aggregate | `builtin.secrets` | Matches every built-in `*.secrets` capability (`shell.secrets`, `gh.secrets`, `glab.secrets`, `js.secrets`, `k8s.secrets`). |
| Aggregate | `builtin.destructive` | Matches every built-in destructive capability (`fs.delete`, `git.destructive`). |
| Aggregate | `builtin.remote_read` | Matches built-in remote/network read capabilities (`gh.read`, `glab.read`, `k8s.read`, `net.dns`, `net.probe`). |
| Aggregate | `builtin.write` | Matches local non-destructive write capabilities (`fs.write`, `git.write`). |
| Aggregate | `builtin.remote_write` | Matches remote non-destructive write capabilities (`git.push`, `gh.write`, `glab.write`). |
| Filesystem / shell / net | `fs.read`, `fs.write`, `fs.delete`, `shell.read`, `shell.secrets`, `net.dns`, `net.probe` | `fs.read` excludes `sort -o`/`--output`; `shell.read` includes `bash`/`sh`/`zsh -n`; `shell.secrets` covers `env`/`printenv`. |
| Git | `git.read`, `git.write`, `git.push`, `git.destructive` | Rejects unsafe global flags (`-c`, `--git-dir`, `--exec-path`, etc.); isolates destructive ops (`clean`, `reset --hard/--merge`, force/delete/`+ref` `push`, `branch -D/-f/-M`, `tag -d/-f`, `checkout -f/--/.`, worktree `restore`, `stash drop/clear/pop`, `worktree remove -f`); excludes `rebase -x/-i`, `clone -c/-u`, `apply --unsafe-paths`, and credential/alias config reads. |
| GitHub / GitLab | `gh.read`, `gh.write`, `gh.secrets`, `glab.read`, `glab.write`, `glab.secrets` | `gh.secrets` covers `auth token` / `auth status -t`; `glab.write` excludes `--push`; `glab.secrets` covers `auth status -t` and secret `config get` keys. |
| Toolchains | `go.check`, `rust.check`, `js.check`, `js.secrets`, `python.check` | Covers `go` (incl. `mise exec --`, excludes `go get`/`env -w/-u`), `cargo`/`rustfmt --check`/`rustup target list`, `bun`/`oxlint`/`oxfmt --check`/`tsc --noEmit`/`node -v/-c`/`npm`/`yarn`, and `pytest`/`pyright`/`ruff` (via `uv run`/`uvx`). `js.secrets` isolates secret `npm config get` keys. |
| Infra / misc | `docker.read`, `k8s.read`, `k8s.secrets`, `brew.read`, `apk.read`, `ssh.read` | `k8s.secrets` isolates `secret`/`secrets`/`sec`/`secrets.v1` and `kubectl config view --raw`; `ssh.read` covers `ssh -G`, `ssh-add -l`, `ssh-keygen -lf`. |

### Security Invariants

- **Clean single commands only:** positive (`approve`) single-command capabilities fire only on expansion-free, non-reinterpretable commands (`is_simple_allow_eligible`) with no redirections/pipes/substitutions, and only when every leading env assignment is listed in operator `bash.allowedEnvVars`.
- **Strict isolation:** secret-exposing or destructive invocations emit only their stricter capability (`*.secrets`, `git.destructive`, `fs.delete`), never `.read`/`.write`.
- **Compound `&&` safety:** positive capabilities emit on an `&&` chain only when `compound_clauses_eligible` holds **and** every clause has at least one approved (`approve`) capability in `permissions.capabilities` (preventing an unconfigured clause from piggybacking on an approved capability). Any clause whose capability is configured as `deny`, `prompt`, or `nudge` always emits.

---

## Authoring Custom Rego Policies

Custom policies use Rego v1 (`import rego.v1`) in `package omp.permissions` and add objects to any of the extension sets: `approve`, `deny`, `prompt`, `nudge`, `decisions`, `capabilities`, or `judge_checks`.

### Example 1: Git Push Guard (Deny + Nudge + Session Grant)

```rego
package omp.permissions

import rego.v1

is_git_push if {
	input.subject.kind == "bash"
	argv := bash_analysis.single.argv
	argv[0] == "git"
	argv[1] == "push"
}

has_git_push_grant if {
	some g in input.grants
	g.fact.kind == "git_push_session"
	g.fact.cwd == input.cwd
}

git_push_prompt := {
	"cacheable": false,
	"options": [{
		"id": "git_push_session",
		"label": sprintf("Allow `git push` in %s for this session", [input.cwd]),
		"grant": {
			"scope": "session",
			"key": sprintf("git_push:%s", [input.cwd]),
			"fact": {"kind": "git_push_session", "cwd": input.cwd},
		},
	}],
}

# 1. Hard deny force-pushes to main/master (beats any session grant).
deny contains {
	"rule_id": "user.git_no_force_main",
	"reason": "Force-pushing to main/master is forbidden.",
	"directions": "Create a feature branch and open a PR instead.",
} if {
	is_git_push
	argv := bash_analysis.single.argv
	some flag in argv
	flag in {"--force", "-f", "--force-with-lease"}
	some arg in argv
	arg in {"main", "master", "origin/main", "origin/master"}
}

# 2. Auto-approve once the user selected the session grant.
approve contains {"rule_id": "user.git_push_session_granted"} if {
	is_git_push
	has_git_push_grant
}

# 3. Nudge once per session (reset on compaction) before prompting.
nudge contains {
	"rule_id": "user.git_push_nudge",
	"nudge_key": "git_push_verify",
	"reason": "About to push commits to a remote repository.",
	"directions": "Confirm git status, diff, and tests passed. Repeat git push to ask the user.",
	"prompt": git_push_prompt,
} if {
	is_git_push
	not has_git_push_grant
	not "git_push_verify" in input.nudges
}

# 4. Prompt after the nudge has been seen.
prompt contains {
	"rule_id": "user.git_push_prompt",
	"reason": "Remote git push requires approval.",
	"prompt": git_push_prompt,
} if {
	is_git_push
	not has_git_push_grant
	"git_push_verify" in input.nudges
}
```

### Example 2: Redirect `curl` to `read` & Prompt on Sensitive Paths

```rego
package omp.permissions

import rego.v1

deny contains {
	"rule_id": "user.curl_use_read",
	"reason": "Direct curl fetch blocked.",
	"directions": "Use the `read` tool with the URL instead.",
	"suggested_tool": "read",
} if {
	input.subject.kind == "bash"
	"read" in input.available_tools
	argv := bash_analysis.single.argv
	argv[0] == "curl"
	not has_curl_write_flag(argv)
}

has_curl_write_flag(argv) if {
	some arg in argv
	arg in {"-X", "--request", "-d", "--data", "--data-raw", "-F", "--form", "-T", "--upload-file"}
}

prompt contains {
	"rule_id": "user.sensitive_path",
	"override": true,
	"reason": sprintf("Sensitive path access: %s", [t.path]),
	"prompt": {"cacheable": false, "options": []},
} if {
	some t in input.targets
	t.path != ""
	is_sensitive_path(t.path)
}

is_sensitive_path(p) if omp.glob_star("*/.env*", p)
is_sensitive_path(p) if omp.path_within(sprintf("%s/.ssh", [input.home_dir]), p)
```

### Overriding Built-in Denies and Prompts (Operator-Only)

Operator-layer rules (`~/.omp/agent/policies/`, `--policy`, user-scoped plugins) can selectively carve out built-in, interceptor, or capability `deny` / `prompt` / `nudge` candidates by `rule_id` (exact match or `*`-glob) without opening a priority backdoor over unrelated protections:

- **Inline on a decision rule (`"overrides": [...]`)**: suppresses matching built-in/capability candidates and emits your replacement `approve`, `prompt`, `nudge`, or `deny`.
- **Fallthrough (`suppress_rules contains "<rule_id_or_glob>"`)**: suppresses matching built-in/capability candidates so evaluation falls through to normal mode/capability/interceptor rules.

```rego
package omp.permissions

import rego.v1

# Carve out localhost curl from bashInterceptor while still honoring bash.patterns denies,
# restricted folders, and any custom operator denies.
approve contains {
	"rule_id": "user.allow_localhost_curl",
	"overrides": ["builtin.bash_interceptor"],
} if {
	some cmd in bash_commands
	cmd.name == "curl"
	some arg in cmd.args
	startswith(arg, "http://localhost:")
}

# Or suppress and fall through to normal mode/prompt handling:
suppress_rules contains "capability.operator.git.destructive" if {
	startswith(input.cwd, "/tmp/scratch/")
}
```

Common target `rule_id`s: `builtin.tools_approval_deny`, `builtin.tool_hint_deny`, `builtin.bash_pattern_deny`, `builtin.bash_pattern_prompt`, `builtin.bash_interceptor`, `builtin.bash_critical`, `builtin.restricted_folder`, `builtin.tool_interceptor`, `builtin.cfg_no_ui`, and `capability.operator.<cap>`. Both pre-interceptor (`toolInterceptor.whenPolicy`) and final candidate scoring see the filtered candidates. Fail-closed policy errors (`builtin.policy_error`), custom operator rules, and post-combine invariants (such as provider safety checks) can never be overridden, and any project-layer policy using `overrides` or `suppress_rules` fails closed.

### Custom `omp.*` Builtins

All `omp.*` builtins are built into OMP and declared in `crates/permissions/schemas/omp-capabilities.json` for `opa check --strict`.

#### `omp.glob_star(pattern, text) -> boolean`

Anchored, case-sensitive `*`-only glob matcher running in O(n) time with zero regex backtracking.

- `*` matches zero or more of any character (including `/`).
- All other characters (`?`, `[...]`, `\`) are matched literally; `**` behaves identically to `*`.
- Both `pattern` and `text` must be strings.

```rego
# Match any `.env` file or anything under a `secrets/` directory.
is_secret_path(p) if omp.glob_star("*/.env*", p)
is_secret_path(p) if omp.glob_star("*/secrets/*", p)
```

#### `omp.pcre_match(pattern, flags, text) -> boolean`

PCRE-compatible regex match (supports lookarounds, backreferences, and non-greedy quantifiers).

- **Flags:** `i` (case-insensitive), `m` (multiline `^`/`$`), `s` (dotall: `.` matches `\n`). `u` is accepted and ignored; unrecognized flag characters are ignored.
- **Fail-safe:** invalid regex syntax or exceeding the backtrack limit returns `false` rather than raising an evaluation error.
- Searches anywhere in `text` (unanchored unless `^` / `$` are used).

```rego
# Detect potential credential access in `eval` snippets (case-insensitive).
looks_like_secret_read if {
	input.subject.kind == "tool"
	input.subject.name == "eval"
	omp.pcre_match(`\b(AWS_SECRET|API_TOKEN|id_rsa)\b`, "i", object.get(input.args, "code", ""))
}
```

#### `omp.path_within(root, candidate) -> boolean`

Canonical, separator-bounded path containment check. Returns `true` when `candidate` equals `root` or lies strictly inside `root`.

- Both `root` and `candidate` must be absolute paths (returns `false` on relative paths — resolve relative arguments with `omp.resolve_path(input.cwd, p)` first).
- Normalizes both paths before comparing: collapses `.` and `..`, canonicalizes existing ancestors through missing leaf components, and case-folds on Windows.
- Enforces a directory-separator boundary so `/a/foo` does **not** match `/a/foobar`.

```rego
# Block writes outside the current workspace, or prompt on `~/.ssh`.
is_ssh_path(p) if omp.path_within(sprintf("%s/.ssh", [input.home_dir]), p)
is_in_workspace(p) if omp.path_within(input.cwd, p)
```

#### `omp.resolve_path(base, path) -> string`

Resolves a relative `path` against `base` (leaving an already-absolute `path` as-is; `~` is not expanded) and normalizes it canonically (following symlinks on existing ancestors through missing leaf components). Useful when inspecting path arguments extracted from `bash_commands` relative to `input.cwd`.


## Grants & Nudges

- **Persistent grants:** stored in `<agentDir>/permissions.redb`. On first boot, existing rows from legacy `<agentDir>/approval-cache.db` are migrated once into `permissions.redb` (leaving `approval-cache.db` untouched).
- **Session grants:** held in memory per session ID and surfaced to Rego in `input.grants`.
- **Nudges:** tracked per session in `input.nudges` and automatically cleared on session compaction.

---

## Plugin Policy Libraries & Extensions

See [`docs/permission-plugins.md`](./permission-plugins.md) for the complete plugin authoring guide (manifest layout, `package omp.lib.<name>` design, `omp.lib.cli`, `launcher_spec`, secret scrubbing, trust boundaries, and `opa check` validation).

Plugins can declare Rego policy modules and capability catalogs in their manifest (`permissions: { policies?, capabilities? }`):
- **User-scoped plugins** load into the operator layer; **project-scoped plugins** load only into the project layer (`tighten_only`).
- Non-secret plugin settings are exposed in `data.authority.plugins[<name>]` and `data.config.plugins[<name>]`; any setting marked `secret: true` is scrubbed before policy evaluation.
- Extensions can also register inline `.rego` modules programmatically via `ExtensionAPI.registerPolicy({ id, source })`, inheriting the extension's user/project trust scope.

### Classifying Bash Commands (`bash_commands` & `bash_command_capabilities`)

Plugins and custom policies that classify bash invocations by `argv` should emit `[cmd.index, "<capability>"]` pairs into `bash_command_capabilities` over `bash_commands` instead of inspecting `input.subject` directly:

```rego
package omp.permissions

import rego.v1
import data.omp.lib.cli

bash_command_capabilities contains [cmd.index, "wrangler.read"] if {
	some cmd in bash_commands
	cmd.name == "wrangler"
	sub := cli.subcommand(cmd, {"value_opts": {"--env", "-e"}})
	sub.name in {"whoami", "deployments", "tail"}
}
```

Each entry in `bash_commands` provides `{index, argv, name, args, glob_indices, name_is_glob}` (with `mise exec -- <cmd...>` transparently unwrapped and `glob_indices` 0-based into `args`). Internal bundled rules and local helpers live in `package omp.permissions.internal` so they cannot collide with user or plugin helper names in `package omp.permissions`.

The core policy (`permissions.rego`) automatically bridges `bash_command_capabilities` into `capabilities` while enforcing:
- **Single-command eligibility:** positive approval requires `is_simple_allow_eligible` and allowlisted leading env vars (`bash.allowedEnvVars`).
- **Cross-policy compound `&&` safety:** positive capabilities emit on an `&&` chain only when `compound_clauses_eligible` holds, every clause's leading env vars are allowlisted, and **every** clause has at least one configured capability (from any built-in, plugin, or user policy).
- **Restrictions always fire:** any clause matching a capability configured as `deny`, `prompt`, `nudge`, or an invalid action always emits — including across pipes, redirections, `;`, `||`, subshells, command substitutions, mixed chains, or un-allowlisted leading env vars.
Plugins and users can also define aggregate capability groups via Rego v1 ref-head partial sets (`capability_groups["<group>"] contains "<member>"`) — OMP computes the full transitive closure once at bundle compile time (arbitrary nesting depth, cycle-safe) and supplies the pre-expanded `input.capability_policies` map and `input.permitted_capabilities` list to policy evaluation.

### Bundled CLI Helper Library (`package omp.lib.cli`)

Plugins and custom policies can import the bundled pure-function helper library via `import data.omp.lib.cli`. All functions are pure (they never read `input` or `data.omp.permissions`) and operate uniformly on any `{name, argv, args, glob_indices, name_is_glob}` target (`bash_commands` entry, `cli.subcommand` result, or `cli.unwrap_launcher` result), where `glob_indices` is always 0-based into `args`.

#### `cli.parse(cmd_or_sub, opts)` & `cli.parse_args(args, glob_indices, opts)`

Policy-free POSIX/GNU `getopt`-style argv scanners returning `{flags, values, positionals, glob_option, glob_positional, unknown_option, next_index}`:

- `cli.parse(cmd_or_sub, opts)`: parses `target.args` with `target.glob_indices` on any `bash_commands`, `cli.subcommand`, or `cli.unwrap_launcher` result.
- `cli.parse_args(args, glob_indices, opts)`: parses any 0-based argument slice (works directly with `cmd.args`/`cmd.glob_indices`, `sub.args`/`sub.glob_indices`, or `[]` for non-bash arrays).
- Validates `opts` strictly (unknown keys or wrong types fail closed) and accepts Rego sets or arrays for flag/index collections.
- Supported `opts`: `value_opts` (default `[]`), `zero_opts` (`[]`), `stop_at_positional` (`false`), `skip_glob_positional` (`true`), `allow_plus_options` (`false`), `allow_standalone_dash` (`false`), `stop_after_dash_dash` (`false`), `stop_on_unknown_option` (`false`), `single_dash_long` (`false`), `unknown_opt_may_take_value` (`false`).
- Post-`--` arguments are preserved in `positionals` (never parsed as flags), and `glob_positional` records whether any positional argument (before or after `--`) came from a glob word.

```rego
import data.omp.lib.cli

# Block `mytool` when `-o` / `--output` targets anything under `/etc/` (or uses a globbed option/value).
mytool_bad_output(parsed) if parsed.glob_option
mytool_bad_output(parsed) if {
	some out in cli.parsed_values(parsed, {"-o", "--output"})
	omp.path_within("/etc", omp.resolve_path(input.cwd, out))
}

deny contains {
	"rule_id": "user.mytool_no_etc_output",
	"reason": "Writing to /etc via mytool is blocked.",
} if {
	some cmd in bash_commands
	cmd.name == "mytool"
	parsed := cli.parse(cmd, {"value_opts": {"-o", "--output"}})
	mytool_bad_output(parsed)
}
```

#### `cli.subcommand(cmd_or_sub, opts)` *(undefined on failure)*

Strict, fail-closed subcommand extractor returning `{name, offset, argv, args, glob_indices, name_is_glob}` (or **undefined** on any unknown flag, missing flag value, `--`, glob in flag/value/subcommand slot, or missing subcommand):

- `cli.subcommand(cmd_or_sub, opts)`: extracts the first subcommand from a `bash_commands` entry or a nested subcommand from a previous `cli.subcommand` result (e.g. `uv run <tool>` or `kubectl config <subcmd>`).
- `opts` supports optional `zero_opts` and `value_opts` (Rego sets or arrays, both default to `{}`), handling `--flag=val`, attached short `-C/dir`, and bundled short `-pq`.
- `glob_indices` is 0-based into `args` and `argv` is `[name, ...args]`, so `sub` passes straight into `cli.parse(sub, ...)`, `cli.subcommand(sub, ...)`, or `cli.unwrap_launcher(sub)`.

```rego
import data.omp.lib.cli

# Allow read-only `kubectl` calls, even with `-n prod` / `--context=staging`,
# while failing closed on unknown global flags or secret reads.
bash_command_capabilities contains [cmd.index, "k8s.read"] if {
	some cmd in bash_commands
	cmd.name == "kubectl"
	sub := cli.subcommand(cmd, {
		"zero_opts": {"--all-namespaces", "-A"},
		"value_opts": {"-n", "--namespace", "--context", "--kubeconfig"},
	})
	sub.name in {"get", "describe", "logs"}
	not ("secrets" in sub.args)
}
```

#### Explicit-Polarity Flag Checks (`has_*` vs `may_have_*` vs `no_*`)

Flag helpers make fail-closed polarity explicit so allow rules and deny/restriction rules can never silently flip polarity on a globbed option (`*`):

- **Allow / positive polarity** (returns **`false`** on `glob_option` or `unknown_option`):
  - `cli.has_flag(cmd_or_sub, opts, targets)` / `cli.parsed_has_flag(parsed, targets)`: exact flag match — safe for requiring a read-only flag like `--check` or `-l`.
- **Deny / negative polarity** (returns **`true`** on `glob_option`):
  - `cli.may_have_flag(cmd_or_sub, opts, targets)` / `cli.parsed_may_have_flag(parsed, targets)`: exact match OR `parsed.glob_option` — safe for detecting dangerous/mutating flags like `-f` / `--force`.
  - `cli.may_have_gnu_flag(cmd_or_sub, opts, targets)` / `cli.parsed_may_have_gnu_flag(parsed, targets)`: GNU `--prefix` match OR `parsed.glob_option`.
- **Absence checks** (returns **`false`** on `glob_option`, i.e., `not cli.may_have_*`):
  - `cli.no_flag(cmd_or_sub, opts, targets)` / `cli.no_gnu_flag(cmd_or_sub, opts, targets)` (and `cli.parsed_no_flag(parsed, targets)` / `cli.parsed_no_gnu_flag(parsed, targets)`): proves none of `targets` (and no globbed option) is present.
- **Option value & low-level matchers:**
  - `cli.parsed_values(parsed, flags)`: returns all values collected across `flags` (e.g. `{"-o", "--output"}`) from a `cli.parse` result. Check `parsed.glob_option` alongside it when enforcing allow/deny polarity, since a globbed option value stops scanning early with `glob_option: true`.
- **Help & positional argument checks:**
  - `cli.is_clean_help(cmd_or_sub)`: `true` when `args` consists strictly of `-h` / `--help` with no globs or other arguments.
  - `cli.literal_arg(cmd_or_sub, idx)`: returns `args[idx]` only when in bounds and non-globbed (`not (idx in target.glob_indices)`; **undefined** otherwise).
  - `cli.rest(cmd_or_sub, parsed)`: slices trailing tokens starting at `parsed.next_index` into a standard `{offset, name, argv, args, glob_indices, name_is_glob}` target (**undefined** if no tokens remain).

```rego
import data.omp.lib.cli

# Positive polarity (allow rule): requires `--check` and fails closed on globs or unknown options.
is_check(cmd) if cli.has_flag(cmd, {}, {"--check"})

# Negative polarity (deny rule): matches `-e`, `-ve`, `--execute`, or any globbed option `*`.
may_exec(cmd) if cli.may_have_flag(cmd, {"value_opts": {"-C", "--dir"}}, {"-e", "--execute"})

# Absence check (allow rule): proves `-o` / `--output` is absent and no option is globbed.
no_output_file(cmd) if cli.no_gnu_flag(cmd, {"value_opts": {"-o", "--output"}}, {"-o", "--output"})
```

#### `cli.unwrap_launcher(cmd_or_sub)`, `cli.unwrap_launcher_with(cmd_or_sub, extra_specs)`, `cli.default_launcher_specs`

Unwrap nested command launchers (`env`, `sudo`, `doas`, `mise` (`mise exec --`), `timeout`, `gtimeout`, `nice`, `time`, `stdbuf`, `exec`, `nohup`, `command`, `builtin`, `noglob`, `nocorrect`, `busybox`, `-`) using the same built-in launcher table as the runtime's reinterpretable-command analyzer:

- `cli.unwrap_launcher(cmd)` → returns `{offset, name, argv, args, glob_indices, name_is_glob}` (or **undefined** when a launcher is rejected).
- `cli.unwrap_launcher_with(cmd, extra_specs)` → merges `extra_specs` over `cli.default_launcher_specs` before unwrapping.

```rego
import data.omp.lib.cli

# Inspect the inner command even when wrapped in `timeout 30 env FOO=1 ...`
# or a custom company wrapper `cf-run --env prod <cmd...>`.
inner_command_name(cmd) := res.name if {
	res := cli.unwrap_launcher_with(cmd, {
		"cf-run": {"value_opts": ["--env", "-e"]},
	})
}
```

#### `cli.command_basename(exe) -> string`

Strips POSIX `/` or Windows `\` path prefixes and a trailing case-insensitive `.exe` suffix (e.g. `"/usr/local/bin/git"` → `"git"`, `"C:\\Program Files\\Git\\git.EXE"` → `"git"`).

#### `cli.has_exact_arg(target, wanted)`

Exact match across all elements of `target.args` (for a `cmd`/`sub` object), including after `"--"` (useful when checking literal targets like `git checkout -- .`; prefer `cli.has_flag` / `cli.may_have_flag` / `cli.no_flag` for option parsing).

#### `cli.is_secret_key_name(s) -> boolean`

Case-insensitive heuristic matching secret-looking config or environment key names (`token|secret|key|password|oauth|cred|auth`). Useful for guarding `npm config get`, `env`, or custom CLI config readers.

```rego
import data.omp.lib.cli

# Prompt whenever `mytool config get <key>` asks for a secret-looking key.
prompt contains {
	"rule_id": "user.mytool_secret_config",
	"reason": sprintf("Reading secret-looking config key: %s", [sub.args[1]]),
} if {
	some cmd in bash_commands
	cmd.name == "mytool"
	sub := cli.subcommand(cmd, {})
	sub.name == "config"
	sub.args[0] == "get"
	cli.is_secret_key_name(sub.args[1])
}
```
