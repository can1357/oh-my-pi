//! File-change tracking of a spawned process tree (Linux): a seccomp filter
//! in the child turns every call that may create, write, rename, link,
//! truncate or remove a file into a user notification
//! (`SECCOMP_RET_USER_NOTIF`), wherever in the tree it is made and whatever
//! the program: static binaries, `env -i`, interpreters started without
//! their environment.
//!
//! **Handshake.** [`ChildSetup::new`] makes a socket pair before the fork.
//! As its last step before `execve` the child installs the filter
//! ([`ChildSetup::install_in_child`]), which yields the filter's listener,
//! and passes the listener to the parent over the socket (`SCM_RIGHTS`).
//! [`ParentChannel::start_supervisor`] hands the parent's end to a thread
//! that serves every listener arriving on it (one spawn may fork more than
//! once) until the socket ends.
//!
//! **Supervision.** For each notification the thread reads the call's paths
//! from the caller's memory (`process_vm_readv`), resolves relative ones
//! against the caller's working directory or directory descriptor
//! (`/proc`) and [`ChangeCollector::touch`]es them, which remembers what
//! they hold; then it lets the call proceed
//! (`SECCOMP_USER_NOTIF_FLAG_CONTINUE`). The call waits for that, so a path
//! is remembered before it changes. The thread ends once every process of
//! the tree is gone (each listener hangs up), dropping its collector.
//!
//! The filter is inherited across `fork` and `execve` and cannot be removed,
//! and installing it takes `PR_SET_NO_NEW_PRIVS`: set-user-ID programs in
//! the tree run without their privileges (the spawner does not track a
//! spawn of one, [`is_setuid_or_setgid`]). Untracked: calls through another
//! ABI (32-bit code on `x86_64`), writes through descriptors opened before
//! the spawn, processes the host may not read (Yama: an orphan reparented
//! away from the host), and trees under a listener already (nested
//! tracking: the install fails and the program runs untracked).

use std::{
	env,
	ffi::OsStr,
	io,
	mem::offset_of,
	os::{
		fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
		unix::{ffi::OsStrExt, fs::MetadataExt},
	},
	path::{Component, Path, PathBuf},
	ptr,
	sync::LazyLock,
	thread,
};

use omp_vfs::ChangeCollector;

use self::arch::{AUDIT_ARCH, TRACED};
use super::errno;

const SECCOMP_SET_MODE_FILTER: libc::c_uint = 1;
const SECCOMP_GET_ACTION_AVAIL: libc::c_uint = 2;
const SECCOMP_FILTER_FLAG_NEW_LISTENER: libc::c_ulong = 1 << 3;
const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
const SECCOMP_RET_USER_NOTIF: u32 = 0x7fc0_0000;
const SECCOMP_USER_NOTIF_FLAG_CONTINUE: u32 = 1;
/// `openat2`: one number on every architecture (calls added since 5.1
/// share one table).
const SYS_OPENAT2: libc::c_long = 437;

/// The oldest kernel tracking relies on: 5.5 lets a notified call proceed
/// (`SECCOMP_USER_NOTIF_FLAG_CONTINUE`), 5.8 hangs up a listener once no
/// process uses its filter, which ends the supervisor.
const MIN_KERNEL: (u32, u32) = (5, 8);

/// Open flags that may change the file opened.
const WRITE_FLAGS: u32 = (libc::O_WRONLY | libc::O_RDWR | libc::O_CREAT | libc::O_TRUNC) as u32;
/// `O_DIRECTORY`: the open names a directory (`O_TMPFILE` includes it: an
/// unnamed file, which only a later `linkat` names).
const DIRECTORY_FLAG: u32 = libc::O_DIRECTORY as u32;

/// `BPF_LD | BPF_W | BPF_ABS`: load the 32-bit word at offset `k` of the
/// call's `seccomp_data`.
const BPF_LD_W_ABS: u16 = 0x20;
/// `BPF_JMP | BPF_JEQ | BPF_K`: jump on `A == k`.
const BPF_JEQ_K: u16 = 0x15;
/// `BPF_JMP | BPF_JSET | BPF_K`: jump on `A & k != 0`.
const BPF_JSET_K: u16 = 0x45;
/// `BPF_RET | BPF_K`: return `k`.
const BPF_RET_K: u16 = 0x06;

/// `struct sock_filter`: one classic BPF instruction.
#[repr(C)]
#[derive(Clone, Copy)]
#[allow(dead_code, reason = "read by the kernel")]
struct SockFilter {
	code: u16,
	jt:   u8,
	jf:   u8,
	k:    u32,
}

/// `struct sock_fprog`: a classic BPF program.
#[repr(C)]
#[allow(dead_code, reason = "read by the kernel")]
struct SockFprog {
	len:    u16,
	filter: *const SockFilter,
}

/// `struct seccomp_data`: the call a filter sees.
#[repr(C)]
#[derive(Clone, Copy, Default)]
#[allow(dead_code, reason = "written by the kernel; the filter reads `arch`")]
struct SeccompData {
	nr:                  i32,
	arch:                u32,
	instruction_pointer: u64,
	args:                [u64; 6],
}

/// `struct seccomp_notif`: a notified call.
#[repr(C)]
#[derive(Clone, Copy, Default)]
#[allow(dead_code, reason = "written by the kernel")]
struct SeccompNotif {
	id:    u64,
	pid:   u32,
	flags: u32,
	data:  SeccompData,
}

/// `struct seccomp_notif_resp`: the answer to a notified call.
#[repr(C)]
#[allow(dead_code, reason = "read by the kernel")]
struct SeccompNotifResp {
	id:    u64,
	val:   i64,
	error: i32,
	flags: u32,
}

