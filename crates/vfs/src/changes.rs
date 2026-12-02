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
//! content in one scope.

use std::{
	collections::{HashMap, HashSet, hash_map::Entry},
	fmt, io,
	path::{Path, PathBuf},
	sync::{Arc, LazyLock},
};

use parking_lot::Mutex;

/// Largest file a scope compares.
const MAX_FILE_BYTES: u64 = 4 << 20;
/// Most paths one scope remembers.
const MAX_SCOPE_FILES: usize = 1024;
/// Most bytes of earlier content one scope holds.
const MAX_SCOPE_BYTES: usize = 32 << 20;
/// Leading bytes searched for a NUL, which marks a file as binary.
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
	/// Whether changes of host `path` are wanted. A refused path is never
	/// read. Usually called before the path changes, possibly more than once;
	/// an externally supplied snapshot is filtered at flush instead.
	fn wants(&self, path: &Path) -> bool;

	/// `path` held `before` when its scope first touched it and holds `after`
	/// now that the scope has ended; `None` where there was no file.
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
	/// The state of `path`, reading at most `budget` bytes of content.
	fn of(path: &Path, budget: u64) -> Self {
		let meta = match std::fs::symlink_metadata(path) {
			Ok(meta) => meta,
			Err(err) if err.kind() == io::ErrorKind::NotFound => return Self::Absent,
			Err(_) => return Self::Opaque,
		};
		if meta.is_dir() {
			return Self::Directory;
		}
		if !meta.is_file() || meta.len() > MAX_FILE_BYTES.min(budget) {
			return Self::Opaque;
		}
		match std::fs::read(path) {
			Ok(bytes) if Self::is_text(&bytes) => Self::Text(bytes),
			_ => Self::Opaque,
		}
	}

	fn is_text(bytes: &[u8]) -> bool {
		!bytes[..bytes.len().min(BINARY_SNIFF_BYTES)].contains(&0)
	}

	fn into_content(self) -> Option<Vec<u8>> {
		match self {
			Self::Text(bytes) => Some(bytes),
			Self::Absent | Self::Directory | Self::Opaque => None,
		}
	}
}

/// Regular files below `dir`, at most `limit` of them; symlinks are not
/// followed and unreadable directories are skipped.
fn files_below(dir: &Path, limit: usize) -> Vec<PathBuf> {
	let mut files = Vec::new();
	let mut pending = vec![dir.to_path_buf()];
	while let Some(dir) = pending.pop() {
		let Ok(entries) = std::fs::read_dir(&dir) else {
			continue;
		};
		for entry in entries.flatten() {
			let Ok(kind) = entry.file_type() else {
				continue;
			};
			if kind.is_dir() {
				pending.push(entry.path());
			} else if kind.is_file() {
				if files.len() == limit {
					return files;
				}
				files.push(entry.path());
			}
		}
	}
	files
}

struct Snapshot {
	path:           PathBuf,
	before:         State,
	/// Preimages sent while the mount is frozen cannot consult the sink yet.
	deferred_wants: bool,
}

#[derive(Default)]
struct Touched {
	/// Every remembered path with what it held, in the order first touched.
	paths: Vec<Snapshot>,
	seen:  HashSet<PathBuf>,
	/// Bytes of content held in `paths`.
	bytes: usize,
}

impl Touched {
	/// Remembers what `path` holds unless it is already remembered, refused
	/// by `sink`, or past the scope's limits. Returns what it holds.
	fn remember(&mut self, path: &Path, sink: &dyn ChangeSink) -> Option<&State> {
		if !self.has_room_for(path) || !sink.wants(path) {
			return None;
		}
		let before = State::of(path, self.remaining_bytes() as u64);
		Some(self.insert(path, before, false))
	}

