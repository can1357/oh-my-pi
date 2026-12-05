# Built-in bash capability rules and aggregate capability groups.
#
# Self-contained capability rules live here on `bash_command_capabilities`.
# Lookup tables and multi-helper CLI classifiers (`git`, `gh`, `glab`, JS/TS,
# Python, `kubectl`) live in `bash_capabilities_internal.rego`
# (`package omp.permissions.internal`) so helper names cannot collide with user
# or plugin rules in `package omp.permissions`.

package omp.permissions

import rego.v1
import data.omp.lib.cli

# ---------------------------------------------------------------------------
# Table-driven simple command & subcommand capabilities
# ---------------------------------------------------------------------------

bash_command_capabilities contains [cmd.index, cap] if {
	some cmd in bash_commands
	cap := data.omp.permissions.internal.cap_by_cmd[cmd.name]
}

bash_command_capabilities contains [cmd.index, cap] if {
	some cmd in bash_commands
	cap := data.omp.permissions.internal.cap_by_cmd_with_args[cmd.name]
	count(cmd.args) >= 1
}

bash_command_capabilities contains [cmd.index, entry.cap] if {
	some cmd in bash_commands
	entry := data.omp.permissions.internal.subcmd1_by_cmd[cmd.name]
	cli.literal_arg(cmd, 0) in entry.subs
}

bash_command_capabilities contains [cmd.index, entry.cap] if {
	some cmd in bash_commands
	entry := data.omp.permissions.internal.subcmd2_by_cmd[cmd.name]
	cli.literal_arg(cmd, 1) in entry.subs[cli.literal_arg(cmd, 0)]
}

bash_command_capabilities contains [cmd.index, entry.cap] if {
	some cmd in bash_commands
	entry := data.omp.permissions.internal.exact_arg1_by_cmd[cmd.name]
	count(cmd.args) == 1
	cli.literal_arg(cmd, 0) == entry.arg
}

bash_command_capabilities contains [cmd.index, entry.cap] if {
	some cmd in bash_commands
	entry := data.omp.permissions.internal.flag_arg2_by_cmd[cmd.name]
	count(cmd.args) == 2
	cli.literal_arg(cmd, 0) == entry.flag
	not startswith(cli.literal_arg(cmd, 1), "-")
}

# ---------------------------------------------------------------------------
# Flag-aware filesystem, shell, network, toolchain & inspection rules
# ---------------------------------------------------------------------------

# `uniq`: read-only only when at most 1 positional operand (2nd positional is output file).
bash_command_capabilities contains [cmd.index, "fs.read"] if {
	some cmd in bash_commands
	cmd.name == "uniq"
	parsed := cli.parse(cmd, {"value_opts": {"-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"}})
	not parsed.glob_option
	not parsed.glob_positional
	count(parsed.positionals) <= 1
}

bash_command_capabilities contains [cmd.index, "fs.read"] if {
	some cmd in bash_commands
	cmd.name == "tree"
	cli.no_flag(cmd, {"value_opts": {"-o"}}, {"-o"})
}

bash_command_capabilities contains [cmd.index, "fs.read"] if {
	some cmd in bash_commands
	cmd.name == "sort"
	cli.no_gnu_flag(
		cmd,
		{"value_opts": {"-o", "--output", "-t", "-k", "-T", "-S", "--field-separator", "--key", "--temporary-directory", "--buffer-size"}},
		{"-o", "--output"},
	)
}

bash_command_capabilities contains [cmd.index, "fs.read"] if {
	some cmd in bash_commands
	cmd.name in {"find", "gfind"}
	not cli.has_exact_arg(cmd, {"--"})
	cli.no_flag(cmd, {"single_dash_long": true}, {
		"-delete", "-exec", "-execdir", "-ok", "-okdir",
		"-fprint", "-fprint0", "-fprintf", "-fls",
	})
}

bash_command_capabilities contains [cmd.index, "fs.delete"] if {
	some cmd in bash_commands
	cmd.name in {"find", "gfind"}
	cli.has_exact_arg(cmd, {"-delete"})
}

bash_command_capabilities contains [cmd.index, "fs.read"] if {
	some cmd in bash_commands
	cmd.name in {"tar", "gtar"}
	startswith(cmd.args[0], "-")
	parsed := cli.parse(cmd, {
		"value_opts": {"-f", "-C", "-T", "-X", "-s", "-b", "--file", "--directory", "--files-from", "--exclude-from", "--transform"},
	})
	cli.parsed_has_flag(parsed, {"-t", "--list"})
	cli.parsed_no_gnu_flag(parsed, {
		"-c", "-x", "-r", "-u", "-A",
		"--create", "--extract", "--get", "--append", "--update",
		"--delete", "--catenate", "--concatenate", "--index-file",
	})
}

bash_command_capabilities contains [cmd.index, "fs.read"] if {
	some cmd in bash_commands
	cmd.name == "unzip"
	parsed := cli.parse(cmd, {"value_opts": {"-d", "-x", "-P", "-O", "-I"}, "stop_at_positional": true})
	cli.parsed_has_flag(parsed, {"-l", "-Z", "-p"})
	cli.parsed_no_flag(parsed, {"-x", "-d"})
}

