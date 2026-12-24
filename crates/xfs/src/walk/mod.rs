//! The parallel directory walker every search traverses with: gitignore-aware,
//! listing-cache-backed, and reading only through [`crate::fs`].
//!
//! It keeps pi's traversal contract (hidden-file, `.git`, and `node_modules`
//! pruning; [`crate::ignore`] semantics; path-ordered collection) while
//! minimising syscalls per directory and spreading directories over async
//! tasks:
//!
//! - [`walk`] visits entries in no particular order on tasks of the current
//!   tokio runtime, a fixed pool of [`Options::workers`] spawned once per walk;
//!   each directory's output arrives as one batch of a stream, so a slow
//!   consumer pauses the walk and dropping the stream cancels it.
//! - [`collect`] gathers the entries a filter keeps, optionally in byte order
//!   of their paths (each worker sorts its directory's share of the order;
//!   collection only concatenates). Dropping its future cancels the walk.
//! - [`ordered`] streams that path-ordered collection while the walk runs: each
//!   entry as soon as every directory sorting before it is listed.
//! - [`Tree`] is the serial, ordered traversal, driven one event at a time by
//!   the caller, for tools whose output order and pruning decisions are
//!   sequential (`find`, workspace listing).
//!
//! Directories open relative to their parent's handle, ignore files are read
//! only when a listing contains them, unchanged directories are served from
//! the process-wide listing cache ([`cache`]), and consumers open files
//! relative to the directory handle streamed with each [`Batch`]. Entry paths
//! are carved from pooled arenas, so steady-state walking allocates a few
//! objects per directory, not per entry.
//!
//! ```ignore
//! let mut walk = walk::walk(&fs, root, &opts, |_, entry, out: &mut Vec<usize>| {
//!     if entry.file_type == FileType::File { out.push(1) }
//!     walk::Action::Continue
//! }).await?;
//! let mut files = 0;
//! while let Some(batch) = walk.next().await {
//!     files += batch.items.len();
//! }
//! ```

pub(crate) mod arena;
mod cache;
mod parallel;
pub mod tree;

