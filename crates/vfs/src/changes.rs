//! Reporting which host text files a unit of work changed.
//!
//! A [`ChangeSink`] installed on a facade ([`crate::Fs::with_change_sink`])
//! learns of changes one scope at a time. A scope is the work of one command:
//! [`crate::Fs::begin_changes`] returns a view that remembers, for every host
//! file about to be created, written, renamed or removed through it, what the
//! file held. When the view and its clones are gone the scope reads those
//! files again and reports the ones that differ. [`crate::Fs::changing`] is
//! a scope of one path, for a change made outside any view.
//!
//! A file created and removed within one scope (a temporary file renamed over
//! its target) is never reported, and neither is anything a scope did not
//! change itself: what other processes write is seen only where it lands in a
//! file the scope touched, between the touch and the scope's end.
//!
//! The sink also hears how the facade is used ([`ChangeSink::accessed`]):
//! every read, write and program launch reported to it, path or not, before
//! any filtering, so a caller can tell what kind of work a command did.
//!
//! Only regular files holding at most [`MAX_FILE_BYTES`] of text are compared.
//! Binary files, larger files, symlinks and special files are left out, as is
//! everything past [`MAX_SCOPE_FILES`] files or [`MAX_SCOPE_BYTES`] of earlier
//! and cached content in one scope. External writers can instead report
//! committed splices: edits are checked against disk on receipt, creations
//! and deletions supply the whole file. Without a pre-write touch, flush
//! reports the splice only if its postimage still exactly matches disk.

use std::{
	collections::{BTreeMap, HashMap, hash_map::Entry},
	fmt,
	io::{self, Read},
	ops::Bound,
	path::{Path, PathBuf},
	str,
	sync::{Arc, LazyLock},
};

use parking_lot::Mutex;

/// Largest file a scope compares.
const MAX_FILE_BYTES: usize = 4 << 20;
/// Most paths one scope remembers.
const MAX_SCOPE_FILES: usize = 1024;
/// Most bytes of earlier content and cached postimages one scope holds.
const MAX_SCOPE_BYTES: usize = 32 << 20;
/// Reject obvious binary files before allocating or reading their full size.
const BINARY_SNIFF_BYTES: usize = 8192;

/// The kind of work a filesystem user did, least to most consequential: a
/// command that wrote also counts as having read, one that ran a program as
/// having written.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FileAccess {
	/// Read a file's content or listed a directory.
	Read,
	/// Created, wrote, renamed or removed an entry.
	Write,
	/// Ran a program outside the process.
	Execute,
}

/// Receives the host text files that units of work changed, each with its
/// content before and after; installed with [`crate::Fs::with_change_sink`].
///
/// A unit of work is a [`crate::Fs::begin_changes`] view or a
/// [`crate::Fs::changing`] guard. Its changes arrive when it ends, net of
/// what it undid itself: a temporary file it created and renamed away is
/// never reported. Binary files, files over 4 MiB, symlinks and special files
/// are left out.
pub trait ChangeSink: Send + Sync {
	/// The path under which to coalesce touches, normally [`change_path`].
	/// A sink may reject an unwanted spelling before resolving its parents.
	fn resolve_path(&self, path: &Path) -> Option<PathBuf> {
		Some(change_path(path))
	}

	/// Whether changes of host `path` are wanted. A refused path is never
	/// read. Checked before each snapshot, reconstruction, or final comparison.
	fn wants(&self, path: &Path) -> bool;

	/// Whether a host directory may be listed, including directory-only rules.
	fn wants_directory(&self, path: &Path) -> bool {
		self.wants(path)
	}

	/// Whether external file writers may skip touches directly in this
	/// canonical directory for this route. A rejection of one filename,
	/// or a snapshot budget limit, is not a directory exclusion.
	fn skip_touch_parent(&self, _parent: &Path) -> bool {
		false
	}

	/// Explicitly public subtrees of a private state directory. A walk can
	/// visit these directly without listing the private directory itself.
	fn public_subtrees(&self, _path: &Path, _visit: &mut dyn FnMut(&Path)) {}

	/// `path` held `before` at first touch and `after` at final disk
	/// comparison; `None` where there was no file.
	fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>);

	/// The facade (or its caller, through [`crate::Fs::note_access`]) is
	/// about to do `access` on `path` (`None`: no path, as for a program
	/// launch). Called for every operation, host or provider path, without
	/// [`ChangeSink::wants`] filtering, possibly many times for one path; it
	/// must be cheap. The default ignores it.
	fn accessed(&self, access: FileAccess, path: Option<&Path>) {
		let _ = (access, path);
	}
}

