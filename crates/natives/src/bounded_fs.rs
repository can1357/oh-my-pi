//! Cross-platform bounded regular-file read and no-follow write primitives.
//!
//! Enforces `O_NOFOLLOW | O_NONBLOCK | O_NOCTTY` on Unix and
//! `FILE_FLAG_OPEN_REPARSE_POINT` with reparse-point rejection on Windows,
//! so a symlink/junction at the **final path component** is never followed
//! and FIFO/device opens cannot hang. Ancestor directories are resolved
//! normally: callers must validate or canonicalize parent directories
//! themselves, because a symlinked ancestor is not rejected.

use std::{
	fmt,
	fs::{self, OpenOptions},
	io::{self, Read, Write},
	path::Path,
	result,
};

use napi::{
	Error, Result,
	bindgen_prelude::{AsyncTask, Buffer, Uint8Array},
};
use napi_derive::napi;

use crate::task;

#[derive(Debug)]
enum OpenNoFollowError {
	Symlink(io::Error),
	/// The open itself reported a non-regular target (e.g. a Unix socket).
	#[cfg_attr(not(unix), allow(dead_code))]
	NotRegular(io::Error),
	Io(io::Error),
}

impl fmt::Display for OpenNoFollowError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::Symlink(e) | Self::NotRegular(e) | Self::Io(e) => e.fmt(f),
		}
	}
}

#[cfg(unix)]
fn open_no_follow(
	path: &Path,
	opts: &mut OpenOptions,
	_for_read: bool,
) -> result::Result<(fs::File, fs::Metadata), OpenNoFollowError> {
	use std::os::unix::fs::OpenOptionsExt;
	let file = opts
		.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_NOCTTY)
		.open(path)
		.map_err(|e| match e.raw_os_error() {
			Some(libc::ELOOP) => OpenNoFollowError::Symlink(e),
			// Opening a Unix socket fails with ENXIO (Linux) or EOPNOTSUPP
			// (macOS).
			Some(libc::ENXIO | libc::EOPNOTSUPP) => OpenNoFollowError::NotRegular(e),
			_ => OpenNoFollowError::Io(e),
		})?;
	let meta = file.metadata().map_err(OpenNoFollowError::Io)?;
	Ok((file, meta))
}

#[cfg(windows)]
fn open_no_follow(
	path: &Path,
	opts: &mut OpenOptions,
	for_read: bool,
) -> result::Result<(fs::File, fs::Metadata), OpenNoFollowError> {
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
		return Err(OpenNoFollowError::Symlink(io::Error::new(
			io::ErrorKind::InvalidInput,
			"target is a symlink or reparse point",
		)));
	}
	Ok((file, meta))
}

fn ensure_parent_dir(path: &Path) -> io::Result<()> {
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

/// Classification of a bounded file read.
#[napi(string_enum)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoundedFileReadStatus {
	#[napi(value = "ok")]
	Ok,
	#[napi(value = "too-large")]
	TooLarge,
	#[napi(value = "symlink")]
	Symlink,
	#[napi(value = "directory")]
	Directory,
	#[napi(value = "not-regular")]
	NotRegular,
}

/// Result of a bounded, no-follow file read.
#[napi(object)]
pub struct BoundedFileReadOutcome {
	/// Whether the read succeeded or why it was rejected.
	pub status: BoundedFileReadStatus,
	/// File contents; present only when `status` is `ok`.
	pub data:   Option<Buffer>,
}

const fn rejected(status: BoundedFileReadStatus) -> BoundedFileReadOutcome {
	BoundedFileReadOutcome { status, data: None }
}

