# Bundled CLI/argv helper library for plugins and custom policies.
#
# Import with `import data.omp.lib.cli` in any policy or plugin module.
# All helpers are pure functions over argv/flag structures and never reference
# `input` or `data.omp.permissions`.

package omp.lib.cli

import rego.v1

# Strip POSIX `/` or Windows `\` path prefixes and a trailing `.exe` suffix.
command_basename(exe) := omp.internal.command_basename(exe)

# Default launcher specifications for `cli.unwrap_launcher`.
default_launcher_specs := {
	"-": {},
	"nohup": {"zero_opts": ["--help", "--version"]},
	"command": {"zero_opts": ["-p", "-v", "-V"]},
	"builtin": {},
	"noglob": {},
	"nocorrect": {},
	"busybox": {},
	"mise": {"fixed_prefix": ["exec", "--"]},
	"env": {
		"value_opts": ["-a", "--argv0", "-u", "--unset", "-C", "--chdir", "-P", "--env0-from"],
		"zero_opts": ["-0", "--null", "-i", "--ignore-environment", "-v", "--debug"],
		"reject_flags": ["--split-string", "-S"],
		"skip_assignments": true,
		"allow_standalone_dash": true,
	},
	"sudo": {
		"value_opts": [
			"-u", "-g", "-C", "-D", "-h", "-p", "-R", "-r", "-T", "-t", "-U",
			"--user", "--group", "--close-from", "--chdir", "--host", "--prompt",
			"--chroot", "--role", "--command-timeout", "--type", "--other-user",
		],
		"zero_opts": [
			"-A", "--askpass", "-b", "--background", "-E", "--preserve-env",
			"-H", "--set-home", "-k", "--reset-timestamp", "-K", "--remove-timestamp",
			"-n", "--non-interactive", "-P", "--preserve-groups", "-S", "--stdin",
			"-v", "--validate", "-l", "--list",
		],
		"reject_flags": ["--shell", "--login", "-s", "-i"],
		"skip_assignments": true,
	},
	"doas": {"value_opts": ["-u", "-C"], "zero_opts": ["-L", "-n"], "skip_assignments": true},
	"timeout": {"value_opts": ["-s", "--signal", "-k", "--kill-after"], "zero_opts": ["--preserve-status", "--foreground", "-v", "--verbose"], "skip_positionals": 1},
	"gtimeout": {"value_opts": ["-s", "--signal", "-k", "--kill-after"], "zero_opts": ["--preserve-status", "--foreground", "-v", "--verbose"], "skip_positionals": 1},
	"nice": {"value_opts": ["-n", "--adjustment"], "zero_opts": ["-0", "-1", "-2", "-3", "-4", "-5", "-6", "-7", "-8", "-9"]},
	"time": {"value_opts": ["-o", "--output", "-f", "--format"], "zero_opts": ["-p", "--portability", "-v", "--verbose", "-a", "--append", "-l"]},
	"stdbuf": {"value_opts": ["-i", "-o", "-e", "--input", "--output", "--error"], "zero_opts": ["--help", "--version"]},
	"exec": {"value_opts": ["-a"], "zero_opts": ["-c", "-l"]},
}

# Parse a command/subcommand/unwrapped target (`{args, glob_indices, ...}`) with `opts`.
parse(target, opts) := parse_args(target.args, target.glob_indices, opts)

# Parse a 0-based argument slice (`args`, `glob_indices`) with `opts`.
parse_args(args, glob_indices, opts) := omp.internal.parse_argv(args, 0, glob_indices, opts)

# Strict fail-closed subcommand extractor for any command/subcommand/unwrapped target.
# `opts` supports optional `zero_opts` and `value_opts` (sets or arrays).
# Returns `{name, offset, argv, args, glob_indices, name_is_glob}` (with `glob_indices`
# 0-based into `args`), or undefined when no valid subcommand is found.
subcommand(target, opts) := res if {
	res := omp.internal.subcommand(target.args, 0, target.glob_indices, opts)
	res != null
}

# Unwrap standard launchers (`env`, `sudo`, `timeout`, `nice`, `nohup`, `mise exec --`, ...)
# on any command/subcommand target. Returns `{offset, name, argv, args, glob_indices, name_is_glob}`
# (with `glob_indices` 0-based into `args`), or undefined on rejection.
unwrap_launcher(target) := unwrap_launcher_with(target, {})

# Unwrap standard launchers merged with custom `extra_specs` on any command/subcommand target.
unwrap_launcher_with(target, extra_specs) := res if {
	not object.get(target, "name_is_glob", false)
	argv_globs := [x | some g in target.glob_indices; x := g + 1]
	res := omp.internal.unwrap_launcher(
		target.argv,
		argv_globs,
		object.union(default_launcher_specs, extra_specs),
	)
	res != null
	count(res.argv) > 0
}

