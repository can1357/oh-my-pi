//! The tokio engine behind [`super::walk`] and [`super::collect`].
//!
//! A walk spawns `Options::parallelism` long-lived worker tasks on the
//! current tokio runtime, once. Each owns a scratch (sessions, listing
//! buffers, path arenas) and takes directory jobs from a shared queue: it
//! lists a directory, visits its entries, queues all but the first
//! subdirectory it finds and continues with that first subdirectory itself,
//! awaiting only filesystem calls and, in a streaming walk, room in the
//! bounded output channel. The walk is over once no job is queued or running:
//! the worker that finishes the last job closes the queue, which ends every
//! other worker's wait.
//!
//! A [`Sink`] may also settle each directory's visited items on the worker
//! that listed it, before they are sent ([`Sink::settle`]): a search reads
//! and scans the directory's files there, with the worker's own session and
//! state, so no second pool or hand-off sits between walking and searching.
//! The root is listed before the walk starts (its errors fail the start) but
//! settled by a worker, so a large root never holds the start up and the
//! start never waits on the output channel.
//!
//! Dropping the consumer ends the walk: workers are aborted and check the
//! halt flag before each directory and each entry.

use std::{
	cmp::Ordering as CmpOrdering,
	convert::Infallible,
	io,
	marker::PhantomData,
	mem::ManuallyDrop,
	ops::{Deref, DerefMut},
	path::{Path, PathBuf},
	sync::{
		Arc, OnceLock,
		atomic::{AtomicBool, AtomicUsize, Ordering},
	},
};

use parking_lot::{Mutex, RwLock};
use tokio::{
	sync::{Notify, mpsc},
	task::AbortHandle,
};

use super::{
	Action, Batch, DirError, Entry, Options, Stop, WalkError, Worker, absolute_root,
	arena::{Arena, Bytes},
	cache::{Cache, Reach},
	give_session, join_child_into, join_into, pruned, take_session,
};
use crate::{
	fs::{Detail, Dir, FileId, FileInfo, FileType, Fs, Listing, Session, mounts::Fences},
	ignore::{DirIgnores, Frame, Ignorer, Names, Sources},
};

/// Directory handles kept open so pending children can open relative to
/// them; past the cap, children open below the root's handle (by path in a
/// walk that follows symlinks). The root's own handle, kept for those opens,
/// counts against the cap.
const MAX_RETAINED_DIRS: usize = 1024;

/// What a walk does with entries: [`super::walk`] visits and produces output,
/// [`super::collect`] filters and keeps, a search ([`super::walk_sink`])
/// selects files and scans them as part of the walk.
///
/// Per directory, entries are first [visited](Sink::visit) synchronously into
/// [`Sink::Item`]s, then those are [settled](Sink::settle) into
/// [`Sink::Out`]s on the same worker, which are sent as one batch.
pub(crate) trait Sink: Send + Sync + 'static {
	/// What a directory's visits produce.
	type Item: Send + 'static;
	/// What a settled directory sends through the output channel.
	type Out: Send + 'static;
	/// One worker's state, kept across the directories it settles (buffers,
	/// scanners).
	type State: Send + 'static;
	/// Kept entries are stored, their paths in the arena.
	const COLLECTS: bool;
	/// Batches carry the directory they were listed from, when the walk may
	/// keep handles open, so consumers can open files relative to it.
	const KEEPS_DIR: bool;

	/// A new worker's state.
	fn state(&self) -> Self::State;

	/// Visits one entry, pushing the directory's items.
	fn visit(
		&self,
		worker: &mut Worker<'_>,
		entry: &mut Entry<'_>,
		out: &mut Vec<Self::Item>,
	) -> Action;

	/// Settles the non-empty `items` of one directory into its output, on the
	/// worker that listed it, with that worker's `session` and `state`.
	/// `dir` is the open listed directory (none for a cached listing), for
	/// opening files relative to it; otherwise they open with
	/// [`Worker::open_file`]. No output sends nothing.
	fn settle(
		&self,
		state: &mut Self::State,
		session: &mut Session,
		worker: &mut Worker<'_>,
		dir: Option<&Dir>,
		items: Vec<Self::Item>,
	) -> impl Future<Output = Vec<Self::Out>> + Send;
}

/// [`Sink`] of [`super::walk`].
pub(super) struct WalkSink<T, V> {
	visit: V,
	_out:  PhantomData<fn() -> T>,
}

impl<T, V> WalkSink<T, V> {
	pub(super) const fn new(visit: V) -> Self {
		Self { visit, _out: PhantomData }
	}
}

impl<T, V> Sink for WalkSink<T, V>
where
	T: Send + 'static,
	V: Fn(&mut Worker<'_>, &Entry<'_>, &mut Vec<T>) -> Action + Send + Sync + 'static,
{
	type Item = T;
	type Out = T;
	type State = ();

	const COLLECTS: bool = false;
	const KEEPS_DIR: bool = true;

	fn state(&self) {}

	fn visit(&self, worker: &mut Worker<'_>, entry: &mut Entry<'_>, out: &mut Vec<T>) -> Action {
		(self.visit)(worker, &*entry, out)
	}

	fn settle(
		&self,
		(): &mut (),
		_: &mut Session,
		_: &mut Worker<'_>,
		_: Option<&Dir>,
		items: Vec<T>,
	) -> impl Future<Output = Vec<T>> + Send {
		std::future::ready(items)
	}
}

/// The filter of a collecting walk ([`super::collect`], [`super::ordered`]).
pub(super) trait Keep: Send + Sync + 'static {
	fn keep(&self, worker: &mut Worker<'_>, entry: &mut Entry<'_>) -> Action;
}

impl<F> Keep for F
where
	F: Fn(&mut Worker<'_>, &mut Entry<'_>) -> Action + Send + Sync + 'static,
{
	fn keep(&self, worker: &mut Worker<'_>, entry: &mut Entry<'_>) -> Action {
		self(worker, entry)
	}
}

/// A boxed [`Keep`]: a filter type that names no closure, so futures holding
/// a walk stay `'static` and `Send` for the compiler.
pub(super) struct BoxedKeep(pub(super) Box<dyn Keep>);

impl Keep for BoxedKeep {
	fn keep(&self, worker: &mut Worker<'_>, entry: &mut Entry<'_>) -> Action {
		self.0.keep(worker, entry)
	}
}