use std::{
	borrow::Cow,
	ffi::OsString,
	fmt, io,
	path::{Path, PathBuf},
	pin::Pin,
	sync::{
		Arc, LazyLock,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	task::{Context, Poll},
};

use futures::Stream;
use parking_lot::Mutex;
use tokio::sync::mpsc;
pub use tree::{Event, Follow, Order, Tree, TreeEntry, TreeOptions};

pub(crate) use self::parallel::Sink;
use self::{arena::Arena, parallel::Stored};
use crate::fs::{Detail, Dir, FileType, Fs, Session};

/// A caller's handle on one walk's stop flag ([`Options::stop`]).
///
/// Setting it ends the walk at its next directory or record, ahead of the
/// prune and ignore filters, with no scheduler turn in between: a task abort
/// reaches a walk only when a worker next polls it. One flag per walk; the
/// serial [`Tree`] does not read it.
#[derive(Clone, Debug, Default)]
pub struct Stop(Arc<AtomicBool>);

impl Stop {
	/// A flag that is not set.
	#[must_use]
	pub fn new() -> Self {
		Self::default()
	}

	/// Ends the walk holding this flag at its next directory or record.
	pub fn stop(&self) {
		self.0.store(true, Ordering::Relaxed);
	}

	/// Whether the walk has ended, whether through this flag or on its own.
	#[must_use]
	pub fn stopped(&self) -> bool {
		self.0.load(Ordering::Relaxed)
	}

	/// Ends the walk when the returned guard is dropped. Kept in the frame
	/// that owns the walk, this makes dropping that frame stop the walk
	/// there and then.
	#[must_use]
	pub const fn on_drop(self) -> StopOnDrop {
		StopOnDrop(self)
	}

	/// Runs `fut` with this flag as the scope stop of every parallel walk
	/// and search started while it is polled, alongside each walk's own
	/// flag. Walks only read it: one walk ending does not set it for the
	/// others.
	///
	/// For a runtime that hosts walks it may need to cancel: walkers yield
	/// only once per coop budget of directories and block their worker for
	/// as long as a slow device takes to list one, so an aborted task can
	/// wait long for a worker to poll and drop it. Setting this flag from
	/// outside that runtime ends the walks at their next directory or file.
	pub async fn scope<F: Future>(self, fut: F) -> F::Output {
		SCOPE_STOP.scope(self, fut).await
	}

	/// The scope stop of the task polling the caller, if any.
	pub(crate) fn scoped() -> Option<Self> {
		SCOPE_STOP.try_with(Clone::clone).ok()
	}
}

tokio::task_local! {
	/// See [`Stop::scope`].
	static SCOPE_STOP: Stop;
}

/// Two handles are the same flag, not two flags that happen to agree.
impl PartialEq for Stop {
	fn eq(&self, other: &Self) -> bool {
		Arc::ptr_eq(&self.0, &other.0)
	}
}

impl Eq for Stop {}

/// The guard [`Stop::on_drop`] returns.
#[derive(Debug)]
pub struct StopOnDrop(Stop);

impl Drop for StopOnDrop {
	fn drop(&mut self) {
		self.0.stop();
	}
}

/// Traversal options shared by [`walk`] and [`collect`]. The default walks
/// everything except hidden entries, honouring no ignore files.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Options {
	/// Include dot-prefixed entries.
	pub hidden:              bool,
	/// Honour `.ignore`, `.gitignore`, `.git/info/exclude`, and git's global
	/// excludes ([`crate::ignore`]).
	pub gitignore:           bool,
	/// One more ignore file read in every directory and in the root's
	/// ancestors up to the filesystem root (`fd`'s `.fdignore`): it beats
	/// the files of [`Self::gitignore`] and applies with or without them.
	pub ignore_file:         Option<&'static str>,
	/// Read no ignore files above the root (`fd --no-ignore-parent`).
	pub skip_parent_ignores: bool,
	/// Prune entries named `.git`.
	pub skip_git:            bool,
	/// Prune entries named `node_modules`.
	pub skip_node_modules:   bool,
	/// Report symlinks as their targets (type, size, mtime) and descend into
	/// linked directories. Dangling links, links to special files, and links
	/// to a directory enclosing them (which would loop) are left out. The
	/// root itself is always resolved through symlinks.
	pub follow_links:        bool,
	/// Listing metadata; [`Detail::Full`] is needed for sizes and mtimes.
	pub detail:              Detail,
	/// Deepest entry depth reported (root's children are depth 1); `None`
	/// is unlimited.
	pub max_depth:           Option<usize>,
	/// Do not descend into directories on another filesystem than the root
	/// (they are still reported).
	pub same_file_system:    bool,
	/// Directories listed at once; `None` (or 0) picks `PI_WALK_WORKERS` when
	/// set, else [`Fs::workers`].
	pub workers:             Option<usize>,
	/// Reuse unchanged directories' listings from earlier walks ([`cache`]).
	/// Only [`Detail::Minimal`] native walks without an
	/// [`Self::ignore_file`] consult it.
	pub cache:               bool,
	/// The flag this walk ends on, when the caller wants to hold a clone and
	/// end the walk from its own frame ([`Stop`]). The walk makes its own
	/// otherwise.
	pub stop:                Option<Stop>,
}

impl Options {
	/// Directories a walk of `fs` with these options lists at once:
	/// [`Self::workers`], else `PI_WALK_WORKERS` (0 = auto, 1 = serial), else
	/// [`Fs::workers`], capped by the machine's parallelism.
	pub fn parallelism(&self, fs: &Fs) -> usize {
		static ENV: LazyLock<Option<usize>> = LazyLock::new(|| {
			std::env::var("PI_WALK_WORKERS")
				.ok()
				.and_then(|value| value.trim().parse::<usize>().ok())
				.filter(|&workers| workers > 0)
		});
		static CPUS: LazyLock<usize> =
			LazyLock::new(|| std::thread::available_parallelism().map_or(1, std::num::NonZero::get));
		let workers = self
			.workers
			.filter(|&workers| workers > 0)
			.or(*ENV)
			.unwrap_or_else(|| fs.workers());
		workers.clamp(1, (*CPUS).max(1))
	}
}

/// Caps on how much of a tree a search inspects, shared by the walk's
/// concurrent visitors: once the next entry would pass `max_entries` entries
/// or `max_bytes` bytes, the budget is spent and the walk stops collecting
/// instead of growing without bound over a huge root.
#[derive(Debug)]
pub(crate) struct ScanBudget {
	max_entries: u64,
	max_bytes:   u64,
	entries:     AtomicU64,
	bytes:       AtomicU64,
	exceeded:    AtomicBool,
}

