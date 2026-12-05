//! Cross-platform process tree management.

use std::{
	collections::{HashMap, HashSet},
	time::Duration,
};

use anyhow::Result;
/// Current state of a process reference.
///
/// Defined in `omp-builtins` alongside the process-table snapshots its process
/// builtins read, and re-exported here so this module — and `omp-natives`
/// through it — keeps one status type for both concerns.
pub use omp_builtins::ProcessStatus;

use crate::cancel::CancelToken;

#[cfg(target_os = "linux")]
mod platform {
	use std::{
		collections::HashSet,
		fs, io,
		os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd},
		path::PathBuf,
		sync::Arc,
	};

	use omp_builtins::proc_sys as sys;

	use super::ProcessStatus;

	/// Stable Linux process reference: a pidfd, or where the system gives none
	/// ([`sys::Pidfd::Unavailable`]), the start time alone, read at the pin and
	/// checked again before each signal.
	#[derive(Clone)]
	pub struct Process {
		pid:        i32,
		pidfd:      Option<Arc<OwnedFd>>,
		start_time: u64,
	}

	/// `pidfd_open(pid)` ([`sys::open_pidfd`]); in tests, as on a system that
	/// gives no pidfd while `crate::sys::proc::fail_pidfd_opens` holds.
	fn open_pidfd(pid: i32) -> Option<sys::Pidfd> {
		#[cfg(test)]
		if crate::sys::proc::pidfd_open_failure().is_some() {
			return Some(sys::Pidfd::Unavailable);
		}
		sys::open_pidfd(pid)
	}

	/// `pidfd_send_signal(pidfd, 0)` ([`sys::pidfd_send_signal_result`]); in
	/// tests, fails with the errno set by `tests::fail_pidfd_probes` while its
	/// guard holds.
	fn probe_pidfd(pidfd: BorrowedFd<'_>) -> io::Result<()> {
		#[cfg(test)]
		if let Some(errno) = tests::pidfd_probe_failure() {
			return Err(io::Error::from_raw_os_error(errno));
		}
		sys::pidfd_send_signal_result(pidfd, 0)
	}

	/// Whether `pidfd` still names a task (running or unreaped zombie):
	/// `pidfd_send_signal(0)` returns `ESRCH` only once reaped; `EPERM` proves
	/// the task still exists.
	fn pidfd_holds_task(pidfd: BorrowedFd<'_>) -> bool {
		match probe_pidfd(pidfd) {
			Ok(()) => true,
			Err(err) => err.raw_os_error() != Some(libc::ESRCH),
		}
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let pidfd = match open_pidfd(pid)? {
				sys::Pidfd::Open(pidfd) => Some(Arc::new(pidfd)),
				sys::Pidfd::Unavailable => None,
			};
			let start_time = sys::start_time(pid)?;
			Some(Self { pid, pidfd, start_time })
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		pub fn children(&self) -> Vec<Self> {
			if !self.live_identity() {
				return Vec::new();
			}

			// `/proc/{pid}/task/{tid}/children` is per-task: a child fork()ed from
			// a worker thread appears under that thread's `tid`, not the tgid.
			// Walk every task subdir and union the lists, then re-validate
			// parentage.
			let task_dir = format!("/proc/{}/task", self.pid);
			let Ok(entries) = fs::read_dir(&task_dir) else {
				return Vec::new();
			};

			let mut seen: HashSet<i32> = HashSet::new();
			let mut out = Vec::new();
			let mut children_file_available = false;
			for entry in entries.flatten() {
				let name = entry.file_name();
				let Some(tid_str) = name.to_str() else {
					continue;
				};
				if tid_str.parse::<i32>().is_err() {
					continue;
				}
				let children_path = format!("/proc/{}/task/{}/children", self.pid, tid_str);
				let Ok(content) = fs::read_to_string(&children_path) else {
					continue;
				};
				// The file is readable -> this kernel has CONFIG_PROC_CHILDREN.
				children_file_available = true;
				for part in content.split_whitespace() {
					let Ok(child_pid) = part.parse::<i32>() else {
						continue;
					};
					self.push_validated_child(child_pid, &mut seen, &mut out);
				}
			}

			// Some Kata / microVM guest kernels are built without
			// CONFIG_PROC_CHILDREN, so no `.../children` file exists and the
			// walk above finds nothing — which would silently turn descendant
			// signaling (cancellation cleanup) into a no-op inside such
			// containers. Fall back to scanning `/proc` and grouping
			// by parent pid, the same primitive the macOS path uses. Only taken
			// when no `children` file was readable, so kernels that support it
			// keep the cheap per-task fast path.
			if !children_file_available {
				for child_pid in sys::pids() {
					self.push_validated_child(child_pid, &mut seen, &mut out);
				}
			}
			#[cfg(test)]
			tests::after_listing();
			// The listing and each child's parent check went by the pid, which
			// another process can take once this one is reaped; the children
			// would then be that process's. A pid that still names this process
			// after the listing named it throughout.
			if !self.live_identity() {
				return Vec::new();
			}
			out
		}

		/// Validate a candidate child pid — dedup, still running, and currently
		/// parented to `self` — then push it onto `out`. Shared by the
		/// `/proc/<pid>/task/<tid>/children` fast path and the `/proc`-scan
		/// fallback for kernels without `CONFIG_PROC_CHILDREN`.
		fn push_validated_child(&self, child_pid: i32, seen: &mut HashSet<i32>, out: &mut Vec<Self>) {
			if child_pid == self.pid || !seen.insert(child_pid) {
				return;
			}
			let Some(child) = Self::from_pid(child_pid) else {
				return;
			};
			if child.status() == ProcessStatus::Running && sys::parent_pid(child.pid) == Some(self.pid)
			{
				out.push(child);
			}
		}

		pub fn parent_pid(&self) -> Option<i32> {
			if self.status() != ProcessStatus::Running {
				return None;
			}

			let ppid = sys::parent_pid(self.pid);
			#[cfg(test)]
			tests::after_parent_pid();
			// `sys::parent_pid` reads by numeric pid, which another process can
			// take once this one is reaped; recheck that the pid still names this
			// process, as `group_id` does after `getpgid`.
			ppid.filter(|_| self.holds_identity())
		}

		pub fn args(&self) -> Vec<String> {
			if !self.live_identity() {
				return Vec::new();
			}

			let Some(args) = sys::cmdline(self.pid) else {
				return Vec::new();
			};
			// Re-validate after the read: PID reuse between identity check and
			// read would otherwise leak an impostor's command line to callers.
			if !self.live_identity() {
				return Vec::new();
			}
			args
		}

		pub fn executable_name(&self) -> Option<String> {
			if !self.live_identity() {
				return None;
			}
			let path = executable_path(self.pid)?;
			// The procfs lookup is by numeric PID, so check again after reading.
			self.live_identity().then_some(())?;
			Some(path.file_name()?.to_str()?.to_owned())
		}

		/// Sends `signal` through the pidfd, which can never reach a recycled
		/// pid; without one, by pid once the start time shows that the pid
		/// still names this process (the window between that read and the
		/// signal is the one `crate::sys::proc::signal_pinned` leaves there).
		pub fn kill(&self, signal: i32) -> bool {
			match &self.pidfd {
				Some(pidfd) => sys::pidfd_send_signal(pidfd.as_fd(), signal),
				// SAFETY: plain syscall without pointer arguments.
				None => self.same_start() && unsafe { libc::kill(self.pid, signal) } == 0,
			}
		}

		pub fn group_id(&self) -> Option<i32> {
			if self.status() != ProcessStatus::Running {
				return None;
			}

			// SAFETY: plain syscall without pointer arguments.
			let pgid = unsafe { libc::getpgid(self.pid) };
			#[cfg(test)]
			tests::after_getpgid();
			// `getpgid` read by numeric pid, which another process can take once
			// this one is reaped; recheck that the pid still names this process.
			(pgid > 0 && self.holds_identity()).then_some(pgid)
		}

		/// Whether this pinned process still holds process group `pgid` in the
		/// kernel, running or as an unreaped zombie. While an unreaped zombie
		/// stays in `pgid`, the kernel cannot recycle that group id.
		pub fn holds_group(&self, pgid: i32) -> bool {
			if pgid <= 0 || !self.holds_identity() {
				return false;
			}
			// SAFETY: plain syscall without pointer arguments.
			let current = unsafe { libc::getpgid(self.pid) };
			current == pgid && self.holds_identity()
		}

		pub fn status(&self) -> ProcessStatus {
			let Some(pidfd) = &self.pidfd else {
				// Without a pidfd it runs while the pid names a process of its
				// start time that is no zombie (a pidfd reads a zombie as exited).
				return if sys::runs(self.pid, self.start_time) {
					ProcessStatus::Running
				} else {
					ProcessStatus::Exited
				};
			};
			loop {
				let mut pollfd =
					libc::pollfd { fd: pidfd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
				// SAFETY: `pollfd` points to one initialized `pollfd` element, and
				// the pidfd remains open for the duration of the call. Timeout
				// zero makes this a non-blocking readiness probe.
				let ready = unsafe { libc::poll(&raw mut pollfd, 1, 0) };
				if ready < 0 {
					// Retry on EINTR; for any other transient poll error treat the
					// pidfd as still running. The pidfd is still owned and the
					// kernel has not reported the process gone — a spurious
					// `Exited` here makes every downstream signal/kill fall
					// through silently.
					if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
						continue;
					}
					return ProcessStatus::Running;
				}
				if ready == 0 {
					return ProcessStatus::Running;
				}
				if (pollfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL))
					!= 0
				{
					return ProcessStatus::Exited;
				}
				return ProcessStatus::Running;
			}
		}

		/// Resolves once the process exits: its pidfd becomes readable then.
		/// Without a pidfd there is no exit to await: `Unsupported`, and the
		/// caller polls [`Self::status`] instead.
		pub async fn exited(&self) -> std::io::Result<()> {
			let Some(pidfd) = &self.pidfd else {
				return Err(std::io::ErrorKind::Unsupported.into());
			};
			// SAFETY: the cloned `OwnedFd` keeps its descriptor open and
			// unchanged for the `AsyncFd`'s lifetime.
			let pidfd = unsafe {
				tokio::io::unix::AsyncFd::register_with_interest(
					pidfd.try_clone()?,
					tokio::io::Interest::READABLE,
				)
			}?;
			let _ready = pidfd.readable().await?;
			Ok(())
		}

		/// Walk the descendant tree in post-order (leaves first), de-duplicating
		/// by PID so concurrent reparenting cannot trap us in a cycle.
		pub fn descendants(&self) -> Vec<Self> {
			let mut out = Vec::new();
			let mut visited = HashSet::new();
			visited.insert(self.pid);
			self.descendants_into(&mut out, &mut visited);
			out
		}

		fn descendants_into(&self, out: &mut Vec<Self>, visited: &mut HashSet<i32>) {
			for child in self.children() {
				if visited.insert(child.pid) {
					child.descendants_into(out, visited);
					out.push(child);
				}
			}
		}

		fn live_identity(&self) -> bool {
			self.status() == ProcessStatus::Running && self.same_start()
		}

		/// Whether the pid still names this process, running or unreaped
		/// zombie: its start time matches, and with a pidfd the kernel still
		/// resolves the task (`pidfd_send_signal(0)` returns `ESRCH` only once
		/// reaped; `EPERM` proves it still exists).
		fn holds_identity(&self) -> bool {
			self.same_start()
				&& self
					.pidfd
					.as_ref()
					.is_none_or(|pidfd| pidfd_holds_task(pidfd.as_fd()))
		}

		/// Whether the pid still names this process, by its start time.
		fn same_start(&self) -> bool {
			sys::start_time(self.pid) == Some(self.start_time)
		}
	}

	fn executable_path(pid: i32) -> Option<PathBuf> {
		fs::read_link(format!("/proc/{pid}/exe")).ok()
	}

	/// Find processes whose `/proc/{pid}/exe` symlink resolves to exactly
	/// `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		sys::pids()
			.filter(|&pid| executable_path(pid).is_some_and(|resolved| resolved.as_os_str() == target))
			.filter_map(Process::from_pid)
			.collect()
	}

	#[cfg(test)]
	mod tests {
		use std::{
			cell::{Cell, RefCell},
			io::{BufRead as _, BufReader},
			process::{Command, Stdio},
		};

		use super::{Process, ProcessStatus};

		thread_local! {
			/// What this thread's next walk runs once it has listed the
			/// children, before it checks the parent again.
			static AFTER_LISTING: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
			/// What this thread's next `group_id` runs right after `getpgid`,
			/// before it checks the pin again.
			static AFTER_GETPGID: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
			/// What this thread's next `parent_pid` runs right after it reads
			/// the parent pid, before it checks the pin again.
			static AFTER_PARENT_PID: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
			/// When non-zero, [`super::probe_pidfd`] fails with this errno on
			/// this thread (e.g. `EPERM` for another user's process where the
			/// test runs as root).
			static PIDFD_PROBE_ERRNO: Cell<i32> = const { Cell::new(0) };
		}

		/// Makes [`super::probe_pidfd`] fail with `errno` on this thread until
		/// the guard drops (`0` restores normal syscalls).
		fn fail_pidfd_probes(errno: i32) -> impl Drop {
			struct Restore(i32);
			impl Drop for Restore {
				fn drop(&mut self) {
					PIDFD_PROBE_ERRNO.set(self.0);
				}
			}
			let prev = PIDFD_PROBE_ERRNO.replace(errno);
			Restore(prev)
		}

		/// The errno [`fail_pidfd_probes`] makes this thread's pidfd probe fail
		/// with, if any.
		pub(super) fn pidfd_probe_failure() -> Option<i32> {
			let errno = PIDFD_PROBE_ERRNO.get();
			(errno != 0).then_some(errno)
		}

		/// Runs and clears [`AFTER_LISTING`].
		pub(super) fn after_listing() {
			if let Some(hook) = AFTER_LISTING.take() {
				hook();
			}
		}

		/// Runs and clears [`AFTER_GETPGID`].
		pub(super) fn after_getpgid() {
			if let Some(hook) = AFTER_GETPGID.take() {
				hook();
			}
		}

		/// Runs and clears [`AFTER_PARENT_PID`].
		pub(super) fn after_parent_pid() {
			if let Some(hook) = AFTER_PARENT_PID.take() {
				hook();
			}
		}

		/// Without a pidfd a pin is the pid and the start time alone: once the
		/// pid names a process of another start time (the pinned one was
		/// reaped and its pid reused), the pin reads as exited, and neither it
		/// nor a kill of its tree signals the process now holding the pid.
		#[test]
		fn without_a_pidfd_a_reused_pid_is_not_signalled() {
			for errno in [libc::ENOSYS, libc::EPERM] {
				let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
				let mut child = Command::new("sleep")
					.arg("30")
					.spawn()
					.expect("spawn sleep");
				let Some(mut reused) = Process::from_pid(i32::try_from(child.id()).unwrap()) else {
					let _ = child.kill();
					let _ = child.wait();
					panic!("errno {errno}: a running process is pinned without a pidfd");
				};
				reused.start_time += 1;
				let signalled = reused.kill(libc::SIGKILL);
				let tree = crate::proctree::Process::from_inner(reused.clone());
				let tree_signalled = tree.kill_tree(None);
				let status = reused.status();
				let survived = child.try_wait().unwrap().is_none();
				let _ = child.kill();
				let _ = child.wait();
				assert!(!signalled, "errno {errno}: the reused pid is not signalled");
				assert_eq!(tree_signalled, 0, "errno {errno}: a kill of its tree signals nothing");
				assert_eq!(status, ProcessStatus::Exited, "errno {errno}: the pin reads as exited");
				assert!(survived, "errno {errno}: the process holding the pid runs on");
			}
		}

		/// A walk lists the children by the parent's pid and checks each
		/// child's parent pid, so once the parent is reaped and another process
		/// takes the pid, it would list that process's children. A parent that
		/// no longer holds its pin after the listing therefore gives none.
		/// Reaping the parent right after the listing stands in for the reuse,
		/// which a test cannot force; the walk sees the two alike.
		#[test]
		fn a_parent_gone_after_the_listing_gives_no_children() {
			// 0 keeps `pidfd_open` working: the walk is the same with a pidfd.
			for errno in [libc::ENOSYS, libc::EPERM, 0] {
				let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
				let mut parent = Command::new("sh")
					.args(["-c", "sleep 30 & echo $!; wait"])
					.stdout(Stdio::piped())
					.spawn()
					.expect("spawn sh");
				let mut line = String::new();
				BufReader::new(parent.stdout.take().unwrap())
					.read_line(&mut line)
					.unwrap();
				let sleep = Process::from_pid(line.trim().parse().unwrap());
				let pinned = Process::from_pid(i32::try_from(parent.id()).unwrap());
				let (Some(sleep), Some(pinned)) = (sleep, pinned) else {
					let _ = parent.kill();
					let _ = parent.wait();
					panic!("errno {errno}: running processes are pinned");
				};
				AFTER_LISTING.set(Some(Box::new(move || {
					let _ = parent.kill();
					let _ = parent.wait();
				})));
				let children = pinned.children().len();
				// Still set when the walk stopped before the listing.
				let unwalked = AFTER_LISTING.take();
				let walked = unwalked.is_none();
				if let Some(reap) = unwalked {
					reap();
				}
				let _ = sleep.kill(libc::SIGKILL);
				assert!(walked, "errno {errno}: the walk listed the children");
				assert_eq!(children, 0, "errno {errno}: the walk gives no children");
			}
		}

		/// With `group: true`, `terminate_tree` reads the root's group, then
		/// walks the root's tree and pins the group's other members before any
		/// signal. A root that exits in between no longer shows that the group
		/// id still names its group, so the group gets no signal by its id, but
		/// the members pinned in the group are still signalled one by one and
		/// waited for. Otherwise a member that left the root's tree and ignores
		/// TERM gets no signal, and `terminate` resolves `true` while it runs.
		/// The root is killed and reaped right after the walk lists its
		/// children, before the members are pinned.
		#[tokio::test]
		async fn terminate_tree_kills_group_members_if_the_root_exits_during_the_capture() {
			use std::{
				os::unix::process::CommandExt as _,
				time::{Duration, Instant},
			};

			use crate::{cancel::CancelToken, proctree::Process as Tree};

			// 0 keeps `pidfd_open` working: the pins and signals use the pidfd.
			for errno in [libc::ENOSYS, 0] {
				let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
				// The root leads a group of its own. The daemon ignores TERM and
				// stays in that group after its parent, a subshell, exits.
				let daemon_script = "trap '' TERM; echo ready; exec sleep 30";
				let script = format!("(({daemon_script}) & echo daemon $!); exec sleep 30");
				let mut root = Command::new("sh")
					.args(["-c", script.as_str()])
					.process_group(0)
					.stdout(Stdio::piped())
					.spawn()
					.expect("spawn sh");
				let mut out = BufReader::new(root.stdout.take().unwrap());
				let mut daemon_pid = None;
				let mut ready = false;
				for _ in 0..2 {
					let mut line = String::new();
					out.read_line(&mut line).unwrap();
					let line = line.trim();
					if let Some(pid) = line.strip_prefix("daemon ") {
						daemon_pid = pid.parse::<i32>().ok();
					} else {
						ready |= line == "ready";
					}
				}
				assert!(ready, "errno {errno}: the daemon ignores TERM");
				let root_pid = i32::try_from(root.id()).unwrap();
				let pinned = Tree::from_pid(root_pid).expect("pin the root");
				let daemon = daemon_pid.and_then(Tree::from_pid).expect("pin daemon");
				let in_tree = |pid| pinned.live_descendants().iter().any(|d| d.pid() == pid);
				let deadline = Instant::now() + Duration::from_secs(5);
				while in_tree(daemon.pid()) && Instant::now() < deadline {
					std::thread::sleep(Duration::from_millis(10));
				}
				assert!(!in_tree(daemon.pid()), "errno {errno}: the daemon left the root's tree");
				assert_eq!(
					daemon.group_id(),
					Some(root_pid),
					"errno {errno}: the daemon stayed in the root's group"
				);
				AFTER_LISTING.set(Some(Box::new(move || {
					let _ = root.kill();
					let _ = root.wait();
				})));
				let exited = pinned
					.terminate_tree(true, 100, 5_000, CancelToken::default())
					.await
					.expect("terminate the tree");
				// Still set when the walk stopped before the listing.
				let unwalked = AFTER_LISTING.take();
				let walked = unwalked.is_none();
				if let Some(reap) = unwalked {
					reap();
				}
				let daemon_status = daemon.status();
				let _ = daemon.signal(libc::SIGKILL);
				assert!(walked, "errno {errno}: the root exited during the capture");
				assert!(exited, "errno {errno}: the tree exited");
				assert_eq!(
					daemon_status,
					ProcessStatus::Exited,
					"errno {errno}: the pinned group member died"
				);
			}
		}

		/// `group_id` calls `getpgid` by numeric pid, which another process can
		/// take once this one is reaped. A process that no longer holds its pin
		/// after `getpgid` therefore gives `None`. Reaping the process right
		/// after `getpgid` stands in for pid reuse, which a test cannot force.
		#[test]
		fn group_id_is_none_when_the_process_is_reaped_after_getpgid() {
			// 0 keeps `pidfd_open` working: `getpgid` takes a numeric pid too.
			for errno in [libc::ENOSYS, 0] {
				let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
				let mut child = Command::new("sleep")
					.arg("30")
					.spawn()
					.expect("spawn sleep");
				let Some(pinned) = Process::from_pid(i32::try_from(child.id()).unwrap()) else {
					let _ = child.kill();
					let _ = child.wait();
					panic!("errno {errno}: a running process is pinned");
				};
				AFTER_GETPGID.set(Some(Box::new(move || {
					let _ = child.kill();
					let _ = child.wait();
				})));
				let pgid = pinned.group_id();
				let unhooked = AFTER_GETPGID.take();
				let probed = unhooked.is_none();
				if let Some(reap) = unhooked {
					reap();
				}
				assert!(probed, "errno {errno}: group_id reached getpgid");
				assert_eq!(pgid, None, "errno {errno}: reaped process gives no group id");
			}
		}

		/// `parent_pid` reads `/proc/<pid>/stat` by numeric pid, which another
		/// process can take once this one is reaped. A process that no longer
		/// holds its pin after that read therefore gives `None`. Reaping the
		/// process right after the read stands in for pid reuse, which a test
		/// cannot force.
		#[test]
		fn parent_pid_is_none_when_the_process_is_reaped_after_the_read() {
			let me = i32::try_from(std::process::id()).unwrap();
			// 0 keeps `pidfd_open` working: the read takes a numeric pid too.
			for errno in [libc::ENOSYS, 0] {
				let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
				let mut child = Command::new("sleep")
					.arg("30")
					.spawn()
					.expect("spawn sleep");
				let Some(pinned) = Process::from_pid(i32::try_from(child.id()).unwrap()) else {
					let _ = child.kill();
					let _ = child.wait();
					panic!("errno {errno}: a running process is pinned");
				};
				let with_pidfd = pinned.pidfd.is_some();
				if errno == 0 && !with_pidfd {
					let _ = child.kill();
					let _ = child.wait();
					eprintln!("skipping: the pidfd row, pidfd_open gives no pidfd here");
					continue;
				}
				let before = pinned.parent_pid();
				AFTER_PARENT_PID.set(Some(Box::new(move || {
					let _ = child.kill();
					let _ = child.wait();
				})));
				let ppid = pinned.parent_pid();
				let unhooked = AFTER_PARENT_PID.take();
				let probed = unhooked.is_none();
				if let Some(reap) = unhooked {
					reap();
				}
				assert_eq!(with_pidfd, errno == 0, "errno {errno}: a pidfd pin only with 0");
				assert_eq!(before, Some(me), "errno {errno}: this process is the parent");
				assert!(probed, "errno {errno}: parent_pid reached its read");
				assert_eq!(ppid, None, "errno {errno}: reaped process gives no parent pid");
			}
		}

		/// `pidfd_send_signal(fd, 0)` returns `EPERM` when the target still
		/// exists (running or zombie) but the caller lacks permission to signal
		/// it, and `ESRCH` only once the task is reaped. `holds_identity` (and
		/// so `group_id` and `holds_group`) must treat `EPERM` as still holding
		/// and `ESRCH` as gone. Skipped where the system gives no pidfd.
		#[test]
		fn pidfd_probe_eperm_still_holds_identity_and_group() {
			let mut child = Command::new("sleep")
				.arg("30")
				.spawn()
				.expect("spawn sleep");
			let child_pid = i32::try_from(child.id()).unwrap();
			let pinned = Process::from_pid(child_pid).expect("pin running sleep");
			if pinned.pidfd.is_none() {
				let _ = child.kill();
				let _ = child.wait();
				eprintln!("skipping: pidfd_open gives no pidfd here");
				return;
			}
			// SAFETY: plain syscall without pointer arguments.
			let expected_pgid = unsafe { libc::getpgid(child_pid) };
			assert!(expected_pgid > 0, "sleep has a process group");

			let (group_on_eperm, holds_on_eperm) = {
				let _eperm = fail_pidfd_probes(libc::EPERM);
				(pinned.group_id(), pinned.holds_group(expected_pgid))
			};
			let (group_on_esrch, holds_on_esrch) = {
				let _esrch = fail_pidfd_probes(libc::ESRCH);
				(pinned.group_id(), pinned.holds_group(expected_pgid))
			};

			let _ = child.kill();
			let _ = child.wait();

			assert_eq!(group_on_eperm, Some(expected_pgid), "EPERM from pidfd probe keeps group id");
			assert!(holds_on_eperm, "EPERM from pidfd probe holds the group");
			assert_eq!(group_on_esrch, None, "ESRCH from pidfd probe drops group id");
			assert!(!holds_on_esrch, "ESRCH from pidfd probe drops the group");
		}
	}
}