const _: () = assert!(size_of::<SockFilter>() == 8);
const _: () = assert!(size_of::<SeccompData>() == 64);
const _: () = assert!(size_of::<SeccompNotif>() == 80);
const _: () = assert!(size_of::<SeccompNotifResp>() == 24);

/// A Linux ioctl request number (`_IOC`): direction, type, number and the
/// size of the argument.
const fn ioc(dir: u32, ty: u8, nr: u8, size: usize) -> u32 {
	(dir << 30) | ((size as u32) << 16) | ((ty as u32) << 8) | nr as u32
}

/// `_IOWR('!', 0, struct seccomp_notif)`.
const NOTIF_RECV: u32 = ioc(3, b'!', 0, size_of::<SeccompNotif>());
/// `_IOWR('!', 1, struct seccomp_notif_resp)`.
const NOTIF_SEND: u32 = ioc(3, b'!', 1, size_of::<SeccompNotifResp>());
/// `_IOW('!', 4, __u64)`.
const NOTIF_SET_FLAGS: u32 = ioc(1, b'!', 4, size_of::<u64>());
const _: () = assert!(
	NOTIF_RECV == 0xc050_2100 && NOTIF_SEND == 0xc018_2101 && NOTIF_SET_FLAGS == 0x4008_2104
);
// `libc::Ioctl`: `c_ulong` on glibc, `c_int` on musl.
const SECCOMP_IOCTL_NOTIF_RECV: libc::Ioctl = NOTIF_RECV as libc::Ioctl;
const SECCOMP_IOCTL_NOTIF_SEND: libc::Ioctl = NOTIF_SEND as libc::Ioctl;
const SECCOMP_IOCTL_NOTIF_SET_FLAGS: libc::Ioctl = NOTIF_SET_FLAGS as libc::Ioctl;
/// Linux 6.6: asks the kernel to wake the supervisor, when a call stops,
/// and the call, when answered, on the waking CPU. A scheduling hint, not
/// an immediate run: the kernel takes that CPU only where the woken task's
/// affinity allows it, and spares the cross-CPU wake-up of each stop then.
const SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP: u64 = 1;

// Concurrent writers in one directory can lose throughput with synchronous
// wake-ups.
static WAKE_FLAGS: LazyLock<u64> = LazyLock::new(|| {
	if env::var_os("OMP_SHELL_SYNC_WAKEUP").as_deref() == Some(OsStr::new("1")) {
		SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP
	} else {
		0
	}
});

/// A path a traced call changes: the argument holding the directory
/// descriptor it is relative to (`None`: the working directory), and the
/// argument pointing at it.
type PathArg = (Option<usize>, usize);

/// A call the filter reports, and the paths it changes.
struct Traced {
	nr:    libc::c_long,
	gate:  Gate,
	paths: &'static [PathArg],
}

/// Which calls of a [`Traced`] change files.
#[derive(Clone, Copy)]
enum Gate {
	/// Every call.
	Always,
	/// Calls whose open flags (this argument) may write; the filter checks.
	Flags(usize),
	/// Calls whose `struct open_how` (pointed at by this argument) may
	/// write; the supervisor checks, as the filter cannot read memory.
	OpenHow(usize),
}

#[cfg(all(target_arch = "x86_64", target_pointer_width = "64"))]
mod arch {
	use super::{Gate, SYS_OPENAT2, Traced};

	/// `AUDIT_ARCH_X86_64`.
	pub(super) const AUDIT_ARCH: Option<u32> = Some(0xc000_003e);

	pub(super) const TRACED: &[Traced] = &[
		Traced { nr: libc::SYS_openat, gate: Gate::Flags(2), paths: &[(Some(0), 1)] },
		Traced { nr: SYS_OPENAT2, gate: Gate::OpenHow(2), paths: &[(Some(0), 1)] },
		Traced {
			nr:    libc::SYS_renameat,
			gate:  Gate::Always,
			paths: &[(Some(0), 1), (Some(2), 3)],
		},
		Traced {
			nr:    libc::SYS_renameat2,
			gate:  Gate::Always,
			paths: &[(Some(0), 1), (Some(2), 3)],
		},
		Traced { nr: libc::SYS_unlinkat, gate: Gate::Always, paths: &[(Some(0), 1)] },
		Traced { nr: libc::SYS_linkat, gate: Gate::Always, paths: &[(Some(2), 3)] },
		Traced { nr: libc::SYS_truncate, gate: Gate::Always, paths: &[(None, 0)] },
		Traced { nr: libc::SYS_open, gate: Gate::Flags(1), paths: &[(None, 0)] },
		Traced { nr: libc::SYS_creat, gate: Gate::Always, paths: &[(None, 0)] },
		Traced { nr: libc::SYS_rename, gate: Gate::Always, paths: &[(None, 0), (None, 1)] },
		Traced { nr: libc::SYS_unlink, gate: Gate::Always, paths: &[(None, 0)] },
		Traced { nr: libc::SYS_link, gate: Gate::Always, paths: &[(None, 1)] },
	];
}

#[cfg(all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64"))]
mod arch {
	use super::{Gate, SYS_OPENAT2, Traced};

	/// `AUDIT_ARCH_AARCH64`.
	pub(super) const AUDIT_ARCH: Option<u32> = Some(0xc000_00b7);

