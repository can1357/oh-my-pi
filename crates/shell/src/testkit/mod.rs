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
//! - `program` (Unix): a program a test writes and then runs, written so that
//!   no other test's child can make the kernel refuse to run it.
//! - `login` (macOS): a process of root's between two of the test user's.
//! - [`golden`]: the golden event checker.

mod conformance;
pub mod fault;
pub mod golden;
mod host;
#[cfg(target_os = "macos")]
pub mod login;
mod memfs;
#[cfg(unix)]
pub mod program;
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

#[cfg(test)]
mod suites;
