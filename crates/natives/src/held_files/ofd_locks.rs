//! Moves Bun's SQLite record locks onto open-file-description locks (Linux).
//!
//! A POSIX record lock belongs to the process, so closing *any* descriptor of
//! the file releases it — including closes the addon cannot see: Bun's own file
//! APIs close with raw syscalls, and extension or eval code runs through them.
//! An open-file-description (OFD) lock belongs to one open file description and
//! survives every other close. OFD and POSIX locks conflict with each other, so
//! omp processes on either kind still exclude one another.
//!
//! SQLite's unix VFS calls `fcntl` and `close` through its `aSyscall` table,
//! the table `xSetSystemCall` overrides. Bun links SQLite statically and
//! exports no `sqlite3_*` symbol, so [`install`] finds the table in Bun's
//! writable segments by its fixed name sequence and points its `fcntl` and
//! `close` entries here. The segments come from the dynamic linker's program
//! headers for the main program, not from `/proc/self/maps` paths, which a
//! `PRoot` guest sees spelled differently from `/proc/self/exe`.
//!
//! - Every lock request on a descriptor is applied, as the matching `F_OFD_*`
//!   command, to one private descriptor of the same inode (`/proc/self/fd`
//!   reopened). One open file description per inode keeps POSIX's per-process
//!   semantics inside omp: locks taken through one connection's descriptor and
//!   released through another's are the same locks, and the process never
//!   conflicts with itself.
//! - SQLite's closes are counted per inode; the private descriptor closes with
//!   the last descriptor SQLite took a lock through, releasing what that close
//!   would have released under POSIX (the WAL-index `DMS` lock, notably).
//! - An inode the process held POSIX locks on when [`install`] ran (a
//!   connection opened before it) keeps using POSIX locks, since its own OFD
//!   requests would conflict with them, until SQLite closes a descriptor of it,
//!   which releases them. [`install`] reads those inodes once, from
//!   `/proc/self/fdinfo`, and never from `/proc/locks`: each `read` of
//!   `/proc/locks` takes the kernel's global file-lock rwsem for writing, so
//!   every lock, unlock and close of a locked file on the machine waits for it.
//!   A descriptor whose `fdinfo` cannot be read keeps its inode on POSIX locks,
//!   and a descriptor table that cannot be read keeps every inode on them, as
//!   without the shim. A lock call already on its way through the old table
//!   when [`install`] swaps it can land after that read, so [`install`] must
//!   run while no SQLite call is in flight, as its callers do: before the first
//!   database opens.

use std::{
	collections::{HashMap, HashSet},
	ffi::{CStr, c_char, c_int, c_void},
	io::ErrorKind,
	mem::MaybeUninit,
	path::Path,
	sync::{
		LazyLock,
		atomic::{AtomicPtr, Ordering},
	},
};

use parking_lot::Mutex;

/// The leading names of SQLite's `aSyscall` table, in its fixed order.
const TABLE_NAMES: [&[u8]; 8] =
	[b"open", b"close", b"access", b"getcwd", b"stat", b"fstat", b"ftruncate", b"fcntl"];
const CLOSE_INDEX: usize = 1;
const FCNTL_INDEX: usize = 7;

/// `struct unix_syscall { const char *zName; sqlite3_syscall_ptr pCurrent,
/// pDefault; }`.
#[repr(C)]
struct SyscallEntry {
	name:    *const c_char,
	current: AtomicPtr<c_void>,
	default: AtomicPtr<c_void>,
}

type FcntlFn = unsafe extern "C" fn(c_int, c_int, ...) -> c_int;
type CloseFn = unsafe extern "C" fn(c_int) -> c_int;

static REAL_FCNTL: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static REAL_CLOSE: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Inode {
	dev: u64,
	ino: u64,
}

struct Locks {
	/// The private descriptor the inode's locks live on; `-1` for an inode
	/// left on POSIX locks.
	lock_fd: c_int,
	/// SQLite's descriptors of the inode that have issued lock requests.
	users:   Vec<c_int>,
	/// Closes of the inode's last users on POSIX locks that have not returned;
	/// the entry stays while one runs.
	closing: usize,
}

static INODES: LazyLock<Mutex<HashMap<Inode, Locks>>> =
	LazyLock::new(|| Mutex::new(HashMap::new()));

