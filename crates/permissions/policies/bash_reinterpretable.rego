package omp.permissions.internal

import rego.v1
import data.omp.lib.cli

# Reinterpretable-execution and launcher/interpreter flag policy.
#
# Launchers are declared via sparse partial object rules (`launcher_spec[name]`)
# so user and plugin policies can extend them declaratively. Command/subcommand
# dangerous flags are expressed as declarative specs over
# `omp.internal.match_argv_spec(...)`.

# ---------------------------------------------------------------------------
# Extensible launcher table (commands that wrap and invoke another command)
# ---------------------------------------------------------------------------

effective_launcher_spec := object.union(cli.default_launcher_specs, data.omp.permissions.launcher_spec) if {
	data.layer == "operator"
}

effective_launcher_spec := cli.default_launcher_specs if {
	data.layer != "operator"
}

# ---------------------------------------------------------------------------
# Entry point: `is_reinterpretable_argv(argv, glob_indices)` (1 unwrap crossing)
# ---------------------------------------------------------------------------

is_reinterpretable_argv(argv, glob_indices) if {
	unwrap := omp.internal.unwrap_launcher(argv, glob_indices, effective_launcher_spec)
	unwrap_is_reinterpretable(argv, glob_indices, unwrap)
}

unwrap_is_reinterpretable(_, _, unwrap) if unwrap == null

unwrap_is_reinterpretable(argv, glob_indices, unwrap) if {
	unwrap != null
	unwrap.offset < count(argv)
	unwrapped_command_reinterpretable(argv, unwrap.offset, lower(unwrap.name), glob_indices)
}

# ---------------------------------------------------------------------------
# Declarative reinterpretable command/subcommand/flag table
# ---------------------------------------------------------------------------

posix_shells := {
	"sh", "bash", "zsh", "dash", "ash", "ksh", "ksh93", "mksh", "pdksh", "csh",
	"tcsh", "fish", "rbash", "osh", "ysh", "nu",
}

interp_opts(value_opts, zero_opts) := {
	"value_opts": value_opts,
	"zero_opts": zero_opts,
	"stop_at_positional": true,
	"unknown_opt_may_take_value": true,
}

subcmd_reject_spec(pos) := {
	"opts": {"stop_at_positional": true, "skip_glob_positional": false, "stop_after_dash_dash": true},
	"reject_glob_subcommand": true,
	"reject_positionals": [pos],
}

posix_shell_spec := {
	"opts": object.union(
		interp_opts(
			["-o", "+o", "-O", "+O", "--rcfile", "--init-file"],
			["-n", "-v", "-x", "-e", "-u", "-f", "-i", "-l", "-s", "--login", "--norc", "--noprofile", "--posix", "--version", "--help"],
		),
		{"allow_plus_options": true},
	),
	"flags": {"-c", "--command"},
	"gnu_prefix": true,
}
node_exec_flags := {"-e", "-p", "-r", "--eval", "--print", "--require", "--import", "--loader", "--experimental-loader", "--preload"}
python_spec := {
	"opts": interp_opts(
		["-W", "-X", "-m", "-Q", "--check-hash-based-pycs"],
		["-V", "--version", "-h", "--help", "-u", "-B", "-E", "-s", "-S", "-O", "-OO", "-I", "-i", "-v", "-q", "-d", "-b"],
	),
	"flags": {"-c"},
}

git_pack_spec := {"flags": {"--upload-pack", "--receive-pack"}, "gnu_prefix": true}
git_exec_pack_spec := {"flags": {"--exec", "--upload-pack", "--receive-pack"}, "gnu_prefix": true}
git_tool_spec := {"flags": {"-x", "-t", "--extcmd", "--tool"}, "gnu_prefix": true}
go_toolexec_spec := {"opts": {"single_dash_long": true}, "flags": {"-toolexec", "--toolexec"}}
go_exec_spec := {"opts": {"single_dash_long": true}, "flags": {"-toolexec", "--toolexec", "-exec", "--exec"}}

