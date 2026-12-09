//! Policy file discovery, `cap-std` confined reading, FIFO-safe bounded reads,
//! and replacement-sensitive file stamping for operator and project layers.

use std::{
	collections::HashSet,
	fs,
	io::Read,
	num::NonZeroUsize,
	path::{Path, PathBuf},
	time::UNIX_EPOCH,
};

use walkdir::WalkDir;
use xxhash_rust::xxh64::Xxh64;

use crate::types::{PolicyConfigSnapshot, PolicyScope, ScopedPluginPolicy};

pub(crate) const DEFAULT_MAX_POLICY_BYTES: NonZeroUsize =
	NonZeroUsize::new(4 * 1024 * 1024).unwrap();
const MAX_POLICY_DIR_DEPTH: usize = 16;
const MAX_POLICY_FILES_PER_LAYER: usize = 256;
const MAX_TOTAL_POLICY_BYTES_PER_LAYER: u64 = 16 * 1024 * 1024;
const MAX_DISCOVERY_ENTRIES_PER_LAYER: usize = 4096;

/// Replacement-sensitive stamp of one policy file, taken from a single
/// `stat`/`fstat` (plus the bounded contents on non-Unix).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PolicyFileStamp {
	pub(crate) len:         u64,
	pub(crate) mtime_nanos: u128,
	pub(crate) identity:    u64,
}

#[derive(Debug, Clone)]
pub(crate) struct PolicyFile {
	pub(crate) path:          PathBuf,
	pub(crate) confined_root: Option<PathBuf>,
	pub(crate) stamp:         PolicyFileStamp,
}

/// Open `rel` strictly confined beneath `root` via `cap-std` (kernel-enforced
/// `openat2(RESOLVE_BENEATH)` on Linux, component `openat(O_NOFOLLOW)` on
/// macOS/BSD, handle/reparse-point confinement on Windows).
fn open_confined_file(root: &Path, rel: &Path) -> Result<fs::File, String> {
	if fs::canonicalize(root).ok().as_deref() != Some(root) {
		return Err(format!("policy root {} is no longer canonical", root.display()));
	}
	let dir = cap_std::fs::Dir::open_ambient_dir(root, cap_std::ambient_authority())
		.map_err(|err| format!("cannot open policy root {}: {err}", root.display()))?;
	let mut opts = cap_std::fs::OpenOptions::new();
	opts.read(true);
	#[cfg(unix)]
	{
		use cap_std::fs::OpenOptionsExt;
		#[expect(clippy::cast_possible_wrap, reason = "POSIX O_NONBLOCK fits in i32")]
		let nonblock = rustix::fs::OFlags::NONBLOCK.bits() as i32;
		opts.custom_flags(nonblock);
	}
	let file = dir
		.open_with(rel, &opts)
		.map_err(|err| format!("cannot open confined policy file {}: {err}", rel.display()))?;
	Ok(file.into_std())
}

/// Open an unconfined policy path without blocking on a FIFO or device.
fn open_policy_file_nonblocking(path: &Path) -> Result<fs::File, String> {
	#[cfg(unix)]
	{
		use rustix::fs::{CWD, Mode, OFlags, openat};
		let fd =
			openat(CWD, path, OFlags::RDONLY | OFlags::NONBLOCK | OFlags::CLOEXEC, Mode::empty())
				.map_err(|err| format!("{err}"))?;
		Ok(fs::File::from(fd))
	}
	#[cfg(not(unix))]
	{
		fs::OpenOptions::new()
			.read(true)
			.open(path)
			.map_err(|err| format!("{err}"))
	}
}

fn ensure_within_confined_root(path: &Path, root: &Path, kind: &str) -> Result<PathBuf, String> {
	let canon = fs::canonicalize(path)
		.map_err(|err| format!("cannot resolve policy {kind} {}: {err}", path.display()))?;
	if !canon.starts_with(root) {
		return Err(format!(
			"policy {kind} {} resolves outside policy root {}",
			path.display(),
			root.display()
		));
	}
	Ok(canon)
}

fn consume_discovery_entry(remaining_entries: &mut usize, target: &Path) -> Result<(), String> {
	if *remaining_entries == 0 {
		return Err(format!(
			"policy discovery exceeded layer entry scan limit ({MAX_DISCOVERY_ENTRIES_PER_LAYER}) at \
			 {}",
			target.display()
		));
	}
	*remaining_entries -= 1;
	Ok(())
}

