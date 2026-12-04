//! Serial, ordered, streaming depth-first traversal.
//!
//! [`Tree`] is for tools whose output order and pruning are sequential:
//! `find` (pre-order or `-depth` contents-first, `-prune`, `-quit`, `-xdev`,
//! `-L`/`-H`) and workspace listing. It shares the filesystem layer,
//! ignore chain, and pruning rules of [`super::walk`], but the caller drives
//! it one event at a time, deciding each entry (and, with
//! [`Tree::skip_dir`], pruning each directory) before its subtree is read.
//!
//! Native walks read ahead: the subdirectories the traversal will descend
//! into next (in its order: the current directory's, then its ancestors'
//! remaining ones) are opened and listed by the traversal's own
//! blocking-pool workers, several at a time, so their latencies overlap.
//! Even warm local listings pay for the hand-off: opening a directory
//! dominates, and the traversal finds most listings done when it gets there.
//! Reports and pruning are unaffected; a pruned directory's listing is
//! dropped. Network mounts met below a local root are reported but not
//! descended into ([`crate::fs::mounts`]).
//!
//! ```ignore
//! let opts = TreeOptions { emit_root: true, ..Default::default() };
//! let mut tree = Tree::new(&fs, root, &opts).await?;
//! while let Some(event) = tree.next().await {
//!     match event {
//!         Event::Entry(entry) => println!("{}", entry.abs.display()),
//!         Event::Error(error) => eprintln!("{}: {}", error.path.display(), error.error),
//!     }
//! }
//! ```

use std::{
	collections::VecDeque,
	ffi::OsStr,
	io,
	mem::ManuallyDrop,
	panic::{AssertUnwindSafe, catch_unwind},
	path::{Path, PathBuf},
	pin::pin,
	sync::{
		Arc,
		atomic::{AtomicUsize, Ordering},
		mpsc::{self, RecvTimeoutError},
	},
	task::{Context, Poll, Waker},
	thread::{self, ThreadId},
	time::Duration,
};

use parking_lot::Mutex;
use tokio::{runtime::Handle, sync::oneshot, task::coop::consume_budget};

use super::{
	DirError, Options, SEP, WalkError, absolute_root, give_session, is_separator, pruned,
	take_session,
};
use crate::{
	fs::{Detail, Dir, FileId, FileType, Fs, Listing, Record, Session, mounts::Fences},
	ignore::{DirIgnores, Frame as IgnoreFrame, Ignorer, Names, Sources},
};

/// Which symlinks a [`Tree`] follows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Follow {
	/// None, not even a root that is a symlink (it is reported as one).
	Never,
	/// Only the root (`find -H`, `grep -r`).
	#[default]
	Roots,
	/// Every link, with loop detection (`find -L`, `fd -L`).
	Always,
}

/// Order in which a [`Tree`] visits each directory's entries.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Order {
	/// As the directory listing returns them.
	Listing,
	/// Byte order of their names (`find`).
	#[default]
	Names,
	/// Byte order of the paths of the files below: a listed directory sorts
	/// as its name plus `/`, so files are visited in the byte order of their
	/// full paths, the order a sorted [`super::collect`] returns.
	Paths,
}

/// Options of a [`Tree`] traversal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TreeOptions {
	/// Include dot-prefixed entries.
	pub hidden:            bool,
	/// Honour the ignore chain ([`crate::ignore`]).
	pub gitignore:         bool,
	/// Prune entries named `.git`.
	pub skip_git:          bool,
	/// Prune entries named `node_modules`.
	pub skip_node_modules: bool,
	/// Symlink policy.
	pub follow:            Follow,
	/// Listing metadata.
	pub detail:            Detail,
	/// Entries deeper than this are listed with [`Detail::Minimal`]; `None`
	/// applies `detail` everywhere.
	pub detail_max_depth:  Option<usize>,
	/// Order of each directory's entries.
	pub order:             Order,
	/// Report the root itself (depth 0, empty `path`) when `min_depth` is 0.
	pub emit_root:         bool,
	/// Shallowest depth reported; shallower entries are still traversed.
	pub min_depth:         usize,
	/// Deepest depth listed; `None` is unlimited. `min_depth > max_depth`
	/// reports nothing.
	pub max_depth:         Option<usize>,
	/// Report a directory after its contents (`find -depth`) instead of
	/// before.
	pub contents_first:    bool,
	/// Do not descend into directories on another filesystem than the root
	/// (they are still reported).
	pub same_file_system:  bool,
	/// A file name exempt from ignore rules (workspace listing's
	/// `AGENTS.md`); ignored directories are still pruned.
	pub unignored_name:    Option<&'static str>,
	/// Directories listed ahead at once, as [`Options::workers`]; 1 reads
	/// none ahead.
	pub workers:           Option<usize>,
}

impl Default for TreeOptions {
	fn default() -> Self {
		Self {
			hidden:            true,
			gitignore:         false,
			skip_git:          false,
			skip_node_modules: false,
			follow:            Follow::Roots,
			detail:            Detail::Minimal,
			detail_max_depth:  None,
			order:             Order::Names,
			emit_root:         false,
			min_depth:         1,
			max_depth:         None,
			contents_first:    false,
			same_file_system:  false,
			unignored_name:    None,
			workers:           None,
		}
	}
}

/// One entry reported by [`Tree`].
#[derive(Clone, Copy, Debug)]
pub struct TreeEntry<'a> {
	/// Walk-relative `/`-separated raw path; empty for the root.
	pub path:      &'a [u8],
	/// Absolute path in the walked filesystem's spelling.
	pub abs:       &'a Path,
	/// Entry kind; a followed symlink reports its target's kind.
	pub file_type: FileType,
	/// 0 for the root.
	pub depth:     usize,
	/// Regular-file size, when known.
	pub size:      Option<u64>,
	/// Modification time in Unix nanoseconds, when known.
	pub mtime:     Option<i64>,
}

impl<'a> TreeEntry<'a> {
	/// The walk-relative path as a [`Path`] (`/`-separated; empty for the
	/// root).
	pub fn rel_path(&self) -> &'a Path {
		super::rel_path(self.path)
	}

	/// Final path component (empty for the root).
	pub fn name(&self) -> &'a [u8] {
		match memchr::memrchr(b'/', self.path) {
			Some(slash) => &self.path[slash + 1..],
			None => self.path,
		}
	}
}