/// Which inodes keep POSIX locks.
enum PosixHeld {
	/// [`install`] could not read this process's descriptors, so any inode may
	/// hold POSIX locks: every one keeps them, as without the shim.
	All,
	/// The inodes this process held POSIX locks on when [`install`] ran. Each
	/// keeps them until SQLite closes a descriptor of it, which releases them.
	Inodes(HashSet<Inode>),
}

impl PosixHeld {
	fn contains(&self, inode: &Inode) -> bool {
		match self {
			Self::All => true,
			Self::Inodes(inodes) => inodes.contains(inode),
		}
	}

	/// Whether a close can give an inode back to OFD locks.
	fn releasable(&self) -> bool {
		matches!(self, Self::Inodes(inodes) if !inodes.is_empty())
	}

	fn release(&mut self, inode: &Inode) {
		if let Self::Inodes(inodes) = self {
			inodes.remove(inode);
		}
	}
}

static POSIX_HELD: LazyLock<Mutex<PosixHeld>> =
	LazyLock::new(|| Mutex::new(PosixHeld::Inodes(HashSet::new())));

/// A readable loaded segment of the executable.
struct Segment {
	start:    usize,
	end:      usize,
	/// Writable after relocation: a `PF_W` segment minus its RELRO range.
	writable: bool,
}

/// The main program's readable `PT_LOAD` segments, as the dynamic linker
/// mapped them. `dl_iterate_phdr` reports the main program first.
fn executable_segments() -> Vec<Segment> {
	unsafe extern "C" fn main_program(
		info: *mut libc::dl_phdr_info,
		_size: libc::size_t,
		data: *mut c_void,
	) -> c_int {
		// SAFETY: `data` is the `Vec` passed below; `info` is valid for the call.
		let (segments, info) = unsafe { (&mut *data.cast::<Vec<Segment>>(), &*info) };
		// SAFETY: the loader's program headers for this object.
		let headers =
			unsafe { std::slice::from_raw_parts(info.dlpi_phdr, usize::from(info.dlpi_phnum)) };
		let bias = info.dlpi_addr as usize;
		#[cfg(target_pointer_width = "64")]
		type Phdr = libc::Elf64_Phdr;
		#[cfg(target_pointer_width = "32")]
		type Phdr = libc::Elf32_Phdr;
		let range = |h: &Phdr| {
			let start = bias + h.p_vaddr as usize;
			(start, start + h.p_memsz as usize)
		};
		let relro = headers
			.iter()
			.find(|h| h.p_type == libc::PT_GNU_RELRO)
			.map(range);
		for header in headers {
			if header.p_type != libc::PT_LOAD || header.p_flags & libc::PF_R == 0 {
				continue;
			}
			let (start, end) = range(header);
			match relro.filter(|_| header.p_flags & libc::PF_W != 0) {
				// RELRO is remapped read-only after relocation.
				Some((relro_start, relro_end)) if start <= relro_start && relro_start < end => {
					if start < relro_start {
						segments.push(Segment { start, end: relro_start, writable: true });
					}
					segments.push(Segment {
						start:    relro_start,
						end:      relro_end.min(end),
						writable: false,
					});
					if relro_end < end {
						segments.push(Segment { start: relro_end, end, writable: true });
					}
				},
				_ => segments.push(Segment { start, end, writable: header.p_flags & libc::PF_W != 0 }),
			}
		}
		1
	}
	let mut segments = Vec::new();
	// SAFETY: the callback only touches `segments` and the loader's headers.
	unsafe { libc::dl_iterate_phdr(Some(main_program), (&raw mut segments).cast()) };
	segments
}

/// The NUL-terminated string at `address`, when it lies inside a readable
/// segment of the executable.
fn name_at(address: usize, exe: &[Segment]) -> Option<&'static [u8]> {
	let segment = exe.iter().find(|s| s.start <= address && address < s.end)?;
	let available = segment.end - address;
	// SAFETY: `address..segment.end` is mapped readable for the process
	// lifetime.
	let bytes = unsafe { std::slice::from_raw_parts(address as *const u8, available.min(32)) };
	Some(CStr::from_bytes_until_nul(bytes).ok()?.to_bytes())
}