# ---------------------------------------------------------------------------
# Flag helpers with explicit fail-closed polarity:
#
# - Positive allowlist (`has_flag`, `parsed_has_flag`):
#   requires `not parsed.glob_option` AND `not parsed.unknown_option` so globs
#   or malformed attached payloads never satisfy a required-flag allowlist
#   (e.g. `unzip *.zip` or `unzip -d/tmp/foo` requiring `-l`/`-p`).
# - Negative blocklist (`may_have_flag`, `may_have_gnu_flag`, `parsed_may_have_*`,
#   and negated shorthands `no_flag`, `no_gnu_flag`):
#   treats `parsed.glob_option == true` as a match so globs fail closed when
#   forbidding dangerous flags (e.g. `sort` forbidding `-o`/`--output`).
# ---------------------------------------------------------------------------

_gnu_flag_matches(flag, targets) if flag in targets

_gnu_flag_matches(flag, targets) if {
	startswith(flag, "--")
	count(flag) >= 3
	some t in targets
	startswith(t, flag)
}

parsed_has_flag(parsed, targets) if {
	not parsed.glob_option
	not parsed.unknown_option
	some f in parsed.flags
	f in targets
}

parsed_may_have_flag(parsed, _) if parsed.glob_option

parsed_may_have_flag(parsed, targets) if {
	some f in parsed.flags
	f in targets
}

parsed_may_have_gnu_flag(parsed, _) if parsed.glob_option

parsed_may_have_gnu_flag(parsed, targets) if {
	some f in parsed.flags
	_gnu_flag_matches(f, targets)
}

parsed_no_flag(parsed, forbidden) if not parsed_may_have_flag(parsed, forbidden)

parsed_no_gnu_flag(parsed, forbidden) if not parsed_may_have_gnu_flag(parsed, forbidden)

# Collect all values recorded for any flag in `flags` (set or array) from a `cli.parse` result.
# Note: callers must still check `parsed.glob_option` when enforcing allow/deny polarity,
# since a globbed option value sets `parsed.glob_option == true` and stops scanning early.
parsed_values(parsed, flags) := [v |
	some f in flags
	some v in object.get(parsed.values, f, [])
]

has_flag(target, opts, targets) if parsed_has_flag(parse(target, opts), targets)

may_have_flag(target, opts, targets) if parsed_may_have_flag(parse(target, opts), targets)

may_have_gnu_flag(target, opts, targets) if parsed_may_have_gnu_flag(parse(target, opts), targets)

no_flag(target, opts, forbidden) if not may_have_flag(target, opts, forbidden)

no_gnu_flag(target, opts, forbidden) if not may_have_gnu_flag(target, opts, forbidden)

# True only when `target` (`cmd` or `sub`) has a single bare `-h` / `--help` argument
# (never matching `-h` consumed as a value-option argument or after `--`).
is_clean_help(target) if {
	not object.get(target, "name_is_glob", false)
	count(target.args) == 1
	literal_arg(target, 0) in {"-h", "--help"}
}

# Slice the remaining tokens of `target` starting at `parsed.next_index` into a standard
# `{offset, name, argv, args, glob_indices, name_is_glob}` target (undefined if no tokens remain).
# Useful after `stop_at_positional: true` or `stop_after_dash_dash: true`.
rest(target, parsed) := {
	"offset": parsed.next_index,
	"name": command_basename(tail[0]),
	"argv": tail,
	"args": array.slice(tail, 1, count(tail)),
	"glob_indices": [x | some g in target.glob_indices; g > parsed.next_index; x := g - parsed.next_index - 1],
	"name_is_glob": parsed.next_index in target.glob_indices,
} if {
	parsed.next_index < count(target.args)
	tail := array.slice(target.args, parsed.next_index, count(target.args))
}

# Fail-closed positional argument getter for any command/subcommand target.
# Returns `target.args[idx]` when in bounds and not globbed, else undefined.
literal_arg(target, idx) := target.args[idx] if {
	not (idx in target.glob_indices)
}

# True when any element of `target.args` is in `wanted` (set or array), including after `"--"`.
# Literal-token presence check (does not fail closed on globs; use for deny/destructive rules).
has_exact_arg(target, wanted) if {
	some a in target.args
	a in wanted
}

# Case-insensitive heuristic for secret-looking config or environment key names.
is_secret_key_name(s) if {
	regex.match("(?i)(token|secret|key|password|oauth|cred|auth)", s)
}