/// What [`Tree`] reports.
#[derive(Debug)]
pub enum Event<'a> {
	/// An entry; a reported directory is descended unless
	/// [`Tree::skip_dir`] is called before the next event.
	Entry(TreeEntry<'a>),
	/// A directory (the root included) that could not be opened or listed,
	/// or a followed link that would loop. The traversal continues.
	Error(&'a DirError),
}

/// One entry's report; owed after a directory's contents under
/// `contents_first`.
#[derive(Clone, Copy)]
struct Post {
	file_type: FileType,
	depth:     usize,
	size:      Option<u64>,
	mtime:     Option<i64>,
}

/// How a directory whose handle the window closed can be taken back
/// ([`Cx::reopen`], [`Cx::hold`]).
#[derive(Clone, Copy)]
enum Reopen {
	/// Provider directory (a path, with no host identity): open again by path.
	Unchecked,
	/// Host directory: open again only when the handle has this identity.
	Checked(FileId),
	/// Host directory whose identity could not be read when the window closed
	/// it: cannot be checked if opened again, so no subdirectory of it is
	/// opened.
	Unidentified(io::ErrorKind),
	/// Another directory stood at this one's path when the walk took its
	/// handle back: no subdirectory of it is opened again.
	Lost,
}

/// A listed directory on the traversal stack.
struct Frame {
	listing:  Listing,
	/// Next record of `listing` to visit.
	next:     usize,
	/// Next record to consider for reading ahead.
	scan:     usize,
	/// Subdirectories being read ahead, in record order.
	ahead:    VecDeque<Ahead>,
	/// Depth of this directory; its entries sit one level deeper.
	depth:    usize,
	ignore:   Option<Arc<IgnoreFrame>>,
	/// The open directory, for relative child opens; `None` while the window
	/// of [`MAX_OPEN_DIRS`] keeps it closed, and once it cannot be taken back.
	dir:      Option<Arc<Dir>>,
	/// How `dir` is taken back once the window closes it.
	reopen:   Reopen,
	/// Lengths of this directory's own paths in [`Cx::rel`] and [`Cx::abs`].
	own_rel:  usize,
	own_abs:  usize,
	/// Path lengths to restore once the directory is done.
	rel_len:  usize,
	abs_len:  usize,
	post:     Option<Post>,
	/// Opening this directory pushed an ancestor identity.
	ancestor: bool,
}

/// A subdirectory being opened and listed ahead of the traversal. Dropping
/// it withdraws the listing: one not started is skipped, one already running
/// finishes and is dropped.
struct Ahead {
	/// Record of the subdirectory in its parent's listing.
	index:  usize,
	listed: oneshot::Receiver<Finished>,
}

/// A read-ahead listing's outcome, or the panic it raised.
type Finished = std::thread::Result<io::Result<Option<Listed>>>;

/// An opened and listed directory, before it becomes a [`Frame`].
struct Listed {
	dir:     Dir,
	/// In [`TreeOptions::order`].
	listing: Listing,
	names:   Names,
	/// Its ignore files, when the walk honours them.
	ignores: DirIgnores,
	/// Its identity, under [`Follow::Always`].
	id:      Option<FileId>,
}

/// How [`list`] reaches a directory.
enum Open<'a> {
	/// Already open (the root).
	Opened(Dir),
	/// The subdirectory `name` of an open parent, refusing a symlink that
	/// replaced it.
	Child(&'a Dir, &'a [u8]),
	/// By absolute path, following symlinks.
	Path(&'a Path),
}

/// An owned [`Open`], for a listing read ahead: the directory's native path,
/// opened relative to its open parent (its name is the last `name_len` bytes
/// of `path`).
struct Target {
	parent:   Arc<Dir>,
	path:     PathBuf,
	name_len: usize,
}

/// The native path of the child `name` of the directory at `parent`
/// (encoded `OsStr` bytes).
fn child_path(parent: &[u8], name: &[u8]) -> PathBuf {
	let mut path = Vec::with_capacity(parent.len() + 1 + name.len());
	path.extend_from_slice(parent);
	if !path.last().is_some_and(|&byte| is_separator(byte)) {
		path.push(SEP);
	}
	path.extend_from_slice(name);
	// SAFETY: an encoded `OsStr`, an ASCII separator, and a listed name.
	PathBuf::from(unsafe { std::ffi::OsString::from_encoded_bytes_unchecked(path) })
}

impl Target {
	/// How [`list`] reaches the directory.
	fn open(&self) -> Open<'_> {
		let path = self.path.as_os_str().as_encoded_bytes();
		Open::Child(&self.parent, &path[path.len() - self.name_len..])
	}
}

/// What [`list`] needs besides the directory.
struct ListSpec {
	detail:   Detail,
	children: u32,
	order:    Order,
	/// The ignore files to load from the directory.
	ignores:  Option<Sources>,
	/// Leave the directory unlisted unless it is on this device.
	device:   Option<FileId>,
	/// Identify the directory, for loop detection.
	identify: bool,
	/// Counts the traversal's directory opens by path.
	#[cfg(test)]
	by_path:  Arc<AtomicUsize>,
}

/// Opens and lists one directory (at absolute `abs`) into `listing`
/// (recycled), on the traversal or ahead of it: `None` when it lies on
/// another device than `spec.device`.
async fn list(
	session: &mut Session,
	open: Open<'_>,
	abs: &Path,
	spec: &ListSpec,
	mut listing: Listing,
) -> io::Result<Option<Listed>> {
	let dir = match open {
		Open::Opened(dir) => dir,
		Open::Child(parent, name) => session.open_child(parent, name).await?,
		Open::Path(path) => {
			#[cfg(test)]
			spec.by_path.fetch_add(1, Ordering::Relaxed);
			session.open_dir(path).await?
		},
	};
	if let Some(device) = spec.device {
		let id = session.identify_dir(&dir).await.ok();
		if !id.is_some_and(|id| id.dev == device.dev && id.native == device.native) {
			return Ok(None);
		}
	}
	session
		.list_into(&dir, spec.detail, spec.children, &mut listing)
		.await?;
	sort(&mut listing, spec.order);
	let mut names = Names::default();
	let mut ignores = DirIgnores::default();
	if let Some(sources) = spec.ignores {
		for record in listing.records() {
			names.record(listing.name(record), record.file_type, sources.custom);
		}
		if !names.is_empty() {
			ignores = DirIgnores::load(session, &dir, abs, names, sources, false).await;
		}
	}
	let id = if spec.identify {
		session.identify_dir(&dir).await.ok()
	} else {
		None
	};
	Ok(Some(Listed { dir, listing, names, ignores, id }))
}

