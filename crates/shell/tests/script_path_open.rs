//! A script that puts its own `open` on `PATH` (a test faking the desktop
//! opener) runs that program, not pi's builtin, and the shell's name lookup
//! says so. Every operand names a file that does not exist: no run here can
//! open anything on the desktop.

#![cfg(unix)]

use std::{fs, os::unix::fs::PermissionsExt, path::Path};

use omp_shell::{Shell, ShellRunOptions, cancel::CancelToken};

/// Puts fake `open` and `xdg-open` programs, each echoing its command line,
/// in `dir/bin`.
fn fake_openers(dir: &Path) {
	let bin = dir.join("bin");
	fs::create_dir(&bin).expect("mkdir bin");
	for name in ["open", "xdg-open"] {
		let program = bin.join(name);
		fs::write(&program, "#!/bin/sh\necho \"fake ${0##*/} $*\"\n").expect("write fake");
		fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).expect("chmod fake");
	}
}

/// Runs `script` in `dir` as the child shell `shell`; its status and output.
async fn run_script(dir: &Path, shell: &str, script: &str) -> (Option<i32>, String) {
	fs::write(dir.join("script"), script).expect("write script");
	let (tx, rx) = flume::unbounded::<String>();
	let result = Shell::new(None)
		.run(
			ShellRunOptions {
				command: format!("{shell} script"),
				cwd: Some(dir.to_string_lossy().into_owned()),
				..Default::default()
			},
			Some(tx),
			CancelToken::new(Some(20_000)),
		)
		.await
		.expect("run");
	(result.exit_code, rx.drain().collect())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_zsh_script_runs_the_opener_it_put_on_path_and_whence_agrees() {
	let tmp = tempfile::tempdir().expect("tempdir");
	let dir = tmp.path().canonicalize().expect("canonical tempdir");
	fake_openers(&dir);
	let (status, output) = run_script(
		&dir,
		"zsh",
		"export PATH=\"$PWD/bin:$PATH\"\nwhence -v open xdg-open\nopen /nonexistent-omp\nxdg-open \
		 /nonexistent-omp\n",
	)
	.await;
	let bin = dir.join("bin");
	let bin = bin.display();
	assert_eq!(
		output,
		format!(
			"open is {bin}/open\nxdg-open is {bin}/xdg-open\nfake open /nonexistent-omp\nfake \
			 xdg-open /nonexistent-omp\n"
		)
	);
	assert_eq!(status, Some(0));
}

/// `command -v`/`type` report the program that runs, and a utility that runs
/// a command line (`env`) picks the same one.
#[tokio::test(flavor = "multi_thread")]
async fn a_bash_script_and_its_command_runners_use_the_opener_on_path() {
	let tmp = tempfile::tempdir().expect("tempdir");
	let dir = tmp.path().canonicalize().expect("canonical tempdir");
	fake_openers(&dir);
	let (status, output) = run_script(
		&dir,
		"bash",
		"PATH=\"$PWD/bin:$PATH\"\ncommand -v open\ntype -t xdg-open\nopen /nonexistent-omp\nenv \
		 xdg-open /nonexistent-omp\n",
	)
	.await;
	assert_eq!(
		output,
		format!(
			"{}/open\nfile\nfake open /nonexistent-omp\nfake xdg-open /nonexistent-omp\n",
			dir.join("bin").display()
		)
	);
	assert_eq!(status, Some(0));
}

/// The system's own opener on `PATH` is what the builtin stands in for.
#[tokio::test(flavor = "multi_thread")]
async fn with_only_the_system_path_the_builtin_opens() {
	let tmp = tempfile::tempdir().expect("tempdir");
	let (_, output) = run_script(
		tmp.path(),
		"bash",
		"PATH=/usr/bin:/bin\ntype -t open xdg-open\nopen /nonexistent-omp\nxdg-open \
		 /nonexistent-omp\n",
	)
	.await;
	assert_eq!(
		output,
		"builtin\nbuiltin\nopen: The file /nonexistent-omp does not exist.\nxdg-open: The file \
		 /nonexistent-omp does not exist.\n"
	);
}
