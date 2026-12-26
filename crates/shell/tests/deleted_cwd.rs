//! A session cwd deleted mid-session must not silently start the child in the
//! host's working directory: an external command fails with an explicit
//! working-directory error instead, and no relative path leaks into the host
//! cwd ([#24127](https://github.com/can1357/oh-my-pi/issues/24127),
//! [#24133](https://github.com/can1357/oh-my-pi/issues/24133)).

#![cfg(unix)]

use std::path::Path;

use omp_shell::{
	cancel::CancelToken,
	shell::{ShellExecuteOptions, execute_shell},
};

async fn run_in(cwd: &str, command: &str) -> (Option<i32>, String) {
	let (tx, rx) = flume::unbounded::<String>();
	let result = execute_shell(
		ShellExecuteOptions {
			command: command.to_string(),
			cwd: Some(cwd.to_string()),
			timeout_ms: Some(30_000),
			..Default::default()
		},
		Some(tx),
		CancelToken::new(None),
	)
	.await;
	match result {
		Ok(result) => {
			let output: String = rx.drain().collect();
			(result.exit_code, output)
		}
		Err(error) => (None, error.to_string()),
	}
}

/// Delete the session cwd from inside the session, as `cd $dir && rmdir $dir` does.
async fn delete_session_cwd(session_path: &str) -> Option<i32> {
	let command = format!("cd / && rmdir '{session_path}' && echo gone");
	let (code, _output) = run_in(session_path, &command).await;
	code
}

/// An external command whose session cwd was deleted fails with the explicit
/// cwd error, not a missing-interpreter diagnostic or a silent host-cwd start.
#[tokio::test]
async fn an_external_command_in_a_deleted_cwd_fails_explicitly() {
	let session = tempfile::tempdir().expect("tempdir");
	let host = tempfile::tempdir().expect("tempdir");
	let session_path = session.path().to_string_lossy().into_owned();
	let marker = host.path().join("leaked.txt");

	assert_eq!(
		delete_session_cwd(&session_path).await,
		Some(0),
		"the session cwd could not be deleted inside the session"
	);

	let host_cwd = std::env::current_dir().expect("host cwd");
	std::env::set_current_dir(host.path()).expect("chdir host");
	let (code, output) = run_in(&session_path, "/bin/sh -c 'printf x > leaked.txt'").await;
	std::env::set_current_dir(host_cwd).expect("restore host cwd");
	assert_ne!(code, Some(0), "a spawn in a deleted cwd must fail");
	assert!(
		output.contains("working directory"),
		"the failure must be an explicit cwd error, got: {output}"
	);
	assert!(!Path::new(&marker).exists(), "no relative path may leak into the host cwd");
}

/// An env-shebang script (the second reported failure shape) hits the same
/// explicit error instead of `bad interpreter`.
#[tokio::test]
async fn an_env_shebang_script_in_a_deleted_cwd_fails_explicitly() {
	let session = tempfile::tempdir().expect("tempdir");
	let session_path = session.path().to_string_lossy().into_owned();

	assert_eq!(
		delete_session_cwd(&session_path).await,
		Some(0),
		"the session cwd could not be deleted inside the session"
	);

	let (code, output) = run_in(&session_path, "/usr/bin/env echo hi").await;
	assert_ne!(code, Some(0), "a spawn in a deleted cwd must fail");
	assert!(
		output.contains("working directory"),
		"the failure must be an explicit cwd error, got: {output}"
	);
}
