package omp.permissions.internal

import rego.v1
import data.omp.lib.cli

# Built-in capability lookup tables and multi-helper classifiers for developer
# & systems CLIs.
#
# These rules ONLY attach capability IDs — they never emit decisions on their
# own. Security invariants:
# - Positive (`approve`) capabilities fire only on clean, expansion-free,
#   non-reinterpretable single commands or all-covered `&&` chains.
# - Restrictions (`deny`, `prompt`, `nudge`) fire across all command forms,
#   including pipes, redirections, `;`, `||`, subshells, and `$(...)`.
# - Secret-exposing or destructive invocations emit ONLY their stricter
#   capability (`*.secrets` / `*.destructive`), never `.read` or `.write`.

# ---------------------------------------------------------------------------
# Declarative lookup tables used by `bash_capabilities.rego`
# ---------------------------------------------------------------------------

cmds_by_cap := {
	"fs.read": {
		"ls", "stat", "file", "wc", "du", "diff", "cmp", "comm",
		"cut", "tr", "paste", "basename", "dirname", "realpath", "readlink", "which",
		"whereis", "shasum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "md5",
		"md5sum", "cksum", "b2sum", "base32", "strings", "cat", "tac",
		"head", "tail", "nl", "od", "hexdump", "hd", "fold", "fmt",
		"rev", "expand", "unexpand", "column", "join", "grep", "egrep", "fgrep",
		"zgrep", "zcat", "bzcat", "xzcat", "gzcat", "readelf", "nm",
		"df", "lsblk", "blkid",
	},
	"fs.write": {"mkdir", "touch", "mktemp", "cp", "mv", "ln", "chmod", "install", "truncate", "tee", "split"},
	"fs.delete": {"rm", "rmdir", "unlink", "shred"},
	"shell.read": {
		"echo", "true", "false", "uname", "infocmp",
		"ps", "pgrep", "pstree", "pidwait", "sleep", "pwd", "id", "whoami",
		"groups", "arch", "nproc", "uptime", "free", "w", "who",
		"users", "logname", "tty", "expr", "seq", "test", "[", "getconf",
		"locale", "cal", "lscpu", "lspci", "lsusb", "lsmod", "netstat",
	},
}

cap_by_cmd[cmd] := cap if {
	some cap, cmds in cmds_by_cap
	some cmd in cmds
}

cap_by_cmd_with_args := {
	"dig": "net.dns", "nslookup": "net.dns", "host": "net.dns",
	"whois": "net.probe", "traceroute": "net.probe", "tracepath": "net.probe",
}

exact_arg1_by_cmd := {
	"brew": {"cap": "brew.read", "arg": "tap"},
	"ssh-add": {"cap": "ssh.read", "arg": "-l"},
}

flag_arg2_by_cmd := {
	"ssh": {"cap": "ssh.read", "flag": "-G"},
	"ssh-keygen": {"cap": "ssh.read", "flag": "-lf"},
}

subcmd1_by_cmd := {
	"command": {"cap": "fs.read", "subs": {"-v", "-V"}},
	"apk": {"cap": "apk.read", "subs": {"info", "list", "search", "version", "policy", "stats", "dot", "audit", "verify"}},
	"go": {"cap": "go.check", "subs": {"test", "vet", "build", "list", "doc", "help", "version"}},
	"cargo": {"cap": "rust.check", "subs": {"test", "check", "build", "doc", "metadata", "tree", "version", "--version", "search", "info"}},
	"docker": {"cap": "docker.read", "subs": {"ps", "logs", "info", "inspect", "images", "wait"}},
	"helm": {"cap": "k8s.read", "subs": {"version", "--version", "help", "--help", "list", "search", "status"}},
	"brew": {"cap": "brew.read", "subs": {"config", "info", "--repo", "list", "leaves", "outdated", "doctor", "--version", "version", "search"}},
	"gh": {"cap": "gh.read", "subs": {"--help", "-h", "help", "--version", "version", "search"}},
	"glab": {"cap": "glab.read", "subs": {"--help", "-h", "help", "--version", "version"}},
	"node": {"cap": "js.check", "subs": {"-v", "--version", "--check", "-c"}},
	"npx": {"cap": "js.check", "subs": {"-v", "--version"}},
	"bun": {"cap": "js.check", "subs": {"-v", "--version"}},
	"npm": {"cap": "js.check", "subs": {"-v", "--version", "help", "--help", "view", "test"}},
	"yarn": {"cap": "js.check", "subs": {"lint", "test"}},
	"uv": {"cap": "python.check", "subs": {"--version", "--help", "help"}},
}

