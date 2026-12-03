# Band 800: calls touching a `tools.restrictedFolders` entry always ask, per call, with no grant
# options. Only denies and ACP-preapproved calls outrank this; grants, modes, tool hints,
# capabilities, and custom non-deny rules do not.

package omp.permissions.internal

import rego.v1

# The path lies inside the restricted folder, or a recursive operation's root contains the folder
# (e.g. `rm -r` on one of its parents).
folder_covers_path(folder_key, entry) if {
	omp.path_within(folder_key, entry.path)
}

folder_covers_path(folder_key, entry) if {
	entry.recursive == true
	omp.path_within(entry.path, folder_key)
}

# In the project layer, skip folders already configured in operator authority so operator
# `overrides` / `suppress_rules` remain effective when a project layer is active.
restricted_folder_applies_to_layer(_) if {
	data.layer == "operator"
}

restricted_folder_applies_to_layer(f) if {
	data.layer == "project"
	not f in object.get(data.authority, "restricted_folders", [])
}

# Preserve a `bash.patterns` allow rule's `write` tier when a restricted folder turns it into a
# prompt, matching the legacy gate so bash does not widen to `exec`-only URL access.
restricted_folder_tier := "write" if {
	is_bash_subject
	current_bash_pattern_eval.decision == "allow"
} else := input.subject.tier

# The prompt names the first configured folder that matches, in config order.
builtin_decisions contains {
	"action": "prompt",
	"source": "restriction",
	"rule_id": "builtin.restricted_folder",
	"override": true,
	"priority": 800,
	"tier": restricted_folder_tier,
	"reason": sprintf("Restricted folder: %s", [folder.label]),
	"prompt": {"cacheable": false, "options": []},
} if {
	matches := [f |
		some f in object.get(data.config, "restricted_folders", [])
		restricted_folder_applies_to_layer(f)
		some entry in input.restriction_paths
		folder_covers_path(f.key, entry)
	]
	folder := matches[0]
}