reinterpret_cmd_spec[c] := posix_shell_spec if some c in posix_shells
reinterpret_cmd_spec[c] := {"always": true} if some c in {"eval", "xargs"}
reinterpret_cmd_spec[c] := {
	"opts": {"single_dash_long": true},
	"flags": {"-exec", "-execdir", "-ok", "-okdir"},
} if some c in {"find", "gfind"}
unwrapped_command_reinterpretable(argv, offset, cmd_name, _) if {
	cmd_name in {"find", "gfind"}
	some i, arg in argv
	i > offset
	arg in {"-exec", "-execdir", "-ok", "-okdir"}
}
unwrapped_command_reinterpretable(argv, offset, cmd_name, glob_indices) if {
	cmd_name in {"find", "gfind"}
	some i, arg in argv
	i > offset
	i in glob_indices
	startswith(arg, "-")
}
reinterpret_cmd_spec["man"] := {
	"opts": {"value_opts": ["-P", "--pager", "-H", "--html", "-p", "--preprocessor"]},
	"flags": {"-P", "--pager", "-H", "--html", "-p", "--preprocessor"},
	"gnu_prefix": true,
}
reinterpret_cmd_spec[c] := {
	"opts": {"value_opts": ["-f", "-C"]},
	"flags": {
		"-I", "-F", "--to-command", "--checkpoint-action", "--use-compress-program",
		"--rsh-command", "--info-script", "--new-volume-script", "--rmt-command",
	},
	"gnu_prefix": true,
} if some c in {"tar", "gtar"}
reinterpret_cmd_spec[c] := {
	"opts": interp_opts(
		["-C", "--conditions", "--input-type", "--env-file", "--title"],
		["-v", "--version", "-h", "--help", "-c", "--check", "--test", "--watch", "--no-warnings", "--experimental-strip-types"],
	),
	"flags": node_exec_flags,
	"gnu_prefix": true,
} if some c in {"node", "nodejs"}
reinterpret_cmd_spec["bun"] := {
	"opts": interp_opts(
		["-C", "--conditions", "--env-file", "--cwd", "--config", "--define"],
		["-v", "--version", "-h", "--help", "--hot", "--watch", "--silent", "--smol"],
	),
	"flags": node_exec_flags,
	"gnu_prefix": true,
}
reinterpret_cmd_spec["ruby"] := {
	"opts": interp_opts(
		["-r", "-I", "-C", "-E", "--encoding"],
		["-v", "--version", "-h", "--help", "-c", "-w", "-W", "-d", "-n", "-p", "-a", "-l", "-s"],
	),
	"flags": {"-e", "--eval"},
	"gnu_prefix": true,
}
reinterpret_cmd_spec["perl"] := {
	"opts": interp_opts(
		["-I", "-M", "-m"],
		["-v", "-V", "-h", "-c", "-w", "-W", "-n", "-p", "-a", "-l", "-T", "-t"],
	),
	"flags": {"-e", "-E"},
}
reinterpret_cmd_spec["php"] := {
	"opts": interp_opts(
		["-d", "-c", "-z"],
		["-v", "--version", "-h", "--help", "-l", "-m", "-i", "-a", "-n"],
	),
	"flags": {"-r", "-R", "-B", "-E"},
}
reinterpret_cmd_spec[c] := {"opts": interp_opts(["-l"], ["-v", "-i", "-W"]), "flags": {"-e"}} if some c in {"lua", "luajit"}
reinterpret_cmd_spec["osascript"] := {"opts": interp_opts(["-l", "-s"], ["-i"]), "flags": {"-e"}}
reinterpret_cmd_spec[c] := {
	"opts": {"value_opts": ["-e", "-f", "-g", "-t", "-T", "--regexp", "--file", "--glob", "--iglob", "--type", "--type-not"]},
	"flags": {"--pre"},
	"gnu_prefix": true,
} if some c in {"rg", "ripgrep"}
reinterpret_cmd_spec[c] := {"opts": {}, "flags": {"--compress-program"}, "gnu_prefix": true} if some c in {"sort", "gsort"}
reinterpret_cmd_spec["helm"] := {"opts": {}, "flags": {"--post-renderer", "--post-renderer-args"}, "gnu_prefix": true}
reinterpret_cmd_spec["jq"] := {"opts": {"stop_at_positional": true}}
reinterpret_cmd_spec["deno"] := {
	"opts": object.union(
		interp_opts(
			["-c", "--config", "--import-map", "--lock", "--ext", "-L", "--log-level", "--env-file"],
			["-V", "--version", "-h", "--help", "-q", "--quiet"],
		),
		{"skip_glob_positional": false, "stop_after_dash_dash": true},
	),
	"reject_glob_subcommand": true,
	"reject_positionals": ["eval"],
}