/// Whether `path` names a Windows named pipe or device (`\\.\pipe\x`,
/// `\\server\pipe\x`, `\\.\COM1`), judged by its spelling alone.
///
/// Check before inspecting a path someone else is about to open: on Windows
/// even a metadata query opens the object, which can take a pipe's only
/// instance. A `\\.\` or `\\?\` path through a drive, volume or share names a
/// file.
#[cfg(windows)]
pub fn is_windows_device(path: &Path) -> bool {
	use std::path::{Component, Prefix};
	let mut components = path.components();
	let Some(Component::Prefix(prefix)) = components.next() else {
		return false;
	};
	match prefix.kind() {
		// Only an upper-case `\\?\UNC\` parses as `VerbatimUNC`.
		Prefix::DeviceNS(name) | Prefix::Verbatim(name) => {
			let mut parts = components.filter_map(|component| match component {
				Component::Normal(part) => Some(part.to_string_lossy().to_ascii_lowercase()),
				_ => None,
			});
			let is_disk = |name: &str| name.starts_with("harddiskvolume");
			match name.to_string_lossy().to_ascii_lowercase().as_str() {
				"unc" => parts.nth(1).is_none_or(|share| share == "pipe"),
				"globalroot" => {
					parts.next().as_deref() != Some("device")
						|| !parts.next().is_some_and(|name| is_disk(&name))
				},
				name => {
					let is_drive =
						matches!(name.as_bytes(), [drive, b':'] if drive.is_ascii_alphabetic());
					!(is_drive || is_disk(name) || name.starts_with("volume{"))
				},
			}
		},
		Prefix::UNC(_, name) | Prefix::VerbatimUNC(_, name) => name.eq_ignore_ascii_case("pipe"),
		Prefix::VerbatimDisk(_) | Prefix::Disk(_) => false,
	}
}

/// Always false on platforms without Windows device paths.
#[cfg(not(windows))]
pub const fn is_windows_device(_path: &Path) -> bool {
	false
}

/// The real path of an existing host entry, without a Windows drive's
/// verbatim prefix, as host programs spell it.
pub fn canonical_host_path(path: &Path) -> io::Result<PathBuf> {
	let real = std::fs::canonicalize(path)?;
	#[cfg(windows)]
	if let Some(std::path::Component::Prefix(prefix)) = real.components().next()
		&& let std::path::Prefix::VerbatimDisk(drive) = prefix.kind()
	{
		let mut plain = PathBuf::from(format!("{}:\\", char::from(drive)));
		plain.extend(real.components().skip(2));
		return Ok(plain);
	}
	Ok(real)
}

/// Key for a host change: resolve the nearest existing parent, never the
/// leaf, and normalize doubled separators and `.` in any missing suffix.
///
/// Resolve afresh: a symlinked directory may have been replaced since the
/// previous touch.
pub fn change_path(path: &Path) -> PathBuf {
	for dir in path.ancestors().skip(1) {
		let existing = if dir.as_os_str().is_empty() {
			Path::new(".")
		} else {
			dir
		};
		if let Ok(mut real) = canonical_host_path(existing) {
			real.extend(path.strip_prefix(dir).expect("ancestor").components());
			return real;
		}
	}
	path.components().collect()
}

/// Open a regular file for snapshotting. A symlink or FIFO can replace it
/// between stat and open; don't follow or wait for the replacement.
fn open_regular(path: &Path) -> Option<std::fs::File> {
	let mut options = std::fs::OpenOptions::new();
	options.read(true);
	#[cfg(unix)]
	{
		use std::os::unix::fs::OpenOptionsExt;
		options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
	}
	#[cfg(windows)]
	{
		use std::os::windows::fs::OpenOptionsExt;
		options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
	}
	let file = options.open(path).ok()?;
	file.metadata().ok()?.is_file().then_some(file)
}

/// What a path names at one moment.
#[derive(PartialEq, Eq)]
enum State {
	Absent,
	Text(Vec<u8>),
	Directory,
	/// Anything that is not compared: binary or oversized content, a symlink,
	/// a special file, a path that cannot be read.
	Opaque,
}