	pub(super) const TRACED: &[Traced] = &[
		Traced { nr: libc::SYS_openat, gate: Gate::Flags(2), paths: &[(Some(0), 1)] },
		Traced { nr: SYS_OPENAT2, gate: Gate::OpenHow(2), paths: &[(Some(0), 1)] },
		Traced {
			nr:    libc::SYS_renameat,
			gate:  Gate::Always,
			paths: &[(Some(0), 1), (Some(2), 3)],
		},
		Traced {
			nr:    libc::SYS_renameat2,
			gate:  Gate::Always,
			paths: &[(Some(0), 1), (Some(2), 3)],
		},
		Traced { nr: libc::SYS_unlinkat, gate: Gate::Always, paths: &[(Some(0), 1)] },
		Traced { nr: libc::SYS_linkat, gate: Gate::Always, paths: &[(Some(2), 3)] },
		Traced { nr: libc::SYS_truncate, gate: Gate::Always, paths: &[(None, 0)] },
	];
}

/// Other architectures: no tracking.
#[cfg(not(any(
	all(target_arch = "x86_64", target_pointer_width = "64"),
	all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64"),
)))]
mod arch {
	use super::Traced;

	pub(super) const AUDIT_ARCH: Option<u32> = None;
	pub(super) const TRACED: &[Traced] = &[];
}

/// The filter, built before any fork: the forked child only reads it.
/// Empty where tracking is unsupported.
static FILTER: LazyLock<Vec<SockFilter>> = LazyLock::new(build_filter);

/// Instructions of one flags check.
const FLAGS_CHECK: usize = 3;

/// The filter: notifies the calls of [`TRACED`] that may change files and
/// allows everything else, every call through another ABI included.
fn build_filter() -> Vec<SockFilter> {
	let Some(audit_arch) = AUDIT_ARCH else {
		return Vec::new();
	};
	let flag_checks = TRACED
		.iter()
		.filter(|call| matches!(call.gate, Gate::Flags(_)))
		.count();
	// Layout: the ABI check (load, compare) and the number's load; one
	// comparison per traced call; allow any other call; the flags checks;
	// the shared returns. Jumps only go forward.
	let first_check = 3 + TRACED.len() + 1;
	let allow = first_check + FLAGS_CHECK * flag_checks;
	let notify = allow + 1;

	let mut filter = Vec::with_capacity(notify + 1);
	filter.push(load(offset_of!(SeccompData, arch)));
	jump(&mut filter, BPF_JEQ_K, audit_arch, 2, allow);
	filter.push(load(offset_of!(SeccompData, nr)));
	let mut check = first_check;
	for call in TRACED {
		let to = match call.gate {
			Gate::Flags(_) => {
				let at = check;
				check += FLAGS_CHECK;
				at
			},
			Gate::Always | Gate::OpenHow(_) => notify,
		};
		let next = filter.len() + 1;
		jump(&mut filter, BPF_JEQ_K, call.nr as u32, to, next);
	}
	filter.push(ret(SECCOMP_RET_ALLOW));
	assert_eq!(filter.len(), first_check, "seccomp filter layout");
	for call in TRACED {
		if let Gate::Flags(arg) = call.gate {
			// The flags are an `int`: the argument's low word (little-endian).
			filter.push(load(offset_of!(SeccompData, args) + arg * size_of::<u64>()));
			let next = filter.len() + 1;
			jump(&mut filter, BPF_JSET_K, DIRECTORY_FLAG, allow, next);
			jump(&mut filter, BPF_JSET_K, WRITE_FLAGS, notify, allow);
		}
	}
	assert_eq!(filter.len(), allow, "seccomp filter layout");
	filter.push(ret(SECCOMP_RET_ALLOW));
	filter.push(ret(SECCOMP_RET_USER_NOTIF));
	filter
}

/// Loads the 32-bit word at `offset` of the call's `seccomp_data`.
const fn load(offset: usize) -> SockFilter {
	SockFilter { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: offset as u32 }
}

/// Returns `action`.
const fn ret(action: u32) -> SockFilter {
	SockFilter { code: BPF_RET_K, jt: 0, jf: 0, k: action }
}

/// Appends a conditional jump to instruction `yes` (condition met) or `no`.
fn jump(filter: &mut Vec<SockFilter>, code: u16, k: u32, yes: usize, no: usize) {
	let at = filter.len();
	// Classic BPF jumps forward only, by an 8-bit count of skipped
	// instructions.
	let skip = |to: usize| {
		to.checked_sub(at + 1)
			.and_then(|skip| u8::try_from(skip).ok())
			.expect("seccomp filter jumps go forward by at most 255 instructions")
	};
	filter.push(SockFilter { code, jt: skip(yes), jf: skip(no), k });
}

/// Whether spawns can track their process tree's file changes: a supported
/// architecture, a kernel of at least [`MIN_KERNEL`] offering user
/// notifications, and `/proc`. Builds the filter.
pub(crate) fn supported() -> bool {
	static SUPPORTED: LazyLock<bool> = LazyLock::new(|| {
		!FILTER.is_empty()
			&& std::fs::read_to_string("/proc/sys/kernel/osrelease")
				.is_ok_and(|release| kernel_at_least(&release, MIN_KERNEL))
			&& user_notifications_available()
	});
	*SUPPORTED
}

/// Whether kernel `release` (`6.8.0-45-generic`) is at least
/// `major.minor`.
fn kernel_at_least(release: &str, (major, minor): (u32, u32)) -> bool {
	let mut numbers = release.trim().split('.').map(|part| {
		let digits = part.bytes().take_while(u8::is_ascii_digit).count();
		part[..digits].parse::<u32>().ok()
	});
	let version = (numbers.next().flatten(), numbers.next().flatten());
	matches!(version, (Some(have_major), Some(have_minor)) if (have_major, have_minor) >= (major, minor))
}

/// Whether the kernel offers `SECCOMP_RET_USER_NOTIF`.
fn user_notifications_available() -> bool {
	let action = SECCOMP_RET_USER_NOTIF;
	// SAFETY: SECCOMP_GET_ACTION_AVAIL reads the `u32` action behind the
	// pointer, which outlives the call.
	unsafe { libc::syscall(libc::SYS_seccomp, SECCOMP_GET_ACTION_AVAIL, 0, &raw const action) == 0 }
}

