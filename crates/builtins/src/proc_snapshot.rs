//! Process-table snapshots for the process builtins (`ps`, `top`, `pgrep`,
//! `pkill`, `pidwait`, `kill`), and the OS process layer beneath them.
//!
//! One `ProcInfo` per platform, each exposing the same accessors so the
//! builtins above stay platform-agnostic. The platform queries themselves —
//! procfs parsing, pidfds, libproc, Toolhelp, process handles — live in
//! [`sys`], which `omp-shell`'s identity-pinned process references
//! (`omp_shell::proctree`) are built on too, so each query has one
//! implementation and a platform fix lands once.

// Consumers (`ps`, `top`, `pgrep`, `pkill`, `pidwait`, `kill`) are each
// feature-gated, so a build with only some of them enabled legitimately uses
// only part of this API.
#![allow(dead_code, reason = "consumed by the feature-gated process builtins")]

use std::time::Duration;

/// Whether a process reference is still live.
///
/// Shared by the process-table snapshots here and by `omp-shell`'s own
/// session/teardown process management, which re-exports this type.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProcessStatus {
	/// The referenced process is still running.
	Running,
	/// The referenced process has exited or is no longer observable.
	Exited,
}

/// A process's accumulated CPU time, split the way the kernel accounts it.
#[derive(Clone, Copy, Debug)]
pub struct CpuTimes {
	pub user:   Duration,
	pub system: Duration,
}

impl CpuTimes {
	/// User plus system time: `ps`'s TIME column and `top`'s CPU share.
	pub fn total(self) -> Duration {
		self.user.saturating_add(self.system)
	}
}

/// One thread of a process, as `ps -M` lists it.
///
/// Fields the platform cannot report stay `None`. Produced in bulk by
/// [`threads_by_pid`], because Windows can only enumerate threads system-wide.
#[derive(Clone, Debug)]
pub struct ThreadInfo {
	/// Scheduler state letter: the kernel's own on Linux (`R`, `S`, `D`, …),
	/// Apple `ps` letters on macOS (`R`, `U`, `S`, `I`, `T`, `H`), `?` when
	/// unknown.
	pub state:       char,
	/// Scheduling priority on the platform's native scale.
	pub priority:    Option<i32>,
	/// Policy letter Apple `ps -M` appends to the priority: `T` timesharing,
	/// `R` round-robin, `F` FIFO.
	pub policy:      Option<char>,
	pub user_time:   Option<Duration>,
	pub system_time: Option<Duration>,
	/// Kernel-decayed recent CPU share on macOS; lifetime average elsewhere.
	pub cpu_percent: Option<f64>,
}

/// Collapses a process command line into a single display line.
///
/// Command lines reach the terminal verbatim from `ps` and `top`, so control
/// characters and embedded newlines would corrupt the rendered table.
pub(crate) fn sanitize_process_command(command: String) -> String {
	command
		.chars()
		.map(|character| {
			if character.is_control() {
				' '
			} else {
				character
			}
		})
		.collect()
}

/// The process owner's login name, or the numeric UID if it cannot be resolved.
pub(crate) fn process_user_name(uid: u32) -> String {
	#[cfg(unix)]
	if let Ok(name) = uucore::entries::uid2usr(uid) {
		return name;
	}
	uid.to_string()
}

#[cfg(all(test, target_os = "macos", any(feature = "util.ps", feature = "util.top")))]
pub(crate) async fn process_test_output(argv: &[&str]) -> String {
	use std::{ffi::OsString, io::{self, Read as _}};

	use crate::extras::{Fd, Invocation, run};

	let (mut stdout, out) = io::pipe().expect("stdout pipe");
	let (mut stderr, err) = io::pipe().expect("stderr pipe");
	let mut invocation = Invocation::new(
		argv.iter().map(OsString::from).collect(),
		std::env::current_dir().expect("current dir"),
		omp_vfs::Fs::native(),
	);
	invocation.stdio = [Fd::Closed, Fd::from(out), Fd::from(err)];
	let code = run(invocation).await;
	let mut output = String::new();
	let mut errors = String::new();
	stdout.read_to_string(&mut output).expect("read stdout");
	stderr.read_to_string(&mut errors).expect("read stderr");
	assert_eq!((code, errors.as_str()), (0, ""), "{argv:?}");
	output
}

/// Translates libproc's pid count into a padded allocation and its C byte size.
///
/// macOS silently truncates the listing to the supplied buffer even when the
/// sizing query reported more pids, so the buffer leaves room for processes
/// spawned between the two calls.
#[cfg(any(target_os = "macos", test))]
fn macos_pid_buffer_size(reported: i32) -> Option<(usize, i32)> {
	let count = usize::try_from(reported).ok().filter(|count| *count > 0)?;
	let capacity = count.saturating_mul(4).max(2048);
	let bytes = i32::try_from(capacity.checked_mul(size_of::<i32>())?).ok()?;
	Some((capacity, bytes))
}

/// The argument vector in a `KERN_PROCARGS2` buffer:
/// `argc: i32 | exec_path | NUL padding | argv[..argc] | env[..]`.
///
/// argc counts only argv, so stopping after argc entries keeps the environment
/// (NUL-terminated `NAME=value` strings that look exactly like arguments) out
/// of the list.
#[cfg(any(target_os = "macos", test))]
fn parse_procargs2(buffer: &[u8]) -> Vec<String> {
	let Some((argc, strings)) = procargs2_strings(buffer) else {
		return Vec::new();
	};
	strings
		.take(argc)
		.take_while(|arg| !arg.is_empty())
		.map(|arg| String::from_utf8_lossy(arg).into_owned())
		.collect()
}

/// The environment in a `KERN_PROCARGS2` buffer: the `NAME=value` strings
/// after the argc arguments, up to the empty string that ends them (the
/// loader's `apple[]` strings follow it).
#[cfg(any(target_os = "macos", test))]
fn procargs2_env(buffer: &[u8]) -> impl Iterator<Item = &[u8]> {
	procargs2_strings(buffer)
		.into_iter()
		.flat_map(|(argc, strings)| strings.skip(argc))
		.take_while(|var| !var.is_empty())
}

/// The value of the first `name=value` among `vars`; `None` when none sets `name`.
#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
fn env_var_value<'a>(mut vars: impl Iterator<Item = &'a [u8]>, name: &[u8]) -> Option<&'a [u8]> {
	vars.find_map(|var| var.strip_prefix(name)?.strip_prefix(b"="))
}

/// argc and the NUL-separated strings from argv on in a `KERN_PROCARGS2`
/// buffer; `None` without a header or with a negative argc.
#[cfg(any(target_os = "macos", test))]
fn procargs2_strings(buffer: &[u8]) -> Option<(usize, impl Iterator<Item = &[u8]>)> {
	let (argc, rest) = buffer.split_first_chunk::<4>()?;
	let argc = usize::try_from(i32::from_ne_bytes(*argc)).ok()?;
	let exec_path_end = rest.iter().position(|byte| *byte == 0).unwrap_or(rest.len());
	let rest = &rest[exec_path_end..];
	let argv_start = rest.iter().position(|byte| *byte != 0).unwrap_or(rest.len());
	Some((argc, rest[argv_start..].split(|byte| *byte == 0)))
}

/// Linux process primitives: procfs and pidfds.
#[cfg(any(target_os = "linux", target_os = "android"))]
pub mod sys {
	use std::{
		fs,
		os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd},
		str::FromStr,
	};

	/// Every pid `/proc` lists.
	pub fn pids() -> impl Iterator<Item = i32> {
		fs::read_dir("/proc")
			.into_iter()
			.flatten()
			.flatten()
			.filter_map(|entry| entry.file_name().to_str()?.parse().ok())
	}

	#[cfg(test)]
	thread_local! {
		/// When true on the current thread, [`try_open_pidfd`] behaves as if the
		/// kernel returned `ENOSYS` (pre-5.3 Android kernels without `pidfd_open`).
		pub static FORCE_NO_PIDFD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
	}

	/// Opens a pidfd on whichever process holds `pid` now; callers pin identity
	/// by re-checking [`start_time`] after the open. Returns `Ok(None)` when the
	/// kernel does not support `pidfd_open` (`ENOSYS`, e.g. pre-5.3 Android kernels).
	pub fn try_open_pidfd(pid: i32) -> std::io::Result<Option<OwnedFd>> {
		#[cfg(test)]
		if FORCE_NO_PIDFD.with(std::cell::Cell::get) {
			return Ok(None);
		}
		// SAFETY: pidfd_open takes scalar arguments and returns a new owned fd.
		let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
		if fd >= 0 {
			// SAFETY: a successful pidfd_open returned a uniquely owned descriptor.
			return Ok(Some(unsafe { OwnedFd::from_raw_fd(fd as i32) }));
		}
		let err = std::io::Error::last_os_error();
		if err.raw_os_error() == Some(libc::ENOSYS) {
			return Ok(None);
		}
		Err(err)
	}

	/// Opens a pidfd on whichever process holds `pid` now; callers pin identity
	/// by re-checking [`start_time`] after the open.
	pub fn open_pidfd(pid: i32) -> Option<OwnedFd> {
		try_open_pidfd(pid).ok().flatten()
	}

	fn pidfd_send_signal_result(pidfd: BorrowedFd<'_>, signal: i32) -> std::io::Result<bool> {
		// SAFETY: pidfd is open for the call. A null siginfo makes the kernel
		// fill in what kill(2) would, and zero flags is the default behavior.
		let rc = unsafe {
			libc::syscall(
				libc::SYS_pidfd_send_signal,
				pidfd.as_raw_fd(),
				signal,
				std::ptr::null::<libc::siginfo_t>(),
				0,
			)
		};
		if rc == 0 {
			return Ok(true);
		}
		let err = std::io::Error::last_os_error();
		if err.raw_os_error() == Some(libc::ESRCH) {
			Ok(false)
		} else {
			Err(err)
		}
	}

	/// Sends `signal` through `pidfd`, which can never reach a recycled pid.
	pub fn pidfd_send_signal(pidfd: BorrowedFd<'_>, signal: i32) -> bool {
		pidfd_send_signal_result(pidfd, signal).unwrap_or(false)
	}

	/// Sends `signal` to `pid` via `kill(2)` after verifying `(pid, start_time)`
	/// still names a live process. Used as the single fallback policy when
	/// `pidfd_open` is unavailable (`ENOSYS`, e.g. pre-5.3 Android kernels).
	pub fn signal_pid_checked(pid: i32, start_time: u64, signal: i32) -> std::io::Result<bool> {
		if process_status(pid, start_time) != super::ProcessStatus::Running {
			return Ok(false);
		}
		// SAFETY: plain syscall without pointer arguments.
		if unsafe { libc::kill(pid, signal) } == 0 {
			return Ok(true);
		}
		let err = std::io::Error::last_os_error();
		if err.raw_os_error() == Some(libc::ESRCH) {
			Ok(false)
		} else {
			Err(err)
		}
	}

	/// Pins `(pid, start_time)` with a pidfd when supported and delivers `signal`,
	/// falling back to [`signal_pid_checked`] on kernels without `pidfd_open`
	/// (`ENOSYS`).
	///
	/// Returns `Ok(true)` on delivery, `Ok(false)` when the process has exited
	/// (`ESRCH`) or the pid now names another process, and `Err` otherwise.
	pub fn signal_pinned(pid: i32, start_time: u64, signal: i32) -> std::io::Result<bool> {
		let pidfd = match try_open_pidfd(pid) {
			Ok(fd) => fd,
			Err(err) if err.raw_os_error() == Some(libc::ESRCH) => return Ok(false),
			Err(err) => return Err(err),
		};
		let Some(pidfd) = pidfd else {
			return signal_pid_checked(pid, start_time, signal);
		};
		// With the pidfd open the pid cannot be reused for another process while
		// we check that it still names the scanned one.
		if self::start_time(pid) != Some(start_time) {
			return Ok(false);
		}
		pidfd_send_signal_result(pidfd.as_fd(), signal)
	}

	/// The fields of a `/proc/<pid>/stat` line from `state` (field 3) on. The
	/// command name before them may itself contain spaces, parentheses, or
	/// non-UTF-8 bytes, so the split starts after the *last* `)`.
	pub(crate) fn stat_fields(stat: &[u8]) -> Option<impl Iterator<Item = &[u8]>> {
		let close = stat.iter().rposition(|&b| b == b')')?;
		Some(
			stat
				.get(close + 1..)?
				.split(u8::is_ascii_whitespace)
				.filter(|field| !field.is_empty()),
		)
	}

	fn stat_field<T: FromStr>(pid: i32, index: usize) -> Option<T> {
		let stat = fs::read(format!("/proc/{pid}/stat")).ok()?;
		let field = stat_fields(&stat)?.nth(index)?;
		std::str::from_utf8(field).ok()?.parse().ok()
	}

	/// Start time in clock ticks since boot (`starttime`, field 22). Together
	/// with the pid it identifies a process across pid reuse.
	pub fn start_time(pid: i32) -> Option<u64> {
		stat_field(pid, 19)
	}

	pub(super) fn parse_state_and_start_time(stat: &[u8]) -> Option<(u8, u64)> {
		let mut fields = stat_fields(stat)?;
		let state = *fields.next()?.first()?;
		let start_time = std::str::from_utf8(fields.nth(18)?).ok()?.parse().ok()?;
		Some((state, start_time))
	}

	/// Whether any non-leader task in `/proc/<pid>/task` is still alive for the
	/// process identified by `(pid, start_time)`. Needed when the main thread
	/// exits via `pthread_exit()` (turning `/proc/<pid>/stat` to `Z`) while
	/// another thread in the thread group keeps running.
	fn has_live_task(pid: i32, start_time: u64) -> bool {
		let Ok(entries) = fs::read_dir(format!("/proc/{pid}/task")) else {
			return false;
		};
		for entry in entries.flatten() {
			let Some(tid) = entry
				.file_name()
				.to_str()
				.and_then(|name| name.parse::<i32>().ok())
			else {
				continue;
			};
			if tid == pid {
				continue;
			}
			let Ok(task_stat) = fs::read(entry.path().join("stat")) else {
				continue;
			};
			let Some((task_state, _)) = parse_state_and_start_time(&task_stat) else {
				continue;
			};
			if !matches!(task_state, b'Z' | b'X' | b'x') {
				// Re-verify process identity in case the pid was recycled while scanning tasks.
				return self::start_time(pid) == Some(start_time);
			}
		}
		false
	}

	/// Status of the process identified by `(pid, start_time)` from
	/// `/proc/<pid>/stat` (checking `/proc/<pid>/task` when the leader is a
	/// zombie so `pthread_exit()` on the main thread does not report a live
	/// multithreaded process as exited).
	pub fn process_status(pid: i32, start_time: u64) -> super::ProcessStatus {
		let Ok(stat) = fs::read(format!("/proc/{pid}/stat")) else {
			return super::ProcessStatus::Exited;
		};
		let Some((state, current_start_time)) = parse_state_and_start_time(&stat) else {
			return super::ProcessStatus::Exited;
		};
		if current_start_time != start_time {
			return super::ProcessStatus::Exited;
		}
		if !matches!(state, b'Z' | b'X' | b'x') || has_live_task(pid, start_time) {
			super::ProcessStatus::Running
		} else {
			super::ProcessStatus::Exited
		}
	}

	/// The recorded parent pid (`ppid`, field 4).
	pub fn parent_pid(pid: i32) -> Option<i32> {
		stat_field(pid, 1)
	}

	/// The argument vector from `/proc/<pid>/cmdline`; `None` when unreadable.
	pub fn cmdline(pid: i32) -> Option<Vec<String>> {
		let bytes = fs::read(format!("/proc/{pid}/cmdline")).ok()?;
		Some(
			bytes
				.split(|byte| *byte == 0)
				.filter(|part| !part.is_empty())
				.map(|part| String::from_utf8_lossy(part).into_owned())
				.collect(),
		)
	}

	/// The value of `name` in the environment `pid` was exec'd with
	/// (`/proc/<pid>/environ`); `None` when unset or unreadable (another
	/// user's process, a kernel thread, a zombie).
	pub fn env_value(pid: i32, name: &[u8]) -> Option<Vec<u8>> {
		let environ = fs::read(format!("/proc/{pid}/environ")).ok()?;
		super::env_var_value(environ.split(|byte| *byte == 0), name).map(<[u8]>::to_vec)
	}

	/// Whether `pid` ignores `SIGHUP` (the `SigIgn` mask of
	/// `/proc/<pid>/status`), as `nohup` leaves it; `None` when unreadable.
	pub fn ignores_hangup(pid: i32) -> Option<bool> {
		let status = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
		let mask = status
			.lines()
			.find_map(|line| line.strip_prefix("SigIgn:"))?
			.trim();
		let mask = u64::from_str_radix(mask, 16).ok()?;
		Some(mask & (1 << (libc::SIGHUP - 1)) != 0)
	}

	/// The regular file descriptor `fd` of `pid` is open on, by path; `None`
	/// when it is not a regular file, was deleted, or is unreadable.
	pub fn output_file(pid: i32, fd: i32) -> Option<std::path::PathBuf> {
		use std::os::unix::fs::MetadataExt;

		let link = format!("/proc/{pid}/fd/{fd}");
		// The magic link resolves to the open file itself, even a renamed one.
		let meta = fs::metadata(&link).ok()?;
		if !meta.is_file() || meta.nlink() == 0 {
			return None;
		}
		fs::read_link(&link).ok()
	}
}