subcmd2_by_cmd := {
	"go": {"cap": "go.check", "subs": {
		"mod": {"tidy", "verify", "graph", "why", "download"},
		"work": {"sync"},
		"tool": {"vet", "cover"},
	}},
	"cargo": {"cap": "rust.check", "subs": {"nextest": {"run", "list"}}},
	"rustup": {"cap": "rust.check", "subs": {"target": {"list"}}},
	"docker": {"cap": "docker.read", "subs": {
		"compose": {"ps", "logs", "version", "port"},
		"manifest": {"inspect"},
	}},
	"gh": {"cap": "gh.read", "subs": {
		"repo": {"view"},
		"pr": {"view", "list", "diff", "checks", "status"},
		"issue": {"view", "list"},
		"run": {"list", "view"},
		"release": {"list", "view"},
	}},
	"glab": {"cap": "glab.read", "subs": {
		"mr": {"view", "list", "diff", "approvals", "approvers", "ci"},
		"ci": {"status", "get", "list", "trace", "lint"},
		"issue": {"view", "list"},
		"alias": {"list"},
		"repo": {"view", "search", "list", "contributors"},
		"release": {"list", "view"},
	}},
	"npm": {"cap": "js.check", "subs": {"config": {"ls", "list"}}},
	"yarn": {"cap": "js.check", "subs": {
		"run": {"lint", "test"},
		"--silent": {"lint", "test"},
	}},
}

ip_read_action(sub) if count(sub.args) == 0
ip_read_action(sub) if cli.literal_arg(sub, 0) in {"show", "list", "ls", "get"}

jq_may_read_env(cmd) if count(cmd.glob_indices) > 0
jq_may_read_env(cmd) if {
	some a in cmd.args
	regex.match(`(^|[^A-Za-z0-9_])(\$ENV|env)\b`, a)
}

js_complex_cmds := {"oxlint", "oxfmt", "tsc", "tsgo", "bunx", "npx", "yarn", "bun", "npm"}
python_complex_cmds := {"pytest", "pyright", "ruff", "python", "python3", "uv", "uvx"}

# Unified dispatcher for complex CLI classifiers (invoked once per `cmd` from `bash_capabilities.rego`).
cap_complex_cmd(cmd) := cap_git_cmd(cmd) if {
	cmd.name == "git"
} else := cap_gh_cmd(cmd) if {
	cmd.name == "gh"
} else := cap_glab_cmd(cmd) if {
	cmd.name == "glab"
} else := cap_kubectl_cmd(cmd) if {
	cmd.name == "kubectl"
} else := cap_js_cmd(cmd) if {
	cmd.name in js_complex_cmds
} else := cap_python_cmd(cmd) if {
	cmd.name in python_complex_cmds
}

# ---------------------------------------------------------------------------
# Git: git.read, git.write, git.push, git.destructive
# ---------------------------------------------------------------------------
# Global options before the subcommand are parsed strictly: only known safe
# zero-arg flags and `-C <dir>` are skipped. Dangerous global options (`-c`,
# `--config-env`, `--exec-path`, `--git-dir`, `--work-tree`, `--attr-source`)
# or unknown flags refuse to resolve a subcommand (fail-closed).

git_safe_global_zero_arg := {
	"-p", "--paginate", "--no-pager", "--bare",
	"--no-replace-objects", "--literal-pathspecs",
	"--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs",
}

git_subcmd(cmd) := cli.subcommand(cmd, {"zero_opts": git_safe_global_zero_arg, "value_opts": {"-C"}})

git_restriction_global_zero_arg := git_safe_global_zero_arg | {
	"-P", "--no-optional-locks", "--no-advice", "--no-lazy-fetch",
}

git_restriction_global_value_opts := {
	"-C", "-c", "--config-env", "--exec-path", "--git-dir", "--work-tree",
	"--namespace", "--super-prefix", "--attr-source", "--list-cmds",
}

git_restriction_subcmd(cmd) := cli.subcommand(cmd, {
	"zero_opts": git_restriction_global_zero_arg,
	"value_opts": git_restriction_global_value_opts,
})