/// Puts `listing` in `order`.
fn sort(listing: &mut Listing, order: Order) {
	let Listing { records, names } = listing;
	let names = names.as_slice();
	match order {
		Order::Listing => {},
		Order::Names => {
			records.sort_unstable_by(|a, b| record_name(names, a).cmp(record_name(names, b)));
		},
		Order::Paths => {
			let key = |record: &Record| {
				let slash = (record.file_type == FileType::Dir).then_some(&b'/');
				record_name(names, record).iter().chain(slash)
			};
			records.sort_unstable_by(|a, b| key(a).cmp(key(b)));
		},
	}
}

/// Listings a walk rooted on a network filesystem keeps in flight: each one
/// is mostly a round trip, not disk or CPU work.
const REMOTE_WINDOW: usize = 32;

/// Most listings read ahead and not yet walked; finished ones wait for the
/// traversal holding a descriptor and a listing each. With the frames'
/// [`MAX_OPEN_DIRS`], a traversal stays well under the handles a parallel
/// walk retains. A small budget starves reading ahead: far siblings, listed
/// first, fill it, and the subdirectories the traversal needs next wait.
/// Walking a 2.5M-file tree, budgets of 32 to 128 left the traversal no
/// faster than listing inline; 256 cut it by a quarter.
const MAX_HELD: usize = 256;

/// Counts a read-ahead listing as running until it finishes or is
/// dropped unstarted.
struct Active(Arc<AtomicUsize>);

impl Active {
	fn start(count: &Arc<AtomicUsize>) -> Self {
		count.fetch_add(1, Ordering::Relaxed);
		Self(Arc::clone(count))
	}
}

impl Drop for Active {
	fn drop(&mut self) {
		self.0.fetch_sub(1, Ordering::Relaxed);
	}
}

/// How long an idle read-ahead worker waits for another listing before it
/// returns its thread to the blocking pool.
const LINGER: Duration = Duration::from_millis(10);

/// The blocking threads listing ahead of one traversal.
///
/// Each worker takes a blocking-pool thread once and serves listings until
/// none comes for [`LINGER`], so reading ahead costs a hand-off to an idle
/// worker per directory instead of a blocking-pool spawn, whose lock every
/// blocking task of the process contends on.
struct Crew {
	runtime: Handle,
	roster:  Arc<Mutex<Roster>>,
}

/// A [`Crew`]'s idle workers.
#[derive(Default)]
struct Roster {
	/// Most recently idle last: the longest idle run out their linger.
	idle:   Vec<Idle>,
	/// The traversal ended: workers leave instead of idling.
	closed: bool,
}

/// A worker waiting for a listing; `None` sends it away.
struct Idle {
	id:   ThreadId,
	hand: mpsc::SyncSender<Option<Job>>,
}

/// A listing for a [`Crew`] worker.
struct Job {
	target:  Target,
	spec:    ListSpec,
	/// Recycled buffer to list into.
	listing: Listing,
	/// Counts the listing in [`Cx::active`] until it is done or dropped.
	active:  Active,
	done:    oneshot::Sender<Finished>,
}

impl Crew {
	fn new(runtime: Handle) -> Self {
		Self { runtime, roster: Arc::default() }
	}

	/// Lists `job` on the most recently idle worker, else on a new one.
	fn submit(&self, job: Job) {
		let idle = self.roster.lock().idle.pop();
		if let Some(worker) = idle {
			// A listed worker keeps its receiver until it takes a message.
			worker
				.hand
				.send(Some(job))
				.expect("an idle worker waits for its listing");
			return;
		}
		let roster = Arc::clone(&self.roster);
		let runtime = self.runtime.clone();
		// Dropped unstarted (runtime shutdown), the job's sender tells the
		// traversal.
		drop(
			self
				.runtime
				.spawn_blocking(move || serve(&roster, &runtime, job)),
		);
	}
}

impl Drop for Crew {
	/// Sends the idle workers away; busy ones leave once done.
	fn drop(&mut self) {
		let idle = {
			let mut roster = self.roster.lock();
			roster.closed = true;
			std::mem::take(&mut roster.idle)
		};
		for worker in idle {
			worker
				.hand
				.send(None)
				.expect("an idle worker waits for its listing");
		}
	}
}

/// One [`Crew`] worker: lists `job`, then each listing handed to it while
/// idle, until none comes for [`LINGER`] or the crew closes.
fn serve(roster: &Mutex<Roster>, runtime: &Handle, mut job: Job) {
	let fs = Fs::native();
	let mut session = take_session(&fs);
	let id = thread::current().id();
	let (hand, jobs) = mpsc::sync_channel(1);
	loop {
		let outcome = job.run(&mut session, runtime);
		// Idle before the traversal learns the outcome, so the listing it
		// starts next finds this worker.
		let closed = {
			let mut roster = roster.lock();
			if !roster.closed {
				roster.idle.push(Idle { id, hand: hand.clone() });
			}
			roster.closed
		};
		if let Some((done, listed)) = outcome {
			// Withdrawn meanwhile: the listing is dropped.
			let _ = done.send(listed);
		}
		if closed {
			break;
		}
		let next = match jobs.recv_timeout(LINGER) {
			Ok(next) => next,
			Err(RecvTimeoutError::Timeout) => {
				let mut roster = roster.lock();
				if let Some(at) = roster.idle.iter().position(|idle| idle.id == id) {
					roster.idle.remove(at);
					break;
				}
				drop(roster);
				// Taken off the roster meanwhile: its message is on the way.
				jobs.recv().expect("the worker holds a sender")
			},
			Err(RecvTimeoutError::Disconnected) => unreachable!("the worker holds a sender"),
		};
		match next {
			Some(next) => job = next,
			None => break,
		}
	}
	give_session(&fs, session);
}

impl Job {
	/// Lists the directory unless the traversal withdrew it: the outcome (a
	/// panic included) and where it goes.
	fn run(
		self,
		session: &mut Session,
		runtime: &Handle,
	) -> Option<(oneshot::Sender<Finished>, Finished)> {
		let Self { target, spec, listing, active, done } = self;
		if done.is_closed() {
			return None;
		}
		let listed = catch_unwind(AssertUnwindSafe(|| {
			now(runtime, list(session, target.open(), &target.path, &spec, listing))
		}));
		if listed.is_err() {
			// A panic may have left the session mid-call.
			*session = Fs::native().session();
		}
		drop(active);
		Some((done, listed))
	}
}