fn read_bounded_inner(path: &str, max_bytes: u32) -> Result<BoundedFileReadOutcome> {
	let mut opts = OpenOptions::new();
	opts.read(true);
	let (file, meta) = match open_no_follow(Path::new(path), &mut opts, true) {
		Ok(res) => res,
		Err(OpenNoFollowError::Symlink(_)) => return Ok(rejected(BoundedFileReadStatus::Symlink)),
		Err(OpenNoFollowError::NotRegular(_)) => {
			return Ok(rejected(BoundedFileReadStatus::NotRegular));
		},
		Err(OpenNoFollowError::Io(e)) => {
			return Err(Error::from_reason(format!("Cannot read {path}: {e}")));
		},
	};
	if meta.is_dir() {
		return Ok(rejected(BoundedFileReadStatus::Directory));
	}
	if !meta.is_file() {
		return Ok(rejected(BoundedFileReadStatus::NotRegular));
	}
	if meta.len() > u64::from(max_bytes) {
		return Ok(rejected(BoundedFileReadStatus::TooLarge));
	}
	// Read one byte past the limit so a file that grew after `stat` is still
	// caught.
	let cap = (max_bytes as usize).saturating_add(1);
	let mut buf = Vec::with_capacity(cap.min((meta.len() as usize).saturating_add(1)));
	file
		.take(u64::from(max_bytes) + 1)
		.read_to_end(&mut buf)
		.map_err(|e| Error::from_reason(format!("Cannot read {path}: {e}")))?;
	if buf.len() > max_bytes as usize {
		return Ok(rejected(BoundedFileReadStatus::TooLarge));
	}
	Ok(BoundedFileReadOutcome { status: BoundedFileReadStatus::Ok, data: Some(Buffer::from(buf)) })
}

/// Validate a JS-supplied byte limit as a finite non-negative 32-bit integer.
fn parse_max_bytes(max_bytes: f64) -> Result<u32> {
	if max_bytes.is_finite()
		&& max_bytes >= 0.0
		&& max_bytes.fract() == 0.0
		&& max_bytes <= f64::from(u32::MAX)
	{
		// Validated above: integral and within `u32` range, so the cast is exact.
		#[allow(
			clippy::cast_possible_truncation,
			clippy::cast_sign_loss,
			reason = "range-checked to non-negative integer <= u32::MAX above"
		)]
		return Ok(max_bytes as u32);
	}
	Err(Error::from_reason("maxBytes must be a non-negative 32-bit integer"))
}

/// Single-pass no-follow open + stat + bounded read.
///
/// Eliminates `lstat` TOCTOU
/// windows by classifying `symlink`, `directory`, `not-regular`, `too-large`,
/// or `ok` from the opened descriptor itself. No-follow applies to the final
/// path component only; parent directories are resolved normally, so callers
/// must validate or canonicalize them. `maxBytes` must be a non-negative 32-bit
/// integer, otherwise the call fails.
#[napi(js_name = "readBoundedFileChecked", ts_return_type = "Promise<BoundedFileReadOutcome>")]
pub fn read_bounded_file_checked(
	path: String,
	max_bytes: f64,
) -> Result<AsyncTask<task::Blocking<BoundedFileReadOutcome>>> {
	let max_bytes = parse_max_bytes(max_bytes)?;
	Ok(task::blocking("bounded_fs.read_checked", (), move |_| read_bounded_inner(&path, max_bytes)))
}

fn write_no_follow_inner(path: &str, payload: &[u8]) -> Result<()> {
	let target = Path::new(path);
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
		return Err(Error::from_reason(format!("Cannot write {path}: target is not a regular file")));
	}
	file
		.set_len(0)
		.map_err(|e| Error::from_reason(format!("Cannot truncate {path}: {e}")))?;
	file
		.write_all(payload)
		.map_err(|e| Error::from_reason(format!("Cannot write {path}: {e}")))?;
	Ok(())
}