#[cfg(target_os = "macos")]
mod platform {
	use std::{
		collections::{HashMap, HashSet},
		ptr,
	};

	use omp_builtins::proc_sys as sys;

	use super::ProcessStatus;

	/// macOS does not expose pidfds; identity is pinned via the kernel-reported
	/// process start time so a recycled PID does not silently impersonate the
	/// original target.
	#[derive(Clone)]
	pub struct Process {
		pid:          i32,
		start_tvsec:  u64,
		start_tvusec: u64,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let info = sys::bsdinfo(pid)?;
			if i32::try_from(info.pbi_pid).ok()? != pid {
				return None;
			}
			Some(Self { pid, start_tvsec: info.pbi_start_tvsec, start_tvusec: info.pbi_start_tvusec })
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		pub fn children(&self) -> Vec<Self> {
			if self.live_bsdinfo().is_none() {
				return Vec::new();
			}
			// `proc_listchildpids` (the obvious choice) is broken on recent macOS
			// kernels when queried for the *calling* process — it returns one byte
			// of padding regardless of how many children the process actually
			// has, so a process can never list its own descendants. Confirmed
			// on darwin 25.4 from C, Rust, and Bun callers via
			// `proc_listchildpids(getpid(), …)`, while `ps -P` and `pgrep -P`
			// still see the same children. Walk the whole pid table via
			// `proc_listallpids` and filter on `pbi_ppid` instead; this is the
			// same approach we already use for `find_by_path` and that the
			// Windows implementation uses via Toolhelp snapshots.
			let tree = build_process_tree();
			Self::children_from_tree(self.pid, &tree)
		}

