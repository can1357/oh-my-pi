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

#[cfg(any(target_os = "linux", target_os = "android"))]
mod platform {
	use std::{
		collections::HashSet,
		fs, io,
		os::fd::{AsFd, AsRawFd, OwnedFd},
		path::PathBuf,
		sync::Arc,
	};

	use omp_builtins::proc_sys as sys;

	use super::ProcessStatus;

	/// Stable Linux/Android process reference backed by a pidfd when supported,
	/// falling back to `(pid, start_time)` validation on pre-5.3 kernels (`ENOSYS`).
	#[derive(Clone)]
	pub struct Process {
		pid:        i32,
		pidfd:      Option<Arc<OwnedFd>>,
		start_time: u64,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let pidfd = try_open_pidfd(pid).ok()?.map(Arc::new);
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
			let mut seen: HashSet<i32> = HashSet::new();
			let mut out = Vec::new();
			let mut children_file_available = false;
			// The thread list was gone while this process runs on, or a thread
			// left between the list and the read of its children, which the
			// kernel then gave to another thread, maybe one already read
			// ([`Self::gone_while_running`]): the children are found by their
			// parent instead.
			let mut by_parent = false;
			match list_threads(self.pid) {
				Ok(entries) => {
					for entry in entries {
						let entry = match entry {
							Ok(entry) => entry,
							Err(error) if self.gone_while_running(&error) => {
								by_parent = true;
								break;
							},
							Err(_) => continue,
						};
						let name = entry.file_name();
						let Some(tid_str) = name.to_str() else {
							continue;
						};
						if tid_str.parse::<i32>().is_err() {
							continue;
						}
						match read_children(self.pid, tid_str) {
							Ok(content) => {
								// The file is readable -> this kernel has
								// CONFIG_PROC_CHILDREN.
								children_file_available = true;
								for part in content.split_whitespace() {
									let Ok(child_pid) = part.parse::<i32>() else {
										continue;
									};
									self.push_validated_child(child_pid, &mut seen, &mut out);
								}
							},
							// Once the scan is due, no later thread needs the check.
							Err(error) if !by_parent && self.gone_while_running(&error) => {
								by_parent = true;
							},
							Err(_) => {},
						}
					}
				},
				Err(error) if self.gone_while_running(&error) => by_parent = true,
				Err(_) => return out,
			}

			// Some Kata / microVM guest kernels are built without
			// CONFIG_PROC_CHILDREN, so no `.../children` file exists and the
			// walk above finds nothing — which would silently turn descendant
			// signaling (cancellation cleanup) into a no-op inside such
			// containers. Fall back to scanning `/proc` and grouping
			// by parent pid, the same primitive the macOS path uses. Only taken
			// when no `children` file was readable, or a thread list or file
			// was gone, so kernels that support it keep the cheap per-task
			// fast path.
			if !children_file_available || by_parent {
				for child_pid in sys::pids() {
					self.push_validated_child(child_pid, &mut seen, &mut out);
				}
			}
			out
		}

