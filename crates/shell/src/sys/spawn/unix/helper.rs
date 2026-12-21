//! Helper executables (Linux): raw-syscall machine code assembled into this
//! library ([`global_asm!`]), wrapped at runtime in a minimal ELF image in a
//! sealed memfd, and exec'd through `/proc/self/fd` by the regular spawn
//! paths. `time` runs its programs under one ([`super::measure`]), tracked
//! spawns install their filter in another ([`super::track`]).
//!
//! [`global_asm!`]: std::arch::global_asm

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
use std::slice;
use std::{
	ffi::CStr,
	fs::File,
	io::{self, Write as _},
	os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
};

use super::Source;

pub(super) fn pipe() -> Option<(File, OwnedFd)> {
	let (reader, writer) = io::pipe().ok()?;
	Some((OwnedFd::from(reader).into(), writer.into()))
}

/// Where the image loads; the code itself is position-independent.
const BASE: u64 = 0x40_0000;
/// ELF header and program header sizes (ELF64).
const EHDR: usize = 64;
const PHDR: usize = 56;
/// File offset of the code: after the header and the two program headers.
const CODE_AT: usize = EHDR + 2 * PHDR;

/// The ELF machine number of this architecture's helpers.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
pub(super) const MACHINE: u16 = if cfg!(target_arch = "x86_64") {
	62
} else {
	183
};

/// The bytes between two symbols of a helper's code.
///
/// # Safety
///
/// `start` and `end` delimit one read-only run of bytes in this library,
/// `end` not before `start`.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
pub(super) unsafe fn code(start: *const u8, end: *const u8) -> &'static [u8] {
	// SAFETY: the caller's contract: both symbols delimit bytes assembled
	// into one read-only data section and never written.
	unsafe { slice::from_raw_parts(start, end.addr() - start.addr()) }
}

/// A static ELF64 executable of `code` for `machine` followed by `data`
/// (which the code finds right after its own end): one read-execute
/// segment, a non-executable stack, the entry at the code's start.
fn image(code: &[u8], machine: u16, data: &[u8]) -> Vec<u8> {
	let size = (CODE_AT + code.len() + data.len()) as u64;
	let mut elf = Vec::with_capacity(CODE_AT + code.len() + data.len());
	// 64-bit, little-endian, version 1, System V ABI.
	elf.extend_from_slice(b"\x7fELF\x02\x01\x01");
	elf.resize(16, 0);
	let header: [&[u8]; 13] = [
		&2u16.to_le_bytes(), // ET_EXEC
		&machine.to_le_bytes(),
		&1u32.to_le_bytes(),
		&(BASE + CODE_AT as u64).to_le_bytes(),
		&(EHDR as u64).to_le_bytes(),
		&0u64.to_le_bytes(), // no section headers
		&0u32.to_le_bytes(),
		&(EHDR as u16).to_le_bytes(),
		&(PHDR as u16).to_le_bytes(),
		&2u16.to_le_bytes(),
		&0u16.to_le_bytes(),
		&0u16.to_le_bytes(),
		&0u16.to_le_bytes(),
	];
	let load: [&[u8]; 8] = [
		&1u32.to_le_bytes(), // PT_LOAD
		&5u32.to_le_bytes(), // R | X
		&0u64.to_le_bytes(),
		&BASE.to_le_bytes(),
		&BASE.to_le_bytes(),
		&size.to_le_bytes(),
		&size.to_le_bytes(),
		&0x1_0000u64.to_le_bytes(),
	];
	let stack: [&[u8]; 8] = [
		&0x6474_e551u32.to_le_bytes(), // PT_GNU_STACK
		&6u32.to_le_bytes(),           // R | W
		&0u64.to_le_bytes(),
		&0u64.to_le_bytes(),
		&0u64.to_le_bytes(),
		&0u64.to_le_bytes(),
		&0u64.to_le_bytes(),
		&16u64.to_le_bytes(),
	];
	for field in header.iter().chain(&load).chain(&stack) {
		elf.extend_from_slice(field);
	}
	debug_assert_eq!(elf.len(), CODE_AT);
	elf.extend_from_slice(code);
	elf.extend_from_slice(data);
	elf
}

/// A helper's executable: a sealed memfd, close-on-exec.
pub(super) struct Helper {
	fd:   OwnedFd,
	/// `/proc/self/fd/N`: the exec path of `fd` in a child.
	path: Vec<u8>,
}

impl Helper {
	/// The executable image of `code` for `machine` with `data` after it, in
	/// a memfd named `name`.
	pub(super) fn new(name: &CStr, code: &[u8], machine: u16, data: &[u8]) -> io::Result<Self> {
		let sealed = libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING;
		// SAFETY: the name is NUL-terminated; the result is checked.
		let mut fd =
			unsafe { libc::syscall(libc::SYS_memfd_create, name.as_ptr(), sealed | libc::MFD_EXEC) };
		if fd < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EINVAL) {
			// Before Linux 6.3 there is no MFD_EXEC: memfds are executable.
			// SAFETY: as above.
			fd = unsafe { libc::syscall(libc::SYS_memfd_create, name.as_ptr(), sealed) };
		}
		let fd = RawFd::try_from(fd)
			.ok()
			.filter(|&fd| fd >= 0)
			.ok_or_else(io::Error::last_os_error)?;
		// SAFETY: a successful memfd_create returned a descriptor we own.
		let fd = unsafe { OwnedFd::from_raw_fd(fd) };
		File::from(fd.try_clone()?).write_all(&image(code, machine, data))?;
		let seals = libc::F_SEAL_SEAL | libc::F_SEAL_SHRINK | libc::F_SEAL_GROW | libc::F_SEAL_WRITE;
		// SAFETY: fcntl on a descriptor we own, without pointer arguments.
		if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_ADD_SEALS, seals) } != 0 {
			return Err(io::Error::last_os_error());
		}
		let path = format!("/proc/self/fd/{}", fd.as_raw_fd()).into_bytes();
		Ok(Self { fd, path })
	}

	/// The path a child execs the helper by.
	pub(super) fn path(&self) -> &[u8] {
		&self.path
	}

	/// Whether the helper can run with the fds `fds` installed: none of them
	/// may replace the helper's own descriptor before the exec.
	pub(super) fn fits(&self, fds: &[(i32, Source)]) -> bool {
		let own = self.fd.as_raw_fd();
		!fds.iter().any(|(target, _)| *target == own)
	}

	/// The next target for a descriptor of the helper's own: above every
	/// target of `fds` (and stdio), never the helper's descriptor.
	pub(super) fn next_target(&self, fds: &[(i32, Source)]) -> i32 {
		let mut target = fds.iter().map(|(t, _)| *t).max().unwrap_or(2).max(2) + 1;
		if target == self.fd.as_raw_fd() {
			target += 1;
		}
		target
	}
}
