//! Tracked spawns without a fork of the host (Linux): the program's tree is
//! filtered ([`super::seccomp`]) by a helper that installs the filter in
//! itself and execs the program.
//!
//! A filter is installed only by the process it applies to, so a child of
//! the host had to install it between its fork and its exec, and the spawn
//! took the fork path: a copy of the host's page tables, every page made
//! copy-on-write (tens of milliseconds per gigabyte the host holds, then a
//! fault for each page the host writes). The helper runs instead, started
//! by the regular spawn paths (`posix_spawn` where the spawn allows it) and
//! exec'd from a sealed memfd ([`super::helper`]); the filter's
//! instructions are part of its image, built once per process.
//!
//! **Protocol.** The spawner execs the helper with `track SOCK ERR PATH
//! ARGV...` (`SOCK` and `ERR` in decimal), the program's environment, and
//! the program's fds, placement, mask and dispositions; `SOCK` is the
//! child's end of the tracking socket ([`super::seccomp::ChildSetup`]),
//! `ERR` the write end of a close-on-exec pipe, both above every fd of the
//! program. When [`omp_builtins::oom`] is enabled, `argv[0]` is `oom-track`
//! instead of `track`. The helper
//! 1. marks `ERR` close-on-exec and, for `oom-track`, raises its OOM score;
//! 2. sets `PR_SET_NO_NEW_PRIVS` and installs the filter with a listener; a
//!    refused filter leaves the program untracked;
//! 3. sends the listener over `SOCK` (`SCM_RIGHTS`) and closes it; one it
//!    cannot send ends the helper with status 126 and a message on fd 2;
//! 4. closes `SOCK` and execs `PATH` with `ARGV`;
//! 5. if marking `ERR` close-on-exec or the exec fails, writes its errno on
//!    `ERR` (a native `i32`) and exits with status 127.
//!
//! These are the steps of [`ChildSetup::install_in_child`] and the exec, in
//! the same order: the filter is the last thing installed before the
//! program's exec, and none of the helper's calls after it is traced.
//!
//! [`ChildSetup::install_in_child`]: super::seccomp::ChildSetup::install_in_child

#[cfg(test)]
use std::cell::Cell;
use std::{
	fs::File,
	io::{self, Read as _},
	os::fd::AsRawFd,
	sync::{
		LazyLock,
		atomic::{AtomicBool, Ordering},
	},
};

use bstr::BString;

use super::{Place, Program, Seccomp, Source, State, helper::Helper, launch_plain, reap, seccomp};