/// SQLite's `aSyscall` table inside the executable (Bun), found by its names.
fn find_table() -> Option<&'static [SyscallEntry]> {
	let exe = executable_segments();
	const STRIDE: usize = size_of::<SyscallEntry>();
	for segment in exe.iter().filter(|s| s.writable) {
		let mut at = segment.start.next_multiple_of(align_of::<usize>());
		while at + STRIDE * TABLE_NAMES.len() <= segment.end {
			// SAFETY: `at` is pointer-aligned inside a readable segment.
			let first = unsafe { *(at as *const usize) };
			if name_at(first, &exe) == Some(TABLE_NAMES[0])
				&& TABLE_NAMES.iter().enumerate().all(|(index, name)| {
					// SAFETY: every entry checked lies inside the segment (loop
					// bound).
					let pointer = unsafe { *((at + index * STRIDE) as *const usize) };
					name_at(pointer, &exe) == Some(name)
				}) {
				// SAFETY: the names match SQLite's table layout; entries stay
				// mapped.
				return Some(unsafe {
					std::slice::from_raw_parts(at as *const SyscallEntry, TABLE_NAMES.len())
				});
			}
			at += size_of::<usize>();
		}
	}
	None
}

fn real_fcntl(fd: c_int, cmd: c_int, arg: usize) -> c_int {
	// SAFETY: set from SQLite's table before any call can reach here.
	let real: FcntlFn = unsafe { std::mem::transmute(REAL_FCNTL.load(Ordering::Acquire)) };
	// SAFETY: forwards the caller's arguments unchanged.
	unsafe { real(fd, cmd, arg) }
}

fn real_close(fd: c_int) -> c_int {
	// SAFETY: set from SQLite's table before any call can reach here.
	let real: CloseFn = unsafe { std::mem::transmute(REAL_CLOSE.load(Ordering::Acquire)) };
	// SAFETY: closing a descriptor number has no memory-safety requirement.
	unsafe { real(fd) }
}

fn inode_of(fd: c_int) -> Option<Inode> {
	let mut stat = MaybeUninit::<libc::stat>::uninit();
	// SAFETY: `stat` is valid for writes of one `struct stat`.
	if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
		return None;
	}
	// SAFETY: a successful `fstat` filled `stat`.
	let stat = unsafe { stat.assume_init() };
	Some(Inode { dev: stat.st_dev, ino: stat.st_ino })
}

/// The inodes this process holds POSIX locks on, read from `proc_self`
/// (`/proc/self`). A descriptor's `fdinfo` entry lists the locks the process
/// took through its open file description, and every POSIX lock was taken
/// through a descriptor that is still open, since closing one releases them
/// all. A descriptor whose `fdinfo` cannot be read (`EMFILE`, a policy on
/// `/proc`) keeps its inode on POSIX locks; a descriptor table that cannot be
/// read keeps every inode on them.
fn posix_locked_inodes(proc_self: &Path) -> PosixHeld {
	let Ok(fds) = std::fs::read_dir(proc_self.join("fd")) else {
		return PosixHeld::All;
	};
	let mut held = HashSet::new();
	for entry in fds {
		let Ok(entry) = entry else {
			return PosixHeld::All;
		};
		let Some(fd) = entry
			.file_name()
			.to_str()
			.and_then(|name| name.parse::<c_int>().ok())
		else {
			continue;
		};
		let info = match std::fs::read_to_string(proc_self.join("fdinfo").join(fd.to_string())) {
			Ok(info) => Some(info),
			// The descriptor closed, which released its POSIX locks.
			Err(error) if error.kind() == ErrorKind::NotFound => continue,
			Err(_) => None,
		};
		// `lock:\t1: POSIX  ADVISORY  WRITE <pid> <dev>:<ino> <start> <end>`
		let posix = |info: &str| {
			info.lines().any(|line| {
				line.starts_with("lock:") && line.split_whitespace().nth(2) == Some("POSIX")
			})
		};
		if info.as_deref().is_some_and(|info| !posix(info)) {
			continue;
		}
		let Some(inode) = inode_of(fd) else {
			// A descriptor that closed since released its POSIX locks.
			if std::io::Error::last_os_error().raw_os_error() == Some(libc::EBADF) {
				continue;
			}
			return PosixHeld::All;
		};
		// A descriptor number closed and reused since its fdinfo was read
		// names another file. An older kernel prints no `ino:` line.
		let ino = info
			.as_deref()
			.and_then(|info| info.lines().find_map(|line| line.strip_prefix("ino:")));
		if ino.is_none_or(|ino| ino.trim().parse() == Ok(inode.ino)) {
			held.insert(inode);
		}
	}
	PosixHeld::Inodes(held)
}

