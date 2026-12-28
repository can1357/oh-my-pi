//! Engine file descriptors: refcounted fd objects shared by `dup`, subshell
//! fd tables and host callouts.

use std::{
	fmt, io,
	sync::{
		Arc,
		atomic::{AtomicU8, AtomicUsize, Ordering},
	},
	task::{Context, Poll},
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::bash::{
	fs::{File, FileKind},
	host::{OsHandle, StdFd},
	mem::MemFile,
};

/// Shared handle to one engine fd object.
///
/// Handed to hosts in [`ToolCall::stdio`](crate::bash::ToolCall::stdio) and
/// [`Invocation::stdio`](crate::bash::Invocation::stdio) so a callout or native
/// task reads and writes the same object the shell does (a pipe, a redirected
/// file, the shell's own stdout). Every operation is non-blocking; poll with
/// the waker of the task doing the I/O. `Send + Sync`.
#[derive(Clone)]
pub struct FdRef(Arc<FdObj>);

const _: () = assert!(size_of::<FdRef>() == size_of::<usize>(), "FdRef must remain one thin Arc");

/// Internal flag: a trace-only wrapper, never a persisted descriptor flag.
const OUTPUT_TAGGED: u8 = 1 << 7;

pub struct FdObj {
	state:   Mutex<FdState>,
	origin:  FdOrigin,
	/// [`FdFlags`] bits.
	flags:   AtomicU8,
	/// Buffered readers that may still seek back over unread input.
	rewinds: AtomicUsize,
}

/// Per-descriptor flags of an fd object ([`FdRef::flags`]).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FdFlags(u8);

impl FdFlags {
	/// Close on exec (`FD_CLOEXEC`): externals do not inherit it (zsh
	/// `sysopen -o cloexec`, `zsystem flock` without `-e`).
	pub const CLOEXEC: Self = Self(1);
	/// Holds a `zsystem flock` lock (zsh `FDT_FLOCK`): `zsystem flock -u`
	/// closes only such fds.
	pub const FLOCK: Self = Self(1 << 1);
	/// No flag.
	pub const NONE: Self = Self(0);

	/// Union of two flag sets.
	#[must_use]
	pub const fn with(self, other: Self) -> Self {
		Self(self.0 | other.0)
	}

	/// Whether every flag of `other` is set.
	pub const fn contains(self, other: Self) -> bool {
		self.0 & other.0 == other.0
	}
}

/// A host reading an engine object ahead of the shell ([`FdRef::read_ahead`]).
///
/// Externals that share the object read an OS pipe the host fills from it, so
/// the object's next bytes may lie in there, unread.
pub trait ReadAhead: Send + Sync {
	/// The shell's own read of the object: what the host took out and no
	/// external has read yet, then what the object still holds
	/// ([`FdRef::poll_held`]).
	fn poll_read(&self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>>;

	/// The shell's own seek of the object ([`FdRef::seek_held`]), from where
	/// its next read would start. The externals read on from the new offset.
	fn seek(&self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64>;

	/// Recheck end of file after the last buffered rewind guard drops.
	fn resume_eof(&self);

	/// Stop, giving back what no external has read
	/// ([`FdRef::end_read_ahead`]).
	fn end(&self);
}

enum FdState {
	Open(Box<dyn File>),
	/// Allocated only for an observed final-capture handle. Neither the
	/// ordinary fd object nor its thin public handle carries an inline tag.
	Tagged(Box<TaggedOutput>),
	/// An object while a host reads it ahead of the shell.
	Ahead(Box<Ahead>),
	/// An engine memory object (pipe end, document, capture): it keeps its
	/// type so externalize can image it and restore rebuild it.
	Mem(MemFile),
	/// The object could not survive a restore: reads hit EOF, writes `EBADF`.
	Lost,
	Closed,
}

struct Ahead {
	object: FdState,
	host:   Arc<dyn ReadAhead>,
}

/// A buffered reader's right to return bytes before an external sees EOF.
struct Rewind(FdRef);

impl Drop for Rewind {
	fn drop(&mut self) {
		let fd = &self.0.0;
		if fd.rewinds.fetch_sub(1, Ordering::Relaxed) != 1 {
			return;
		}
		let host = match &*fd.state.lock() {
			FdState::Ahead(a) => Arc::clone(&a.host),
			_ => return,
		};
		host.resume_eof();
	}
}

/// Where an fd object came from; decides how it is rebuilt by `restore`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum FdOrigin {
	/// The shell's own standard stream, re-acquired with
	/// [`Host::stdio`](crate::bash::Host::stdio).
	Std(StdFd),
	/// A host-supplied file (per-run stdio, a redirection target); lost on
	/// restore.
	Host,
	/// An in-memory object (pipe, here-document, capture); imaged by
	/// externalize and rebuilt by restore.
	Mem,
	/// No object.
	Closed,
}

/// Error of I/O on a closed or lost fd (`EBADF`).
#[derive(Debug, thiserror::Error)]
#[error("Bad file descriptor")]
pub struct BadFd;

fn bad_fd() -> io::Error {
	io::Error::other(BadFd)
}

impl FdState {
	/// The object itself, whether or not a host reads it ahead.
	fn object(&self) -> &Self {
		match self {
			Self::Ahead(a) => &a.object,
			object => object,
		}
	}

	fn file(&mut self) -> Option<&mut dyn File> {
		match self {
			Self::Open(f) => Some(f.as_mut()),
			Self::Tagged(f) => Some(f.as_mut()),
			Self::Ahead(a) => a.object.file(),
			Self::Mem(m) => Some(m as &mut dyn File),
			Self::Lost | Self::Closed => None,
		}
	}

	fn file_ref(&self) -> Option<&dyn File> {
		match self {
			Self::Open(f) => Some(f.as_ref()),
			Self::Tagged(f) => Some(f.as_ref()),
			Self::Ahead(a) => a.object.file_ref(),
			Self::Mem(m) => Some(m as &dyn File),
			Self::Lost | Self::Closed => None,
		}
	}

	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		match self.file() {
			Some(f) => f.poll_read(cx, buf),
			None => Poll::Ready(Ok(0)),
		}
	}

	fn seek(&mut self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64> {
		match self.file() {
			Some(f) => f.seek(pos),
			None => Err(bad_fd()),
		}
	}
}

impl FdRef {
	fn new(state: FdState, origin: FdOrigin, flags: u8) -> Self {
		Self(Arc::new(FdObj {
			state: Mutex::new(state),
			origin,
			flags: AtomicU8::new(flags),
			rewinds: AtomicUsize::new(0),
		}))
	}

	pub(crate) fn open(file: Box<dyn File>, origin: FdOrigin) -> Self {
		Self::new(FdState::Open(file), origin, 0)
	}

	/// An fd for an engine memory object.
	pub(crate) fn mem(file: impl Into<MemFile>) -> Self {
		Self::new(FdState::Mem(file.into()), FdOrigin::Mem, 0)
	}

	/// Identity of the fd object (shared by every slot holding this handle).
	pub(crate) fn key(&self) -> usize {
		if self.is_tagged() {
			return self.untagged().key();
		}
		Arc::as_ptr(&self.0).addr()
	}

	/// `f` applied to the memory object this fd holds, if it holds one.
	pub(crate) fn with_mem<R>(&self, f: impl FnOnce(&MemFile) -> R) -> Option<R> {
		match self.0.state.lock().object() {
			FdState::Mem(m) => Some(f(m)),
			_ => None,
		}
	}

	/// A handle on a host file outside any shell, for tests that hand engine
	/// objects to a host directly (the sys spawner's pump tests).
	pub fn from_file(file: Box<dyn File>) -> Self {
		Self::open(file, FdOrigin::Host)
	}

	pub(crate) fn closed() -> Self {
		Self::new(FdState::Closed, FdOrigin::Closed, 0)
	}

	pub(crate) fn lost(origin: FdOrigin) -> Self {
		Self::new(FdState::Lost, origin, 0)
	}

	/// A handle that does not keep the object alive: whether some fd still
	/// holds it ([`FdWeak::is_alive`]).
	pub(crate) fn downgrade(&self) -> FdWeak {
		if self.is_tagged() {
			return self.untagged().downgrade();
		}
		FdWeak(Arc::downgrade(&self.0))
	}

	/// The descriptor flags ([`FdFlags`]); none unless set with
	/// [`Self::set_flags`].
	pub fn flags(&self) -> FdFlags {
		let flags = self.0.flags.load(Ordering::Relaxed);
		if flags & OUTPUT_TAGGED != 0 {
			return self.untagged().flags();
		}
		FdFlags(flags)
	}

	/// Replace the descriptor flags.
	pub fn set_flags(&self, flags: FdFlags) {
		if self.is_tagged() {
			self.untagged().set_flags(flags);
		} else {
			self.0.flags.store(flags.0, Ordering::Relaxed);
		}
	}

	pub(crate) fn origin(&self) -> FdOrigin {
		self.0.origin
	}

	/// Reposition (`read` gives back what it over-read on seekable files).
	pub fn seek(&self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64> {
		let host = match &mut *self.0.state.lock() {
			FdState::Ahead(a) => Arc::clone(&a.host),
			object => return object.seek(pos),
		};
		// Unlocked: the host locks its own state before this object.
		host.seek(pos)
	}

	/// [`Self::seek`] of the object itself, whose offset is past what a host
	/// read ahead ([`Self::read_ahead`]).
	pub fn seek_held(&self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64> {
		self.0.state.lock().seek(pos)
	}

	/// Keep the external feed's writer open while the caller may rewind.
	/// The guard belongs to the fd: a feed can start after buffering begins.
	pub(crate) fn hold_rewind(&self) -> Option<omp_vfs::RewindGuard> {
		self.seek_held(io::SeekFrom::Current(0)).ok()?;
		self.0.rewinds.fetch_add(1, Ordering::Relaxed);
		Some(Box::new(Rewind(self.clone())))
	}

	/// Whether a buffered reader may still return bytes to the feed.
	pub(crate) fn may_rewind(&self) -> bool {
		self.0.rewinds.load(Ordering::Relaxed) != 0
	}

	/// Whether a host reads this object ahead of the shell
	/// ([`Self::read_ahead`]).
	pub fn is_read_ahead(&self) -> bool {
		matches!(&*self.0.state.lock(), FdState::Ahead(_))
	}

	/// Let `host` read this object ahead of the shell, for externals that
	/// share it: until [`Self::end_read_ahead`], [`Self::poll_read`] and
	/// [`Self::seek`] ask `host`, which uses the object itself through
	/// [`Self::poll_held`] and [`Self::seek_held`]. A read-ahead already in
	/// place ends first.
	pub fn read_ahead(&self, host: Arc<dyn ReadAhead>) {
		loop {
			let old = {
				let mut state = self.0.state.lock();
				if let FdState::Ahead(a) = &*state {
					Arc::clone(&a.host)
				} else {
					let object = std::mem::replace(&mut *state, FdState::Closed);
					*state = FdState::Ahead(Box::new(Ahead { object, host }));
					return;
				}
			};
			old.end();
		}
	}

	/// The host stops reading this object ahead. `unread`, what it took and
	/// no external read, goes back in front of the object's unread data in
	/// one step with that, so the next reader (another external, a builtin)
	/// sees it as with one kernel pipe. A memory pipe's read end pushes the
	/// bytes ahead of what it buffers (beyond its capacity if need be) and
	/// wakes its waiters; another seekable object seeks back by their length.
	///
	/// # Errors
	///
	/// `Unsupported` (or the object's seek error) for any other object, and
	/// `EBADF` for a closed or lost one: the bytes are lost.
	pub fn end_read_ahead(&self, unread: &[u8]) -> io::Result<()> {
		let mut state = self.0.state.lock();
		if let FdState::Ahead(a) = &mut *state {
			let object = std::mem::replace(&mut a.object, FdState::Closed);
			*state = object;
		}
		if unread.is_empty() {
			return Ok(());
		}
		if let FdState::Mem(MemFile::PipeRead(r)) = &*state {
			r.unread(unread);
			return Ok(());
		}
		let back =
			i64::try_from(unread.len()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
		state
			.seek(crate::bash::fs::SeekFrom::Current(-back))
			.map(drop)
	}

	/// A new handle to a duplicate of the underlying object (a pipe end
	/// keeps the pipe open while any duplicate lives).
	pub fn dup(&self) -> io::Result<Self> {
		match self.0.state.lock().object() {
			FdState::Open(f) => Ok(Self::open(f.dup()?, self.0.origin)),
			FdState::Tagged(f) => Ok(f.base.dup()?.with_tag(f.tag)),
			FdState::Mem(m) => Ok(Self::mem(m.dup_end())),
			FdState::Ahead(_) | FdState::Lost | FdState::Closed => Err(bad_fd()),
		}
	}

	/// Whether two handles refer to the same fd object.
	pub fn same(&self, other: &Self) -> bool {
		Arc::ptr_eq(&self.0, &other.0)
			|| ((self.is_tagged() || other.is_tagged()) && self.key() == other.key())
	}

	/// Read into `buf`; `Ok(0)` at end of file (also for closed or lost fds).
	pub fn poll_read(&self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		let host = match &mut *self.0.state.lock() {
			FdState::Ahead(a) => Arc::clone(&a.host),
			object => return object.poll_read(cx, buf),
		};
		// Unlocked: the host locks its own state before this object.
		host.poll_read(cx, buf)
	}

	/// [`Self::poll_read`] of what the object itself holds, past what a host
	/// read ahead ([`Self::read_ahead`]).
	pub fn poll_held(&self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.0.state.lock().poll_read(cx, buf)
	}

	/// Write a prefix of `buf`; closed and lost fds fail with "Bad file
	/// descriptor".
	pub fn poll_write(&self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		match self.0.state.lock().file() {
			Some(f) => f.poll_write(cx, buf),
			None => Poll::Ready(Err(bad_fd())),
		}
	}

	/// Attribute successful visible writes to `tag` using a trace-only heap
	/// wrapper. Non-observed handles are returned unchanged; retagging
	/// replaces rather than nests wrappers. Shared-description identity,
	/// flags and contents remain those of the underlying capture.
	#[must_use]
	pub fn with_tag(self, tag: crate::bash::ids::CmdTag) -> Self {
		if self.is_tagged() {
			let base = {
				let state = self.0.state.lock();
				let FdState::Tagged(output) = &*state else {
					unreachable!("tagged fd state")
				};
				if output.tag == tag {
					return self.clone();
				}
				output.base.clone()
			};
			return base.with_tag(tag);
		}
		if !self.observes_output() {
			return self;
		}
		let origin = self.0.origin;
		Self::new(FdState::Tagged(Box::new(TaggedOutput { base: self, tag })), origin, OUTPUT_TAGGED)
	}

	fn is_tagged(&self) -> bool {
		self.0.flags.load(Ordering::Relaxed) & OUTPUT_TAGGED != 0
	}

	fn untagged(&self) -> Self {
		if !self.is_tagged() {
			return self.clone();
		}
		let state = self.0.state.lock();
		let FdState::Tagged(output) = &*state else {
			unreachable!("tagged fd state")
		};
		output.base.clone()
	}

	/// Write with a known execution identity without allocating a handle.
	pub fn poll_write_tagged(
		&self,
		cx: &mut Context<'_>,
		bytes: &[u8],
		tag: crate::bash::ids::CmdTag,
	) -> Poll<io::Result<usize>> {
		match self.0.state.lock().file() {
			Some(file) => file.poll_write_tagged(cx, bytes, Some(tag)),
			None => Poll::Ready(Err(bad_fd())),
		}
	}

	/// Original standard output slot, including a parent unit's replacement.
	pub(crate) fn std_output(&self) -> Option<StdFd> {
		match self.origin() {
			FdOrigin::Std(fd @ (StdFd::Stdout | StdFd::Stderr)) => Some(fd),
			FdOrigin::Host => self.unit_output(),
			_ => None,
		}
	}

	/// The output slot installed by a tracked unit, as opposed to a run stream.
	pub(crate) fn unit_output(&self) -> Option<StdFd> {
		self.0.state.lock().file_ref().and_then(File::unit_output)
	}

	/// Whether this descriptor leads to an observed visible run stream.
	pub fn observes_output(&self) -> bool {
		self
			.0
			.state
			.lock()
			.file_ref()
			.is_some_and(File::observes_output)
	}

	/// Opaque identity of the final visible output stream, when observed.
	pub fn output_key(&self) -> Option<(usize, i32)> {
		self.0.state.lock().file_ref().and_then(File::output_key)
	}

	/// Flush buffered writes.
	pub fn poll_flush(&self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		match self.0.state.lock().file() {
			Some(f) => f.poll_flush(cx),
			None => Poll::Ready(Ok(())),
		}
	}

	/// Kind of the underlying object; `None` when closed or lost.
	pub fn kind(&self) -> Option<FileKind> {
		self.0.state.lock().file_ref().map(File::kind)
	}

	/// `fstat(2)` of the underlying object ([`File::stat`]); `None` when
	/// closed, lost or an engine-memory object.
	pub fn stat(&self) -> Option<io::Result<crate::bash::fs::Stat>> {
		self.0.state.lock().file_ref().map(File::stat)
	}

	/// OS handle an external can inherit directly.
	pub fn os_handle(&self) -> Option<OsHandle> {
		self.inheritable(|f| f.os_handle())
	}

	/// [`Self::os_handle`] for an external's output
	/// ([`File::os_output_handle`]).
	pub fn os_output_handle(&self) -> Option<OsHandle> {
		self.inheritable(|f| f.os_output_handle())
	}

	/// `handle` of the object, unless the engine observes its output.
	fn inheritable(&self, handle: impl FnOnce(&dyn File) -> Option<OsHandle>) -> Option<OsHandle> {
		self.0.state.lock().file_ref().and_then(
			|f| {
				if f.observes_output() { None } else { handle(f) }
			},
		)
	}

	/// Whether the object is a command substitution's capture, whose bytes
	/// the engine takes as shell text.
	pub fn is_capture(&self) -> bool {
		matches!(self.0.state.lock().object(), FdState::Mem(MemFile::Capture(_)))
	}

	/// The length of the here-document or here-string the object is; `None`
	/// for any other object.
	pub fn document_len(&self) -> Option<usize> {
		match self.0.state.lock().object() {
			FdState::Mem(MemFile::Buf(doc)) => Some(doc.byte_len()),
			_ => None,
		}
	}

	/// Whether the object is usable (not closed, not lost).
	pub fn is_open(&self) -> bool {
		matches!(
			self.0.state.lock().object(),
			FdState::Open(_) | FdState::Tagged(_) | FdState::Mem(_)
		)
	}
}

/// Trace-only forwarding descriptor. Its base is always an unwrapped
/// visible capture, so retagging cannot build a chain of wrappers.
struct TaggedOutput {
	base: FdRef,
	tag:  crate::bash::ids::CmdTag,
}

impl File for TaggedOutput {
	fn poll_read(&mut self, cx: &mut Context<'_>, bytes: &mut [u8]) -> Poll<io::Result<usize>> {
		self.base.poll_read(cx, bytes)
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, bytes: &[u8]) -> Poll<io::Result<usize>> {
		self.base.poll_write_tagged(cx, bytes, self.tag)
	}

	fn poll_write_tagged(
		&mut self,
		cx: &mut Context<'_>,
		bytes: &[u8],
		tag: Option<crate::bash::ids::CmdTag>,
	) -> Poll<io::Result<usize>> {
		self
			.base
			.poll_write_tagged(cx, bytes, tag.unwrap_or(self.tag))
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.base.poll_flush(cx)
	}

	fn seek(&mut self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64> {
		self.base.seek(pos)
	}

	fn kind(&self) -> FileKind {
		self.base.kind().unwrap_or(FileKind::Device)
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn stat(&self) -> io::Result<crate::bash::fs::Stat> {
		self
			.base
			.stat()
			.unwrap_or_else(|| Err(io::ErrorKind::Unsupported.into()))
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(Self { base: self.base.dup()?, tag: self.tag }))
	}

	fn observes_output(&self) -> bool {
		true
	}

	fn output_key(&self) -> Option<(usize, i32)> {
		self.base.output_key()
	}
}

/// A non-owning [`FdRef`] ([`FdRef::downgrade`]).
#[derive(Clone)]
pub struct FdWeak(std::sync::Weak<FdObj>);

impl FdWeak {
	/// Whether any fd table (or other holder) still has the object.
	pub fn is_alive(&self) -> bool {
		self.0.strong_count() > 0
	}

	/// Whether it is a handle to the same object as `r`.
	pub fn is(&self, r: &FdRef) -> bool {
		self.0.as_ptr().addr() == r.key()
	}
}

impl fmt::Debug for FdRef {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.debug_struct("FdRef")
			.field("origin", &self.0.origin)
			.field("open", &self.is_open())
			.finish()
	}
}

/// Per-vproc fd table.
#[derive(Clone, Debug, Default)]
pub struct FdTable {
	slots: Vec<Option<FdRef>>,
}

const _: () = assert!(
	size_of::<FdTable>() == size_of::<Vec<Option<FdRef>>>(),
	"FdTable must not inline tracing state"
);

impl FdTable {
	/// Bind only observed final-capture slots to this execution. Tags live
	/// in trace-only heap wrappers, never inline in an idle vproc/table.
	pub(crate) fn set_command_tag(&mut self, tag: Option<crate::bash::ids::CmdTag>) {
		for slot in self.slots.iter_mut().flatten() {
			if let Some(tag) = tag {
				if slot.observes_output() {
					*slot = slot.clone().with_tag(tag);
				}
			} else if slot.is_tagged() {
				*slot = slot.untagged();
			}
		}
	}

	pub(crate) fn get(&self, fd: i32) -> Option<&FdRef> {
		usize::try_from(fd)
			.ok()
			.and_then(|i| self.slots.get(i))
			.and_then(Option::as_ref)
	}

	/// The handle for `fd`, or a closed handle.
	pub(crate) fn handle(&self, fd: i32) -> FdRef {
		self.get(fd).cloned().unwrap_or_else(FdRef::closed)
	}

	pub(crate) fn set(&mut self, fd: i32, r: Option<FdRef>) {
		let Ok(i) = usize::try_from(fd) else {
			return;
		};
		if self.slots.len() <= i {
			self.slots.resize(i + 1, None);
		}
		self.slots[i] = r;
	}

	/// Every slot, for the frames blob.
	pub(crate) fn slots(&self) -> &[Option<FdRef>] {
		&self.slots
	}

	/// The lowest closed fd ≥ `from` (`{var}>` allocates from 10).
	pub(crate) fn lowest_free(&self, from: i32) -> i32 {
		(from..i32::MAX)
			.find(|&fd| self.get(fd).is_none())
			.unwrap_or(from)
	}

	pub(crate) fn iter(&self) -> impl Iterator<Item = (i32, &FdRef)> {
		self
			.slots
			.iter()
			.enumerate()
			.filter_map(|(i, s)| s.as_ref().map(|r| (i as i32, r)))
	}
}