#[cfg(all(target_arch = "x86_64", target_env = "gnu"))]
std::arch::global_asm!(
	".pushsection .rodata.omp_track_helper, \"a\"",
	".globl __omp_track_helper",
	".hidden __omp_track_helper",
	"__omp_track_helper:",
	// Frame (rbx): sock_fprog +0, iovec +16, msghdr +32, control message
	// (one descriptor) +88, payload byte +112, errno +116, send result
	// +120.
	"mov r12, rsp",
	"and rsp, -16",
	"sub rsp, 128",
	"mov rbx, rsp",
	"mov rdi, rbx",
	"xor eax, eax",
	"mov ecx, 16",
	"rep stosq",
	// r13 = SOCK, parsed from argv[1].
	"mov rsi, [r12 + 16]",
	"xor r13d, r13d",
	".Lomp_track_sock:",
	"movzx eax, byte ptr [rsi]",
	"test eax, eax",
	"jz .Lomp_track_sock_parsed",
	"sub eax, 48",
	"imul r13, r13, 10",
	"add r13, rax",
	"inc rsi",
	"jmp .Lomp_track_sock",
	".Lomp_track_sock_parsed:",
	// r14 = ERR, parsed from argv[2].
	"mov rsi, [r12 + 24]",
	"xor r14d, r14d",
	".Lomp_track_err:",
	"movzx eax, byte ptr [rsi]",
	"test eax, eax",
	"jz .Lomp_track_err_parsed",
	"sub eax, 48",
	"imul r14, r14, 10",
	"add r14, rax",
	"inc rsi",
	"jmp .Lomp_track_err",
	".Lomp_track_err_parsed:",
	// fcntl(ERR, F_SETFD, FD_CLOEXEC)
	"mov eax, 72",
	"mov rdi, r14",
	"mov esi, 2",
	"mov edx, 1",
	"syscall",
	// The parent waits for EOF before it starts the supervisor.
	"test rax, rax",
	"js .Lomp_track_error",
	// `oom-track`: like oom::raise_self, before the filter can trap open.
	"mov rax, [r12 + 8]",
	"cmp byte ptr [rax], 'o'",
	"jne .Lomp_track_filter",
	"mov eax, {openat}",
	"mov edi, {cwd}",
	"lea rsi, [rip + .Lomp_track_oom_path]",
	"mov edx, {flags}",
	"xor r10d, r10d",
	"syscall",
	"test rax, rax",
	"js .Lomp_track_filter",
	"mov rdi, rax",
	"lea rsi, [rip + .Lomp_track_oom_score]",
	"lea rdx, [rip + .Lomp_track_oom_end]",
	"sub rdx, rsi",
	"mov eax, 1",
	"syscall",
	"mov eax, 3",
	"syscall",
	".Lomp_track_filter:",
	// prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); refused: untracked
	"mov eax, 157",
	"mov edi, 38",
	"mov esi, 1",
	"xor edx, edx",
	"xor r10d, r10d",
	"xor r8d, r8d",
	"syscall",
	"test rax, rax",
	"jnz .Lomp_track_close",
	// The data after the code: the filter's instruction count, the text's
	// length, the instructions, the text.
	"lea rsi, [rip + .Lomp_track_data]",
	"mov rax, [rsi]",
	"mov word ptr [rbx], ax",
	"lea rax, [rsi + 16]",
	"mov [rbx + 8], rax",
	// seccomp(SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER,
	// &fprog); refused: untracked
	"mov eax, 317",
	"mov edi, 1",
	"mov esi, 8",
	"mov rdx, rbx",
	"syscall",
	"test rax, rax",
	"js .Lomp_track_close",
	"mov r15, rax",
	// One byte of payload, one SCM_RIGHTS message carrying the listener.
	"mov byte ptr [rbx + 112], 1",
	"lea rax, [rbx + 112]",
	"mov [rbx + 16], rax",
	"mov qword ptr [rbx + 24], 1",
	"lea rax, [rbx + 16]",
	"mov [rbx + 48], rax",
	"mov qword ptr [rbx + 56], 1",
	"lea rax, [rbx + 88]",
	"mov [rbx + 64], rax",
	"mov qword ptr [rbx + 72], 24",
	"mov qword ptr [rbx + 88], 20",
	"mov dword ptr [rbx + 96], 1",
	"mov dword ptr [rbx + 100], 1",
	"mov dword ptr [rbx + 104], r15d",
	// sendmsg(SOCK, &msg, MSG_NOSIGNAL), again on EINTR
	".Lomp_track_send:",
	"mov eax, 46",
	"mov rdi, r13",
	"lea rsi, [rbx + 32]",
	"mov edx, 0x4000",
	"syscall",
	"cmp rax, -4",
	"je .Lomp_track_send",
	"mov [rbx + 120], rax",
	// close(listener)
	"mov eax, 3",
	"mov rdi, r15",
	"syscall",
	"cmp qword ptr [rbx + 120], 0",
	"jge .Lomp_track_close",
	// The filter is on but its listener is lost: every call it traps would
	// fail with ENOSYS. write(2, text, length); exit_group(126)
	"lea rsi, [rip + .Lomp_track_data]",
	"mov rdx, [rsi + 8]",
	"mov rax, [rsi]",
	"lea rsi, [rsi + rax * 8 + 16]",
	"mov eax, 1",
	"mov edi, 2",
	"syscall",
	"mov edi, 126",
	"mov eax, 231",
	"syscall",
	// close(SOCK); execve(argv[3], &argv[4], envp)
	".Lomp_track_close:",
	"mov eax, 3",
	"mov rdi, r13",
	"syscall",
	"mov rdi, [r12 + 32]",
	"lea rsi, [r12 + 40]",
	"mov rax, [r12]",
	"lea rdx, [r12 + rax * 8 + 16]",
	"mov eax, 59",
	"syscall",
	// fcntl or execve failed: write(ERR, errno, 4); exit_group(127)
	".Lomp_track_error:",
	"neg eax",
	"mov dword ptr [rbx + 116], eax",
	"mov eax, 1",
	"mov rdi, r14",
	"lea rsi, [rbx + 116]",
	"mov edx, 4",
	"syscall",
	"mov edi, 127",
	"mov eax, 231",
	"syscall",
	".Lomp_track_oom_path:",
	".asciz \"/proc/self/oom_score_adj\"",
	".Lomp_track_oom_score:",
	".ascii \"{score}\"",
	".Lomp_track_oom_end:",
	".Lomp_track_data:",
	".globl __omp_track_helper_end",
	".hidden __omp_track_helper_end",
	"__omp_track_helper_end:",
	".popsection",
	openat = const libc::SYS_openat,
	cwd = const libc::AT_FDCWD,
	flags = const libc::O_WRONLY | libc::O_CLOEXEC,
	score = const omp_builtins::oom::CHILD_SCORE_ADJ,
);