#[cfg(any(target_os = "linux", target_os = "android"))]
mod proc_snapshot {
	use std::{collections::HashMap, fs, time::Duration};

	use super::{CpuTimes, ProcessStatus, ThreadInfo, sys};

	#[derive(Clone)]
	pub struct ProcInfo {
		pid:  i32,
		stat: Stat,
		args: Vec<String>,
		uid:  Option<(u32, u32)>,
		gid:  Option<(u32, u32)>,
	}

	#[derive(Clone)]
	struct Stat {
		comm:       String,
		state:      char,
		policy:     Option<u32>,
		ppid:       i32,
		pgrp:       i32,
		session:    i32,
		tty:        i64,
		tpgid:      i32,
		flags:      u64,
		minflt:     u64,
		majflt:     u64,
		utime:      u64,
		stime:      u64,
		priority:   i32,
		nice:       i32,
		threads:    u32,
		start_time: u64,
		virtual_:   u64,
		rss_pages:  i64,
	}

	#[allow(
		clippy::unnecessary_wraps,
		reason = "Option returns match the cross-platform ProcInfo contract"
	)]
	impl ProcInfo {
		pub fn all() -> Vec<Self> {
			sys::pids().filter_map(Self::from_pid).collect()
		}

		fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let stat = read_stat(pid)?;
			let args = sys::cmdline(pid).unwrap_or_default();
			let uid = status_ids(pid, "Uid:").map(|ids| (ids.0, ids.1));
			let gid = status_ids(pid, "Gid:");
			(sys::start_time(pid)? == stat.start_time).then_some(Self {
				pid,
				stat,
				args,
				uid,
				gid,
			})
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		pub const fn ppid(&self) -> Option<i32> {
			Some(self.stat.ppid)
		}

		pub fn args(&self) -> Vec<String> {
			self.args.clone()
		}

		pub const fn group_id(&self) -> Option<i32> {
			Some(self.stat.pgrp)
		}

		pub const fn session_id(&self) -> Option<i32> {
			Some(self.stat.session)
		}

		pub fn real_user_id(&self) -> Option<u32> {
			self.uid.map(|ids| ids.0)
		}

		pub fn effective_user_id(&self) -> Option<u32> {
			self.uid.map(|ids| ids.1)
		}

		pub fn real_group_id(&self) -> Option<u32> {
			self.gid.map(|ids| ids.0)
		}

		pub fn effective_group_id(&self) -> Option<u32> {
			self.gid.map(|ids| ids.1)
		}

		pub fn terminal_id(&self) -> Option<u64> {
			(self.stat.tty != 0).then_some(self.stat.tty as u32 as u64)
		}

		pub fn terminal_group_id(&self) -> Option<i32> {
			(self.stat.tpgid > 0).then_some(self.stat.tpgid)
		}

		pub const fn priority(&self) -> Option<i32> {
			Some(self.stat.priority)
		}

		pub const fn flags(&self) -> Option<u64> {
			Some(self.stat.flags)
		}

		pub const fn minor_faults(&self) -> Option<u64> {
			Some(self.stat.minflt)
		}

		pub const fn major_faults(&self) -> Option<u64> {
			Some(self.stat.majflt)
		}

		pub fn wchan(&self) -> Option<String> {
			let value = fs::read_to_string(format!("/proc/{}/wchan", self.pid)).ok()?;
			let value = value.trim();
			(!value.is_empty() && value != "0" && value != "-").then(|| value.to_string())
		}

		pub const fn state(&self) -> char {
			self.stat.state
		}

		/// Whether this is an exited process its parent has not reaped yet, read
		/// from the snapshot alone.
		pub const fn is_zombie(&self) -> bool {
			self.stat.state == 'Z'
		}

		pub const fn start_time(&self) -> u64 {
			self.stat.start_time
		}

		pub fn age(&self) -> Option<Duration> {
			let uptime = uptime_seconds()?;
			let ticks = clock_ticks()? as f64;
			Some(Duration::from_secs_f64((uptime - self.stat.start_time as f64 / ticks).max(0.0)))
		}

		pub fn match_name(&self) -> String {
			self.stat.comm.clone()
		}

		pub fn command_name(&self) -> String {
			self.stat.comm.clone()
		}

		pub fn status(&self) -> ProcessStatus {
			sys::process_status(self.pid, self.stat.start_time)
		}

		#[cfg(test)]
		pub(super) fn with_start_time_for_test(&self, start_time: u64) -> Self {
			let mut copy = self.clone();
			copy.stat.start_time = start_time;
			copy
		}

		pub fn signal(&self, signal: i32, queue: Option<i32>) -> bool {
			if signal == 0 {
				return sys::start_time(self.pid) == Some(self.stat.start_time);
			}
			if let Some(value) = queue {
				let Ok(_pidfd) = sys::try_open_pidfd(self.pid) else {
					return false;
				};
				if sys::start_time(self.pid) != Some(self.stat.start_time) {
					return false;
				}
				let mut value_arg = libc::sigval { sival_ptr: std::ptr::null_mut() };
				// SAFETY: sigval is a C union; writing its integer member initializes
				// the bytes consumed by sigqueue while the remaining bytes stay zero.
				unsafe {
					(&raw mut value_arg).cast::<i32>().write(value);
					return libc::sigqueue(self.pid, signal, value_arg) == 0;
				}
			}
			sys::signal_pinned(self.pid, self.stat.start_time, signal).unwrap_or(false)
		}

		pub fn cpu_times(&self) -> Option<CpuTimes> {
			let ticks = clock_ticks()? as f64;
			let seconds = |value: u64| Duration::from_secs_f64(value as f64 / ticks);
			Some(CpuTimes { user: seconds(self.stat.utime), system: seconds(self.stat.stime) })
		}

		pub fn resident_bytes(&self) -> Option<u64> {
			let pages = u64::try_from(self.stat.rss_pages).ok()?;
			Some(pages.saturating_mul(page_size()?))
		}

		pub const fn virtual_bytes(&self) -> Option<u64> {
			Some(self.stat.virtual_)
		}

		pub const fn thread_count(&self) -> Option<u32> {
			Some(self.stat.threads)
		}

		pub const fn nice(&self) -> Option<i32> {
			Some(self.stat.nice)
		}
	}

	/// Lists every thread of each process, main thread first.
	pub fn threads_by_pid(processes: &[ProcInfo]) -> HashMap<i32, Vec<ThreadInfo>> {
		let uptime = uptime_seconds();
		let ticks = clock_ticks().map(|ticks| ticks as f64);
		processes
			.iter()
			.map(|process| (process.pid, process_threads(process.pid, uptime, ticks)))
			.collect()
	}

	/// Reads `/proc/<pid>/task`, which the kernel lists in thread-id order.
	fn process_threads(pid: i32, uptime: Option<f64>, ticks: Option<f64>) -> Vec<ThreadInfo> {
		let Ok(entries) = fs::read_dir(format!("/proc/{pid}/task")) else {
			return Vec::new();
		};
		entries
			.flatten()
			.filter_map(|entry| parse_stat(&fs::read(entry.path().join("stat")).ok()?))
			.map(|stat| {
				let seconds = |value: u64| ticks.map(|ticks| Duration::from_secs_f64(value as f64 / ticks));
				// A thread started within the current clock tick has no elapsed time
				// yet; procps reports 0% rather than an unknown share.
				let cpu_percent = uptime.zip(ticks).map(|(uptime, ticks)| {
					let age = uptime - stat.start_time as f64 / ticks;
					if age > 0.0 { 100.0 * (stat.utime + stat.stime) as f64 / ticks / age } else { 0.0 }
				});
				ThreadInfo {
					state: stat.state,
					priority: Some(stat.priority),
					// SCHED_OTHER, SCHED_BATCH and SCHED_IDLE are all timesharing.
					policy: match stat.policy {
						Some(0 | 3 | 5) => Some('T'),
						Some(1) => Some('F'),
						Some(2) => Some('R'),
						_ => None,
					},
					user_time: seconds(stat.utime),
					system_time: seconds(stat.stime),
					cpu_percent,
				}
			})
			.collect()
	}

	fn read_stat(pid: i32) -> Option<Stat> {
		parse_stat(&fs::read(format!("/proc/{pid}/stat")).ok()?)
	}

	fn parse_stat(content: &[u8]) -> Option<Stat> {
		fn field<T: std::str::FromStr>(fields: &[&[u8]], index: usize) -> Option<T> {
			std::str::from_utf8(fields.get(index)?).ok()?.parse().ok()
		}
		let open = content.iter().position(|&b| b == b'(')?;
		let close = content.iter().rposition(|&b| b == b')')?;
		let comm = String::from_utf8_lossy(content.get(open + 1..close)?).into_owned();
		let fields: Vec<&[u8]> = sys::stat_fields(content)?.collect();
		Some(Stat {
			comm,
			state: std::str::from_utf8(fields.first()?).ok()?.chars().next()?,
			policy: field(&fields, 38),
			ppid: field(&fields, 1)?,
			pgrp: field(&fields, 2)?,
			session: field(&fields, 3)?,
			tty: field(&fields, 4)?,
			tpgid: field(&fields, 5)?,
			flags: field(&fields, 6)?,
			minflt: field(&fields, 7)?,
			majflt: field(&fields, 9)?,
			utime: field(&fields, 11)?,
			stime: field(&fields, 12)?,
			priority: field(&fields, 15)?,
			nice: field(&fields, 16)?,
			threads: field(&fields, 17)?,
			start_time: field(&fields, 19)?,
			virtual_: field(&fields, 20)?,
			rss_pages: field(&fields, 21)?,
		})
	}

	fn status_ids(pid: i32, prefix: &str) -> Option<(u32, u32)> {
		let content = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
		let mut ids = content
			.lines()
			.find(|line| line.starts_with(prefix))?
			.split_whitespace()
			.skip(1)
			.filter_map(|value| value.parse().ok());
		Some((ids.next()?, ids.next()?))
	}

	fn uptime_seconds() -> Option<f64> {
		fs::read_to_string("/proc/uptime")
			.ok()?
			.split_whitespace()
			.next()?
			.parse()
			.ok()
	}

	fn clock_ticks() -> Option<u64> {
		// SAFETY: sysconf reads a process-global constant.
		u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) })
			.ok()
			.filter(|v| *v > 0)
	}
	fn page_size() -> Option<u64> {
		// SAFETY: sysconf reads a process-global constant.
		u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) })
			.ok()
			.filter(|v| *v > 0)
	}
}

/// macOS process primitives: libproc and `KERN_PROCARGS2`.
#[cfg(target_os = "macos")]
pub mod sys {
	use std::{mem::MaybeUninit, ptr};

	const KERN_PROCARGS2: libc::c_int = 49;
	// proc_pidinfo flavors missing from libc. Short BSD info is readable for
	// other users; the unique identifier pins those records against PID reuse.
	const PROC_PIDUNIQIDENTIFIERINFO: libc::c_int = 17;

