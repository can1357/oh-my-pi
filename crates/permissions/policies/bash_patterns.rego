# `bash.patterns` approval policy (Bands 900, 600, 500).
#
# All policy rules — stateful command lists, launcher/interpreter reinterpretation
# (`bash_reinterpretable.rego`), simple/compound allow eligibility, and Band
# priorities — stay declarative in Rego. The purely mechanical ordered glob scan
# delegates to `omp.internal.match_bash_patterns`.

package omp.permissions.internal

import rego.v1
import data.omp.lib.cli

# ---------------------------------------------------------------------------
# Cached bash AST analysis & tool-command detection
# ---------------------------------------------------------------------------

bash_analysis := omp.internal.parse_bash(
	input.subject.command,
	object.get(input.subject, "shell", ""),
)

is_tool_command_line if {
	input.subject.kind == "bash"
	omp.internal.is_tool_command_line(
		input.subject.command,
		object.get(input.subject, "tool_commands", []),
	)
}

is_shell_env_assignment_text(word) if {
	regex.match(`^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=`, word)
}

valid_single_command := bash_analysis.single if {
	not bash_analysis.non_posix
	bash_analysis.valid
} else := null

# ---------------------------------------------------------------------------
# Shell stateful builtins and wrapper commands
# ---------------------------------------------------------------------------

shell_stateful_commands := {
	":", ".", "[", "test", "-", "alias", "autoload", "bg", "bindkey", "break",
	"builtin", "bye", "cd", "chdir", "command", "continue", "declare", "dirs",
	"disable", "disown", "emulate", "enable", "eval", "exec", "exit", "export",
	"fc", "fg", "float", "functions", "getopts", "hash", "history", "integer",
	"jobs", "let", "limit", "local", "logout", "mapfile", "popd", "print",
	"printf", "pushd", "read", "readarray", "readonly", "rehash", "repeat",
	"return", "sched", "set", "setopt", "shift", "shopt", "source", "suspend",
	"time", "times", "trap", "typeset", "ulimit", "umask", "unalias",
	"unfunction", "unhash", "unlimit", "unset", "unsetopt", "vared", "wait",
	"zle", "zmodload", "zparseopts", "zstyle",
}

is_stateful_or_interpreter(cmd_name) if cmd_name in shell_stateful_commands
is_stateful_or_interpreter(cmd_name) if cmd_name in posix_shells
is_stateful_or_interpreter(cmd_name) if cmd_name in {"busybox", "doas", "env", "nocorrect", "noglob", "sudo"}

# ---------------------------------------------------------------------------
# Simple & compound `&&` eligibility
# ---------------------------------------------------------------------------

has_env_assignment_word(argv) if {
	some w in argv
	is_shell_env_assignment_text(w)
}

default is_simple_allow_eligible := false

is_simple_allow_eligible if {
	count(bash_analysis.extra_restriction_segments) == 0
	not bash_analysis.has_comment
	valid_single_command != null
	valid_single_command.expansion_free
	count(valid_single_command.argv) > 0
	not is_reinterpretable_argv(valid_single_command.argv, valid_single_command.glob_word_indices)
}

is_simple_allow_eligible if {
	count(bash_analysis.extra_restriction_segments) == 0
	bash_analysis.non_posix
	not has_non_posix_control(input.subject.command)
	argv := bash_analysis.non_posix_argv
	count(argv) > 0
	not is_reinterpretable_argv(argv, [])
}

is_compound_literal_clause_eligible(clause) if {
	clause.simple != null
	clause.simple.strictly_literal
	count(clause.simple.argv) > 0
	not has_env_assignment_word(clause.simple.argv)
	not is_stateful_or_interpreter(cli.command_basename(clause.simple.argv[0]))
	not is_reinterpretable_argv(clause.simple.argv, clause.simple.glob_word_indices)
}

default and_chain_clauses_eligible := false