		pub fn parent_pid(&self) -> Option<i32> {
			let info = self.live_bsdinfo()?;
			i32::try_from(info.pbi_ppid).ok().filter(|ppid| *ppid > 0)
		}

		pub fn args(&self) -> Vec<String> {
			if self.live_bsdinfo().is_none() {
				return Vec::new();
			}
			sys::args(self.pid)
		}

		pub fn executable_name(&self) -> Option<String> {
			self.live_bsdinfo()?;
			let mut path = [0u8; sys::PATH_CAPACITY];
			let path = sys::executable_path(self.pid, &mut path)?;
			// proc_pidpath takes a numeric PID, not a stable process reference.
			self.live_bsdinfo()?;
			let name = path.rsplit(|&byte| byte == b'/').next()?;
			Some(std::str::from_utf8(name).ok()?.to_owned())
		}

		pub fn kill(&self, signal: i32) -> bool {
			// Re-validate identity right before signaling. There is no atomic
			// "kill iff start_time matches" primitive on macOS, so a vanishingly
			// small window remains between this check and the syscall — but
			// matching against the recorded `(pid, start_tvsec, start_tvusec)`
			// triple eliminates the PID-reuse race in every practical case.
			if self.live_bsdinfo().is_none() {
				return false;
			}
			// SAFETY: `kill` takes integer identifiers by value and does not
			// access caller-owned memory.
			unsafe { libc::kill(self.pid, signal) == 0 }
		}

		pub fn group_id(&self) -> Option<i32> {
			let info = self.live_bsdinfo()?;
			i32::try_from(info.pbi_pgid).ok().filter(|pgid| *pgid > 0)
		}

		/// Whether this pinned process still holds process group `pgid` in the
		/// kernel, running or as an unreaped zombie. While an unreaped zombie
		/// stays in `pgid`, XNU keeps the group alive and cannot recycle its id.
		pub fn holds_group(&self, pgid: i32) -> bool {
			if pgid <= 0 {
				return false;
			}
			let Some(info) = sys::bsdinfo_including_zombies(self.pid) else {
				return false;
			};
			info.pbi_start_tvsec == self.start_tvsec
				&& info.pbi_start_tvusec == self.start_tvusec
				&& i32::try_from(info.pbi_pgid).ok() == Some(pgid)
		}

		/// Walk the descendant tree in post-order (leaves first), de-duplicating
		/// by PID so concurrent reparenting cannot trap us in a cycle.
		pub fn descendants(&self) -> Vec<Self> {
			// One process-table snapshot per walk — building it inside the
			// recursion would re-scan every pid for every visited node,
			// producing an `O(N · D)` kernel call pattern. Mirrors the Windows
			// implementation.
			let tree = build_process_tree();
			let mut out = Vec::new();
			let mut visited = HashSet::new();
			visited.insert(self.pid);
			Self::collect_descendants_from_tree(self.pid, &tree, &mut visited, &mut out);
			out
		}

		fn children_from_tree(parent: i32, tree: &HashMap<i32, Vec<i32>>) -> Vec<Self> {
			let Some(child_pids) = tree.get(&parent) else {
				return Vec::new();
			};
			child_pids
				.iter()
				.copied()
				.filter_map(Self::from_pid)
				.collect()
		}

		fn collect_descendants_from_tree(
			parent: i32,
			tree: &HashMap<i32, Vec<i32>>,
			visited: &mut HashSet<i32>,
			out: &mut Vec<Self>,
		) {
			let Some(child_pids) = tree.get(&parent) else {
				return;
			};
			for &child_pid in child_pids {
				if !visited.insert(child_pid) {
					continue;
				}
				let Some(child) = Self::from_pid(child_pid) else {
					continue;
				};
				// Post-order: grandchildren first, so leaf processes get signalled
				// before their parents during tree termination.
				Self::collect_descendants_from_tree(child_pid, tree, visited, out);
				out.push(child);
			}
		}

		pub fn status(&self) -> ProcessStatus {
			if self.live_bsdinfo().is_some() {
				ProcessStatus::Running
			} else {
				ProcessStatus::Exited
			}
		}

		/// Resolves once the process exits, through a kqueue `NOTE_EXIT`
		/// filter.
		pub async fn exited(&self) -> std::io::Result<()> {
			use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

			// SAFETY: `kqueue` takes no arguments; a negative result is an error.
			let kq = unsafe { libc::kqueue() };
			if kq < 0 {
				return Err(std::io::Error::last_os_error());
			}
			// SAFETY: `kq` is a fresh descriptor nothing else owns.
			let kq = unsafe { OwnedFd::from_raw_fd(kq) };
			// Scoped so the raw record (its `udata` is a `*mut c_void`) is gone
			// before the await below; holding it would make this future `!Send`.
			let registered = {
				let change = libc::kevent {
					ident:  self.pid as libc::uintptr_t,
					filter: libc::EVFILT_PROC,
					flags:  libc::EV_ADD | libc::EV_ONESHOT,
					fflags: libc::NOTE_EXIT,
					data:   0,
					udata:  ptr::null_mut(),
				};
				// SAFETY: `change` is one initialized change record; with no event
				// buffer the call only registers it and the null timeout is unused.
				unsafe {
					libc::kevent(kq.as_raw_fd(), &raw const change, 1, ptr::null_mut(), 0, ptr::null())
				}
			};
			if registered < 0 {
				let err = std::io::Error::last_os_error();
				// No such process: it is already gone.
				return (err.raw_os_error() == Some(libc::ESRCH)).ok_or(err);
			}
			// The pid may have been reused before the filter was registered, in
			// which case it watches another process; confirm identity after.
			if self.status() != ProcessStatus::Running {
				return Ok(());
			}
			// SAFETY: the `OwnedFd` keeps the kqueue open and unchanged for the
			// `AsyncFd`'s lifetime.
			let kq = unsafe {
				tokio::io::unix::AsyncFd::register_with_interest(kq, tokio::io::Interest::READABLE)
			}?;
			let _ready = kq.readable().await?;
			Ok(())
		}