	/// Capacity `proc_pidpath` needs (`PROC_PIDPATHINFO_MAXSIZE`).
	pub const PATH_CAPACITY: usize = 4096;

	#[link(name = "proc", kind = "dylib")]
	unsafe extern "C" {
		fn proc_listallpids(buffer: *mut i32, buffersize: i32) -> i32;
		fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, buffersize: u32) -> i32;
	}

	/// Every pid libproc lists.
	pub fn pids() -> Vec<i32> {
		// SAFETY: a null buffer with size 0 is libproc's documented sizing query;
		// it does not dereference the pointer.
		let reported = unsafe { proc_listallpids(ptr::null_mut(), 0) };
		let Some((capacity, bytes)) = super::macos_pid_buffer_size(reported) else {
			return Vec::new();
		};
		let mut pids = vec![0i32; capacity];
		// SAFETY: pids is aligned and writable for `bytes` bytes; libproc writes
		// at most that.
		let actual = unsafe { proc_listallpids(pids.as_mut_ptr(), bytes) };
		if actual <= 0 {
			return Vec::new();
		}
		pids.truncate((actual as usize).min(capacity));
		pids
	}

	/// A BSD record available even when the full BSD flavor is denied for
	/// another user's process. Zombies require `arg = 1`.
	pub fn short_bsdinfo(pid: i32) -> Option<libc::proc_bsdshortinfo> {
		if pid <= 0 {
			return None;
		}
		// SAFETY: proc_bsdshortinfo is a C integer record valid when zeroed.
		let mut info = unsafe { std::mem::zeroed::<libc::proc_bsdshortinfo>() };
		// SAFETY: info is writable for the exact supplied size.
		let actual = unsafe {
			libc::proc_pidinfo(
				pid,
				libc::PROC_PIDT_SHORTBSDINFO,
				1,
				(&raw mut info).cast(),
				size_of::<libc::proc_bsdshortinfo>() as i32,
			)
		};
		(actual >= size_of::<libc::proc_bsdshortinfo>() as i32).then_some(info)
	}

	/// Kernel-unique identity for a process, including an unreaped zombie.
	/// `proc_uniqidentifierinfo` is 56 bytes; its unique ID follows the
	/// 16-byte executable UUID (XNU's proc_info_private.h ABI).
	pub fn unique_id(pid: i32) -> Option<u64> {
		let mut info = [0u64; 7];
		// SAFETY: info is a 56-byte aligned writable buffer for this flavor.
		let actual = unsafe {
			libc::proc_pidinfo(
				pid,
				PROC_PIDUNIQIDENTIFIERINFO,
				1,
				info.as_mut_ptr().cast(),
				size_of::<[u64; 7]>() as i32,
			)
		};
		(actual >= size_of::<[u64; 7]>() as i32).then_some(info[2])
	}

	/// The kernel's BSD record for a live `pid`. Its start time identifies the
	/// process across pid reuse. Shell process handles consider zombies exited.
	pub fn bsdinfo(pid: i32) -> Option<libc::proc_bsdinfo> {
		bsdinfo_with_zombies(pid, false)
	}

	/// BSD info for snapshots, including children awaiting reaping.
	pub fn bsdinfo_including_zombies(pid: i32) -> Option<libc::proc_bsdinfo> {
		bsdinfo_with_zombies(pid, true)
	}

	fn bsdinfo_with_zombies(pid: i32, include_zombies: bool) -> Option<libc::proc_bsdinfo> {
		if pid <= 0 {
			return None;
		}
		// SAFETY: proc_bsdinfo is a C integer record valid when zeroed.
		let mut info = unsafe { std::mem::zeroed::<libc::proc_bsdinfo>() };
		// SAFETY: info is writable for the exact supplied size.
		let actual = unsafe {
			libc::proc_pidinfo(
				pid,
				libc::PROC_PIDTBSDINFO,
				u64::from(include_zombies),
				(&raw mut info).cast(),
				size_of::<libc::proc_bsdinfo>() as i32,
			)
		};
		(actual >= size_of::<libc::proc_bsdinfo>() as i32).then_some(info)
	}

	/// Darwin's 64-bit `struct kinfo_proc` (arm64 and x86_64) as raw bytes;
	/// only fields at the `KP_*` offsets are read. sysctl requires room for
	/// the full record.
	#[repr(C, align(8))]
	struct KinfoProc([u8; 648]);
	/// Offset of `kp_proc.p_un.__p_starttime` (a `timeval`).
	const KP_STARTTIME: usize = 0;
	/// Offset of `kp_proc.p_sigignore` (a `sigset_t`).
	const KP_SIGIGNORE: usize = 232;

	/// `pid`'s `kinfo_proc` from `sysctl(KERN_PROC_PID)`, readable for any
	/// user's process.
	fn kinfo_proc(pid: i32) -> Option<KinfoProc> {
		let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
		let mut info = KinfoProc([0; 648]);
		let mut size = size_of::<KinfoProc>();
		// SAFETY: info is writable for the exact capacity supplied in size.
		let status = unsafe {
			libc::sysctl(
				mib.as_mut_ptr(),
				4,
				(&raw mut info).cast(),
				&raw mut size,
				ptr::null_mut(),
				0,
			)
		};
		(status == 0 && size == size_of::<KinfoProc>()).then_some(info)
	}

	/// BSD `ps` reads this record to get start times even when libproc denies
	/// full BSD info for another user's process.
	pub(super) fn bsd_start_time(pid: i32) -> Option<(u64, u64)> {
		let info = kinfo_proc(pid)?;
		// SAFETY: the record holds a timeval at this offset; the read does not
		// rely on the byte array's alignment.
		let start = unsafe {
			ptr::read_unaligned(info.0[KP_STARTTIME..].as_ptr().cast::<libc::timeval>())
		};
		Some((u64::try_from(start.tv_sec).ok()?, u64::try_from(start.tv_usec).ok()?))
	}

	/// Whether `pid` ignores `SIGHUP` (`kp_proc.p_sigignore`), as `nohup`
	/// leaves it; `None` when the process is gone.
	pub fn ignores_hangup(pid: i32) -> Option<bool> {
		let info = kinfo_proc(pid)?;
		let mask: [u8; 4] = info.0[KP_SIGIGNORE..KP_SIGIGNORE + 4].try_into().ok()?;
		Some(u32::from_ne_bytes(mask) & (1 << (libc::SIGHUP - 1)) != 0)
	}

	/// The regular file descriptor `fd` of `pid` is open on, by path
	/// (`proc_pidfdinfo(PROC_PIDFDVNODEPATHINFO)`); `None` when it is not a
	/// regular file, was deleted, or is unreadable.
	pub fn output_file(pid: i32, fd: i32) -> Option<std::path::PathBuf> {
		use std::os::unix::ffi::OsStrExt;

		/// `struct proc_fileinfo` (`<sys/proc_info.h>`).
		#[repr(C)]
		#[allow(dead_code, reason = "C layout; only the vnode record after it is read")]
		struct ProcFileInfo {
			openflags:  u32,
			status:     u32,
			offset:     i64,
			kind:       i32,
			guardflags: u32,
		}
		/// `struct vnode_fdinfowithpath` (`<sys/proc_info.h>`).
		#[repr(C)]
		#[allow(dead_code, reason = "C layout; only the vnode record is read")]
		struct VnodeFdInfoWithPath {
			pfi:  ProcFileInfo,
			pvip: libc::vnode_info_path,
		}
		const _: () = assert!(size_of::<VnodeFdInfoWithPath>() == 1200);
		const PROC_PIDFDVNODEPATHINFO: libc::c_int = 2;

		let mut info = MaybeUninit::<VnodeFdInfoWithPath>::zeroed();
		let size = size_of::<VnodeFdInfoWithPath>() as i32;
		// SAFETY: info is writable for the exact supplied size; a descriptor
		// that is not a vnode (pipe, socket) fails the call.
		let got = unsafe {
			libc::proc_pidfdinfo(pid, fd, PROC_PIDFDVNODEPATHINFO, info.as_mut_ptr().cast(), size)
		};
		if got < size {
			return None;
		}
		// SAFETY: the record is plain C integers, zero-initialised and filled.
		let info = unsafe { info.assume_init() };
		let stat = &info.pvip.vip_vi.vi_stat;
		if stat.vst_mode & libc::S_IFMT != libc::S_IFREG || stat.vst_nlink == 0 {
			return None;
		}
		let path = info.pvip.vip_path.as_flattened();
		// SAFETY: `c_char` and `u8` have the same size and alignment.
		let path: &[u8] = unsafe { std::slice::from_raw_parts(path.as_ptr().cast(), path.len()) };
		let path = std::ffi::CStr::from_bytes_until_nul(path).ok()?.to_bytes();
		(!path.is_empty()).then(|| std::ffi::OsStr::from_bytes(path).into())
	}

	/// The executable path libproc reports for `pid`, read into `buffer`.
	pub fn executable_path(pid: i32, buffer: &mut [u8; PATH_CAPACITY]) -> Option<&[u8]> {
		// SAFETY: buffer is writable for its length; libproc writes a path no
		// longer than that and returns the byte count.
		let len = unsafe { proc_pidpath(pid, buffer.as_mut_ptr().cast(), PATH_CAPACITY as u32) };
		let path = buffer.get(..usize::try_from(len).ok().filter(|len| *len > 0)?)?;
		path.split(|byte| *byte == 0).next()
	}

	/// The argument vector of `pid` from `KERN_PROCARGS2`; empty when unreadable.
	pub fn args(pid: i32) -> Vec<String> {
		procargs2(pid).map_or_else(Vec::new, |buffer| super::parse_procargs2(&buffer))
	}

	/// The value of `name` in the environment `pid` was exec'd with (from
	/// `KERN_PROCARGS2`); `None` when unset or unreadable (another user's
	/// process, a zombie). The kernel withholds the environment of Apple
	/// platform binaries (`/bin/sh`, `/bin/sleep`, …) even from the same user,
	/// so those never have one.
	pub fn env_value(pid: i32, name: &[u8]) -> Option<Vec<u8>> {
		let buffer = procargs2(pid)?;
		super::env_var_value(super::procargs2_env(&buffer), name).map(<[u8]>::to_vec)
	}

	/// `pid`'s `KERN_PROCARGS2` buffer: argc, exec path, argv, environment.
	fn procargs2(pid: i32) -> Option<Vec<u8>> {
		let mut mib = [libc::CTL_KERN, KERN_PROCARGS2, pid];
		let mut size = 0usize;
		// SAFETY: a null old-value buffer is the sysctl sizing form.
		if unsafe {
			libc::sysctl(mib.as_mut_ptr(), 3, ptr::null_mut(), &raw mut size, ptr::null_mut(), 0)
		} != 0 || size <= size_of::<libc::c_int>()
		{
			return None;
		}
		let mut buffer = vec![0u8; size];
		// SAFETY: buffer is writable for size bytes.
		if unsafe {
			libc::sysctl(
				mib.as_mut_ptr(),
				3,
				buffer.as_mut_ptr().cast(),
				&raw mut size,
				ptr::null_mut(),
				0,
			)
		} != 0
		{
			return None;
		}
		buffer.truncate(size);
		Some(buffer)
	}
}

#[cfg(target_os = "macos")]
mod proc_snapshot {
	use std::{
		collections::HashMap,
		ffi::CStr,
		path::Path,
		sync::LazyLock,
		time::{Duration, SystemTime, UNIX_EPOCH},
	};

	use super::{CpuTimes, ProcessStatus, ThreadInfo, sys};

	#[allow(deprecated)]
	static TIMEBASE: LazyLock<Option<(u32, u32)>> = LazyLock::new(|| {
		let mut info = libc::mach_timebase_info_data_t { numer: 0, denom: 0 };
		// SAFETY: info points to a writable Mach timebase record.
		let status = unsafe { libc::mach_timebase_info(&raw mut info) };
		(status == libc::KERN_SUCCESS && info.numer != 0 && info.denom != 0)
			.then_some((info.numer, info.denom))
	});

	/// `proc_pidinfo` flavor listing a task's thread handles; absent from `libc`.
	const PROC_PIDLISTTHREADS: libc::c_int = 6;

	#[derive(Clone)]
	pub struct ProcInfo {
		pid:      i32,
		info:     libc::proc_bsdinfo,
		// Pin short records with the unique process ID; zero means the ID was
		// unavailable (display only).
		short_id: Option<u64>,
		task:     Option<libc::proc_taskinfo>,
		args:     Vec<String>,
	}