/// Runs `fut`, a native filesystem call that never suspends, without a
/// scheduler round trip; `runtime` drives it should it suspend after all.
fn now<F: Future>(runtime: &Handle, fut: F) -> F::Output {
	let mut fut = pin!(fut);
	match fut.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
		Poll::Ready(out) => out,
		Poll::Pending => runtime.block_on(fut),
	}
}

/// The directories being listed, deepest last. Dropped deepest first, so
/// no frame releases a long ignore chain while ancestors still hold it.
struct Stack(Vec<Frame>);

impl Drop for Stack {
	fn drop(&mut self) {
		while self.0.pop().is_some() {}
	}
}

/// Directory handles the stack keeps open for relative child opens: the
/// root's and the deepest directories'. Past it the shallowest directory
/// below the root closes its handle and records its identity (device and
/// inode, or volume and file index). The walk takes the handle back when it
/// returns there, through its child's `..` ([`Cx::reopen`]), else by path
/// before it opens a subdirectory there ([`Cx::hold`]), each time only with
/// the recorded identity. So every directory opens relative to its parent
/// however deep the tree, and deep trees cannot exhaust descriptors. A host
/// directory whose identity cannot be read closes all the same, and its
/// remaining subdirectories fail instead of opening unchecked; provider
/// directories, which are paths, keep only this many and open again by path.
pub(crate) const MAX_OPEN_DIRS: usize = 64;

/// Where a [`Tree`] is in its traversal.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
	/// Nothing reported yet.
	Root,
	/// The root is reported (or not wanted); its listing is next.
	Init,
	/// Entries of the directories on the stack.
	Walk,
	/// The root's contents-first report, if wanted.
	Tail,
	Done,
}

/// What a [`Tree`] reports next, resolved against the paths in [`Cx`].
#[derive(Clone, Copy)]
enum Emit {
	Entry(Post),
	/// The error in [`Cx::error`].
	Error,
}

/// A directory just reported, whose descent waits for [`Tree::skip_dir`].
#[derive(Clone, Copy)]
struct Descent {
	/// Record of the directory in the top frame's listing.
	index:    usize,
	followed: bool,
	/// Identity of a followed link's target.
	target:   Option<FileId>,
	depth:    usize,
	saved:    (usize, usize),
}

/// What happens before the next event, once the last one is delivered.
#[derive(Clone, Copy)]
enum After {
	Nothing,
	/// The root was reported before its listing.
	Root,
	/// Descend into the reported directory.
	Descend(Descent),
	/// Restore the paths to these lengths.
	Restore((usize, usize)),
	/// Report `post`, then restore the paths.
	Post {
		post:    Post,
		restore: (usize, usize),
	},
}

/// What entering one entry came to.
enum Entered {
	/// Nothing to report; paths are restored.
	Next,
	Emit(Emit),
	/// Walk this directory next; the entry's path stays pushed.
	Push(Frame),
}

/// A serial depth-first traversal driven by the caller.
///
/// [`Tree::next`] yields events in [`TreeOptions`] order and
/// [`Tree::skip_dir`] prunes the directory just reported. Dropping it cancels
/// the traversal; it spends the task's coop budget per entry, so a raced
/// traversal (`select!`, timeout) gets cancelled even when no listing
/// suspends.
pub struct Tree {
	stack: Stack,
	cx:    Cx,
	phase: Phase,
	/// Kind, size, and mtime of the root.
	root:  Post,
}

impl Tree {
	/// Opens `root` for traversal under `opts`. Under [`Follow::Never`] a
	/// symlinked root is reported (if `emit_root`) and not descended.
	///
	/// # Errors
	/// [`WalkError::Root`] when `root` does not exist.
	pub async fn new(fs: &Fs, root: &Path, opts: &TreeOptions) -> Result<Self, WalkError> {
		let abs_root = absolute_root(fs, root);
		let mut session = take_session(fs);
		let root_error = |error| WalkError::Root { path: root.to_path_buf(), error };
		let follow_root = opts.follow != Follow::Never;
		let stat = match session.stat(&abs_root, follow_root).await {
			Ok(info) => Ok(info),
			// A dangling root link is reported as the link.
			Err(error) if follow_root && error.kind() == io::ErrorKind::NotFound => session
				.stat(&abs_root, false)
				.await
				.map_err(|_| root_error(error)),
			Err(error) => Err(root_error(error)),
		};
		let info = match stat {
			Ok(info) => info,
			Err(error) => {
				give_session(fs, session);
				return Err(error);
			},
		};
		let full = opts.detail == Detail::Full;
		let file_type = info.file_type;
		let phase = if file_type.is_none() || opts.max_depth.is_some_and(|max| opts.min_depth > max) {
			Phase::Done
		} else {
			Phase::Root
		};
		let file_type = file_type.unwrap_or(FileType::File);
		let fences = Fences::of(fs, &abs_root);
		let runtime = Handle::try_current().ok().filter(|_| fs.is_native());
		let workers = Options { workers: opts.workers, ..Options::default() }.parallelism(fs);
		let window = match runtime {
			Some(_) if workers > 1 && fences.remote_root() => REMOTE_WINDOW,
			Some(_) if workers > 1 => workers,
			_ => 0,
		};
		Ok(Self {
			stack: Stack(Vec::new()),
			phase,
			root: Post {
				file_type,
				depth: 0,
				size: (full && file_type == FileType::File).then_some(info.size),
				mtime: full.then_some(info.stamp.mtime),
			},
			cx: Cx {
				abs: abs_root.as_os_str().as_encoded_bytes().to_vec(),
				fs: fs.clone(),
				opts: opts.clone(),
				session: ManuallyDrop::new(session),
				root: abs_root,
				ignorer: None,
				root_dev: None,
				ancestors: Vec::new(),
				pool: Vec::new(),
				ign: Vec::new(),
				rel: Vec::new(),
				open_dirs: 0,
				error: None,
				after: After::Nothing,
				fences,
				crew: runtime.filter(|_| window > 0).map(Crew::new),
				window,
				active: Arc::default(),
				held: 0,
				exhausted: false,
				scratch: Vec::new(),
				#[cfg(test)]
				by_path: Arc::default(),
				#[cfg(test)]
				id_fault: None,
			},
		})
	}