impl State {
	/// The state of `path`, reading at most `budget` bytes plus an EOF probe.
	fn of(path: &Path, budget: usize) -> Self {
		let limit = MAX_FILE_BYTES.min(budget);
		let meta = match std::fs::symlink_metadata(path) {
			Ok(meta) => meta,
			Err(err) if err.kind() == io::ErrorKind::NotFound => return Self::Absent,
			Err(_) => return Self::Opaque,
		};
		if meta.is_dir() {
			return Self::Directory;
		}
		if !meta.is_file() || meta.len() > limit as u64 {
			return Self::Opaque;
		}
		let Some(mut file) = open_regular(path) else {
			return Self::Opaque;
		};
		let sniff = BINARY_SNIFF_BYTES.min(limit + 1);
		let mut bytes = Vec::with_capacity(sniff.min(meta.len() as usize));
		if file
			.by_ref()
			.take(sniff as u64)
			.read_to_end(&mut bytes)
			.is_err()
			|| bytes.len() > limit
			|| bytes.contains(&0)
		{
			return Self::Opaque;
		}
		let validated = match str::from_utf8(&bytes) {
			Ok(_) if bytes.len() < sniff => return Self::Text(bytes),
			Ok(_) => bytes.len(),
			// The sniff can end inside a codepoint.
			Err(err) if bytes.len() == sniff && err.error_len().is_none() => err.valid_up_to(),
			Err(_) => return Self::Opaque,
		};
		bytes.reserve_exact((meta.len() as usize).saturating_sub(sniff));
		if file
			.take((limit + 1 - sniff) as u64)
			.read_to_end(&mut bytes)
			.is_err()
			|| bytes.len() > limit
			|| bytes[sniff..].contains(&0)
			|| str::from_utf8(&bytes[validated..]).is_err()
		{
			return Self::Opaque;
		}
		Self::Text(bytes)
	}

	/// An unreported later write must not be attributed to a splice. Compare
	/// against its known text in chunks, without allocating a second image.
	fn matches_disk(&self, path: &Path) -> bool {
		let meta = match std::fs::symlink_metadata(path) {
			Ok(meta) => meta,
			Err(err) => return matches!(self, Self::Absent) && err.kind() == io::ErrorKind::NotFound,
		};
		let Self::Text(expected) = self else {
			return false;
		};
		if !meta.is_file() || meta.len() != expected.len() as u64 {
			return false;
		}
		let Some(mut file) = open_regular(path) else {
			return false;
		};
		let mut buf = [0; BINARY_SNIFF_BYTES];
		for chunk in expected.chunks(buf.len()) {
			let buf = &mut buf[..chunk.len()];
			if file.read_exact(buf).is_err() || buf != chunk {
				return false;
			}
		}
		matches!(file.read(&mut buf[..1]), Ok(0))
	}

	const fn size(&self) -> usize {
		match self {
			Self::Text(bytes) => bytes.len(),
			_ => 0,
		}
	}

	fn into_content(self) -> Option<Vec<u8>> {
		match self {
			Self::Text(bytes) => Some(bytes),
			Self::Absent | Self::Directory | Self::Opaque => None,
		}
	}
}

/// Stream eligible regular files, opening only eligible directories. Space
/// is proportional to depth, not the size of the directory being changed.
fn files_below(dir: &Path, sink: &dyn ChangeSink, mut visit: impl FnMut(PathBuf) -> bool) {
	let mut pending = Vec::new();
	let enter = |dir: &Path, pending: &mut Vec<std::fs::ReadDir>| {
		if sink.wants_directory(dir)
			&& let Ok(entries) = std::fs::read_dir(dir)
		{
			pending.push(entries);
		}
	};
	let open = |dir: &Path, pending: &mut Vec<std::fs::ReadDir>| {
		match sink.resolve_path(dir) {
			Some(p) if p == dir => enter(&p, pending),
			None => sink.public_subtrees(dir, &mut |work| {
				if let Some(p) = sink.resolve_path(work) {
					enter(&p, pending);
				}
			}),
			// A remembered directory was replaced by an alias: do not walk
			// through it and attribute a different tree's content to this one.
			Some(_) => {},
		}
	};
	open(dir, &mut pending);
	while let Some(entries) = pending.last_mut() {
		let Some(entry) = entries.next() else {
			pending.pop();
			continue;
		};
		let Ok(entry) = entry else {
			continue;
		};
		let Ok(kind) = entry.file_type() else {
			continue;
		};
		let path = entry.path();
		if kind.is_dir() {
			open(&path, &mut pending);
		} else if kind.is_file()
			&& sink.resolve_path(&path).is_some_and(|p| p == path)
			&& sink.wants(&path)
			&& !visit(path)
		{
			return;
		}
	}
}

struct Snapshot {
	path:         Arc<Path>,
	before:       State,
	/// A verified splice postimage; a pre-write touch forces a fresh disk read.
	after:        Option<State>,
	/// Hooks deduplicate pre-write touches and descriptors can stay open.
	/// A path exposed to either must keep observing disk until the next flush.
	disk_touched: bool,
}