	#[allow(
		clippy::unnecessary_wraps,
		reason = "Option returns match the cross-platform ProcInfo contract"
	)]
	impl ProcInfo {
		pub fn all() -> Vec<Self> {
			sys::pids().into_iter().filter_map(Self::from_pid).collect()
		}

		fn from_pid(pid: i32) -> Option<Self> {
			if let Some(info) = sys::bsdinfo_including_zombies(pid) {
				return Some(Self {
					pid,
					info,
					short_id: None,
					task: read_taskinfo(pid),
					args: sys::args(pid),
				});
			}
			// Short BSD info exposes the owner and state of other users'
			// processes; sysctl fills in the missing start time. Bracket both
			// reads with unique IDs so a recycled PID cannot mix records.
			let before = sys::unique_id(pid);
			let short = sys::short_bsdinfo(pid)?;
			let start = before.and_then(|_| sys::bsd_start_time(pid));
			let short_id = before.filter(|id| sys::unique_id(pid) == Some(*id));
			let mut info = bsdinfo_from_short(&short);
			if short_id.is_some()
				&& let Some((seconds, micros)) = start
			{
				info.pbi_start_tvsec = seconds;
				info.pbi_start_tvusec = micros;
			}
			Some(Self {
				pid,
				info,
				short_id: Some(short_id.unwrap_or(0)),
				task: None,
				args: Vec::new(),
			})
		}

		fn live_info(&self) -> Option<libc::proc_bsdinfo> {
			if let Some(id) = self.short_id {
				let short = sys::short_bsdinfo(self.pid())?;
				return (id != 0 && sys::unique_id(self.pid()) == Some(id))
					.then(|| bsdinfo_from_short(&short));
			}
			let info = sys::bsdinfo_including_zombies(self.pid())?;
			(info.pbi_start_tvsec == self.info.pbi_start_tvsec
				&& info.pbi_start_tvusec == self.info.pbi_start_tvusec)
				.then_some(info)
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		pub fn ppid(&self) -> Option<i32> {
			i32::try_from(self.info.pbi_ppid).ok()
		}

		pub fn args(&self) -> Vec<String> {
			self.args.clone()
		}

		pub fn group_id(&self) -> Option<i32> {
			i32::try_from(self.info.pbi_pgid).ok()
		}

		pub fn session_id(&self) -> Option<i32> {
			// SAFETY: getsid takes only a scalar process id.
			let sid = unsafe { libc::getsid(self.pid()) };
			(sid >= 0).then_some(sid)
		}

		pub const fn real_user_id(&self) -> Option<u32> {
			Some(self.info.pbi_ruid)
		}

		pub const fn effective_user_id(&self) -> Option<u32> {
			Some(self.info.pbi_uid)
		}

		pub const fn real_group_id(&self) -> Option<u32> {
			Some(self.info.pbi_rgid)
		}

		pub fn terminal_id(&self) -> Option<u64> {
			(self.short_id.is_none() && !matches!(self.info.e_tdev, 0 | u32::MAX))
				.then_some(self.info.e_tdev as u64)
		}

		pub fn terminal_group_id(&self) -> Option<i32> {
			if self.short_id.is_some() {
				return None;
			}
			i32::try_from(self.info.e_tpgid)
				.ok()
				.filter(|tpgid| *tpgid > 0)
		}

		pub const fn effective_group_id(&self) -> Option<u32> {
			Some(self.info.pbi_gid)
		}

		pub fn priority(&self) -> Option<i32> {
			Some(self.task.as_ref()?.pti_priority)
		}

		pub const fn flags(&self) -> Option<u64> {
			Some(self.info.pbi_flags as u64)
		}

		pub fn minor_faults(&self) -> Option<u64> {
			u64::try_from(self.task.as_ref()?.pti_faults).ok()
		}

		pub fn major_faults(&self) -> Option<u64> {
			u64::try_from(self.task.as_ref()?.pti_pageins).ok()
		}

		#[allow(clippy::unused_self, reason = "matches the cross-platform ProcInfo contract")]
		pub const fn wchan(&self) -> Option<String> {
			None
		}

		/// Apple `ps` state letter.
		///
		/// XNU leaves almost every live process in `SRUN`, so such a process
		/// takes the letter of its most active thread, as Apple `ps` does; `?`
		/// when its threads are unreadable (another user's process, without
		/// root).
		pub fn state(&self) -> char {
			match self.info.pbi_status {
				1 => 'I',
				2 => process_threads(self)
					.iter()
					.map(|thread| thread.state)
					.min_by_key(|&state| MACH_STATE_ORDER.find(state).unwrap_or(usize::MAX))
					.unwrap_or('?'),
				3 => 'S',
				4 => 'T',
				5 => 'Z',
				_ => '?',
			}
		}

		/// Whether this is an exited process its parent has not reaped yet
		/// (`SZOMB`), read from the snapshot alone.
		pub const fn is_zombie(&self) -> bool {
			self.info.pbi_status == 5
		}

		pub const fn start_time(&self) -> u64 {
			if self.info.pbi_start_tvsec == 0 {
				// Without a comparable timestamp, do not treat this process
				// as an older parent.
				return u64::MAX;
			}
			self
				.info
				.pbi_start_tvsec
				.saturating_mul(1_000_000)
				.saturating_add(self.info.pbi_start_tvusec)
		}

		pub fn started_at(&self) -> Option<SystemTime> {
			if self.info.pbi_start_tvsec == 0 {
				return None;
			}
			UNIX_EPOCH.checked_add(
				Duration::from_secs(self.info.pbi_start_tvsec)
					+ Duration::from_micros(self.info.pbi_start_tvusec),
			)
		}

		pub fn age(&self) -> Option<Duration> {
			SystemTime::now().duration_since(self.started_at()?).ok()
		}

		pub fn match_name(&self) -> String {
			self
				.args
				.first()
				.and_then(|arg| Path::new(arg).file_name())
				.map(|name| name.to_string_lossy().into_owned())
				.filter(|name| !name.is_empty())
				.unwrap_or_else(|| self.command_name())
		}

		pub fn command_name(&self) -> String {
			// SAFETY: pbi_comm is a kernel-filled fixed buffer with NUL termination.
			unsafe { CStr::from_ptr(self.info.pbi_comm.as_ptr()) }
				.to_string_lossy()
				.into_owned()
		}

		pub fn status(&self) -> ProcessStatus {
			match self.live_info() {
				Some(info) if info.pbi_status != 5 => ProcessStatus::Running,
				_ => ProcessStatus::Exited,
			}
		}

		pub fn signal(&self, signal: i32, _queue: Option<i32>) -> bool {
			if self.live_info().is_none() {
				return false;
			}
			// SAFETY: identity was rechecked immediately before the scalar kill call.
			unsafe { libc::kill(self.pid(), signal) == 0 }
		}

		pub fn cpu_times(&self) -> Option<CpuTimes> {
			let task = self.task.as_ref()?;
			let (numer, denom) = (*TIMEBASE)?;
			// PROC_PIDTASKINFO CPU counters are Mach absolute-time ticks, not nanoseconds.
			let duration = |ticks: u64| {
				let nanos = u128::from(ticks) * u128::from(numer) / u128::from(denom);
				Some(Duration::new(
					u64::try_from(nanos / 1_000_000_000).ok()?,
					(nanos % 1_000_000_000) as u32,
				))
			};
			Some(CpuTimes {
				user:   duration(task.pti_total_user)?,
				system: duration(task.pti_total_system)?,
			})
		}

		pub fn resident_bytes(&self) -> Option<u64> {
			Some(self.task.as_ref()?.pti_resident_size)
		}

		pub fn virtual_bytes(&self) -> Option<u64> {
			Some(self.task.as_ref()?.pti_virtual_size)
		}

		pub fn thread_count(&self) -> Option<u32> {
			u32::try_from(self.task.as_ref()?.pti_threadnum).ok()
		}

		pub const fn nice(&self) -> Option<i32> {
			if self.short_id.is_some() {
				return None;
			}
			Some(self.info.pbi_nice)
		}
	}

	/// Convert the fields actually present in the unrestricted short BSD
	/// record; unavailable fields stay unset, not invented from pid 0.
	fn bsdinfo_from_short(short: &libc::proc_bsdshortinfo) -> libc::proc_bsdinfo {
		// SAFETY: proc_bsdinfo consists of C integer fields and fixed arrays.
		let mut info = unsafe { std::mem::zeroed::<libc::proc_bsdinfo>() };
		info.pbi_pid = short.pbsi_pid;
		info.pbi_ppid = short.pbsi_ppid;
		info.pbi_pgid = short.pbsi_pgid;
		info.pbi_status = short.pbsi_status;
		info.pbi_comm = short.pbsi_comm;
		info.pbi_flags = short.pbsi_flags;
		info.pbi_uid = short.pbsi_uid;
		info.pbi_gid = short.pbsi_gid;
		info.pbi_ruid = short.pbsi_ruid;
		info.pbi_rgid = short.pbsi_rgid;
		info.pbi_svuid = short.pbsi_svuid;
		info.pbi_svgid = short.pbsi_svgid;
		info
	}

	/// Lists every thread of each process in the kernel's creation order.
	///
	/// Processes whose threads are unreadable (another user's, without root)
	/// map to an empty list.
	pub fn threads_by_pid(processes: &[ProcInfo]) -> HashMap<i32, Vec<ThreadInfo>> {
		processes
			.iter()
			.map(|process| (process.pid, process_threads(process)))
			.collect()
	}

	fn process_threads(process: &ProcInfo) -> Vec<ThreadInfo> {
		let mut capacity = process
			.thread_count()
			.map_or(64, |count| count as usize + 8);
		loop {
			let mut handles = vec![0u64; capacity];
			// SAFETY: handles is writable for the supplied byte size.
			let bytes = unsafe {
				libc::proc_pidinfo(
					process.pid,
					PROC_PIDLISTTHREADS,
					0,
					handles.as_mut_ptr().cast(),
					(capacity * size_of::<u64>()) as i32,
				)
			};
			if bytes <= 0 {
				return Vec::new();
			}
			let listed = bytes as usize / size_of::<u64>();
			// A full buffer may have cut the list short; threads were spawned since
			// the task snapshot.
			if listed == capacity {
				capacity *= 2;
				continue;
			}
			handles.truncate(listed);
			return handles
				.into_iter()
				.filter_map(|handle| read_threadinfo(process.pid, handle))
				.map(|info| thread_info(&info))
				.collect();
		}
	}

	fn read_threadinfo(pid: i32, handle: u64) -> Option<libc::proc_threadinfo> {
		// SAFETY: proc_threadinfo is a C record of integers and a char array,
		// valid when zeroed.
		let mut info = unsafe { std::mem::zeroed::<libc::proc_threadinfo>() };
		// SAFETY: info is writable for the exact supplied size.
		let actual = unsafe {
			libc::proc_pidinfo(
				pid,
				libc::PROC_PIDTHREADINFO,
				handle,
				(&raw mut info).cast(),
				size_of::<libc::proc_threadinfo>() as i32,
			)
		};
		(actual >= size_of::<libc::proc_threadinfo>() as i32).then_some(info)
	}

	/// Thread state letters from most to least active: Apple `ps`'s
	/// `mach_state_order`, which picks a process's letter from its threads.
	const MACH_STATE_ORDER: &str = "RUSITH";

	/// Mirrors Apple `ps`: `mach_state_order` for the state letter, and the
	/// current priority for timesharing threads but the base priority for
	/// fixed-priority ones.
	fn thread_info(info: &libc::proc_threadinfo) -> ThreadInfo {
		const TH_USAGE_SCALE: f64 = 1000.0;
		// <mach/policy.h>; absent from `libc`.
		const POLICY_TIMESHARE: i32 = 1;
		const POLICY_RR: i32 = 2;
		const POLICY_FIFO: i32 = 4;
		let state = match info.pth_run_state {
			1 => 'R',
			2 => 'T',
			3 if info.pth_sleep_time > 20 => 'I',
			3 => 'S',
			4 => 'U',
			5 => 'H',
			_ => '?',
		};
		let (priority, policy) = match info.pth_policy {
			POLICY_TIMESHARE => (info.pth_curpri, Some('T')),
			POLICY_RR => (info.pth_priority, Some('R')),
			POLICY_FIFO => (info.pth_priority, Some('F')),
			_ => (info.pth_curpri, None),
		};
		ThreadInfo {
			state,
			priority: Some(priority),
			policy,
			user_time: Some(Duration::from_nanos(info.pth_user_time)),
			system_time: Some(Duration::from_nanos(info.pth_system_time)),
			cpu_percent: Some(f64::from(info.pth_cpu_usage) * 100.0 / TH_USAGE_SCALE),
		}
	}

	fn read_taskinfo(pid: i32) -> Option<libc::proc_taskinfo> {
		// SAFETY: proc_taskinfo is a C integer record valid when zeroed.
		let mut info = unsafe { std::mem::zeroed::<libc::proc_taskinfo>() };
		// SAFETY: info is writable for the exact supplied size.
		let actual = unsafe {
			libc::proc_pidinfo(
				pid,
				libc::PROC_PIDTASKINFO,
				0,
				(&raw mut info).cast(),
				size_of::<libc::proc_taskinfo>() as i32,
			)
		};
		(actual >= size_of::<libc::proc_taskinfo>() as i32).then_some(info)
	}

	#[cfg(test)]
	mod tests {
		use std::time::{Duration, Instant};

		use super::{CpuTimes, ProcInfo};

		fn process_cpu() -> Duration {
			ProcInfo::from_pid(std::process::id() as i32)
				.and_then(|process| process.cpu_times())
				.map(CpuTimes::total)
				.expect("process CPU time")
		}

		fn usage_cpu() -> Duration {
			// SAFETY: rusage is an integer record that may be zero-initialized.
			let mut usage = unsafe { std::mem::zeroed::<libc::rusage>() };
			// SAFETY: usage is a valid writable rusage record.
			assert_eq!(unsafe { libc::getrusage(libc::RUSAGE_SELF, &raw mut usage) }, 0);
			let micros = (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) as u64 * 1_000_000
				+ (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) as u64;
			Duration::from_micros(micros)
		}

		#[test]
		fn process_cpu_time_matches_system_usage_after_work() {
			let before = process_cpu();
			let usage_before = usage_cpu();
			let start = Instant::now();
			while start.elapsed() < Duration::from_millis(150) {
				std::hint::spin_loop();
			}
			let usage_delta = usage_cpu() - usage_before;
			let delta = process_cpu() - before;
			assert!(usage_delta > Duration::from_millis(20), "insufficient CPU time: {usage_delta:?}");
			assert!(
				delta.abs_diff(usage_delta) < Duration::from_millis(40).max(usage_delta / 4),
				"process CPU time {delta:?} differs from getrusage {usage_delta:?}"
			);
		}
	}
}

/// Windows process primitives: Toolhelp snapshots and process handles.
#[cfg(target_os = "windows")]
pub mod sys {
	use std::{
		ffi::c_void,
		os::windows::io::{AsRawHandle, HandleOrInvalid, HandleOrNull, OwnedHandle, RawHandle},
		sync::Arc,
	};

	/// Process access right needed by [`terminate`].
	pub const PROCESS_TERMINATE: u32 = 0x0001;
	/// Process access right for [`process_times`], [`image_path`],
	/// [`parent_pid`] and [`command_line`].
	pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
	/// Access right to wait on a process handle ([`has_exited`], [`exited`]).
	pub const SYNCHRONIZE: u32 = 0x0010_0000;
	const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
	const WAIT_OBJECT_0: u32 = 0;
	const INFINITE: u32 = u32::MAX;
	const WT_EXECUTEONLYONCE: u32 = 0x0000_0008;
	const PROCESS_BASIC_INFORMATION: u32 = 0;
	const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;