/// The helper's machine code and its ELF machine number.
#[cfg(all(target_arch = "x86_64", target_env = "gnu"))]
#[allow(clippy::unnecessary_wraps, reason = "other architectures have no helper")]
fn code() -> Option<(&'static [u8], u16)> {
	unsafe extern "C" {
		static __omp_track_helper: u8;
		static __omp_track_helper_end: u8;
	}
	// SAFETY: the two symbols delimit the helper's bytes, assembled into one
	// read-only data section above.
	let code = unsafe {
		super::helper::code(&raw const __omp_track_helper, &raw const __omp_track_helper_end)
	};
	Some((code, super::helper::MACHINE))
}

/// No helper here: tracked spawns fork, as before it existed. Without glibc
/// the spawner has no `posix_spawn` path, so a helper would fork too.
#[cfg(not(all(target_arch = "x86_64", target_env = "gnu")))]
const fn code() -> Option<(&'static [u8], u16)> {
	None
}

/// What the helper reads after its code: the filter's instruction count
/// and the lost-listener text's length (native `u64`s), the filter's
/// instructions, the text.
fn data() -> Vec<u8> {
	let filter = seccomp::filter_bytes();
	let lost = seccomp::LOST_LISTENER;
	let mut data = Vec::with_capacity(16 + filter.len() + lost.len());
	data.extend_from_slice(&(filter.len() as u64 / 8).to_ne_bytes());
	data.extend_from_slice(&(lost.len() as u64).to_ne_bytes());
	data.extend_from_slice(filter);
	data.extend_from_slice(lost);
	data
}

/// The helper of this process; `None` where it cannot be built.
static HELPER: LazyLock<Option<Helper>> = LazyLock::new(|| {
	let (code, machine) = code()?;
	Helper::new(c"track", code, machine, &data()).ok()
});

/// The host refused to exec the helper (an LSM or a `/proc` without the
/// memfd); later tracked spawns fork at once instead of trying again.
#[cfg(not(test))]
static REFUSED: AtomicBool = AtomicBool::new(false);

#[cfg(test)]
thread_local! {
	/// [`REFUSED`] per thread in tests: a test's refusal never moves the
	/// spawns of the tests running beside it onto the fork path.
	pub(super) static REFUSED: AtomicBool = const { AtomicBool::new(false) };
	/// Spawns on this thread find no helper, as where it cannot be built.
	pub(super) static UNAVAILABLE: Cell<bool> = const { Cell::new(false) };
	/// Helper launches on this thread exec `/dev/null` in its place, which
	/// the kernel refuses as a host that refuses the memfd's exec would.
	pub(super) static REFUSING: Cell<bool> = const { Cell::new(false) };
	/// The helper launches `REFUSING` turned into refused ones.
	pub(super) static REFUSALS: Cell<u32> = const { Cell::new(0) };
}

/// Calls `f` with [`REFUSED`].
#[cfg(not(test))]
fn with_refused<T>(f: impl FnOnce(&AtomicBool) -> T) -> T {
	f(&REFUSED)
}

/// Calls `f` with this thread's [`REFUSED`].
#[cfg(test)]
fn with_refused<T>(f: impl FnOnce(&AtomicBool) -> T) -> T {
	REFUSED.with(f)
}

/// The helper, unless this process has none or the host refused it.
fn helper() -> Option<&'static Helper> {
	#[cfg(test)]
	if UNAVAILABLE.get() {
		return None;
	}
	if with_refused(|refused| refused.load(Ordering::Relaxed)) {
		return None;
	}
	HELPER.as_ref()
}

/// A tracked spawn through the helper: the read end of its exec pipe, and
/// where `SOCK` and `ERR` go in the helper.
pub(super) struct Track {
	helper: &'static Helper,
	reader: File,
	sock:   i32,
	err:    i32,
}

impl Track {
	/// Add the child's end of `seccomp`'s socket and the write end of the
	/// exec pipe to `fds` (last, above every target), unless the helper is
	/// unavailable.
	pub(super) fn attach(fds: &mut Vec<(i32, Source)>, seccomp: &Seccomp) -> Option<Self> {
		let helper = helper()?;
		// The child would replace the helper's image before execing it.
		if !helper.fits(fds) {
			return None;
		}
		let (reader, writer) = super::helper::pipe()?;
		let sock = helper.next_target(fds);
		// `seccomp` holds the socket for the whole spawn call.
		fds.push((sock, Source::Host(seccomp.child_sock().as_raw_fd())));
		let err = helper.next_target(fds);
		fds.push((err, Source::Owned(writer)));
		Some(Self { helper, reader, sock, err })
	}

