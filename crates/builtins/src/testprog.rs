//! Programs a test writes and then runs, such as rsync's fake remote shells.
//!
//! The test binary runs its tests as threads of one process. While this
//! process holds a file open for writing, every child another thread forks
//! gets a copy of that descriptor and keeps it until the child execs or
//! exits, and the kernel refuses to run a file someone holds open for writing
//! (`ETXTBSY`, "Text file busy"). So this process never opens a program for
//! writing: a child writes it, and no fork of this process can inherit a
//! descriptor that was never here.

use std::{cell::Cell, os::unix::fs::PermissionsExt as _, path::Path, process::Command};

thread_local! {
	/// Make [`write`] fork a child in the middle of its write, as a fork by
	/// another thread would, that keeps a copy of every descriptor this
	/// process then holds until [`end_lingering`].
	pub(crate) static LINGER: Cell<bool> = const { Cell::new(false) };

	/// The child [`LINGER`] made, if any.
	pub(crate) static LINGERING: Cell<Option<libc::pid_t>> = const { Cell::new(None) };
}

/// Writes `text` to `path` through a child `/bin/sh`, then gives the file
/// mode 0755 by its path. The shell's `printf` is a builtin and the mode is
/// set here with chmod(2), which opens nothing, so the write needs no
/// program from `PATH`.
pub(crate) fn write(path: &Path, text: &str) {
	let mut writer = Command::new("/bin/sh")
		.args(["-c", "printf '%s' \"$2\" > \"$1\"", "sh"])
		.arg(path)
		.arg(text)
		.spawn()
		.unwrap_or_else(|error| panic!("writing {}: {error}", path.display()));
	linger();
	let status = writer.wait().unwrap();
	assert!(status.success(), "writing {}: {status}", path.display());
	std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
		.unwrap_or_else(|error| panic!("making {} executable: {error}", path.display()));
}

/// With [`LINGER`] set on this thread, forks the child it asks for. A child
/// it made before and [`end_lingering`] has not ended fails the test: its pid
/// would be lost, and the child would keep the test binary's output open.
fn linger() {
	if !LINGER.get() {
		return;
	}
	assert!(LINGERING.get().is_none(), "a lingering child is still running: call end_lingering first");
	// SAFETY: the child calls only `pause`, which is async-signal-safe, until
	// `end_lingering` kills it.
	let pid = unsafe { libc::fork() };
	assert!(pid >= 0, "fork: {}", std::io::Error::last_os_error());
	if pid == 0 {
		loop {
			// SAFETY: as above.
			unsafe { libc::pause() };
		}
	}
	LINGERING.set(Some(pid));
}

/// Kills and reaps the child [`LINGER`] made.
pub(crate) fn end_lingering() {
	if let Some(pid) = LINGERING.take() {
		// SAFETY: `pid` is this thread's own child, not yet reaped.
		unsafe {
			libc::kill(pid, libc::SIGKILL);
			libc::waitpid(pid, std::ptr::null_mut(), 0);
		}
	}
}
