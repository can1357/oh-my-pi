//! `omp_shell::testkit`: deterministic infrastructure for testing the bash
//! engine and its hosts.
//!
//! - [`FakeHost`]: captured output, a deterministic clock, scripted host
//!   callouts and native tasks, recorded events.
//! - [`MemFs`]: an in-memory filesystem with seeded latency
//!   ([`MemFs::with_latency`]) and EIO/EAGAIN/ENOSPC injection.
//! - [`fault`]: the fault injector (pause/resume and externalize → drop →
//!   restore at every k-th safepoint) and its oracle.
//! - [`store_conformance`]: the `StateStore` contract, for any store.
//! - [`golden`]: the golden event checker.
//! - [`test_executable`]: an external program found on `PATH`.
//! - [`quote_arg`]: one shell word of a test's command string.

mod conformance;
pub mod fault;
pub mod golden;
mod host;
mod memfs;
mod rng;
pub mod run;

pub use crate::testkit::{
	conformance::store_conformance,
	fault::{Fault, Outcome, Rig, run_script},
	host::{
		Capture, Countdown, FakeHost, NativeFn, RestoreFn, SpawnFn, SpawnFutureFn, ToolFn, VerdictFn,
	},
	memfs::{Eio, FaultKind, MemFs},
	rng::Rng,
};

/// Shell-quotes an argument when building a command string for a test.
///
/// Mirrors what the `timeout`/`nohup` builtins do when they rebuild a
/// command line.
pub fn quote_arg(arg: &str) -> String {
	if arg.is_empty() {
		return "''".to_string();
	}
	if arg
		.chars()
		.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '/' | ':' | '+'))
	{
		return arg.to_string();
	}
	let escaped = arg.replace('\'', "'\"'\"'");
	format!("'{escaped}'")
}

#[cfg(unix)]
fn find_executable_in_path(
	name: &str,
	path: &std::ffi::OsStr,
	cwd: &std::path::Path,
) -> Option<std::path::PathBuf> {
	use std::os::unix::fs::PermissionsExt as _;

	std::env::split_paths(path)
		.map(|directory| {
			if directory.as_os_str().is_empty() {
				cwd.join(name)
			} else if directory.is_absolute() {
				directory.join(name)
			} else {
				cwd.join(directory).join(name)
			}
		})
		.find(|candidate| {
			candidate
				.metadata()
				.is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
		})
}

/// The first executable `name` on this process's `PATH`.
///
/// Relative and empty `PATH` entries are resolved against the test runner's
/// current working directory without following symlinks so multicall binaries
/// keep their invoked name. Finds a test's external program wherever the
/// machine keeps it (`/usr/bin` on Debian, `/run/current-system/sw/bin` on Nix
/// systems), for a command that must run the program itself rather than a
/// shell's builtin. Panics, naming `name`, when no `PATH` entry has it.
#[cfg(unix)]
pub fn test_executable(name: &str) -> std::path::PathBuf {
	let path = std::env::var_os("PATH").unwrap_or_else(|| panic!("{name} executable on PATH"));
	let cwd = std::env::current_dir().expect("test runner current_dir");
	find_executable_in_path(name, &path, &cwd).unwrap_or_else(|| panic!("{name} executable on PATH"))
}

/// [`test_executable`] as one shell word ([`quote_arg`]), for embedding in
/// shell source.
#[cfg(unix)]
pub fn test_executable_word(name: &str) -> String {
	let path = test_executable(name);
	let text = path
		.to_str()
		.unwrap_or_else(|| panic!("{name} path is not UTF-8: {}", path.display()));
	quote_arg(text)
}

#[cfg(test)]
mod suites;

#[cfg(all(test, unix))]
mod path_tests {
	use std::{
		ffi::OsStr,
		fs,
		os::unix::fs::{PermissionsExt as _, symlink},
	};

	use super::{find_executable_in_path, quote_arg};

	#[test]
	fn relative_and_empty_path_entries_resolve_against_cwd_without_following_symlinks() {
		let root = tempfile::tempdir().unwrap();
		let real_dir = root.path().join("real");
		let tools_bin = root.path().join("tools/bin");
		let space_bin = root.path().join("dir with space/bin");
		fs::create_dir_all(&real_dir).unwrap();
		fs::create_dir_all(&tools_bin).unwrap();
		fs::create_dir_all(&space_bin).unwrap();

		let busybox = real_dir.join("busybox");
		fs::write(&busybox, "#!/bin/sh\n").unwrap();
		fs::set_permissions(&busybox, fs::Permissions::from_mode(0o755)).unwrap();
		let linked_pwd = tools_bin.join("pwd");
		symlink(&busybox, &linked_pwd).unwrap();

		let cwd_prog = root.path().join("cwd_prog");
		fs::write(&cwd_prog, "#!/bin/sh\n").unwrap();
		fs::set_permissions(&cwd_prog, fs::Permissions::from_mode(0o755)).unwrap();

		let spaced = space_bin.join("sleep");
		fs::write(&spaced, "#!/bin/sh\n").unwrap();
		fs::set_permissions(&spaced, fs::Permissions::from_mode(0o755)).unwrap();

		let found_pwd = find_executable_in_path("pwd", OsStr::new("tools/bin"), root.path()).unwrap();
		assert!(found_pwd.is_absolute(), "expected absolute path: {found_pwd:?}");
		assert_eq!(found_pwd, linked_pwd, "must not dereference multicall symlink");

		let found_cwd =
			find_executable_in_path("cwd_prog", OsStr::new(":tools/bin"), root.path()).unwrap();
		assert!(found_cwd.is_absolute(), "expected absolute path: {found_cwd:?}");
		assert_eq!(found_cwd, cwd_prog);

		let found_spaced =
			find_executable_in_path("sleep", OsStr::new("dir with space/bin"), root.path()).unwrap();
		assert!(found_spaced.is_absolute(), "expected absolute path: {found_spaced:?}");
		assert_eq!(found_spaced, spaced);
	}

	#[test]
	fn quote_arg_keeps_spaces_single_quotes_and_metacharacters_in_one_word() {
		assert_eq!(quote_arg("/opt/test tools/bin/sleep"), "'/opt/test tools/bin/sleep'");
		assert_eq!(quote_arg("/opt/it's $HOME/bin/echo"), "'/opt/it'\"'\"'s $HOME/bin/echo'");
	}
}