	/// One `PROCESSENTRY32W` of a Toolhelp process snapshot.
	#[repr(C)]
	#[derive(Clone, Copy)]
	pub struct ProcessEntry {
		size:              u32,
		usage:             u32,
		/// The process id.
		pub pid:           u32,
		default_heap:      usize,
		module_id:         u32,
		/// Number of threads in the process when the snapshot was taken.
		pub threads:       u32,
		/// The parent pid recorded at creation. Windows never rewrites it, so
		/// once the parent exits it can name an unrelated process that reused
		/// the pid.
		pub ppid:          u32,
		/// Base scheduling priority of the process's threads.
		pub base_priority: i32,
		flags:             u32,
		exe:               [u16; 260],
	}

	impl ProcessEntry {
		/// The executable's file name.
		pub fn exe_name(&self) -> String {
			let end = self
				.exe
				.iter()
				.position(|unit| *unit == 0)
				.unwrap_or(self.exe.len());
			String::from_utf16_lossy(&self.exe[..end])
		}
	}

	#[repr(C)]
	#[derive(Clone, Copy, Default)]
	pub(crate) struct FileTime {
		low:  u32,
		high: u32,
	}

	impl FileTime {
		/// 100 ns ticks since 1601.
		pub(crate) fn ticks(self) -> u64 {
			(u64::from(self.high) << 32) | u64::from(self.low)
		}
	}

	#[repr(C)]
	struct UnicodeString {
		length:         u16,
		maximum_length: u16,
		buffer:         *const u16,
	}

	#[repr(C)]
	struct ProcessBasicInformation {
		exit_status: i32,
		peb_base_address: usize,
		affinity_mask: usize,
		base_priority: i32,
		unique_process_id: usize,
		inherited_from_unique_process_id: usize,
	}

	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> RawHandle;
		fn Process32FirstW(snapshot: RawHandle, entry: *mut ProcessEntry) -> i32;
		fn Process32NextW(snapshot: RawHandle, entry: *mut ProcessEntry) -> i32;
		fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
		fn TerminateProcess(handle: RawHandle, exit_code: u32) -> i32;
		fn WaitForSingleObject(handle: RawHandle, milliseconds: u32) -> u32;
		fn RegisterWaitForSingleObject(
			wait: *mut RawHandle,
			object: RawHandle,
			callback: unsafe extern "system" fn(context: *mut c_void, timed_out: u8),
			context: *const c_void,
			milliseconds: u32,
			flags: u32,
		) -> i32;
		fn UnregisterWaitEx(wait: RawHandle, completion_event: RawHandle) -> i32;
		fn GetProcessTimes(
			handle: RawHandle,
			creation: *mut FileTime,
			exit: *mut FileTime,
			kernel: *mut FileTime,
			user: *mut FileTime,
		) -> i32;
		fn QueryFullProcessImageNameW(
			handle: RawHandle,
			flags: u32,
			name: *mut u16,
			size: *mut u32,
		) -> i32;
		fn LocalFree(memory: *mut c_void) -> *mut c_void;
	}

	#[link(name = "ntdll")]
	unsafe extern "system" {
		fn NtQueryInformationProcess(
			handle: RawHandle,
			class: u32,
			information: *mut c_void,
			information_length: u32,
			return_length: *mut u32,
		) -> i32;
	}

	#[link(name = "shell32")]
	unsafe extern "system" {
		fn CommandLineToArgvW(command_line: *const u16, argc: *mut i32) -> *mut *mut u16;
	}

	/// A system-wide Toolhelp snapshot of the kinds in `flags`.
	pub(crate) fn toolhelp_snapshot(flags: u32) -> Option<OwnedHandle> {
		// SAFETY: CreateToolhelp32Snapshot takes scalars and returns a new owned
		// handle or INVALID_HANDLE_VALUE.
		let snapshot = unsafe { CreateToolhelp32Snapshot(flags, 0) };
		// SAFETY: a valid result is a fresh handle nothing else owns.
		OwnedHandle::try_from(unsafe { HandleOrInvalid::from_raw_handle(snapshot) }).ok()
	}

	/// Iterates one Toolhelp process snapshot.
	pub struct ProcessEntries {
		snapshot: Option<OwnedHandle>,
		entry:    ProcessEntry,
		started:  bool,
	}

	/// Every process, from one Toolhelp snapshot taken now.
	pub fn processes() -> ProcessEntries {
		// SAFETY: the all-zero record is valid; its ABI size is set below.
		let mut entry = unsafe { std::mem::zeroed::<ProcessEntry>() };
		entry.size = size_of::<ProcessEntry>() as u32;
		ProcessEntries { snapshot: toolhelp_snapshot(TH32CS_SNAPPROCESS), entry, started: false }
	}

	impl Iterator for ProcessEntries {
		type Item = ProcessEntry;

		fn next(&mut self) -> Option<ProcessEntry> {
			let snapshot = self.snapshot.as_ref()?.as_raw_handle();
			let entry = &raw mut self.entry;
			let step = if std::mem::replace(&mut self.started, true) {
				Process32NextW
			} else {
				Process32FirstW
			};
			// SAFETY: the snapshot is open and the entry carries its ABI size.
			let found = unsafe { step(snapshot, entry) };
			if found == 0 {
				self.snapshot = None;
				return None;
			}
			Some(self.entry)
		}
	}

	/// Opens `pid` with `access`. Windows does not reuse a pid while a handle
	/// to its process is open, so the handle pins whichever process held `pid`
	/// at the open; callers confirm which one through [`process_times`].
	pub fn open_process(pid: u32, access: u32) -> Option<OwnedHandle> {
		// SAFETY: OpenProcess takes scalars and returns a new owned handle or null.
		let handle = unsafe { OpenProcess(access, 0, pid) };
		// SAFETY: a non-null result is a fresh handle nothing else owns.
		OwnedHandle::try_from(unsafe { HandleOrNull::from_raw_handle(handle) }).ok()
	}

	/// `(creation, kernel, user)` FILETIME ticks. The creation time identifies
	/// the process across pid reuse.
	pub fn process_times(process: &OwnedHandle) -> Option<(u64, u64, u64)> {
		let mut creation = FileTime::default();
		let mut exit = FileTime::default();
		let mut kernel = FileTime::default();
		let mut user = FileTime::default();
		// SAFETY: all FILETIME output pointers are valid and writable.
		let ok = unsafe {
			GetProcessTimes(
				process.as_raw_handle(),
				&raw mut creation,
				&raw mut exit,
				&raw mut kernel,
				&raw mut user,
			)
		};
		(ok != 0).then(|| (creation.ticks(), kernel.ticks(), user.ticks()))
	}

	/// Whether the process has exited; needs `SYNCHRONIZE` access.
	///
	/// The handle is signalled exactly when the process exits. Exit codes
	/// cannot tell: a process that returned 259 (`STILL_ACTIVE`) looks alive.
	pub fn has_exited(process: &OwnedHandle) -> bool {
		// SAFETY: the handle is open; a zero timeout makes this a probe.
		unsafe { WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_OBJECT_0 }
	}

	/// Terminates the process with exit code 1; needs `PROCESS_TERMINATE`.
	pub fn terminate(process: &OwnedHandle) -> bool {
		// SAFETY: the handle is open; the exit code is passed by value.
		unsafe { TerminateProcess(process.as_raw_handle(), 1) != 0 }
	}

	/// Resolves once `process` exits; needs `SYNCHRONIZE` access.
	///
	/// A registered thread-pool wait wakes the task, so no thread is parked
	/// per waiter: a blocking wait would hold one of the runtime's few
	/// blocking-pool threads for as long as the process lives. Dropping the
	/// future unregisters the wait.
	pub async fn exited(process: Arc<OwnedHandle>) -> std::io::Result<()> {
		let wait = ExitWait::register(process)?;
		wait.notify.notified().await;
		Ok(())
	}

	/// A registered thread-pool wait that wakes `notify` when `process` is
	/// signalled. Dropping it unregisters the wait before releasing the
	/// reference the callback holds; `process` stays open until then.
	struct ExitWait {
		/// The wait handle as an integer, so the awaiting future stays `Send`.
		wait:    isize,
		notify:  Arc<tokio::sync::Notify>,
		process: Arc<OwnedHandle>,
	}

	impl ExitWait {
		fn register(process: Arc<OwnedHandle>) -> std::io::Result<Self> {
			let notify = Arc::new(tokio::sync::Notify::new());
			let context = Arc::into_raw(Arc::clone(&notify));
			let mut wait: RawHandle = std::ptr::null_mut();
			// SAFETY: `process` is a live handle the returned `ExitWait` keeps
			// open for as long as the wait is registered; `context` is a counted
			// `Notify` reference the callback borrows until `Drop` unregisters it.
			let registered = unsafe {
				RegisterWaitForSingleObject(
					&raw mut wait,
					process.as_raw_handle(),
					Self::signalled,
					context.cast(),
					INFINITE,
					WT_EXECUTEONLYONCE,
				)
			};
			if registered == 0 {
				let err = std::io::Error::last_os_error();
				// SAFETY: registration failed, so the callback never receives
				// `context`; this releases the reference made for it.
				drop(unsafe { Arc::from_raw(context) });
				return Err(err);
			}
			Ok(Self { wait: wait as isize, notify, process })
		}

		unsafe extern "system" fn signalled(context: *mut c_void, _timed_out: u8) {
			// SAFETY: `context` is the `Notify` reference `register` handed over;
			// it stays alive until `Drop` has unregistered this callback.
			unsafe { &*context.cast::<tokio::sync::Notify>() }.notify_one();
		}
	}

	impl Drop for ExitWait {
		fn drop(&mut self) {
			// `INVALID_HANDLE_VALUE`: block until a running callback returns.
			let wait_for_callbacks = -1isize as RawHandle;
			// SAFETY: `self.wait` is the registered wait. Blocking on a running
			// callback is brief (it only stores a permit), after which no
			// callback can start.
			let _ = unsafe { UnregisterWaitEx(self.wait as RawHandle, wait_for_callbacks) };
			// SAFETY: the callback can no longer run, so the reference created
			// for it in `register` is released exactly once.
			drop(unsafe { Arc::from_raw(Arc::as_ptr(&self.notify)) });
		}
	}

	/// The parent pid recorded at creation (see [`ProcessEntry::ppid`]).
	pub fn parent_pid(process: &OwnedHandle) -> Option<i32> {
		// SAFETY: the C record of integers is valid when zeroed.
		let mut info = unsafe { std::mem::zeroed::<ProcessBasicInformation>() };
		let mut returned = 0u32;
		// SAFETY: info is writable for exactly the supplied size.
		let status = unsafe {
			NtQueryInformationProcess(
				process.as_raw_handle(),
				PROCESS_BASIC_INFORMATION,
				(&raw mut info).cast(),
				size_of::<ProcessBasicInformation>() as u32,
				&raw mut returned,
			)
		};
		if status != 0 {
			return None;
		}
		i32::try_from(info.inherited_from_unique_process_id)
			.ok()
			.filter(|pid| *pid > 0)
	}

	/// The process's command line, one kernel query on any handle with
	/// `PROCESS_QUERY_LIMITED_INFORMATION`; `None` when unreadable or empty.
	pub fn command_line(process: &OwnedHandle) -> Option<String> {
		let handle = process.as_raw_handle();
		let mut bytes = 0u32;
		// SAFETY: a null sizing query writes only the required byte count.
		unsafe {
			NtQueryInformationProcess(
				handle,
				PROCESS_COMMAND_LINE_INFORMATION,
				std::ptr::null_mut(),
				0,
				&raw mut bytes,
			);
		}
		if bytes < size_of::<UnicodeString>() as u32 {
			return None;
		}
		let words = (bytes as usize).div_ceil(size_of::<usize>());
		let mut storage = vec![0usize; words];
		// SAFETY: storage is aligned and writable for at least `bytes` bytes.
		let status = unsafe {
			NtQueryInformationProcess(
				handle,
				PROCESS_COMMAND_LINE_INFORMATION,
				storage.as_mut_ptr().cast(),
				bytes,
				&raw mut bytes,
			)
		};
		if status < 0 {
			return None;
		}
		// SAFETY: a successful query initializes a UnicodeString at the buffer head.
		let command = unsafe { &*storage.as_ptr().cast::<UnicodeString>() };
		let length = usize::from(command.length);
		if length == 0 || !length.is_multiple_of(size_of::<u16>()) {
			return None;
		}
		let base = storage.as_ptr().addr();
		let end = base.checked_add(storage.len().checked_mul(size_of::<usize>())?)?;
		let command_start = command.buffer.addr();
		let command_end = command_start.checked_add(length)?;
		if command_start < base || command_end > end {
			return None;
		}
		// SAFETY: the validated range is aligned for UTF-16 within the query buffer.
		let units = unsafe { std::slice::from_raw_parts(command.buffer, length / size_of::<u16>()) };
		Some(String::from_utf16_lossy(units)).filter(|command| !command.is_empty())
	}

	/// Splits a command line into arguments the way the C runtime does.
	pub fn split_command_line(command_line: &str) -> Vec<String> {
		let wide: Vec<u16> = command_line.encode_utf16().chain([0]).collect();
		let mut argc = 0i32;
		// SAFETY: wide is NUL-terminated and alive for the call; argc is a valid
		// out-parameter. The returned block is released with LocalFree below.
		let argv = unsafe { CommandLineToArgvW(wide.as_ptr(), &raw mut argc) };
		if argv.is_null() {
			return Vec::new();
		}
		// SAFETY: CommandLineToArgvW returned `argc` argument pointers, valid
		// until LocalFree.
		let pointers = unsafe { std::slice::from_raw_parts(argv, usize::try_from(argc).unwrap_or(0)) };
		let args = pointers
			.iter()
			.filter(|arg| !arg.is_null())
			.map(|&arg| {
				let mut len = 0usize;
				// SAFETY: each argument is NUL-terminated inside the argv block.
				while unsafe { *arg.add(len) } != 0 {
					len += 1;
				}
				// SAFETY: the `len` units before the terminator are readable.
				String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(arg, len) })
			})
			.collect();
		// SAFETY: argv is the unfreed CommandLineToArgvW block; nothing points
		// into it any more.
		unsafe { LocalFree(argv.cast()) };
		args
	}

	/// The full Win32 path of the process's executable, read into `buffer`;
	/// needs `PROCESS_QUERY_LIMITED_INFORMATION`.
	pub fn image_path<'a>(process: &OwnedHandle, buffer: &'a mut [u16]) -> Option<&'a [u16]> {
		let mut size = u32::try_from(buffer.len()).unwrap_or(u32::MAX);
		// SAFETY: buffer is writable for `size` UTF-16 units; size is in/out.
		let ok = unsafe {
			QueryFullProcessImageNameW(process.as_raw_handle(), 0, buffer.as_mut_ptr(), &raw mut size)
		};
		(ok != 0).then(|| &buffer[..size as usize])
	}
}

