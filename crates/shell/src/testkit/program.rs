//! Programs a test writes and then runs.
//!
//! A test binary runs its tests as threads of one process. While this
//! process holds a file open for writing, every child that another thread
//! forks gets a copy of the descriptor and keeps it until the child execs or
//! exits, and the kernel refuses to run a file that someone holds open for
//! writing (`ETXTBSY`, "Text file busy"). So [`write()`] never opens the
//! program in this process: a child `sh` writes it and exits before `write`
//! returns, and no fork of this process can inherit a descriptor that was
//! never here.
//!
//! The shell under test runs in this process too, so a test script that
//! writes a program with the shell's own `>` has the same problem; such a
//! script has a child `/bin/sh` write the file instead.

use std::{os::unix::fs::PermissionsExt as _, path::Path, process::Command};

/// Writes `text` to `path` through a child `/bin/sh`, then gives the file
/// `mode`.
///
/// # Panics
///
/// If the child cannot start or fails, or the mode cannot be set.
pub fn write(path: &Path, text: &str, mode: u32) {
	let status = Command::new("/bin/sh")
		.args(["-c", "printf '%s' \"$2\" > \"$1\"", "sh"])
		.arg(path)
		.arg(text)
		.status()
		.unwrap_or_else(|error| panic!("writing {}: {error}", path.display()));
	assert!(status.success(), "writing {}: {status}", path.display());
	std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
		.unwrap_or_else(|error| panic!("setting the mode of {}: {error}", path.display()));
}