		/// Returns the current `proc_bsdinfo` only if it still describes the same
		/// process this reference was opened on — i.e. the start time has not
		/// changed.
		fn live_bsdinfo(&self) -> Option<libc::proc_bsdinfo> {
			let info = sys::bsdinfo(self.pid)?;
			if info.pbi_start_tvsec == self.start_tvsec && info.pbi_start_tvusec == self.start_tvusec {
				Some(info)
			} else {
				None
			}
		}
	}

	/// Build a `ppid -> [pids]` map from a one-shot scan of `proc_listallpids`.
	///
	/// Used as the foundation of `Process::children` and `Process::descendants`
	/// on macOS where `proc_listchildpids` returns no children for self-queries.
	pub(super) fn build_process_tree() -> HashMap<i32, Vec<i32>> {
		let pids = sys::pids();
		let mut tree: HashMap<i32, Vec<i32>> = HashMap::with_capacity(pids.len() / 2);
		for pid in pids {
			let Some(info) = sys::bsdinfo(pid) else {
				continue;
			};
			let Ok(ppid) = i32::try_from(info.pbi_ppid) else {
				continue;
			};
			if ppid <= 0 {
				continue;
			}
			tree.entry(ppid).or_default().push(pid);
		}
		tree
	}

	/// Find processes whose libproc-reported executable path equals `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		let mut path = [0u8; sys::PATH_CAPACITY];
		sys::pids()
			.into_iter()
			.filter(|pid| *pid > 0 && sys::executable_path(*pid, &mut path) == Some(target.as_bytes()))
			.filter_map(Process::from_pid)
			.collect()
	}
}
#[cfg(target_os = "windows")]
mod platform {
	use std::{
		collections::{HashMap, HashSet},
		ffi::OsStr,
		os::windows::{ffi::OsStrExt, io::OwnedHandle},
		sync::Arc,
	};

	use omp_builtins::proc_sys as sys;
	use smallvec::SmallVec;

	use super::ProcessStatus;

	const PROCESS_REFERENCE_ACCESS: u32 =
		sys::PROCESS_TERMINATE | sys::PROCESS_QUERY_LIMITED_INFORMATION | sys::SYNCHRONIZE;

	#[derive(Clone)]
	/// Stable Windows process reference backed by an owned process handle plus
	/// the kernel-reported creation time, which pins identity even if the PID is
	/// recycled while we hold the handle.
	pub struct Process {
		pid:           i32,
		handle:        Arc<OwnedHandle>,
		creation_time: u64,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let handle =
				Arc::new(sys::open_process(u32::try_from(pid).ok()?, PROCESS_REFERENCE_ACCESS)?);
			let creation_time = sys::process_times(&handle)?.0;
			Some(Self { pid, handle, creation_time })
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		pub fn parent_pid(&self) -> Option<i32> {
			sys::parent_pid(&self.handle)
		}

		/// Read through the pinned handle, so it is always this process's
		/// command line even after the pid is reused.
		pub fn args(&self) -> Vec<String> {
			sys::command_line(&self.handle)
				.map_or_default(|command_line| sys::split_command_line(&command_line))
		}

		pub fn executable_name(&self) -> Option<String> {
			if self.status() != ProcessStatus::Running {
				return None;
			}
			let mut path = [0u16; 260];
			let mut long_path;
			let image = if let Some(image) = sys::image_path(&self.handle, &mut path) {
				image
			} else {
				long_path = vec![0u16; 32_768];
				sys::image_path(&self.handle, &mut long_path)?
			};
			// The pinned handle cannot see a process that reused this PID.
			if self.status() != ProcessStatus::Running {
				return None;
			}
			let name = image
				.rsplit(|&unit| unit == u16::from(b'\\') || unit == u16::from(b'/'))
				.next()?;
			String::from_utf16(name).ok()
		}

		pub fn children(&self) -> Vec<Self> {
			let tree = build_process_tree();
			self.children_from_tree(&tree)
		}

		/// Walk the entire descendant tree using a single Toolhelp snapshot.
		///
		/// `children()` recursing per-node would re-snapshot the whole process
		/// table for every visited descendant, making tree termination
		/// `O(N · D)` snapshots. One snapshot per termination wave is enough.
		pub fn descendants(&self) -> Vec<Self> {
			let tree = build_process_tree();
			let Ok(root) = u32::try_from(self.pid) else {
				return Vec::new();
			};
			let mut visited: HashSet<u32> = HashSet::new();
			visited.insert(root);
			let mut out = Vec::new();
			self.collect_descendants_from_tree(&tree, &mut visited, &mut out);
			out
		}

		/// The running process `child_pid`, when it really is a child of
		/// `self`. Windows never rewrites the parent id recorded for a process
		/// whose parent exited, so such an orphan is listed as a child of
		/// whichever process reuses that pid. A real child cannot have been
		/// created before its parent; an orphan older than `self` can.
		fn child(&self, child_pid: u32) -> Option<Self> {
			let child = Self::from_pid(i32::try_from(child_pid).ok()?)?;
			(child.creation_time >= self.creation_time && child.status() == ProcessStatus::Running)
				.then_some(child)
		}

		pub(super) fn children_from_tree(
			&self,
			tree: &HashMap<u32, SmallVec<[u32; 4]>>,
		) -> Vec<Self> {
			let Ok(pid_u32) = u32::try_from(self.pid) else {
				return Vec::new();
			};
			tree
				.get(&pid_u32)
				.into_iter()
				.flatten()
				.filter_map(|&child_pid| self.child(child_pid))
				.collect()
		}

		fn collect_descendants_from_tree(
			&self,
			tree: &HashMap<u32, SmallVec<[u32; 4]>>,
			visited: &mut HashSet<u32>,
			out: &mut Vec<Self>,
		) {
			let Some(children) = u32::try_from(self.pid).ok().and_then(|pid| tree.get(&pid)) else {
				return;
			};
			for &child_pid in children {
				if !visited.insert(child_pid) {
					continue;
				}
				let Some(child) = self.child(child_pid) else {
					continue;
				};
				// Post-order: collect grandchildren first so leaves are signalled
				// before their parents during tree termination.
				child.collect_descendants_from_tree(tree, visited, out);
				out.push(child);
			}
		}

		/// The handle pins the original kernel process object even after the
		/// pid is recycled, so this cannot hit a different process.
		pub fn kill(&self, _signal: i32) -> bool {
			sys::terminate(&self.handle)
		}

		pub const fn group_id() -> Option<i32> {
			None
		}

		pub fn status(&self) -> ProcessStatus {
			if sys::has_exited(&self.handle) {
				ProcessStatus::Exited
			} else {
				ProcessStatus::Running
			}
		}

		/// Resolves once the process exits, through a thread-pool wait on the
		/// process handle, so no thread is parked per waiter.
		pub async fn exited(&self) -> std::io::Result<()> {
			sys::exited(Arc::clone(&self.handle)).await
		}
	}

	/// Build a map of `parent_pid` -> [`child_pids`] for all processes.
	fn build_process_tree() -> HashMap<u32, SmallVec<[u32; 4]>> {
		let mut tree: HashMap<u32, SmallVec<[u32; 4]>> = HashMap::new();
		for entry in sys::processes() {
			tree.entry(entry.ppid).or_default().push(entry.pid);
		}
		tree
	}

	/// Find processes whose `QueryFullProcessImageNameW` result equals `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		let target: Vec<u16> = OsStr::new(target).encode_wide().collect();
		let mut path = vec![0u16; 32_768];
		sys::processes()
			.filter(|entry| {
				sys::open_process(entry.pid, sys::PROCESS_QUERY_LIMITED_INFORMATION)
					.is_some_and(|handle| sys::image_path(&handle, &mut path) == Some(&target[..]))
			})
			.filter_map(|entry| Process::from_pid(i32::try_from(entry.pid).ok()?))
			.collect()
	}
}

/// Stable process reference.
#[derive(Clone)]
pub struct Process {
	inner: platform::Process,
}

impl Process {
	/// Open a stable process reference from a PID.
	pub fn from_pid(pid: i32) -> Option<Self> {
		platform::Process::from_pid(pid).map(Self::from_inner)
	}