		/// Whether `error`, a failure to list this process's threads or to
		/// read a thread's children, says only that the list or the thread is
		/// gone while this process runs on, pinned by its start time. gVisor
		/// answers `ENOENT` for the thread list from the moment the leader
		/// thread (the one whose id is the pid) exits, while the process runs
		/// on until its last thread exits (`fsimpl/proc/subtasks.go`); Linux,
		/// only once the process is reaped, when its pidfd reads as exited. A
		/// thread that exits between the list and the read of its `children`
		/// file leaves its children to another thread of this process.
		fn gone_while_running(&self, error: &io::Error) -> bool {
			matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) && self.live_identity()
		}

		/// Validate a candidate child pid — dedup, still running, and currently
		/// parented to `self` — then push it onto `out`. Shared by the
		/// `/proc/<pid>/task/<tid>/children` fast path and the `/proc`-scan
		/// fallback (kernels without `CONFIG_PROC_CHILDREN`, or a thread list
		/// or file gone from `/proc`).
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
			if self.status() == ProcessStatus::Running {
				sys::parent_pid(self.pid)
			} else {
				None
			}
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

		pub fn kill(&self, signal: i32) -> bool {
			match &self.pidfd {
				Some(pidfd) => sys::pidfd_send_signal(pidfd.as_fd(), signal),
				None => sys::signal_pid_checked(self.pid, self.start_time, signal).unwrap_or(false),
			}
		}

		pub fn group_id(&self) -> Option<i32> {
			if self.status() != ProcessStatus::Running {
				return None;
			}

			// SAFETY: `self.pid` names the process currently referenced by
			// `self.pidfd` unless it exits concurrently. If it exits, `getpgid`
			// reports failure rather than dereferencing caller-owned memory.
			let pgid = unsafe { libc::getpgid(self.pid) };
			if pgid > 0 { Some(pgid) } else { None }
		}

		pub fn status(&self) -> ProcessStatus {
			let Some(pidfd) = &self.pidfd else {
				return sys::process_status(self.pid, self.start_time);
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

		/// Resolves once the process exits: its pidfd becomes readable then, or
		/// polls `/proc/<pid>/stat` when `pidfd_open` is unavailable (`ENOSYS`).
		pub async fn exited(&self) -> std::io::Result<()> {
			let Some(pidfd) = &self.pidfd else {
				while self.status() == ProcessStatus::Running {
					tokio::time::sleep(std::time::Duration::from_millis(25)).await;
				}
				return Ok(());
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
			self.status() == ProcessStatus::Running
				&& sys::start_time(self.pid) == Some(self.start_time)
		}
	}

	fn executable_path(pid: i32) -> Option<PathBuf> {
		fs::read_link(format!("/proc/{pid}/exe")).ok()
	}

	#[cfg(test)]
	thread_local! {
		/// Listing the threads of the paired pid on this thread fails with
		/// the paired `errno` while the process is still there, as gVisor
		/// answers `ENOENT` once the process's leader thread has exited,
		/// which Linux does only once the process is reaped.
		pub static FAIL_THREAD_LISTS: std::cell::RefCell<Vec<(i32, i32)>> =
			const { std::cell::RefCell::new(Vec::new()) };

		/// Reading the children of the paired thread id on this thread fails
		/// with the paired `errno`, as when that thread exits between the
		/// thread list and the read.
		pub static FAIL_CHILDREN_READS: std::cell::RefCell<Vec<(i32, i32)>> =
			const { std::cell::RefCell::new(Vec::new()) };

		/// When true on the current thread, [`try_open_pidfd`] behaves as if the
		/// kernel returned `ENOSYS` (pre-5.3 Android kernels without `pidfd_open`).
		pub static FORCE_NO_PIDFD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
	}

	/// `Err` with the `errno` a test hook pairs with `id` in `fails`.
	#[cfg(test)]
	fn failed(
		fails: &'static std::thread::LocalKey<std::cell::RefCell<Vec<(i32, i32)>>>,
		id: i32,
	) -> io::Result<()> {
		fails.with_borrow(|fails| match fails.iter().find(|&&(at, _)| at == id) {
			Some(&(_, errno)) => Err(io::Error::from_raw_os_error(errno)),
			None => Ok(()),
		})
	}

	/// Open a pidfd, or return `Ok(None)` when `pidfd_open` is unsupported (`ENOSYS`).
	fn try_open_pidfd(pid: i32) -> io::Result<Option<OwnedFd>> {
		#[cfg(test)]
		if FORCE_NO_PIDFD.with(std::cell::Cell::get) {
			return Ok(None);
		}
		sys::try_open_pidfd(pid)
	}

	/// The entries of `/proc/<pid>/task`.
	fn list_threads(pid: i32) -> io::Result<fs::ReadDir> {
		#[cfg(test)]
		failed(&FAIL_THREAD_LISTS, pid)?;
		fs::read_dir(format!("/proc/{pid}/task"))
	}

	/// `/proc/<pid>/task/<tid>/children`.
	fn read_children(pid: i32, tid: &str) -> io::Result<String> {
		#[cfg(test)]
		failed(&FAIL_CHILDREN_READS, tid.parse().unwrap_or(0))?;
		fs::read_to_string(format!("/proc/{pid}/task/{tid}/children"))
	}

	/// Find processes whose `/proc/{pid}/exe` symlink resolves to exactly
	/// `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		sys::pids()
			.filter(|&pid| executable_path(pid).is_some_and(|resolved| resolved.as_os_str() == target))
			.filter_map(Process::from_pid)
			.collect()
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

	/// Wait until this process exits, optionally bounded by `timeout`.
	pub async fn wait_for_exit(&self, timeout: Option<Duration>, ct: CancelToken) -> Result<bool> {
		wait_for_exit(self, &[], false, timeout, ct).await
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

	/// Gracefully terminate this process and its descendants.
	///
	/// Sends `TERM_SIGNAL` to the optional process group, every live descendant,
	/// and the root, then optionally waits up to `graceful_ms` for the tree to
	/// exit before escalating to `KILL_SIGNAL`. Pass `graceful_ms < 0` to skip
	/// the wait entirely (the polite signal is still emitted). Returns `true`
	/// when the tree has exited by the end of the hard wave's wait window.
	///
	/// With `root_forwards_term` (Unix) the root owns the polite stop: it alone
	/// gets `TERM_SIGNAL`, signals what it runs, and exits once that is gone. A
	/// second `TERM` from here would cut a cleanup handler short. The wait and
	/// the hard wave still cover the whole tree.
	pub async fn terminate_tree(
		&self,
		group: bool,
		root_forwards_term: bool,
		graceful_ms: i32,
		timeout_ms: u32,
		ct: CancelToken,
	) -> Result<bool> {
		if self.status() != ProcessStatus::Running {
			return Ok(true);
		}

		// Elsewhere TERM ends the root at once, before it could forward it.
		let forwarded = root_forwards_term && cfg!(unix);
		let process_group = if group { self.group_id() } else { None };
		// A cleanup handler can leave a helper behind in the group.
		let await_group = forwarded && process_group == Some(self.pid());
		let protected = host_protected_pids();

		// Capture descendants before any signal. A group SIGTERM can end the root
		// before the walk, and its children then lose their parent link: a child
		// in its own session (`setsid`, a detached spawn) would get no SIGTERM.
		let mut descendants = self.signalable_descendants(&protected);

		// Polite wave: SIGTERM the group, every captured descendant, then the
		// root.
		if !forwarded {
			if let Some(pgid) = process_group {
				let _ = kill_process_group(pgid, TERM_SIGNAL);
			}
			for child in &descendants {
				let _ = child.inner.kill(TERM_SIGNAL);
			}
		}
		if !protected.contains(&self.pid()) {
			let _ = self.inner.kill(TERM_SIGNAL);
		}

		// Optional grace wait. A negative `graceful_ms` skips the wait entirely
		// (we still emit the polite signal so cleanup handlers can run before
		// KILL).
		if graceful_ms >= 0 {
			let grace = Duration::from_millis(graceful_ms as u64);
			if wait_for_exit(self, &descendants, await_group, Some(grace), ct.clone()).await? {
				return Ok(true);
			}
		}

		// Hard wave. Keep the captured identities: a descendant in its own
		// session that ignored SIGTERM is outside the group and, once the root
		// exits, no longer under it. Add anything spawned or re-parented to the
		// root since.
		#[cfg(unix)]
		if await_group && self.status() != ProcessStatus::Running {
			crate::sys::proc::signal_each(&self.group_members(), KILL_SIGNAL);
		} else if let Some(pgid) = process_group {
			let _ = kill_process_group(pgid, KILL_SIGNAL);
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

		let limit = Duration::from_millis(u64::from(timeout_ms));
		wait_for_exit(self, &descendants, await_group, Some(limit), ct).await
	}

	/// Whether the group this process led still has live members.
	#[cfg(unix)]
	fn group_outlives(&self) -> bool {
		!self.group_members().is_empty()
	}

	#[cfg(not(unix))]
	#[allow(clippy::unused_self, clippy::missing_const_for_fn, reason = "matches the Unix method")]
	fn group_outlives(&self) -> bool {
		false
	}

	/// The live members of the group this process leads or led: a group can
	/// outlive its leader. A live leader after this process exited means the
	/// group id was reused.
	#[cfg(unix)]
	fn group_members(&self) -> Vec<crate::sys::proc::ProcInfo> {
		let pgid = self.pid();
		if !kill_process_group(pgid, 0) {
			return Vec::new();
		}
		let mut members = crate::sys::proc::group_members(pgid).unwrap_or_default();
		members.retain(|p| p.state != crate::sys::proc::ProcState::Zombie);
		if members.iter().any(|p| p.pid == pgid) && self.status() != ProcessStatus::Running {
			members.clear();
		}
		members
	}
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

/// Waits until `root`, every one of `descendants` and, with `group`, every
/// member of the group `root` leads are gone; `Ok(false)` when `timeout`
/// elapsed first.
async fn wait_for_exit(
	root: &Process,
	descendants: &[Process],
	group: bool,
	timeout: Option<Duration>,
	ct: CancelToken,
) -> Result<bool> {
	ct.heartbeat()?;
	let started = tokio::time::Instant::now();
	// The root is awaited through the OS exit notification. Polling woke every
	// waiter 20 times a second, and IPC workers wait on their parent for their
	// whole life. Only what outlives it is polled: a group's membership changes.
	if root.status() == ProcessStatus::Running
		&& let Some(exited) = wait_for_root_exit(root, timeout, &ct).await
		&& !exited?
	{
		return Ok(false);
	}

	let running = |p: &Process| p.status() == ProcessStatus::Running;
	let poll_interval = Duration::from_millis(50);
	loop {
		let left =
			running(root) || descendants.iter().any(running) || (group && root.group_outlives());
		if !left {
			return Ok(true);
		}
		// Account for the process-table walks as well as the sleeps.
		let sleep_for = timeout
			.map_or(poll_interval, |limit| limit.saturating_sub(started.elapsed()).min(poll_interval));
		if sleep_for.is_zero() {
			return Ok(false);
		}
		ct.heartbeat()?;
		tokio::time::sleep(sleep_for).await;
	}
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
	if is_protected_pgid(pgid) {
		return false;
	}
	platform_kill_process_group(pgid, signal)
}

/// Whether signalling `pgid` would hit the harness or, for 1 (`kill(-1)`),
/// every permitted process. A predicate of its own so tests can check the guard
/// without sending a signal.
#[allow(clippy::missing_const_for_fn, reason = "Dispatches to platform-specific implementation")]
fn is_protected_pgid(pgid: i32) -> bool {
	pgid <= 1 || is_self_process_group(pgid)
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
	/// Checked through the predicate: a regressed guard must not signal the test
	/// run.
	#[cfg(unix)]
	#[test]
	fn protected_pgid_boundary_rejects_own_and_broadcast_groups() {
		// SAFETY: `getpgid(0)` queries the calling process and does not touch
		// caller-owned memory.
		let self_pgid = unsafe { libc::getpgid(0) };
		assert!(self_pgid > 0, "getpgid(0) failed");
		for pgid in [-1, 0, 1, self_pgid] {
			assert!(is_protected_pgid(pgid), "pgid {pgid} must be refused");
		}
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

	/// A service's cleanup can start a helper after the descendant snapshot.
	/// The group still needs the hard signal if the service exits first.
	#[cfg(unix)]
	#[tokio::test]
	async fn service_stop_reaps_a_helper_started_by_the_term_handler() {
		use std::{
			io::{BufRead, BufReader},
			os::unix::process::CommandExt,
			process::{Command, Stdio},
		};

		let mut child = Command::new("/bin/sh")
			.args([
				"-c",
				"trap 'sleep 30 >/dev/null & echo $!; exit 0' TERM; echo ready; read -r input",
			])
			.process_group(0)
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.spawn()
			.unwrap();
		let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
		assert_eq!(lines.next().unwrap().unwrap(), "ready");
		let leader = Process::from_pid(i32::try_from(child.id()).unwrap()).unwrap();
		let stopped = leader
			.terminate_tree(true, true, 300, 2_000, CancelToken::default())
			.await
			.unwrap();
		let helper = lines.next().unwrap().unwrap().parse().unwrap();
		let survivor = Process::from_pid(helper).filter(|p| p.group_id() == Some(leader.pid()));
		if let Some(p) = &survivor {
			let _ = p.signal(KILL_SIGNAL);
		}
		let _ = child.wait();
		assert!(stopped && survivor.is_none(), "helper {helper} outlived the stop");
	}

	/// Starts `sh`, which runs a `sleep 30` and waits for it, then `exec`s a
	/// second `sleep 30`, so that its exit status says whether a signal
	/// reached the `sh` itself, not only its sleep. Returns the `sh` and the
	/// first sleep's pid.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	fn sh_with_a_sleep() -> (std::process::Child, i32) {
		use std::io::BufRead as _;

		let mut root = std::process::Command::new("sh")
			.args(["-c", "sleep 30 & echo $!; wait; exec sleep 30"])
			.stdout(std::process::Stdio::piped())
			.spawn()
			.unwrap();
		let mut line = String::new();
		std::io::BufReader::new(root.stdout.take().unwrap())
			.read_line(&mut line)
			.unwrap();
		(root, line.trim().parse().unwrap())
	}

	/// On pre-5.3 Android kernels without `pidfd_open` (`ENOSYS`), `Process`
	/// must still pin, observe, and signal a live child via `(pid, start_time)`.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	#[test]
	fn from_pid_and_signal_fall_back_without_pidfd() {
		struct NoPidfdGuard;
		impl Drop for NoPidfdGuard {
			fn drop(&mut self) {
				platform::FORCE_NO_PIDFD.set(false);
			}
		}
		platform::FORCE_NO_PIDFD.set(true);
		let _guard = NoPidfdGuard;

		let mut child = std::process::Command::new("sleep")
			.arg("30")
			.spawn()
			.expect("spawn sleep");
		let pid = i32::try_from(child.id()).expect("pid fits in i32");
		let proc_handle = Process::from_pid(pid).expect("pin live child without pidfd");
		assert_eq!(proc_handle.status(), ProcessStatus::Running);
		assert!(proc_handle.signal(KILL_SIGNAL), "signal live child without pidfd");
		let status = child.wait().expect("wait for killed child");
		assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(KILL_SIGNAL));
		assert_eq!(proc_handle.status(), ProcessStatus::Exited);
	}

	/// gVisor answers a listing of `/proc/<pid>/task` with `ENOENT` from the
	/// moment the process's leader thread exits, while the process, and so
	/// its pidfd, runs on until its last thread exits
	/// (`fsimpl/proc/subtasks.go`, `kernel/pidfd.go`). The walk found none
	/// of the process's children then, so a kill left them running. Here
	/// the root's thread list gives that answer while the root runs: the
	/// walk finds the root's child by its parent, so `kill_tree` kills both.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	#[test]
	fn a_thread_list_gone_from_proc_finds_the_children_by_their_parent() {
		let (mut root, sleep_pid) = sh_with_a_sleep();
		let root_pid = i32::try_from(root.id()).unwrap();
		let pinned = Process::from_pid(root_pid).expect("pin the root");
		let sleep = Process::from_pid(sleep_pid).expect("pin the sleep");
		platform::FAIL_THREAD_LISTS.set(vec![(root_pid, libc::ENOENT)]);
		let killed = pinned.kill_tree(Some(KILL_SIGNAL));
		platform::FAIL_THREAD_LISTS.take();
		if killed != 2 {
			let _ = sleep.signal(KILL_SIGNAL);
		}
		let status = root.wait().unwrap();
		assert_eq!(killed, 2, "the root and its sleep");
		let signal = std::os::unix::process::ExitStatusExt::signal(&status);
		assert_eq!(signal, Some(KILL_SIGNAL), "the root was killed");
		while sleep.status() == ProcessStatus::Running {
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	/// The variable that lets [`a_thread_that_forked_a_sleep`] run.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	const FORKING_THREAD: &str = "PI_SHELL_TEST_FORKING_THREAD";

	/// A child is listed in the `children` file of the thread that forked
	/// it. When that thread exits between the thread list and the read of
	/// its file, the kernel gives its children to another thread of the
	/// process, whose file the walk may have read already: the walk then
	/// missed the child. Here the root is a test process whose second
	/// thread forked a `sleep`, and the read of that thread's file fails as
	/// when the thread has exited. The walk finds the sleep by its parent,
	/// so `kill_tree` kills both.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	#[test]
	fn a_thread_that_left_before_its_children_were_read_loses_no_child() {
		use std::io::BufRead as _;

		let mut root = std::process::Command::new(std::env::current_exe().unwrap())
			.args([
				"--exact",
				"proctree::tests::a_thread_that_forked_a_sleep",
				"--ignored",
				"--nocapture",
				"--test-threads=1",
			])
			.env(FORKING_THREAD, "1")
			.stdout(std::process::Stdio::piped())
			.spawn()
			.unwrap();
		// The harness writes `test <name> ... ` before the test runs, so the
		// helper's words follow it on the same line.
		let forked = std::io::BufReader::new(root.stdout.take().unwrap())
			.lines()
			.map(Result::unwrap)
			.find_map(|line| {
				let (tid, sleep) = line.split_once("FORKED ")?.1.split_once(' ')?;
				Some((tid.parse::<i32>().unwrap(), sleep.parse::<i32>().unwrap()))
			});
		let (tid, sleep_pid) = forked.expect("the root's thread forked a sleep");
		let root_pid = i32::try_from(root.id()).unwrap();
		let pinned = Process::from_pid(root_pid).expect("pin the root");
		let sleep = Process::from_pid(sleep_pid).expect("pin the sleep");
		platform::FAIL_CHILDREN_READS.set(vec![(tid, libc::ENOENT)]);
		let killed = pinned.kill_tree(Some(KILL_SIGNAL));
		platform::FAIL_CHILDREN_READS.take();
		if killed != 2 {
			let _ = sleep.signal(KILL_SIGNAL);
		}
		let status = root.wait().unwrap();
		assert_eq!(killed, 2, "the root and its sleep");
		let signal = std::os::unix::process::ExitStatusExt::signal(&status);
		assert_eq!(signal, Some(KILL_SIGNAL), "the root was killed");
		while sleep.status() == ProcessStatus::Running {
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	/// Run in a child process by
	/// [`a_thread_that_left_before_its_children_were_read_loses_no_child`]:
	/// a second thread forks a `sleep 30`, prints its own thread id and the
	/// sleep's pid, and waits for the sleep; the first thread waits a
	/// minute, unless the process is killed first.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	#[test]
	#[ignore = "spawned by a_thread_that_left_before_its_children_were_read_loses_no_child"]
	fn a_thread_that_forked_a_sleep() {
		if std::env::var_os(FORKING_THREAD).is_none() {
			return;
		}
		std::thread::spawn(|| {
			let mut sleep = std::process::Command::new("sleep")
				.arg("30")
				.stdout(std::process::Stdio::null())
				.spawn()
				.unwrap();
			// SAFETY: gettid takes no arguments.
			let tid = unsafe { libc::gettid() };
			println!("FORKED {tid} {}", sleep.id());
			let _ = sleep.wait();
		});
		std::thread::sleep(Duration::from_secs(60));
	}
}
