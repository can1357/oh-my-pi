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
//! Where the spawn starts the program through the track helper
//! ([`super::track`]), the helper takes these two steps in itself before
//! it execs the program, so the host is not forked.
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
	ffi::OsStr,
	io,
	mem::offset_of,
	os::{
		fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd},
		unix::{ffi::OsStrExt, fs::MetadataExt},
	},
	path::{Component, Path, PathBuf},
	ptr, slice,
	sync::LazyLock,
	thread,
};

use omp_vfs::ChangeCollector;

use self::arch::{AUDIT_ARCH, TRACED};
use super::{ChildRedir, ChildRedirs, Source, dup_from, errno};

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
const _: () = assert!(NOTIF_RECV == 0xc050_2100 && NOTIF_SEND == 0xc018_2101);
// `libc::Ioctl`: `c_ulong` on glibc, `c_int` on musl.
const SECCOMP_IOCTL_NOTIF_RECV: libc::Ioctl = NOTIF_RECV as libc::Ioctl;
const SECCOMP_IOCTL_NOTIF_SEND: libc::Ioctl = NOTIF_SEND as libc::Ioctl;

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

/// The filter's instructions as bytes (`struct sock_filter`, native
/// order), for a helper that installs it ([`super::track`]). Empty where
/// tracking is unsupported.
pub(super) fn filter_bytes() -> &'static [u8] {
	let filter: &'static [SockFilter] = &FILTER;
	// SAFETY: `SockFilter` is plain data of 8 bytes without padding (asserted
	// above), so the instructions are `8 * len` initialized bytes, which live
	// as long as the 'static filter.
	unsafe { slice::from_raw_parts(filter.as_ptr().cast::<u8>(), size_of_val(filter)) }
}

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
pub(super) const LOST_LISTENER: &[u8] =
	b"omp: file-change tracking: cannot pass the seccomp listener on\n";

