//! A kernel-released advisory lock, shared by otherwise independent Pi
//! addon processes. The persistent inode contains no pixels or session data;
//! never unlink it (doing so would split concurrent users across two locks).
use std::{
	fs::{File, OpenOptions, TryLockError},
	io,
};

use super::{CoreResult, DesktopError, busy};

fn failed(e: impl std::fmt::Display) -> DesktopError {
	DesktopError::capture_failed(format!("cannot guarantee Pi annotation/capture isolation: {e}"))
}

#[cfg(unix)]
pub(super) fn open() -> io::Result<File> {
	use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
	// SAFETY: geteuid takes no arguments and has no failure case.
	let uid = unsafe { libc::geteuid() };
	let file = OpenOptions::new()
		.read(true)
		.write(true)
		.create(true)
		.truncate(false)
		.mode(0o600)
		.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
		.open(format!("/tmp/.omp-desktop-presenter-{uid}.lock"))?;
	let meta = file.metadata()?;
	if !meta.is_file() || meta.uid() != uid || meta.nlink() != 1 || meta.mode() & 0o077 != 0 {
		return Err(io::Error::new(io::ErrorKind::PermissionDenied, "unsafe annotation lock file"));
	}
	Ok(file)
}
#[cfg(windows)]
fn open() -> io::Result<File> {
	use std::{ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf};

	use windows_sys::Win32::{
		System::Com::CoTaskMemFree,
		UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath},
	};
	let mut p = std::ptr::null_mut();
	// SAFETY: The Shell allocates a terminated string on success. Copy the
	// current user's known-folder path then free it with its paired allocator.
	let path = unsafe {
		let hr = SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, std::ptr::null_mut(), &mut p);
		if hr < 0 || p.is_null() {
			return Err(io::Error::other("cannot locate current user's local app data"));
		}
		let mut n = 0;
		while *p.add(n) != 0 {
			n += 1;
		}
		let dir = OsString::from_wide(std::slice::from_raw_parts(p, n));
		CoTaskMemFree(p.cast());
		PathBuf::from(dir).join(".omp-desktop-presenter.lock")
	};
	OpenOptions::new()
		.read(true)
		.write(true)
		.create(true)
		.truncate(false)
		.open(path)
}

#[cfg(not(any(unix, windows)))]
fn open() -> io::Result<File> {
	Err(io::Error::new(io::ErrorKind::Unsupported, "no desktop presentation lock on this platform"))
}
pub(super) fn acquire(presenting: bool) -> CoreResult<File> {
	lock(open().map_err(failed)?, presenting)
}

fn lock(file: File, presenting: bool) -> CoreResult<File> {
	let locked = if presenting {
		file.try_lock()
	} else {
		file.try_lock_shared()
	};
	locked.map_err(|e| match e {
		TryLockError::WouldBlock => busy(),
		TryLockError::Error(e) => failed(e),
	})?;
	Ok(file)
}

#[cfg(test)]
mod tests {
	use super::*;
	#[test]
	fn independent_raw_readers_and_presentations_never_overlap() {
		let file = tempfile::NamedTempFile::new().unwrap();
		let open = || {
			OpenOptions::new()
				.read(true)
				.write(true)
				.open(file.path())
				.unwrap()
		};
		let first = lock(open(), false).unwrap();
		let second = lock(open(), false).unwrap();
		drop(first);
		assert_eq!(lock(open(), true).unwrap_err().code, crate::desktop::ErrorCode::InputBusy);
		drop(second);
		let presenter = lock(open(), true).unwrap();
		assert_eq!(lock(open(), false).unwrap_err().code, crate::desktop::ErrorCode::InputBusy);
		drop(presenter);
		lock(open(), false).unwrap();
	}
}