/// [`Sink`] of [`super::collect`].
pub(super) struct CollectSink<F> {
	filter: F,
}

impl<F> CollectSink<F> {
	pub(super) const fn new(filter: F) -> Self {
		Self { filter }
	}
}

impl<F: Keep> Sink for CollectSink<F> {
	type Item = Infallible;
	type Out = Infallible;
	type State = ();

	const COLLECTS: bool = true;
	const KEEPS_DIR: bool = false;

	fn state(&self) {}

	fn visit(
		&self,
		worker: &mut Worker<'_>,
		entry: &mut Entry<'_>,
		_out: &mut Vec<Infallible>,
	) -> Action {
		self.filter.keep(worker, entry)
	}

	fn settle(
		&self,
		(): &mut (),
		_: &mut Session,
		_: &mut Worker<'_>,
		_: Option<&Dir>,
		items: Vec<Infallible>,
	) -> impl Future<Output = Vec<Infallible>> + Send {
		std::future::ready(items)
	}
}

/// State a walk shares with its consumer.
#[derive(Default)]
pub(super) struct Shared {
	/// Ends the walk: the consumer went away, a visitor stopped it or
	/// panicked, the output channel closed, or the caller set the [`Stop`]
	/// it kept a clone of.
	halt:      Stop,
	/// The [`Stop::scope`] the walk started under, read but never set: it
	/// is shared with every other walk in that scope.
	scoped:    Option<Stop>,
	/// A visitor panicked.
	panicked:  AtomicBool,
	errors:    Mutex<Vec<DirError>>,
	/// The consumer went away: tasks are aborted, not just halted (a visitor's
	/// stop leaves queued output to finish).
	cancelled: AtomicBool,
	/// The start task and every worker task, for [`Halt`] to abort.
	tasks:     Mutex<Vec<AbortHandle>>,
}

impl Shared {
	/// Directories that could not be read, in no particular order.
	pub(super) fn take_errors(&self) -> Vec<DirError> {
		std::mem::take(&mut *self.errors.lock())
	}

	/// Re-raises a visitor panic, which the task's join swallowed.
	pub(super) fn check_panic(&self) {
		assert!(!self.panicked.load(Ordering::Relaxed), "a walk visitor panicked");
	}

	fn halted(&self) -> bool {
		self.halt.stopped() || self.scoped.as_ref().is_some_and(Stop::stopped)
	}

	fn halt(&self) {
		self.halt.stop();
	}
}

/// Halts the walk and aborts its tasks when its consumer drops it, also while
/// the walk is still starting.
pub(super) struct Halt(pub(super) Arc<Shared>);

impl Drop for Halt {
	fn drop(&mut self) {
		self.0.cancelled.store(true, Ordering::Relaxed);
		self.0.halt();
		let tasks = std::mem::take(&mut *self.0.tasks.lock());
		for task in tasks {
			task.abort();
		}
	}
}

impl Shared {
	/// Registers `task` for [`Halt`] to abort; aborts it at once when the
	/// consumer dropped the walk before it was registered.
	fn adopt(&self, task: AbortHandle) {
		self.tasks.lock().push(task.clone());
		if self.cancelled.load(Ordering::Relaxed) {
			task.abort();
		}
	}
}

/// A collected entry whose path lives in a scratch arena.
#[derive(Clone, Copy, Debug)]
pub(super) struct Stored {
	pub(super) path:      Bytes,
	pub(super) file_type: FileType,
	pub(super) depth:     usize,
	pub(super) size:      Option<u64>,
	pub(super) mtime:     Option<i64>,
}

/// One directory's share of a sorted collection, filled once by the worker
/// that lists it, which wakes an [`InOrder`] consumer waiting for it.
#[derive(Default)]
struct Slot {
	items:  OnceLock<Vec<Item>>,
	filled: Notify,
}

impl Slot {
	fn get(&self) -> Option<&Vec<Item>> {
		self.items.get()
	}
}

/// A [`Slot`] a job owes. Dropped unfilled (the directory could not be
/// listed, or was pruned before its listing) it fills the slot empty, so an
/// ordered consumer never waits for a listing that will not come.
struct Out(Arc<Slot>);

impl Out {
	fn fill(self, items: Vec<Item>) {
		let _ = self.0.items.set(items);
		self.0.filled.notify_waiters();
	}
}

impl Drop for Out {
	fn drop(&mut self) {
		if self.0.items.set(Vec::new()).is_ok() {
			self.0.filled.notify_waiters();
		}
	}
}

/// An entry (key `name`) or a subtree (key `name/`) of one directory.
/// Sorting these keys orders the directory's part of the output exactly as
/// sorting full paths would: a sibling such as `a-b` lands between directory
/// `a` and its contents `a/…` because `-` < `/`.
struct Item {
	name: Bytes,
	kind: ItemKind,
}

enum ItemKind {
	Entry(Stored),
	Dir(Arc<Slot>),
}

fn compare_items(a: &Item, b: &Item) -> CmpOrdering {
	// SAFETY: item names live in scratch arenas that outlive the walk.
	let (an, bn) = unsafe { (a.name.get(), b.name.get()) };
	let n = an.len().min(bn.len());
	match an[..n].cmp(&bn[..n]) {
		CmpOrdering::Equal => {},
		other => return other,
	}
	// One name is a prefix of the other; compare the next key byte, where a
	// subtree key continues with '/' and an entry key ends.
	let next = |name: &[u8], item: &Item| -> i32 {
		if name.len() > n {
			i32::from(name[n])
		} else if matches!(item.kind, ItemKind::Dir(_)) {
			i32::from(b'/')
		} else {
			-1
		}
	};
	next(an, a).cmp(&next(bn, b))
}

/// Appends the entries of the sorted tree below `root` in order.
fn flatten(root: &Slot, out: &mut Vec<Stored>) {
	let mut stack = Vec::new();
	if let Some(items) = root.get() {
		stack.push(items.iter());
	}
	while let Some(top) = stack.last_mut() {
		let Some(item) = top.next() else {
			stack.pop();
			continue;
		};
		match &item.kind {
			ItemKind::Entry(entry) => out.push(*entry),
			ItemKind::Dir(slot) => {
				if let Some(items) = slot.get() {
					stack.push(items.iter());
				}
			},
		}
	}
}