#[cfg(target_os = "windows")]
mod proc_snapshot {
	use std::{
		collections::HashMap,
		os::windows::io::{AsRawHandle, HandleOrNull, OwnedHandle, RawHandle},
		sync::Arc,
		time::Duration,
	};

	use super::{
		CpuTimes, ProcessStatus, ThreadInfo,
		sys::{self, FileTime, ProcessEntry},
	};

	const TH32CS_SNAPTHREAD: u32 = 0x0000_0004;
	const THREAD_QUERY_LIMITED_INFORMATION: u32 = 0x0800;

	#[repr(C)]
	struct ThreadEntry32 {
		size:           u32,
		usage:          u32,
		tid:            u32,
		owner_pid:      u32,
		base_priority:  i32,
		delta_priority: i32,
		flags:          u32,
	}

	#[repr(C)]
	struct ProcessMemoryCounters {
		cb: u32,
		page_fault_count: u32,
		peak_working_set_size: usize,
		working_set_size: usize,
		quota_peak_paged_pool_usage: usize,
		quota_paged_pool_usage: usize,
		quota_peak_non_paged_pool_usage: usize,
		quota_non_paged_pool_usage: usize,
		pagefile_usage: usize,
		peak_pagefile_usage: usize,
	}

	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn Thread32First(snapshot: RawHandle, entry: *mut ThreadEntry32) -> i32;
		fn Thread32Next(snapshot: RawHandle, entry: *mut ThreadEntry32) -> i32;
		fn OpenThread(access: u32, inherit: i32, tid: u32) -> RawHandle;
		fn GetThreadTimes(
			handle: RawHandle,
			creation: *mut FileTime,
			exit: *mut FileTime,
			kernel: *mut FileTime,
			user: *mut FileTime,
		) -> i32;
		fn GetSystemTimeAsFileTime(time: *mut FileTime);
		fn K32GetProcessMemoryInfo(
			handle: RawHandle,
			counters: *mut ProcessMemoryCounters,
			size: u32,
		) -> i32;
	}

	#[derive(Clone)]
	pub struct ProcInfo {
		pid:           i32,
		handle:        Arc<OwnedHandle>,
		ppid:          i32,
		threads:       u32,
		base_priority: i32,
		name:          String,
		command_line:  String,
		creation:      u64,
	}

	#[allow(
		clippy::unnecessary_wraps,
		reason = "Option returns match the cross-platform ProcInfo contract"
	)]
	impl ProcInfo {
		pub fn all() -> Vec<Self> {
			let mut handles = HashMap::new();
			for entry in sys::processes() {
				if let Some(identity) = open_process_identity(entry.pid) {
					handles.insert(entry.pid, identity);
				}
			}

			sys::processes()
				.filter_map(|entry| {
					let (handle, creation) = handles.remove(&entry.pid)?;
					Self::from_entry(&entry, handle, creation)
				})
				.collect()
		}

		fn from_entry(entry: &ProcessEntry, handle: Arc<OwnedHandle>, creation: u64) -> Option<Self> {
			let pid = i32::try_from(entry.pid).ok().filter(|pid| *pid > 0)?;
			// A PID reused after the handle was opened appears in the refreshed
			// snapshot, but the pinned predecessor is already signalled as exited.
			if sys::has_exited(&handle) {
				return None;
			}
			let name = entry.exe_name();
			let command_line = sys::command_line(&handle).unwrap_or_else(|| name.clone());
			Some(Self {
				pid,
				handle,
				ppid: i32::try_from(entry.ppid).unwrap_or(0),
				threads: entry.threads,
				base_priority: entry.base_priority,
				name,
				command_line,
				creation,
			})
		}

		pub fn pid(&self) -> i32 {
			self.pid
		}

		pub fn ppid(&self) -> Option<i32> {
			Some(self.ppid)
		}

		pub fn args(&self) -> Vec<String> {
			vec![self.command_line.clone()]
		}

		pub fn group_id(&self) -> Option<i32> {
			None
		}

		pub fn session_id(&self) -> Option<i32> {
			None
		}

		pub fn real_user_id(&self) -> Option<u32> {
			None
		}

		pub fn effective_user_id(&self) -> Option<u32> {
			None
		}

		pub fn real_group_id(&self) -> Option<u32> {
			None
		}

		pub fn terminal_id(&self) -> Option<u64> {
			None
		}

		pub fn terminal_group_id(&self) -> Option<i32> {
			None
		}

		pub fn effective_group_id(&self) -> Option<u32> {
			None
		}

		pub fn priority(&self) -> Option<i32> {
			None
		}

		pub fn flags(&self) -> Option<u64> {
			None
		}

		pub fn minor_faults(&self) -> Option<u64> {
			None
		}

		pub fn major_faults(&self) -> Option<u64> {
			None
		}

		pub fn wchan(&self) -> Option<String> {
			None
		}

		pub fn state(&self) -> char {
			if self.status() == ProcessStatus::Running {
				'R'
			} else {
				'?'
			}
		}

		/// Whether this is an exited process its parent has not reaped yet: never,
		/// since the snapshot reports no such state.
		pub const fn is_zombie(&self) -> bool {
			false
		}

		pub fn start_time(&self) -> u64 {
			self.creation
		}

		pub fn age(&self) -> Option<Duration> {
			Some(ticks_duration(now_ticks().saturating_sub(self.creation)))
		}

		pub fn match_name(&self) -> String {
			self.name.clone()
		}

		pub fn command_name(&self) -> String {
			self.name.clone()
		}

		pub fn status(&self) -> ProcessStatus {
			if sys::has_exited(&self.handle) {
				ProcessStatus::Exited
			} else {
				ProcessStatus::Running
			}
		}

		/// Resolves once this process exits. Waits on the handle the snapshot
		/// opened, so a process that later reuses the pid cannot stand in for it.
		pub async fn exited(&self) -> std::io::Result<()> {
			sys::exited(Arc::clone(&self.handle)).await
		}

		pub fn signal(&self, signal: i32, _queue: Option<i32>) -> bool {
			if signal == 0 {
				return self.status() == ProcessStatus::Running;
			}
			let Some(handle) = sys::open_process(
				self.pid as u32,
				sys::PROCESS_TERMINATE | sys::PROCESS_QUERY_LIMITED_INFORMATION,
			) else {
				return false;
			};
			sys::process_times(&handle).map(|times| times.0) == Some(self.creation)
				&& sys::terminate(&handle)
		}

		pub fn cpu_times(&self) -> Option<CpuTimes> {
			let (_, kernel, user) = sys::process_times(&self.handle)?;
			Some(CpuTimes { user: ticks_duration(user), system: ticks_duration(kernel) })
		}

		pub fn resident_bytes(&self) -> Option<u64> {
			Some(process_memory(&self.handle)?.working_set_size as u64)
		}

		pub fn virtual_bytes(&self) -> Option<u64> {
			None
		}

		pub fn thread_count(&self) -> Option<u32> {
			Some(self.threads)
		}

		pub fn nice(&self) -> Option<i32> {
			Some(self.base_priority)
		}
	}

	/// Lists every thread of each process from one system-wide Toolhelp
	/// snapshot. Windows exposes no run state or scheduling policy here, and
	/// times stay `None` for threads of protected processes.
	pub fn threads_by_pid(processes: &[ProcInfo]) -> HashMap<i32, Vec<ThreadInfo>> {
		let mut threads: HashMap<i32, Vec<ThreadInfo>> = processes
			.iter()
			.map(|process| (process.pid, Vec::new()))
			.collect();
		let Some(snapshot) = sys::toolhelp_snapshot(TH32CS_SNAPTHREAD) else {
			return threads;
		};
		let now = now_ticks();
		// SAFETY: the all-zero entry is initialized with its ABI size below.
		let mut entry = unsafe { std::mem::zeroed::<ThreadEntry32>() };
		entry.size = size_of::<ThreadEntry32>() as u32;
		// SAFETY: snapshot and entry are valid.
		let mut ok = unsafe { Thread32First(snapshot.as_raw_handle(), &raw mut entry) };
		while ok != 0 {
			if let Ok(pid) = i32::try_from(entry.owner_pid)
				&& let Some(list) = threads.get_mut(&pid)
			{
				let times = thread_times(entry.tid);
				list.push(ThreadInfo {
					state:       '?',
					priority:    Some(entry.base_priority),
					policy:      None,
					user_time:   times.map(|(_, _, user)| ticks_duration(user)),
					system_time: times.map(|(_, kernel, _)| ticks_duration(kernel)),
					cpu_percent: times.map(|(creation, kernel, user)| {
						let age = now.saturating_sub(creation);
						if age > 0 { 100.0 * kernel.saturating_add(user) as f64 / age as f64 } else { 0.0 }
					}),
				});
			}
			// SAFETY: snapshot and entry remain valid.
			ok = unsafe { Thread32Next(snapshot.as_raw_handle(), &raw mut entry) };
		}
		threads
	}

	/// `(creation, kernel, user)` FILETIME ticks of one thread.
	fn thread_times(tid: u32) -> Option<(u64, u64, u64)> {
		// SAFETY: OpenThread returns a new owned query handle or null.
		let handle = unsafe { OpenThread(THREAD_QUERY_LIMITED_INFORMATION, 0, tid) };
		// SAFETY: a non-null result is a fresh handle nothing else owns.
		let handle = OwnedHandle::try_from(unsafe { HandleOrNull::from_raw_handle(handle) }).ok()?;
		let mut creation = FileTime::default();
		let mut exit = FileTime::default();
		let mut kernel = FileTime::default();
		let mut user = FileTime::default();
		// SAFETY: all FILETIME output pointers are valid and writable.
		let ok = unsafe {
			GetThreadTimes(
				handle.as_raw_handle(),
				&raw mut creation,
				&raw mut exit,
				&raw mut kernel,
				&raw mut user,
			)
		};
		(ok != 0).then(|| (creation.ticks(), kernel.ticks(), user.ticks()))
	}

	fn open_process_identity(pid: u32) -> Option<(Arc<OwnedHandle>, u64)> {
		i32::try_from(pid).ok().filter(|pid| *pid > 0)?;
		let handle =
			sys::open_process(pid, sys::PROCESS_QUERY_LIMITED_INFORMATION | sys::SYNCHRONIZE)?;
		let creation = sys::process_times(&handle)?.0;
		Some((Arc::new(handle), creation))
	}

	/// Converts 100 ns FILETIME ticks.
	fn ticks_duration(ticks: u64) -> Duration {
		Duration::from_nanos(ticks.saturating_mul(100))
	}

	fn now_ticks() -> u64 {
		let mut now = FileTime::default();
		// SAFETY: now is writable for one FILETIME.
		unsafe { GetSystemTimeAsFileTime(&raw mut now) };
		now.ticks()
	}

	fn process_memory(process: &OwnedHandle) -> Option<ProcessMemoryCounters> {
		// SAFETY: the C record is valid when zeroed and cb is set before the call.
		let mut counters = unsafe { std::mem::zeroed::<ProcessMemoryCounters>() };
		counters.cb = size_of::<ProcessMemoryCounters>() as u32;
		// SAFETY: counters is writable for the supplied exact size.
		let ok = unsafe {
			K32GetProcessMemoryInfo(
				process.as_raw_handle(),
				&raw mut counters,
				size_of::<ProcessMemoryCounters>() as u32,
			)
		};
		(ok != 0).then_some(counters)
	}
}

#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "windows"))]
pub use proc_snapshot::{ProcInfo, threads_by_pid};

/// The processes a signal must never reach: this one and its ancestors.
///
/// Resolve once per command, then read the fields. Self-kill was always refused,
/// but an ancestor is a different process — and usually a different process group
/// and session — so nothing stopped `kill <terminal pid>` or `pkill <terminal>`
/// from taking down the terminal the whole session lives in, harness included.
/// Everything above us in the tree is load-bearing for our own existence.
///
/// Two properties are deliberate:
///
/// * **Resolved, not cached.** A parent that detaches us and then exits frees its
///   pid for the OS to recycle; a remembered chain would go on refusing that pid
///   and quietly protect whatever unrelated process inherited it. Each resolve
///   reflects the tree as it is now.
/// * **Inline, not hashed.** A parent chain is four or five numbers, so it lives
///   in stack-inline storage that callers scan directly. There is no per-target
///   query entry point here, because one invites re-resolving per target — which
///   is a full process-table walk each time.
///
/// Listing is unaffected: `pgrep` still reports ancestors and `ps` still shows
/// them. Only signalling consults this.
#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "windows"))]
pub struct HostProcesses {
	/// This process and its ancestors, nearest first.
	pub pids:  smallvec::SmallVec<[i32; 16]>,
	/// The process groups those processes belong to.
	pub pgids: smallvec::SmallVec<[i32; 16]>,
}

/// One process as the chain walk sees it.
///
/// Keeping the walk over this rather than over [`ProcInfo`] lets the recycling
/// cases — which are otherwise only reachable by winning a race against the OS —
/// be tested with a synthetic tree.
#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "windows"))]
#[derive(Clone, Copy)]
struct ChainNode {
	ppid:  Option<i32>,
	pgid:  Option<i32>,
	/// Platform start time. Monotonic on all three supported platforms, so a
	/// larger value means the process started later.
	start: u64,
}

#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "windows"))]
impl HostProcesses {
	/// Whether signalling `target` would reach this process or one of its
	/// ancestors.
	///
	/// `target` follows `kill(2)`: a positive value is a pid, `0` is the caller's
	/// own process group, `-1` is every process the caller may signal, and any
	/// other negative value is the process group `-target`. The caller's own
	/// group needs no special case — it is in [`Self::pgids`] by construction.
	///
	/// Reads the already-resolved chain, so a loop over operands walks the
	/// process table once, not once per operand.
	#[must_use]
	pub fn blocks(&self, target: i32) -> bool {
		if target == -1 || target == 0 {
			return true;
		}
		match target.checked_neg() {
			Some(pgid) if pgid > 0 => self.pgids.contains(&pgid),
			_ => self.pids.contains(&target),
		}
	}