git_always_read_subcmds := {
	"status", "grep", "rev-parse", "rev-list",
	"describe", "ls-files", "ls-remote", "ls-tree", "merge-base",
	"cat-file", "check-ignore", "blame", "shortlog",
	"for-each-ref", "name-rev", "show-ref", "count-objects",
}

git_safe_config_prefixes := [
	"user.", "core.", "init.", "branch.", "remote.", "merge.", "pull.",
	"push.", "diff.", "color.", "fetch.", "rebase.", "tag.", "status.", "log.",
]

git_is_safe_config_key(k) if {
	some p in git_safe_config_prefixes
	startswith(k, p)
}

git_destructive_flags := {
	"reset": {"--hard", "--merge"},
	"push": {"-f", "--force", "--force-with-lease", "--force-if-includes", "--delete", "-d", "--mirror", "--prune"},
	"branch": {"-D", "-f", "--force", "-M"},
	"tag": {"-d", "--delete", "-f", "--force"},
	"checkout": {"-f", "--force"},
	"switch": {"-f", "--force", "--discard-changes", "-C", "--force-create"},
}

git_is_destructive("clean", _) if true

git_is_destructive(name, sub) if {
	cli.may_have_gnu_flag(sub, {}, git_destructive_flags[name])
}

git_is_destructive("push", sub) if {
	parsed := cli.parse(sub, {})
	some a in parsed.positionals
	regex.match("^[+:]", a)
}

git_is_destructive("checkout", sub) if {
	cli.has_exact_arg(sub, {"--", ".", "./", ":/"})
}

git_is_destructive("checkout", sub) if {
	parsed := cli.parse(sub, {"value_opts": {"-b", "-B", "--orphan", "-t", "--track", "--conflict", "--pathspec-from-file"}})
	count(parsed.positionals) >= 2
}

git_is_destructive("restore", sub) if not git_restore_staged_only(sub)

git_restore_staged_only(sub) if {
	parsed := cli.parse(sub, {"value_opts": {"-s", "--source", "--conflict"}})
	cli.parsed_has_flag(parsed, {"--staged", "-S"})
	cli.parsed_no_gnu_flag(parsed, {"--worktree", "-W"})
}

git_is_destructive("stash", sub) if {
	sub.args[0] in {"drop", "clear", "pop"}
}

git_is_destructive("worktree", sub) if {
	rem := cli.subcommand(sub, {})
	rem.name == "remove"
	cli.may_have_gnu_flag(rem, {}, {"-f", "--force"})
}

git_is_read(name, _) if name in git_always_read_subcmds
git_is_read(name, sub) if {
	name in {"reflog", "remote", "tag"}
	count(sub.args) == 0
}
git_is_read("reflog", sub) if {
	arg0 := cli.literal_arg(sub, 0)
	not arg0 in {"expire", "delete", "drop"}
	cli.no_gnu_flag(sub, {"value_opts": {"--output"}}, {"--output"})
}

git_is_read("symbolic-ref", sub) if {
	parsed := cli.parse(sub, {"value_opts": {"-m"}})
	cli.parsed_no_gnu_flag(parsed, {"-d", "--delete", "-m"})
	not parsed.glob_positional
	count(parsed.positionals) <= 1
}

git_read_sub_args := {
	"remote": {"-v", "--verbose", "show", "get-url"},
	"worktree": {"list"},
	"stash": {"list"},
}

git_is_read("stash", sub) if {
	cli.literal_arg(sub, 0) == "show"
	cli.no_gnu_flag(sub, {"value_opts": {"--output"}}, {"--output"})
}
git_is_read(name, sub) if cli.literal_arg(sub, 0) in git_read_sub_args[name]
git_is_read(name, sub) if {
	name in {"diff", "log", "show", "whatchanged"}
	cli.no_gnu_flag(sub, {"value_opts": {"--output"}}, {"--output"})
}

git_branch_mutation_flags := {
	"-d", "-D", "-m", "-M", "-c", "-C", "-f", "--force", "--delete",
	"--move", "--copy", "--set-upstream-to", "-u", "--unset-upstream",
	"--edit-description",
}

git_is_read("branch", sub) if {
	parsed := cli.parse(sub, {})
	cli.parsed_no_gnu_flag(parsed, git_branch_mutation_flags)
	git_branch_is_listing(parsed)
}