/// Whether `path` is a set-user-ID or set-group-ID program, which loses its
/// privileges under the filter (`PR_SET_NO_NEW_PRIVS`).
pub(super) fn is_setuid_or_setgid(path: &Path) -> bool {
	std::fs::metadata(path).is_ok_and(|meta| meta.mode() & (libc::S_ISUID | libc::S_ISGID) != 0)
}

/// The child's half of a tracked spawn: its end of the socket, and the
/// filter to install.
pub(super) struct ChildSetup {
	sock:   OwnedFd,
	filter: &'static [SockFilter],
}

/// The parent's half of a tracked spawn: its end of the socket the
/// children's listeners arrive on.
pub(super) struct ParentChannel {
	sock: OwnedFd,
}

/// Written by a child that installed the filter but could not pass on its
/// listener.
const LOST_LISTENER: &[u8] = b"omp: file-change tracking: cannot pass the seccomp listener on\n";

impl ChildSetup {
	/// Both halves of a tracked spawn; builds the filter, so the forked
	/// child only reads it. `Unsupported` on architectures without tracking.
	pub(super) fn new() -> io::Result<(Self, ParentChannel)> {
		let filter: &'static [SockFilter] = &FILTER;
		if filter.is_empty() {
			return Err(io::ErrorKind::Unsupported.into());
		}
		let mut fds = [0; 2];
		// SAFETY: `fds` has room for the two descriptors socketpair returns.
		let made = unsafe {
			libc::socketpair(
				libc::AF_UNIX,
				libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC,
				0,
				fds.as_mut_ptr(),
			)
		};
		if made < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: socketpair returned two new descriptors, now ours.
		let (parent, child) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
		Ok((Self { sock: child, filter }, ParentChannel { sock: parent }))
	}

	/// Installs the filter and sends its listener to the parent, then closes
	/// the listener and this end of the socket. Without the filter (no
	/// `PR_SET_NO_NEW_PRIVS`, a refused filter, a tree under a listener
	/// already) it only closes the socket, and the program runs untracked.
	/// A child holding the filter but unable to pass its listener on exits
	/// with status 126: every call the filter traps would fail with `ENOSYS`.
	///
	/// Async-signal-safe: no allocation, no lock.
	///
	/// # Safety
	///
	/// Call in the forked child as its last step before `execve`: the filter
	/// traps every later call, and a trapped call waits for a supervisor the
	/// parent starts only after the launch. The child must then exec or
	/// `_exit` without dropping `self`, whose descriptor this closes.
	pub(super) unsafe fn install_in_child(&self) {
		let sock = self.sock.as_raw_fd();
		let prog = SockFprog { len: self.filter.len() as u16, filter: self.filter.as_ptr() };
		let (on, unused): (libc::c_ulong, libc::c_ulong) = (1, 0);
		// SAFETY: plain calls on integers and on `prog`, which points at the
		// 'static filter; the caller owns `sock` and is about to exec.
		unsafe {
			if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, on, unused, unused, unused) == 0 {
				let listener = libc::syscall(
					libc::SYS_seccomp,
					SECCOMP_SET_MODE_FILTER,
					SECCOMP_FILTER_FLAG_NEW_LISTENER,
					&raw const prog,
				) as libc::c_int;
				if listener >= 0 {
					let sent = send_fd(sock, listener);
					libc::close(listener);
					if !sent {
						libc::write(2, LOST_LISTENER.as_ptr().cast(), LOST_LISTENER.len());
						libc::_exit(126);
					}
				}
			}
			libc::close(sock);
		}
	}
}

impl ParentChannel {
	/// Starts the thread that serves the children's listeners for
	/// `collector`; it ends once the socket has ended (every child's end and
	/// the parent's [`ChildSetup`] closed) and every listener has hung up.
	/// Never blocks: a child may still be on its way to its exec (an open of
	/// a FIFO). The thread yields the flags its listeners took
	/// ([`supervisor_loop`]); `None`: no thread.
	pub(super) fn start_supervisor(
		self,
		collector: ChangeCollector,
	) -> Option<thread::JoinHandle<u64>> {
		self.supervise(collector, *WAKE_FLAGS)
	}

	/// [`Self::start_supervisor`] asking each listener for `flags`
	/// ([`set_notify_flags`]).
	fn supervise(self, collector: ChangeCollector, flags: u64) -> Option<thread::JoinHandle<u64>> {
		let sock = self.sock;
		// Without the thread the socket closes, and with it any listener in
		// flight: the calls the filter traps then fail with `ENOSYS`.
		thread::Builder::new()
			.name("omp-seccomp".to_owned())
			.stack_size(128 << 10)
			.spawn(move || supervisor_loop(sock, collector, flags))
			.ok()
	}
}

/// Sets `flags` on `listener` (`SECCOMP_IOCTL_NOTIF_SET_FLAGS`). Kernels
/// before 6.6 refuse it with `EINVAL`, as every kernel refuses an unknown
/// flag; the listener then works as it did.
fn set_notify_flags(listener: RawFd, flags: u64) -> io::Result<()> {
	// SAFETY: the request takes its argument by value; no memory is shared.
	if unsafe { libc::ioctl(listener, SECCOMP_IOCTL_NOTIF_SET_FLAGS, flags) } == 0 {
		Ok(())
	} else {
		Err(io::Error::last_os_error())
	}
}

/// Bytes of one `SCM_RIGHTS` message carrying one descriptor.
const FD_SPACE: usize = {
	// SAFETY: CMSG_SPACE only computes a size.
	let space = unsafe { libc::CMSG_SPACE(size_of::<RawFd>() as libc::c_uint) };
	space as usize
};

