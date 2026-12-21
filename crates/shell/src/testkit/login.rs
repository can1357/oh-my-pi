//! A process of root's between two of this user's, without a password.
//!
//! macOS keeps the full record of another user's process from us, so a test
//! of who is above or below whom needs one in the chain. `login` is a
//! set-user-ID program that a terminal window starts above its shell, and it
//! asks the user who is logged in already for nothing.

use std::{
	io,
	os::{fd::OwnedFd, unix::process::CommandExt as _},
	process::Command,
};

/// The variable in which the command below `login` finds the pid of the `sh`
/// above it.
pub const ABOVE_LOGIN: &str = "PI_SHELL_TEST_ABOVE_LOGIN";

/// An `sh` in place of a terminal window, with a terminal of its own, that
/// runs `login`. The caller adds the command that `login` runs as this user,
/// by its absolute path.
///
/// `login` ends with status 0 whatever its command did. The terminal lasts as
/// long as the returned descriptor.
///
/// # Panics
///
/// If the user's name or a terminal cannot be had.
pub fn below_login() -> (Command, OwnedFd) {
	let user = Command::new("/usr/bin/id")
		.arg("-un")
		.output()
		.expect("start id");
	let user = String::from_utf8(user.stdout).expect("a UTF-8 user name");
	let (terminal, stdin, _) = crate::sys::tty::open_pty(None).expect("a terminal");
	let mut window = Command::new("/bin/sh");
	// The `exit` keeps `sh` from replacing itself with `login`.
	window
		.args(["-c", &format!("{ABOVE_LOGIN}=$$ \"$@\"; exit $?"), "sh"])
		.args(["/usr/bin/login", "-pfq", user.trim()])
		.stdin(stdin);
	// SAFETY: `pre_exec` runs in the forked child before its exec. `setsid`
	// and `ioctl` are plain syscalls without pointer arguments here.
	unsafe {
		window.pre_exec(|| {
			if libc::setsid() == -1 || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY.into(), 0) == -1
			{
				return Err(io::Error::last_os_error());
			}
			Ok(())
		});
	}
	(window, terminal)
}
