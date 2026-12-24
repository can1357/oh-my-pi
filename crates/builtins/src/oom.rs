//! The out-of-memory killer's choice between an agent host and the programs
//! it runs for a model (Linux; elsewhere every function here does nothing).
//!
//! When a memory cgroup (a container's limit) or the machine runs out, the
//! kernel kills the single process of highest badness: its resident memory,
//! swap and page tables plus `oom_score_adj` thousandths of the memory
//! available (`memory.oom.group` is off unless a container manager turns it
//! on). A host that holds a whole session (omp: a JS runtime) can outweigh
//! the child that ran the memory out, and the host dies with the work.
//!
//! Once [`enable`] is called, every spawn of the shell and of the utilities
//! that start programs (`xargs`, `find -exec`, `env`, …) raises the child's
//! `oom_score_adj` to [`CHILD_SCORE_ADJ`], the maximum, and the child's own
//! children inherit it. Only the maximum puts any such process with memory of
//! its own ahead of every process at the default 0, the host included, however
//! their sizes compare; a lower value lets a large host outscore a small
//! child. The host's own score is never changed. Raising needs no privilege;
//! lowering does (`CAP_SYS_RESOURCE`), so it is never undone.
//!
//! Spawns raise it in the child before `exec` ([`raise_self`], [`prepare`]),
//! so while raising is on they do not use `posix_spawn`, which has no such
//! hook: the shell starts programs from a `CLONE_VM | CLONE_VFORK` child where
//! it can, and the rest fork. A write from the parent after the spawn would
//! race the program: a shell's first children (`sh -c`, a pipeline) often
//! start before it lands and keep the host's score.

use std::sync::atomic::{AtomicBool, Ordering};

/// The `oom_score_adj` of the processes a host spawns for a model.
pub const CHILD_SCORE_ADJ: i32 = 1000;

/// [`CHILD_SCORE_ADJ`] as written to `oom_score_adj`.
#[cfg(target_os = "linux")]
const CHILD_SCORE_TEXT: &[u8] = b"1000";

static ENABLED: AtomicBool = AtomicBool::new(false);

/// Raise the `oom_score_adj` of every process spawned from now on, for the
/// whole process. For agent hosts; a shell of its own terminal keeps its
/// children's scores.
pub fn enable() {
	ENABLED.store(true, Ordering::Relaxed);
}

/// Whether spawns raise their children's `oom_score_adj` (never off Linux).
pub fn enabled() -> bool {
	cfg!(target_os = "linux") && ENABLED.load(Ordering::Relaxed)
}

/// In a forked child before `exec`: raise its own `oom_score_adj`.
/// Async-signal-safe (an atomic load, `open`, `write`, `close`) and
/// allocation-free; failures are ignored. The descriptor it opens is closed
/// before it returns, so it may run before or after the child's descriptor
/// setup.
///
/// A child that shares the host's memory (`CLONE_VM`) may call this only if it
/// was also made with `CLONE_VFORK`: the kernel applies a new score to every
/// process sharing the memory, and exempts only vfork children. Without that
/// flag the host's own score would rise too.
pub fn raise_self() {
	#[cfg(target_os = "linux")]
	if enabled() {
		// SAFETY: plain system calls on a static path and buffer; the
		// descriptor is this function's own and closed here.
		unsafe {
			let fd = libc::open(c"/proc/self/oom_score_adj".as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC);
			if fd >= 0 {
				libc::write(fd, CHILD_SCORE_TEXT.as_ptr().cast(), CHILD_SCORE_TEXT.len());
				libc::close(fd);
			}
		}
	}
}

/// Make `command` raise its child's `oom_score_adj` before the `exec` when
/// raising is [`enable`]d. The hook makes std fork instead of `posix_spawn`.
pub fn prepare(command: &mut std::process::Command) {
	#[cfg(target_os = "linux")]
	if enabled() {
		// SAFETY: `raise_self` is async-signal-safe and does not allocate.
		unsafe {
			std::os::unix::process::CommandExt::pre_exec(command, || {
				raise_self();
				Ok(())
			});
		}
	}
	#[cfg(not(target_os = "linux"))]
	let _ = command;
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
	use std::process::{Command, Stdio};

	use super::*;

	fn own_score() -> String {
		std::fs::read_to_string("/proc/self/oom_score_adj").unwrap()
	}

	/// A prepared command's child (and what it runs) is raised, never this
	/// process.
	#[test]
	fn children_are_raised_and_the_parent_is_not() {
		let before = own_score();
		enable();
		let mut command = Command::new("/bin/sh");
		command.args(["-c", "/bin/cat /proc/self/oom_score_adj"]);
		prepare(&mut command);
		let out = command.stderr(Stdio::inherit()).output().unwrap();
		assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "1000", "inherited by cat");
		assert_eq!(own_score(), before, "the parent keeps its score");
	}
}