/// Read `path` through one open file description and stamp it from that
/// descriptor. The stamp is `None` when the descriptor changed during the read.
fn read_policy_file_bounded(
	path: &Path,
	confined_root: Option<&Path>,
) -> Result<(String, Option<PolicyFileStamp>), String> {
	let max_bytes = DEFAULT_MAX_POLICY_BYTES.get() as u64;
	let file = if let Some(root) = confined_root {
		let canon = ensure_within_confined_root(path, root, "file")?;
		let rel = canon
			.strip_prefix(root)
			.expect("starts_with(root) checked above");
		open_confined_file(root, rel)?
	} else {
		open_policy_file_nonblocking(path)?
	};
	// Validate the opened descriptor itself, not the path, before any read.
	let before = file.metadata().map_err(|err| format!("{err}"))?;
	if !before.is_file() {
		return Err(format!("policy path {} is not a regular file", path.display()));
	}
	if before.len() > max_bytes {
		return Err(format!("exceeds maximum policy file size ({max_bytes} bytes)"));
	}
	let mut buf = String::new();
	let mut limited = (&file).take(max_bytes + 1);
	limited
		.read_to_string(&mut buf)
		.map_err(|err| format!("{err}"))?;
	if (buf.len() as u64) > max_bytes {
		return Err(format!("exceeds maximum policy file size ({max_bytes} bytes)"));
	}
	let after = file.metadata().map_err(|err| format!("{err}"))?;
	#[cfg(unix)]
	let stamp_of = |meta: &fs::Metadata| policy_file_stamp(meta, metadata_identity(meta));
	#[cfg(not(unix))]
	let stamp_of = |meta: &fs::Metadata| policy_file_stamp(meta, contents_identity(&buf));
	let stamp = stamp_of(&after);
	let stamp = (stamp_of(&before) == stamp).then_some(stamp);
	Ok((buf, stamp))
}

/// Read every discovered file through one descriptor each. `None` when any
/// descriptor's stamp differs from discovery, so bytes from a replaced path
/// never compile under the stamp of the file they replaced.
pub(crate) fn load_policy_sources(
	files: &[PolicyFile],
	layer: &str,
) -> Result<Option<Vec<(String, String)>>, String> {
	let mut sources = Vec::with_capacity(files.len());
	for file in files {
		let (src, stamp) = read_policy_file_bounded(&file.path, file.confined_root.as_deref())
			.map_err(|err| format!("failed to read {layer} policy {}: {err}", file.path.display()))?;
		if stamp != Some(file.stamp) {
			return Ok(None);
		}
		sources.push((file.path.to_string_lossy().into_owned(), src));
	}
	Ok(Some(sources))
}

pub(crate) fn discover_operator_files(
	snapshot: &PolicyConfigSnapshot,
) -> Result<Vec<PolicyFile>, String> {
	let mut files = Vec::new();
	let mut visited = HashSet::new();
	let mut remaining_entries = MAX_DISCOVERY_ENTRIES_PER_LAYER;
	let default_dir = Path::new(&snapshot.agent_dir).join("policies");
	collect_rego_paths(&default_dir, false, None, &mut visited, &mut remaining_entries, &mut files)?;

	for raw in &snapshot.operator_policy_paths {
		let trimmed = raw.trim();
		if trimmed.is_empty() {
			continue;
		}
		let expanded = expand_home(trimmed, &snapshot.home_dir);
		let path = if expanded.is_absolute() {
			expanded
		} else {
			Path::new(&snapshot.agent_dir).join(expanded)
		};
		collect_rego_paths(&path, true, None, &mut visited, &mut remaining_entries, &mut files)?;
	}

	collect_plugin_policies(
		snapshot,
		PolicyScope::User,
		"operator",
		&mut visited,
		&mut remaining_entries,
		&mut files,
	)?;

	dedup_and_sort_files(&mut files);
	Ok(files)
}

