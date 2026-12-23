//! The sessions this process started for its children.
//!
//! The spawner ([`crate::sys::NativeSpawner`]) and omp-natives' pseudoterminals
//! make each external lead a session of its own. What an external leaves behind
//! when it exits is still in that session, while a daemon that called `setsid`
//! below it is in one nobody here started, whether it leads that session or
//! forked again and let the leader exit. The table keeps the leader's pid after
//! the leader is gone, when nothing else tells the two apart.

use std::io;

use parking_lot::Mutex;

use crate::sys::proc;

/// Fewest recorded sessions a sweep waits for (amortized O(1) per spawn).
const SWEEP: usize = 256;

/// Leader pids, which are the session ids.
struct Led {
	leaders:    Vec<i32>,
	next_sweep: usize,
}

static LED: Mutex<Led> = Mutex::new(Led { leaders: Vec::new(), next_sweep: SWEEP });

impl Led {
	fn record(&mut self, leader: i32) {
		if !self.leaders.contains(&leader) {
			self.leaders.push(leader);
		}
		if self.leaders.len() >= self.next_sweep {
			// Without a process table every entry stays until the next sweep.
			let _ = self.sweep();
			self.next_sweep = self.leaders.len() + SWEEP;
		}
	}

	/// Forget the sessions without a process left: the kernel may give their
	/// ids to other processes. A leader counts by its pid too, since a forked
	/// child may not have reached its `setsid` yet.
	fn sweep(&mut self) -> io::Result<()> {
		let table = proc::list()?;
		self
			.leaders
			.retain(|&leader| table.iter().any(|p| p.sid == leader || p.pid == leader));
		Ok(())
	}
}

/// Remember that this process started child `leader` as a session leader.
pub fn record(leader: i32) {
	LED.lock().record(leader);
}

/// Whether this process started session `sid` ([`record`]).
pub fn contains(sid: i32) -> bool {
	LED.lock().leaders.contains(&sid)
}

#[cfg(test)]
mod tests {
	use std::{
		os::unix::process::CommandExt,
		process::{Command, Stdio},
	};

	use super::*;

	/// A swept table still knows a session whose leader exited while a process
	/// it started runs on, and forgets one with nobody left.
	#[test]
	fn sweep_keeps_a_session_that_outlives_its_leader() {
		let run = |script: &str| {
			let mut command = Command::new("/bin/sh");
			command
				.args(["-c", script])
				.stdin(Stdio::null())
				.stdout(Stdio::null())
				.stderr(Stdio::null());
			// SAFETY: setsid is async-signal-safe.
			unsafe {
				command.pre_exec(|| {
					if libc::setsid() < 0 {
						return Err(io::Error::last_os_error());
					}
					Ok(())
				});
			}
			let mut child = command.spawn().expect("spawn sh");
			let pid = child.id().cast_signed();
			child.wait().expect("reap sh");
			pid
		};
		let left = run("/bin/sleep 30 &");
		let empty = run("exit 0");
		let mut led = Led { leaders: vec![left, empty], next_sweep: SWEEP };
		led.sweep().expect("process table");
		// SAFETY: plain syscall; the group is the test's own orphaned sleep.
		unsafe { libc::killpg(left, libc::SIGKILL) };
		assert_eq!(led.leaders, [left]);
	}
}