#[derive(Default)]
struct Touched {
	/// Every remembered path with what it held, in the order first touched.
	paths:  Vec<Snapshot>,
	seen:   BTreeMap<Arc<Path>, usize>,
	bytes:  usize,
	cached: usize,
}

impl Touched {
	fn insert(&mut self, path: &Path, before: State, after: Option<State>, disk_touched: bool) {
		let path: Arc<Path> = path.into();
		self.seen.insert(Arc::clone(&path), self.paths.len());
		self.bytes += before.size() + after.as_ref().map_or(0, State::size);
		self.cached += usize::from(after.is_some());
		self
			.paths
			.push(Snapshot { path, before, after, disk_touched });
	}

	/// Invalidate even absent children: walking a directory won't find them.
	fn invalidate(&mut self, path: &Path) {
		if self.cached == 0 {
			return;
		}
		for (candidate, &i) in self
			.seen
			.range::<Path, _>((Bound::Included(path), Bound::Unbounded))
		{
			if !candidate.starts_with(path) {
				break;
			}
			let snapshot = &mut self.paths[i];
			snapshot.disk_touched = true;
			if let Some(after) = snapshot.after.take() {
				self.bytes -= after.size();
				self.cached -= 1;
			}
		}
	}

	/// A directory first touched while absent accounts for its entire final
	/// tree at flush. Do not mask a creation with a child's mid-scope state.
	fn below_absent_touch(&self, path: &Path) -> bool {
		path.ancestors().skip(1).any(|p| {
			self.seen.get(p).is_some_and(|&i| {
				let s = &self.paths[i];
				s.disk_touched && matches!(s.before, State::Absent)
			})
		})
	}

	/// Remember a new disk baseline; return whether to descend into this path.
	fn remember(&mut self, path: &Path) -> bool {
		if self.paths.len() == MAX_SCOPE_FILES {
			return false;
		}
		if self.seen.contains_key(path) || self.below_absent_touch(path) {
			// Walking again would capture the scope's own new children as
			// baselines. Cached descendants were already invalidated.
			return false;
		}
		let before = State::of(path, MAX_SCOPE_BYTES - self.bytes);
		let directory = matches!(before, State::Directory);
		self.insert(path, before, None, true);
		directory
	}

	fn splice(&mut self, path: &Path, splice: TouchSplice<'_>, sink: &dyn ChangeSink) {
		let Some(resolved) = sink.resolve_path(path) else {
			return;
		};
		let path = resolved.as_path();
		if !sink.wants(path) {
			return;
		}
		let existing = self.seen.get(path).copied();
		if let Some(i) = existing {
			let snapshot = &mut self.paths[i];
			if snapshot.disk_touched || matches!(snapshot.before, State::Opaque | State::Directory) {
				// A genuine pre-write baseline already covers this path.
				// A stale frame must not erase it or override the final disk read.
				return;
			}
			if let Some(after) = snapshot.after.take() {
				self.bytes -= after.size();
				self.cached -= 1;
			}
		} else if self.paths.len() == MAX_SCOPE_FILES || self.below_absent_touch(path) {
			return;
		}
		let disk_touched = existing.map_or_else(
			|| {
				path.ancestors().skip(1).any(|p| {
					self
						.seen
						.get(p)
						.is_some_and(|&i| self.paths[i].disk_touched)
				})
			},
			|i| self.paths[i].disk_touched,
		);
		let states =
			splice.snapshot(path, MAX_SCOPE_BYTES - self.bytes, existing.is_none(), !disk_touched);
		match (existing, states) {
			(None, Some((before, after))) => self.insert(path, before, after, disk_touched),
			(None, None) => self.insert(path, State::Opaque, None, disk_touched),
			(Some(i), Some((_, Some(after)))) => {
				self.bytes += after.size();
				self.cached += 1;
				self.paths[i].after = Some(after);
			},
			(Some(_), Some((_, None))) => {},
			(Some(i), None) => {
				// Don't let a later disk read attribute an unverifiable change.
				let before = &mut self.paths[i].before;
				self.bytes -= before.size();
				*before = State::Opaque;
			},
		}
	}
}

/// The host files one unit of work is about to change; reports the ones that
/// did change to its sink when dropped.
pub(crate) struct ChangeScope {
	sink:    Arc<dyn ChangeSink>,
	touched: Mutex<Touched>,
}

impl ChangeScope {
	pub(crate) fn new(sink: Arc<dyn ChangeSink>) -> Self {
		Self { sink, touched: Mutex::default() }
	}