pub(crate) fn discover_project_files(
	snapshot: &PolicyConfigSnapshot,
) -> Result<Vec<PolicyFile>, String> {
	let mut files = Vec::new();
	let mut visited = HashSet::new();
	let mut remaining_entries = MAX_DISCOVERY_ENTRIES_PER_LAYER;
	if !snapshot.cwd.is_empty() {
		let proj_dir = Path::new(&snapshot.cwd).join(".omp").join("policies");
		match fs::symlink_metadata(&proj_dir) {
			Ok(_) => {
				let canon_cwd = fs::canonicalize(&snapshot.cwd)
					.map_err(|err| format!("cannot resolve workspace root {}: {err}", snapshot.cwd))?;
				let canon_proj = fs::canonicalize(&proj_dir).map_err(|err| {
					format!("cannot resolve project policy directory {}: {err}", proj_dir.display())
				})?;
				if !canon_proj.starts_with(&canon_cwd) {
					return Err(format!(
						"project policy directory {} resolves outside workspace {}",
						proj_dir.display(),
						canon_cwd.display()
					));
				}
				collect_rego_paths(
					&proj_dir,
					false,
					Some(canon_proj.as_path()),
					&mut visited,
					&mut remaining_entries,
					&mut files,
				)?;
			},
			Err(err) if err.kind() == std::io::ErrorKind::NotFound => {},
			Err(err) => {
				return Err(format!(
					"cannot access project policy directory {}: {err}",
					proj_dir.display()
				));
			},
		}
	}

	collect_plugin_policies(
		snapshot,
		PolicyScope::Project,
		"project",
		&mut visited,
		&mut remaining_entries,
		&mut files,
	)?;

	dedup_and_sort_files(&mut files);
	Ok(files)
}

fn collect_plugin_policies(
	snapshot: &PolicyConfigSnapshot,
	scope: PolicyScope,
	label: &str,
	visited: &mut HashSet<PathBuf>,
	remaining_entries: &mut usize,
	files: &mut Vec<PolicyFile>,
) -> Result<(), String> {
	for plugin in snapshot.plugin_policies.iter().filter(|p| p.scope == scope) {
		let confined_root = resolve_plugin_confined_root(plugin)
			.map_err(|err| format!("{label} plugin `{}` policy error: {err}", plugin.plugin_name))?;
		for p in &plugin.paths {
			collect_rego_paths(
				Path::new(p),
				true,
				confined_root.as_deref(),
				visited,
				remaining_entries,
				files,
			)
			.map_err(|err| format!("{label} plugin `{}` policy error: {err}", plugin.plugin_name))?;
		}
	}
	Ok(())
}

fn resolve_plugin_confined_root(plugin: &ScopedPluginPolicy) -> Result<Option<PathBuf>, String> {
	let Some(raw) = plugin.plugin_root.as_deref() else {
		return Ok(None);
	};
	if raw.trim().is_empty() {
		return Ok(None);
	}
	fs::canonicalize(raw)
		.map(Some)
		.map_err(|err| format!("cannot resolve plugin root {raw}: {err}"))
}

fn expand_home(raw: &str, home_dir: &str) -> PathBuf {
	if !home_dir.is_empty() {
		if raw == "~" {
			return PathBuf::from(home_dir);
		}
		if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
			return Path::new(home_dir).join(rest);
		}
	}
	PathBuf::from(raw)
}

fn collect_rego_paths(
	target: &Path,
	required: bool,
	confined_root: Option<&Path>,
	visited: &mut HashSet<PathBuf>,
	remaining_entries: &mut usize,
	out: &mut Vec<PolicyFile>,
) -> Result<(), String> {
	consume_discovery_entry(remaining_entries, target)?;
	let meta = match fs::metadata(target) {
		Ok(meta) => meta,
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
			if !required {
				return Ok(());
			}
			return Err(format!("cannot access policy path {}: {err}", target.display()));
		},
		Err(err) => {
			return Err(format!("cannot access policy path {}: {err}", target.display()));
		},
	};
	if meta.is_file() {
		if required && target.extension().and_then(|e| e.to_str()) != Some("rego") {
			return Err(format!("policy file {} must have a .rego extension", target.display()));
		}
		return push_rego_file(target, &meta, confined_root, out);
	}
	if !meta.is_dir() {
		if target.extension().and_then(|e| e.to_str()) == Some("rego") {
			return Err(format!("policy path {} is not a regular file", target.display()));
		}
		return Ok(());
	}
	let canon = match confined_root {
		Some(root) => ensure_within_confined_root(target, root, "directory")?,
		None => fs::canonicalize(target)
			.map_err(|err| format!("cannot resolve policy directory {}: {err}", target.display()))?,
	};
	if !visited.insert(canon) {
		return Ok(());
	}
	let mut walker = WalkDir::new(target)
		.min_depth(1)
		.max_depth(MAX_POLICY_DIR_DEPTH)
		.follow_links(true)
		.sort_by_file_name()
		.into_iter();
	while let Some(entry_res) = walker.next() {
		let entry = entry_res.map_err(|err| {
			format!("cannot read entry in policy directory {}: {err}", target.display())
		})?;
		consume_discovery_entry(remaining_entries, target)?;
		let path = entry.path();
		let entry_meta = entry
			.metadata()
			.map_err(|err| format!("cannot access policy path {}: {err}", path.display()))?;
		if entry_meta.is_dir() {
			let dir_canon = match confined_root {
				Some(root) => ensure_within_confined_root(path, root, "directory")?,
				None => fs::canonicalize(path).map_err(|err| {
					format!("cannot resolve policy directory {}: {err}", path.display())
				})?,
			};
			if !visited.insert(dir_canon) {
				walker.skip_current_dir();
			}
		} else if entry_meta.is_file() {
			push_rego_file(path, &entry_meta, confined_root, out)?;
		} else if path.extension().and_then(|e| e.to_str()) == Some("rego") {
			return Err(format!("policy path {} is not a regular file", path.display()));
		}
	}
	Ok(())
}

