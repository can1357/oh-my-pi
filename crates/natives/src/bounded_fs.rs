//! Cross-platform bounded regular-file read and no-follow write primitives.
//!
//! Enforces `O_NOFOLLOW | O_NONBLOCK` on Unix and
//! `FILE_FLAG_OPEN_REPARSE_POINT` with reparse-point rejection on Windows,
//! preventing symlink/junction TOCTOU and FIFO/device hangs.

use std::{
	fs::{self, OpenOptions},
	io::{Read, Write},
	path::Path,
};

use napi::{
	Error, Result,
	bindgen_prelude::{AsyncTask, Buffer, Uint8Array},
};
use napi_derive::napi;

use crate::task;

#[derive(Debug)]
enum OpenNoFollowError {
	Symlink(std::io::Error),
	Io(std::io::Error),
}

impl std::fmt::Display for OpenNoFollowError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Self::Symlink(e) | Self::Io(e) => e.fmt(f),
		}
	}
}

#[cfg(unix)]
fn open_no_follow(
	path: &Path,
	opts: &mut OpenOptions,
	_for_read: bool,
) -> std::result::Result<(fs::File, fs::Metadata), OpenNoFollowError> {
	use std::os::unix::fs::OpenOptionsExt;
	let file = opts
		.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
		.open(path)
		.map_err(|e| {
			if e.raw_os_error() == Some(libc::ELOOP) {
				OpenNoFollowError::Symlink(e)
			} else {
				OpenNoFollowError::Io(e)
			}
		})?;
	let meta = file.metadata().map_err(OpenNoFollowError::Io)?;
	Ok((file, meta))
}

#[cfg(windows)]
fn open_no_follow(
	path: &Path,
	opts: &mut OpenOptions,
	for_read: bool,
) -> std::result::Result<(fs::File, fs::Metadata), OpenNoFollowError> {
	use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

	use windows_sys::Win32::Storage::FileSystem::{
		FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
	};
	let mut flags = FILE_FLAG_OPEN_REPARSE_POINT;
	if for_read {
		// Directories and directory junctions require BACKUP_SEMANTICS to open
		// a handle on Windows for `metadata()` classification.
		flags |= FILE_FLAG_BACKUP_SEMANTICS;
	}
	let file = opts
		.custom_flags(flags)
		.open(path)
		.map_err(OpenNoFollowError::Io)?;
	let meta = file.metadata().map_err(OpenNoFollowError::Io)?;
	if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		return Err(OpenNoFollowError::Symlink(std::io::Error::new(
			std::io::ErrorKind::InvalidInput,
			"target is a symlink or reparse point",
		)));
	}
	Ok((file, meta))
}

fn ensure_parent_dir(path: &Path) -> std::io::Result<()> {
	if let Some(parent) = path.parent()
		&& !parent.as_os_str().is_empty()
	{
		#[cfg(unix)]
		{
			use std::os::unix::fs::DirBuilderExt;
			fs::DirBuilder::new()
				.recursive(true)
				.mode(0o700)
				.create(parent)?;
		}
		#[cfg(not(unix))]
		{
			fs::create_dir_all(parent)?;
		}
	}
	Ok(())
}

#[napi(object)]
pub struct BoundedFileReadOutcome {
	pub status: String,
	pub data:   Option<Buffer>,
}

enum BoundedReadResult {
	Ok(Vec<u8>),
	TooLarge,
	Symlink,
	Directory,
	NotRegular,
}

fn read_bounded_inner(
	path: &str,
	max_bytes: u32,
	ct: &task::CancelToken,
) -> Result<BoundedReadResult> {
	let max = max_bytes as usize;
	let mut opts = OpenOptions::new();
	opts.read(true);
	let (mut file, meta) = match open_no_follow(Path::new(path), &mut opts, true) {
		Ok(res) => res,
		Err(OpenNoFollowError::Symlink(_)) => return Ok(BoundedReadResult::Symlink),
		Err(OpenNoFollowError::Io(e)) => {
			return Err(Error::from_reason(format!("Cannot read {path}: {e}")));
		},
	};
	if meta.is_dir() {
		return Ok(BoundedReadResult::Directory);
	}
	if !meta.is_file() {
		return Ok(BoundedReadResult::NotRegular);
	}
	if meta.len() > max as u64 {
		return Ok(BoundedReadResult::TooLarge);
	}
	let cap = max.saturating_add(1);
	let mut buf = Vec::with_capacity(cap.min((meta.len() as usize).saturating_add(1).max(4096)));
	let mut chunk = [0u8; 16 * 1024];
	while buf.len() < cap {
		ct.heartbeat()?;
		let to_read = (cap - buf.len()).min(chunk.len());
		let n = file
			.read(&mut chunk[..to_read])
			.map_err(|e| Error::from_reason(format!("Cannot read {path}: {e}")))?;
		if n == 0 {
			break;
		}
		buf.extend_from_slice(&chunk[..n]);
	}
	if buf.len() > max {
		return Ok(BoundedReadResult::TooLarge);
	}
	Ok(BoundedReadResult::Ok(buf))
}