	/// Walks the parent chain from the current process through `all`, a
	/// process-table snapshot the caller already holds (`pkill` snapshots the
	/// table to select its targets; this spares it a second).
	pub(crate) fn resolve_in(all: &[ProcInfo]) -> Self {
		let Ok(self_pid) = i32::try_from(std::process::id()) else {
			return Self { pids: smallvec::SmallVec::new(), pgids: smallvec::SmallVec::new() };
		};
		Self::walk(self_pid, |pid| {
			all
				.iter()
				.find(|process| process.pid() == pid)
				.map(|process| ChainNode {
					ppid:  process.ppid(),
					pgid:  process.group_id(),
					start: process.start_time(),
				})
		})
	}

	/// Walks from `self_pid` up through `lookup`, collecting the chain.
	///
	/// A recorded parent pid is followed only when the process holding it is both
	/// **present** and **no younger than its child**. Presence alone is not enough:
	/// an entry can name a parent that already exited, and once that number is
	/// recycled the replacement *is* present — protecting it would hand our
	/// immunity to an unrelated process. A real parent cannot have started after
	/// its child, so a later start time identifies the impostor. Equal start times
	/// are accepted, since a `fork` within one clock tick is indistinguishable at
	/// this resolution.
	fn walk(self_pid: i32, lookup: impl Fn(i32) -> Option<ChainNode>) -> Self {
		let mut pids = smallvec::SmallVec::new();
		let mut pgids = smallvec::SmallVec::new();

		// We always protect ourselves, whether or not the snapshot lists us.
		pids.push(self_pid);
		let mut node = lookup(self_pid);
		while let Some(current) = node {
			if let Some(pgid) = current.pgid
				&& !pgids.contains(&pgid)
			{
				pgids.push(pgid);
			}
			let Some(parent) = current.ppid else {
				break;
			};
			// pid 0 is not a signallable process on any supported platform, and a
			// repeat means the parent chain looped back on itself.
			if parent == 0 || pids.contains(&parent) {
				break;
			}
			let Some(found) = lookup(parent) else {
				break;
			};
			if found.start > current.start {
				break;
			}
			pids.push(parent);
			node = Some(found);
		}
		Self { pids, pgids }
	}
}

#[cfg(all(test, any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "windows")))]
mod tests {
	use super::{HostProcesses, ProcInfo};

	use super::{ChainNode, macos_pid_buffer_size, parse_procargs2, procargs2_env};

	#[test]
	fn macos_pid_buffer_size_preserves_count_and_checks_byte_capacity() {
		let count = 4097;
		let (capacity, bytes) = macos_pid_buffer_size(count).expect("valid PID count");
		assert!(capacity > usize::try_from(count).unwrap(), "leave room for new processes");
		assert_eq!(usize::try_from(bytes).unwrap(), capacity * size_of::<i32>());
		assert_eq!(macos_pid_buffer_size(i32::MAX), None, "byte size must fit the C ABI");
		assert_eq!(macos_pid_buffer_size(0), None);
		assert_eq!(macos_pid_buffer_size(-1), None);
	}

	/// `ps`, `pgrep -f` and `Process.args` on macOS must list argv only: the
	/// environment follows argv in the same buffer, in the same NUL-separated
	/// form, and only argc tells them apart.
	#[test]
	fn procargs2_yields_argv_without_exec_path_or_environment() {
		let buffer = [&2i32.to_ne_bytes()[..], b"/bin/sleep\0\0\0\0sleep\x0030\0HOME=/root\0"].concat();
		assert_eq!(parse_procargs2(&buffer), ["sleep", "30"]);
		let negative = [&(-1i32).to_ne_bytes()[..], b"/bin/sleep\0sleep\0"].concat();
		assert!(parse_procargs2(&negative).is_empty());
		assert!(parse_procargs2(&[1, 0]).is_empty(), "a truncated header has no arguments");
	}

	/// The environment is what follows exactly argc arguments (an empty one
	/// included), and ends at the empty string before the loader's `apple[]`
	/// strings.
	#[test]
	fn procargs2_env_skips_argv_and_stops_before_apple_strings() {
		let buffer = [
			&3i32.to_ne_bytes()[..],
			b"/bin/sh\0\0\0sh\0\0-c\0A=1\0OMP_X=y\0\0\0executable_path=/bin/sh\0",
		]
		.concat();
		assert_eq!(procargs2_env(&buffer).collect::<Vec<_>>(), [&b"A=1"[..], b"OMP_X=y"]);
		let negative = [&(-1i32).to_ne_bytes()[..], b"/bin/sh\0sh\0A=1\0"].concat();
		assert_eq!(procargs2_env(&negative).count(), 0);
		assert_eq!(procargs2_env(&[1, 0]).count(), 0);
	}

	/// The environment, `SIGHUP` disposition and output file of a live child
	/// are read back: what tells a session's leftover processes apart.
	#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
	#[test]
	fn sys_reads_env_hangup_disposition_and_output_file_of_a_child() {
		use std::{
			os::unix::process::CommandExt,
			process::{Command, Stdio},
		};

		use super::sys;

		// The child is this test binary running `sleeper` alone: macOS
		// withholds the environment of Apple platform binaries (`/bin/sleep`).
		fn spawn(hangup: libc::sighandler_t, stdout: Stdio) -> Reap {
			let mut command = Command::new(std::env::current_exe().expect("test binary path"));
			command
				.args([SLEEPER_TEST, "--exact", "--ignored"])
				.env(SLEEPER, "1")
				.env("OMP_PROC_SYS_TEST", "tagged")
				.stdin(Stdio::null())
				.stdout(stdout)
				.stderr(Stdio::null());
			// SAFETY: signal(2) is async-signal-safe.
			unsafe {
				command.pre_exec(move || {
					libc::signal(libc::SIGHUP, hangup);
					Ok(())
				});
			}
			Reap(command.spawn().expect("spawn sleeper"))
		}

		let dir = tempfile::tempdir().expect("temp dir");
		let log = dir.path().join("out.log");
		let ignoring = spawn(libc::SIG_IGN, Stdio::from(std::fs::File::create(&log).unwrap()));
		let default = spawn(libc::SIG_DFL, Stdio::piped());
		let (ignoring_pid, default_pid) = (ignoring.0.id() as i32, default.0.id() as i32);

		assert_eq!(sys::env_value(ignoring_pid, b"OMP_PROC_SYS_TEST").as_deref(), Some(&b"tagged"[..]));
		assert_eq!(sys::env_value(ignoring_pid, b"OMP_PROC_SYS_TES"), None, "a name prefix is no name");
		assert_eq!(sys::ignores_hangup(ignoring_pid), Some(true));
		assert_eq!(sys::ignores_hangup(default_pid), Some(false));
		assert_eq!(
			sys::output_file(ignoring_pid, 1).map(|path| path.canonicalize().unwrap()),
			Some(log.canonicalize().unwrap())
		);
		assert_eq!(sys::output_file(default_pid, 1), None, "a pipe is no output file");
		drop(ignoring);
		drop(default);
		assert_eq!(sys::env_value(ignoring_pid, b"OMP_PROC_SYS_TEST"), None, "reaped");
	}

	/// Set in [`sleeper`]'s environment when a test spawns it.
	const SLEEPER: &str = "OMP_PROC_SYS_TEST_SLEEPER";
	/// [`sleeper`]'s libtest name.
	const SLEEPER_TEST: &str = "proc_snapshot::tests::sleeper";

	/// The child process of the tests that need one: this test binary re-run
	/// for this test alone.
	#[test]
	#[ignore = "a child process of another test; idles only when it spawns it"]
	fn sleeper() {
		if std::env::var_os(SLEEPER).is_some() {
			std::thread::sleep(std::time::Duration::from_secs(60));
		}
	}

	/// A spawned child, killed and reaped when dropped, so that a failed
	/// assertion leaves no process behind.
	struct Reap(std::process::Child);
	impl Drop for Reap {
		fn drop(&mut self) {
			let _ = self.0.kill();
			let _ = self.0.wait();
		}
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn macos_snapshot_includes_other_users_processes() {
		let init = ProcInfo::all()
			.into_iter()
			.find(|process| process.pid() == 1)
			.expect("launchd must be visible even without root privileges");
		assert_eq!(init.effective_user_id(), Some(0));
		assert!(!init.command_name().is_empty());
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn macos_snapshot_includes_unreaped_zombie() {
		use std::{
			process::Command,
			thread,
			time::{Duration, Instant},
		};

		let mut child = Command::new("/usr/bin/true").spawn().expect("spawn child");
		let pid = i32::try_from(child.id()).expect("child pid fits i32");
		let deadline = Instant::now() + Duration::from_secs(3);
		let zombie = loop {
			if let Some(info) = super::sys::short_bsdinfo(pid)
				&& info.pbsi_status == 5
			{
				break true;
			}
			if Instant::now() >= deadline {
				break false;
			}
			thread::sleep(Duration::from_millis(10));
		};
		let observed = if zombie {
			ProcInfo::all()
				.into_iter()
				.find(|process| process.pid() == pid)
				.map(|process| (process.state(), process.ppid()))
		} else {
			None
		};
		child.wait().expect("reap child");
		assert!(zombie, "child did not reach zombie state before timeout");
		assert_eq!(observed, Some(('Z', Some(std::process::id() as i32))));
	}

	/// Builds a lookup over a synthetic `(pid, ppid, pgid, start)` tree.
	fn tree(nodes: &[(i32, Option<i32>, Option<i32>, u64)]) -> impl Fn(i32) -> Option<ChainNode> + '_ {
		|pid| {
			nodes
				.iter()
				.find(|(candidate, ..)| *candidate == pid)
				.map(|(_, ppid, pgid, start)| ChainNode { ppid: *ppid, pgid: *pgid, start: *start })
		}
	}

	/// The case presence alone cannot catch: our recorded parent exited and its pid
	/// was reused, so the number *is* in the table — held by a process that started
	/// after us. Following it would hand our immunity to an unrelated process, and
	/// on a long-lived shell that is a silent `kill` failure against a real target.
	#[test]
	fn a_recycled_parent_pid_is_not_followed() {
		// 100 is us, started at t=50; our recorded parent 42 is now a process that
		// started at t=90, i.e. after us, so it cannot be our parent.
		let host = HostProcesses::walk(
			100,
			tree(&[(100, Some(42), Some(7), 50), (42, Some(1), Some(9), 90)]),
		);
		assert_eq!(host.pids.as_slice(), [100], "a younger impostor must not join the chain");
		assert!(!host.pgids.contains(&9), "the impostor's group must not be protected either");
	}

	/// The mirror of the above: a genuine parent started before its child and must
	/// be followed, or the guard protects nothing but ourselves.
	#[test]
	fn an_older_parent_is_followed() {
		let host = HostProcesses::walk(
			100,
			tree(&[(100, Some(42), Some(7), 50), (42, Some(1), Some(9), 10), (1, None, Some(1), 0)]),
		);
		assert_eq!(host.pids.as_slice(), [100, 42, 1], "the real chain must be walked to the root");
		assert!(host.pgids.contains(&9), "an ancestor's group must be protected");
	}

	/// A `fork` inside one clock tick gives parent and child the same start time, so
	/// equality must be accepted — rejecting it would drop real parents on Linux,
	/// where start time is measured in jiffies.
	#[test]
	fn a_same_tick_parent_is_followed() {
		let host = HostProcesses::walk(
			100,
			tree(&[(100, Some(42), Some(7), 50), (42, None, Some(7), 50)]),
		);
		assert_eq!(host.pids.as_slice(), [100, 42], "same-tick parent must still be an ancestor");
	}

	/// A parent absent from the table has exited and its number may already be
	/// reused; the walk stops rather than protecting it.
	#[test]
	fn a_departed_parent_stops_the_walk() {
		let host = HostProcesses::walk(100, tree(&[(100, Some(42), Some(7), 50)]));
		assert_eq!(host.pids.as_slice(), [100], "an unobserved parent must not join the chain");
	}

	/// A cycle in the recorded parent links must not spin forever.
	#[test]
	fn a_cyclic_parent_chain_terminates() {
		let host = HostProcesses::walk(
			100,
			tree(&[(100, Some(42), Some(7), 50), (42, Some(100), Some(7), 10)]),
		);
		assert_eq!(host.pids.as_slice(), [100, 42], "the cycle must close the walk");
	}

	/// The resolved chain must be a real, contiguous parent walk over the snapshot:
	/// it starts at us, every later entry is the recorded parent of the one before
	/// it, and every entry after the first was actually observed.
	///
	/// Asserted as an invariant rather than against a second hand-rolled walk,
	/// because the naive walk is what gets this wrong: a recorded parent pid can
	/// name a process that has already exited (observed in practice on macOS, where
	/// a detached `zsh` kept reporting a departed parent), and following it blindly
	/// is the pid-recycling hazard this type exists to avoid.
	#[test]
	fn chain_is_a_contiguous_parent_walk_over_observed_processes() {
		let all = ProcInfo::all();
		let host = HostProcesses::resolve_in(&all);
		let self_pid = i32::try_from(std::process::id()).expect("pid fits in i32");

		assert_eq!(host.pids.first(), Some(&self_pid), "the chain must start at us");
		for &[child, parent] in host.pids.array_windows() {
			let entry = all
				.iter()
				.find(|process| process.pid() == child)
				.unwrap_or_else(|| panic!("chain entry {child} was never observed"));
			assert_eq!(
				entry.ppid(),
				Some(parent),
				"{parent} is in the chain but is not the recorded parent of {child}"
			);
			assert!(
				all.iter().any(|process| process.pid() == parent),
				"ancestor {parent} is in the chain but was never observed"
			);
		}
	}