/// Room for one `SCM_RIGHTS` message carrying one descriptor, aligned for
/// its header.
#[repr(C, align(8))]
struct Control {
	bytes: [u8; FD_SPACE],
}

const _: () = assert!(align_of::<Control>() >= align_of::<libc::cmsghdr>());

/// A message of the one buffer `iov` with `control` for its ancillary
/// data. Async-signal-safe.
const fn message(iov: &mut libc::iovec, control: &mut Control) -> libc::msghdr {
	// SAFETY: all-zero bytes are a valid `msghdr`: null pointers, zero
	// lengths and (musl) zero padding.
	let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
	msg.msg_iov = iov;
	msg.msg_iovlen = 1;
	msg.msg_control = control.bytes.as_mut_ptr().cast();
	msg.msg_controllen = FD_SPACE as _;
	msg
}

/// Sends `fd` over `sock` with a byte of payload; false when it could not.
/// Async-signal-safe.
fn send_fd(sock: RawFd, fd: RawFd) -> bool {
	let mut byte = [1u8];
	let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: byte.len() };
	let mut control = Control { bytes: [0; FD_SPACE] };
	let msg = message(&mut iov, &mut control);
	// SAFETY: `msg` describes `control`, aligned and with room for one
	// header and one descriptor, so its first header is not null.
	unsafe {
		let cmsg = libc::CMSG_FIRSTHDR(&raw const msg);
		(*cmsg).cmsg_level = libc::SOL_SOCKET;
		(*cmsg).cmsg_type = libc::SCM_RIGHTS;
		(*cmsg).cmsg_len = libc::CMSG_LEN(size_of::<RawFd>() as libc::c_uint) as _;
		libc::CMSG_DATA(cmsg).cast::<RawFd>().write_unaligned(fd);
	}
	loop {
		// SAFETY: `msg` and the buffers it points at are live for the call.
		if unsafe { libc::sendmsg(sock, &raw const msg, libc::MSG_NOSIGNAL) } >= 0 {
			return true;
		}
		if errno() != libc::EINTR {
			return false;
		}
	}
}

/// What one message on the parent's socket brought.
enum Received {
	/// A child's listener.
	Listener(OwnedFd),
	/// No descriptor (the parent's descriptor table was full).
	Nothing,
	/// Every child's end is closed.
	End,
}

/// Receives one message from `sock`, close-on-exec.
fn recv_fd(sock: RawFd) -> Received {
	let mut byte = [0u8];
	let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: byte.len() };
	let mut control = Control { bytes: [0; FD_SPACE] };
	let mut msg = message(&mut iov, &mut control);
	let received = loop {
		// SAFETY: `msg` describes `iov` and `control`, live and writable for
		// the call.
		let received = unsafe { libc::recvmsg(sock, &raw mut msg, libc::MSG_CMSG_CLOEXEC) };
		if received >= 0 || errno() != libc::EINTR {
			break received;
		}
	};
	if received <= 0 {
		return Received::End;
	}
	// SAFETY: `msg` holds the control length the kernel wrote, which
	// CMSG_FIRSTHDR checks covers a header.
	let cmsg = unsafe { libc::CMSG_FIRSTHDR(&raw const msg) };
	if cmsg.is_null() {
		return Received::Nothing;
	}
	// SAFETY: a non-null header lies at the start of `control`, aligned.
	let header = unsafe { cmsg.read() };
	if header.cmsg_level != libc::SOL_SOCKET || header.cmsg_type != libc::SCM_RIGHTS {
		return Received::Nothing;
	}
	// SAFETY: the kernel writes a rights header only with a descriptor
	// after it, installed in our table.
	let fd = unsafe { libc::CMSG_DATA(cmsg).cast::<RawFd>().read_unaligned() };
	// SAFETY: the received descriptor is new and ours.
	Received::Listener(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// Serves the listeners arriving on `sock` until the socket has ended and
/// every listener has hung up, asking each for `flags` first. Returns the
/// flags every listener took: `flags`, or 0 once one refused them.
fn supervisor_loop(sock: OwnedFd, collector: ChangeCollector, flags: u64) -> u64 {
	let mut taken = flags;
	let mut sock = Some(sock);
	let mut listeners: Vec<OwnedFd> = Vec::with_capacity(1);
	let mut polled: Vec<libc::pollfd> = Vec::with_capacity(2);
	let mut buf = [0; PATH_BYTES];
	while sock.is_some() || !listeners.is_empty() {
		polled.clear();
		polled.extend(sock.iter().chain(&listeners).map(|fd| libc::pollfd {
			fd:      fd.as_raw_fd(),
			events:  libc::POLLIN,
			revents: 0,
		}));
		// SAFETY: `polled` holds `polled.len()` initialized entries.
		if unsafe { libc::poll(polled.as_mut_ptr(), polled.len() as libc::nfds_t, -1) } < 0 {
			if errno() == libc::EINTR {
				continue;
			}
			break;
		}
		let (sock_polled, listeners_polled) = polled.split_at(usize::from(sock.is_some()));
		let mut events = listeners_polled.iter().map(|entry| entry.revents);
		listeners.retain(|listener| match events.next() {
			Some(revents) if revents & libc::POLLIN != 0 => {
				serve(listener.as_raw_fd(), &collector, &mut buf)
			},
			// Hung up: every process using its filter is gone. (A bare
			// POLLERR is a poll interrupted by a signal.)
			Some(revents) => revents & libc::POLLHUP == 0,
			None => true,
		});
		if sock_polled.first().is_some_and(|entry| entry.revents != 0)
			&& let Some(socket) = &sock
		{
			match recv_fd(socket.as_raw_fd()) {
				Received::Listener(listener) => {
					// A stop costs two wake-ups; the flag asks for each on the
					// waking CPU (a hint). Refused: the listener works as before.
					if flags != 0 && set_notify_flags(listener.as_raw_fd(), flags).is_err() {
						taken = 0;
					}
					listeners.push(listener);
				},
				Received::Nothing => {},
				Received::End => sock = None,
			}
		}
	}
	taken
}

/// Answers one notification on `listener`: remembers the paths the call is
/// about to change, then lets it proceed. False when the listener failed.
fn serve(listener: RawFd, collector: &ChangeCollector, buf: &mut [u8; PATH_BYTES]) -> bool {
	// Zeroed: the kernel refuses anything else.
	let mut req = SeccompNotif::default();
	// SAFETY: `req` is a writable `struct seccomp_notif`, the size the
	// request encodes.
	if unsafe { libc::ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &raw mut req) } < 0 {
		// ENOENT: the caller is gone (killed while waiting).
		return matches!(errno(), libc::EINTR | libc::ENOENT);
	}
	record(&req, collector, buf);
	let resp = SeccompNotifResp {
		id:    req.id,
		val:   0,
		error: 0,
		flags: SECCOMP_USER_NOTIF_FLAG_CONTINUE,
	};
	loop {
		// SAFETY: `resp` is a `struct seccomp_notif_resp`, the size the
		// request encodes.
		if unsafe { libc::ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &raw const resp) } == 0 {
			return true;
		}
		match errno() {
			libc::EINTR => {},
			// The caller is gone, or a signal interrupted its call (which
			// restarts with a new notification).
			libc::ENOENT => return true,
			_ => return false,
		}
	}
}

