//! Windows block-clone based isolation.
//!
//! [`cow`](crate::cow) asks `ReFS` (including Dev
//! Drive) to share file extents copy-on-write between a source file and a
//! destination file; other filesystems such as NTFS reject it, which surfaces
//! as [`IsoError::unavailable`](crate::IsoError). The backend
//! recursively materializes the directory tree and block-clones each regular
//! file. There is no mount/session state to undo, so
//! [`stop`](IsolationBackend::stop) is a recursive remove.

use std::path::Path;

use async_trait::async_trait;

#[cfg(not(windows))]
use crate::IsoError;
use crate::{BackendKind, IsoResult, IsolationBackend, ProbeResult};

pub struct WindowsBlockCloneBackend;

pub fn backend() -> &'static dyn IsolationBackend {
	&WindowsBlockCloneBackend
}

#[async_trait]
impl IsolationBackend for WindowsBlockCloneBackend {
	fn kind(&self) -> BackendKind {
		BackendKind::WindowsBlockClone
	}

	fn probe(&self) -> ProbeResult {
		#[cfg(windows)]
		{
			ProbeResult::available()
		}
		#[cfg(not(windows))]
		{
			ProbeResult::unavailable("Windows block-clone isolation is only available on Windows")
		}
	}

	fn start(&self, lower: &Path, merged: &Path) -> IsoResult<()> {
		#[cfg(windows)]
		{
			imp::start(lower, merged)
		}
		#[cfg(not(windows))]
		{
			let _ = (lower, merged);
			Err(IsoError::unavailable("Windows block-clone isolation is only available on Windows"))
		}
	}

	fn clone_tree(&self, lower: &Path, merged: &Path, skip: &[&std::ffi::OsStr]) -> IsoResult<()> {
		#[cfg(windows)]
		{
			imp::clone_tree(lower, merged, skip)
		}
		#[cfg(not(windows))]
		{
			let _ = (lower, merged, skip);
			Err(IsoError::unavailable("Windows block-clone isolation is only available on Windows"))
		}
	}

	fn stop(&self, merged: &Path) -> IsoResult<()> {
		#[cfg(windows)]
		{
			imp::stop(merged)
		}
		#[cfg(not(windows))]
		{
			let _ = merged;
			Ok(())
		}
	}
}

#[cfg(windows)]
mod imp {
	use std::{
		fs::{self, File, FileTimes, FileType, OpenOptions},
		io,
		os::windows::{
			fs::{FileTimesExt, OpenOptionsExt},
			io::AsRawHandle as _,
		},
		path::{self, Path},
		ptr,
	};

	use windows_sys::Win32::Storage::FileSystem::{
		FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_WRITE_ATTRIBUTES,
		GetVolumeInformationByHandleW,
	};

	use crate::{
		IsoError, IsoResult, cow,
		tree::{self, TreeCopy},
	};

	// winnt.h
	const FILE_SUPPORTS_BLOCK_REFCOUNTING: u32 = 0x0800_0000;

	pub fn start(lower: &Path, merged: &Path) -> IsoResult<()> {
		clone_tree(lower, merged, &[])
	}

	pub fn clone_tree(lower: &Path, merged: &Path, skip: &[&std::ffi::OsStr]) -> IsoResult<()> {
		let lower = tree::canonical_existing_dir(lower, "block-clone source", IsoError::other)?;
		ensure_block_clone_supported(&lower, merged)?;
		tree::prepare_destination(merged, "block clone", remove_path)?;
		let result = (|| {
			fs::create_dir_all(merged)
				.map_err(|err| IsoError::other(format!("create {}: {err}", merged.display())))?;
			tree::copy_dir_contents(&lower, merged, skip, &BlockClone)?;
			BlockClone.finish_dir(&lower, merged)
		})();
		if result.is_err() {
			let _ = remove_path(merged);
		}
		result
	}