/// A directory handle shared by the jobs of its subdirectories; closed when
/// the last of them has opened its own handle.
struct Held {
	dir:      Arc<Dir>,
	retained: Arc<AtomicUsize>,
}

impl Drop for Held {
	fn drop(&mut self) {
		self.retained.fetch_sub(1, Ordering::Relaxed);
	}
}

/// A directory waiting to be listed.
struct Job {
	/// Open parent to resolve the name against; `None` opens by path.
	parent:   Option<Arc<Held>>,
	/// Walk-relative path; empty for the root.
	rel:      Bytes,
	/// Length of the final component of `rel`.
	name_len: usize,
	/// The root is 0.
	depth:    usize,
	/// Child count from the parent's listing, 0 if unknown.
	count:    u32,
	frame:    Option<Arc<Frame>>,
	/// Sorted-collection slot.
	out:      Option<Out>,
}

/// One worker's scratch.
struct Scratch<S> {
	session: Session,
	/// The sink's per-worker state ([`Sink::State`]).
	state:   S,
	/// Absolute path scratch (cache keys, opens by path, [`Worker::abs`]).
	abs:     PathBuf,
	/// Path of the entry being visited; copied into `arena` once kept.
	rel:     Vec<u8>,
	/// Ignore-matching scratch.
	ign:     Vec<u8>,
	/// Ignore-source paths for cache revalidation.
	probe:   Vec<u8>,
	listing: Listing,
	/// Owns every retained path this scratch carved.
	arena:   Arena,
	/// Unordered collection.
	out:     Vec<Stored>,
	/// The first subdirectory the last listing found, for the listing worker
	/// to continue with itself.
	carry:   Option<Job>,
}

/// A directory listed and visited whose items are not yet settled.
struct Listed<K: Sink> {
	/// The open directory, when the listing was not served from the cache.
	dir:   Option<Arc<Dir>>,
	/// Whether the output batch carries `dir` (the walk may keep it open).
	share: bool,
	items: Vec<K::Item>,
}

impl<S> Scratch<S> {
	fn new(fs: &Fs, state: S) -> Self {
		Self {
			session: take_session(fs),
			state,
			abs: PathBuf::new(),
			rel: Vec::new(),
			ign: Vec::new(),
			probe: Vec::new(),
			listing: Listing::default(),
			arena: Arena::default(),
			out: Vec::new(),
			carry: None,
		}
	}
}

/// State shared by one walk's workers.
struct Ctx<K: Sink> {
	fs:        Fs,
	/// Absolute root.
	root:      PathBuf,
	/// The open root of a walk that does not follow symlinks, for opening
	/// entries whose listing carries no handle below it.
	root_dir:  Option<Arc<Dir>>,
	opts:      Options,
	sink:      K,
	ignorer:   Option<Ignorer>,
	cache:     Option<&'static Cache>,
	/// Device of the root under `same_file_system`.
	root_dev:  Option<FileId>,
	/// Network mounts not descended into.
	fences:    Fences,
	retained:  Arc<AtomicUsize>,
	/// Job queue, taken and dropped (closing it) once the walk is over.
	jobs:      RwLock<Option<flume::Sender<Job>>>,
	/// Jobs queued or running; a job's continuation counts as part of it.
	pending:   AtomicUsize,
	/// The queue's receiving end, so a test can tell whether the queue closed.
	#[cfg(test)]
	queue:     flume::Receiver<Job>,
	/// Scratch of workers that ended; every arena is in here or owned by a
	/// worker task, from its spawn on ([`Owned`]).
	scratches: Mutex<Vec<Scratch<K::State>>>,
	shared:    Arc<Shared>,
	/// Output channel of a streaming walk.
	tx:        Option<mpsc::Sender<Batch<K::Out>>>,
	/// Collected entries.
	total:     AtomicUsize,
}

impl<K: Sink> Drop for Ctx<K> {
	fn drop(&mut self) {
		for scratch in self.scratches.get_mut().drain(..) {
			give_session(&self.fs, scratch.session);
		}
	}
}

/// A worker's [`Scratch`], handed back to the walk when the worker's task
/// ends: when the worker finishes, when a visitor panics (which halts the
/// walk), and when the task is aborted, also before its first poll. Jobs
/// carry paths carved from a scratch's arena (the seed's holds the root's
/// children), so it is built before the task is spawned: dropping a scratch
/// with its task would free paths other workers are still reading.
struct Owned<K: Sink> {
	ctx:     Arc<Ctx<K>>,
	scratch: ManuallyDrop<Scratch<K::State>>,
}

impl<K: Sink> Owned<K> {
	const fn new(ctx: Arc<Ctx<K>>, scratch: Scratch<K::State>) -> Self {
		Self { ctx, scratch: ManuallyDrop::new(scratch) }
	}
}

impl<K: Sink> Deref for Owned<K> {
	type Target = Scratch<K::State>;

	fn deref(&self) -> &Scratch<K::State> {
		&self.scratch
	}
}

impl<K: Sink> DerefMut for Owned<K> {
	fn deref_mut(&mut self) -> &mut Scratch<K::State> {
		&mut self.scratch
	}
}

impl<K: Sink> Drop for Owned<K> {
	fn drop(&mut self) {
		if std::thread::panicking() {
			self.ctx.shared.panicked.store(true, Ordering::Relaxed);
			self.ctx.shared.halt();
			self.ctx.stop();
		}
		// SAFETY: the scratch is taken exactly once, here, and not used again.
		let scratch = unsafe { ManuallyDrop::take(&mut self.scratch) };
		self.ctx.scratches.lock().push(scratch);
	}
}

/// A started walk: the root is listed and its subdirectories are running.
pub(super) struct Started<K: Sink> {
	ctx:             Arc<Ctx<K>>,
	root_slot:       Option<Arc<Slot>>,
	/// Disconnects once every worker has ended.
	done:            flume::Receiver<()>,
	/// Halts the walk and aborts its workers when dropped.
	pub(super) halt: Halt,
}

/// What a finished collecting walk hands back.
pub(super) struct Outcome {
	pub(super) entries: Vec<Stored>,
	/// Owners of every `entries` path.
	pub(super) arenas:  Vec<Arena>,
	pub(super) errors:  Vec<DirError>,
}