/// Single-pass no-follow open + stat + bounded read. Eliminates `lstat` TOCTOU
/// windows by classifying `symlink`, `directory`, `not-regular`, `too-large`,
/// or `ok` from the opened descriptor itself.
#[napi(js_name = "readBoundedFileChecked", ts_return_type = "Promise<BoundedFileReadOutcome>")]
pub fn read_bounded_file_checked(
	path: String,
	max_bytes: u32,
) -> AsyncTask<task::Blocking<BoundedFileReadOutcome>> {
	let ct = task::CancelToken::new(None, None);
	task::blocking("bounded_fs.read_checked", ct, move |ct| -> Result<BoundedFileReadOutcome> {
		match read_bounded_inner(&path, max_bytes, &ct)? {
			BoundedReadResult::Ok(buf) => {
				Ok(BoundedFileReadOutcome { status: "ok".to_string(), data: Some(Buffer::from(buf)) })
			},
			BoundedReadResult::TooLarge => {
				Ok(BoundedFileReadOutcome { status: "too-large".to_string(), data: None })
			},
			BoundedReadResult::Symlink => {
				Ok(BoundedFileReadOutcome { status: "symlink".to_string(), data: None })
			},
			BoundedReadResult::Directory => {
				Ok(BoundedFileReadOutcome { status: "directory".to_string(), data: None })
			},
			BoundedReadResult::NotRegular => {
				Ok(BoundedFileReadOutcome { status: "not-regular".to_string(), data: None })
			},
		}
	})
}

/// Safely write a regular file without following symlinks/reparse points,
/// creating parent directories (`0o700`) and file (`0o600`) on Unix.
#[napi(js_name = "writeLocalFileNoFollow", ts_return_type = "Promise<void>")]
pub fn write_local_file_no_follow(path: String, data: Uint8Array) -> AsyncTask<task::Blocking<()>> {
	let payload = data.to_vec();
	let ct = task::CancelToken::new(None, None);
	task::blocking("bounded_fs.write", ct, move |_ct| -> Result<()> {
		let target = Path::new(&path);
		ensure_parent_dir(target)
			.map_err(|e| Error::from_reason(format!("Cannot write {path}: {e}")))?;
		let mut opts = OpenOptions::new();
		opts.write(true).create(true);
		#[cfg(unix)]
		{
			use std::os::unix::fs::OpenOptionsExt;
			opts.mode(0o600);
		}
		let (mut file, meta) = open_no_follow(target, &mut opts, false)
			.map_err(|e| Error::from_reason(format!("Cannot write {path}: {e}")))?;
		if !meta.is_file() {
			return Err(Error::from_reason(format!(
				"Cannot write {path}: target is not a regular file"
			)));
		}
		file
			.set_len(0)
			.map_err(|e| Error::from_reason(format!("Cannot truncate {path}: {e}")))?;
		file
			.write_all(&payload)
			.map_err(|e| Error::from_reason(format!("Cannot write {path}: {e}")))?;
		Ok(())
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn bounded_read_and_no_follow_write_enforce_limits_and_reject_symlinks() {
		let dir = tempfile::tempdir().unwrap();
		let file_path = dir.path().join("nested/data.txt");

		// Write via open_no_follow (creates parent dir + file)
		ensure_parent_dir(&file_path).unwrap();
		let mut write_opts = OpenOptions::new();
		write_opts.write(true).create(true);
		let (mut w, _) = open_no_follow(&file_path, &mut write_opts, false).unwrap();
		w.write_all(b"hello world").unwrap();
		drop(w);

		// Read within limit succeeds
		let mut read_opts = OpenOptions::new();
		read_opts.read(true);
		let (mut r, _) = open_no_follow(&file_path, &mut read_opts, true).unwrap();
		let mut out = Vec::new();
		r.read_to_end(&mut out).unwrap();
		assert_eq!(out, b"hello world");

		// Directory opens for classification on read
		let ct = task::CancelToken::new(None, None);
		assert!(matches!(
			read_bounded_inner(&dir.path().to_string_lossy(), 1024, &ct).unwrap(),
			BoundedReadResult::Directory
		));

		// Symlink must be rejected on both read and write
		#[cfg(unix)]
		{
			let link_path = dir.path().join("link.txt");
			std::os::unix::fs::symlink(&file_path, &link_path).unwrap();
			assert!(matches!(
				open_no_follow(&link_path, &mut read_opts, true),
				Err(OpenNoFollowError::Symlink(_))
			));
			assert!(matches!(
				open_no_follow(&link_path, &mut write_opts, false),
				Err(OpenNoFollowError::Symlink(_))
			));
		}
	}
}