	fn ensure_block_clone_supported(lower: &Path, merged: &Path) -> IsoResult<()> {
		let source = volume_info(lower);
		if source.is_some_and(|(_, flags)| flags & FILE_SUPPORTS_BLOCK_REFCOUNTING == 0) {
			return Err(IsoError::unavailable(format!(
				"Windows block clone unsupported on the source volume for {}",
				lower.display()
			)));
		}

		let destination = path::absolute(merged).unwrap_or_else(|_| merged.to_path_buf());
		let target = destination
			.ancestors()
			.find(|dir| fs::metadata(dir).is_ok_and(|meta| meta.is_dir()))
			.and_then(volume_info);
		if target.is_some_and(|(_, flags)| flags & FILE_SUPPORTS_BLOCK_REFCOUNTING == 0) {
			return Err(IsoError::unavailable(format!(
				"Windows block clone unsupported on the destination volume for {}",
				merged.display()
			)));
		}
		if let (Some((src_serial, _)), Some((dst_serial, _))) = (source, target)
			&& src_serial != dst_serial
		{
			return Err(IsoError::unavailable(format!(
				"Windows block clone requires the same volume for {} and {}",
				lower.display(),
				merged.display()
			)));
		}
		Ok(())
	}

	/// Reads the volume serial number and filesystem flags. If either lookup
	/// fails, the caller can still try the per-file clone.
	fn volume_info(dir: &Path) -> Option<(u32, u32)> {
		// Follow junctions so a mounted volume is queried via its own handle.
		let directory = OpenOptions::new()
			.access_mode(0)
			.custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
			.open(dir)
			.ok()?;
		let mut serial = 0;
		let mut flags = 0;
		// SAFETY: `directory` owns the handle, the requested outputs are live
		// writable u32 values, and unused outputs are optional.
		let ok = unsafe {
			GetVolumeInformationByHandleW(
				directory.as_raw_handle(),
				ptr::null_mut(),
				0,
				&raw mut serial,
				ptr::null_mut(),
				&raw mut flags,
				ptr::null_mut(),
				0,
			)
		};
		(ok != 0).then_some((serial, flags))
	}

	pub fn stop(merged: &Path) -> IsoResult<()> {
		remove_path(merged).map_err(|err| {
			IsoError::other(format!("unable to remove block-cloned tree {}: {err}", merged.display()))
		})
	}

	fn remove_path(path: &Path) -> io::Result<()> {
		match fs::symlink_metadata(path) {
			Ok(meta) => remove_entry(path, &meta),
			Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
			Err(err) => Err(err),
		}
	}

	/// Removes `path`, which `meta` describes. Children are described by their
	/// directory entries, whose metadata comes from the directory listing
	/// without opening each child.
	fn remove_entry(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
		let file_type = meta.file_type();
		if file_type.is_dir() && !file_type.is_symlink() {
			for entry in fs::read_dir(path)? {
				let entry = entry?;
				remove_entry(&entry.path(), &entry.metadata()?)?;
			}
			clear_readonly(path, meta);
			fs::remove_dir(path)
		} else {
			clear_readonly(path, meta);
			fs::remove_file(path)
		}
	}