/// Lists `root` and starts walking below it; the root's own items are settled
/// by a worker, not before this returns. `sorted` orders a collection by
/// path; `tx` receives a streaming walk's output.
///
/// # Errors
/// [`WalkError::Root`] when the root cannot be opened or listed.
pub(super) async fn start<K: Sink>(
	fs: &Fs,
	root: &Path,
	opts: &Options,
	sink: K,
	sorted: bool,
	cache: Option<&'static Cache>,
	tx: Option<mpsc::Sender<Batch<K::Out>>>,
) -> Result<Started<K>, WalkError> {
	// The caller's flag when it kept a clone, so dropping it ends the walk in
	// the caller's own frame rather than when a worker next polls this task.
	let shared = Arc::new(Shared {
		halt: opts.stop.clone().unwrap_or_default(),
		scoped: Stop::scoped(),
		..Shared::default()
	});
	let halt = Halt(Arc::clone(&shared));
	let (fs, given, opts) = (fs.clone(), root.to_path_buf(), opts.clone());
	let begun = tokio::spawn(async move {
		let root_error = |error: io::Error| WalkError::Root { path: given.clone(), error };
		let abs_root = absolute_root(&fs, &given);
		let workers = opts.parallelism(&fs);
		let mut st = Scratch::new(&fs, sink.state());
		let root_dir = Arc::new(st.session.open_dir(&abs_root).await.map_err(root_error)?);
		let cache = cache.filter(|_| {
			opts.detail == Detail::Minimal
				&& fs.is_native()
				&& !opts.same_file_system
				&& opts.ignore_file.is_none()
		});
		let (ignorer, root_frame) = match Sources::of(&opts) {
			Some(sources) => {
				let (ignorer, frame) = Ignorer::new(&mut st.session, &fs, &abs_root, sources).await;
				(Some(ignorer), frame)
			},
			None => (None, None),
		};
		let root_dev = if opts.same_file_system {
			st.session.identify_dir(&root_dir).await.ok()
		} else {
			None
		};
		let (jobs, queue) = flume::unbounded();
		let fences = Fences::of(&fs, &abs_root);
		// A walk that does not follow symlinks keeps the root open for opens
		// below it, counted as one retained handle.
		let root_kept = (!opts.follow_links).then(|| Arc::clone(&root_dir));
		let held = usize::from(root_kept.is_some());
		#[cfg(test)]
		let held = held + seam::held_before(&abs_root);
		let retained = Arc::new(AtomicUsize::new(held));
		let ctx = Arc::new(Ctx {
			fs,
			root: abs_root,
			root_dir: root_kept,
			opts,
			sink,
			ignorer,
			cache,
			root_dev,
			fences,
			retained,
			jobs: RwLock::new(Some(jobs)),
			pending: AtomicUsize::new(0),
			#[cfg(test)]
			queue: queue.clone(),
			scratches: Mutex::new(Vec::new()),
			shared,
			tx,
			total: AtomicUsize::new(0),
		});
		let root_slot = sorted.then(|| Arc::new(Slot::default()));
		let root_job = Job {
			parent:   None,
			rel:      Bytes::EMPTY,
			name_len: 0,
			depth:    0,
			count:    0,
			frame:    root_frame,
			out:      root_slot.clone().map(Out),
		};
		let rooted = ctx.list_dir(&mut st, root_job, Some(root_dir)).await;
		let mut first = st.carry.take().filter(|_| !ctx.shared.halted());
		let listed = match rooted {
			Ok(listed) => Some(listed).filter(|listed| !listed.items.is_empty()),
			Err(error) => {
				ctx.scratches.lock().push(st);
				return Err(root_error(error));
			},
		};
		if listed.is_some() {
			// The seed worker settles the root, so its first subdirectory goes
			// to the queue for any worker; settling is part of the walk.
			if let Some(job) = first.take() {
				ctx.enqueue(job);
			}
			ctx.pending.fetch_add(1, Ordering::Relaxed);
		} else if first.is_some() {
			ctx.pending.fetch_add(1, Ordering::Relaxed);
		}
		let (done_tx, done) = flume::unbounded();
		if first.is_some() || listed.is_some() {
			let mut seed = Some((st, first, listed));
			for _ in 0..workers {
				let (scratch, first, listed) = match seed.take() {
					Some(seed) => seed,
					None => (Scratch::new(&ctx.fs, ctx.sink.state()), None, None),
				};
				let scratch = Owned::new(Arc::clone(&ctx), scratch);
				let worker =
					Arc::clone(&ctx).work(scratch, first, listed, queue.clone(), done_tx.clone());
				// The first worker spawned is the seed.
				#[cfg(test)]
				let worker = seam::hold_first(&ctx.root, worker);
				ctx.shared.adopt(tokio::spawn(worker).abort_handle());
			}
		} else {
			ctx.scratches.lock().push(st);
		}
		Ok::<_, WalkError>((ctx, root_slot, done))
	});
	halt.0.adopt(begun.abort_handle());
	let (ctx, root_slot, done) = match begun.await {
		Ok(begun) => begun?,
		Err(join) => std::panic::resume_unwind(join.into_panic()),
	};
	Ok(Started { ctx, root_slot, done, halt })
}

#[cfg(test)]
impl<K: Sink> Started<K> {
	/// Whether the walk's job queue is closed: every sender is gone.
	pub(super) fn queue_closed(&self) -> bool {
		self.ctx.queue.is_disconnected()
	}
}

impl<K: Sink> Started<K> {
	/// Resolves once every worker has ended.
	pub(super) async fn finished(&self) {
		let _ = self.done.recv_async().await;
	}

	/// Waits until `slot` is filled or the walk has ended; `true` when it
	/// ended (a slot still empty then stays empty).
	async fn until_filled(&self, slot: &Slot) -> bool {
		let filled = slot.filled.notified();
		let mut filled = std::pin::pin!(filled);
		filled.as_mut().enable();
		if slot.get().is_some() {
			return false;
		}
		tokio::select! {
			() = filled => false,
			() = self.finished() => true,
		}
	}