	/// Remembers what host `path` holds before it changes; for a directory,
	/// what every file below it holds (it is about to be removed or renamed).
	pub(crate) fn touch(&self, path: &Path) {
		self.touch_path(path, false);
	}

	fn touch_path(&self, requested: &Path, filtered: bool) -> TouchDisposition {
		if is_windows_device(requested) {
			return TouchDisposition::Handled;
		}
		let Some(resolved) = self.sink.resolve_path(requested) else {
			self
				.sink
				.public_subtrees(requested, &mut |work| self.touch(work));
			return TouchDisposition::Handled;
		};
		let path = resolved.as_path();
		let entry = std::fs::symlink_metadata(path);
		if !self.accepts(path, &entry) {
			// Only a declined ordinary leaf can speak for siblings. Don't
			// cache an alias spelling, a directory operation or a missing
			// parent (change_path can resolve just the nearest ancestor).
			if filtered
				&& requested.as_os_str() == path.as_os_str()
				&& path.file_name().is_some_and(|name| {
					path
						.as_os_str()
						.as_encoded_bytes()
						.ends_with(name.as_encoded_bytes())
				})
				&& match &entry {
					Ok(meta) => meta.is_file(),
					Err(err) => err.kind() == io::ErrorKind::NotFound,
				}
				&& let Some(parent) = path.parent()
				&& canonical_host_path(parent).is_ok_and(|real| real.as_os_str() == parent.as_os_str())
				&& (entry.is_ok() || std::fs::metadata(parent).is_ok_and(|m| m.is_dir()))
				&& self.sink.skip_touch_parent(parent)
			{
				return TouchDisposition::SkipParent;
			}
			return TouchDisposition::Handled;
		}
		let mut touched = self.touched.lock();
		touched.invalidate(path);
		if touched.remember(path) && touched.paths.len() < MAX_SCOPE_FILES {
			files_below(path, &*self.sink, |file| {
				touched.remember(&file);
				touched.paths.len() < MAX_SCOPE_FILES
			});
		}
		TouchDisposition::Handled
	}

	fn accepts(&self, path: &Path, entry: &io::Result<std::fs::Metadata>) -> bool {
		if entry.as_ref().is_ok_and(|m| m.is_dir()) {
			self.sink.wants_directory(path)
		} else {
			self.sink.wants(path)
		}
	}
}

impl Drop for ChangeScope {
	fn drop(&mut self) {
		self.flush();
	}
}

impl ChangeScope {
	/// Recheck the key after disk I/O, immediately before sending content.
	fn report(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
		if self.sink.resolve_path(&path).is_some_and(|p| p == path)
			&& self.accepts(&path, &std::fs::symlink_metadata(&path))
		{
			self.sink.changed(path, before, after);
		}
	}

	/// Reports every path touched so far that changed, and forgets them; the
	/// lock is released before any disk I/O so concurrent touches never stall.
	pub(crate) fn flush(&self) {
		let Touched { paths, seen, .. } = std::mem::take(&mut *self.touched.lock());
		let mut slots = MAX_SCOPE_FILES - paths.len();
		// Cap the retained postimages as well as the pre-write baselines.
		let mut bytes = MAX_SCOPE_BYTES;
		for Snapshot { path, before, after, .. } in paths {
			if matches!(before, State::Opaque | State::Directory)
				|| self
					.sink
					.resolve_path(&path)
					.is_none_or(|p| p != path.as_ref())
				|| !self.accepts(&path, &std::fs::symlink_metadata(&path))
			{
				continue;
			}
			let after = match after {
				Some(after) if after.size() <= bytes && after.matches_disk(&path) => after,
				Some(_) => continue,
				None => State::of(&path, bytes),
			};
			match (before, after) {
				(_, State::Opaque) => {},
				// A directory renamed or copied into place: its files are new.
				(State::Absent, State::Directory) => {
					if slots > 0 {
						files_below(&path, &*self.sink, |file| {
							if !seen.contains_key(file.as_path()) {
								slots -= 1;
								if let State::Text(after) = State::of(&file, bytes) {
									bytes -= after.len();
									self.report(file, None, Some(after));
								}
							}
							slots > 0
						});
					}
				},
				(before, after) if before == after => {},
				(before, after) => {
					bytes -= after.size();
					self.report(path.to_path_buf(), before.into_content(), after.into_content());
				},
			}
		}
	}
}

/// Reports what became of one host path once it and its clones are dropped;
/// see [`crate::Fs::changing`].
#[derive(Clone)]
pub struct ChangeGuard {
	_scope: Arc<ChangeScope>,
}