/// A private descriptor of `fd`'s inode: its own open file description.
fn reopen(fd: c_int) -> c_int {
	let path = std::ffi::CString::new(format!("/proc/self/fd/{fd}")).expect("no NUL");
	for mode in [libc::O_RDWR, libc::O_RDONLY] {
		// SAFETY: `path` is NUL-terminated.
		let reopened = unsafe { libc::open(path.as_ptr(), mode | libc::O_CLOEXEC) };
		if reopened >= 0 {
			return reopened;
		}
	}
	-1
}

/// SQLite's `fcntl`, with record-lock requests moved onto the inode's private
/// open file description.
extern "C" fn ofd_fcntl(fd: c_int, cmd: c_int, arg: usize) -> c_int {
	let ofd_cmd = match cmd {
		libc::F_GETLK => libc::F_OFD_GETLK,
		libc::F_SETLK => libc::F_OFD_SETLK,
		libc::F_SETLKW => libc::F_OFD_SETLKW,
		_ => return real_fcntl(fd, cmd, arg),
	};
	let Some(inode) = inode_of(fd) else {
		return real_fcntl(fd, cmd, arg);
	};
	let lock_fd = {
		let mut inodes = INODES.lock();
		let locks = inodes.entry(inode).or_insert_with(|| Locks {
			lock_fd: if POSIX_HELD.lock().contains(&inode) {
				-1
			} else {
				reopen(fd)
			},
			users:   Vec::new(),
			closing: 0,
		});
		if !locks.users.contains(&fd) {
			locks.users.push(fd);
		}
		locks.lock_fd
	};
	if lock_fd < 0 {
		return real_fcntl(fd, cmd, arg);
	}
	let request = arg as *mut libc::flock;
	// SAFETY: SQLite passes a valid `struct flock` for lock commands.
	let mut probe = unsafe { request.read() };
	// OFD requests require `l_pid == 0`; SQLite leaves it unset.
	probe.l_pid = 0;
	let result = real_fcntl(lock_fd, ofd_cmd, std::ptr::from_mut(&mut probe) as usize);
	if result == 0 && cmd == libc::F_GETLK {
		// SAFETY: as above; `F_GETLK` reports back through the caller's struct.
		unsafe { request.write(probe) };
	}
	result
}

/// SQLite's `close`: the inode's private descriptor closes with the last
/// descriptor SQLite locked through, releasing its locks as POSIX would.
extern "C" fn ofd_close(fd: c_int) -> c_int {
	let (released, posix_inode, posix_entry) = {
		let mut inodes = INODES.lock();
		// Read while `fd` still names the inode. This close releases the
		// process's POSIX locks on it, so the set gives it up after the close.
		let posix_inode = if POSIX_HELD.lock().releasable() {
			inode_of(fd)
		} else {
			None
		};
		let mut released = None;
		let mut posix_entry = None;
		inodes.retain(|inode, locks| {
			let Some(position) = locks.users.iter().position(|&user| user == fd) else {
				return true;
			};
			locks.users.swap_remove(position);
			if !locks.users.is_empty() {
				return true;
			}
			if locks.lock_fd < 0 {
				// An inode on POSIX locks keeps its entry until the close
				// returns, for the same reason as the set below.
				locks.closing += 1;
				posix_entry = Some(*inode);
				return true;
			}
			released = Some(locks.lock_fd);
			false
		});
		(released, posix_inode, posix_entry)
	};
	let result = real_close(fd);
	if let Some(inode) = posix_entry {
		// A first lock during the close joined the entry, or another close of
		// the inode is still running: either keeps it.
		let mut inodes = INODES.lock();
		if let Some(locks) = inodes.get_mut(&inode) {
			// No entry with closes in flight is removed, so this is the entry
			// the close counted on; a panic here would abort the process.
			locks.closing = locks.closing.saturating_sub(1);
			if locks.users.is_empty() && locks.closing == 0 {
				inodes.remove(&inode);
			}
		}
	}
	if let Some(inode) = posix_inode {
		// Only now are the locks gone: a first lock on the inode before this
		// stays on POSIX locks instead of conflicting with them.
		POSIX_HELD.lock().release(&inode);
	}
	if let Some(lock_fd) = released.filter(|&lock_fd| lock_fd >= 0) {
		real_close(lock_fd);
	}
	result
}

