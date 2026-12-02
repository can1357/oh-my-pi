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

/// The first executable `name` on this process's `PATH`.
///
/// A test's external program wherever the machine keeps it (`/usr/bin` on
/// Debian, `/run/current-system/sw/bin` on Nix systems), for a command that
/// must run the program itself rather than a shell's builtin. Panics, naming
/// `name`, when no `PATH` entry has it.
#[cfg(unix)]
pub fn test_executable(name: &str) -> std::path::PathBuf {
	use std::os::unix::fs::PermissionsExt as _;

	std::env::var_os("PATH")
		.and_then(|path| {
			std::env::split_paths(&path)
				.map(|directory| directory.join(name))
				.find(|candidate| {
					candidate.metadata().is_ok_and(|metadata| {
						metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
					})
				})
		})
		.unwrap_or_else(|| panic!("{name} executable on PATH"))
}

#[cfg(test)]
mod suites;