/// Write a regular file without following a final-component symlink.
///
/// Does not follow a symlink/reparse point at the
/// **final path component**, creating parent directories (`0o700`) and the file
/// (`0o600`) on Unix. Ancestor directories are not checked: callers must
/// validate or canonicalize the parent path, since a symlinked ancestor is
/// followed.
#[napi(js_name = "writeLocalFileNoFollow", ts_return_type = "Promise<void>")]
pub fn write_local_file_no_follow(path: String, data: Uint8Array) -> AsyncTask<task::Blocking<()>> {
	let payload = data.to_vec();
	task::blocking("bounded_fs.write", (), move |_| write_no_follow_inner(&path, &payload))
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
		assert_eq!(
			read_bounded_inner(&dir.path().to_string_lossy(), 1024)
				.unwrap()
				.status,
			BoundedFileReadStatus::Directory
		);

		// Bounded read returns data within the limit and rejects oversize files
		let ok = read_bounded_inner(&file_path.to_string_lossy(), 11).unwrap();
		assert_eq!(ok.status, BoundedFileReadStatus::Ok);
		assert_eq!(ok.data.as_deref(), Some(b"hello world".as_slice()));
		assert_eq!(
			read_bounded_inner(&file_path.to_string_lossy(), 10)
				.unwrap()
				.status,
			BoundedFileReadStatus::TooLarge
		);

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

	#[test]
	fn max_bytes_must_be_a_non_negative_32_bit_integer() {
		assert_eq!(parse_max_bytes(0.0).unwrap(), 0);
		assert_eq!(parse_max_bytes(f64::from(u32::MAX)).unwrap(), u32::MAX);
		for bad in [-1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 4_294_967_296.0, 1.5] {
			assert!(parse_max_bytes(bad).is_err(), "{bad} must be rejected");
		}
	}

	#[test]
	fn write_no_follow_inner_truncates_existing_content() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("data.txt").to_string_lossy().into_owned();
		write_no_follow_inner(&path, b"hello world").unwrap();
		write_no_follow_inner(&path, b"hi").unwrap();
		assert_eq!(fs::read(&path).unwrap(), b"hi");
		let read = read_bounded_inner(&path, 16).unwrap();
		assert_eq!(read.status, BoundedFileReadStatus::Ok);
		assert_eq!(read.data.as_deref(), Some(b"hi".as_slice()));
	}

	#[cfg(unix)]
	#[test]
	fn write_no_follow_inner_creates_private_file_and_parent_dir() {
		use std::os::unix::fs::PermissionsExt;
		let dir = tempfile::tempdir().unwrap();
		let parent = dir.path().join("a/b");
		let path = parent.join("data.txt");
		write_no_follow_inner(&path.to_string_lossy(), b"x").unwrap();
		assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
		assert_eq!(fs::metadata(&parent).unwrap().permissions().mode() & 0o777, 0o700);
	}

	#[cfg(unix)]
	#[test]
	fn symlink_final_component_is_rejected_without_touching_target() {
		let dir = tempfile::tempdir().unwrap();
		let target = dir.path().join("target.txt");
		fs::write(&target, b"original").unwrap();
		let link = dir.path().join("link.txt");
		std::os::unix::fs::symlink(&target, &link).unwrap();
		let link_str = link.to_string_lossy().into_owned();

		assert_eq!(
			read_bounded_inner(&link_str, 1024).unwrap().status,
			BoundedFileReadStatus::Symlink
		);
		assert!(write_no_follow_inner(&link_str, b"clobbered").is_err());
		assert_eq!(fs::read(&target).unwrap(), b"original");
	}

	#[cfg(unix)]
	#[test]
	fn device_nodes_are_not_regular_on_read_and_rejected_on_write() {
		assert_eq!(
			read_bounded_inner("/dev/null", 1024).unwrap().status,
			BoundedFileReadStatus::NotRegular
		);
		assert!(write_no_follow_inner("/dev/null", b"x").is_err());
	}

	#[cfg(unix)]
	#[test]
	fn unix_socket_is_not_regular_on_read() {
		let dir = tempfile::tempdir().unwrap();
		let sock = dir.path().join("s.sock");
		let _listener = std::os::unix::net::UnixListener::bind(&sock).unwrap();
		assert_eq!(
			read_bounded_inner(&sock.to_string_lossy(), 1024)
				.unwrap()
				.status,
			BoundedFileReadStatus::NotRegular
		);
	}
}