reinterpret_cmd_spec["git"] := {
	"opts": object.union(
		interp_opts(
			["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--list-cmds", "--attr-source"],
			["--bare", "--no-pager", "-p", "--paginate", "-P", "--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks", "--version", "-v", "--help", "-h"],
		),
		{"skip_glob_positional": false},
	),
	"flags": {"-c", "--config-env", "--exec-path", "--upload-pack", "--receive-pack"},
	"reject_glob_subcommand": true,
	"subcommands": {
		"clone": {"flags": {"-c", "-u", "--config", "--upload-pack", "--receive-pack"}, "gnu_prefix": true},
		"fetch": git_pack_spec,
		"pull": git_pack_spec,
		"ls-remote": {"flags": {"-u", "--upload-pack", "--receive-pack"}, "gnu_prefix": true},
		"push": git_exec_pack_spec,
		"archive": git_exec_pack_spec,
		"remote": git_pack_spec,
		"send-pack": git_exec_pack_spec,
		"fetch-pack": git_pack_spec,
		"receive-pack": git_pack_spec,
		"upload-pack": git_pack_spec,
		"rebase": {"flags": {"-x", "--exec"}, "gnu_prefix": true},
		"difftool": git_tool_spec,
		"mergetool": git_tool_spec,
		"grep": {"opts": {"value_opts": ["-e", "-f"]}, "flags": {"-O", "--open-files-in-pager"}, "gnu_prefix": true},
		"instaweb": {"flags": {"-d", "--httpd"}, "gnu_prefix": true},
		"filter-branch": {
			"flags": {
				"--env-filter", "--tree-filter", "--index-filter", "--parent-filter",
				"--msg-filter", "--commit-filter", "--tag-name-filter",
				"--subdirectory-filter", "--setup",
			},
			"gnu_prefix": true,
		},
		"send-email": {"flags": {"--sendmail-cmd", "--to-cmd", "--cc-cmd"}, "gnu_prefix": true},
		"submodule": subcmd_reject_spec("foreach"),
		"bisect": subcmd_reject_spec("run"),
	},
}

reinterpret_cmd_spec["go"] := {
	"opts": object.union(interp_opts(["-C"], []), {"skip_glob_positional": false}),
	"reject_glob_subcommand": true,
	"subcommands": {
		"build": go_toolexec_spec,
		"install": go_toolexec_spec,
		"list": go_toolexec_spec,
		"test": go_exec_spec,
		"run": go_exec_spec,
		"vet": {"opts": {"single_dash_long": true}, "flags": {"-toolexec", "--toolexec", "-vettool", "--vettool"}},
	},
}

reinterpret_cmd_spec["mise"] := {
	"opts": {"stop_at_positional": true, "skip_glob_positional": false, "unknown_opt_may_take_value": true},
	"reject_glob_subcommand": true,
	"subcommands": {s: {"always": true} | some s in {"exec", "x", "run", "r", "watch", "w", "task"}},
}

# 1. Unified declarative spec evaluation (single Rust crossing, includes POSIX shells).
unwrapped_command_reinterpretable(argv, offset, name, glob_indices) if {
	spec := reinterpret_cmd_spec[name]
	omp.internal.match_argv_spec(argv, offset + 1, glob_indices, spec)
}
# 2. Python (`python`, `python3`, `python3.12`, ...).
is_python_bin(name) if {
	regex.match(`^python(?:\d+(?:\.\d+)*)?$`, name)
}

unwrapped_command_reinterpretable(argv, offset, name, glob_indices) if {
	is_python_bin(name)
	omp.internal.match_argv_spec(argv, offset + 1, glob_indices, python_spec)
}

# 3. `tar` / `gtar` legacy non-dash bundled mode key (`I`/`F`, or glob in mode key slot).
tar_legacy_mode_reinterpretable(_, idx, glob_indices) if idx in glob_indices
tar_legacy_mode_reinterpretable(first_arg, _, _) if regex.match(`[IF]`, first_arg)