/// A live handle to a [`ChangeScope`] for external tracers (such as Linux
/// `seccomp_unotify`) that record paths before a child process writes them
/// and flush the scope when the child exits.
#[derive(Clone)]
pub struct ChangeCollector {
	scope: Arc<ChangeScope>,
}

impl ChangeCollector {
	/// Records what host `path` holds before it changes (or every regular
	/// file below it if `path` is a directory), gated by the sink.
	pub fn touch(&self, path: &Path) {
		self.scope.touch(path);
	}

	/// Compares every baseline to its verified postimage or disk, reports the
	/// ones that changed to the sink, and clears the touched set so later
	/// touches start fresh (and dropping this collector does not duplicate).
	pub fn flush(&self) {
		self.scope.flush();
	}
}

/// One committed edit. Common lengths are bytes, not UTF-8 boundaries. On
/// creation or deletion the present side holds the entire file.
#[derive(Clone, Copy)]
pub struct TouchSplice<'a> {
	/// Shared leading bytes.
	pub prefix: usize,
	/// Shared trailing bytes, nonoverlapping with the prefix.
	pub suffix: usize,
	/// Replaced middle bytes; `None` if the old file was absent.
	pub old:    Option<&'a [u8]>,
	/// Replacement middle bytes; `None` if the new file is absent.
	pub new:    Option<&'a [u8]>,
}

impl TouchSplice<'_> {
	const fn valid_shape(self) -> bool {
		match (self.old, self.new) {
			(None, None) => false,
			(Some(_), Some(_)) => true,
			_ => self.prefix == 0 && self.suffix == 0,
		}
	}

	fn lengths(self) -> Option<(usize, usize)> {
		let common = self.prefix.checked_add(self.suffix)?;
		let old = common.checked_add(self.old.map_or(0, <[u8]>::len))?;
		let new = common.checked_add(self.new.map_or(0, <[u8]>::len))?;
		(old.max(new) <= MAX_FILE_BYTES).then_some((old, new))
	}

	/// If this isn't the first touch, still verify the old side but don't
	/// materialize it: the scope already holds the original baseline.
	fn snapshot(
		self,
		path: &Path,
		budget: usize,
		first: bool,
		cache: bool,
	) -> Option<(State, Option<State>)> {
		let (old_len, new_len) = self.lengths()?;
		if usize::from(cache) * new_len + usize::from(first) * old_len > budget {
			return None;
		}
		let text = |bytes: &[u8]| !bytes.contains(&0) && str::from_utf8(bytes).is_ok();
		match (self.old, self.new) {
			(None, Some(new)) if text(new) => {
				Some((State::Absent, cache.then(|| State::Text(new.to_vec()))))
			},
			(Some(old), None) if text(old) => {
				let before = if first {
					State::Text(old.to_vec())
				} else {
					State::Absent
				};
				Some((before, cache.then_some(State::Absent)))
			},
			(Some(old), Some(new)) => {
				if old.contains(&0) || new.contains(&0) {
					return None;
				}
				let State::Text(after) = State::of(path, new_len) else {
					return None;
				};
				let end = self.prefix + new.len();
				if after.len() != new_len || &after[self.prefix..end] != new {
					return None;
				}
				let left = &after[..self.prefix];
				let right = &after[end..];
				let before = if first {
					let mut bytes = Vec::with_capacity(old_len);
					bytes.extend_from_slice(left);
					bytes.extend_from_slice(old);
					bytes.extend_from_slice(right);
					str::from_utf8(&bytes).ok()?;
					State::Text(bytes)
				} else {
					// Only the codepoints crossing the two joins need bytes from
					// the already validated postimage.
					let continuation = |pos: usize| after.get(pos).is_some_and(|b| b & 0xc0 == 0x80);
					let mut start = self.prefix;
					while continuation(start) {
						start -= 1;
					}
					let mut stop = end;
					while continuation(stop) {
						stop += 1;
					}
					let left = &left[start..];
					let right = &after[end..stop];
					if !valid_utf8_join(left, old, right) {
						return None;
					}
					State::Absent
				};
				Some((before, cache.then_some(State::Text(after))))
			},
			_ => None,
		}
	}
}

