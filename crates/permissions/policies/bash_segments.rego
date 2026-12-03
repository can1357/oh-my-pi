# Compound `&&` per-segment status for approval prompt formatting.
# Queried directly by `PermissionRuntime::evaluate_bash_segments` (`data.omp.permissions.bash_segment_statuses`),
# separate from `builtin_decisions`.

package omp.permissions.internal

import rego.v1
import data.omp.lib.cli

segment_is_critical(clause) if is_critical_bash_text(clause.text)

segment_is_critical(clause) if {
	some seg in clause.restriction_segments
	is_critical_bash_text(seg)
}

segment_is_critical(clause) if {
	some seg in object.get(clause, "fallback_restriction_segments", [])
	is_critical_bash_text(seg)
}

clause_mutates_shell_state(clause) if {
	not is_compound_literal_clause_eligible(clause)
	clause_is_stateful(clause)
}

clause_is_stateful(clause) if clause.syntactically_stateful
clause_is_stateful(clause) if count(clause.stage_commands) == 0
clause_is_stateful(clause) if {
	some argv in clause.stage_commands
	stage_mutates_shell_state(argv)
}

stage_mutates_shell_state(argv) if count(argv) == 0
stage_mutates_shell_state(argv) if {
	count(argv) > 0
	stage_head_mutates(argv[0], argv)
}

stage_head_mutates(head, _) if is_shell_env_assignment_text(head)
stage_head_mutates(head, _) if is_stateful_or_interpreter(cli.command_basename(head))
stage_head_mutates(_, argv) if is_reinterpretable_argv(argv, [])

chain_tainted_before(clauses, idx) if {
	some j, prev in clauses
	j < idx
	clause_mutates_shell_state(prev)
}

default whole_command_critical := false

whole_command_critical if {
	is_critical_bash_text(input.subject.command)
}

bash_segment_statuses := rows if {
	bash_analysis.and_chain != null
	clauses := bash_analysis.and_chain
	rows := omp.internal.eval_bash_segments(
		input.subject.command,
		object.get(input.subject, "shell", ""),
		data.authority.bash,
		data.config.bash,
		{
			"allowed_indices": [i | some i, c in clauses; is_compound_literal_clause_eligible(c)],
			"tainted_indices": [i | some i, _ in clauses; chain_tainted_before(clauses, i)],
			"critical_indices": [i | some i, c in clauses; segment_is_critical(c)],
			"whole_critical": whole_command_critical,
		},
	)
	rows != null
}