and_chain_clauses_eligible if {
	count(bash_analysis.extra_restriction_segments) == 0
	not bash_analysis.non_posix
	bash_analysis.valid
	not bash_analysis.has_control_chars
	not bash_analysis.has_comment
	bash_analysis.and_chain != null
	every clause in bash_analysis.and_chain {
		is_compound_literal_clause_eligible(clause)
	}
}

compound_clauses_eligible(bash_cfg) := true if {
	object.get(bash_cfg, "allow_compound_commands", false) == true
	and_chain_clauses_eligible
} else := false

# ---------------------------------------------------------------------------
# Per-layer bash.patterns resolution (single Rust matcher crossing per layer)
# ---------------------------------------------------------------------------

bash_pattern_eval_for(bash_cfg) := {"decision": "none", "matched_pattern": ""} if {
	count(object.get(bash_cfg, "patterns", [])) == 0
} else := omp.internal.match_bash_patterns(
	object.get(input.subject, "command", ""),
	object.get(input.subject, "shell", ""),
	bash_cfg,
	{
		"simple_allow": is_simple_allow_eligible,
		"compound_allow": compound_clauses_eligible(bash_cfg),
	},
)

current_bash_pattern_eval := bash_pattern_eval_for(data.config.bash)
operator_bash_pattern_eval := bash_pattern_eval_for(data.authority.bash)

# The project layer re-emits a pattern restriction (`deny` or `prompt`) only when
# project patterns introduced or changed it, preserving operator `overrides` / `suppress_rules`.
bash_pattern_restriction_applies if {
	data.layer == "operator"
}

bash_pattern_restriction_applies if {
	data.layer == "project"
	not operator_same_bash_restriction
}

operator_same_bash_restriction if {
	operator_bash_pattern_eval.decision == current_bash_pattern_eval.decision
	operator_bash_pattern_eval.matched_pattern == current_bash_pattern_eval.matched_pattern
}

# Band 900: a `deny` pattern matched.
builtin_decisions contains {
	"action": "deny",
	"source": "tool",
	"rule_id": "builtin.bash_pattern_deny",
	"priority": 900,
	"tier": input.subject.tier,
	"override": true,
	"reason": sprintf("Blocked by bash pattern: %s", [current_bash_pattern_eval.matched_pattern]),
} if {
	is_bash_subject
	current_bash_pattern_eval.decision == "deny"
	bash_pattern_restriction_applies
}

# Band 600: a `prompt` pattern matched. Uncacheable and forced, so neither
# remembered answers nor grants skip it.
builtin_decisions contains {
	"action": "prompt",
	"source": "tool",
	"rule_id": "builtin.bash_pattern_prompt",
	"priority": 600,
	"tier": input.subject.tier,
	"override": true,
	"reason": sprintf("Prompt required by bash pattern: %s", [current_bash_pattern_eval.matched_pattern]),
	"prompt": {"cacheable": false, "options": []},
} if {
	is_bash_subject
	current_bash_pattern_eval.decision == "prompt"
	bash_pattern_restriction_applies
}

# Band 500: an `allow` pattern matched. Approved as a `write`-tier call rather
# than `exec`, matching the legacy bash.patterns behavior.
builtin_decisions contains {
	"action": "approve",
	"source": "tool",
	"rule_id": "builtin.bash_pattern_allow",
	"priority": 500,
	"tier": "write",
} if {
	is_bash_subject
	current_bash_pattern_eval.decision == "allow"
}

# Band 500: when project config disables `bash.allow_compound_commands` while
# operator authority enables it, force a prompt on compound `&&` chains so
# operator pattern/capability allows cannot bypass the project restriction.
builtin_decisions contains {
	"action": "prompt",
	"source": "tool",
	"rule_id": "builtin.bash_compound_disabled",
	"priority": 500,
	"tier": input.subject.tier,
	"reason": "Compound bash commands require approval in this project",
	"prompt": {"cacheable": false, "options": []},
} if {
	data.layer == "project"
	is_bash_subject
	effective_mode != "yolo"
	not tool_approval_entry.policy == "allow"
	bash_analysis.and_chain != null
	data.authority.bash.allow_compound_commands == true
	data.config.bash.allow_compound_commands == false
}