fn push_rego_file(
	path: &Path,
	meta: &fs::Metadata,
	confined_root: Option<&Path>,
	out: &mut Vec<PolicyFile>,
) -> Result<(), String> {
	if path.extension().and_then(|e| e.to_str()) != Some("rego") {
		return Ok(());
	}
	if let Some(root) = confined_root {
		let _ = ensure_within_confined_root(path, root, "file")?;
	}
	let max_file = DEFAULT_MAX_POLICY_BYTES.get() as u64;
	if meta.len() > max_file {
		return Err(format!(
			"policy file {} exceeds maximum size ({max_file} bytes)",
			path.display()
		));
	}
	if out.len() >= MAX_POLICY_FILES_PER_LAYER {
		return Err(format!(
			"policy file count exceeded limit ({MAX_POLICY_FILES_PER_LAYER}) at {}",
			path.display()
		));
	}
	let total_bytes: u64 = out
		.iter()
		.map(|f| f.stamp.len)
		.sum::<u64>()
		.saturating_add(meta.len());
	if total_bytes > MAX_TOTAL_POLICY_BYTES_PER_LAYER {
		return Err(format!(
			"aggregate policy size exceeded limit ({MAX_TOTAL_POLICY_BYTES_PER_LAYER} bytes) at {}",
			path.display()
		));
	}
	out.push(PolicyFile {
		path:          path.to_path_buf(),
		confined_root: confined_root.map(Path::to_path_buf),
		stamp:         discovered_stamp(path, meta, confined_root)?,
	});
	Ok(())
}

fn policy_file_stamp(meta: &fs::Metadata, identity: u64) -> PolicyFileStamp {
	let mtime_nanos = meta
		.modified()
		.ok()
		.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
		.map_or(0, |d| d.as_nanos());
	PolicyFileStamp { len: meta.len(), mtime_nanos, identity }
}

/// Replacement-sensitive identity beyond `len`+`mtime`, which any writer can
/// reproduce. Unix: `dev`/`ino` change on rename-replace and `ctime` (not
/// settable without privilege) changes on every write, all without reading
/// contents.
#[cfg(unix)]
fn metadata_identity(meta: &fs::Metadata) -> u64 {
	use std::os::unix::fs::MetadataExt;
	let mut hasher = Xxh64::new(0);
	hasher.update(&meta.dev().to_le_bytes());
	hasher.update(&meta.ino().to_le_bytes());
	hasher.update(&meta.ctime().to_le_bytes());
	hasher.update(&meta.ctime_nsec().to_le_bytes());
	hasher.digest()
}

/// Non-Unix: every timestamp is caller-settable and the handle file index needs
/// unstable std, so hash the bounded contents.
#[cfg(not(unix))]
fn contents_identity(src: &str) -> u64 {
	let mut hasher = Xxh64::new(0);
	hasher.update(src.as_bytes());
	hasher.digest()
}

#[cfg(unix)]
#[expect(clippy::unnecessary_wraps, reason = "non-Unix variant reads the file and can fail")]
fn discovered_stamp(
	_path: &Path,
	meta: &fs::Metadata,
	_confined_root: Option<&Path>,
) -> Result<PolicyFileStamp, String> {
	Ok(policy_file_stamp(meta, metadata_identity(meta)))
}