/// Points SQLite's `fcntl` and `close` at the OFD shims; `false` when Bun's
/// SQLite table is not found or this process's descriptors cannot be read (the
/// process keeps POSIX locks). Idempotent.
pub fn install() -> bool {
	static INSTALLED: LazyLock<bool> = LazyLock::new(|| {
		let Some(table) = find_table() else {
			return false;
		};
		let (close, fcntl) = (&table[CLOSE_INDEX], &table[FCNTL_INDEX]);
		REAL_CLOSE.store(close.current.load(Ordering::Acquire), Ordering::Release);
		REAL_FCNTL.store(fcntl.current.load(Ordering::Acquire), Ordering::Release);
		if REAL_CLOSE.load(Ordering::Acquire).is_null()
			|| REAL_FCNTL.load(Ordering::Acquire).is_null()
		{
			return false;
		}
		// `xSetSystemCall` keeps the original in `pDefault` on first override.
		for entry in [close, fcntl] {
			let _ = entry.default.compare_exchange(
				std::ptr::null_mut(),
				entry.current.load(Ordering::Acquire),
				Ordering::AcqRel,
				Ordering::Acquire,
			);
		}
		// Connections opened before now hold POSIX locks, and their inodes stay
		// on them. The set is read after the swap, so it has each lock taken
		// through the old table before it, and under its own lock, so no first
		// lock through the shim looks it up before it is read.
		let mut held = POSIX_HELD.lock();
		fcntl
			.current
			.store(ofd_fcntl as *mut c_void, Ordering::Release);
		close
			.current
			.store(ofd_close as *mut c_void, Ordering::Release);
		*held = posix_locked_inodes(Path::new("/proc/self"));
		!matches!(*held, PosixHeld::All)
	});
	*INSTALLED
}

#[cfg(test)]
mod tests {
	use std::{
		fs::File,
		io::Read,
		os::fd::{AsRawFd, IntoRawFd},
		path::PathBuf,
		sync::atomic::{AtomicBool, AtomicI32},
	};

	use super::*;

	/// Shaped like SQLite's `aSyscall`; the test binary links no SQLite, so
	/// this is the only table [`find_table`] can find. Unlike Bun (non-PIE, no
	/// RELRO), the test binary is a PIE with a RELRO prefix: a wrong load bias
	/// or RELRO split makes the shim silently not install.
	struct Table([SyscallEntry; TABLE_NAMES.len()]);
	// SAFETY: the name pointers are `'static` literals; the rest is atomic.
	unsafe impl Sync for Table {}

	const fn entry(name: &'static CStr) -> SyscallEntry {
		SyscallEntry {
			name:    name.as_ptr(),
			current: AtomicPtr::new(std::ptr::null_mut()),
			default: AtomicPtr::new(std::ptr::null_mut()),
		}
	}

	static TABLE: Table = Table([
		entry(c"open"),
		entry(c"close"),
		entry(c"access"),
		entry(c"getcwd"),
		entry(c"stat"),
		entry(c"fstat"),
		entry(c"ftruncate"),
		entry(c"fcntl"),
	]);

	#[test]
	fn finds_syscall_table_in_main_executable_segments() {
		let found = find_table().expect("table in a writable segment of the executable");
		assert_eq!(found.as_ptr(), TABLE.0.as_ptr());
	}

	/// SQLite's syscalls, as they are before [`install`] replaces them.
	fn use_libc_syscalls() {
		REAL_FCNTL.store(libc::fcntl as *mut c_void, Ordering::Release);
		REAL_CLOSE.store(libc::close as *mut c_void, Ordering::Release);
	}