	/// The kept entries of a finished collecting walk.
	pub(super) fn into_outcome(self) -> Outcome {
		let ctx = &self.ctx;
		ctx.shared.check_panic();
		let scratches = std::mem::take(&mut *ctx.scratches.lock());
		let mut entries = Vec::with_capacity(ctx.total.load(Ordering::Relaxed));
		let mut arenas = Vec::with_capacity(scratches.len());
		for Scratch { session, arena, out, .. } in scratches {
			give_session(&ctx.fs, session);
			arenas.push(arena);
			if self.root_slot.is_none() {
				entries.extend(out);
			}
		}
		if let Some(slot) = &self.root_slot {
			flatten(slot, &mut entries);
		}
		Outcome { entries, arenas, errors: ctx.shared.take_errors() }
	}
}

impl<K: Sink> Ctx<K> {
	/// Queues `job` for any worker.
	fn enqueue(&self, job: Job) {
		self.pending.fetch_add(1, Ordering::Relaxed);
		// The queue is unbounded: a send fails only once every worker is gone.
		// A closed queue (a panicking visitor stopped the walk) takes no job.
		if let Some(jobs) = &*self.jobs.read() {
			let _ = jobs.send(job);
		}
	}

	/// Tells every worker the walk is over by closing the queue: a worker's
	/// wait ends once the queue is empty and closed. A close also reaches a
	/// worker whose wakeup for a queued message was lost, as one stop message
	/// per worker would not: flume 0.12's `recv_async`, re-registering after
	/// another worker took the message it was woken for, misses a message
	/// sent meanwhile (zesterer/flume#177), but rechecks for a closed queue.
	fn stop(&self) {
		let jobs = self.jobs.write().take();
		drop(jobs);
	}

	/// One worker: settles the already listed `root` if it has one (counted
	/// as a job), runs `first`, then jobs from `queue`, until the walk's last
	/// job has finished and the queue is closed. `_done` disconnects when the
	/// worker ends, after its scratch is handed back.
	async fn work(
		self: Arc<Self>,
		scratch: Owned<K>,
		first: Option<Job>,
		root: Option<Listed<K>>,
		queue: flume::Receiver<Job>,
		_done: flume::Sender<()>,
	) {
		// A body local drops before the parameters, so the scratch is handed
		// back before `_done` disconnects and `Started::finished` resolves.
		let mut scratch = scratch;
		if let Some(root) = root {
			self.deliver(&mut scratch, root).await;
			if self.pending.fetch_sub(1, Ordering::AcqRel) == 1 {
				self.stop();
				return;
			}
		}
		let mut next = first;
		loop {
			let job = match next.take() {
				Some(job) => job,
				None => match queue.recv_async().await {
					Ok(job) => job,
					Err(_) => break,
				},
			};
			self.chain(&mut scratch, job).await;
			if self.pending.fetch_sub(1, Ordering::AcqRel) == 1 {
				self.stop();
				break;
			}
		}
	}

	/// Records a directory below the root that could not be read.
	fn report(&self, rel: Bytes, error: io::Error) {
		// SAFETY: job paths live in scratch arenas, which the context keeps
		// until the walk is finished.
		let path = self.fs.join(&self.root, unsafe { rel.get() });
		self.shared.errors.lock().push(DirError { path, error });
	}

	/// Lists and visits `job`, then keeps going with the first subdirectory
	/// it found (the others are queued); nothing happens once the walk is
	/// halted. Unreadable directories are reported.
	async fn chain(&self, st: &mut Scratch<K::State>, mut job: Job) {
		loop {
			// Native listings never suspend, and the queue hands over jobs
			// without waiting: spend the task's coop budget so the walk's
			// consumer, an abort and other tasks still get the worker.
			tokio::task::consume_budget().await;
			if self.shared.halted() {
				break;
			}
			let rel = job.rel;
			if let Err(error) = self.visit_dir(st, job, None).await {
				self.report(rel, error);
			}
			let Some(next) = st.carry.take() else {
				break;
			};
			job = next;
		}
	}

	/// Lists and visits one directory, then settles and sends its output.
	async fn visit_dir(
		&self,
		st: &mut Scratch<K::State>,
		job: Job,
		opened: Option<Arc<Dir>>,
	) -> io::Result<()> {
		let listed = self.list_dir(st, job, opened).await?;
		self.deliver(st, listed).await;
		Ok(())
	}

	/// The [`Worker`] view of this walk for visitors and settles, building
	/// paths in `abs`, the calling worker's scratch.
	fn worker<'w>(&'w self, abs: &'w mut PathBuf) -> Worker<'w> {
		Worker { fs: &self.fs, root: &self.root, abs, root_dir: self.root_dir.as_deref() }
	}

	/// Settles the items of a listed directory on this worker, with its
	/// session and state, and sends the output. A streaming walk waits here
	/// for room in its channel, pausing the worker while the consumer is not
	/// polling.
	async fn deliver(&self, st: &mut Scratch<K::State>, listed: Listed<K>) {
		let Listed { dir, share, items } = listed;
		if items.is_empty() {
			return;
		}
		let Scratch { session, abs, state, .. } = st;
		let mut worker = self.worker(abs);
		let out = self
			.sink
			.settle(state, session, &mut worker, dir.as_deref(), items)
			.await;
		let Some(tx) = &self.tx else {
			return;
		};
		if out.is_empty() {
			return;
		}
		let dir = if share && K::KEEPS_DIR { dir } else { None };
		if tx.send(Batch { dir, items: out }).await.is_err() {
			self.shared.halt();
		}
	}

	/// Opens the directory of a job at `rel` (final component `name`) that
	/// was not opened for it: relative to its parent's handle, else (a parent
	/// past the handle cap, or a cached one that was not opened) below the
	/// root's, or by path in a walk that follows symlinks (also for a linked
	/// directory, whose job carries no parent).
	async fn open_job_dir(
		&self,
		st: &mut Scratch<K::State>,
		parent: Option<&Held>,
		rel: &[u8],
		name: &[u8],
	) -> io::Result<Dir> {
		match (parent, &self.root_dir) {
			(Some(parent), _) => st.session.open_child(&parent.dir, name).await,
			(None, Some(root)) => st.session.open_dir_beneath(root, rel).await,
			(None, None) => {
				join_into(&self.fs, &self.root, rel, &mut st.abs);
				st.session.open_dir(&st.abs).await
			},
		}
	}

