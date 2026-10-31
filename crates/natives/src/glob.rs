//! Filesystem discovery with glob patterns, ignore semantics, and shared
//! directory-listing reuse.
//!
//! # Overview
//! Resolves a search root, runs `omp_xfs::glob`, and optionally streams each
//! returned match through a callback.
//!
//! `omp_xfs::glob` yields `.git` only when a pattern segment names it, and
//! skips `node_modules` unless the pattern or options request it.
//!
//! # Example
//! ```ignore
//! // JS: await native.glob({ pattern: "*.rs", path: "." })
//! ```

use napi::{
	bindgen_prelude::*,
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;

use crate::{shell::vfs::ShellFilesystem, task};

/// Resolved filesystem entry kind for glob filters and match metadata.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi]
pub enum FileType {
	/// Regular file.
	File    = 1,
	/// Directory.
	Dir     = 2,
	/// Symbolic link.
	Symlink = 3,
}

/// A single filesystem entry from a directory scan.
#[derive(Clone)]
#[napi(object)]
pub struct GlobMatch {
	/// Relative path from the search root, using forward slashes.
	pub path:      String,
	/// Resolved filesystem type for the match.
	pub file_type: FileType,
	/// Modification time in milliseconds since Unix epoch.
	pub mtime:     Option<f64>,
	/// File size in bytes for regular files.
	pub size:      Option<f64>,
}

impl From<omp_xfs::FileType> for FileType {
	fn from(file_type: omp_xfs::FileType) -> Self {
		match file_type {
			omp_xfs::FileType::File => Self::File,
			omp_xfs::FileType::Dir => Self::Dir,
			omp_xfs::FileType::Symlink => Self::Symlink,
		}
	}
}

impl From<FileType> for omp_xfs::FileType {
	fn from(file_type: FileType) -> Self {
		match file_type {
			FileType::File => Self::File,
			FileType::Dir => Self::Dir,
			FileType::Symlink => Self::Symlink,
		}
	}
}

/// Input options for `glob`, including traversal, filtering, and cancellation.
#[napi(object, object_to_js = false)]
pub struct GlobOptions<'env> {
	/// Glob pattern to match (e.g., "*.ts").
	pub pattern:              String,
	/// Directory to search: a host path or an absolute `scheme://` URL.
	pub path:                 String,
	/// Filter by file type: "file", "dir", or "symlink". Symlinks are
	/// matched for file/dir filters based on their target type.
	pub file_type:            Option<FileType>,
	/// Match simple patterns recursively by default (`*.ts` -> recursive).
	pub recursive:            Option<bool>,
	/// Follow descendant symbolic links with cycle detection (default: false).
	/// The filesystem provider is responsible for enforcing mount containment.
	pub follow_links:         Option<bool>,
	/// Include hidden files (default: false).
	pub hidden:               Option<bool>,
	/// Maximum number of results to return.
	pub max_results:          Option<u32>,
	/// Stop collecting and report `scanLimitReached` instead of inspecting
	/// more than this many entries.
	pub max_scan_entries:     Option<u32>,
	/// Stop collecting and report `scanLimitReached` instead of inspecting
	/// regular files beyond this accumulated byte budget.
	pub max_scan_bytes:       Option<u32>,
	/// Walk-relative glob patterns applied only to regular files: matching
	/// files are omitted and never count toward `maxScanEntries` /
	/// `maxScanBytes`, while matching directories are still traversed.
	pub exclude_files:        Option<Vec<String>>,
	/// Respect .gitignore files (default: true).
	pub gitignore:            Option<bool>,
	/// Reuse unchanged directory listings across calls (default: false).
	pub cache:                Option<bool>,
	/// Sort results by mtime (most recent first) before applying limit.
	pub sort_by_mtime:        Option<bool>,
	/// Include `node_modules` entries when the pattern does not explicitly
	/// mention them.
	pub include_node_modules: Option<bool>,
	/// Glob patterns of files and directories to leave out, relative to `path`:
	/// one without `/` matches at any depth (`*.test.ts`, `vendor`), a leading
	/// `/` anchors it to `path` (`/vendor`); a matched directory is not
	/// entered.
	pub exclude:              Option<Vec<String>>,
	/// Abort signal for cancelling the operation.
	pub signal:               Option<Unknown<'env>>,
	/// Timeout in milliseconds for the operation.
	pub timeout_ms:           Option<u32>,
	/// Filesystem the search root is resolved and walked through (native when
	/// absent).
	pub filesystem:           Option<ShellFilesystem>,
}