	fn temp_files(test: &str, count: usize) -> (PathBuf, Vec<File>) {
		let dir = std::env::temp_dir().join(format!("pi-natives-ofd-{test}-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		let files = (0..count)
			.map(|index| File::create_new(dir.join(index.to_string())).unwrap())
			.collect();
		(dir, files)
	}

	/// A request for a write lock on SQLite's `PENDING` byte.
	fn write_lock() -> libc::flock {
		// SAFETY: `flock` is plain data; all-zero is a valid value.
		let mut lock: libc::flock = unsafe { std::mem::zeroed() };
		lock.l_type = libc::F_WRLCK as libc::c_short;
		lock.l_whence = libc::SEEK_SET as libc::c_short;
		lock.l_start = 0x4000_0000;
		lock.l_len = 1;
		lock
	}

	/// The `read` calls this thread has made (`syscr`); the call reading it is
	/// counted from the next one on.
	fn thread_reads() -> u64 {
		let mut io = [0_u8; 4096];
		let read = File::open("/proc/thread-self/io")
			.unwrap()
			.read(&mut io)
			.unwrap();
		let io = std::str::from_utf8(&io[..read]).unwrap();
		let line = io.lines().find(|line| line.starts_with("syscr:")).unwrap();
		line["syscr:".len()..].trim().parse().unwrap()
	}

	/// Serializes the tests that set [`POSIX_HELD`] or the real syscalls: a scan
	/// in one could read another's lock just before that test's close releases
	/// it.
	static SERIAL: Mutex<()> = Mutex::new(());

	#[test]
	fn first_lock_on_an_inode_reads_nothing() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("reads", 32);
		let one_probe = {
			let before = thread_reads();
			thread_reads() - before
		};
		let before = thread_reads();
		for file in &files {
			let mut lock = write_lock();
			assert_eq!(
				ofd_fcntl(file.as_raw_fd(), libc::F_SETLK, std::ptr::from_mut(&mut lock) as usize),
				0
			);
		}
		let reads = thread_reads() - before;
		for file in files {
			ofd_close(file.into_raw_fd());
		}
		std::fs::remove_dir_all(dir).unwrap();
		// Reading `/proc/locks` per inode stalled every file lock on the machine.
		assert_eq!(reads, one_probe);
	}

	fn proc_self() -> &'static Path {
		Path::new("/proc/self")
	}

	/// A descriptor as SQLite opens one: read-write.
	fn read_write(path: &std::path::Path) -> File {
		std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open(path)
			.unwrap()
	}

	/// A write lock through `file` as SQLite takes it without the shim.
	fn posix_lock(file: &File) -> c_int {
		let mut lock = write_lock();
		// SAFETY: `lock` is a valid `flock` for the call.
		unsafe { libc::fcntl(file.as_raw_fd(), libc::F_SETLK, &mut lock) }
	}

	/// A write lock through `file` and the shim.
	fn shim_lock(file: &File) -> c_int {
		let mut lock = write_lock();
		ofd_fcntl(file.as_raw_fd(), libc::F_SETLK, std::ptr::from_mut(&mut lock) as usize)
	}

	#[test]
	fn an_inode_locked_before_install_stays_on_posix_locks_until_sqlite_closes_it() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("posix", 1);
		let path = dir.join("0");
		assert_eq!(posix_lock(&files[0]), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());

		// An OFD request through another descriptor would conflict with the
		// process's own POSIX lock; on POSIX it does not.
		let second = read_write(&path);
		assert_eq!(shim_lock(&second), 0);
		// SQLite's close releases the process's POSIX locks on the inode, so the
		// next connection gets an OFD lock, which the process's POSIX requests
		// conflict with.
		ofd_close(second.into_raw_fd());
		let third = read_write(&path);
		assert_eq!(shim_lock(&third), 0);
		assert_eq!(posix_lock(&files[0]), -1);

		ofd_close(third.into_raw_fd());
		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_close_without_a_shim_lock_also_returns_the_inode_to_ofd_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("stray", 1);
		let path = dir.join("0");
		assert_eq!(posix_lock(&files[0]), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());

		// A connection opened before install closes without having locked
		// through the shim; its close still releases the POSIX locks.
		ofd_close(read_write(&path).into_raw_fd());
		let next = read_write(&path);
		assert_eq!(shim_lock(&next), 0);
		assert_eq!(posix_lock(&files[0]), -1);