# `bash`/`sh`/`zsh -n` syntax check only (rejects `+n`, `-o`/`+o`, `--rcfile`, `-c`, globs).
bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name in {"bash", "sh", "zsh"}
	parsed := cli.parse(cmd, {
		"value_opts": {"-o", "+o", "-O", "+O", "--rcfile", "--init-file"},
		"zero_opts": {"-n", "-v", "-x", "-e", "-u", "-f", "--norc", "--noprofile", "--posix"},
		"stop_at_positional": true,
		"skip_glob_positional": false,
		"allow_plus_options": true,
		"stop_on_unknown_option": true,
	})
	cli.parsed_has_flag(parsed, {"-n"})
	cli.parsed_no_flag(parsed, {"+n", "-o", "+o", "-O", "+O", "--rcfile", "--init-file", "-c", "--command"})
	_ := cli.rest(cmd, parsed)
}

bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name == "ip"
	sub := cli.subcommand(cmd, {
		"zero_opts": {"-4", "-6", "-br", "-brief", "-j", "-json", "-o", "-oneline", "-s", "-stats", "-d", "-details", "-c", "-color"},
	})
	sub.name in {"a", "addr", "address", "l", "link", "r", "route", "n", "neigh", "neighbor", "rule"}
	data.omp.permissions.internal.ip_read_action(sub)
}

bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name == "ifconfig"
	count(cmd.args) <= 1
	count(cmd.glob_indices) == 0
}

bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name == "route"
	count(cmd.glob_indices) == 0
	every a in cmd.args {
		a in {"-n", "-e", "-4", "-6", "-A", "inet", "inet6"}
	}
}

bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name == "arp"
	parsed := cli.parse(cmd, {})
	cli.parsed_has_flag(parsed, {"-a", "-n"})
	cli.parsed_no_flag(parsed, {"-d", "-s", "-S", "-f"})
}

bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name == "date"
	cli.no_gnu_flag(cmd, {"value_opts": {"-d", "--date", "-f", "--file", "-r", "--reference", "-s", "--set"}}, {"-s", "--set"})
}

bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name == "hostname"
	parsed := cli.parse(cmd, {"value_opts": {"-F", "--file"}})
	cli.parsed_no_gnu_flag(parsed, {"-F", "--file"})
	not parsed.glob_positional
	count(parsed.positionals) == 0
}

bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name == "ss"
	cli.no_gnu_flag(cmd, {}, {"-K", "--kill"})
}

bash_command_capabilities contains [cmd.index, "fs.read"] if {
	some cmd in bash_commands
	cmd.name == "jq"
	not data.omp.permissions.internal.jq_may_read_env(cmd)
}

bash_command_capabilities contains [cmd.index, "shell.secrets"] if {
	some cmd in bash_commands
	cmd.name == "env"
	cli.may_have_gnu_flag(cmd, {
		"value_opts": {"-a", "--argv0", "-u", "--unset", "-C", "--chdir", "-P", "--env0-from", "-S", "--split-string"},
		"zero_opts": {"-0", "--null", "-i", "--ignore-environment", "-v", "--debug"},
	}, {"-S", "--split-string"})
}

bash_command_capabilities contains [cmd.index, "shell.secrets"] if {
	some cmd in bash_commands
	cmd.name == "env"
	parsed := cli.parse(cmd, {
		"value_opts": {"-a", "--argv0", "-u", "--unset", "-C", "--chdir", "-P", "--env0-from", "-S", "--split-string"},
		"zero_opts": {"-0", "--null", "-i", "--ignore-environment", "-v", "--debug"},
	})
	every p in parsed.positionals {
		contains(p, "=")
	}
}

bash_command_capabilities contains [cmd.index, "shell.secrets"] if {
	some cmd in bash_commands
	cmd.name == "printenv"
	parsed := cli.parse(cmd, {"zero_opts": {"-0", "--null"}})
	count(parsed.positionals) == 0
}

bash_command_capabilities contains [cmd.index, "shell.secrets"] if {
	some cmd in bash_commands
	cmd.name == "printenv"
	parsed := cli.parse(cmd, {"zero_opts": {"-0", "--null"}})
	some p in parsed.positionals
	cli.is_secret_key_name(p)
}

bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name == "man"
	cli.no_gnu_flag(
		cmd,
		{"value_opts": {"-P", "--pager", "-H", "--html", "-p", "--preprocessor"}},
		{"-P", "--pager", "-H", "--html", "-p", "--preprocessor"},
	)
}

bash_command_capabilities contains [cmd.index, "shell.read"] if {
	some cmd in bash_commands
	cmd.name == "printf"
	cli.no_flag(cmd, {}, {"-v"})
}

bash_command_capabilities contains [cmd.index, "fs.read"] if {
	some cmd in bash_commands
	cmd.name == "base64"
	cli.no_gnu_flag(cmd, {"value_opts": {"-o", "--output", "-i", "--input"}}, {"-o", "--output"})
}

