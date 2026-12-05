//! `omp_shell::sys`: the OS-facing pieces of the bash engine.
//!
//! - [`NativeSpawner`]: spawns externals for a [`Host`](crate::bash::Host) and
//!   reports them as [`ExtProc`](crate::bash::ExtProc)s. Unix: each external
//!   leads its own session or process group, or stays in the host's
//!   ([`Sessions`]), via `posix_spawn` where possible; signals, `stop` and
//!   `cont` go to the whole group (the pid alone in the host's); an abandoned
//!   external gets TERM, then KILL after the grace. Windows: `CreateProcessW`
//!   into a Job Object per job (pause via `NtSuspendProcess`, KILL via
//!   `TerminateJobObject`, TERM via `CTRL_BREAK`). Leak checks list and kill
//!   what survives a command.
//! - [`StdFs`] and [`StdFile`]: the engine's [`Fs`](crate::bash::Fs) and
//!   [`File`](crate::bash::File) over `std::fs`, always `Ready` (local
//!   syscalls), for `obash` and tests.
//! - [`std_stream`]: the process's own stdin/stdout/stderr as engine files.
//! - [`Parker`]: blocks a drive loop's thread until the engine may make
//!   progress; on Linux it also waits for the exits of externals spawned with
//!   [`Exits::Park`].
//! - `proc` (Unix): the process table, session and group membership,
//!   identity-pinned signals.
//! - [`pathext`]: Windows `PATHEXT` executable resolution.
//! - [`shebang`]: `#!` parsing and the in-engine (`SelfShell`) mapping.
//! - [`cmdline`]: Windows command-line quoting.
//!
//! Executors that sandbox or virtualize the filesystem wrap or replace these.

pub mod cmdline;
#[cfg(windows)]
pub mod console;
mod fs;
mod fs_ops;
#[cfg(any(windows, test))]
mod job;
pub mod langinfo;
mod lifecycle;
mod park;
pub mod pathext;
pub mod pcre;
#[cfg(unix)]
pub mod proc;
mod pump;
#[cfg(unix)]
mod ready;
pub mod regex;
mod relay;
pub mod rlimit;
pub mod shebang;
#[cfg(unix)]
pub mod socket;
mod spawn;
pub mod tty;
pub mod uname;
pub mod user;
pub mod utmp;

#[cfg(windows)]
pub(crate) use crate::sys::spawn::break_console_groups;
pub(crate) use crate::sys::{fs::host_path, pump::End, relay::Relays};
pub use crate::sys::{
	fs::{StdFile, StdFs, std_stream},
	park::Parker,
	relay::{ByteDecoder, OutputDecoding},
	spawn::{
		Exits, Leftover, NativeSpawner, Sessions, SpawnChanges, SpawnConfig, dispositions_changed,
		has_seccomp_tracking,
	},
};

/// The error that ends `execvp`'s `PATH` search at a candidate whose `stat`
/// failed with it: glibc goes on to the next entry after a missing file
/// (`ENOENT`, `ENOTDIR`, `ESTALE`, `ENODEV`, `ETIMEDOUT`) or `EACCES`, and
/// stops at any other (`ELOOP`, `ENAMETOOLONG`), which `execvp` returns.
#[cfg(unix)]
pub(crate) fn execvp_fatal(err: &std::io::Error) -> Option<i32> {
	err.raw_os_error().filter(|&errno| {
		!matches!(
			errno,
			libc::ENOENT
				| libc::ENOTDIR
				| libc::ESTALE
				| libc::ENODEV
				| libc::ETIMEDOUT
				| libc::EACCES
		)
	})
}

/// No search stands for `execvp`'s off Unix.
#[cfg(not(unix))]
#[allow(dead_code, reason = "stub for target-independent callers; unused without one")]
pub(crate) const fn execvp_fatal(_err: &std::io::Error) -> Option<i32> {
	None
}

/// What `execvp` fails with when no `PATH` candidate runs, as glibc ends
/// its search: `EACCES` once a candidate was `denied`, else the `last`
/// candidate's error (one it passed over, such as `ENOTDIR`), else `ENOENT`,
/// as when nothing has the name. `EACCES` and `ENOENT` come as their kinds
/// alone ([`PermissionDenied`](std::io::ErrorKind::PermissionDenied),
/// [`NotFound`](std::io::ErrorKind::NotFound)), with no OS error number.
pub(crate) fn execvp_end(denied: bool, last: Option<i32>) -> std::io::Error {
	match (denied, last) {
		(true, _) => std::io::ErrorKind::PermissionDenied.into(),
		(false, Some(errno)) => std::io::Error::from_raw_os_error(errno),
		(false, None) => std::io::ErrorKind::NotFound.into(),
	}
}

/// Whether `execvp`'s `PATH` search passes over the entry `dir`: one of
/// [`PATH_MAX`] bytes or more, which the C library's buffer for a candidate
/// cannot hold. musl's `execvp` skips it and goes on to the next entry.
/// glibc's passes over it too when another entry follows, but then tries the
/// current directory in its place (its `continue` leaves the search on the
/// `:`); the searches here skip it as musl's does. After the last entry the
/// search ends as after any other ([`execvp_end`]): the error the earlier
/// entries left. Off Unix no search stands for `execvp`'s, and none is
/// passed over.
pub(crate) const fn execvp_skips(dir: &[u8]) -> bool {
	cfg!(unix) && dir.len() >= PATH_MAX
}

/// Whether the path `dir/name` (with no `/` added where `dir` is empty or ends
/// in one), `joined_len` bytes long as this engine joins it to the shell's
/// working directory, is too long only because of that join: `joined_len` is
/// [`PATH_MAX`] bytes or more, while `dir/name` itself, the relative path
/// `execve` gets and resolves from the working directory, is shorter, with no
/// component over `NAME_MAX` (255 bytes). `dir` is a `PATH` entry and `name`
/// the command's name, or `dir` is a name with a slash up to its last `/` and
/// `name` the rest. A `stat` of the joined path fails with an `ENAMETOOLONG`
/// that `execve` never meets, so the caller takes the path as a missing file.
/// Where the caller does not join the path (an absolute one, or a URL path it
/// keeps as it is), `joined_len` is no more than the length of `dir/name`, so
/// the answer is no: that path keeps its `ENAMETOOLONG`, as does a relative
/// one that is itself too long, as in `execve`. Off Unix the answer is no.
pub(crate) fn cwd_overlong(dir: &[u8], name: &[u8], joined_len: usize) -> bool {
	// Linux's and macOS's `NAME_MAX`.
	const NAME_MAX: usize = 255;

	if !cfg!(unix) || joined_len < PATH_MAX {
		return false;
	}
	let relative_len = match dir {
		[] => name.len(),
		[.., b'/'] => dir.len() + name.len(),
		_ => dir.len() + 1 + name.len(),
	};
	relative_len < PATH_MAX
		&& name.len() <= NAME_MAX
		&& dir.split(|&b| b == b'/').all(|part| part.len() <= NAME_MAX)
}

/// The C library's `PATH_MAX`, which zsh sizes path buffers by. Windows has
/// no such limit for the engine's paths, so it takes Linux's.
#[cfg(unix)]
pub const PATH_MAX: usize = libc::PATH_MAX as usize;
#[cfg(not(unix))]
pub const PATH_MAX: usize = 4096;

#[cfg(test)]
mod suites;