	fn clear_readonly(path: &Path, meta: &fs::Metadata) {
		if meta.file_type().is_symlink() {
			return;
		}
		let mut permissions = meta.permissions();
		if permissions.readonly() {
			// This backend only removes a temporary Windows block-clone tree;
			// clearing the readonly file attribute is required so removal can
			// proceed.
			#[allow(
				clippy::permissions_set_readonly_false,
				reason = "Windows block-clone cleanup must clear the readonly file attribute before \
				          deletion"
			)]
			permissions.set_readonly(false);
			let _ = fs::set_permissions(path, permissions);
		}
	}

	struct BlockClone;

	impl TreeCopy for BlockClone {
		fn symlink(&self, src: &Path, dst: &Path, file_type: FileType) -> IsoResult<()> {
			tree::copy_symlink(src, dst, file_type)?;
			copy_path_metadata_best_effort(src, dst);
			Ok(())
		}

		fn file(&self, src: &Path, dst: &Path, file_type: FileType) -> IsoResult<()> {
			if !file_type.is_file() {
				return Err(IsoError::other(format!(
					"unsupported filesystem entry for block clone: {}",
					src.display()
				)));
			}
			clone_regular_file(src, dst)
		}

		fn finish_dir(&self, src: &Path, dst: &Path) -> IsoResult<()> {
			copy_path_metadata_best_effort(src, dst);
			Ok(())
		}
	}

	/// Clones the regular file `src` into the fresh tree, then gives the clone
	/// `src`'s timestamps and attributes through the handles the clone used.
	fn clone_regular_file(src: &Path, dst: &Path) -> IsoResult<()> {
		let (src_file, dst_file) = cow::clone_new(src, dst).map_err(|err| {
			if cow::is_unsupported(&err) {
				IsoError::unavailable(format!(
					"Windows block clone unsupported for {} -> {}: {err}",
					src.display(),
					dst.display()
				))
			} else {
				IsoError::other(format!("block clone {} -> {}: {err}", src.display(), dst.display()))
			}
		})?;
		if let Ok(meta) = src_file.metadata() {
			copy_metadata_best_effort(&dst_file, &meta);
		}
		Ok(())
	}

	/// Copies the timestamps and attributes of the directory or symlink `src`
	/// onto `dst`, opening each entry itself rather than a link's target.
	fn copy_path_metadata_best_effort(src: &Path, dst: &Path) {
		let Ok(meta) = fs::symlink_metadata(src) else {
			return;
		};
		let Ok(dst) = OpenOptions::new()
			.access_mode(FILE_WRITE_ATTRIBUTES)
			.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
			.open(dst)
		else {
			return;
		};
		copy_metadata_best_effort(&dst, &meta);
	}

	/// Gives the open `dst` the timestamps and, unless `meta` describes a
	/// symlink, the attributes in `meta`.
	fn copy_metadata_best_effort(dst: &File, meta: &fs::Metadata) {
		let mut times = FileTimes::new();
		if let Ok(created) = meta.created() {
			times = times.set_created(created);
		}
		if let Ok(accessed) = meta.accessed() {
			times = times.set_accessed(accessed);
		}
		if let Ok(modified) = meta.modified() {
			times = times.set_modified(modified);
		}
		let _ = dst.set_times(times);
		if !meta.file_type().is_symlink() {
			let _ = dst.set_permissions(meta.permissions());
		}
	}

	#[cfg(all(test, windows))]
	mod tests {
		use std::{
			path::PathBuf,
			time::{SystemTime, UNIX_EPOCH},
		};

		use super::{super::backend, FILE_SUPPORTS_BLOCK_REFCOUNTING, fs, volume_info};

		struct TempDir(PathBuf);

		impl Drop for TempDir {
			fn drop(&mut self) {
				let _ = fs::remove_dir_all(&self.0);
			}
		}

		#[test]
		fn block_clone_checks_volume_support_before_creating_destination_parents() {
			let nanos = SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.unwrap()
				.as_nanos();
			let root = std::env::temp_dir()
				.join(format!("omp-block-clone-test-{}-{nanos}", std::process::id()));
			fs::create_dir(&root).unwrap();
			let root = TempDir(root);
			let src = root.0.join("src");
			fs::create_dir(&src).unwrap();
			fs::write(src.join("tracked.txt"), b"block clone test").unwrap();
			let (_, flags) = volume_info(&src).expect("query the test volume");

			let nested_missing_parent = root.0.join("missing").join("nested");
			let dst = nested_missing_parent.join("dst");
			let result = backend().clone_tree(&src, &dst, &[]);
			if flags & FILE_SUPPORTS_BLOCK_REFCOUNTING == 0 {
				let err = result.expect_err("the volume does not support block cloning");
				assert!(err.is_unavailable(), "{err}");
				assert!(!nested_missing_parent.exists());
			} else {
				result.expect("clone on a volume that supports block cloning");
				assert_eq!(fs::read(dst.join("tracked.txt")).unwrap(), b"block clone test");
			}
		}
	}
}