		ofd_close(next.into_raw_fd());
		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn an_unreadable_fdinfo_keeps_its_inode_on_posix_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("unreadable", 2);
		assert_eq!(posix_lock(&files[0]), 0);
		let (locked, unlocked) = (files[0].as_raw_fd(), files[1].as_raw_fd());
		// A `/proc/self` whose `fdinfo` for the locked descriptor cannot be read
		// (a directory, `EISDIR`) and has none for the other (`ENOENT`, as for a
		// descriptor that closed).
		let fake = dir.join("proc-self");
		std::fs::create_dir_all(fake.join("fd")).unwrap();
		std::fs::create_dir_all(fake.join("fdinfo").join(locked.to_string())).unwrap();
		for fd in [locked, unlocked] {
			File::create(fake.join("fd").join(fd.to_string())).unwrap();
		}
		let held = posix_locked_inodes(&fake);
		assert!(held.contains(&inode_of(locked).unwrap()));
		assert!(!held.contains(&inode_of(unlocked).unwrap()));

		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn an_unreadable_descriptor_table_keeps_every_inode_on_posix_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("no-table", 1);
		let path = dir.join("0");
		assert_eq!(posix_lock(&files[0]), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(&dir.join("no-proc-self"));

		let second = read_write(&path);
		assert_eq!(shim_lock(&second), 0);
		// A close gives nothing back: the next lock is a POSIX lock too, which
		// the process's own POSIX requests never conflict with.
		ofd_close(second.into_raw_fd());
		let third = read_write(&path);
		assert_eq!(shim_lock(&third), 0);
		assert_eq!(posix_lock(&files[0]), 0);

		ofd_close(third.into_raw_fd());
		*POSIX_HELD.lock() = PosixHeld::Inodes(HashSet::new());
		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	/// The descriptor [`close_after_a_racing_lock`] locks through the shim.
	static RACING: AtomicI32 = AtomicI32::new(-1);
	/// What that lock returned.
	static RACING_RESULT: AtomicI32 = AtomicI32::new(i32::MIN);

	/// `close`, with another thread's first lock on the inode in between the
	/// shim's bookkeeping and the close itself.
	extern "C" fn close_after_a_racing_lock(fd: c_int) -> c_int {
		let racing = RACING.swap(-1, Ordering::AcqRel);
		if racing >= 0 {
			let mut lock = write_lock();
			let result = ofd_fcntl(racing, libc::F_SETLK, std::ptr::from_mut(&mut lock) as usize);
			RACING_RESULT.store(result, Ordering::Release);
		}
		// SAFETY: closing a descriptor number has no memory-safety requirement.
		unsafe { libc::close(fd) }
	}

	#[test]
	fn a_first_lock_while_sqlite_closes_a_descriptor_stays_on_posix_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("closing", 1);
		let path = dir.join("0");
		assert_eq!(posix_lock(&files[0]), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());

		// Until the close returns, the process still holds its POSIX lock, so a
		// first lock on the inode must not be an OFD lock, which conflicts with
		// it.
		let racing = read_write(&path);
		RACING_RESULT.store(i32::MIN, Ordering::Release);
		RACING.store(racing.as_raw_fd(), Ordering::Release);
		REAL_CLOSE.store(close_after_a_racing_lock as *mut c_void, Ordering::Release);
		ofd_close(read_write(&path).into_raw_fd());
		use_libc_syscalls();
		assert_eq!(RACING_RESULT.load(Ordering::Acquire), 0);

		ofd_close(racing.into_raw_fd());
		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_first_lock_while_the_last_posix_user_closes_stays_on_posix_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, mut files) = temp_files("last-posix-user", 1);
		let path = dir.join("0");
		let first = files.pop().unwrap();
		assert_eq!(posix_lock(&first), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());
		// A second connection locks while the inode is in the set, so its
		// entry is on POSIX locks. The first connection's close takes the inode
		// out of the set and releases every POSIX lock, then the second locks
		// again: its POSIX lock is now recorded only by its entry.
		let second = read_write(&path);
		assert_eq!(shim_lock(&second), 0);
		ofd_close(first.into_raw_fd());
		assert_eq!(shim_lock(&second), 0);

		// Until the second's close returns, its POSIX lock holds, so a first
		// lock on the inode must not be an OFD lock, which conflicts with it.
		let third = read_write(&path);
		RACING_RESULT.store(i32::MIN, Ordering::Release);
		RACING.store(third.as_raw_fd(), Ordering::Release);
		REAL_CLOSE.store(close_after_a_racing_lock as *mut c_void, Ordering::Release);
		ofd_close(second.into_raw_fd());
		use_libc_syscalls();
		assert_eq!(RACING_RESULT.load(Ordering::Acquire), 0);