	/// The walk must not stop early: it continues while the next parent is a
	/// distinct, observed process that is no younger than its child. Stopping one
	/// link short is what would leave the terminal signallable, since a terminal
	/// sits two or more levels up (terminal -> shell -> harness).
	///
	/// The three legitimate stop reasons are enumerated so a real machine with a
	/// stale or recycled parent link does not make this flaky.
	#[test]
	fn chain_extends_until_a_stop_condition_is_reached() {
		let all = ProcInfo::all();
		let host = HostProcesses::resolve_in(&all);
		let last = *host.pids.last().expect("chain is never empty");
		let last_entry = all.iter().find(|process| process.pid() == last);
		let Some(next) = last_entry.and_then(ProcInfo::ppid) else {
			return; // No recorded parent: nothing left to walk.
		};
		let candidate = all.iter().find(|process| process.pid() == next);
		let younger = match (last_entry, candidate) {
			(Some(child), Some(parent)) => parent.start_time() > child.start_time(),
			_ => false,
		};
		assert!(
			next == 0 || host.pids.contains(&next) || candidate.is_none() || younger,
			"the walk stopped at {last} while {next} was still a valid, unseen parent"
		);
	}

	/// A pid outside our ancestry must stay signallable, or `kill` becomes useless.
	/// Guards against over-broad protection (a whole session, say). The test
	/// spawns that process itself: in a small container or a fresh pid namespace
	/// every other visible process may be an ancestor. A child is no ancestor,
	/// yet on Unix it shares our session and process group.
	#[test]
	fn leaves_unrelated_processes_out_of_the_chain() {
		use std::process::{Command, Stdio};

		// This test binary as `sleeper`: one child program on every platform.
		let child = Reap(
			Command::new(std::env::current_exe().expect("test binary path"))
				.args([SLEEPER_TEST, "--exact", "--ignored"])
				.env(SLEEPER, "1")
				.stdin(Stdio::null())
				.stdout(Stdio::null())
				.stderr(Stdio::null())
				.spawn()
				.expect("spawn sleeper"),
		);
		let pid = i32::try_from(child.0.id()).expect("pid fits in i32");
		let all = ProcInfo::all();
		assert!(all.iter().any(|process| process.pid() == pid), "child {pid} was never observed");
		let host = HostProcesses::resolve_in(&all);
		assert!(!host.pids.contains(&pid), "child {pid} is in the chain, which cannot be right");
	}

	/// Regression guard for the pid-recycling hazard: the chain comes from the
	/// snapshot handed in, so a parent absent from it — exited, and its number free
	/// for reuse — is never carried forward.
	#[test]
	fn a_departed_parent_leaves_no_stale_pid() {
		let self_pid = i32::try_from(std::process::id()).expect("pid fits in i32");
		let all = ProcInfo::all();
		let recorded_parent = all
			.iter()
			.find(|process| process.pid() == self_pid)
			.and_then(ProcInfo::ppid);
		let without_parent: Vec<ProcInfo> = all
			.into_iter()
			.filter(|process| process.pid() == self_pid)
			.collect();

		let host = HostProcesses::resolve_in(&without_parent);
		assert_eq!(host.pids.as_slice(), [self_pid], "only observed processes belong in the chain");
		if let Some(parent) = recorded_parent {
			assert!(
				!host.pids.contains(&parent),
				"pid {parent} was carried forward despite being absent from the snapshot"
			);
		}
	}

	/// Our own process group is recorded without being special-cased, which is what
	/// lets `kill -<pgid>` be refused by a plain membership test.
	#[cfg(unix)]
	#[test]
	fn records_our_own_process_group() {
		let host = HostProcesses::resolve_in(&ProcInfo::all());
		// SAFETY: getpgrp takes no arguments and touches no memory.
		let pgid = unsafe { libc::getpgrp() };
		assert!(host.pgids.contains(&pgid), "own process group {pgid} missing");
	}

	/// The chain is a handful of numbers; keeping it in inline storage is the whole
	/// reason this is not a hashed set.
	#[test]
	fn chain_stays_in_inline_storage() {
		let host = HostProcesses::resolve_in(&ProcInfo::all());
		assert!(
			!host.pids.spilled() && !host.pgids.spilled(),
			"chain spilled to the heap: {} pids, {} pgids",
			host.pids.len(),
			host.pgids.len()
		);
	}

	/// On pre-5.3 Android kernels without `pidfd_open` (`ENOSYS`), `ProcInfo::signal`
	/// must still signal a matching live child and refuse a mismatched `start_time`.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	#[test]
	fn signal_falls_back_without_pidfd_and_checks_start_time() {
		use std::process::{Command, Stdio};

		use super::{ProcessStatus, sys};

		struct NoPidfdGuard;
		impl Drop for NoPidfdGuard {
			fn drop(&mut self) {
				sys::FORCE_NO_PIDFD.set(false);
			}
		}
		sys::FORCE_NO_PIDFD.set(true);
		let _guard = NoPidfdGuard;

		let mut child = Reap(
			Command::new("sleep")
				.arg("30")
				.stdin(Stdio::null())
				.stdout(Stdio::null())
				.stderr(Stdio::null())
				.spawn()
				.expect("spawn sleep"),
		);
		let pid = i32::try_from(child.0.id()).expect("pid fits in i32");
		let proc_info = ProcInfo::all()
			.into_iter()
			.find(|process| process.pid() == pid)
			.expect("snapshot contains live child");

		let stale = proc_info.with_start_time_for_test(proc_info.start_time().wrapping_add(1));
		assert_eq!(stale.status(), ProcessStatus::Exited);
		assert!(!stale.signal(libc::SIGTERM, None), "mismatched start_time must not be signaled");
		assert!(child.0.try_wait().unwrap().is_none(), "child must still be alive");

		assert_eq!(proc_info.status(), ProcessStatus::Running);
		assert!(proc_info.signal(libc::SIGTERM, None), "live child must be signaled without pidfd");
		let status = child.0.wait().expect("wait for terminated child");
		assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(libc::SIGTERM));
		assert_eq!(proc_info.status(), ProcessStatus::Exited);
	}

	#[cfg(any(target_os = "linux", target_os = "android"))]
	const ZOMBIE_LEADER: &str = "OMP_PROC_SYS_TEST_ZOMBIE_LEADER";
	#[cfg(any(target_os = "linux", target_os = "android"))]
	const NON_UTF8_COMM: &str = "OMP_PROC_SYS_TEST_NON_UTF8_COMM";
	#[cfg(any(target_os = "linux", target_os = "android"))]
	const NON_UTF8_COMM_BYTES: &[u8] = b"bad\xff)name";
	#[cfg(any(target_os = "linux", target_os = "android"))]
	const NON_UTF8_COMM_CSTR: &[u8] = b"bad\xff)name\0";

	#[cfg(any(target_os = "linux", target_os = "android"))]
	static ZOMBIE_LEADER_WORKER_STARTED: std::sync::atomic::AtomicBool =
		std::sync::atomic::AtomicBool::new(false);

	#[cfg(any(target_os = "linux", target_os = "android"))]
	extern "C" fn zombie_leader_worker(_: *mut libc::c_void) -> *mut libc::c_void {
		ZOMBIE_LEADER_WORKER_STARTED.store(true, std::sync::atomic::Ordering::Release);
		// SAFETY: plain sleep syscall wrapper with no pointer arguments.
		unsafe { libc::sleep(60) };
		std::ptr::null_mut()
	}

	/// Runs on the actual process leader before `main()`/libtest spawns worker
	/// threads. `#[test]` functions always run on a libtest worker thread, so
	/// exiting from a test unwinds through libtest and cannot exercise a real
	/// zombie leader (or rename the leader's `/proc/<pid>/stat` comm).
	#[cfg(any(target_os = "linux", target_os = "android"))]
	extern "C" fn proc_test_ctor() {
		// SAFETY: getenv takes a NUL-terminated static literal and only reads the environment.
		if !unsafe { libc::getenv(c"OMP_PROC_SYS_TEST_NON_UTF8_COMM".as_ptr()) }.is_null() {
			// SAFETY: NON_UTF8_COMM_CSTR is NUL-terminated and valid for the call.
			unsafe {
				libc::prctl(
					libc::PR_SET_NAME,
					NON_UTF8_COMM_CSTR.as_ptr().cast::<libc::c_char>(),
					0 as libc::c_ulong,
					0 as libc::c_ulong,
					0 as libc::c_ulong,
				);
			}
		}
		// SAFETY: getenv takes a NUL-terminated static literal and only reads the environment.
		if unsafe { libc::getenv(c"OMP_PROC_SYS_TEST_ZOMBIE_LEADER".as_ptr()) }.is_null() {
			return;
		}
		// SAFETY: pthread_t is an opaque handle initialized by pthread_create.
		let mut tid: libc::pthread_t = unsafe { std::mem::zeroed() };
		// SAFETY: `tid` is writable, default attributes are null, and
		// `zombie_leader_worker` performs only an atomic store and `sleep(60)`.
		if unsafe {
			libc::pthread_create(
				&raw mut tid,
				std::ptr::null(),
				zombie_leader_worker,
				std::ptr::null_mut(),
			)
		} != 0
		{
			// SAFETY: plain syscall wrapper with scalar argument.
			unsafe { libc::_exit(99) };
		}
		while !ZOMBIE_LEADER_WORKER_STARTED.load(std::sync::atomic::Ordering::Acquire) {
			// SAFETY: plain syscall wrapper with no pointer arguments.
			unsafe { libc::sched_yield() };
		}
		// SAFETY: executes on the actual process leader before `main()`/libtest
		// creates any Rust frames, so `SYS_exit` terminates only the leader thread
		// while leaving the worker thread alive (leader enters state `Z`).
		unsafe { libc::syscall(libc::SYS_exit, libc::c_long::from(0_i32)) };
	}

	#[cfg(any(target_os = "linux", target_os = "android"))]
	#[used]
	#[unsafe(link_section = ".init_array")]
	static PROC_TEST_CTOR: extern "C" fn() = proc_test_ctor;

	/// A process whose leader thread exits while a worker thread survives shows
	/// state `Z` in `/proc/<pid>/stat` even though the process is still running.
	/// `process_status` and `signal_pid_checked` must treat it as running until
	/// the last thread exits.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	#[test]
	fn process_status_reports_running_when_leader_exits_with_surviving_thread() {
		use std::{
			fs,
			process::{Command, Stdio},
			time::{Duration, Instant},
		};

		use super::{ProcessStatus, sys};

		let mut child = Reap(
			Command::new(std::env::current_exe().expect("test binary path"))
				.arg("--list")
				.env(ZOMBIE_LEADER, "1")
				.stdin(Stdio::null())
				.stdout(Stdio::null())
				.stderr(Stdio::null())
				.spawn()
				.expect("spawn zombie leader fixture"),
		);
		let pid = i32::try_from(child.0.id()).expect("pid fits in i32");
		let deadline = Instant::now() + Duration::from_secs(5);
		let mut start_time = None;
		let mut leader_zombied = false;
		while Instant::now() < deadline {
			if let Ok(stat) = fs::read(format!("/proc/{pid}/stat"))
				&& let Some((state, started)) = sys::parse_state_and_start_time(&stat)
			{
				start_time = Some(started);
				if state == b'Z' {
					leader_zombied = true;
					break;
				}
			}
			if let Some(status) = child.0.try_wait().expect("poll zombie leader") {
				panic!("zombie leader fixture exited early: {status}");
			}
			std::thread::sleep(Duration::from_millis(10));
		}
		let start_time = start_time.expect("child start_time");
		assert!(leader_zombied, "leader thread did not enter zombie state");

		// On gVisor `/proc/<pid>/task` returns ENOENT once the leader exits.
		if fs::read_dir(format!("/proc/{pid}/task")).is_err() {
			return;
		}

		assert_eq!(
			sys::process_status(pid, start_time),
			ProcessStatus::Running,
			"surviving worker thread must keep process_status Running"
		);
		assert!(
			sys::signal_pid_checked(pid, start_time, libc::SIGTERM).expect("signal zombie leader"),
			"zombie leader with surviving worker thread must be signaled"
		);
		let status = child.0.wait().expect("wait for terminated child");
		assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(libc::SIGTERM));
		assert_eq!(sys::process_status(pid, start_time), ProcessStatus::Exited);
	}

	/// A Linux/Android process with non-UTF-8 bytes (and `)` inside `comm`) must
	/// still pass `start_time`, `process_status`, and `signal_pinned` checks.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	#[test]
	fn signal_pinned_handles_non_utf8_comm() {
		use std::{
			fs,
			process::{Command, Stdio},
			time::{Duration, Instant},
		};

		use super::{ProcessStatus, sys};

		let synthetic =
			b"4242 (bad\xff)name) S 1 4242 4242 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0\n";
		assert_eq!(sys::parse_state_and_start_time(synthetic), Some((b'S', 987654)));

		let mut child = Reap(
			Command::new(std::env::current_exe().expect("test binary path"))
				.args([SLEEPER_TEST, "--exact", "--ignored"])
				.env(SLEEPER, "1")
				.env(NON_UTF8_COMM, "1")
				.stdin(Stdio::null())
				.stdout(Stdio::null())
				.stderr(Stdio::null())
				.spawn()
				.expect("spawn non-utf8 comm sleeper"),
		);
		let pid = i32::try_from(child.0.id()).expect("pid fits in i32");
		let deadline = Instant::now() + Duration::from_secs(5);
		let mut renamed = false;
		while Instant::now() < deadline {
			if let Ok(raw_stat) = fs::read(format!("/proc/{pid}/stat"))
				&& raw_stat
					.windows(NON_UTF8_COMM_BYTES.len())
					.any(|window| window == NON_UTF8_COMM_BYTES)
			{
				renamed = true;
				break;
			}
			if let Some(status) = child.0.try_wait().expect("poll non-utf8 comm child") {
				panic!("non-utf8 comm fixture exited early: {status}");
			}
			std::thread::sleep(Duration::from_millis(10));
		}
		assert!(renamed, "child /proc/{pid}/stat did not contain non-UTF-8 comm");

		let start_time = sys::start_time(pid).expect("start_time with non-UTF-8 comm");
		assert_eq!(sys::process_status(pid, start_time), ProcessStatus::Running);
		assert!(
			sys::signal_pinned(pid, start_time, libc::SIGTERM).expect("signal non-UTF-8 comm child"),
			"non-UTF-8 comm child must be signaled"
		);
		let status = child.0.wait().expect("wait for terminated child");
		assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(libc::SIGTERM));
		assert_eq!(sys::process_status(pid, start_time), ProcessStatus::Exited);
	}
}