	/// Lists the directory of `job` (already `opened` for the root) and emits
	/// it. Errors are open and listing failures.
	async fn list_dir(
		&self,
		st: &mut Scratch<K::State>,
		job: Job,
		opened: Option<Arc<Dir>>,
	) -> io::Result<Listed<K>> {
		let Job { parent, rel: rel_bytes, name_len, depth, count, frame, out } = job;
		// SAFETY: job paths live in scratch arenas, which the context keeps
		// until the walk is finished.
		let rel = unsafe { rel_bytes.get() };
		#[cfg(test)]
		seam::listing(rel_bytes);
		let dir_job = DirJob { rel: rel_bytes, depth, out };
		let name = &rel[rel.len() - name_len..];
		let mut opened = opened;
		if let Some(cache) = self.cache {
			join_into(&self.fs, &self.root, rel, &mut st.abs);
			if let Some(cached) = cache.cached(&st.abs) {
				// A walk that does not follow symlinks hands a cached
				// directory's handle on while it may keep handles, so that its
				// subdirectories are stated relative to it: one whose
				// subdirectories it descends opens now, as on a miss, and is
				// stamped through its handle.
				let hand =
					self.root_dir.is_some() && self.retained.load(Ordering::Relaxed) < MAX_RETAINED_DIRS;
				if hand
					&& opened.is_none()
					&& cached.subdirs
					&& self.opts.max_depth.is_none_or(|max| depth + 1 < max)
				{
					match self.open_job_dir(st, parent.as_deref(), rel, name).await {
						Ok(dir) => opened = Some(Arc::new(dir)),
						Err(error) => {
							cache.forget(&st.abs);
							return Err(error);
						},
					}
				}
				// The directory is stated as it opens below on a miss.
				let reach = match (&opened, &parent, &self.root_dir) {
					(Some(dir), ..) => Reach::Opened(dir),
					(None, Some(parent), Some(_)) => Reach::Beneath(&parent.dir, name),
					(None, None, Some(root)) => Reach::Beneath(root, rel),
					(None, _, None) => Reach::Path,
				};
				let (with_ignores, follow) = (self.ignorer.is_some(), self.opts.follow_links);
				if cache
					.check(&mut st.session, &st.abs, &cached, with_ignores, follow, reach, &mut st.probe)
					.await
				{
					drop(parent);
					let frame = match &cached.ignores {
						Some(ignores) if self.ignorer.is_some() => {
							ignores.frame(frame.as_ref(), cached.names, rel)
						},
						_ => frame,
					};
					let handed = opened.as_ref().filter(|_| hand);
					let items = self
						.emit(st, dir_job, &cached.listing, frame.as_ref(), handed)
						.await;
					return Ok(Listed { dir: None, share: false, items });
				}
			}
		}

		// A cached directory that is not current was opened above, if at all.
		let dir = if let Some(dir) = opened {
			dir
		} else {
			let opened = self.open_job_dir(st, parent.as_deref(), rel, name).await;
			drop(parent);
			Arc::new(opened?)
		};
		if depth > 0
			&& let Some(root_dev) = self.root_dev
		{
			match st.session.identify_dir(&dir).await {
				Ok(id) if id.dev == root_dev.dev && id.native == root_dev.native => {},
				_ => return Ok(Listed { dir: None, share: false, items: Vec::new() }),
			}
		}
		// Stamp before listing: any later change moves the stamp on.
		let stamp = if self.cache.is_some() {
			st.session.stat_dir(&dir).await.ok()
		} else {
			None
		};
		let mut listing = std::mem::take(&mut st.listing);
		if let Err(error) = st
			.session
			.list_into(&dir, self.opts.detail, count, &mut listing)
			.await
		{
			st.listing = listing;
			return Err(error);
		}
		let mut names = Names::default();
		if self.ignorer.is_some() || stamp.is_some() {
			for record in listing.records() {
				names.record(listing.name(record), record.file_type, self.opts.ignore_file);
			}
		}
		let ignores = match &self.ignorer {
			None => None,
			Some(_) if names.is_empty() => Some(DirIgnores::default()),
			Some(ignorer) => {
				join_into(&self.fs, &self.root, rel, &mut st.abs);
				let sources = ignorer.sources();
				let (stamped, follow) = (stamp.is_some(), self.opts.follow_links);
				Some(
					DirIgnores::load(&mut st.session, &dir, &st.abs, names, sources, stamped, follow)
						.await,
				)
			},
		};
		let frame = match &ignores {
			Some(ignores) => ignores.frame(frame.as_ref(), names, rel),
			None => frame,
		};
		if let (Some(cache), Some(stamp)) = (self.cache, stamp) {
			join_into(&self.fs, &self.root, rel, &mut st.abs);
			cache.store(&mut st.session, &st.abs, &dir, stamp, &listing, names, ignores.as_ref());
		}
		let share = self.retained.load(Ordering::Relaxed) < MAX_RETAINED_DIRS;
		let items = self
			.emit(st, dir_job, &listing, frame.as_ref(), share.then_some(&dir))
			.await;
		st.listing = listing;
		Ok(Listed { dir: Some(dir), share, items })
	}