	/// Spawn `prog` under the helper with `fds` (the two ends last, taken
	/// out once the helper runs); the pid and placement of the program.
	/// When the helper cannot be launched, `direct` spawns the program with
	/// its own fds instead, the filter installed between its fork and its
	/// exec; a refused exec of the helper is remembered ([`REFUSED`]). A
	/// program the helper failed to exec fails the spawn with the exec's
	/// error, as a direct spawn would.
	pub(super) fn launch(
		self,
		state: &State,
		prog: &Program<'_>,
		fds: &mut Vec<(i32, Source)>,
		place: Place,
		direct: impl FnOnce(&[(i32, Source)]) -> io::Result<(i32, Place)>,
	) -> io::Result<(i32, Place)> {
		let ends = fds.len() - 2;
		let mut argv = Vec::with_capacity(prog.argv.len() + 4);
		argv.extend([
			BString::from(if omp_builtins::oom::enabled() {
				"oom-track"
			} else {
				"track"
			}),
			BString::from(self.sock.to_string()),
			BString::from(self.err.to_string()),
			BString::from(prog.path),
		]);
		argv.extend_from_slice(prog.argv);
		let wrapped = Program { path: self.helper.path(), argv: &argv, ..*prog };
		#[cfg(test)]
		let wrapped = if REFUSING.get() {
			REFUSALS.set(REFUSALS.get() + 1);
			Program { path: b"/dev/null", ..wrapped }
		} else {
			wrapped
		};
		let launched = launch_plain(state, &wrapped, fds, place);
		// Only the helper holds the write end now: its exec or its exit ends
		// the pipe.
		fds.truncate(ends);
		let (pid, place) = match launched {
			Ok(launched) => launched,
			Err(error) => {
				let spawned = direct(fds);
				// The same spec spawned without the helper: the host refused
				// the helper's exec, not the spec.
				if spawned.is_ok()
					&& matches!(
						error.raw_os_error(),
						Some(libc::EACCES | libc::EPERM | libc::ENOENT | libc::ENOEXEC)
					) {
					with_refused(|refused| refused.store(true, Ordering::Relaxed));
				}
				return spawned;
			},
		};
		let mut errno = [0; 4];
		// End of file: the program runs, or the helper ended before its exec
		// (its status tells).
		if (&self.reader).read_exact(&mut errno).is_ok() {
			reap(pid);
			return Err(io::Error::from_raw_os_error(i32::from_ne_bytes(errno)));
		}
		Ok((pid, place))
	}
}

#[cfg(all(test, target_arch = "x86_64", target_env = "gnu"))]
mod tests {
	use std::{
		ffi::OsStr,
		io,
		os::unix::{ffi::OsStrExt as _, process::CommandExt as _},
		process::Command,
	};

	use super::helper;

	#[test]
	fn a_failed_cloexec_reports_errno_before_exec() {
		let Some(helper) = helper() else {
			eprintln!("track helper unavailable: skipped");
			return;
		};
		// Deny fcntl only in the helper process, leaving its ERR pipe (stdout)
		// writable. Even a helper that misses the error cannot block on a
		// supervisor: stdin is no listener socket and `true` needs none.
		let insn = |code, jf, k| libc::sock_filter { code: code as u16, jt: 0, jf, k };
		let mut filter = [
			insn(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, 0, 0),
			insn(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, 1, libc::SYS_fcntl as u32),
			insn(libc::BPF_RET | libc::BPF_K, 0, libc::SECCOMP_RET_ERRNO | libc::EIO as u32),
			insn(libc::BPF_RET | libc::BPF_K, 0, libc::SECCOMP_RET_ALLOW),
		];
		let mut command = Command::new(OsStr::from_bytes(helper.path()));
		command.arg0("track").args(["0", "1", "/bin/true", "true"]);
		// SAFETY: the child only makes raw syscalls with live stack data.
		unsafe {
			command.pre_exec(move || {
				let prog =
					libc::sock_fprog { len: filter.len() as u16, filter: filter.as_mut_ptr() };
				if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1u64, 0u64, 0u64, 0u64) < 0
					|| libc::syscall(
						libc::SYS_seccomp,
						libc::SECCOMP_SET_MODE_FILTER,
						0,
						&raw const prog,
					) < 0
				{
					return Err(io::Error::last_os_error());
				}
				Ok(())
			});
		}
		let output = match command.output() {
			Err(err)
				if matches!(err.raw_os_error(), Some(libc::EPERM | libc::EACCES | libc::ENOSYS)) =>
			{
				eprintln!("host refused the filter or helper: skipped ({err})");
				return;
			},
			result => result.unwrap(),
		};
		assert_eq!(output.status.code(), Some(127));
		assert_eq!(output.stdout, libc::EIO.to_ne_bytes());
	}
}
