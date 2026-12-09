# Public entry point and extension surface of the bundled permission policies.
#
# User, project, and plugin policies author rules in `package omp.permissions`
# against the extension points declared here (`decisions`, `deny`, `nudge`,
# `prompt`, `approve`, `judge_checks`, `capabilities`, `bash_command_capabilities`,
# `capability_groups`, `launcher_spec`) and may inspect `bash_analysis` and
# `bash_commands`. All internal evaluation logic and local helpers live in
# `package omp.permissions.internal` so they cannot collide with user/plugin rules.
#
# Each request is evaluated once per trust layer, in separate engines:
#   - operator: bundled policies, ~/.omp/agent/policies, `--policy` paths, user-scoped plugins.
#     `data.config` and `data.authority` are both the operator settings.
#   - project (only when project policies, plugins, or settings exist): bundled policies,
#     <cwd>/.omp/policies, project-scoped plugins. `data.config` is the merged project settings;
#     `data.authority` is still the operator settings.
# Rust (`combiner.rs`) merges the two winners operator-wins: the project layer can only make the
# outcome stricter, never approve what the operator prompts for or denies.

package omp.permissions

import rego.v1

# Extension points that user/project/plugin policies add to. Each is declared with an
# always-false body so it exists as an empty set/object when nothing contributes to it.
decisions contains x if {
	false
	x := {}
}

deny contains x if {
	false
	x := {}
}

nudge contains x if {
	false
	x := {}
}

prompt contains x if {
	false
	x := {}
}

approve contains x if {
	false
	x := {}
}

judge_checks contains x if {
	false
	x := {}
}

# Operator-only fallthrough suppression: `suppress_rules contains "<rule_id_or_glob>"`
# suppresses matching built-in, interceptor, or capability deny/prompt/nudge candidates
# without requiring a replacement decision rule. Fails closed in the project layer.
suppress_rules contains x if {
	false
	x := ""
}

# Extensible command-launcher table merged over the built-in launcher specs
# (see `bash_reinterpretable.rego` in `package omp.permissions.internal`).
launcher_spec[name] := spec if {
	false
	name := ""
	spec := {}
}

# Capability IDs (e.g. "gitlab.read") that policy libraries attach to this call; operators map
# them to actions with zero Rego via `permissions.capabilities`. The project layer also receives
# the IDs the operator layer detected (`input.inherited_capabilities`, set by Rust), because the
# operator's capability rules are not loaded into the project engine.
capabilities contains c if {
	some c in object.get(input, "inherited_capabilities", [])
}

capabilities contains c if {
	some c in data.omp.permissions.internal.derived_bash_capabilities
}

# Per-command bash capability extension point for built-ins, plugins, and user policies.
# Rules iterate `some cmd in bash_commands` and emit `[cmd.index, "<cap>"]`; the core
# rules in `internal.rego` bridge into `capabilities` while enforcing `is_simple_allow_eligible`,
# `bash.allowedEnvVars`, and safe compound `&&` coverage across all policies.
bash_command_capabilities contains x if {
	false
	x := [0, ""]
}

# Capability groups/aggregates: `capability_groups[group_id] contains member_id`.
# Evaluated once at bundle compile time by Rust (arbitrary depth, cycle-safe);
# any call or bash clause matching `member_id` inherits policies configured on `group_id`.
capability_groups[group] contains member if {
	false
	group := ""
	member := ""
}

# Public read-only bash AST analysis and normalized command list (`{index, argv, name, args, glob_indices, name_is_glob}`).
bash_analysis := data.omp.permissions.internal.bash_analysis

bash_commands := data.omp.permissions.internal.bash_commands

# Runtime query entry points consumed by Rust.
decision := data.omp.permissions.internal.decision

eval_result := data.omp.permissions.internal.eval_result

bash_segment_statuses := data.omp.permissions.internal.bash_segment_statuses