impl ScanBudget {
	/// A budget for the given caps; `None` when neither is set.
	pub(crate) fn new(max_entries: Option<u64>, max_bytes: Option<u64>) -> Option<Self> {
		(max_entries.is_some() || max_bytes.is_some()).then(|| Self {
			max_entries: max_entries.unwrap_or(u64::MAX),
			max_bytes:   max_bytes.unwrap_or(u64::MAX),
			entries:     AtomicU64::new(0),
			bytes:       AtomicU64::new(0),
			exceeded:    AtomicBool::new(false),
		})
	}

	/// Counts one entry of `size` bytes; `false` once it would cross a cap,
	/// and for every entry after that.
	pub(crate) fn admit(&self, size: u64) -> bool {
		if self.exceeded() {
			return false;
		}
		let entries = self.entries.fetch_add(1, Ordering::Relaxed);
		let bytes = self
			.bytes
			.fetch_add(size, Ordering::Relaxed)
			.saturating_add(size);
		if entries >= self.max_entries || bytes > self.max_bytes {
			self.exceeded.store(true, Ordering::Relaxed);
			return false;
		}
		true
	}

	/// A cap was crossed.
	pub(crate) fn exceeded(&self) -> bool {
		self.exceeded.load(Ordering::Relaxed)
	}

	/// The byte cap is set, so entries need their sizes ([`Detail::Full`]).
	pub(crate) const fn counts_bytes(&self) -> bool {
		self.max_bytes != u64::MAX
	}
}

/// One walked entry. Paths are relative to the walk root, `/`-separated raw
/// name bytes; borrowed entries are only valid during the callback.
#[derive(Clone, Copy, Debug)]
pub struct Entry<'a> {
	/// Walk-relative path.
	pub path:      &'a [u8],
	/// Entry kind (a followed symlink's target kind).
	pub file_type: FileType,
	/// 1 for the root's children.
	pub depth:     usize,
	/// Regular-file size, when known ([`Detail::Full`], Windows listings, or
	/// a followed link).
	pub size:      Option<u64>,
	/// Modification time in Unix nanoseconds, when known.
	pub mtime:     Option<i64>,
}

impl<'a> Entry<'a> {
	/// Final path component.
	pub fn name(&self) -> &'a [u8] {
		match memchr::memrchr(b'/', self.path) {
			Some(slash) => &self.path[slash + 1..],
			None => self.path,
		}
	}

	/// The path as text, with invalid UTF-8 replaced.
	pub fn path_lossy(&self) -> Cow<'a, str> {
		String::from_utf8_lossy(self.path)
	}

	/// The walk-relative path as a [`Path`] (`/`-separated).
	pub fn rel_path(&self) -> &'a Path {
		rel_path(self.path)
	}
}

/// How a visitor or filter steers the walk.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
	/// Keep the entry; directories are descended.
	Continue,
	/// Leave the entry out of a [`collect`] but still descend into it.
	Skip,
	/// Leave the entry out and do not descend into it.
	SkipDir,
	/// Keep the entry but do not descend into it (fd's `--prune`).
	Prune,
	/// End the walk as soon as in-flight directories finish.
	Stop,
}

/// A directory below the root that could not be opened or listed.
#[derive(Debug)]
pub struct DirError {
	/// Absolute path in the walked filesystem's spelling.
	pub path:  PathBuf,
	/// What failed.
	pub error: io::Error,
}

/// Why a walk ended without a result.
#[derive(Debug)]
pub enum WalkError {
	/// The root could not be opened as a directory.
	Root {
		/// The root as given.
		path:  PathBuf,
		/// What failed.
		error: io::Error,
	},
}

impl fmt::Display for WalkError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::Root { path, error } => write!(f, "{}: {error}", path.display()),
		}
	}
}

impl std::error::Error for WalkError {
	fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
		match self {
			Self::Root { error, .. } => Some(error),
		}
	}
}

/// The walking task, as seen by visitors and filters: path math only.
pub struct Worker<'w> {
	fs:   &'w Fs,
	root: &'w Path,
	abs:  &'w mut PathBuf,
}

impl Worker<'_> {
	/// Absolute path of `entry` (the entry being visited) in the walked
	/// filesystem's spelling; valid until the next call.
	pub fn abs(&mut self, entry: &Entry<'_>) -> &Path {
		self.abs_rel(entry.path)
	}

	/// Absolute path of the walk-relative `rel` in the walked filesystem's
	/// spelling; valid until the next call. Reuses the worker's buffer, so
	/// opening many files by path allocates nothing per file.
	pub(crate) fn abs_rel(&mut self, rel: &[u8]) -> &Path {
		join_into(self.fs, self.root, rel, self.abs);
		self.abs.as_path()
	}
}