bash_command_capabilities contains [cmd.index, "k8s.read"] if {
	some cmd in bash_commands
	cmd.name == "helm"
	sub := cli.subcommand(cmd, {})
	sub.name == "template"
	cli.no_gnu_flag(
		sub,
		{"value_opts": {"--output-dir", "--post-renderer", "--post-renderer-args"}},
		{"--output-dir", "--post-renderer", "--post-renderer-args"},
	)
}

bash_command_capabilities contains [cmd.index, "docker.read"] if {
	some cmd in bash_commands
	cmd.name == "docker"
	sub1 := cli.subcommand(cmd, {})
	sub1.name == "compose"
	sub2 := cli.subcommand(sub1, {})
	sub2.name == "config"
	cli.no_gnu_flag(sub2, {"value_opts": {"-o", "--output"}}, {"-o", "--output"})
}

bash_command_capabilities contains [cmd.index, "go.check"] if {
	some cmd in bash_commands
	cmd.name in {"gofmt", "goimports", "gofumpt"}
	cli.no_flag(cmd, {"single_dash_long": true}, {"-w", "--w"})
}

bash_command_capabilities contains [cmd.index, "go.check"] if {
	some cmd in bash_commands
	cmd.name == "golangci-lint"
	sub := cli.subcommand(cmd, {})
	sub.name in {"run", "linters", "formatters", "version", "config"}
	cli.no_gnu_flag(sub, {}, {"--fix"})
}

bash_command_capabilities contains [cmd.index, "go.check"] if {
	some cmd in bash_commands
	cmd.name == "go"
	sub1 := cli.subcommand(cmd, {})
	sub1.name == "tool"
	sub2 := cli.subcommand(sub1, {})
	sub2.name == "golangci-lint"
	sub3 := cli.subcommand(sub2, {})
	sub3.name in {"run", "linters", "formatters", "version", "config"}
	cli.no_gnu_flag(sub3, {}, {"--fix"})
}

bash_command_capabilities contains [cmd.index, "net.probe"] if {
	some cmd in bash_commands
	cmd.name in {"ping", "ping6"}
	cli.has_flag(cmd, {"value_opts": {"-c", "-i", "-W", "-w", "-t", "-s", "-p", "-I", "-Q", "-M", "-S", "-F", "-B", "-T", "-m"}}, {"-c"})
}

bash_command_capabilities contains [cmd.index, "go.check"] if {
	some cmd in bash_commands
	cmd.name == "go"
	sub := cli.subcommand(cmd, {})
	sub.name == "env"
	cli.no_flag(sub, {"single_dash_long": true}, {"-w", "--w", "-u", "--u"})
}

bash_command_capabilities contains [cmd.index, "rust.check"] if {
	some cmd in bash_commands
	cmd.name == "cargo"
	sub := cli.subcommand(cmd, {})
	sub.name == "clippy"
	cli.no_gnu_flag(sub, {}, {"--fix"})
}

bash_command_capabilities contains [cmd.index, "rust.check"] if {
	some cmd in bash_commands
	cmd.name == "cargo"
	sub := cli.subcommand(cmd, {})
	sub.name == "fmt"
	cli.has_flag(sub, {"value_opts": {"--manifest-path", "-p", "--package", "--message-format", "--color"}}, {"--check"})
}

bash_command_capabilities contains [cmd.index, "rust.check"] if {
	some cmd in bash_commands
	cmd.name == "rustfmt"
	cli.has_flag(cmd, {"value_opts": {"--edition", "--config-path", "--config", "--color", "--emit", "--files-with-diff"}}, {"--check"})
}

bash_command_capabilities contains [cmd.index, "brew.read"] if {
	some cmd in bash_commands
	cmd.name == "brew"
	sub := cli.subcommand(cmd, {})
	sub.name == "upgrade"
	cli.has_flag(sub, {"value_opts": {"--appdir", "--language", "--os", "--arch"}}, {"-n", "--dry-run"})
}

# ---------------------------------------------------------------------------
# Multi-helper CLI classifiers (delegated to `package omp.permissions.internal`)
# ---------------------------------------------------------------------------

bash_command_capabilities contains [cmd.index, cap] if {
	some cmd in bash_commands
	cap := data.omp.permissions.internal.cap_complex_cmd(cmd)
}

capability_groups["builtin.read"] contains cap if some cap in {
	"fs.read", "shell.read", "git.read", "gh.read", "glab.read",
	"docker.read", "k8s.read", "brew.read", "apk.read", "ssh.read",
}
capability_groups["builtin.check"] contains cap if some cap in {"go.check", "rust.check", "js.check", "python.check"}
capability_groups["builtin.secrets"] contains cap if some cap in {"gh.secrets", "glab.secrets", "js.secrets", "k8s.secrets", "shell.secrets"}
capability_groups["builtin.destructive"] contains cap if some cap in {"fs.delete", "git.destructive"}
capability_groups["builtin.remote_read"] contains cap if some cap in {"gh.read", "glab.read", "k8s.read", "net.dns", "net.probe"}
capability_groups["builtin.write"] contains cap if some cap in {"fs.write", "git.write"}
capability_groups["builtin.remote_write"] contains cap if some cap in {"git.push", "gh.write", "glab.write"}
