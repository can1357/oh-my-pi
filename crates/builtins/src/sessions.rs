//! The children this process started as leaders of a session of their own.
//!
//! A process in any other session whose leader is gone started that session
//! itself (a double-forking daemon), so hosts leave it running.

use std::{
	collections::BTreeSet,
	io,
	process::{Child, Command},
	sync::{Mutex, PoisonError},
};

/// Never pruned: what a session leader left running outlives it.
static STARTED: Mutex<BTreeSet<i32>> = Mutex::new(BTreeSet::new());

/// Remembers `pid`, a child started as the leader of a new session.
pub fn record(pid: i32) {
	STARTED.lock().unwrap_or_else(PoisonError::into_inner).insert(pid);
}

/// Spawns `command`, which starts its child in a new session, and remembers it.
pub fn spawn(command: &mut Command) -> io::Result<Child> {
	let child = command.spawn()?;
	record(child.id().cast_signed());
	Ok(child)
}

/// Whether [`record`] saw `sid`.
pub fn started(sid: i32) -> bool {
	STARTED.lock().unwrap_or_else(PoisonError::into_inner).contains(&sid)
}