#[cfg(not(unix))]
fn discovered_stamp(
	path: &Path,
	_meta: &fs::Metadata,
	confined_root: Option<&Path>,
) -> Result<PolicyFileStamp, String> {
	let (_, stamp) = read_policy_file_bounded(path, confined_root)
		.map_err(|err| format!("cannot fingerprint policy file {}: {err}", path.display()))?;
	stamp.ok_or_else(|| format!("policy file {} changed while being fingerprinted", path.display()))
}

fn dedup_and_sort_files(files: &mut Vec<PolicyFile>) {
	files.sort_by(|a, b| a.path.cmp(&b.path));
	files.dedup_by(|a, b| a.path == b.path);
}

#[cfg(all(test, unix))]
mod tests {
	use std::{sync::mpsc, time::Duration};

	use super::*;

	fn mkfifo(path: &Path) {
		let status = std::process::Command::new("mkfifo")
			.arg(path)
			.status()
			.expect("failed to spawn mkfifo");
		assert!(status.success(), "mkfifo failed with {status}");
	}

	#[test]
	fn round7_fifo_policy_returns_error_without_blocking() {
		let dir = tempfile::tempdir().unwrap();
		let root = fs::canonicalize(dir.path()).unwrap();
		let fifo = root.join("swap.rego");
		mkfifo(&fifo);

		let (tx, rx) = mpsc::channel();
		std::thread::spawn(move || {
			let confined = read_policy_file_bounded(&fifo, Some(&root));
			let unconfined = read_policy_file_bounded(&fifo, None);
			tx.send((confined, unconfined)).unwrap();
		});
		let (confined, unconfined) = rx
			.recv_timeout(Duration::from_secs(5))
			.expect("policy read blocked on a FIFO");
		assert!(confined.unwrap_err().contains("not a regular file"));
		assert!(unconfined.unwrap_err().contains("not a regular file"));
	}

	#[test]
	fn round7_confined_open_rejects_swapped_root_and_ancestor() {
		let dir = tempfile::tempdir().unwrap();
		let base = fs::canonicalize(dir.path()).unwrap();
		let root = base.join("parent").join("policies");
		fs::create_dir_all(&root).unwrap();
		fs::write(root.join("a.rego"), "package omp.permissions\n").unwrap();
		let evil = base.join("evil").join("policies");
		fs::create_dir_all(&evil).unwrap();
		fs::write(evil.join("a.rego"), "package evil\n").unwrap();

		assert_eq!(
			read_policy_file_bounded(&root.join("a.rego"), Some(&root))
				.unwrap()
				.0,
			"package omp.permissions\n"
		);

		// Root replaced by a symlink after verification.
		fs::rename(&root, base.join("parent").join("moved")).unwrap();
		std::os::unix::fs::symlink(&evil, &root).unwrap();
		assert!(open_confined_file(&root, Path::new("a.rego")).is_err());
		fs::remove_file(&root).unwrap();
		fs::rename(base.join("parent").join("moved"), &root).unwrap();

		// Ancestor replaced by a symlink after verification.
		fs::rename(base.join("parent"), base.join("parent-moved")).unwrap();
		std::os::unix::fs::symlink(base.join("evil"), base.join("parent")).unwrap();
		assert!(open_confined_file(&root, Path::new("a.rego")).is_err());
	}

	#[test]
	fn round8_fifo_rego_in_policy_dir_is_an_error() {
		let dir = tempfile::tempdir().unwrap();
		let policies = dir.path().join("policies");
		fs::create_dir_all(&policies).unwrap();
		fs::write(policies.join("a.rego"), "package omp.permissions\n").unwrap();
		// Unrelated special files stay ignored.
		mkfifo(&policies.join("editor.sock"));
		let collect = || {
			let mut out = Vec::new();
			let mut remaining = MAX_DISCOVERY_ENTRIES_PER_LAYER;
			collect_rego_paths(&policies, false, None, &mut HashSet::new(), &mut remaining, &mut out)
				.map(|()| out.len())
		};
		assert_eq!(collect().unwrap(), 1);

		mkfifo(&policies.join("b.rego"));
		assert!(collect().unwrap_err().contains("not a regular file"));
	}
}