/// Touches the paths the call of `req` is about to change.
fn record(req: &SeccompNotif, collector: &ChangeCollector, buf: &mut [u8; PATH_BYTES]) {
	let Some(call) = TRACED
		.iter()
		.find(|call| call.nr == libc::c_long::from(req.data.nr))
	else {
		return;
	};
	let pid = req.pid as libc::pid_t;
	let args = &req.data.args;
	if let Gate::OpenHow(arg) = call.gate
		&& !read_u64(pid, args[arg]).is_some_and(opens_to_write)
	{
		return;
	}
	for &(dir_arg, path_arg) in call.paths {
		let dirfd = dir_arg.map_or(libc::AT_FDCWD, |arg| args[arg] as libc::c_int);
		if let Some(path) =
			read_child_cstr(pid, args[path_arg], buf).and_then(|path| resolve_at(pid, dirfd, path))
		{
			collector.touch(&path);
		}
	}
}

/// Whether open `flags` may change the file they name.
const fn opens_to_write(flags: u64) -> bool {
	flags & WRITE_FLAGS as u64 != 0 && flags & DIRECTORY_FLAG as u64 == 0
}

/// Longest path a call takes, with its NUL (`PATH_MAX`).
const PATH_BYTES: usize = libc::PATH_MAX as usize;
/// The smallest page: a read within one never runs into an unmapped
/// neighbour, whatever the page size.
const PAGE: usize = 4096;

/// Reads into `buf` as many bytes at `addr` in process `pid` as it can.
fn read_child(pid: libc::pid_t, addr: u64, buf: &mut [u8]) -> Option<usize> {
	let local = libc::iovec { iov_base: buf.as_mut_ptr().cast(), iov_len: buf.len() };
	let remote =
		libc::iovec { iov_base: ptr::without_provenance_mut(addr as usize), iov_len: buf.len() };
	// SAFETY: `local` covers `buf`, writable for its length; the kernel
	// checks `remote` against the other process's address space.
	let read = unsafe { libc::process_vm_readv(pid, &raw const local, 1, &raw const remote, 1, 0) };
	usize::try_from(read).ok()
}

/// The `u64` at `addr` in process `pid`.
fn read_u64(pid: libc::pid_t, addr: u64) -> Option<u64> {
	let mut bytes = [0; 8];
	if read_child(pid, addr, &mut bytes)? < bytes.len() {
		return None;
	}
	Some(u64::from_ne_bytes(bytes))
}

/// The NUL-terminated string at `addr` in process `pid`, read into `buf` a
/// page at most at a time, so the page after the string's end is never
/// read; `None` past `PATH_MAX` or unreadable memory.
fn read_child_cstr(pid: libc::pid_t, addr: u64, buf: &mut [u8; PATH_BYTES]) -> Option<&[u8]> {
	let mut len = 0;
	while len < buf.len() {
		let at = addr.checked_add(len as u64)?;
		let chunk = (buf.len() - len).min(PAGE - (at as usize % PAGE));
		let read = read_child(pid, at, &mut buf[len..len + chunk])?;
		if let Some(nul) = buf[len..len + read].iter().position(|&byte| byte == 0) {
			return Some(&buf[..len + nul]);
		}
		if read < chunk {
			return None;
		}
		len += read;
	}
	None
}

/// Host path `path` names for process `pid` relative to directory
/// descriptor `dirfd` (`AT_FDCWD`: its working directory); `None` for an
/// empty path or a directory that cannot be resolved.
fn resolve_at(pid: libc::pid_t, dirfd: libc::c_int, path: &[u8]) -> Option<PathBuf> {
	let path = Path::new(OsStr::from_bytes(path));
	if path.as_os_str().is_empty() {
		return None;
	}
	if path.is_absolute() {
		return Some(normalize(path));
	}
	let dir = match dirfd {
		libc::AT_FDCWD => format!("/proc/{pid}/cwd"),
		fd if fd >= 0 => format!("/proc/{pid}/fd/{fd}"),
		_ => return None,
	};
	// Not a directory (`socket:[…]`): the call fails anyway.
	let dir = std::fs::read_link(dir)
		.ok()
		.filter(|dir| dir.is_absolute())?;
	Some(normalize(&dir.join(path)))
}

