//! Shared POSIX resource limits and startup file-descriptor hygiene for macOS
//! and Linux workers.

use rustix::process::{Resource, Rlimit, setrlimit};

pub fn apply_rlimits() {
	let zero = Rlimit { current: Some(0), maximum: Some(0) };
	let nofile = Rlimit { current: Some(32), maximum: Some(32) };
	let _ = setrlimit(Resource::Core, zero);
	let _ = setrlimit(Resource::Fsize, zero);
	let _ = setrlimit(Resource::Nofile, nofile);
}

fn close_fd_best_effort(fd: libc::c_int) {
	// SAFETY: Cannot avoid `unsafe`: `OwnedFd::from_raw_fd` requires the FD to
	// be open and unowned (UB on unallocated FDs during a fallback scan),
	// whereas raw `libc::close(2)` is defined by POSIX to return `EBADF`
	// harmlessly on already-closed or unallocated FDs >= 3 at single-threaded
	// startup before V8 or Rust opens internal FDs.
	unsafe {
		let _ = libc::close(fd);
	}
}

/// Close any inherited non-stdio file descriptors (`fd >= 3`) on startup so
/// the sandboxed child cannot touch host FDs left open without `O_CLOEXEC`.
pub fn close_inherited_fds() {
	#[cfg(target_os = "linux")]
	{
		// SAFETY: Cannot avoid `unsafe`: `close_range(2)` (Linux >= 5.9) has no
		// safe `std` wrapper. Sound because it takes integer range bounds only
		// (`3..=u32::MAX`) and runs at single-threaded process entry.
		let rc = unsafe { libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) };
		if rc == 0 {
			return;
		}
	}

	#[cfg(target_os = "linux")]
	let dir_path = "/proc/self/fd";
	#[cfg(target_os = "macos")]
	let dir_path = "/dev/fd";

	if let Ok(entries) = std::fs::read_dir(dir_path) {
		let to_close: Vec<libc::c_int> = entries
			.flatten()
			.filter_map(|entry| entry.file_name().to_str()?.parse::<libc::c_int>().ok())
			.filter(|&fd| fd >= 3)
			.collect();
		// `entries` (`ReadDir`) is dropped here before closing FDs so we never
		// close a live directory FD still owned by `ReadDir`.
		for fd in to_close {
			close_fd_best_effort(fd);
		}
		return;
	}

	// SAFETY: Cannot avoid `unsafe`: `sysconf(_SC_OPEN_MAX)` is a POSIX libc
	// query with no safe `std` equivalent; takes a constant integer selector
	// and no pointers.
	let max_fd = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) };
	let limit = if max_fd > 3 {
		max_fd.clamp(1024, 65536) as libc::c_int
	} else {
		1024
	};
	for fd in 3..limit {
		close_fd_best_effort(fd);
	}
}