/// Result payload returned by a glob operation.
#[napi(object)]
pub struct GlobResult {
	/// Matched filesystem entries.
	pub matches:            Vec<GlobMatch>,
	/// Number of returned matches (`matches.len()`), clamped to `u32::MAX`.
	pub total_matches:      u32,
	/// Whether `maxScanEntries` or `maxScanBytes` stopped the walk early.
	pub scan_limit_reached: Option<bool>,
}

impl From<omp_xfs::glob::GlobMatch> for GlobMatch {
	fn from(entry: omp_xfs::glob::GlobMatch) -> Self {
		Self {
			path:      entry.path,
			file_type: entry.file_type.into(),
			mtime:     entry.mtime.map(Self::millis),
			size:      entry.size.map(|size| size as f64),
		}
	}
}

impl GlobMatch {
	/// Unix nanoseconds to the milliseconds JavaScript dates use.
	pub(crate) const fn millis(nanos: i64) -> f64 {
		nanos.div_euclid(1_000_000) as f64
	}
}

/// Find filesystem entries matching a glob pattern.
///
/// Resolves the search root, runs the glob search, and optionally streams each
/// returned match through `on_match`.
///
/// # Errors
/// Returns an error when the search path cannot be resolved, the path is not a
/// directory, the glob pattern is invalid, or cancellation/timeout is
/// triggered.
#[napi]
pub fn glob<'env>(
	env: &'env Env,
	options: GlobOptions<'_>,
	#[napi(ts_arg_type = "((error: Error | null, match: GlobMatch) => void) | undefined | null")]
	on_match: Option<ThreadsafeFunction<GlobMatch>>,
) -> Result<PromiseRaw<'env, GlobResult>> {
	let GlobOptions {
		pattern,
		path,
		file_type,
		recursive,
		follow_links,
		hidden,
		max_results,
		max_scan_entries,
		max_scan_bytes,
		exclude_files,
		gitignore,
		sort_by_mtime,
		cache,
		include_node_modules,
		exclude,
		timeout_ms,
		signal,
		filesystem,
	} = options;

	let filesystem = ShellFilesystem::resolve(filesystem);
	let opts = omp_xfs::glob::GlobOptions {
		pattern,
		recursive: recursive.unwrap_or(true),
		file_type: file_type.map(Into::into),
		max_results: max_results.map(|value| value as usize),
		sort_by_mtime: sort_by_mtime.unwrap_or(false),
		include_node_modules,
		max_scan_entries: max_scan_entries.map(u64::from),
		max_scan_bytes: max_scan_bytes.map(u64::from),
		exclude: exclude.unwrap_or_default(),
		exclude_files: exclude_files.unwrap_or_default(),
		walk: omp_xfs::walk::Options {
			hidden: hidden.unwrap_or(false),
			gitignore: gitignore.unwrap_or(true),
			follow_links: follow_links.unwrap_or(false),
			cache: cache.unwrap_or(false),
			..Default::default()
		},
	};

	let ct = task::CancelToken::new(timeout_ms, signal);
	task::filesystem_future(env, "glob", ct, filesystem, move |filesystem| async move {
		let root = omp_xfs::fs::resolve_dir(&filesystem, std::path::Path::new(&path))
			.await
			.map_err(task::walk_failure)?;
		let fs = omp_xfs::Fs::new(&filesystem, &root);
		let glob_result = omp_xfs::glob::glob(&fs, &root, &opts)
			.await
			.map_err(|err| match err {
				omp_xfs::glob::GlobError::Walk(err) => task::walk_failure(err),
				err @ omp_xfs::glob::GlobError::Pattern(_) => Error::from_reason(err.to_string()),
			})?;
		let matches: Vec<GlobMatch> = glob_result
			.matches
			.into_iter()
			.map(GlobMatch::from)
			.collect();
		if let Some(callback) = &on_match {
			for matched in &matches {
				callback.call(Ok(matched.clone()), ThreadsafeFunctionCallMode::NonBlocking);
			}
		}
		let total_matches = crate::utils::clamp_u32(matches.len() as u64);
		Ok(GlobResult {
			matches,
			total_matches,
			scan_limit_reached: glob_result.scan_limit_reached.then_some(true),
		})
	})
}