/// One directory's outputs and the open directory they were listed from.
#[derive(Debug)]
pub struct Batch<T> {
	/// The listed directory, so consumers can open files relative to it
	/// (`session.open_file_at(dir, name)`); `None` when the listing came
	/// from the cache or the walk holds too many handles open already, in
	/// which case files open by path.
	pub dir:   Option<Arc<Dir>>,
	/// What the visitor pushed for the directory; never empty.
	pub items: Vec<T>,
}

/// Output batches fitting the channel of a [`walk`] per worker.
const BATCHES_PER_WORKER: usize = 4;

/// Starts a walk of `root`, visiting every entry below it that `opts` admits.
///
/// `visit` runs concurrently on walker tasks, in no particular order, and may
/// push outputs into the vector it is given. A directory's outputs are sent
/// as one non-empty [`Batch`] through a bounded channel: a consumer that stops
/// polling pauses the walk, and dropping the [`Walk`] cancels it. A
/// directory's [`Action::SkipDir`] or [`Action::Prune`] prunes it,
/// [`Action::Stop`] ends the walk; `Skip` and `Continue` are the same here.
/// Unreadable directories below the root are skipped and reported by
/// [`Walk::into_errors`].
///
/// # Errors
/// [`WalkError::Root`] when `root` cannot be opened as a directory.
pub async fn walk<T, V>(
	fs: &Fs,
	root: &Path,
	opts: &Options,
	visit: V,
) -> Result<Walk<T>, WalkError>
where
	T: Send + 'static,
	V: Fn(&mut Worker<'_>, &Entry<'_>, &mut Vec<T>) -> Action + Send + Sync + 'static,
{
	walk_sink(fs, root, opts, parallel::WalkSink::new(visit)).await
}

/// [`walk`] with a [`Sink`]: after a directory's entries are visited into the
/// sink's items, the same worker settles them ([`Sink::settle`], with its
/// session and per-worker state) and sends the output as the directory's
/// batch, so a search scans files on the walker's own workers. The root is
/// listed before this returns and settled by a worker. Everything else is as
/// for [`walk`].
///
/// # Errors
/// [`WalkError::Root`] when `root` cannot be opened as a directory.
pub(crate) async fn walk_sink<K: Sink>(
	fs: &Fs,
	root: &Path,
	opts: &Options,
	sink: K,
) -> Result<Walk<K::Out>, WalkError> {
	let (tx, rx) = mpsc::channel(opts.parallelism(fs) * BATCHES_PER_WORKER);
	let started =
		parallel::start(fs, root, opts, sink, false, default_cache(fs, opts), Some(tx)).await?;
	Ok(Walk { rx, halt: started.halt })
}

/// A running [`walk`]: per-directory output batches in no particular order.
/// Dropping it cancels the walk.
pub struct Walk<T> {
	rx:   mpsc::Receiver<Batch<T>>,
	halt: parallel::Halt,
}

impl<T> Stream for Walk<T> {
	type Item = Batch<T>;

	fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Batch<T>>> {
		let polled = self.rx.poll_recv(cx);
		if matches!(polled, Poll::Ready(None)) {
			self.halt.0.check_panic();
		}
		polled
	}
}

impl<T> Walk<T> {
	/// Directories below the root that could not be read; complete once the
	/// stream has ended.
	pub fn into_errors(self) -> Vec<DirError> {
		self.halt.0.take_errors()
	}
}

/// Entries kept by a [`collect`], owning their paths in shared arenas.
#[derive(Debug, Default)]
pub struct Collection {
	entries: Vec<Stored>,
	/// Owners of every `entries` path; never read directly.
	_arenas: Vec<Arena>,
	errors:  Vec<DirError>,
}

impl Collection {
	/// Number of kept entries.
	pub const fn len(&self) -> usize {
		self.entries.len()
	}

	/// Nothing was kept.
	pub const fn is_empty(&self) -> bool {
		self.len() == 0
	}