	/// The next event; `None` once the traversal is complete.
	pub async fn next(&mut self) -> Option<Event<'_>> {
		let emit = self.advance().await?;
		Some(match emit {
			Emit::Entry(post) => Event::Entry(self.cx.entry(post)),
			Emit::Error => Event::Error(self.cx.error.as_ref().expect("an error was just recorded")),
		})
	}

	/// Do not descend into the directory [`Tree::next`] just reported (no
	/// effect for other entries or under `contents_first`).
	pub const fn skip_dir(&mut self) {
		match self.cx.after {
			After::Descend(descent) => self.cx.after = After::Restore(descent.saved),
			After::Root => {
				self.cx.after = After::Nothing;
				self.phase = Phase::Done;
			},
			_ => {},
		}
	}

	/// Directories the traversal opened by path so far.
	#[cfg(test)]
	pub(crate) fn opened_by_path(&self) -> usize {
		self.cx.by_path.load(Ordering::Relaxed)
	}

	/// Directory handles the stack holds open.
	#[cfg(test)]
	pub(crate) fn open_handles(&self) -> usize {
		self
			.stack
			.0
			.iter()
			.filter(|frame| frame.dir.is_some())
			.count()
	}

	/// Makes the identity read of the directory at walk-relative path `rel`
	/// fail when the window closes it.
	#[cfg(all(test, unix))]
	pub(crate) fn fail_identity_of(&mut self, rel: &str) {
		self.cx.id_fault = Some(rel.as_bytes().to_vec());
	}

	/// Runs the traversal to the next report.
	async fn advance(&mut self) -> Option<Emit> {
		loop {
			match std::mem::replace(&mut self.cx.after, After::Nothing) {
				After::Nothing | After::Root => {},
				After::Restore((rel, abs)) => self.cx.restore(rel, abs),
				After::Post { post, restore } => {
					self.cx.after = After::Restore(restore);
					return Some(Emit::Entry(post));
				},
				After::Descend(descent) => {
					let parent = self
						.stack
						.0
						.last_mut()
						.expect("a reported directory has a parent");
					let ahead = self.cx.take_ahead(parent, descent.index);
					let listed = self
						.cx
						.list_child(
							parent,
							ahead,
							descent.followed,
							descent.index,
							descent.target,
							descent.depth,
							None,
							descent.saved,
						)
						.await;
					match listed {
						Ok(Some(frame)) => self.push(frame).await,
						Ok(None) => self.cx.restore(descent.saved.0, descent.saved.1),
						Err(error) => return Some(self.cx.error(error, None, descent.saved)),
					}
				},
			}
			match self.phase {
				Phase::Done => return None,
				Phase::Root => {
					self.phase = Phase::Init;
					if self.cx.opts.emit_root
						&& self.cx.opts.min_depth == 0
						&& !self.cx.opts.contents_first
					{
						self.cx.after = After::Root;
						return Some(Emit::Entry(self.root));
					}
				},
				Phase::Init => {
					self.phase = Phase::Tail;
					if self.root.file_type == FileType::Dir && self.cx.opts.max_depth != Some(0) {
						match self.cx.open_root().await {
							Ok(frame) => {
								self.push(frame).await;
								self.phase = Phase::Walk;
							},
							Err(error) => {
								let saved = (0, self.cx.abs.len());
								return Some(self.cx.error(error, None, saved));
							},
						}
					}
				},
				Phase::Walk => {
					if !self.cx.exhausted && self.cx.room() {
						self.cx.read_ahead(&mut self.stack.0);
					}
					let Some(frame) = self.stack.0.last_mut() else {
						self.phase = Phase::Tail;
						continue;
					};
					if frame.next == frame.listing.len() {
						let frame = self.stack.0.pop().expect("the loop holds a frame");
						if let Some(parent) = self.stack.0.last_mut() {
							self.cx.reopen(parent, &frame).await;
						}
						if let Some(emit) = self.cx.close(frame) {
							return Some(emit);
						}
						continue;
					}
					let index = frame.next;
					frame.next += 1;
					// Native listings never suspend: spend the task's coop budget
					// so a racing cancellation (`select!`, timeout, abort) and
					// other tasks still get the worker.
					consume_budget().await;
					let parent = self.stack.0.last_mut().expect("the loop holds a frame");
					match self.cx.enter(parent, index).await {
						Entered::Next => {},
						Entered::Emit(emit) => return Some(emit),
						Entered::Push(frame) => self.push(frame).await,
					}
				},
				Phase::Tail => {
					self.phase = Phase::Done;
					if self.cx.opts.emit_root
						&& self.cx.opts.min_depth == 0
						&& self.cx.opts.contents_first
					{
						return Some(Emit::Entry(self.root));
					}
				},
			}
		}
	}

	/// Pushes `frame`, the new deepest directory. Past [`MAX_OPEN_DIRS`] open
	/// directories the shallowest one below the root that keeps one closes it.
	/// A host directory records its identity first, to check the handle the
	/// walk takes back, or records that the read failed so [`Cx::hold`] refuses
	/// its remaining subdirectories instead of opening it unchecked; a provider
	/// directory records none and [`Cx::hold`] opens it again by path.
	async fn push(&mut self, frame: Frame) {
		let stack = &mut self.stack.0;
		stack.push(frame);
		if self.cx.open_dirs <= MAX_OPEN_DIRS {
			return;
		}
		// The frames without a handle are the shallowest below the root: they
		// give it up shallowest first and take it back deepest first.
		let index = 1 + stack[1..].partition_point(|frame| frame.dir.is_none());
		let frame = &mut stack[index];
		let Some(dir) = frame.dir.take() else {
			return;
		};
		self.cx.open_dirs -= 1;
		if self.cx.fs.is_native() {
			let read = self.cx.session.identify_dir(&dir).await;
			#[cfg(test)]
			let read = match self.cx.injected_identity_failure(frame.own_rel) {
				Some(error) => Err(error),
				None => read,
			};
			frame.reopen = match read {
				Ok(id) => Reopen::Checked(id),
				Err(error) => Reopen::Unidentified(error.kind()),
			};
		}
	}
}

impl Drop for Tree {
	fn drop(&mut self) {
		// SAFETY: the session is taken exactly once, here, and not used again.
		let session = unsafe { ManuallyDrop::take(&mut self.cx.session) };
		give_session(&self.cx.fs, session);
	}
}