unwrapped_command_reinterpretable(argv, offset, name, glob_indices) if {
	name in {"tar", "gtar"}
	idx := offset + 1
	first_arg := argv[idx]
	not startswith(first_arg, "-")
	tar_legacy_mode_reinterpretable(first_arg, idx, glob_indices)
}

# 4. PowerShell (`pwsh` / `powershell`).
pwsh_exec_flags := {"command", "commandwithargs", "cmd", "cwa", "encodedcommand", "enc", "ec"}
pwsh_value_flags := {"workingdirectory", "wd", "configurationname", "configurationfile", "executionpolicy", "ep", "inputformat", "if", "outputformat", "of", "windowstyle", "w", "custompipename", "settingsfile"}

pwsh_flag_name(tok) := lower(split(split(substring(tok, 1, count(tok) - 1), ":")[0], "=")[0])
pwsh_flag_matches(tok, targets) if {
	startswith(tok, "-")
	flag := pwsh_flag_name(tok)
	flag != ""
	some target in targets
	startswith(target, flag)
}

pwsh_is_value_flag(tok) if {
	not contains(tok, ":")
	not contains(tok, "=")
	pwsh_flag_matches(tok, pwsh_value_flags)
}

has_pwsh_prior_file_flag(argv, offset, i) if {
	some j, prev in argv
	j > offset
	j < i
	pwsh_flag_matches(prev, {"file"})
	not pwsh_is_value_flag(argv[j - 1])
}

unwrapped_command_reinterpretable(argv, offset, name, glob_indices) if {
	name in {"pwsh", "powershell", "cmd"}
	some i in glob_indices
	i > offset
	i < count(argv)
}

unwrapped_command_reinterpretable(argv, offset, name, _) if {
	name in {"pwsh", "powershell"}
	some i, arg in argv
	i > offset
	pwsh_flag_matches(arg, pwsh_exec_flags)
	not has_pwsh_prior_file_flag(argv, offset, i)
}
# Windows PowerShell defaults a bare positional arg to -Command; pwsh treats it as -File.
unwrapped_command_reinterpretable(argv, offset, "powershell", _) if {
	some i, arg in argv
	i > offset
	not startswith(arg, "-")
	not has_pwsh_prior_file_flag(argv, offset, i)
}

# 5. Windows `cmd.exe` (`/c`, `/k`, `/r`, or globs).
unwrapped_command_reinterpretable(argv, offset, "cmd", _) if {
	some i, arg in argv
	i > offset
	regex.match(`(?i)^/[ckr]`, arg)
}

# 6. Fallback for commands without a dedicated handler: embedded POSIX shell
#    invocation or generic `-c`/`-e`/`--command`/`--eval` paired with shell metacharacters.
has_dedicated_reinterpretable_handler(name) if reinterpret_cmd_spec[name]
has_dedicated_reinterpretable_handler(name) if is_python_bin(name)
has_dedicated_reinterpretable_handler(name) if name in {"pwsh", "powershell", "cmd"}

unwrapped_command_reinterpretable(argv, offset, name, glob_indices) if {
	not has_dedicated_reinterpretable_handler(name)
	some i, arg in argv
	i > offset
	lower(cli.command_basename(arg)) in posix_shells
	omp.internal.match_argv_spec(argv, i + 1, glob_indices, posix_shell_spec)
}

has_non_posix_control(s) if {
	regex.match("[\n\r;&|<>`$()]", s)
}

unwrapped_command_reinterpretable(argv, offset, name, _) if {
	not has_dedicated_reinterpretable_handler(name)
	some i, arg in argv
	i > offset
	is_generic_reinterpret_flag_arg(arg)
	some j, other in argv
	j > offset
	has_non_posix_control(other)
}

is_generic_reinterpret_flag_arg(arg) if {
	regex.match(`^(?:-[^-]*[ce]|--(?:command|eval)(?:=|$))`, arg)
}

is_generic_reinterpret_flag_arg(arg) if {
	regex.match(`\s(?:-[^-\s]*[ce]|--(?:command|eval))(?:[=\s]|$)`, arg)
}