	/// The `index`th entry.
	pub fn get(&self, index: usize) -> Entry<'_> {
		let stored = &self.entries[index];
		Entry {
			// SAFETY: every stored path lives in one of `self._arenas`, which
			// are owned by `self` and never written below their used length.
			path:      unsafe { stored.path.get() },
			file_type: stored.file_type,
			depth:     stored.depth,
			size:      stored.size,
			mtime:     stored.mtime,
		}
	}

	/// Kept entries in collection order.
	pub fn iter(&self) -> impl ExactSizeIterator<Item = Entry<'_>> + '_ {
		(0..self.len()).map(|index| self.get(index))
	}

	/// Directories below the root that could not be read.
	pub fn errors(&self) -> &[DirError] {
		&self.errors
	}
}

/// Collects the entries below `root` that `filter` keeps.
///
/// The filter returns [`Action::Continue`] to keep an entry; `Prune` keeps a
/// directory without its subtree, `Skip` drops an entry, `SkipDir` drops a
/// directory with its subtree, `Stop` ends the walk keeping what was
/// collected. The filter runs concurrently on walker tasks and may rewrite a
/// kept entry's
/// `file_type`, `size`, and `mtime` (say, to describe a symlink's target);
/// descent still follows the listed type. With `sorted`, entries come back in
/// byte order of their paths; otherwise in no particular order. Dropping the
/// future cancels the walk.
///
/// # Errors
/// As for [`walk`].
pub async fn collect<F>(
	fs: &Fs,
	root: &Path,
	opts: &Options,
	sorted: bool,
	filter: F,
) -> Result<Collection, WalkError>
where
	F: Fn(&mut Worker<'_>, &mut Entry<'_>) -> Action + Send + Sync + 'static,
{
	collect_in(fs, root, opts, sorted, filter, default_cache(fs, opts)).await
}

/// [`collect`] in path order, streamed while the walk runs.
///
/// [`Ordered::next`] delivers each kept entry as soon as every directory
/// sorting before it has been listed, so output starts while the walk runs on
/// its workers and a slow subtree holds back only what sorts after it.
/// `filter` is as for [`collect`];
/// `Action::Stop` ends the walk, delivering what was kept before. Dropping
/// the [`Ordered`] cancels the walk.
///
/// # Errors
/// As for [`walk`].
pub async fn ordered<F>(
	fs: &Fs,
	root: &Path,
	opts: &Options,
	filter: F,
) -> Result<Ordered, WalkError>
where
	F: Fn(&mut Worker<'_>, &mut Entry<'_>) -> Action + Send + Sync + 'static,
{
	let sink = parallel::CollectSink::new(parallel::BoxedKeep(Box::new(filter)));
	let started = parallel::start(fs, root, opts, sink, true, default_cache(fs, opts), None).await?;
	Ok(Ordered(parallel::InOrder::new(started)))
}

/// A running [`ordered`] walk.
pub struct Ordered(parallel::InOrder<parallel::CollectSink<parallel::BoxedKeep>>);

impl Ordered {
	/// The next kept entry in path order; `None` once the walk is done.
	/// Cancel-safe: dropping the future loses no entry.
	pub async fn next(&mut self) -> Option<Entry<'_>> {
		let stored = self.0.next().await?;
		Some(Entry {
			// SAFETY: the path lives in a scratch arena of the walk, which
			// `self` keeps until it is dropped.
			path:      unsafe { stored.path.get() },
			file_type: stored.file_type,
			depth:     stored.depth,
			size:      stored.size,
			mtime:     stored.mtime,
		})
	}

	/// Waits until [`Self::next`] can deliver without waiting, so a consumer
	/// can bound how long its output sits unflushed while the walk works.
	/// Cancel-safe.
	pub async fn wait(&mut self) {
		self.0.wait().await;
	}

	/// Directories below the root that could not be read, once the walk has
	/// ended.
	pub async fn into_errors(self) -> Vec<DirError> {
		self.0.into_errors().await
	}
}

/// [`collect`] against an explicit listing cache.
async fn collect_in<F>(
	fs: &Fs,
	root: &Path,
	opts: &Options,
	sorted: bool,
	filter: F,
	cache: Option<&'static cache::Cache>,
) -> Result<Collection, WalkError>
where
	F: Fn(&mut Worker<'_>, &mut Entry<'_>) -> Action + Send + Sync + 'static,
{
	let sink = parallel::CollectSink::new(filter);
	let started = parallel::start(fs, root, opts, sink, sorted, cache, None).await?;
	started.finished().await;
	let out = started.into_outcome();
	Ok(Collection { entries: out.entries, _arenas: out.arenas, errors: out.errors })
}