/// Everything a traversal needs besides the stack of directories.
struct Cx {
	fs:        Fs,
	opts:      TreeOptions,
	session:   ManuallyDrop<Session>,
	/// Absolute root.
	root:      PathBuf,
	ignorer:   Option<Ignorer>,
	root_dev:  Option<FileId>,
	/// Identities of the open directories under [`Follow::Always`].
	ancestors: Vec<FileId>,
	/// Recycled listings.
	pool:      Vec<Listing>,
	ign:       Vec<u8>,
	/// Walk-relative path of the current entry.
	rel:       Vec<u8>,
	/// Absolute path of the current entry (encoded `OsStr` bytes).
	abs:       Vec<u8>,
	open_dirs: usize,
	/// The failure [`Emit::Error`] reports.
	error:     Option<DirError>,
	after:     After,
	/// Network mounts not descended into.
	fences:    Fences,
	/// Runs read-ahead listings; `None` when none are read ahead (providers,
	/// outside tokio, one worker).
	crew:      Option<Crew>,
	/// Most listings running ahead of the traversal; 0 reads none ahead.
	window:    usize,
	/// Read-ahead listings running.
	active:    Arc<AtomicUsize>,
	/// [`Ahead`]s held by the stack's frames.
	held:      usize,
	/// Every subdirectory of the stack's frames was considered for reading
	/// ahead; a new frame brings more.
	exhausted: bool,
	/// Walk-relative path of a subdirectory considered for reading ahead.
	scratch:   Vec<u8>,
	/// Counts directory opens by path.
	#[cfg(test)]
	by_path:   Arc<AtomicUsize>,
	/// Walk-relative path of a directory whose identity read fails.
	#[cfg(test)]
	id_fault:  Option<Vec<u8>>,
}

/// `bytes` (built from encoded `OsStr` pieces) as a path.
fn as_path(bytes: &[u8]) -> &Path {
	// SAFETY: every byte string passed here concatenates encoded `OsStr`
	// data, ASCII separators, and raw listed names.
	Path::new(unsafe { OsStr::from_encoded_bytes_unchecked(bytes) })
}

/// What opening a subdirectory of a lost directory fails with.
fn moved() -> io::Error {
	io::Error::other("the directory was moved or replaced during the walk")
}

/// What opening a subdirectory fails with when the window closed its parent
/// without reading the parent's identity.
fn unidentified(kind: io::ErrorKind) -> io::Error {
	io::Error::new(kind, "the directory's identity could not be read when the window closed it")
}

fn record_name<'n>(names: &'n [u8], record: &Record) -> &'n [u8] {
	let start = record.name_off as usize;
	&names[start..start + record.name_len as usize]
}