		ofd_close(third.into_raw_fd());
		std::fs::remove_dir_all(dir).unwrap();
	}

	/// The descriptors [`overlapping_closes`] runs the first and second close
	/// of.
	static FIRST_CLOSE: AtomicI32 = AtomicI32::new(-1);
	static SECOND_CLOSE: AtomicI32 = AtomicI32::new(-1);
	/// How far the two closes have got.
	static STAGE: AtomicI32 = AtomicI32::new(0);
	/// Whether a wait for a stage timed out: the order the test needs did not
	/// happen, so its result proves nothing.
	static STAGE_TIMED_OUT: AtomicBool = AtomicBool::new(false);

	/// Waits up to 10 s for `stage`; whether it came.
	fn wait_for_stage(stage: i32) -> bool {
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
		while STAGE.load(Ordering::Acquire) < stage {
			if std::time::Instant::now() > deadline {
				STAGE_TIMED_OUT.store(true, Ordering::Release);
				return false;
			}
			std::thread::yield_now();
		}
		true
	}

	/// `close` for two overlapping closes of an inode's last users on POSIX
	/// locks. The first closes in the kernel, then waits while the second
	/// starts. The second waits until the first close has returned, then runs a
	/// first lock on the inode before its own kernel close.
	extern "C" fn overlapping_closes(fd: c_int) -> c_int {
		if fd == FIRST_CLOSE.load(Ordering::Acquire) {
			// SAFETY: closing a descriptor number has no memory-safety
			// requirement.
			let result = unsafe { libc::close(fd) };
			STAGE.store(1, Ordering::Release);
			wait_for_stage(2);
			return result;
		}
		if fd == SECOND_CLOSE.load(Ordering::Acquire) {
			STAGE.store(2, Ordering::Release);
			wait_for_stage(3);
			let racing = RACING.swap(-1, Ordering::AcqRel);
			let mut lock = write_lock();
			let result = ofd_fcntl(racing, libc::F_SETLK, std::ptr::from_mut(&mut lock) as usize);
			RACING_RESULT.store(result, Ordering::Release);
		}
		// SAFETY: as above.
		unsafe { libc::close(fd) }
	}

	#[test]
	fn overlapping_closes_of_the_last_posix_users_keep_the_entry_until_both_return() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, mut files) = temp_files("overlapping", 1);
		let path = dir.join("0");
		let first = files.pop().unwrap();
		assert_eq!(posix_lock(&first), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());
		// As in the test above, the entry becomes the only record of a POSIX
		// lock, here `one`'s.
		let one = read_write(&path);
		assert_eq!(shim_lock(&one), 0);
		ofd_close(first.into_raw_fd());
		assert_eq!(shim_lock(&one), 0);

		let (two, three) = (read_write(&path), read_write(&path));
		STAGE.store(0, Ordering::Release);
		STAGE_TIMED_OUT.store(false, Ordering::Release);
		RACING_RESULT.store(i32::MIN, Ordering::Release);
		RACING.store(three.as_raw_fd(), Ordering::Release);
		FIRST_CLOSE.store(one.as_raw_fd(), Ordering::Release);
		SECOND_CLOSE.store(two.as_raw_fd(), Ordering::Release);
		REAL_CLOSE.store(overlapping_closes as *mut c_void, Ordering::Release);
		let one = one.into_raw_fd();
		let closing = std::thread::spawn(move || {
			ofd_close(one);
			STAGE.store(3, Ordering::Release);
		});
		// After `one`'s kernel close, `two` locks, joins the kept entry and
		// closes. `one`'s close returns while `two`'s still runs, and a first
		// lock in that window must stay on POSIX locks: `two`'s still holds.
		assert!(wait_for_stage(1));
		assert_eq!(shim_lock(&two), 0);
		ofd_close(two.into_raw_fd());
		closing.join().unwrap();
		use_libc_syscalls();
		FIRST_CLOSE.store(-1, Ordering::Release);
		SECOND_CLOSE.store(-1, Ordering::Release);
		assert!(!STAGE_TIMED_OUT.load(Ordering::Acquire));
		assert_eq!(RACING_RESULT.load(Ordering::Acquire), 0);

		ofd_close(three.into_raw_fd());
		std::fs::remove_dir_all(dir).unwrap();
	}
}