	fn remember_preimage(&mut self, path: &Path, content: Option<&[u8]>) {
		if !self.has_room_for(path) {
			return;
		}
		let before = match content {
			None => State::Absent,
			Some(bytes)
				if bytes.len() <= self.remaining_bytes().min(MAX_FILE_BYTES as usize)
					&& State::is_text(bytes) =>
			{
				State::Text(bytes.to_vec())
			},
			// Still remember the first touch, so a later one cannot replace it.
			Some(_) => State::Opaque,
		};
		self.insert(path, before, true);
	}

	fn has_room_for(&self, path: &Path) -> bool {
		self.paths.len() < MAX_SCOPE_FILES && !self.seen.contains(path)
	}

	fn remaining_bytes(&self) -> usize {
		MAX_SCOPE_BYTES - self.bytes
	}

	fn insert(&mut self, path: &Path, before: State, deferred_wants: bool) -> &State {
		if let State::Text(bytes) = &before {
			self.bytes += bytes.len();
		}
		self.seen.insert(path.to_path_buf());
		&self
			.paths
			.push_mut(Snapshot { path: path.to_path_buf(), before, deferred_wants })
			.before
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
		let mut touched = self.touched.lock();
		if !matches!(touched.remember(path, &*self.sink), Some(State::Directory)) {
			return;
		}
		for file in files_below(path, MAX_SCOPE_FILES) {
			touched.remember(&file, &*self.sink);
		}
	}
}

impl Drop for ChangeScope {
	fn drop(&mut self) {
		self.flush();
	}
}

impl ChangeScope {
	/// Reports every path touched so far that changed, and forgets them; the
	/// lock is released before any disk I/O so concurrent touches never stall.
	pub(crate) fn flush(&self) {
		let Touched { paths, seen, .. } = std::mem::take(&mut *self.touched.lock());
		for Snapshot { path, before, deferred_wants } in paths {
			if matches!(before, State::Opaque | State::Directory)
				|| (deferred_wants && !self.sink.wants(&path))
			{
				continue;
			}
			match (before, State::of(&path, MAX_FILE_BYTES)) {
				(_, State::Opaque) => {},
				// A directory renamed or copied into place: its files are new.
				(State::Absent, State::Directory) => {
					for file in files_below(&path, MAX_SCOPE_FILES) {
						if seen.contains(&file) || !self.sink.wants(&file) {
							continue;
						}
						if let State::Text(after) = State::of(&file, MAX_FILE_BYTES) {
							self.sink.changed(file, None, Some(after));
						}
					}
				},
				(before, after) if before == after => {},
				(before, after) => self
					.sink
					.changed(path, before.into_content(), after.into_content()),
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

	/// Records a supplied snapshot without consulting disk or the sink. Pull
	/// clients can send these while holding the mount freeze lock.
	fn touch_preimage(&self, path: &Path, content: Option<&[u8]>) {
		self.scope.touched.lock().remember_preimage(path, content);
	}

	/// Compares every path touched so far against disk, reports the ones
	/// that changed to the sink, and clears the touched set so later
	/// touches start fresh (and dropping this collector does not duplicate).
	pub fn flush(&self) {
		self.scope.flush();
	}
}

/// What a touch reports about the path before the writer changes it.
pub enum TouchBefore<'a> {
	/// Snapshot the path on disk before acknowledging the touch.
	Disk,
	/// Use the writer's snapshot; `None` means it was absent.
	Preimage(Option<&'a [u8]>),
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
		if id.is_empty() {
			return Err(io::Error::new(io::ErrorKind::InvalidInput, "empty touch route"));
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

/// Records an absolute host path on the named route before returning `true`.
/// Returns `false` for an invalid path or a route no longer registered.
pub fn report_touch(id: &str, path: &Path, before: TouchBefore<'_>) -> bool {
	if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
		return false;
	}
	let Some(route) = TOUCH_ROUTES.lock().get(id).cloned() else {
		return false;
	};
	let active = route.active.lock();
	if !*active {
		return false;
	}
	match before {
		TouchBefore::Disk => route.collector.touch(path),
		TouchBefore::Preimage(content) => route.collector.touch_preimage(path, content),
	}
	true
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