git_branch_is_listing(parsed) if cli.parsed_has_flag(parsed, {"-l", "--list"})
git_branch_is_listing(parsed) if {
	not parsed.glob_positional
	count(parsed.positionals) == 0
}

git_is_read("tag", sub) if {
	parsed := cli.parse(sub, {"value_opts": {"-m", "-F", "-u", "--sort", "--format", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--color", "--column"}})
	cli.parsed_has_flag(parsed, {"-l", "--list"})
	cli.parsed_no_gnu_flag(parsed, {"-a", "--annotate", "-s", "--sign", "-u", "--local-user", "-f", "--force", "-d", "--delete", "-m", "--message", "-F", "--file", "--edit", "-e"})
}

git_is_read("config", sub) if {
	count(sub.args) == 1
	git_is_safe_config_key(cli.literal_arg(sub, 0))
}

git_is_read("config", sub) if {
	count(sub.args) == 2
	cli.literal_arg(sub, 0) in {"--get", "--get-all"}
	git_is_safe_config_key(cli.literal_arg(sub, 1))
}

git_write_blocked_flags := {
	"switch": {"-f", "--force", "--discard-changes", "-C", "--force-create"},
	"rebase": {"-x", "--exec", "-i", "--interactive"},
	"clone": {"-c", "--config", "-u", "--upload-pack"},
	"apply": {"--unsafe-paths"},
	"stash": {"--output"},
}

git_is_write(name, _) if {
	name in {"add", "commit", "fetch", "pull", "merge", "cherry-pick", "init", "checkout", "branch", "tag", "reset"}
}
git_is_write(name, sub) if cli.no_gnu_flag(sub, {}, git_write_blocked_flags[name])
git_is_write("restore", sub) if git_restore_staged_only(sub)
git_is_write("worktree", sub) if cli.literal_arg(sub, 0) in {"add", "prune", "remove"}

# Ordered else-chain guarantees mutual exclusivity and parses `git_subcmd` once.
classify_git_subcmd(sub) := "git.read" if {
	cli.is_clean_help(sub)
} else := "git.destructive" if {
	git_is_destructive(sub.name, sub)
} else := "git.read" if {
	git_is_read(sub.name, sub)
} else := "git.write" if {
	git_is_write(sub.name, sub)
} else := "git.push" if {
	sub.name == "push"
}

cap_git_cmd(cmd) := "git.read" if {
	count(cmd.args) == 1
	cli.literal_arg(cmd, 0) in {"--version", "-v", "--help", "-h", "help"}
} else := cap if {
	sub := git_subcmd(cmd)
	cap := classify_git_subcmd(sub)
} else := "git.destructive" if {
	sub := git_restriction_subcmd(cmd)
	git_is_destructive(sub.name, sub)
} else := "git.push" if {
	sub := git_restriction_subcmd(cmd)
	sub.name == "push"
}
# ---------------------------------------------------------------------------
# GitHub CLI (`gh`): gh.read, gh.write, gh.secrets
# ---------------------------------------------------------------------------

gh_write_pairs := {
	["pr", "create"], ["pr", "edit"], ["pr", "ready"], ["pr", "comment"],
	["issue", "create"], ["issue", "edit"], ["issue", "comment"],
}

glab_write_pairs := {
	["mr", "create"], ["mr", "update"], ["mr", "note"],
	["issue", "create"], ["issue", "update"], ["issue", "note"],
}

sub_exposes_secret_key(sub) if count(sub.glob_indices) > 0
sub_exposes_secret_key(sub) if {
	some a in sub.args
	cli.is_secret_key_name(a)
}

classify_forge_common_sub2(prefix, sub1, sub2) := sprintf("%s.secrets", [prefix]) if {
	sub1.name == "auth"
	sub2.name == "status"
	cli.may_have_flag(sub2, {}, {"-t", "--show-token"})
} else := sprintf("%s.read", [prefix]) if {
	cli.is_clean_help(sub2)
} else := sprintf("%s.read", [prefix]) if {
	sub1.name == "auth"
	sub2.name == "status"
}

classify_gh_sub2(sub1, sub2) := "gh.secrets" if {
	sub1.name == "auth"
	sub2.name == "token"
} else := cap if {
	cap := classify_forge_common_sub2("gh", sub1, sub2)
} else := "gh.write" if {
	[sub1.name, sub2.name] in gh_write_pairs
}

classify_gh_sub1(sub1) := "gh.read" if {
	cli.is_clean_help(sub1)
} else := classify_gh_sub2(sub1, cli.subcommand(sub1, {}))

cap_gh_cmd(cmd) := "gh.read" if {
	count(cmd.args) == 0
} else := classify_gh_sub1(cli.subcommand(cmd, {}))

classify_glab_sub2(sub1, sub2) := "glab.secrets" if {
	sub1.name == "config"
	sub2.name == "get"
	sub_exposes_secret_key(sub2)
} else := cap if {
	cap := classify_forge_common_sub2("glab", sub1, sub2)
} else := "glab.read" if {
	sub1.name == "config"
	sub2.name == "get"
} else := "glab.write" if {
	[sub1.name, sub2.name] == ["mr", "create"]
	cli.no_flag(sub2, {}, {"--push", "-f", "--fill"})
} else := "glab.write" if {
	[sub1.name, sub2.name] in glab_write_pairs
	[sub1.name, sub2.name] != ["mr", "create"]
	cli.no_flag(sub2, {}, {"--push"})
}

classify_glab_sub1(sub1) := "glab.read" if {
	cli.is_clean_help(sub1)
} else := "glab.read" if {
	sub1.name == "container-registry"
	cli.literal_arg(sub1, 0) in {"repositories", "tags"}
	cli.literal_arg(sub1, 1) == "list"
} else := classify_glab_sub2(sub1, cli.subcommand(sub1, {}))

cap_glab_cmd(cmd) := "glab.read" if {
	count(cmd.args) == 0
} else := classify_glab_sub1(cli.subcommand(cmd, {}))
# ---------------------------------------------------------------------------
# JS/TS toolchain (bun / npm / yarn / oxlint / oxfmt / tsc): js.check, js.secrets
# ---------------------------------------------------------------------------

js_safe_script_prefixes := ["check", "fmt", "lint", "typecheck", "test"]

is_js_safe_script_name(name) if {
	some p in js_safe_script_prefixes
	startswith(name, p)
}

js_tool_is_check("oxlint", sub_or_cmd) if {
	cli.no_gnu_flag(sub_or_cmd, {}, {"--fix", "--fix-suggestions", "--fix-dangerously"})
}
js_tool_is_check("oxfmt", sub_or_cmd) if {
	cli.has_flag(sub_or_cmd, {"value_opts": {"-c", "--config", "--ignore-path"}}, {"--check"})
}
js_tool_is_check(tool, sub_or_cmd) if {
	tool in {"tsc", "tsgo"}
	parsed := cli.parse(sub_or_cmd, {
		"value_opts": {"-p", "--project", "--outDir", "--outFile", "--target", "--module", "--jsx", "--lib", "--rootDir", "--tsBuildInfoFile"},
	})
	cli.parsed_has_flag(parsed, {"--noEmit"})
	not tsc_noemit_false(sub_or_cmd)
}

tsc_noemit_false(target) if {
	some i, a in target.args
	lower(a) == "--noemit=false"
}
tsc_noemit_false(target) if {
	some i, a in target.args
	lower(a) == "--noemit"
	lower(target.args[i + 1]) == "false"
}

js_sub_tool_is_check(target) if {
	tool := cli.subcommand(target, {})
	js_tool_is_check(tool.name, tool)
}

cap_js_cmd(cmd) := "js.check" if js_tool_is_check(cmd.name, cmd)

cap_js_cmd(cmd) := "js.check" if {
	cmd.name in {"bunx", "npx", "yarn"}
	js_sub_tool_is_check(cmd)
}

bun_subcmd_is_check(sub) if sub.name in {"test", "check", "build", "version"}
bun_subcmd_is_check(sub) if {
	sub.name == "x"
	js_sub_tool_is_check(sub)
}
bun_subcmd_is_check(sub) if {
	sub.name == "run"
	script := cli.subcommand(sub, {"value_opts": {"--filter"}})
	is_js_safe_script_name(script.name)
}

cap_js_cmd(cmd) := "js.check" if {
	cmd.name == "bun"
	bun_subcmd_is_check(cli.subcommand(cmd, {"value_opts": {"--cwd"}}))
}

classify_npm_config_get(sub2) := "js.secrets" if {
	sub_exposes_secret_key(sub2)
} else := "js.check"

npm_config_get_may_expose_secret(cmd) if {
	some i, a in cmd.args
	a == "config"
	cmd.args[i + 1] == "get"
	some j, k in cmd.args
	j > i + 1
	cli.is_secret_key_name(k)
}

cap_js_cmd(cmd) := "js.secrets" if {
	cmd.name == "npm"
	npm_config_get_may_expose_secret(cmd)
} else := classify_npm_config_get(sub2) if {
	cmd.name == "npm"
	sub1 := cli.subcommand(cmd, {})
	sub1.name == "config"
	sub2 := cli.subcommand(sub1, {})
	sub2.name == "get"
}

# ---------------------------------------------------------------------------
# Python toolchain (pytest / ruff / pyright / uv): python.check
# ---------------------------------------------------------------------------

python_tool_is_check(tool, _) if tool in {"pytest", "pyright"}

ruff_is_check(sub) if {
	sub.name == "check"
	cli.no_flag(sub, {}, {"--fix", "--fix-only", "--unsafe-fixes"})
}

ruff_is_check(sub) if {
	sub.name == "format"
	cli.has_flag(sub, {"value_opts": {"--config", "--line-length", "--target-version", "--exclude", "--extend-exclude"}}, {"--check"})
}

python_tool_is_check("ruff", sub_or_cmd) if ruff_is_check(cli.subcommand(sub_or_cmd, {}))

python_tool_is_check(tool, sub_or_cmd) if {
	tool in {"python", "python3"}
	sub_or_cmd.args[0] == "-m"
	sub_or_cmd.args[1] in {"unittest", "pytest"}
	parsed := cli.parse(sub_or_cmd, {"value_opts": {"-m"}, "stop_at_positional": true})
	not parsed.glob_option
	not parsed.unknown_option
}

uv_tool_is_check(target) if {
	tool := cli.subcommand(target, {})
	python_tool_is_check(tool.name, tool)
}

cap_python_cmd(cmd) := "python.check" if python_tool_is_check(cmd.name, cmd)

cap_python_cmd(cmd) := "python.check" if {
	cmd.name == "uv"
	sub := cli.subcommand(cmd, {})
	sub.name == "run"
	uv_tool_is_check(sub)
}

cap_python_cmd(cmd) := "python.check" if {
	cmd.name == "uvx"
	uv_tool_is_check(cmd)
}

# ---------------------------------------------------------------------------
# Kubernetes (`kubectl`): k8s.read, k8s.secrets
# ---------------------------------------------------------------------------

kubectl_subcmd(cmd) := cli.subcommand(cmd, {
	"zero_opts": {"-A", "--all-namespaces"},
	"value_opts": {"-n", "--namespace", "--context", "--cluster", "--user", "--kubeconfig", "-l", "--selector"},
})

kubectl_args_expose_secret(cmd) if {
	count(cmd.glob_indices) > 0
}

kubectl_args_expose_secret(cmd) if {
	cli.may_have_flag(cmd, {}, {"--raw"})
}

kubectl_args_expose_secret(cmd) if {
	some a in cmd.args
	regex.match(`(^|,|/)(?:secrets?|sec)(?:$|/|,|\.)`, lower(a))
}

kubectl_config_read_subcmd(sub) if sub in {"view", "current-context"}
kubectl_config_read_subcmd(sub) if startswith(sub, "get-")

# `--raw` (on `kubectl get --raw /api/...` or `kubectl config view --raw[=true]`) can dump raw secrets.
classify_kubectl_subcmd(sub) := "k8s.secrets" if {
	cli.may_have_flag(sub, {}, {"--raw"})
} else := "k8s.read" if {
	sub.name in {"get", "describe", "logs", "top", "explain", "version", "api-resources", "api-versions"}
} else := "k8s.read" if {
	sub.name == "cluster-info"
	count(sub.args) == 0
} else := "k8s.read" if {
	sub.name == "config"
	sub2 := cli.subcommand(sub, {})
	kubectl_config_read_subcmd(sub2.name)
}

cap_kubectl_cmd(cmd) := "k8s.secrets" if {
	kubectl_args_expose_secret(cmd)
} else := classify_kubectl_subcmd(kubectl_subcmd(cmd))
