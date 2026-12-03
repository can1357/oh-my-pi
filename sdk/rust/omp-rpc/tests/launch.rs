use std::ffi::OsStr;

use omp_rpc::*;

fn argv(options: &LaunchOptions) -> (String, Vec<String>) {
	let process = options.process();
	let program = process.get_program().to_string_lossy().into_owned();
	let args = process
		.get_args()
		.map(|arg| arg.to_string_lossy().into_owned())
		.collect();
	(program, args)
}

#[test]
fn default_launch_runs_omp_in_rpc_mode_without_titles() {
	assert_eq!(
		argv(&LaunchOptions::default()),
		("omp".into(), vec!["--mode".into(), "rpc".into(), "--no-title".into()])
	);
}

#[test]
fn configured_launch_passes_every_flag_then_extra_args() {
	let options = LaunchOptions {
		executable:           Some("/opt/omp/bin/omp".into()),
		provider:             Some("openrouter".into()),
		model:                Some("anthropic/claude-sonnet-4.6".into()),
		session_dir:          Some("/srv/sessions".into()),
		thinking:             Some(ThinkingLevel::High),
		append_system_prompt: Some("extra instructions".into()),
		provider_session_id:  Some("provider-session-1".into()),
		session_id:           Some("019ea530-0000-7000-8000-000000000000".into()),
		tools:                Some(vec!["read".into(), "edit".into()]),
		no_session:           true,
		no_skills:            true,
		no_rules:             true,
		title:                true,
		no_ui:                true,
		extra_args:           vec![OsStr::new("--foo").into(), OsStr::new("bar").into()],
	};
	let (program, args) = argv(&options);
	assert_eq!(program, "/opt/omp/bin/omp");
	assert_eq!(args, [
		"--mode",
		"rpc",
		"--provider",
		"openrouter",
		"--model",
		"anthropic/claude-sonnet-4.6",
		"--append-system-prompt",
		"extra instructions",
		"--provider-session-id",
		"provider-session-1",
		"--session-id",
		"019ea530-0000-7000-8000-000000000000",
		"--session-dir",
		"/srv/sessions",
		"--thinking",
		"high",
		"--tools",
		"read,edit",
		"--no-session",
		"--no-skills",
		"--no-rules",
		"--no-ui",
		"--foo",
		"bar",
	]);
}

#[test]
fn empty_tool_list_passes_no_tools() {
	let options = LaunchOptions { tools: Some(Vec::new()), ..LaunchOptions::default() };
	assert_eq!(argv(&options).1, ["--mode", "rpc", "--no-tools", "--no-title"]);
}