impl ChildSetup {
	/// The child's end of the socket, which a helper installing the filter
	/// in itself sends the listener over ([`super::track`]).
	pub(super) fn child_sock(&self) -> BorrowedFd<'_> {
		self.sock.as_fd()
	}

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

	/// A fork, including a helper fallback, uses the original socket after
	/// installing the program's fds, the measuring pipe and any redirections.
	/// Skip only occupied numbers: a high target may be near RLIMIT_NOFILE.
	pub(super) fn avoid_targets(
		&mut self,
		fds: &[(RawFd, Source)],
		redirs: Option<&ChildRedirs>,
	) -> io::Result<()> {
		let reserved = |sock| {
			fds.iter().any(|(target, _)| *target == sock)
				|| redirs.is_some_and(|steps| {
					steps.list.iter().any(|step| match step {
						ChildRedir::Open { fds, .. } => fds.contains(&sock),
						ChildRedir::Dup { fd, src, .. } => *fd == sock || *src == sock,
						ChildRedir::Close { fd } => *fd == sock,
					})
				})
		};
		while reserved(self.sock.as_raw_fd()) {
			self.sock = dup_from(self.sock.as_fd(), self.sock.as_raw_fd() + 1)?;
		}
		Ok(())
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
	/// a FIFO).
	pub(super) fn start_supervisor(self, collector: ChangeCollector) {
		let sock = self.sock;
		// Without the thread the socket closes, and with it any listener in
		// flight: the calls the filter traps then fail with `ENOSYS`.
		let _ = thread::Builder::new()
			.name("omp-seccomp".to_owned())
			.stack_size(128 << 10)
			.spawn(move || supervisor_loop(sock, collector));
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
/// every listener has hung up.
fn supervisor_loop(sock: OwnedFd, collector: ChangeCollector) {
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
				Received::Listener(listener) => listeners.push(listener),
				Received::Nothing => {},
				Received::End => sock = None,
			}
		}
	}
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
		env, fs,
		io::{self, Write as _},
		iter, mem,
		os::{
			fd::{AsFd as _, AsRawFd as _, OwnedFd},
			unix::{ffi::OsStrExt as _, fs::PermissionsExt as _, process::CommandExt as _},
		},
		path::{Path, PathBuf},
		process::{Command, Stdio},
		sync::{Arc, Mutex},
		thread,
	};
	#[cfg(all(target_arch = "x86_64", target_env = "gnu"))]
	use std::{hint::black_box, sync::atomic::Ordering};

	use bstr::BString;
	use omp_vfs::{ChangeCollector, ChangeSink, Fs};
	use tempfile::TempDir;

	use super::{
		super::{
			dup_from,
			tests::{NEW, argv, pgid, spec, until, wait},
			track,
		},
		ChildSetup, supported,
	};
	use crate::{
		bash::{
			ChildRedir, ChildRedirs, EnvView, ExitStatus, ExtProc, OpenFlags, OsHandle, Rlimit,
			Signal, StdioSpec,
		},
		sys::{
			StdFile, rlimit,
			spawn::{NativeSpawner, SpawnChanges},
		},
	};

	/// A reported change: the file's name below the root, and its text before
	/// and after (`None`: no file).
	type Change = (String, Option<String>, Option<String>);

	fn change(name: &str, before: Option<&str>, after: Option<&str>) -> Change {
		(name.to_owned(), before.map(str::to_owned), after.map(str::to_owned))
	}

	/// How a tracked program starts.
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	enum Via {
		/// A fork whose hook installs the filter
		/// ([`ChildSetup::install_in_child`]).
		Hook,
		/// The spawner: through the track helper where it runs.
		Spawner,
		/// The spawner without the helper, as where none can be built: the
		/// fork path, the filter installed by its hook.
		Fallback,
	}

	const VIAS: [Via; 3] = [Via::Hook, Via::Spawner, Via::Fallback];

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
				fs::write(root.join(name), text).unwrap();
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
		fn run(&self, via: Via, program: &str, args: &[&str]) -> ExitStatus {
			if via == Via::Hook {
				return self.run_hooked(program, args, Stdio::null());
			}
			let mut p = self.spawn(via, program, args).unwrap();
			wait(&mut p)
		}

		/// Starts `program` with `args` in the directory through the spawner,
		/// as the shell does.
		fn spawn(&self, via: Via, program: &str, args: &[&str]) -> io::Result<Box<dyn ExtProc>> {
			self.spawn_with(via, program, args, None, Vec::new())
		}

		fn spawn_with(
			&self,
			via: Via,
			program: &str,
			args: &[&str],
			stdin: Option<io::PipeReader>,
			extra_fds: Vec<(i32, StdioSpec)>,
		) -> io::Result<Box<dyn ExtProc>> {
			let words: Vec<&str> = iter::once(program).chain(args.iter().copied()).collect();
			let argv: Vec<BString> = argv(&words);
			let env = EnvView::default();
			let mut spec = spec(&argv, &env, NEW);
			spec.cwd = self.log.root.as_os_str().as_bytes().into();
			if let Some(reader) = stdin {
				let file = fs::File::from(OwnedFd::from(reader));
				spec.stdio[0] = StdioSpec::File(Box::new(StdFile::new(file)));
			}
			spec.extra_fds = extra_fds;
			track::UNAVAILABLE.set(via == Via::Fallback);
			let spawned = NativeSpawner::default()
				.spawn_tracked(spec, Some(SpawnChanges::Shared(self.collector.clone())));
			track::UNAVAILABLE.set(false);
			spawned
		}

		/// Runs `program` with `args` in a fork whose hook installs the filter.
		fn run_hooked(&self, program: &str, args: &[&str], stdin: Stdio) -> ExitStatus {
			let (setup, channel) = ChildSetup::new().unwrap();
			let mut command = Command::new(program);
			command
				.args(args)
				.current_dir(&self.log.root)
				.stdin(stdin)
				.stdout(Stdio::null())
				.stderr(Stdio::null());
			let install = move || {
				// SAFETY: runs in the forked child, last before its exec.
				unsafe { setup.install_in_child() };
				Ok(())
			};
			// SAFETY: the hook is async-signal-safe.
			unsafe { command.pre_exec(install) };
			let mut child = command.spawn().unwrap();
			// The hook goes with the command, and our end of the child's
			// socket with it.
			drop(command);
			channel.start_supervisor(self.collector.clone());
			let status = child.wait().unwrap();
			ExitStatus::Exited(status.code().expect("exited"))
		}

		/// The changes reported once the collector flushed, sorted.
		fn changes(&self) -> Vec<Change> {
			self.collector.flush();
			let mut changes = mem::take(&mut *self.log.changes.lock().unwrap());
			changes.sort();
			changes
		}
	}

	#[test]
	fn tracks_native_write_rename_and_unlink() {
		for via in VIAS {
			let files = [("a.txt", "old\n"), ("b.txt", "b\n"), ("gone.txt", "gone\n")];
			let Some(tracked) = Tracked::new(&files) else {
				return;
			};
			let status = tracked
				.run(via, "/bin/sh", &["-c", "echo edited > a.txt; mv b.txt c.txt; rm gone.txt"]);
			assert_eq!(status, ExitStatus::Exited(0), "{via:?}");
			assert_eq!(
				tracked.changes(),
				[
					change("a.txt", Some("old\n"), Some("edited\n")),
					change("b.txt", Some("b\n"), None),
					change("c.txt", None, Some("b\n")),
					change("gone.txt", Some("gone\n"), None),
				],
				"{via:?}"
			);
		}
	}

	#[test]
	fn tracks_grandchild_across_env_i() {
		for via in VIAS {
			let Some(tracked) = Tracked::new(&[]) else {
				return;
			};
			// `; true`: the outer shell forks the inner one rather than exec it.
			let status = tracked.run(via, "/usr/bin/env", &[
				"-i",
				"/bin/sh",
				"-c",
				"/bin/sh -c \"echo deep > deep.txt\"; true",
			]);
			assert_eq!(status, ExitStatus::Exited(0), "{via:?}");
			assert_eq!(tracked.changes(), [change("deep.txt", None, Some("deep\n"))], "{via:?}");
		}
	}

	#[test]
	fn does_not_report_readonly_opens() {
		for via in VIAS {
			let Some(tracked) = Tracked::new(&[("a.txt", "kept\n")]) else {
				return;
			};
			let status = tracked.run(via, "/bin/sh", &["-c", "cat a.txt > /dev/null"]);
			assert_eq!(status, ExitStatus::Exited(0), "{via:?}");
			assert_eq!(tracked.changes(), Vec::<Change>::new(), "{via:?}");
			// The filter let the read-only open through unnotified.
			assert_eq!(*tracked.log.asked.lock().unwrap(), Vec::<PathBuf>::new(), "{via:?}");
		}
	}

	#[test]
	fn flush_does_not_hang_on_background_grandchild() {
		for via in VIAS {
			let Some(tracked) = Tracked::new(&[]) else {
				return;
			};
			let (reader, mut release) = io::pipe().unwrap();
			let flush = thread::spawn(move || {
				// Background jobs get null stdin. Keep the filter alive on fd 3
				// until flush returns.
				let args = &["-c", "echo ok > a.txt; exec 3<&0; read reply <&3 &"];
				let status = if via == Via::Hook {
					tracked.run_hooked("/bin/sh", args, reader.into())
				} else {
					let mut p = tracked
						.spawn_with(via, "/bin/sh", args, Some(reader), Vec::new())
						.unwrap();
					wait(&mut p)
				};
				(status, tracked.changes())
			});
			until("flush with a live grandchild", || flush.is_finished());
			let (status, changes) = flush.join().unwrap();
			release.write_all(b"done\n").unwrap();
			assert_eq!(status, ExitStatus::Exited(0), "{via:?}");
			assert_eq!(changes, [change("a.txt", None, Some("ok\n"))], "{via:?}");
		}
	}

	/// Descriptor allocation, resource limits and page faults are process-wide.
	fn alone(name: &str) -> bool {
		const ALONE: &str = "OMP_SPAWN_TEST_ALONE";
		if env::var(ALONE).as_deref() == Ok(name) {
			return true;
		}
		let test = format!("sys::spawn::unix::seccomp::tests::{name}");
		let output = Command::new(env::current_exe().expect("test binary"))
			.args(["--exact", &test, "--nocapture"])
			.env(ALONE, name)
			.output()
			.expect("child test");
		let stdout = String::from_utf8_lossy(&output.stdout);
		let stderr = String::from_utf8_lossy(&output.stderr);
		eprint!("{stderr}");
		assert!(output.status.success() && stdout.contains(" 1 passed;"), "{stdout}{stderr}");
		false
	}

	/// Probe the same allocation order as a spawn with `streams` null devices.
	/// The runner may have handed the test descriptors besides stdio.
	fn socket_after(streams: usize) -> i32 {
		let _held: Vec<_> = (0..streams)
			.map(|_| fs::File::open("/dev/null").unwrap())
			.collect();
		let (setup, _channel) = ChildSetup::new().unwrap();
		setup.child_sock().as_raw_fd()
	}

	fn require_null(fd: i32, command: &str) -> String {
		format!("test /proc/$$/fd/{fd} -ef /dev/null && {command}")
	}

	#[test]
	fn child_redirections_leave_the_tracking_socket_intact() {
		if !alone("child_redirections_leave_the_tracking_socket_intact") {
			return;
		}
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		let fd = socket_after(3);
		let script = format!(
			"test /proc/$$/fd/{fd} -ef /dev/null && test /proc/$$/fd/{} -ef /dev/null && test ! -e \
			 /proc/$$/fd/{} && echo ok > out",
			fd + 1,
			fd + 2
		);
		let argv = argv(&["/bin/sh", "-c", &script]);
		let env = EnvView::default();
		let mut spec = spec(&argv, &env, NEW);
		spec.cwd = tracked.log.root.as_os_str().as_bytes().into();
		spec.redirs = Some(ChildRedirs {
			list:      vec![
				ChildRedir::Open {
					fds:   vec![fd],
					path:  "/dev/null".into(),
					flags: OpenFlags::WRITE,
					mode:  0,
					diag:  "open: ".into(),
				},
				ChildRedir::Dup { fd: fd + 1, src: 1, diag: "dup: ".into() },
				ChildRedir::Close { fd: fd + 2 },
			],
			exec_diag: "exec: ".into(),
		});
		let mut child = NativeSpawner::default()
			.spawn_tracked(spec, Some(SpawnChanges::Shared(tracked.collector.clone())))
			.unwrap();
		assert_eq!(wait(&mut child), ExitStatus::Exited(0));
		assert_eq!(tracked.changes(), [change("out", None, Some("ok\n"))]);
	}

	#[test]
	fn the_measuring_pipe_leaves_the_tracking_socket_intact() {
		if !alone("the_measuring_pipe_leaves_the_tracking_socket_intact") {
			return;
		}
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		// Keep every source above the pipe's target so lifting the program
		// leaves the socket pair exactly at (extra, extra + 1).
		let null = fs::File::options()
			.read(true)
			.write(true)
			.open("/dev/null")
			.unwrap();
		let socket = socket_after(0);
		let source = dup_from(null.as_fd(), socket + 1).unwrap();
		let inherited = || StdioSpec::Inherit(OsHandle(source.as_raw_fd() as u64));
		let extra = socket - 1;
		let script = require_null(extra, "echo ok > out");
		let argv = argv(&["/bin/sh", "-c", &script]);
		let env = EnvView::default();
		let mut spec = spec(&argv, &env, NEW);
		spec.cwd = tracked.log.root.as_os_str().as_bytes().into();
		spec.stdio = [inherited(), inherited(), inherited()];
		spec.extra_fds.push((extra, inherited()));
		let mut child = NativeSpawner::default()
			.spawn_measured_tracked(spec, Some(SpawnChanges::Shared(tracked.collector.clone())))
			.unwrap();
		assert_eq!(wait(&mut child), ExitStatus::Exited(0));
		assert_eq!(tracked.changes(), [change("out", None, Some("ok\n"))]);
	}

	fn constrain_nofile() -> i32 {
		let (soft, hard) = rlimit::get(Rlimit::Nofile).unwrap();
		let limit =
			libc::rlimit { rlim_cur: rlimit::to_raw(soft).min(64), rlim_max: rlimit::to_raw(hard) };
		// SAFETY: only the isolated test process lowers its soft limit.
		assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit) }, 0);
		i32::try_from(limit.rlim_cur).unwrap()
	}

	#[test]
	fn a_socket_collision_does_not_take_the_last_program_slot() {
		if !alone("a_socket_collision_does_not_take_the_last_program_slot") {
			return;
		}
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		// At a limit of 64, hold 0..49. Six null streams occupy 50..55.
		// A socket pair made now would put its child end on target 57 and
		// moving it to 58 would leave only five slots for six sources.
		let limit = constrain_nofile();
		let first = limit - 14;
		let _held: Vec<_> = iter::repeat_with(|| fs::File::open("/dev/zero").unwrap())
			.take_while(|file| file.as_raw_fd() < first)
			.collect();
		let extra = limit - 7;
		assert_eq!(socket_after(6), extra);
		let script = format!(
			"for fd in 10 11 {extra}; do test /proc/$$/fd/$fd -ef /dev/null || exit 1; done; echo ok \
			 > out"
		);
		let argv = argv(&["/bin/sh", "-c", &script]);
		let env = EnvView::default();
		let mut spec = spec(&argv, &env, NEW);
		spec.cwd = tracked.log.root.as_os_str().as_bytes().into();
		spec.umask ^= 0o002;
		spec.extra_fds = [10, 11, extra].map(|fd| (fd, StdioSpec::Null)).into();
		let mut child = NativeSpawner::default()
			.spawn_tracked(spec, Some(SpawnChanges::Shared(tracked.collector.clone())))
			.unwrap();
		assert_eq!(wait(&mut child), ExitStatus::Exited(0));
		assert_eq!(tracked.changes(), [change("out", None, Some("ok\n"))]);
	}

	#[cfg(all(target_arch = "x86_64", target_env = "gnu"))]
	#[test]
	fn helper_fd_pressure_falls_back_to_a_tracked_spawn() {
		if !alone("helper_fd_pressure_falls_back_to_a_tracked_spawn") {
			return;
		}
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		// Leave five slots above the target. The program needs four, but
		// neither helper can fit its own targets and sources there too.
		let extra = constrain_nofile() - 6;
		let env = EnvView::default();
		let spawner = NativeSpawner::default();
		for (measured, name) in [(false, "plain"), (true, "measured")] {
			let script = require_null(extra, &format!("echo ok > {name}"));
			let argv = argv(&["/bin/sh", "-c", &script]);
			let mut spec = spec(&argv, &env, NEW);
			spec.cwd = tracked.log.root.as_os_str().as_bytes().into();
			spec.extra_fds.push((extra, StdioSpec::Null));
			let changes = Some(SpawnChanges::Shared(tracked.collector.clone()));
			let mut child = if measured {
				spawner.spawn_measured_tracked(spec, changes)
			} else {
				spawner.spawn_tracked(spec, changes)
			}
			.unwrap();
			assert_eq!(wait(&mut child), ExitStatus::Exited(0), "measured: {measured}");
			assert_eq!(tracked.changes(), [change(name, None, Some("ok\n"))]);
		}
	}

	/// The minor page faults of the calling thread so far.
	#[cfg(all(target_arch = "x86_64", target_env = "gnu"))]
	fn thread_faults() -> i64 {
		// SAFETY: all-zero bytes are a valid `rusage`.
		let mut usage: libc::rusage = unsafe { mem::zeroed() };
		// SAFETY: `usage` is a writable `rusage`.
		assert_eq!(unsafe { libc::getrusage(libc::RUSAGE_THREAD, &raw mut usage) }, 0);
		usage.ru_minflt
	}

	/// A tracked spawn leaves the host's memory alone: no fork, so no page of
	/// the host turns copy-on-write and the host's next writes cost no
	/// faults. A fork would cost one per page written (16,384 here). Where
	/// there is no helper (other architectures, no glibc), tracked spawns
	/// fork as before.
	#[cfg(all(target_arch = "x86_64", target_env = "gnu"))]
	#[test]
	fn a_tracked_spawn_leaves_the_hosts_pages_alone() {
		const PAGES: usize = 16_384;
		if !alone("a_tracked_spawn_leaves_the_hosts_pages_alone") {
			return;
		}
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		// SAFETY: sysconf takes no pointer.
		let page = usize::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).unwrap();
		let mut held = vec![0u8; PAGES * page];
		let touch = |held: &mut [u8], value: u8| {
			for at in (0..held.len()).step_by(page) {
				held[at] = value;
			}
		};
		touch(&mut held, 1);
		// The native module enables raising; a standalone shell does not.
		// Its first grandchild must inherit the score in either case.
		let own = fs::read_to_string("/proc/self/oom_score_adj").unwrap();
		let raised = format!("{}\n", omp_builtins::oom::CHILD_SCORE_ADJ);
		let mut check = |name: &str, expected: &str, value| {
			let script = format!("/bin/cat /proc/self/oom_score_adj > {name}; true");
			let mut p = tracked
				.spawn(Via::Spawner, "/bin/sh", &["-c", &script])
				.unwrap();
			let before = thread_faults();
			touch(&mut held, value);
			let faults = thread_faults() - before;
			assert_eq!(wait(&mut p), ExitStatus::Exited(0));
			black_box(&held);
			eprintln!("{name}: {faults} faults writing {PAGES} pages after a tracked spawn");
			assert!(faults < 1_024, "{name}: {faults} faults writing {PAGES} pages after the spawn");
			assert_eq!(tracked.changes(), [change(name, None, Some(expected))]);
		};
		check("plain", &own, 2);
		omp_builtins::oom::enable();
		check("raised", &raised, 3);
		assert_eq!(fs::read_to_string("/proc/self/oom_score_adj").unwrap(), own);
	}

	/// The program the helper failed to exec fails the spawn with that exec's
	/// error, on every path, as an untracked spawn does: the engine runs a
	/// script without `#!` itself on `ENOEXEC`.
	#[test]
	fn a_failed_exec_fails_the_tracked_spawn_with_its_error() {
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		let dir = tracked.log.root.clone();
		let plain = dir.join("plain.txt");
		crate::testkit::program::write(&plain, "echo not a program\n", 0o644);
		let script = dir.join("script");
		crate::testkit::program::write(&script, "echo inscript\n", 0o755);
		for via in [Via::Spawner, Via::Fallback] {
			for (path, errno) in [
				(dir.join("missing"), libc::ENOENT),
				(plain.clone(), libc::EACCES),
				(script.clone(), libc::ENOEXEC),
			] {
				let err = tracked
					.spawn(via, path.to_str().unwrap(), &[])
					.err()
					.unwrap_or_else(|| panic!("{via:?}: spawned {}", path.display()));
				assert_eq!(err.raw_os_error(), Some(errno), "{via:?}: {}: {err}", path.display());
			}
		}
	}

	/// A program started through the helper is the spawn's process: the pid
	/// is the program's (its own `comm` and executable), in the group the
	/// spawn placed it in, and it ends as the program did.
	#[test]
	fn a_tracked_program_is_the_spawned_process_and_ends_as_it_did() {
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		for via in [Via::Spawner, Via::Fallback] {
			for (script, status) in [
				("exit 3", ExitStatus::Exited(3)),
				("kill -USR1 $$", ExitStatus::Signaled(Signal::Usr1)),
			] {
				assert_eq!(tracked.run(via, "/bin/sh", &["-c", script]), status, "{via:?}: {script}");
			}
			let (reader, _hold) = io::pipe().unwrap();
			let mut p = tracked
				.spawn_with(via, "/bin/cat", &[], Some(reader), Vec::new())
				.unwrap();
			let pid = p.pid();
			let proc_dir = PathBuf::from(format!("/proc/{pid}"));
			// The exec closes the pipe the spawn waits on just before it
			// renames the process.
			until("the program's name", || {
				fs::read_to_string(proc_dir.join("comm")).is_ok_and(|comm| comm == "cat\n")
			});
			assert_eq!(
				fs::canonicalize(proc_dir.join("exe")).unwrap(),
				fs::canonicalize("/bin/cat").unwrap(),
				"{via:?}"
			);
			assert_eq!(pgid(pid), i32::try_from(pid).unwrap(), "{via:?}: leads its group");
			p.signal(Signal::Term).unwrap();
			assert_eq!(wait(&mut p), ExitStatus::Signaled(Signal::Term), "{via:?}");
		}
	}

	/// A set-user-ID program runs untracked, as before the helper: the
	/// filter would strip its privileges.
	#[test]
	fn a_setuid_program_runs_untracked() {
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		let shell = tracked.log.root.join("setuid-sh");
		// A child copies it: a copy written in this process would hand its
		// write descriptor to every child another test forks meanwhile, and
		// the exec would fail with ETXTBSY (see `testkit::program`).
		let copied = Command::new("/bin/cp")
			.arg("/bin/sh")
			.arg(&shell)
			.status()
			.unwrap();
		assert!(copied.success(), "copying /bin/sh: {copied}");
		fs::set_permissions(&shell, fs::Permissions::from_mode(0o4755)).unwrap();
		let status = tracked.run(Via::Spawner, shell.to_str().unwrap(), &["-c", "echo x > a.txt"]);
		assert_eq!(status, ExitStatus::Exited(0));
		assert_eq!(tracked.changes(), Vec::<Change>::new());
		assert_eq!(fs::read_to_string(tracked.log.root.join("a.txt")).unwrap(), "x\n");
	}
	/// The program holds its own fds and no other: the helper's ends of the
	/// tracking socket and of its exec pipe never reach it.
	#[test]
	fn a_tracked_program_holds_only_its_own_fds() {
		// Lists the open fds from 3 up, but for 5, without opening one.
		const SCRIPT: &str = "echo five >&5; open=; n=3; while [ $n -lt 1024 ]; do [ $n = 5 ] || ! \
		                      [ -e /proc/$$/fd/$n ] || open=\"$open $n\"; n=$((n + 1)); done; echo \
		                      \"open:$open\" > open.txt";
		for via in [Via::Spawner, Via::Fallback] {
			let Some(tracked) = Tracked::new(&[]) else {
				return;
			};
			let five = fs::File::create(tracked.log.root.join("five.txt")).unwrap();
			let extra = vec![(5, StdioSpec::File(Box::new(StdFile::new(five))))];
			let mut p = tracked
				.spawn_with(via, "/bin/sh", &["-c", SCRIPT], None, extra)
				.unwrap();
			assert_eq!(wait(&mut p), ExitStatus::Exited(0), "{via:?}");
			let read = |name: &str| fs::read_to_string(tracked.log.root.join(name)).unwrap();
			assert_eq!(read("five.txt"), "five\n", "{via:?}");
			assert_eq!(read("open.txt"), "open:\n", "{via:?}");
			assert_eq!(tracked.changes(), [change("open.txt", None, Some("open:\n"))], "{via:?}");
		}
	}

	/// A host that refuses the helper's exec gets the fork path, tracked,
	/// and later tracked spawns fork at once instead of trying again.
	#[cfg(all(target_arch = "x86_64", target_env = "gnu"))]
	#[test]
	fn a_refused_helper_forks_tracked_and_is_not_tried_again() {
		if !alone("a_refused_helper_forks_tracked_and_is_not_tried_again") {
			return;
		}
		/// Ends the refusal however the test ends: `REFUSED` holds for the
		/// rest of this thread.
		struct Unrefuse;
		impl Drop for Unrefuse {
			fn drop(&mut self) {
				track::REFUSING.set(false);
				track::REFUSED.with(|refused| refused.store(false, Ordering::Relaxed));
			}
		}
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		// Build the helper first so its memfd cannot take the extra fd's
		// number when the spawner moves the socket out of the way.
		let setup = Arc::new(ChildSetup::new().unwrap().0);
		drop(track::Track::attach(&mut Vec::new(), &setup).unwrap());
		drop(setup);
		let extra = socket_after(0);
		let script = require_null(extra, "echo one > one.txt");
		let unrefuse = Unrefuse;
		track::REFUSING.set(true);
		let mut child = tracked
			.spawn_with(Via::Spawner, "/bin/sh", &["-c", &script], None, vec![(
				extra,
				StdioSpec::Null,
			)])
			.unwrap();
		let first = wait(&mut child);
		let second = tracked.run(Via::Spawner, "/bin/sh", &["-c", "echo two > two.txt"]);
		let refusals = track::REFUSALS.get();
		let remembered = track::REFUSED.with(|refused| refused.load(Ordering::Relaxed));
		drop(unrefuse);
		assert_eq!((first, second), (ExitStatus::Exited(0), ExitStatus::Exited(0)));
		assert_eq!(refusals, 1, "the second spawn tried the helper again");
		assert!(remembered);
		assert_eq!(tracked.changes(), [
			change("one.txt", None, Some("one\n")),
			change("two.txt", None, Some("two\n")),
		]);
	}

	/// A spawn `launch` forks anyway (here a umask other than the host's,
	/// which `posix_spawn` cannot set) keeps the hook: the helper would only
	/// add its exec to that fork.
	#[cfg(all(target_arch = "x86_64", target_env = "gnu"))]
	#[test]
	fn a_spawn_launch_forks_anyway_keeps_the_hook() {
		if !alone("a_spawn_launch_forks_anyway_keeps_the_hook") {
			return;
		}
		let Some(tracked) = Tracked::new(&[]) else {
			return;
		};
		let extra = socket_after(0);
		let script = require_null(extra, "echo x > x.txt");
		let argv = argv(&["/bin/sh", "-c", &script]);
		let env = EnvView::default();
		let mut spec = spec(&argv, &env, NEW);
		spec.cwd = tracked.log.root.as_os_str().as_bytes().into();
		spec.umask ^= 0o002;
		spec.extra_fds.push((extra, StdioSpec::Null));
		// A helper launch would be counted here (and refused).
		track::REFUSING.set(true);
		let spawned = NativeSpawner::default()
			.spawn_tracked(spec, Some(SpawnChanges::Shared(tracked.collector.clone())));
		track::REFUSING.set(false);
		assert_eq!(wait(&mut spawned.unwrap()), ExitStatus::Exited(0));
		assert_eq!(track::REFUSALS.get(), 0, "the spawn tried the helper");
		assert_eq!(tracked.changes(), [change("x.txt", None, Some("x\n"))]);
	}
}