	/// Filters and delivers one directory's listing and queues its
	/// subdirectories; the output its visits produced. With `dir` (passed
	/// while the walk may keep handles open, also for a cached listing whose
	/// directory a walk that does not follow symlinks holds), children open
	/// relative to it; other cached and over-cap listings pass `None` and
	/// children open below the root's handle ([`Self::list_dir`]).
	async fn emit(
		&self,
		st: &mut Scratch<K::State>,
		job: DirJob,
		listing: &Listing,
		frame: Option<&Arc<Frame>>,
		dir: Option<&Arc<Dir>>,
	) -> Vec<K::Item> {
		let opts = &self.opts;
		let mut batch = Vec::new();
		let depth = job.depth + 1;
		if opts.max_depth.is_some_and(|max| depth > max) {
			return batch;
		}
		let descend = opts.max_depth.is_none_or(|max| depth < max);
		// SAFETY: job paths live in scratch arenas, which the context keeps
		// until the walk is finished.
		let rel = unsafe { job.rel.get() };
		let Scratch { session, abs, rel: volatile, ign, arena, out: unordered, carry, .. } = st;
		let mut items = Vec::new();
		if job.out.is_some() {
			items.reserve(listing.len());
		}
		let mut collected = 0usize;
		volatile.clear();
		if !rel.is_empty() {
			volatile.extend_from_slice(rel);
			volatile.push(b'/');
		}
		let stem = volatile.len();
		let mut held: Option<Arc<Held>> = None;
		for record in listing.records() {
			if self.shared.halted() {
				break;
			}
			let name = listing.name(record);
			if pruned(name, opts.hidden, opts.skip_git, opts.skip_node_modules) {
				continue;
			}
			let (mut file_type, mut size, mut mtime) = (record.file_type, record.size, record.mtime);
			if file_type == FileType::Symlink && opts.follow_links {
				let Some((target, info)) = follow(session, abs, &self.fs, &self.root, rel, name).await
				else {
					continue;
				};
				file_type = target;
				size = (target == FileType::File).then_some(info.size);
				mtime = Some(info.stamp.mtime);
			}
			let is_dir = file_type == FileType::Dir;
			volatile.truncate(stem);
			volatile.extend_from_slice(name);
			let path = volatile.as_slice();
			if let Some(ignorer) = &self.ignorer
				&& ignorer.ignored(frame.map(|frame| &**frame), path, is_dir, ign)
			{
				continue;
			}
			let mut kept = None;
			let mut entry = Entry { path, file_type, depth, size, mtime };
			let mut worker = self.worker(&mut *abs);
			let action = self.sink.visit(&mut worker, &mut entry, &mut batch);
			match action {
				Action::Stop => {
					self.shared.halt();
					break;
				},
				Action::SkipDir => continue,
				Action::Skip => {},
				Action::Continue | Action::Prune => {
					if K::COLLECTS {
						let bytes = arena.push(&[path]);
						kept = Some(bytes);
						let stored = Stored {
							path: bytes,
							file_type: entry.file_type,
							depth,
							size: entry.size,
							mtime: entry.mtime,
						};
						if job.out.is_some() {
							items
								.push(Item { name: bytes.tail(name.len()), kind: ItemKind::Entry(stored) });
						} else {
							unordered.push(stored);
						}
						collected += 1;
					}
				},
			}
			if action == Action::Prune || !is_dir || !descend || self.fences.contains(path) {
				continue;
			}
			let bytes = kept.unwrap_or_else(|| arena.push(&[path]));
			// A linked directory opens by path: `open_child` refuses symlinks.
			let parent = match dir {
				Some(dir) if record.file_type != FileType::Symlink => {
					let held = held.get_or_insert_with(|| {
						self.retained.fetch_add(1, Ordering::Relaxed);
						Arc::new(Held { dir: Arc::clone(dir), retained: Arc::clone(&self.retained) })
					});
					Some(Arc::clone(held))
				},
				_ => None,
			};
			let slot = job.out.as_ref().map(|_| {
				let slot = Arc::new(Slot::default());
				items
					.push(Item { name: bytes.tail(name.len()), kind: ItemKind::Dir(Arc::clone(&slot)) });
				Out(slot)
			});
			let child = Job {
				parent,
				rel: bytes,
				name_len: name.len(),
				depth,
				count: record.children,
				frame: frame.cloned(),
				out: slot,
			};
			if carry.is_none() {
				*carry = Some(child);
			} else {
				self.enqueue(child);
			}
		}
		if collected > 0 {
			self.total.fetch_add(collected, Ordering::Relaxed);
		}
		if let Some(out) = job.out {
			items.sort_unstable_by(compare_items);
			out.fill(items);
		}
		batch
	}
}

/// The entries of a sorted collection in path order while its walk runs:
/// each is delivered once every directory sorting before it is listed.
pub(super) struct InOrder<K: Sink> {
	started: Started<K>,
	/// Directories being delivered, outermost first, with the index of each
	/// one's next item.
	stack:   Vec<(Arc<Slot>, usize)>,
	/// The walk has ended: a slot still empty stays empty.
	ended:   bool,
}

impl<K: Sink> InOrder<K> {
	/// Delivers the entries of `started`, a sorted collection.
	pub(super) fn new(started: Started<K>) -> Self {
		let stack = started
			.root_slot
			.clone()
			.map(|root| (root, 0))
			.into_iter()
			.collect();
		Self { started, stack, ended: false }
	}

	/// Moves to the next entry as far as listed directories allow, without
	/// waiting: `true` when it (or the end) is reached, `false` when it waits
	/// for a directory still being listed.
	fn ready(&mut self) -> bool {
		loop {
			let Some((slot, index)) = self.stack.last_mut() else {
				return true;
			};
			let Some(items) = slot.get() else {
				if !self.ended {
					return false;
				}
				self.stack.pop();
				continue;
			};
			match items.get(*index).map(|item| &item.kind) {
				None => {
					self.stack.pop();
				},
				Some(ItemKind::Entry(_)) => return true,
				Some(ItemKind::Dir(child)) => {
					*index += 1;
					let child = Arc::clone(child);
					self.stack.push((child, 0));
				},
			}
		}
	}

	/// Waits until the next entry (or the end) can be delivered.
	/// Cancel-safe.
	pub(super) async fn wait(&mut self) {
		while !self.ready() {
			let Some((slot, _)) = self.stack.last() else {
				return;
			};
			let slot = Arc::clone(slot);
			self.ended = self.started.until_filled(&slot).await;
			if self.ended {
				self.started.ctx.shared.check_panic();
			}
		}
	}

	/// The next entry, its path in an arena the walk keeps; `None` once
	/// every entry is delivered. Cancel-safe.
	pub(super) async fn next(&mut self) -> Option<Stored> {
		self.wait().await;
		let (slot, index) = self.stack.last_mut()?;
		let item = &slot.get()?[*index];
		*index += 1;
		match item.kind {
			ItemKind::Entry(stored) => Some(stored),
			ItemKind::Dir(_) => unreachable!("ready() stops at an entry"),
		}
	}

	/// Directories below the root that could not be read, once the walk has
	/// ended.
	pub(super) async fn into_errors(self) -> Vec<DirError> {
		self.started.finished().await;
		self.started.ctx.shared.check_panic();
		self.started.ctx.shared.take_errors()
	}
}