/// Absolute `path` without `.` components or repeated separators; with
/// `..` components, its directory's real path joined with its name, as the
/// kernel resolves it.
fn normalize(path: &Path) -> PathBuf {
	let lexical = || path.components().collect::<PathBuf>();
	if !path.components().any(|part| part == Component::ParentDir) {
		return lexical();
	}
	match (path.parent(), path.file_name()) {
		(Some(dir), Some(name)) => {
			std::fs::canonicalize(dir).map_or_else(|_| lexical(), |dir| dir.join(name))
		},
		_ => std::fs::canonicalize(path).unwrap_or_else(|_| lexical()),
	}
}

#[cfg(test)]
mod tests {
	use std::{
		io,
		os::{fd::AsRawFd as _, unix::process::CommandExt as _},
		path::{Path, PathBuf},
		process::{Child, Command, ExitStatus, Stdio},
		sync::{Arc, Mutex},
		thread::JoinHandle,
		time::{Duration, Instant},
	};

	use omp_vfs::{ChangeCollector, ChangeSink, Fs};
	use tempfile::TempDir;

	use super::{
		ChildSetup, ParentChannel, Received, SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP, recv_fd,
		set_notify_flags, supported,
	};

	/// A flag no kernel knows: refused everywhere, as kernels before 6.6
	/// refuse the synchronous wake-up.
	const UNKNOWN_FLAG: u64 = 1 << 63;

	/// A reported change: the file's name below the root, and its text before
	/// and after (`None`: no file).
	type Change = (String, Option<String>, Option<String>);

	fn change(name: &str, before: Option<&str>, after: Option<&str>) -> Change {
		(name.to_owned(), before.map(str::to_owned), after.map(str::to_owned))
	}

	/// Records what a collector asks and tells about paths below `root`, and
	/// refuses every other path.
	struct Log {
		root:    PathBuf,
		asked:   Mutex<Vec<PathBuf>>,
		changes: Mutex<Vec<Change>>,
	}

	impl ChangeSink for Log {
		fn wants(&self, path: &Path) -> bool {
			let wanted = path.starts_with(&self.root);
			if wanted {
				self.asked.lock().unwrap().push(path.to_owned());
			}
			wanted
		}

		fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
			let text = |side: Option<Vec<u8>>| side.map(|bytes| String::from_utf8(bytes).unwrap());
			let name = path
				.strip_prefix(&self.root)
				.unwrap()
				.to_string_lossy()
				.into_owned();
			self
				.changes
				.lock()
				.unwrap()
				.push((name, text(before), text(after)));
		}
	}

	/// A directory whose changes a collector reports to a [`Log`].
	struct Tracked {
		_dir:      TempDir,
		log:       Arc<Log>,
		collector: ChangeCollector,
	}

	impl Tracked {
		/// A directory holding `files` (name, text); `None` where the kernel
		/// cannot track.
		fn new(files: &[(&str, &str)]) -> Option<Self> {
			if !supported() {
				eprintln!("seccomp user notifications unavailable: skipped");
				return None;
			}
			let dir = tempfile::tempdir().unwrap();
			// Canonical, as the supervisor resolves paths through `/proc`.
			let root = dir.path().canonicalize().unwrap();
			for &(name, text) in files {
				std::fs::write(root.join(name), text).unwrap();
			}
			let log = Arc::new(Log { root, asked: Mutex::default(), changes: Mutex::default() });
			let collector = Fs::native()
				.with_change_sink(log.clone())
				.change_collector()
				.unwrap();
			Some(Self { _dir: dir, log, collector })
		}

		/// Runs `program` with `args` in the directory under the filter, until
		/// it exits.
		fn run(&self, program: &str, args: &[&str]) -> ExitStatus {
			self
				.run_supervised(program, args, ParentChannel::start_supervisor)
				.0
		}

		/// [`Self::run`] with the supervisor `start` starts, returned beside
		/// the program's status.
		fn run_supervised(
			&self,
			program: &str,
			args: &[&str],
			start: impl FnOnce(ParentChannel, ChangeCollector) -> Option<JoinHandle<u64>>,
		) -> (ExitStatus, JoinHandle<u64>) {
			let (mut child, channel) = spawn_filtered(program, args, &self.log.root);
			let supervisor = start(channel, self.collector.clone()).expect("no supervisor thread");
			(child.wait().unwrap(), supervisor)
		}

		/// The changes reported once the collector flushed, sorted.
		fn changes(&self) -> Vec<Change> {
			self.collector.flush();
			let mut changes = std::mem::take(&mut *self.log.changes.lock().unwrap());
			changes.sort();
			changes
		}
	}

	#[test]
	fn tracks_native_write_rename_and_unlink() {
		let files = [("a.txt", "old\n"), ("b.txt", "b\n"), ("gone.txt", "gone\n")];
		let Some(tracked) = Tracked::new(&files) else {
			return;
		};
		let status =
			tracked.run("/bin/sh", &["-c", "echo edited > a.txt; mv b.txt c.txt; rm gone.txt"]);
		assert!(status.success());
		assert_eq!(tracked.changes(), [
			change("a.txt", Some("old\n"), Some("edited\n")),
			change("b.txt", Some("b\n"), None),
			change("c.txt", None, Some("b\n")),
			change("gone.txt", Some("gone\n"), None),
		]);
	}

	#[test]
	fn tracks_grandchild_across_env_i() {
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		// `; true`: the outer shell forks the inner one rather than exec it.
		let status = tracked.run("/usr/bin/env", &[
			"-i",
			"/bin/sh",
			"-c",
			"/bin/sh -c \"echo deep > deep.txt\"; true",
		]);
		assert!(status.success());
		assert_eq!(tracked.changes(), [change("deep.txt", None, Some("deep\n"))]);
	}

	#[test]
	fn does_not_report_readonly_opens() {
		let Some(tracked) = Tracked::new(&[("a.txt", "kept\n")]) else {
			return;
		};
		let status = tracked.run("/bin/sh", &["-c", "cat a.txt > /dev/null"]);
		assert!(status.success());
		assert_eq!(tracked.changes(), Vec::<Change>::new());
		// The filter let the read-only open through unnotified.
		assert_eq!(*tracked.log.asked.lock().unwrap(), Vec::<PathBuf>::new());
	}

	#[test]
	fn flush_does_not_hang_on_background_grandchild() {
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		let started = Instant::now();
		// The orphaned sleep keeps the filter, and so the supervisor, alive
		// past the shell's exit.
		let status = tracked.run("/bin/sh", &["-c", "echo ok > a.txt; (sleep 5 &)"]);
		let changes = tracked.changes();
		let elapsed = started.elapsed();
		assert!(status.success());
		assert!(elapsed < Duration::from_secs(2), "flushed after {elapsed:?}");
		assert_eq!(changes, [change("a.txt", None, Some("ok\n"))]);
	}

	/// Starts `program` with `args` in `dir` under the filter; its listener
	/// waits on the returned channel.
	fn spawn_filtered(program: &str, args: &[&str], dir: &Path) -> (Child, ParentChannel) {
		let (setup, channel) = ChildSetup::new().unwrap();
		let mut command = Command::new(program);
		command
			.args(args)
			.current_dir(dir)
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null());
		let install = move || {
			// SAFETY: runs in the forked child, last before its exec.
			unsafe { setup.install_in_child() };
			Ok(())
		};
		// SAFETY: the hook is async-signal-safe.
		unsafe { command.pre_exec(install) };
		let child = command.spawn().unwrap();
		// The hook goes with the command, and our end of the child's socket
		// with it.
		drop(command);
		(child, channel)
	}

	/// Whether this process may set `flags` on a listener, asked of the
	/// listener of a `/bin/true` directly. The kernel's version does not
	/// tell: a backport takes the flag earlier, an ioctl allowlist refuses
	/// it later. The listener is closed before the child is reaped: a call
	/// the child stops on then fails with `ENOSYS` instead of waiting for an
	/// answer nobody gives.
	fn listener_takes(flags: u64) -> io::Result<()> {
		let (mut child, channel) = spawn_filtered("/bin/true", &[], Path::new("/"));
		let Received::Listener(listener) = recv_fd(channel.sock.as_raw_fd()) else {
			panic!("the child sent no listener");
		};
		let taken = set_notify_flags(listener.as_raw_fd(), flags);
		drop(listener);
		child.wait().unwrap();
		taken
	}

	/// Every stop of a busy tree is recorded, the same with the synchronous
	/// wake-up as with a listener that refused its flag (a kernel before 6.6).
	#[test]
	fn records_every_stop_with_or_without_the_synchronous_wake_up() {
		let script =
			"i=0; while [ $i -lt 100 ]; do echo $i > f$i; i=$((i+1)); done; mv f1 moved; rm f2";
		let mut expected: Vec<_> = (0..100)
			.filter(|i| ![1, 2].contains(i))
			.map(|i| change(&format!("f{i}"), None, Some(&format!("{i}\n"))))
			.collect();
		expected.push(change("moved", None, Some("1\n")));
		expected.sort();
		let Some(synced) = Tracked::new(&[]) else {
			return;
		};
		let (status, supervisor) =
			synced.run_supervised("/bin/sh", &["-c", script], |channel, collector| {
				channel.supervise(collector, SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP)
			});
		assert!(status.success());
		supervisor.join().unwrap();
		assert_eq!(synced.changes(), expected);
		let refused = Tracked::new(&[]).unwrap();
		let (status, supervisor) =
			refused.run_supervised("/bin/sh", &["-c", script], |channel, collector| {
				channel.supervise(collector, UNKNOWN_FLAG)
			});
		assert!(status.success());
		assert_eq!(supervisor.join().unwrap(), 0);
		assert_eq!(refused.changes(), expected);
	}

	#[test]
	fn supervisor_uses_synchronous_wake_up_only_when_requested_and_supported() {
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		const CHILD: &str = "OMP_WAKE_TEST_CASE";
		if let Some(case) = super::env::var_os(CHILD) {
			let expected =
				if case == "enabled" && listener_takes(SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP).is_ok() {
					SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP
				} else {
					0
				};
			let (status, supervisor) = tracked.run_supervised(
				"/bin/sh",
				&["-c", "echo x > a.txt"],
				ParentChannel::start_supervisor,
			);
			assert!(status.success());
			assert_eq!(supervisor.join().unwrap(), expected);
			assert_eq!(tracked.changes(), [change("a.txt", None, Some("x\n"))]);
			return;
		}
		for (case, value) in [("unset", None), ("off", Some("0")), ("enabled", Some("1"))] {
			let mut child = Command::new(super::env::current_exe().unwrap());
			child
				.arg("supervisor_uses_synchronous_wake_up_only_when_requested_and_supported")
				.env(CHILD, case)
				.env_remove("OMP_SHELL_SYNC_WAKEUP");
			if let Some(value) = value {
				child.env("OMP_SHELL_SYNC_WAKEUP", value);
			}
			assert!(child.status().unwrap().success(), "{case}");
		}
	}
}