/// The process-wide cache when `opts` asks for it and the walk can use it.
fn default_cache(fs: &Fs, opts: &Options) -> Option<&'static cache::Cache> {
	opts
		.cache
		.then(cache::global)
		.filter(|_| fs.is_native() && opts.ignore_file.is_none())
}

/// Whether `name` is pruned by the hidden, `.git`, and `node_modules` rules.
pub(crate) fn pruned(name: &[u8], hidden: bool, skip_git: bool, skip_node_modules: bool) -> bool {
	(!hidden && name.first() == Some(&b'.'))
		|| (skip_git && name == b".git")
		|| (skip_node_modules && name == b"node_modules")
}

/// A walk-relative path as a [`Path`].
pub(crate) fn rel_path(bytes: &[u8]) -> &Path {
	// SAFETY: walk paths are listed names (`OsStr::as_encoded_bytes`, see
	// `fs::Listing`) joined with ASCII `/`, which keeps them valid encoded
	// `OsStr` bytes.
	Path::new(unsafe { std::ffi::OsStr::from_encoded_bytes_unchecked(bytes) })
}

pub(crate) const fn is_separator(byte: u8) -> bool {
	byte == b'/' || (cfg!(windows) && byte == b'\\')
}

/// The host path separator.
const SEP: u8 = if cfg!(windows) { b'\\' } else { b'/' };

/// Absolute root spelling a walk joins entry paths to: native relative roots
/// are made absolute against the working directory; provider roots stay as
/// given.
pub(crate) fn absolute_root(fs: &Fs, root: &Path) -> PathBuf {
	if fs.is_native() && root.is_relative() {
		std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf())
	} else {
		root.to_path_buf()
	}
}

/// Writes the absolute spelling of walk-relative `rel` below `root` into
/// `out`, reusing its buffer for native paths.
pub(crate) fn join_into(fs: &Fs, root: &Path, rel: &[u8], out: &mut PathBuf) {
	if !fs.is_native() {
		*out = fs.join(root, rel);
		return;
	}
	let mut bytes = std::mem::take(out).into_os_string().into_encoded_bytes();
	bytes.clear();
	bytes.extend_from_slice(root.as_os_str().as_encoded_bytes());
	if !rel.is_empty() {
		if !bytes.last().is_some_and(|&byte| is_separator(byte)) {
			bytes.push(SEP);
		}
		let start = bytes.len();
		bytes.extend_from_slice(rel);
		if cfg!(windows) {
			for byte in &mut bytes[start..] {
				if *byte == b'/' {
					*byte = b'\\';
				}
			}
		}
	}
	// SAFETY: `bytes` concatenates an encoded `OsStr`, ASCII separators, and
	// raw names that came from encoded `OsStr` listings.
	*out = PathBuf::from(unsafe { OsString::from_encoded_bytes_unchecked(bytes) });
}

/// Like [`join_into`] for the child `name` of the walk-relative directory
/// `dir`.
pub(crate) fn join_child_into(fs: &Fs, root: &Path, dir: &[u8], name: &[u8], out: &mut PathBuf) {
	if !fs.is_native() {
		let parent = fs.join(root, dir);
		*out = fs.join(&parent, name);
		return;
	}
	join_into(fs, root, dir, out);
	let mut bytes = std::mem::take(out).into_os_string().into_encoded_bytes();
	if !bytes.last().is_some_and(|&byte| is_separator(byte)) {
		bytes.push(SEP);
	}
	bytes.extend_from_slice(name);
	// SAFETY: as in `join_into`; `name` is a raw listed name.
	*out = PathBuf::from(unsafe { OsString::from_encoded_bytes_unchecked(bytes) });
}

/// Native sessions kept between walks, so each walk does not pay for fresh
/// listing buffers.
static SESSIONS: Mutex<Vec<Session>> = Mutex::new(Vec::new());

/// Most pooled sessions kept.
const MAX_POOLED_SESSIONS: usize = 32;

/// A session for `fs`, reused from an earlier walk when possible.
pub(crate) fn take_session(fs: &Fs) -> Session {
	if fs.is_native()
		&& let Some(session) = SESSIONS.lock().pop()
	{
		return session;
	}
	fs.session()
}

/// Returns a session from [`take_session`] for reuse.
pub(crate) fn give_session(fs: &Fs, session: Session) {
	if fs.is_native() {
		let mut pool = SESSIONS.lock();
		if pool.len() < MAX_POOLED_SESSIONS {
			pool.push(session);
		}
	}
}

#[cfg(test)]
mod tests;