	/// Open stable process references whose executable path matches exactly.
	pub fn from_path(path: String) -> Vec<Self> {
		platform::find_by_path(&path)
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// Operating-system process identifier for this process reference.
	#[must_use]
	pub const fn pid(&self) -> i32 {
		self.inner.pid()
	}

	/// Parent process id for this process, when available.
	#[must_use]
	pub fn ppid(&self) -> Option<i32> {
		self.inner.parent_pid()
	}

	/// Launch arguments for this process.
	#[must_use]
	pub fn args(&self) -> Vec<String> {
		self.inner.args()
	}

	/// Basename of the running process's OS executable image, not `argv[0]`.
	/// Returns `None` when the image is unreadable or the process has exited.
	#[must_use]
	pub fn executable_name(&self) -> Option<String> {
		self.inner.executable_name()
	}

	/// Send `signal` to this process only, through its pinned identity, so it
	/// never reaches a process that reused the pid after this one was reaped.
	/// On Windows the process is terminated whatever `signal` is.
	pub fn signal(&self, signal: i32) -> bool {
		self.inner.kill(signal)
	}

	/// Send `signal` to this process and its descendants, children first.
	///
	/// On Linux and macOS the signal is forwarded as-is. On Windows there is no
	/// signal abstraction, so the `signal` argument is ignored and the entire
	/// tree is hard-killed via `TerminateProcess`. Defaults to the POSIX
	/// hard-kill signal.
	#[must_use]
	pub fn kill_tree(&self, signal: Option<i32>) -> u32 {
		self.signal_tree(signal.unwrap_or(KILL_SIGNAL))
	}

	/// Process group id for this process, when supported by the platform.
	#[cfg(target_os = "windows")]
	#[must_use]
	pub const fn group_id(&self) -> Option<i32> {
		platform::Process::group_id()
	}

	#[cfg(not(target_os = "windows"))]
	#[must_use]
	pub fn group_id(&self) -> Option<i32> {
		self.inner.group_id()
	}

	/// Whether this pinned process still holds `pgid` in the kernel, running
	/// or as an unreaped zombie.
	#[cfg(not(target_os = "windows"))]
	fn holds_group(&self, pgid: i32) -> bool {
		self.inner.holds_group(pgid)
	}

	#[cfg(target_os = "windows")]
	const fn holds_group(&self, _pgid: i32) -> bool {
		false
	}

	/// Direct children of this process as stable process references.
	pub fn children(&self) -> Vec<Self> {
		self
			.inner
			.children()
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// Current status of this process reference.
	#[must_use]
	pub fn status(&self) -> ProcessStatus {
		self.inner.status()
	}

	/// Gracefully terminate this process and its descendants.
	///
	/// Sends `TERM_SIGNAL` to the optional process group, every live descendant,
	/// and the root, then optionally waits up to `graceful_ms` for the tree to
	/// exit before escalating to `KILL_SIGNAL`. Pass `graceful_ms < 0` to skip
	/// the wait entirely (the polite signal is still emitted). Returns `true`
	/// when the tree has exited by the end of the hard wave's wait window.
	pub async fn terminate_tree(
		&self,
		group: bool,
		graceful_ms: i32,
		timeout_ms: u32,
		ct: CancelToken,
	) -> Result<bool> {
		self
			.terminate_tree_impl(group, graceful_ms, timeout_ms, ct)
			.await
	}

	/// Wait until this process exits, optionally bounded by `timeout`.
	pub async fn wait_for_exit(&self, timeout: Option<Duration>, ct: CancelToken) -> Result<bool> {
		wait_for_exit(self, &[], timeout, ct).await
	}
}

impl Process {
	const fn from_inner(inner: platform::Process) -> Self {
		Self { inner }
	}

	/// Walk the live descendant tree from scratch, children first. Cheap and
	/// idempotent — call it again before each signal wave so grandchildren
	/// spawned during a grace period are not missed.
	pub fn live_descendants(&self) -> Vec<Self> {
		self
			.inner
			.descendants()
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	fn signal_tree(&self, signal: i32) -> u32 {
		self.signal_tree_excluding(signal, &host_protected_pids())
	}

	/// Signal this process and its live descendants (children first), skipping
	/// any pid in `protected`.
	///
	/// `protected` shields the harness itself: a run-cancellation sweep must
	/// never hard-kill the host. On Windows the
	/// descendant tree is derived from raw `th32ParentProcessID` values that
	/// outlive their recorded parent, so a freshly spawned child whose recycled
	/// pid matches the harness's stale parent pid makes the harness enumerate
	/// as a false descendant; `TerminateProcess`-ing it drops the whole session
	/// with no cleanup and no `session_exit` record (#7452, related #4605).
	fn signal_tree_excluding(&self, signal: i32, protected: &HashSet<i32>) -> u32 {
		let descendants = self.signalable_descendants(protected);
		let mut signaled = 0u32;
		// If self leads its own process group, also signal the group — this
		// catches grandchildren reparented to init when their immediate parent
		// died inside the descendant walk.
		if let Some(pgid) = self.group_id()
			&& pgid == self.inner.pid()
		{
			let _ = kill_process_group(pgid, signal);
		}
		for child in &descendants {
			if child.inner.kill(signal) {
				signaled += 1;
			}
		}
		if !protected.contains(&self.pid()) && self.inner.kill(signal) {
			signaled += 1;
		}
		signaled
	}

	/// Live descendants with every protected subtree pruned, not just the exact
	/// protected pids.
	///
	/// The flattened descendant list can contain a protected node (the harness,
	/// on a Windows PID-reuse false-descendant) *together with* that node's real
	/// children, which were collected by recursing through it. Skipping only the
	/// exact protected pid would still terminate those unrelated worker/tool
	/// subprocesses, so drop every node whose recorded parent chain — within the
	/// enumerated set — passes through a protected pid (#7452 review).
	fn signalable_descendants(&self, protected: &HashSet<i32>) -> Vec<Self> {
		let descendants = self.live_descendants();
		let parents: HashMap<i32, i32> = descendants
			.iter()
			.filter_map(|descendant| descendant.ppid().map(|parent| (descendant.pid(), parent)))
			.collect();
		descendants
			.into_iter()
			.filter(|descendant| !pid_in_protected_subtree(descendant.pid(), protected, &parents))
			.collect()
	}

	async fn terminate_tree_impl(
		&self,
		group: bool,
		graceful_ms: i32,
		timeout_ms: u32,
		ct: CancelToken,
	) -> Result<bool> {
		if self.status() != ProcessStatus::Running {
			return Ok(true);
		}

		let mut process_group = if group { self.group_id() } else { None };
		if process_group.is_some_and(|pgid| pgid <= 0 || is_self_process_group(pgid)) {
			process_group = None;
		}
		let protected = host_protected_pids();

		// Capture descendants — and, when targeting a non-self process group,
		// any other live members of that group (such as reparented
		// grandchildren) — before any signal. A group SIGTERM can end the root
		// before the walk, breaking parent links; pinning initial group members
		// also keeps the grace wait and the hard wave's group-liveness check
		// tracking original group members outside the descendant tree.
		let mut descendants = self.signalable_descendants(&protected);
		if let Some(pgid) = process_group {
			let mut seen: HashSet<i32> = descendants.iter().map(Self::pid).collect();
			descendants.extend(capture_group_members(pgid, self.pid(), &protected, &mut seen));
			// The group is signalled by its id, which another group can take once
			// this one is empty: only while `self` still holds it (running or as
			// an unreaped zombie) after the scan. Each member was pinned, then
			// seen in `pgid`, so a root reaped or moved out of the group during
			// the scan drops only the signal by id; the members still get their
			// own signals and are waited for.
			if !self.holds_group(pgid) {
				process_group = None;
			}
		}

		// Polite wave: SIGTERM the group, every captured member, then the root.
		if let Some(pgid) = process_group {
			let _ = kill_process_group(pgid, TERM_SIGNAL);
		}
		for child in &descendants {
			let _ = child.inner.kill(TERM_SIGNAL);
		}
		if !protected.contains(&self.pid()) {
			let _ = self.inner.kill(TERM_SIGNAL);
		}

		// Optional grace wait. A negative `graceful_ms` skips the wait entirely
		// (we still emit the polite signal so cleanup handlers can run before
		// KILL).
		if graceful_ms >= 0 {
			let exited = wait_for_exit(
				self,
				&descendants,
				Some(Duration::from_millis(graceful_ms as u64)),
				ct.clone(),
			)
			.await?;
			if exited {
				return Ok(true);
			}
		}

		// Hard wave. A group id is a pid number, which a new group can take once
		// the last member of this one is reaped: signal the group only while the
		// root or a pinned member captured before TERM still holds it (running
		// or as an unreaped zombie). Pin any newcomer in that still-live group
		// before KILL so the final wait waits for it too. Keep the captured
		// identities: a descendant in its own session that ignored SIGTERM is
		// outside the group and, once the root exits, no longer under it, and a
		// reparented member of the initial group is never under the root. Add
		// anything spawned or re-parented to the root since.
		if let Some(pgid) = process_group
			&& std::iter::once(self)
				.chain(&descendants)
				.any(|member| member.holds_group(pgid))
		{
			let mut seen: HashSet<i32> = descendants.iter().map(Self::pid).collect();
			let newcomers = capture_group_members(pgid, self.pid(), &protected, &mut seen);
			if std::iter::once(self)
				.chain(&descendants)
				.any(|member| member.holds_group(pgid))
			{
				let _ = kill_process_group(pgid, KILL_SIGNAL);
			}
			descendants.extend(newcomers);
		}
		for fresh in self.signalable_descendants(&protected) {
			let known = descendants
				.iter()
				.any(|known| known.pid() == fresh.pid() && known.status() == ProcessStatus::Running);
			if !known {
				descendants.push(fresh);
			}
		}
		for child in &descendants {
			let _ = child.inner.kill(KILL_SIGNAL);
		}
		if !protected.contains(&self.pid()) {
			let _ = self.inner.kill(KILL_SIGNAL);
		}

		wait_for_exit(self, &descendants, Some(Duration::from_millis(u64::from(timeout_ms))), ct)
			.await
	}
}

/// Pin live members of `pgid` (excluding `self_pid`, protected pids, and pids
/// already in `seen`), for `group: true` termination.
#[cfg(unix)]
fn capture_group_members(
	pgid: i32,
	self_pid: i32,
	protected: &HashSet<i32>,
	seen: &mut HashSet<i32>,
) -> Vec<Process> {
	let Ok(members) = crate::sys::proc::group_members(pgid) else {
		return Vec::new();
	};
	let mut out = Vec::new();
	for info in members {
		if info.state == crate::sys::proc::ProcState::Zombie
			|| info.pid == self_pid
			|| protected.contains(&info.pid)
			|| !seen.insert(info.pid)
		{
			continue;
		}
		if let Some(process) = Process::from_pid(info.pid)
			&& process.group_id() == Some(pgid)
		{
			out.push(process);
		}
	}
	out
}

#[cfg(not(unix))]
const fn capture_group_members(
	_pgid: i32,
	_self_pid: i32,
	_protected: &HashSet<i32>,
	_seen: &mut HashSet<i32>,
) -> Vec<Process> {
	Vec::new()
}

/// The harness pid — the one process a run-cancellation sweep must never
/// signal.
///
/// On Unix the descendant walk is identity-pinned (pidfd / start-time), so the
/// host can never appear as a false descendant and this set is a harmless
/// no-op safety net. On Windows the descendant tree is derived from raw
/// `th32ParentProcessID` values that survive their recorded parent's death: a
/// freshly spawned child whose recycled pid matches the harness's stale parent
/// pid makes the harness enumerate as a false descendant, so cancelling a
/// timed-out bash run would `TerminateProcess` the host with no cleanup and no
/// `session_exit` record (#7452, related #4605).
///
/// Do not walk the host's numeric parent chain here. On Windows the host's
/// recorded parent pid can itself have been recycled onto the cancellation
/// target; treating that raw pid as protected would spare the hung command and
/// prune all of its descendants from cleanup.
fn host_protected_pids() -> HashSet<i32> {
	i32::try_from(std::process::id()).into_iter().collect()
}

/// True when `pid` is itself protected or descends — within the enumerated
/// `parents` map (pid -> recorded parent pid) — from a protected pid. Used to
/// prune a whole protected subtree from a cancellation sweep so a false
/// descendant of the harness cannot drag the harness's real children into the
/// kill set (#7452).
fn pid_in_protected_subtree(
	pid: i32,
	protected: &HashSet<i32>,
	parents: &HashMap<i32, i32>,
) -> bool {
	let mut current = pid;
	// Bound the walk against a corrupted or cyclic parent chain.
	for _ in 0..256 {
		if protected.contains(&current) {
			return true;
		}
		match parents.get(&current) {
			Some(&parent) if parent != current => current = parent,
			_ => return false,
		}
	}
	false
}

async fn wait_for_exit(
	root: &Process,
	descendants: &[Process],
	timeout: Option<Duration>,
	ct: CancelToken,
) -> Result<bool> {
	ct.heartbeat()?;
	if root.status() != ProcessStatus::Running
		&& descendants
			.iter()
			.all(|process| process.status() != ProcessStatus::Running)
	{
		return Ok(true);
	}

	// A lone process is awaited through the OS exit notification. Polling woke
	// every waiter 20 times a second, and IPC workers wait on their parent for
	// their whole life. Trees still poll: their membership changes.
	if descendants.is_empty()
		&& let Some(result) = wait_for_root_exit(root, timeout, &ct).await
	{
		return result;
	}

	let poll_interval = Duration::from_millis(50);
	let mut elapsed = Duration::ZERO;
	while timeout.is_none_or(|limit| elapsed < limit) {
		let sleep_for =
			timeout.map_or(poll_interval, |limit| limit.saturating_sub(elapsed).min(poll_interval));
		if sleep_for.is_zero() {
			break;
		}
		ct.heartbeat()?;
		tokio::time::sleep(sleep_for).await;
		elapsed += sleep_for;

		if root.status() != ProcessStatus::Running
			&& descendants
				.iter()
				.all(|process| process.status() != ProcessStatus::Running)
		{
			return Ok(true);
		}
	}

	Ok(false)
}

/// Waits for `root` to exit through the platform's exit notification:
/// `Ok(true)` once it exited, `Ok(false)` when `timeout` elapsed first.
/// `None` when no notification could be set up, so the caller polls instead.
async fn wait_for_root_exit(
	root: &Process,
	timeout: Option<Duration>,
	ct: &CancelToken,
) -> Option<Result<bool>> {
	let exited = root.inner.exited();
	let bounded = async {
		match timeout {
			Some(limit) => tokio::time::timeout(limit, exited).await.ok(),
			None => Some(exited.await),
		}
	};
	tokio::select! {
		outcome = bounded => match outcome {
			None => Some(Ok(false)),
			Some(Ok(())) => Some(Ok(true)),
			Some(Err(_)) => None,
		},
		reason = ct.wait() => Some(Err(anyhow::Error::msg(format!("Aborted: {reason:?}")))),
	}
}

/// Send `signal` to the process group `pgid`.
/// Returns false when process groups are unsupported on the platform.
#[allow(clippy::missing_const_for_fn, reason = "Dispatches to platform-specific implementation")]
#[must_use]
pub fn kill_process_group(pgid: i32, signal: i32) -> bool {
	// Defense in depth: refuse to deliver a signal to the harness's own
	// process group. Doing so terminates the harness along with the targets.
	// Callers only ever hold pgids of processes they spawned (never the
	// harness pgid); this catches any future caller that gets that wrong.
	if pgid <= 0 || is_self_process_group(pgid) {
		return false;
	}
	platform_kill_process_group(pgid, signal)
}

#[cfg(unix)]
fn platform_kill_process_group(pgid: i32, signal: i32) -> bool {
	// SAFETY: `kill` takes integer identifiers by value and does not access
	// caller-owned memory. A negative PID is the POSIX process-group form.
	unsafe { libc::kill(-pgid, signal) == 0 }
}

/// Process groups are not exposed on Windows.
#[cfg(not(unix))]
const fn platform_kill_process_group(_pgid: i32, _signal: i32) -> bool {
	false
}

#[cfg(unix)]
fn is_self_process_group(pgid: i32) -> bool {
	// SAFETY: `getpgid(0)` queries the calling process's pgid and does not
	// access caller-owned memory. A return value <= 0 is treated as "unknown",
	// which fails open so the actual signal call decides.
	let self_pgid = unsafe { libc::getpgid(0) };
	self_pgid > 0 && self_pgid == pgid
}

#[cfg(not(unix))]
const fn is_self_process_group(_pgid: i32) -> bool {
	false
}

/// POSIX `SIGTERM` / Windows polite termination sentinel.
pub const TERM_SIGNAL: i32 = 15;

/// POSIX `SIGKILL` / Windows hard-termination sentinel.
pub const KILL_SIGNAL: i32 = 9;

/// A collection of process groups and process trees scheduled for
/// termination together.
///
/// Built incrementally from job records or PTY metadata, then signalled
/// in escalating waves (typically `TERM_SIGNAL` followed by
/// `KILL_SIGNAL` after a grace period). Process-group calls are no-ops
/// on platforms that do not expose process groups.
#[derive(Default)]
pub struct TerminationTargets {
	pgids:     Vec<i32>,
	processes: Vec<Process>,
	seen_pids: HashSet<i32>,
	/// Unix: the targets and every process descended from them, in any group
	/// or session, as of the last wave ([`crate::sys::proc::family`]). The
	/// next wave starts from it, so a member a TERM orphaned (a debugger's
	/// stopped inferior, a `setsid` daemon) still gets the KILL.
	#[cfg(unix)]
	family:    Vec<crate::sys::proc::ProcInfo>,
}

impl TerminationTargets {
	/// Create an empty target set.
	#[must_use]
	pub fn new() -> Self {
		Self::default()
	}

	/// Record a process group id. Duplicates are ignored.
	pub fn add_pgid(&mut self, pgid: i32) {
		if pgid > 0 && !self.pgids.contains(&pgid) {
			self.pgids.push(pgid);
		}
	}

	/// Record a pid. Duplicates are ignored. If the pid is alive, opens
	/// a stable [`Process`] reference so the descendant tree can be
	/// killed even if the original pid is reused later.
	///
	/// Prefer [`add_process`](Self::add_process) when the caller already holds a
	/// [`Process`] captured at spawn time: opening by pid here loses the
	/// original identity if the pid was recycled between the child exiting
	/// and this call.
	pub fn add_pid(&mut self, pid: i32) {
		if self.seen_pids.insert(pid)
			&& let Some(process) = Process::from_pid(pid)
		{
			self.processes.push(process);
		}
	}

	/// Record a pre-pinned [`Process`] handle. Duplicates (by pid) are ignored.
	///
	/// This is the correct entry point when the caller captured the handle at
	/// spawn time — the handle already pins OS-level identity, so no `from_pid`
	/// re-open (and its PID-reuse race) is needed at cancellation time.
	pub fn add_process(&mut self, process: Process) {
		if self.seen_pids.insert(process.pid()) {
			self.processes.push(process);
		}
	}

	/// True when no targets have been recorded.
	#[must_use]
	pub const fn is_empty(&self) -> bool {
		self.pgids.is_empty() && self.processes.is_empty()
	}

	/// Send `signal` to every recorded target. Failures are swallowed:
	/// targets routinely exit between collection and signalling, and
	/// the caller's policy is "best effort".
	///
	/// On Unix each wave first takes the targets' whole family from one scan
	/// of the process table (starting from the previous wave's), then signals
	/// the groups and every member outside them, and continues the stopped
	/// ones; elsewhere it signals each process tree.
	pub fn signal(&mut self, signal: i32) {
		#[cfg(unix)]
		self.refresh_family();
		for &pgid in &self.pgids {
			let _ = kill_process_group(pgid, signal);
		}
		#[cfg(unix)]
		crate::sys::proc::signal_each(
			self.family.iter().filter(|p| !self.pgids.contains(&p.pgid)),
			signal,
		);
		#[cfg(not(unix))]
		for process in &self.processes {
			let _ = process.signal_tree(signal);
		}
	}

	/// Re-take [`TerminationTargets::family`] from the recorded processes
	/// still running, the members of the recorded groups, and the previous
	/// family.
	#[cfg(unix)]
	fn refresh_family(&mut self) {
		use crate::sys::proc;
		let Ok(table) = proc::list() else {
			return;
		};
		let mut roots: Vec<proc::ProcInfo> = table
			.iter()
			.filter(|p| self.pgids.contains(&p.pgid) && !is_self_process_group(p.pgid))
			.cloned()
			.collect();
		for process in &self.processes {
			// Still running after the scan: its pid named it during the scan.
			if process.status() == ProcessStatus::Running
				&& let Some(p) = table.iter().find(|p| p.pid == process.pid())
			{
				roots.push(p.clone());
			}
		}
		roots.append(&mut self.family);
		self.family = proc::family(&table, &roots);
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The harness pid must be the only protected pid. Including its recorded
	/// parent would be unsafe on Windows: that stale numeric pid can have been
	/// recycled onto the timed-out command, causing cancellation to spare the
	/// hung target and its whole subtree.
	#[test]
	fn host_protected_pids_includes_self() {
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		assert_eq!(
			host_protected_pids(),
			HashSet::from([self_pid]),
			"only the harness pid may be protected from cancellation sweeps",
		);
	}

	/// Regression test for #7452: a cancellation sweep must never signal the
	/// protected host pid, even when it is enumerated as the sweep root. On
	/// Windows a recycled pid can make the harness surface as
	/// a false descendant of a just-spawned child; `TerminateProcess`-ing it
	/// killed the whole session with no `session_exit` record. The observable
	/// defense — provable cross-platform — is that `signal_tree_excluding`
	/// leaves a protected pid untouched.
	#[cfg(unix)]
	#[test]
	fn signal_tree_spares_protected_pids() {
		use std::{process::Command, thread, time::Duration};

		let mut child = Command::new("sleep")
			.arg("30")
			.spawn()
			.expect("spawn sleep");
		let child_pid = i32::try_from(child.id()).expect("child pid fits in i32");
		let root = Process::from_pid(child_pid).expect("pin child");

		// Treat the child's pid as protected (standing in for the harness/an
		// ancestor). The sweep must refuse to signal it.
		let protected: HashSet<i32> = HashSet::from([child_pid]);
		let signaled = root.signal_tree_excluding(KILL_SIGNAL, &protected);
		assert_eq!(signaled, 0, "a protected root must never be signalled");

		// The protected process is still alive after the sweep.
		thread::sleep(Duration::from_millis(50));
		assert_eq!(
			root.status(),
			ProcessStatus::Running,
			"a protected pid must survive a cancellation sweep",
		);

		// With no protection the same sweep reaps it — proves the skip is what
		// spared it, not a dead target.
		let reaped = root.signal_tree_excluding(KILL_SIGNAL, &HashSet::new());
		assert!(reaped >= 1, "an unprotected root must be signalled");
		let _ = child.wait();
	}

	/// Regression test for the #7453 review: pruning a protected node must drop
	/// its whole subtree, not just the exact protected pid. A Windows PID-reuse
	/// false-descendant collects the harness together with the harness's real
	/// children (LSP servers, worker/tool subprocesses); skipping only the host
	/// pid would still terminate those. `pid_in_protected_subtree` walks the
	/// enumerated parent map so any node under a protected pid is excluded.
	#[test]
	fn protected_subtree_is_pruned_not_just_the_pid() {
		// root(1) -> host(2, protected) -> worker(3); root(1) -> real_child(4).
		let parents: HashMap<i32, i32> = HashMap::from([(2, 1), (3, 2), (4, 1)]);
		let protected: HashSet<i32> = HashSet::from([2]);

		assert!(
			pid_in_protected_subtree(2, &protected, &parents),
			"the protected node itself must be excluded",
		);
		assert!(
			pid_in_protected_subtree(3, &protected, &parents),
			"a child collected through the protected node must be excluded too",
		);
		assert!(
			!pid_in_protected_subtree(4, &protected, &parents),
			"a real child of the sweep root must still be signalled",
		);
		assert!(
			!pid_in_protected_subtree(1, &protected, &parents),
			"the sweep root must not be pruned",
		);
	}

	/// Windows keeps the parent pid an orphan recorded, so after its parent
	/// exits the orphan is listed under whichever later process reuses that
	/// pid. The walk must not adopt it: an older process cannot be the child of
	/// a newer one, and a cancellation sweep would otherwise terminate an
	/// unrelated program.
	#[cfg(windows)]
	#[test]
	fn descendant_walk_skips_processes_older_than_their_listed_parent() {
		use std::{process::Command, thread, time::Duration};

		let spawn = || {
			Command::new("ping")
				.args(["-n", "30", "127.0.0.1"])
				.stdout(std::process::Stdio::null())
				.spawn()
				.expect("spawn sleeper")
		};
		let mut older = spawn();
		// Creation times have coarse granularity; keep the two apart.
		thread::sleep(Duration::from_millis(50));
		let mut newer = spawn();
		let (older_pid, newer_pid) = (older.id(), newer.id());
		let pin = |pid: u32| platform::Process::from_pid(i32::try_from(pid).unwrap()).unwrap();

		// A snapshot in which the older process names the newer one as its
		// parent, as it would after its own parent exited and the pid was reused.
		let tree = HashMap::from([(newer_pid, smallvec::SmallVec::from_slice(&[older_pid]))]);
		assert!(
			pin(newer_pid).children_from_tree(&tree).is_empty(),
			"an older process is not a child"
		);

		// The same entry is accepted when the listed child is newer.
		let tree = HashMap::from([(older_pid, smallvec::SmallVec::from_slice(&[newer_pid]))]);
		let children = pin(older_pid).children_from_tree(&tree);
		assert_eq!(
			children
				.iter()
				.map(platform::Process::pid)
				.collect::<Vec<_>>(),
			[i32::try_from(newer_pid).unwrap()]
		);

		let _ = older.kill();
		let _ = newer.kill();
		let _ = older.wait();
		let _ = newer.wait();
	}

	#[test]
	fn executable_name_matches_current_image() {
		let pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let process = Process::from_pid(pid).expect("pin self");
		let image = std::env::current_exe().expect("current executable");
		assert_eq!(
			process.executable_name().as_deref(),
			image.file_name().and_then(std::ffi::OsStr::to_str)
		);
	}

	/// `kill_process_group` is the last line of defense: even if a future
	/// caller manages to feed the harness's own pgid into the signal path,
	/// this wrapper must refuse to deliver the signal.
	#[cfg(unix)]
	#[test]
	fn kill_process_group_refuses_self_pgroup() {
		// SAFETY: `getpgid(0)` queries the calling process and does not touch
		// caller-owned memory.
		let self_pgid = unsafe { libc::getpgid(0) };
		assert!(self_pgid > 0, "getpgid(0) failed");
		assert!(
			!kill_process_group(self_pgid, TERM_SIGNAL),
			"kill_process_group must refuse the harness pgid; otherwise the test process would have \
			 been SIGTERMed",
		);
		assert!(
			!kill_process_group(0, TERM_SIGNAL),
			"kill_process_group must reject non-positive pgids",
		);
	}

	/// Regression test for the macOS `proc_listchildpids` brokenness: on
	/// darwin 25.4+ the kernel returns no entries when a process queries its
	/// own children via that API, so `Process::descendants` produced an empty
	/// list and termination cleanup silently became a no-op. The replacement
	/// path scans `proc_listallpids` and groups by `pbi_ppid`, which actually
	/// works. Linux has always worked via `/proc`.
	#[cfg(unix)]
	#[test]
	fn descendants_includes_freshly_spawned_child() {
		use std::{process::Command, thread, time::Duration};

		let mut child = Command::new("sleep")
			.arg("10")
			.spawn()
			.expect("spawn sleep");
		let child_pid = i32::try_from(child.id()).expect("child pid fits in i32");

		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let harness = Process::from_pid(self_pid).expect("harness Process ref");

		// Allow a few polling iterations so the kernel's process-table query
		// settles on a loaded host. proc_listallpids reflects newly forked pids
		// within milliseconds in practice; 1s is a comfortable upper bound.
		let mut found = false;
		for _ in 0..40 {
			if harness
				.live_descendants()
				.iter()
				.any(|descendant| descendant.pid() == child_pid)
			{
				found = true;
				break;
			}
			thread::sleep(Duration::from_millis(25));
		}

		let _ = child.kill();
		let _ = child.wait();

		assert!(
			found,
			"freshly spawned child pid {child_pid} must appear in `live_descendants` so the \
			 cancellation cleanup can reach it; this regressed on macOS when the walk relied on the \
			 broken `proc_listchildpids`",
		);
	}

	/// `TerminationTargets::add_process` must accept a pre-pinned handle
	/// without going through `Process::from_pid`, so a caller that pinned the
	/// handle at spawn time avoids the PID-reuse race.
	#[cfg(unix)]
	#[test]
	fn add_process_bypasses_from_pid_lookup() {
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let pinned = Process::from_pid(self_pid).expect("pin self");

		let mut targets = TerminationTargets::new();
		targets.add_process(pinned.clone());
		assert!(!targets.is_empty(), "add_process must record the pinned handle");

		// Adding the same pid again through either entry point must dedupe:
		// otherwise every wave in `terminate_run` would re-signal the same
		// tree N times.
		targets.add_process(pinned);
		targets.add_pid(self_pid);
		assert_eq!(targets.processes.len(), 1, "duplicate pids must be deduped");
	}

	/// `wait_for_exit` on a lone process resolves when it exits, reports a
	/// timeout as `false`, and surfaces cancellation as an abort error.
	#[tokio::test(flavor = "multi_thread")]
	async fn wait_for_exit_resolves_times_out_and_aborts() {
		use std::process::Command;

		#[cfg(unix)]
		let mut child = Command::new("sleep")
			.arg("30")
			.spawn()
			.expect("spawn sleep");
		#[cfg(windows)]
		let mut child = Command::new("ping")
			.args(["-n", "30", "127.0.0.1"])
			.stdout(std::process::Stdio::null())
			.spawn()
			.expect("spawn sleeper");
		let process = Process::from_pid(i32::try_from(child.id()).unwrap()).expect("pin child");

		let waited = process
			.wait_for_exit(Some(Duration::from_millis(100)), CancelToken::default())
			.await
			.expect("bounded wait");
		assert!(!waited, "a running process times out");

		let aborted = process
			.wait_for_exit(None, CancelToken::new(Some(100)))
			.await
			.expect_err("an expired token aborts the wait");
		assert_eq!(aborted.to_string(), "Aborted: Timeout");

		let waiter = {
			let process = process.clone();
			tokio::spawn(async move {
				process
					.wait_for_exit(Some(Duration::from_secs(20)), CancelToken::default())
					.await
			})
		};
		tokio::time::sleep(Duration::from_millis(50)).await;
		child.kill().expect("kill child");
		let exited = tokio::time::timeout(Duration::from_secs(5), waiter)
			.await
			.expect("the wait ends promptly after exit")
			.expect("waiter task")
			.expect("wait result");
		assert!(exited, "exit resolves the wait");
		let _ = child.wait();
	}

	/// Where the system gives no pidfd (`pidfd_open` fails with `ENOSYS`
	/// before Linux 5.3, or with `EPERM` under a seccomp or LSM filter), a
	/// process is pinned by its start time instead of not at all: it opens,
	/// `kill_tree` finds its child and kills both, and the reaped root then
	/// reads as exited, as with a pidfd.
	#[cfg(target_os = "linux")]
	#[test]
	fn without_a_pidfd_a_process_is_pinned_by_its_start_time() {
		use std::{
			io::{BufRead as _, BufReader},
			os::unix::process::ExitStatusExt as _,
			process::{Command, Stdio},
			thread,
			time::Instant,
		};

		for errno in [libc::ENOSYS, libc::EPERM] {
			let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
			// The root `exec`s a second sleep once its child is gone: when the
			// KILL to the child lands first, the root does not leave `wait` and
			// exit by itself before its own KILL arrives, so only that KILL
			// ends it.
			let mut root = Command::new("sh")
				.args(["-c", "sleep 30 & echo $!; wait; exec sleep 30"])
				.stdout(Stdio::piped())
				.spawn()
				.expect("spawn sh");
			let mut line = String::new();
			BufReader::new(root.stdout.take().unwrap())
				.read_line(&mut line)
				.unwrap();
			let sleep_pid: i32 = line.trim().parse().unwrap();
			let pinned = Process::from_pid(i32::try_from(root.id()).unwrap());
			let sleep = Process::from_pid(sleep_pid);
			let (Some(pinned), Some(sleep)) = (pinned, sleep) else {
				let _ = root.kill();
				let _ = root.wait();
				panic!("errno {errno}: a running process is pinned without a pidfd");
			};
			let killed = pinned.kill_tree(Some(KILL_SIGNAL));
			let status = root.wait().unwrap();
			let deadline = Instant::now() + Duration::from_secs(5);
			while sleep.status() == ProcessStatus::Running && Instant::now() < deadline {
				thread::sleep(Duration::from_millis(10));
			}
			assert!(killed >= 2, "errno {errno}: the root and its sleep are signalled: {killed}");
			assert_eq!(status.signal(), Some(KILL_SIGNAL), "errno {errno}: the root was killed");
			assert_eq!(
				pinned.status(),
				ProcessStatus::Exited,
				"errno {errno}: the reaped root reads as exited"
			);
			assert_eq!(sleep.status(), ProcessStatus::Exited, "errno {errno}: the sleep was killed");
		}
	}

	/// Without a pidfd there is no exit notification to await:
	/// `wait_for_exit` polls the pinned start time instead, timing out on a
	/// running process and resolving once it exits.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn without_a_pidfd_wait_for_exit_polls_the_start_time() {
		for errno in [libc::ENOSYS, libc::EPERM] {
			let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
			let mut child = std::process::Command::new("sleep")
				.arg("30")
				.spawn()
				.expect("spawn sleep");
			let Some(process) = Process::from_pid(i32::try_from(child.id()).unwrap()) else {
				let _ = child.kill();
				let _ = child.wait();
				panic!("errno {errno}: a running process is pinned without a pidfd");
			};
			let exited_early = process
				.wait_for_exit(Some(Duration::from_millis(100)), CancelToken::default())
				.await
				.expect("bounded wait");
			child.kill().expect("kill child");
			let _ = child.wait();
			let exited = process
				.wait_for_exit(Some(Duration::from_secs(5)), CancelToken::default())
				.await
				.expect("bounded wait");
			assert!(!exited_early, "errno {errno}: a running process times out");
			assert!(exited, "errno {errno}: the exit resolves the wait");
		}
	}

	/// A process group id is a pid number, which a new group can take once
	/// the last member of the group is reaped. So the hard wave of
	/// `terminate_tree` signals the root's group only while the root or a
	/// pinned member captured before TERM still holds it (running or as an
	/// unreaped zombie). Here the root exits on TERM, its one descendant
	/// ignores TERM in a session of its own, `stranger` joins `root_pid`'s
	/// group during the grace wait, and `root` is reaped before the hard wave
	/// — leaving no pinned process holding `root_pid`, which is what a reused
	/// group id looks like to the code. The descendant dies; `stranger` does
	/// not.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn the_hard_wave_signals_the_group_only_while_a_pinned_process_is_in_it() {
		use std::{
			io::{BufRead as _, BufReader},
			os::unix::process::CommandExt as _,
			process::{Command, Stdio},
			sync::atomic::{AtomicBool, Ordering},
			time::Instant,
		};

		// 0 keeps `pidfd_open` working: the waves are the same with a pidfd.
		for errno in [libc::ENOSYS, libc::EPERM, 0] {
			let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
			// The root leads a group of its own and exits on TERM; its child
			// ignores TERM in a session of its own.
			let mut root = Command::new("sh")
				.args(["-c", "trap '' TERM; setsid sleep 30 & trap - TERM; echo $!; wait"])
				.process_group(0)
				.stdout(Stdio::piped())
				.spawn()
				.expect("spawn sh");
			let mut line = String::new();
			BufReader::new(root.stdout.take().unwrap())
				.read_line(&mut line)
				.unwrap();
			let detached_pid: i32 = line.trim().parse().unwrap();
			let root_pid = i32::try_from(root.id()).unwrap();
			// The child leaves the root's group once `setsid` runs.
			let deadline = Instant::now() + Duration::from_secs(5);
			// SAFETY: plain syscall without pointer arguments.
			while unsafe { libc::getpgid(detached_pid) } == root_pid && Instant::now() < deadline {
				std::thread::sleep(Duration::from_millis(10));
			}
			let pinned = Process::from_pid(root_pid);
			let detached = Process::from_pid(detached_pid);
			let (Some(pinned), Some(detached)) = (pinned, detached) else {
				let _ = root.kill();
				let _ = root.wait();
				panic!("errno {errno}: running processes are pinned");
			};
			let term_done = AtomicBool::new(false);
			let (term_res, (mut stranger, spawned_before_done)) = tokio::join!(
				async {
					let res = pinned
						.terminate_tree(true, 600, 5_000, CancelToken::default())
						.await;
					term_done.store(true, Ordering::Release);
					res
				},
				async {
					let exit_deadline = Instant::now() + Duration::from_secs(2);
					while pinned.status() == ProcessStatus::Running && Instant::now() < exit_deadline {
						tokio::time::sleep(Duration::from_millis(10)).await;
					}
					// `root` exited on TERM; join `root_pid`'s pgid while Linux
					// still allows it, then reap `root` before the grace wait ends
					// so no pinned process (living or zombie) holds `root_pid` at
					// the hard wave.
					let mut stranger = Command::new("sh")
						.args(["-c", "trap '' TERM; echo; exec sleep 30"])
						.process_group(root_pid)
						.stdout(Stdio::piped())
						.spawn()
						.expect("spawn the newcomer");
					let mut ready = String::new();
					BufReader::new(stranger.stdout.take().unwrap())
						.read_line(&mut ready)
						.unwrap();
					let _ = root.wait();
					let before_done = !term_done.load(Ordering::Acquire);
					(stranger, before_done)
				}
			);
			let exited = term_res.expect("terminate the tree");
			let stranger_runs = stranger.try_wait().unwrap().is_none();
			let detached_status = detached.status();
			let _ = stranger.kill();
			let _ = stranger.wait();
			let _ = detached.signal(KILL_SIGNAL);
			assert!(spawned_before_done, "errno {errno}: root reaped during the grace wait");
			assert!(exited, "errno {errno}: the tree exited");
			assert_eq!(detached_status, ProcessStatus::Exited, "errno {errno}: the descendant died");
			assert!(stranger_runs, "errno {errno}: the group's KILL spared the stranger");
		}
	}

	/// While the root has exited on TERM but stays unreaped (a zombie), Linux
	/// keeps its original process group alive, so a process joining `root_pid`
	/// during the grace wait is an original group member, not a recycled group.
	/// The hard wave must still kill the group and wait for that member so
	/// `terminate_tree` does not resolve `true` while it runs.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn the_hard_wave_kills_a_group_newcomer_while_an_unreaped_root_holds_the_group() {
		use std::{
			io::{BufRead as _, BufReader},
			os::unix::process::CommandExt as _,
			process::{Command, Stdio},
			sync::atomic::{AtomicBool, Ordering},
			time::Instant,
		};

		// 0 keeps `pidfd_open` working: a pidfd reads a zombie as exited too.
		for errno in [libc::ENOSYS, 0] {
			let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
			let mut root = Command::new("sh")
				.args(["-c", "trap '' TERM; setsid sleep 30 & trap - TERM; echo $!; wait"])
				.process_group(0)
				.stdout(Stdio::piped())
				.spawn()
				.expect("spawn sh");
			let mut line = String::new();
			BufReader::new(root.stdout.take().unwrap())
				.read_line(&mut line)
				.unwrap();
			let detached_pid: i32 = line.trim().parse().unwrap();
			let root_pid = i32::try_from(root.id()).unwrap();
			let deadline = Instant::now() + Duration::from_secs(5);
			// SAFETY: plain syscall without pointer arguments.
			while unsafe { libc::getpgid(detached_pid) } == root_pid && Instant::now() < deadline {
				std::thread::sleep(Duration::from_millis(10));
			}
			let pinned = Process::from_pid(root_pid).expect("pin root");
			let detached = Process::from_pid(detached_pid).expect("pin detached");
			let term_done = AtomicBool::new(false);
			let (term_res, (mut newcomer, newcomer_pinned, joined_before_done)) = tokio::join!(
				async {
					let res = pinned
						.terminate_tree(true, 600, 5_000, CancelToken::default())
						.await;
					term_done.store(true, Ordering::Release);
					res
				},
				async {
					let exit_deadline = Instant::now() + Duration::from_secs(2);
					while pinned.status() == ProcessStatus::Running && Instant::now() < exit_deadline {
						tokio::time::sleep(Duration::from_millis(10)).await;
					}
					// `root` stays unreaped (a zombie holding `root_pid`'s group)
					// until after `terminate_tree` finishes.
					let mut newcomer = Command::new("sh")
						.args(["-c", "trap '' TERM; echo; exec sleep 30"])
						.process_group(root_pid)
						.stdout(Stdio::piped())
						.spawn()
						.expect("spawn newcomer");
					let mut ready = String::new();
					BufReader::new(newcomer.stdout.take().unwrap())
						.read_line(&mut ready)
						.unwrap();
					let newcomer_pid = i32::try_from(newcomer.id()).unwrap();
					let newcomer_pinned = Process::from_pid(newcomer_pid).expect("pin newcomer");
					let before_done = !term_done.load(Ordering::Acquire);
					(newcomer, newcomer_pinned, before_done)
				}
			);
			let exited = term_res.expect("terminate the tree");
			let newcomer_status = newcomer_pinned.status();
			let detached_status = detached.status();
			let _ = newcomer.kill();
			let _ = newcomer.wait();
			let _ = detached.signal(KILL_SIGNAL);
			let _ = root.wait();
			assert!(joined_before_done, "errno {errno}: newcomer joined during the grace wait");
			assert!(exited, "errno {errno}: the tree exited");
			assert_eq!(detached_status, ProcessStatus::Exited, "errno {errno}: the descendant died");
			assert_eq!(
				newcomer_status,
				ProcessStatus::Exited,
				"errno {errno}: newcomer in unreaped root's group died"
			);
		}
	}

	/// When `group: true` targets a process group with a member reparented out
	/// of the root's descendant tree (such as a daemon whose intermediate parent
	/// exited before termination), `terminate_tree` must still wait for that
	/// original group member and escalate to KILL when it ignores TERM — both
	/// when the root has no other surviving descendants and when a detached
	/// descendant in another session also outlives the grace period.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn terminate_tree_kills_reparented_group_members() {
		use std::{
			io::{BufRead as _, BufReader},
			os::unix::process::CommandExt as _,
			process::{Command, Stdio},
			time::Instant,
		};

		for errno in [libc::ENOSYS, libc::EPERM, 0] {
			let _no_pidfd = crate::sys::proc::fail_pidfd_opens(errno);
			for with_detached in [false, true] {
				let script = if with_detached {
					"trap '' TERM; setsid sleep 30 & echo \"detached $!\"; trap - TERM; (sh -c 'trap \
					 \"\" TERM; echo ready; exec sleep 30' & echo \"daemon $!\"); wait"
				} else {
					"(sh -c 'trap \"\" TERM; echo ready; exec sleep 30' & echo \"daemon $!\"); exec \
					 sleep 30"
				};
				let mut root = Command::new("sh")
					.args(["-c", script])
					.process_group(0)
					.stdout(Stdio::piped())
					.spawn()
					.expect("spawn sh");
				let root_pid = i32::try_from(root.id()).unwrap();
				let mut reader = BufReader::new(root.stdout.take().unwrap());
				let expected_lines = if with_detached { 3 } else { 2 };
				let mut daemon_pid = None;
				let mut detached_pid = None;
				let mut ready = false;
				for _ in 0..expected_lines {
					let mut line = String::new();
					reader.read_line(&mut line).unwrap();
					let trimmed = line.trim();
					if let Some(rest) = trimmed.strip_prefix("daemon ") {
						daemon_pid = Some(rest.parse::<i32>().unwrap());
					} else if let Some(rest) = trimmed.strip_prefix("detached ") {
						detached_pid = Some(rest.parse::<i32>().unwrap());
					} else if trimmed == "ready" {
						ready = true;
					}
				}
				assert!(ready, "errno {errno} detached={with_detached}: daemon armed TERM trap");
				let daemon_pid = daemon_pid.expect("daemon pid");
				let pinned = Process::from_pid(root_pid).expect("pin root");
				let daemon = Process::from_pid(daemon_pid).expect("pin daemon");
				let detached = detached_pid.map(|pid| Process::from_pid(pid).expect("pin detached"));
				// Wait for the intermediate subshell to exit so `daemon` is no
				// longer in `root`'s descendant tree, and for `detached` to leave
				// `root_pid`'s group.
				let deadline = Instant::now() + Duration::from_secs(5);
				while Instant::now() < deadline {
					let reparented = pinned
						.live_descendants()
						.iter()
						.all(|d| d.pid() != daemon_pid);
					let detached_left = detached_pid.is_none_or(|pid| {
						// SAFETY: plain syscall without pointer arguments.
						let pgid = unsafe { libc::getpgid(pid) };
						pgid != root_pid
					});
					if reparented && detached_left {
						break;
					}
					std::thread::sleep(Duration::from_millis(10));
				}
				assert!(
					pinned
						.live_descendants()
						.iter()
						.all(|d| d.pid() != daemon_pid),
					"errno {errno} detached={with_detached}: daemon reparented out of root's tree"
				);
				assert_eq!(
					daemon.group_id(),
					Some(root_pid),
					"errno {errno} detached={with_detached}: daemon stayed in root's group"
				);
				let exited = pinned
					.terminate_tree(true, 100, 5_000, CancelToken::default())
					.await
					.expect("terminate the tree");
				let daemon_status = daemon.status();
				let detached_status = detached.as_ref().map(Process::status);
				let _ = daemon.signal(KILL_SIGNAL);
				if let Some(d) = &detached {
					let _ = d.signal(KILL_SIGNAL);
				}
				let _ = root.kill();
				let _ = root.wait();
				assert!(exited, "errno {errno} detached={with_detached}: the tree exited");
				if let Some(st) = detached_status {
					assert_eq!(
						st,
						ProcessStatus::Exited,
						"errno {errno} detached={with_detached}: detached descendant died"
					);
				}
				assert_eq!(
					daemon_status,
					ProcessStatus::Exited,
					"errno {errno} detached={with_detached}: reparented group member died"
				);
			}
		}
	}
}