impl Cx {
	/// The report of `post` at the current paths.
	fn entry(&self, post: Post) -> TreeEntry<'_> {
		TreeEntry {
			path:      &self.rel,
			abs:       as_path(&self.abs),
			file_type: post.file_type,
			depth:     post.depth,
			size:      post.size,
			mtime:     post.mtime,
		}
	}

	/// The identity read failure a test asked for the directory whose
	/// walk-relative path is the first `own_rel` bytes of [`Cx::rel`].
	#[cfg(test)]
	fn injected_identity_failure(&self, own_rel: usize) -> Option<io::Error> {
		let fault = self.id_fault.as_deref()?;
		if fault != &self.rel[..own_rel] {
			return None;
		}
		Some(io::Error::other("an identity read failed"))
	}

	/// Truncates the paths to the lengths in effect before an entry.
	fn restore(&mut self, rel: usize, abs: usize) {
		self.rel.truncate(rel);
		self.abs.truncate(abs);
	}

	/// Nothing to report for the entry at `saved`: restores the paths.
	fn finish(&mut self, saved: (usize, usize)) -> Entered {
		self.restore(saved.0, saved.1);
		Entered::Next
	}

	/// Records a failure at the current path to report, then `owed` (if any)
	/// and the path restore to `saved`.
	fn error(&mut self, error: io::Error, owed: Option<Post>, saved: (usize, usize)) -> Emit {
		self.error = Some(DirError { path: as_path(&self.abs).to_path_buf(), error });
		self.after = match owed {
			Some(post) => After::Post { post, restore: saved },
			None => After::Restore(saved),
		};
		Emit::Error
	}

	/// Opens and lists the root into its frame.
	async fn open_root(&mut self) -> io::Result<Frame> {
		if self.opts.same_file_system {
			self.root_dev = self.session.identify(&self.root).await.ok();
		}
		let inherited = if self.opts.gitignore {
			let sources = Sources { vcs: true, custom: None, parents: true };
			let (ignorer, frame) =
				Ignorer::new(&mut self.session, &self.fs, &self.root, sources).await;
			self.ignorer = Some(ignorer);
			frame
		} else {
			None
		};
		let saved = (0, self.abs.len());
		let dir = self.session.open_dir(&self.root).await?;
		let spec = self.spec(0, 0, None);
		let listing = self.pool.pop().unwrap_or_default();
		let listed = list(&mut self.session, Open::Opened(dir), &self.root, &spec, listing)
			.await?
			.expect("a listing without a device check is never skipped");
		Ok(self.frame(listed, 0, inherited.as_ref(), None, saved))
	}

	/// Finishes a fully walked directory: its contents-first report, if any.
	fn close(&mut self, frame: Frame) -> Option<Emit> {
		let Frame { listing, ahead, dir, post, ancestor, rel_len, abs_len, .. } = frame;
		self.release(ahead.len());
		drop(ahead);
		self.pool.push(listing);
		if dir.is_some() {
			self.open_dirs -= 1;
		}
		drop(dir);
		if ancestor {
			self.ancestors.pop();
		}
		if let Some(post) = post {
			self.after = After::Restore((rel_len, abs_len));
			return Some(Emit::Entry(post));
		}
		self.restore(rel_len, abs_len);
		None
	}

	/// Gives `parent`, which the walk returns to from `child`, back the handle
	/// the window closed, through `child`'s `..` when that has the identity
	/// `parent` recorded. Otherwise [`Cx::hold`] opens it by path, should the
	/// walk open one of its subdirectories.
	async fn reopen(&mut self, parent: &mut Frame, child: &Frame) {
		if parent.dir.is_some() {
			return;
		}
		let (Reopen::Checked(id), Some(dir)) = (parent.reopen, child.dir.as_deref()) else {
			return;
		};
		let Ok(up) = self.session.open_parent(dir) else {
			return;
		};
		if self.session.identify_dir(&up).await.ok() == Some(id) {
			parent.dir = Some(Arc::new(up));
			self.open_dirs += 1;
			self.exhausted = false;
		}
	}

	/// Gives `parent` back the handle the window closed, when [`Cx::reopen`]
	/// did not, before the walk opens one of its subdirectories: by path, and
	/// taken only with the identity `parent` recorded. A provider directory is
	/// opened again by path with no check. A host directory whose identity
	/// could not be read when the window closed it is not opened again: each
	/// remaining subdirectory fails with that error, a link followed under
	/// [`Follow::Always`] included. An open that fails fails only the
	/// subdirectory being entered, and the next one tries again. Another
	/// directory there means `parent` was moved or replaced while the walk was
	/// below it: it is lost, and no subdirectory of it is opened, a link
	/// followed under [`Follow::Always`] included.
	async fn hold(&mut self, parent: &mut Frame) -> io::Result<()> {
		if parent.dir.is_some() {
			return Ok(());
		}
		let expected = match parent.reopen {
			Reopen::Lost => return Err(moved()),
			Reopen::Unidentified(kind) => return Err(unidentified(kind)),
			Reopen::Checked(id) => Some(id),
			Reopen::Unchecked => None,
		};
		#[cfg(test)]
		self.by_path.fetch_add(1, Ordering::Relaxed);
		let dir = self
			.session
			.open_dir(as_path(&self.abs[..parent.own_abs]))
			.await?;
		if let Some(id) = expected
			&& self.session.identify_dir(&dir).await? != id
		{
			parent.reopen = Reopen::Lost;
			return Err(moved());
		}
		parent.dir = Some(Arc::new(dir));
		self.open_dirs += 1;
		self.exhausted = false;
		Ok(())
	}

	/// Accounts for `count` [`Ahead`]s leaving the stack.
	const fn release(&mut self, count: usize) {
		self.held -= count;
	}

	/// Whether another listing may start ahead of the traversal.
	fn room(&self) -> bool {
		self.held < MAX_HELD && self.active.load(Ordering::Relaxed) < self.window
	}

	/// The read-ahead of `parent`'s `index`th record, if any; earlier ones
	/// are dropped, as the traversal has passed them.
	fn take_ahead(&mut self, parent: &mut Frame, index: usize) -> Option<Ahead> {
		let mut released = 0;
		let mut taken = None;
		while let Some(ahead) = parent.ahead.pop_front_if(|ahead| ahead.index <= index) {
			released += 1;
			if ahead.index == index {
				taken = Some(ahead);
				break;
			}
		}
		self.release(released);
		taken
	}

	/// Starts listing the subdirectories the traversal will descend into
	/// next while there is [`Cx::room`]: the deepest directory's first, each
	/// directory's in record order, relative to its handle. A directory that
	/// gave its handle up to the window lists none ahead.
	fn read_ahead(&mut self, stack: &mut [Frame]) {
		for frame in stack.iter_mut().rev() {
			let Some(dir) = &frame.dir else {
				continue;
			};
			let depth = frame.depth + 1;
			let mut index = if self.opts.max_depth.is_some_and(|max| depth >= max) {
				frame.listing.len()
			} else {
				frame.scan.max(frame.next)
			};
			while index < frame.listing.len() {
				if !self.room() {
					frame.scan = index;
					return;
				}
				let record = frame.listing.records()[index];
				index += 1;
				let name = frame.listing.name(&record);
				if record.file_type != FileType::Dir || !self.descends(frame, name) {
					continue;
				}
				let listed =
					self.list_ahead(Arc::clone(dir), frame.own_abs, name, depth, record.children);
				frame.ahead.push_back(Ahead { index: index - 1, listed });
				self.held += 1;
			}
			frame.scan = index;
		}
		self.exhausted = true;
	}

	/// Whether the traversal descends into `frame`'s listed subdirectory
	/// `name`, as far as names, fences, and ignore files tell.
	fn descends(&mut self, frame: &Frame, name: &[u8]) -> bool {
		if pruned(name, self.opts.hidden, self.opts.skip_git, self.opts.skip_node_modules) {
			return false;
		}
		self.scratch.clear();
		self.scratch.extend_from_slice(&self.rel[..frame.own_rel]);
		if !self.scratch.is_empty() {
			self.scratch.push(b'/');
		}
		self.scratch.extend_from_slice(name);
		!self.fences.contains(&self.scratch)
			&& !self.ignorer.as_ref().is_some_and(|ignorer| {
				ignorer.ignored(frame.ignore.as_deref(), &self.scratch, true, &mut self.ign)
			})
	}

	/// Lists the subdirectory `name` at `depth` of the open `parent` (whose
	/// absolute path is the first `own_abs` bytes of [`Cx::abs`]) on the
	/// read-ahead [`Crew`].
	fn list_ahead(
		&mut self,
		parent: Arc<Dir>,
		own_abs: usize,
		name: &[u8],
		depth: usize,
		children: u32,
	) -> oneshot::Receiver<Finished> {
		let (done, listed) = oneshot::channel();
		let job = Job {
			target: Target {
				parent,
				path: child_path(&self.abs[..own_abs], name),
				name_len: name.len(),
			},
			spec: self.spec(depth, children, self.root_dev),
			listing: self.pool.pop().unwrap_or_default(),
			active: Active::start(&self.active),
			done,
		};
		self
			.crew
			.as_ref()
			.expect("read-ahead runs on a runtime")
			.submit(job);
		listed
	}

	/// How to list a directory at `depth` with `children` entries (0 when
	/// unknown), unless it lies off `device`.
	fn spec(&self, depth: usize, children: u32, device: Option<FileId>) -> ListSpec {
		ListSpec {
			detail: self.detail(depth),
			children,
			order: self.opts.order,
			ignores: self.ignorer.as_ref().map(Ignorer::sources),
			device,
			identify: self.opts.follow == Follow::Always,
			#[cfg(test)]
			by_path: Arc::clone(&self.by_path),
		}
	}

	/// The frame of a directory listed at `depth`, at the current paths.
	fn frame(
		&mut self,
		listed: Listed,
		depth: usize,
		parent_ignore: Option<&Arc<IgnoreFrame>>,
		post: Option<Post>,
		saved: (usize, usize),
	) -> Frame {
		let Listed { dir, listing, names, ignores, id } = listed;
		let ignore = if self.ignorer.is_some() {
			ignores.frame(parent_ignore, names, &self.rel)
		} else {
			None
		};
		if let Some(id) = id {
			self.ancestors.push(id);
		}
		self.open_dirs += 1;
		self.exhausted = false;
		Frame {
			listing,
			next: 0,
			scan: 0,
			ahead: VecDeque::new(),
			depth,
			ignore,
			dir: Some(Arc::new(dir)),
			reopen: Reopen::Unchecked,
			own_rel: self.rel.len(),
			own_abs: self.abs.len(),
			rel_len: saved.0,
			abs_len: saved.1,
			post,
			ancestor: id.is_some(),
		}
	}

	/// Visits the `index`th entry of `parent`.
	async fn enter(&mut self, parent: &mut Frame, index: usize) -> Entered {
		let record = parent.listing.records()[index];
		let name = parent.listing.name(&record);
		if pruned(name, self.opts.hidden, self.opts.skip_git, self.opts.skip_node_modules) {
			return Entered::Next;
		}
		let saved = (self.rel.len(), self.abs.len());
		self.push_name(name);
		self.enter_pushed(parent, index, record, saved).await
	}

	async fn enter_pushed(
		&mut self,
		parent: &mut Frame,
		index: usize,
		record: Record,
		saved: (usize, usize),
	) -> Entered {
		let depth = parent.depth + 1;
		let (mut file_type, mut size, mut mtime) = (record.file_type, record.size, record.mtime);
		let followed = file_type == FileType::Symlink && self.opts.follow == Follow::Always;
		if followed {
			match self.session.stat(as_path(&self.abs), true).await {
				Err(error) => return Entered::Emit(self.error(error, None, saved)),
				Ok(info) => {
					let Some(target) = info.file_type else {
						return self.finish(saved);
					};
					file_type = target;
					if self.detail(parent.depth) == Detail::Full {
						size = (target == FileType::File).then_some(info.size);
						mtime = Some(info.stamp.mtime);
					}
				},
			}
		}
		let is_dir = file_type == FileType::Dir;
		if let Some(ignorer) = &self.ignorer {
			let exempt = matches!(file_type, FileType::File | FileType::Symlink)
				&& self
					.opts
					.unignored_name
					.is_some_and(|unignored| unignored.as_bytes() == parent.listing.name(&record));
			if !exempt && ignorer.ignored(parent.ignore.as_deref(), &self.rel, is_dir, &mut self.ign) {
				return self.finish(saved);
			}
		}
		let mut target = None;
		if followed && is_dir {
			match self.session.identify(as_path(&self.abs)).await {
				Err(error) => return Entered::Emit(self.error(error, None, saved)),
				Ok(id) if self.ancestors.contains(&id) => {
					let error = io::Error::other("filesystem loop detected");
					return Entered::Emit(self.error(error, None, saved));
				},
				Ok(id) => target = Some(id),
			}
		}
		let reported = depth >= self.opts.min_depth;
		let report = Post { file_type, depth, size, mtime };
		let descend = is_dir
			&& self.opts.max_depth.is_none_or(|max| depth < max)
			&& !self.fences.contains(&self.rel);
		if reported && !self.opts.contents_first {
			self.after = if descend {
				After::Descend(Descent { index, followed, target, depth, saved })
			} else {
				After::Restore(saved)
			};
			return Entered::Emit(Emit::Entry(report));
		}
		let post = (reported && self.opts.contents_first).then_some(report);
		if descend {
			let ahead = self.take_ahead(parent, index);
			let listed = self
				.list_child(parent, ahead, followed, index, target, depth, post, saved)
				.await;
			match listed {
				Ok(Some(frame)) => return Entered::Push(frame),
				Ok(None) => {},
				Err(error) => return Entered::Emit(self.error(error, post, saved)),
			}
		}
		match post {
			Some(post) => {
				self.after = After::Restore(saved);
				Entered::Emit(Emit::Entry(post))
			},
			None => self.finish(saved),
		}
	}

	/// Opens and lists the directory at record `index` of `parent`, relative
	/// to `parent`'s handle (by path when `followed`), or takes its
	/// read-ahead; `None` when it lies on another filesystem than the root. A
	/// `parent` that gave its handle up to the window first takes it back
	/// ([`Cx::hold`]), or fails with the reason it could not.
	#[expect(clippy::too_many_arguments, reason = "everything one entry decided")]
	async fn list_child(
		&mut self,
		parent: &mut Frame,
		ahead: Option<Ahead>,
		followed: bool,
		index: usize,
		target: Option<FileId>,
		depth: usize,
		post: Option<Post>,
		saved: (usize, usize),
	) -> io::Result<Option<Frame>> {
		let listed = if let Some(ahead) = ahead {
			match ahead.listed.await {
				Ok(Ok(listed)) => listed?,
				Ok(Err(panic)) => std::panic::resume_unwind(panic),
				// The runtime dropped the worker unstarted.
				Err(dropped) => return Err(io::Error::other(dropped)),
			}
		} else {
			// A followed link's target is identified already.
			let device = match (self.root_dev, target) {
				(Some(root), Some(id)) if id.dev != root.dev || id.native != root.native => {
					return Ok(None);
				},
				(root, None) => root,
				(_, Some(_)) => None,
			};
			self.hold(parent).await?;
			let record = parent.listing.records()[index];
			let spec = self.spec(depth, record.children, device);
			let listing = self.pool.pop().unwrap_or_default();
			let open = match (&parent.dir, followed) {
				(Some(dir), false) => Open::Child(dir, parent.listing.name(&record)),
				_ => Open::Path(as_path(&self.abs)),
			};
			list(&mut self.session, open, as_path(&self.abs), &spec, listing).await?
		};
		Ok(listed.map(|listed| self.frame(listed, depth, parent.ignore.as_ref(), post, saved)))
	}

	/// Listing detail for a directory at `depth`.
	fn detail(&self, depth: usize) -> Detail {
		if self.opts.detail_max_depth.is_some_and(|max| depth >= max) {
			Detail::Minimal
		} else {
			self.opts.detail
		}
	}

	/// Appends the child `name` to the current paths.
	fn push_name(&mut self, name: &[u8]) {
		if !self.rel.is_empty() {
			self.rel.push(b'/');
		}
		self.rel.extend_from_slice(name);
		if self.fs.is_native() {
			if !self.abs.last().is_some_and(|&byte| is_separator(byte)) {
				self.abs.push(SEP);
			}
			self.abs.extend_from_slice(name);
		} else {
			// URL children append one percent-encoded segment, keeping the
			// parent spelling as a prefix.
			self.abs = self
				.fs
				.join(as_path(&self.abs), name)
				.into_os_string()
				.into_encoded_bytes();
		}
	}
}