/// Validate UTF-8 spanning chunk boundaries without joining the chunks.
/// `left` and `right` are the partial codepoints on either end of `mid`.
fn valid_utf8_join(left: &[u8], mid: &[u8], right: &[u8]) -> bool {
	let mut partial = [0; 4];
	let mut n = left.len();
	partial[..n].copy_from_slice(left);
	for mut chunk in [mid, right] {
		while n != 0
			&& let Some((&byte, rest)) = chunk.split_first()
		{
			partial[n] = byte;
			n += 1;
			match str::from_utf8(&partial[..n]) {
				Ok(_) => n = 0,
				Err(err) if err.error_len().is_some() => return false,
				Err(_) => {},
			}
			chunk = rest;
		}
		if let Err(err) = str::from_utf8(chunk) {
			if err.error_len().is_some() {
				return false;
			}
			let tail = &chunk[err.valid_up_to()..];
			n = tail.len();
			partial[..n].copy_from_slice(tail);
		}
	}
	n == 0
}

struct RegisteredTouch {
	collector: ChangeCollector,
	/// A closer waits for the current snapshot and prevents further ones.
	active:    Mutex<bool>,
}

static TOUCH_ROUTES: LazyLock<Mutex<HashMap<Arc<str>, Arc<RegisteredTouch>>>> =
	LazyLock::new(Mutex::default);

/// Registers an opaque touch route in this process. Dropping the guard
/// unregisters the route, waits for an in-flight snapshot, and flushes it.
pub struct TouchRoute {
	id:    Arc<str>,
	state: Arc<RegisteredTouch>,
}

impl TouchRoute {
	/// Hooks report to `collector` using `id`, which must not already be
	/// registered in this process.
	pub fn register(id: Arc<str>, collector: ChangeCollector) -> io::Result<Self> {
		if !(1..=64).contains(&id.len())
			|| !id
				.bytes()
				.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
		{
			return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid touch route id"));
		}
		match TOUCH_ROUTES.lock().entry(Arc::clone(&id)) {
			Entry::Occupied(_) => {
				Err(io::Error::new(io::ErrorKind::AlreadyExists, "touch route already registered"))
			},
			Entry::Vacant(slot) => {
				let state = Arc::new(RegisteredTouch { collector, active: Mutex::new(true) });
				slot.insert(Arc::clone(&state));
				Ok(Self { id, state })
			},
		}
	}

	/// The id used to register this route.
	pub fn id(&self) -> Arc<str> {
		Arc::clone(&self.id)
	}
}

impl Drop for TouchRoute {
	fn drop(&mut self) {
		TOUCH_ROUTES.lock().remove(&self.id);
		*self.state.active.lock() = false;
		self.state.collector.flush();
	}
}

fn with_route<T>(id: &str, send: impl FnOnce(&ChangeCollector) -> T) -> Option<T> {
	let route = TOUCH_ROUTES.lock().get(id).cloned()?;
	let active = route.active.lock();
	active.then(|| send(&route.collector))
}

/// Borrow a touch frame's host path: raw bytes on Unix, UTF-8 on Windows.
pub fn decode_touch_path(bytes: &[u8]) -> Option<&Path> {
	#[cfg(unix)]
	{
		use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
		Some(Path::new(OsStr::from_bytes(bytes)))
	}
	#[cfg(not(unix))]
	{
		Some(Path::new(str::from_utf8(bytes).ok()?))
	}
}

fn valid_path(path: &Path) -> bool {
	let bytes = path.as_os_str().as_encoded_bytes();
	path.is_absolute() && bytes.len() <= 65536 && !bytes.contains(&0)
}

/// Records an absolute host path before its writer resumes.
pub fn report_touch(id: &str, path: &Path) -> bool {
	valid_path(path) && with_route(id, |collector| collector.touch(path)).is_some()
}

/// Result of a pre-write touch whose writer opted into directory exclusions.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TouchDisposition {
	/// Invalid path or no active route; not a cacheable policy decision.
	Refused,
	/// Snapshot processing completed, including an ineligible individual file.
	Handled,
	/// The file was not captured and its entire immediate parent is excluded.
	SkipParent,
}

/// Like [`report_touch`], also return confirmed exclusions of whole parents.
pub fn report_filtered_touch(id: &str, path: &Path) -> TouchDisposition {
	if !valid_path(path) {
		return TouchDisposition::Refused;
	}
	with_route(id, |collector| collector.scope.touch_path(path, true))
		.unwrap_or(TouchDisposition::Refused)
}

/// Records a committed splice. A missing route or malformed path/splice is
/// rejected. An unverified or ineligible image is remembered as opaque.
pub fn report_splice(id: &str, path: &Path, splice: TouchSplice<'_>) -> bool {
	valid_path(path)
		&& splice.valid_shape()
		&& with_route(id, |collector| {
			collector
				.scope
				.touched
				.lock()
				.splice(path, splice, &*collector.scope.sink);
		})
		.is_some()
}