/// The parts of a job [`Ctx::emit`] needs.
struct DirJob {
	rel:   Bytes,
	depth: usize,
	out:   Option<Out>,
}

/// Resolves the symlink `name` in the walk-relative directory `dir` for
/// [`Options::follow_links`]: `None` for dangling links, links to special
/// files, and links to `dir` or one of its ancestors.
async fn follow(
	session: &mut Session,
	abs: &mut PathBuf,
	fs: &Fs,
	root: &Path,
	dir: &[u8],
	name: &[u8],
) -> Option<(FileType, FileInfo)> {
	join_child_into(fs, root, dir, name, abs);
	let info = session.stat(abs.as_path(), true).await.ok()?;
	match info.file_type? {
		FileType::File => Some((FileType::File, info)),
		FileType::Dir => {
			let target = session.identify(abs.as_path()).await.ok()?;
			// Cycles are rare and shallow: identify the enclosing directories
			// only when a linked directory needs checking.
			let mut up = dir;
			loop {
				join_into(fs, root, up, abs);
				if session
					.identify(abs.as_path())
					.await
					.is_ok_and(|id| id == target)
				{
					return None;
				}
				if up.is_empty() {
					return Some((FileType::Dir, info));
				}
				up = &up[..memchr::memrchr(b'/', up).unwrap_or(0)];
			}
		},
		FileType::Symlink => None,
	}
}

/// Test seams for the start of a walk: hold the seed worker's task before
/// its first poll, and run a hook when a worker is about to list a job, so a
/// test can drop the walk exactly between the two; or start a walk at its
/// handle cap.
#[cfg(test)]
pub(super) mod seam {
	use std::{
		future::Future,
		path::{Path, PathBuf},
		pin::Pin,
		sync::{
			atomic::{AtomicUsize, Ordering},
			mpsc,
		},
		task::{Context, Poll},
	};

	use parking_lot::Mutex;

	use super::Bytes;

	type Hook = Box<dyn FnOnce(Bytes) + Send>;

	/// Seams registered and not yet used. With none, `hold_first` and
	/// `listing` take none of the locks below, but a test build still boxes
	/// every worker future, and `arena::seam` still records each chunk under
	/// a lock.
	static ARMED: AtomicUsize = AtomicUsize::new(0);
	/// Walk roots whose next spawned worker is held, with the sender each
	/// held task drops when it is dropped.
	static HELD: Mutex<Vec<(PathBuf, mpsc::Sender<()>)>> = Mutex::new(Vec::new());
	/// Hooks by the final component of the job a worker lists next.
	static LISTING: Mutex<Vec<(Vec<u8>, Hook)>> = Mutex::new(Vec::new());
	/// Walk roots whose next walk starts at its handle cap.
	static CAPPED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

	/// Starts the next walk of `root` holding, besides the root's handle, as
	/// many as it may keep ([`super::MAX_RETAINED_DIRS`]): no listing hands
	/// its handle on, so every directory below the root opens below the
	/// root's handle.
	#[cfg_attr(not(unix), expect(dead_code, reason = "only a Unix swap test uses it"))]
	pub(crate) fn at_handle_cap(root: &Path) {
		CAPPED.lock().push(root.to_path_buf());
	}

	/// The handles a walk of `root` starts holding besides the root's: all
	/// it may keep when [`at_handle_cap`] asked for that walk, else none.
	pub(super) fn held_before(root: &Path) -> usize {
		let mut capped = CAPPED.lock();
		match capped.iter().position(|capped| capped == root) {
			Some(index) => {
				capped.swap_remove(index);
				super::MAX_RETAINED_DIRS
			},
			None => 0,
		}
	}

	/// Holds the next worker spawned for a walk of `root` (the seed) before
	/// its first poll, for good; the receiver disconnects once the held task
	/// has dropped the worker.
	pub(crate) fn hold_seed(root: &Path) -> mpsc::Receiver<()> {
		let (dropped, receiver) = mpsc::channel();
		HELD.lock().push((root.to_path_buf(), dropped));
		ARMED.fetch_add(1, Ordering::SeqCst);
		receiver
	}

	/// Runs `hook` with the job's walk-relative path just before a worker
	/// lists the first job named `name`.
	pub(crate) fn before_listing(name: &str, hook: impl FnOnce(Bytes) + Send + 'static) {
		LISTING
			.lock()
			.push((name.as_bytes().to_vec(), Box::new(hook)));
		ARMED.fetch_add(1, Ordering::SeqCst);
	}

	/// `worker`, held for good when [`hold_seed`] asked for `root`'s.
	pub(super) fn hold_first(
		root: &Path,
		worker: impl Future<Output = ()> + Send + 'static,
	) -> Pin<Box<dyn Future<Output = ()> + Send>> {
		let held = if ARMED.load(Ordering::SeqCst) == 0 {
			None
		} else {
			let mut held = HELD.lock();
			let found = held.iter().position(|(hold, _)| hold == root);
			found.map(|index| held.swap_remove(index).1)
		};
		match held {
			Some(dropped) => {
				ARMED.fetch_sub(1, Ordering::SeqCst);
				Box::pin(Held { _worker: worker, _dropped: dropped })
			},
			None => Box::pin(worker),
		}
	}

	/// Runs (once) the hook registered for the final component of `rel`.
	pub(super) fn listing(rel: Bytes) {
		if ARMED.load(Ordering::SeqCst) == 0 {
			return;
		}
		// SAFETY: called where the worker reads the job's path anyway.
		let path = unsafe { rel.get() };
		let name = path.rsplit(|&b| b == b'/').next().unwrap_or(path);
		let hook = {
			let mut hooks = LISTING.lock();
			let found = hooks.iter().position(|(hooked, _)| hooked == name);
			found.map(|index| hooks.swap_remove(index).1)
		};
		if let Some(hook) = hook {
			ARMED.fetch_sub(1, Ordering::SeqCst);
			hook(rel);
		}
	}

	/// A worker task that never polls its worker. Fields drop in order, so
	/// the worker is gone before `_dropped` disconnects.
	struct Held<F> {
		_worker:  F,
		_dropped: mpsc::Sender<()>,
	}

	impl<F> Future for Held<F> {
		type Output = ();

		fn poll(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<()> {
			Poll::Pending
		}
	}
}