/// Decode a Changes body (not the frame header) and record it on `id`.
///
/// Validate the entire batch before attribution, without allocating an index
/// or copying raw paths or mids. Close and flush cannot split a batch.
pub fn report_touch_changes(id: &str, records: &[u8]) -> bool {
	const MAX_FRAME: usize = 16 << 20;
	if id.len() > 64 || records.is_empty() || records.len() > MAX_FRAME - 3 - id.len() {
		return false;
	}
	let mut rest = records;
	while !rest.is_empty() {
		if next_record(&mut rest).is_none() {
			return false;
		}
	}
	with_route(id, |collector| {
		let mut touched = collector.scope.touched.lock();
		let mut rest = records;
		while !rest.is_empty() {
			let (path, splice) = next_record(&mut rest).expect("validated Changes body");
			touched.splice(path, splice, &*collector.scope.sink);
		}
	})
	.is_some()
}

fn next_record<'a>(input: &mut &'a [u8]) -> Option<(&'a Path, TouchSplice<'a>)> {
	let (&flags, rest) = input.split_first()?;
	if flags > 2 {
		return None;
	}
	let (header, mut bytes) = rest.split_first_chunk::<20>()?;
	let mut fields = header
		.as_chunks::<4>()
		.0
		.iter()
		.map(|&field| u32::from_le_bytes(field) as usize);
	let path_len = fields.next()?;
	let prefix = fields.next()?;
	let suffix = fields.next()?;
	let old_len = fields.next()?;
	let new_len = fields.next()?;
	if (flags == 1 && old_len != 0) || (flags == 2 && new_len != 0) {
		return None;
	}
	let path = decode_touch_path(bytes.split_off(..path_len)?)?;
	if !valid_path(path) {
		return None;
	}
	let old = bytes.split_off(..old_len)?;
	let new = bytes.split_off(..new_len)?;
	let splice = TouchSplice {
		prefix,
		suffix,
		old: (flags != 1).then_some(old),
		new: (flags != 2).then_some(new),
	};
	if !splice.valid_shape() || splice.lengths().is_none() {
		return None;
	}
	*input = bytes;
	Some((path, splice))
}

/// Change reporting of a facade view: the installed sink, and the scope that
/// remembers what the view is about to change.
#[derive(Clone, Default)]
pub(crate) struct Changes {
	sink:  Option<Arc<dyn ChangeSink>>,
	scope: Option<Arc<ChangeScope>>,
}

impl fmt::Debug for Changes {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.debug_struct("Changes")
			.field("sink", &self.sink.is_some())
			.field("scope", &self.scope.is_some())
			.finish()
	}
}

impl Changes {
	/// Whether a sink is installed.
	pub(crate) fn has_sink(&self) -> bool {
		self.sink.is_some()
	}

	/// A collector over a fresh scope; nothing without a sink.
	pub(crate) fn collector(&self) -> Option<ChangeCollector> {
		self
			.sink
			.as_ref()
			.map(|sink| ChangeCollector { scope: Arc::new(ChangeScope::new(Arc::clone(sink))) })
	}

	/// Reports to `sink`, with no scope begun.
	pub(crate) fn to(sink: Arc<dyn ChangeSink>) -> Self {
		Self { sink: Some(sink), scope: None }
	}

	/// The same sink with a fresh scope; nothing without a sink.
	pub(crate) fn begin(&self) -> Self {
		Self {
			sink:  self.sink.clone(),
			scope: self
				.sink
				.as_ref()
				.map(|sink| Arc::new(ChangeScope::new(Arc::clone(sink)))),
		}
	}

	/// Tells the sink about `access` ([`ChangeSink::accessed`]); nothing
	/// without a sink.
	pub(crate) fn accessed(&self, access: FileAccess, path: Option<&Path>) {
		if let Some(sink) = &self.sink {
			sink.accessed(access, path);
		}
	}

	/// See [`ChangeScope::touch`]; nothing without a scope. The sink hears
	/// of the write either way.
	pub(crate) fn touch(&self, path: &Path) {
		self.accessed(FileAccess::Write, Some(path));
		if let Some(scope) = &self.scope {
			scope.touch(path);
		}
	}

	/// A scope of its own that has touched host `path`; `None` without a sink
	/// or when the sink refuses the path.
	pub(crate) fn guard(&self, path: &Path) -> Option<ChangeGuard> {
		let sink = self.sink.as_ref()?;
		sink.accessed(FileAccess::Write, Some(path));
		let scope = ChangeScope::new(Arc::clone(sink));
		scope.touch(path);
		let remembered = !scope.touched.lock().paths.is_empty();
		remembered.then(|| ChangeGuard { _scope: Arc::new(scope) })
	}
}
