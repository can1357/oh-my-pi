//! Pumps between OS pipes and engine fd objects, for externals whose stdio
//! is an in-memory pipe or a host file without an OS handle.
//!
//! A pump is not a thread: it is a polled state machine, driven by the
//! `ExtProc` of the external it serves (its `poll_wait` polls the
//! [`Pumps`] before the [`Tracker`]) with the polling task's waker. Neither
//! side ever waits: the engine side through its pollable I/O, the OS side
//! through our private, non-blocking (Unix) or overlapped (Windows) pipe end
//! ([`os::OsPipe`]). One poll moves a bounded burst and then yields, waking
//! itself, so an endless stream cannot hold the engine.
//!
//! - **Output** (child → engine) runs until end of file, i.e. until every
//!   holder of the pipe's write end (the child and anything it forked) has
//!   closed it. If the engine side refuses the bytes (`EPIPE`: the reader is
//!   gone), the pump closes the OS read end so the child's next write gets
//!   `SIGPIPE`, exactly as with a real pipe. Each output half reports its drain
//!   to the [`Tracker`] once, at end of file, on refusal, or when dropped: the
//!   command completes only once its output is delivered and flushed. An output
//!   pump still running when its `ExtProc` is dropped (a detached or abandoned
//!   external, or a leftover it forked holding the pipe) goes on to its end of
//!   file as adopted work ([`orphan`]).
//! - **Input** (engine → child) runs until the engine side reaches end of file
//!   (then flushed), the child closes its end (`EPIPE`), or the tracker cancels
//!   it (the child exited, the spawn failed or the `ExtProc` was dropped); a
//!   cancel wakes the poller, which drops the input work.
//! - **Feed** (engine fd object → children): input from an engine fd object
//!   goes through one OS pipe per object, shared by every external and fd it is
//!   handed to ([`Feed`]), as bash shares one kernel pipe. A pump per handoff
//!   would race the others for the same bytes and lose whatever it took into a
//!   pipe its child never reads (`cat < <(…)` holds the procsub on fd 0 and fd
//!   63; in `diff <(a) <(b)`, `b` inherits `a`'s fd 63). Every external holding
//!   a feed advances it when polled. The shell's own reads of the object, by a
//!   builtin running at the same time, take what the feed holds first; bytes in
//!   a feed nobody consumed go back to the engine object when its last external
//!   is done (see [`Feed`]).
//! - **Duplex** (Unix, extra fds whose direction the spec does not say): one
//!   end of a socket pair, pumped both ways.

pub(super) mod orphan;
pub(crate) mod os;

use std::{
	fs,
	future::Future,
	io,
	pin::Pin,
	sync::Arc,
	task::{Context, Poll, Wake, Waker},
	time::{Duration, Instant},
};

use parking_lot::Mutex;

use self::os::OsPipe;
use crate::{
	bash::{FdRef, File, ReadAhead},
	sys::lifecycle::Tracker,
};

/// Engine side of a pump.
pub enum End {
	/// An engine fd object (in-memory pipe end, VFS file).
	Fd(FdRef),
	/// A host file without an OS handle.
	File(Box<dyn File>),
}

impl End {
	/// Which ways the engine object can move bytes: `(readable, writable)`.
	///
	/// [`SpawnSpec::extra_fds`](crate::bash::SpawnSpec::extra_fds) carries no
	/// direction, so it is probed with zero-length I/O, which transfers
	/// nothing and which the wrong direction refuses, as `read(2)`/`write(2)`
	/// on an fd opened the other way do (`EBADF`; the engine's pipe ends answer
	/// `Unsupported`). `Pending` counts as capable (a full or empty pipe).
	/// The child must get a pipe in that direction rather than a socket:
	/// Linux cannot reopen a socket through `/dev/fd/N` (`cat <(…)`, ENXIO).
	pub fn direction(&mut self) -> (bool, bool) {
		let mut cx = Context::from_waker(Waker::noop());
		let readable = !matches!(self.poll_read(&mut cx, &mut []), Poll::Ready(Err(_)));
		let writable = !matches!(self.poll_write(&mut cx, &[]), Poll::Ready(Err(_)));
		(readable, writable)
	}
}

/// Pollable I/O on either side of a pump.
pub(super) trait PollIo {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>>;
	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>>;
	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>>;
}

impl PollIo for End {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		match self {
			Self::Fd(f) => f.poll_read(cx, buf),
			Self::File(f) => f.poll_read(cx, buf),
		}
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		match self {
			Self::Fd(f) => f.poll_write(cx, buf),
			Self::File(f) => f.poll_write(cx, buf),
		}
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		match self {
			Self::Fd(f) => f.poll_flush(cx),
			Self::File(f) => f.poll_flush(cx),
		}
	}
}

impl PollIo for OsPipe {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		Self::poll_read(self, cx, buf)
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		Self::poll_write(self, cx, buf)
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Self::poll_flush(self, cx)
	}
}

/// Bytes one pump read moves at most.
pub(super) const BUF: usize = 64 << 10;
/// Reads plus writes one poll of a pump does at most before it yields.
pub(super) const BURST: usize = 32;

/// How long a seek waits for its turn at a shared input before it fails.
const SEEK_LIMIT: Duration = Duration::from_secs(5);

/// Bytes read from one side and not yet all written to the other.
struct Chunk {
	buf:   Box<[u8]>,
	start: usize,
	end:   usize,
	/// The source ended (end of file or an error): flush, then done.
	eof:   bool,
}

impl Chunk {
	fn new() -> Self {
		Self { buf: vec![0; BUF].into_boxed_slice(), start: 0, end: 0, eof: false }
	}

	/// Read but not written yet.
	fn pending(&self) -> &[u8] {
		&self.buf[self.start..self.end]
	}

	/// Nothing read, as at first.
	const fn clear(&mut self) {
		self.start = 0;
		self.end = 0;
		self.eof = false;
	}

	/// Move the first pending bytes into `buf`; how many.
	fn take(&mut self, buf: &mut [u8]) -> usize {
		let n = buf.len().min(self.end - self.start);
		buf[..n].copy_from_slice(&self.pending()[..n]);
		self.start += n;
		n
	}

	/// Put `bytes` ahead of the pending ones.
	fn put_back(&mut self, mut bytes: Vec<u8>) {
		bytes.extend_from_slice(self.pending());
		self.start = 0;
		self.end = bytes.len();
		// Reads go into the whole buffer.
		bytes.resize(self.end.max(BUF), 0);
		self.buf = bytes.into_boxed_slice();
	}

	/// Copy `src` into `dst`. Ready once done: `src` ended and `dst` was
	/// flushed, or `dst` refused bytes (`EPIPE`, a failed object). Yields
	/// after [`BURST`] steps.
	fn poll_copy(
		&mut self,
		cx: &mut Context<'_>,
		src: &mut impl PollIo,
		dst: &mut impl PollIo,
	) -> Poll<()> {
		self.poll_copy_writes(cx, src, dst, usize::MAX)
	}

	/// [`Self::poll_copy`], stopping after `writes` writes: `dst` wakes the
	/// task once it took the last.
	fn poll_copy_writes(
		&mut self,
		cx: &mut Context<'_>,
		src: &mut impl PollIo,
		dst: &mut impl PollIo,
		mut writes: usize,
	) -> Poll<()> {
		for _ in 0..BURST {
			if self.start == self.end {
				if self.eof {
					let _ = std::task::ready!(dst.poll_flush(cx));
					return Poll::Ready(());
				}
				match std::task::ready!(src.poll_read(cx, &mut self.buf)) {
					Ok(0) => self.eof = true,
					Ok(n) => {
						self.start = 0;
						self.end = n;
					},
					Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
					Err(_) => self.eof = true,
				}
				continue;
			}
			match std::task::ready!(dst.poll_write(cx, &self.buf[self.start..self.end])) {
				Ok(n) if n > 0 => {
					self.start += n;
					writes -= 1;
					if writes == 0 {
						return Poll::Pending;
					}
				},
				Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
				// The reader is gone (EPIPE) or the object failed.
				_ => return Poll::Ready(()),
			}
		}
		// A burst moved: let the engine run, then go on.
		cx.waker().wake_by_ref();
		Poll::Pending
	}
}

/// Reports one output half drained to its tracker when dropped: at end of
/// file, on refusal, or with its pump (`ExtProc` dropped, unwinding).
struct Drained(Arc<Tracker>);

impl Drop for Drained {
	fn drop(&mut self) {
		self.0.drained();
	}
}

/// A pump as set up for a spawn, before the child exists.
pub enum Pump {
	/// Engine → child stdin, over our write end.
	In(End, OsPipe),
	/// Child output → engine, from our read end.
	Out(OsPipe, End),
	/// Both ways over our end of a socket pair.
	#[cfg(unix)]
	Duplex(End, OsPipe),
}

impl Pump {
	/// How many output streams this pump delivers (each gates completion).
	pub const fn outputs(&self) -> usize {
		match self {
			Self::In(..) => 0,
			Self::Out(..) => 1,
			#[cfg(unix)]
			Self::Duplex(..) => 1,
		}
	}
}

/// One running pump.
enum Task {
	In {
		/// Our write end; dropping it gives the child end of file.
		dst:   OsPipe,
		src:   End,
		chunk: Chunk,
	},
	Out {
		/// Our read end; closed before the drain is reported (fields drop in
		/// order).
		src:      OsPipe,
		dst:      End,
		chunk:    Chunk,
		_drained: Drained,
	},
	#[cfg(unix)]
	Duplex(Box<Duplex>),
}

impl Task {
	/// Ready once the pump is done (drop it).
	fn poll(&mut self, cx: &mut Context<'_>, cancelled: bool) -> Poll<()> {
		match self {
			Self::In { .. } if cancelled => Poll::Ready(()),
			Self::In { dst, src, chunk } => {
				// A `<(…)` bridge listens for the child's opens before the
				// producer has written anything.
				dst.poll_listening(cx);
				chunk.poll_copy(cx, src, dst)
			},
			Self::Out { src, dst, chunk, .. } => {
				// A child gone without opening its named pipe (a `>(…)` it
				// never wrote to) gives no end of file: nothing more comes. A
				// client that connected is read first: it may have written and
				// left.
				if cancelled && src.poll_unopened(cx) {
					return Poll::Ready(());
				}
				chunk.poll_copy(cx, src, dst)
			},
			#[cfg(unix)]
			Self::Duplex(d) => d.poll(cx, cancelled),
		}
	}

	/// The output part of a pump whose `ExtProc` is gone; its input part
	/// ends here.
	fn into_output(self) -> Option<Self> {
		match self {
			Self::In { .. } => None,
			out @ Self::Out { .. } => Some(out),
			#[cfg(unix)]
			Self::Duplex(mut d) => {
				if d.inbound.take().is_some() {
					d.sock.shutdown(std::net::Shutdown::Write);
				}
				d.outbound.is_some().then_some(Self::Duplex(d))
			},
		}
	}
}

/// Output pumps that outlived their `ExtProc`, run to their ends as one
/// piece of adopted work.
struct Outputs(Vec<Task>);

impl Future for Outputs {
	type Output = ();

	fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
		self.0.retain_mut(|t| t.poll(cx, true).is_pending());
		if self.0.is_empty() {
			Poll::Ready(())
		} else {
			Poll::Pending
		}
	}
}

/// Both halves of a duplex pump over one socket pair end and one engine
/// object.
#[cfg(unix)]
struct Duplex {
	sock:     OsPipe,
	end:      End,
	/// Engine → child; `None` once done (our end shut down for writing).
	inbound:  Option<Chunk>,
	/// Child → engine; `None` once drained (our end shut down for reading,
	/// the guard reported it).
	outbound: Option<(Chunk, Drained)>,
}

#[cfg(unix)]
impl Duplex {
	fn poll(&mut self, cx: &mut Context<'_>, cancelled: bool) -> Poll<()> {
		use std::net::Shutdown;

		if let Some((chunk, _)) = &mut self.outbound
			&& chunk
				.poll_copy(cx, &mut self.sock, &mut self.end)
				.is_ready()
		{
			self.sock.shutdown(Shutdown::Read);
			self.outbound = None;
		}
		if let Some(chunk) = &mut self.inbound
			&& (cancelled
				|| chunk
					.poll_copy(cx, &mut self.end, &mut self.sock)
					.is_ready())
		{
			self.sock.shutdown(Shutdown::Write);
			self.inbound = None;
		}
		if self.inbound.is_none() && self.outbound.is_none() {
			Poll::Ready(())
		} else {
			Poll::Pending
		}
	}
}

/// The pumps of one external and the feeds it holds, polled by its
/// `ExtProc`.
pub struct Pumps {
	tasks: Vec<Task>,
	/// Shared input feeds the child holds: kept open while this lives and
	/// advanced by every poll.
	feeds: Vec<Arc<Feed>>,
}

impl Pumps {
	/// Run `pumps` (output halves report their drain to `tracker`) and hold
	/// `feeds`.
	pub fn new(pumps: Vec<Pump>, feeds: Vec<Arc<Feed>>, tracker: &Arc<Tracker>) -> Self {
		let tasks = pumps
			.into_iter()
			.map(|p| match p {
				Pump::In(src, dst) => Task::In { dst, src, chunk: Chunk::new() },
				Pump::Out(src, dst) => {
					Task::Out { src, dst, chunk: Chunk::new(), _drained: Drained(Arc::clone(tracker)) }
				},
				#[cfg(unix)]
				Pump::Duplex(end, sock) => Task::Duplex(Box::new(Duplex {
					sock,
					end,
					inbound: Some(Chunk::new()),
					outbound: Some((Chunk::new(), Drained(Arc::clone(tracker)))),
				})),
			})
			.collect();
		Self { tasks, feeds }
	}

	/// Move what can move now; every side that cannot go on has registered
	/// `cx`'s waker. Input pumps are dropped once `tracker` cancelled them.
	/// Also advances retained [`orphan`] work. Called by
	/// `ExtProc::poll_wait` before it polls the tracker.
	pub fn poll(&mut self, cx: &mut Context<'_>, tracker: &Tracker) {
		if !self.tasks.is_empty() {
			let cancelled = tracker.pumps_cancelled(cx.waker());
			self
				.tasks
				.retain_mut(|t| t.poll(cx, cancelled).is_pending());
		}
		for feed in &self.feeds {
			feed.poll(cx);
		}
		orphan::poll(cx);
	}
}

impl Drop for Pumps {
	/// Input work ends with the `ExtProc`; output still running is adopted
	/// and delivered to its end of file. The feeds drop after this (fields
	/// drop after `drop`), giving back what no child read.
	fn drop(&mut self) {
		// An output whose stream has ended (a failed spawn, a child gone with
		// everything it forked) finishes here.
		let mut now = Context::from_waker(Waker::noop());
		let outputs: Vec<Task> = self
			.tasks
			.drain(..)
			.filter_map(Task::into_output)
			.filter_map(|mut t| t.poll(&mut now, true).is_pending().then_some(t))
			.collect();
		if !outputs.is_empty() {
			orphan::adopt(Outputs(outputs));
		}
	}
}

/// One engine fd object bridged into one OS pipe for every external it is
/// handed to: the child's end of the pipe, which children get duplicates of,
/// and the pump filling it from the engine object.
///
/// The `ExtProc` of every external holding a duplicate keeps the `Feed`
/// alive and advances its pump when polled; the feed wakes every holder
/// that polled it, so whichever runs next moves the bytes.
///
/// The pump fills the pipe before anyone reads it, and most externals never
/// read what they merely inherit (`gen | diff - <(sort f)`, `gen | while read
/// x; do convert "$x" & done`), while the shell itself goes on reading the
/// object. So the shell's reads and seeks come here ([`ReadAhead`]). They first
/// recall what no child read yet ([`os::Channel::recall`]): it is the head of
/// the stream, before what the pump took but has not written and before the
/// engine object. The shell takes what it wants of it, and the pump writes the
/// rest again. Every byte goes to whoever reads first, in order, as with
/// bash's one kernel pipe.
///
/// When the last holder is dropped, the drop recalls the same way, on the
/// dropping thread and without waiting for any task, and puts all of it in
/// front of the object's unread data ([`FdRef::end_read_ahead`]). `f(){ date;
/// cat "$1"; }; f <(echo x)` and `exec 4< <(echo x); /bin/echo; read v <&4`
/// then see `x`. (A grandchild still holding the read end may race the recall
/// for bytes, as two readers of one pipe do.)
pub struct Feed(Arc<Bridge>);

/// What a [`Feed`] shares with the engine object it is fed from.
struct Bridge {
	/// Engine object it is fed from (identity for sharing).
	fd:     FdRef,
	/// The pump. Holders poll it, and the shell reads, under the lock, which
	/// is never held across a `Pending`. Taken before the engine object's own.
	state:  Mutex<FeedState>,
	/// The wakers of the holders and of the shell's readers, woken through
	/// `waker`, the one the engine object and the OS side get. An object may
	/// keep only its latest waker, so nobody gives it another.
	wakers: Arc<Wakers>,
	waker:  Waker,
}

/// The pump of a [`Feed`].
struct FeedState {
	/// Our write end, the pipe's only one; `None` once the pump ended (the
	/// children read end of file).
	pipe:    Option<OsPipe>,
	/// The children's end, and the way back out of the pipe.
	channel: os::Channel,
	/// Bytes taken from the engine object that are not in the pipe.
	chunk:   Chunk,
	/// The pump ran since the pipe was last recalled empty.
	filled:  bool,
	/// What no child read is back in the engine object.
	over:    bool,
}

/// The engine side of a feed's pump: the object past the feed itself.
struct Held<'a>(&'a FdRef);

impl PollIo for Held<'_> {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.0.poll_held(cx, buf)
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		self.0.poll_write(cx, buf)
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.0.poll_flush(cx)
	}
}

/// Wakers of the tasks a feed serves: waking it wakes them all once.
#[derive(Default)]
struct Wakers(Mutex<Vec<Waker>>);

impl Wakers {
	fn add(&self, waker: &Waker) {
		let mut wakers = self.0.lock();
		if !wakers.iter().any(|w| w.will_wake(waker)) {
			wakers.push(waker.clone());
		}
	}

	/// Take them all (to wake or drop outside the lock).
	fn take(&self) -> Vec<Waker> {
		std::mem::take(&mut *self.0.lock())
	}
}

impl Wake for Wakers {
	fn wake(self: Arc<Self>) {
		self.wake_by_ref();
	}

	fn wake_by_ref(self: &Arc<Self>) {
		for w in self.take() {
			w.wake();
		}
	}
}

impl Feed {
	/// A feed of a new OS pipe, filled from `fd`.
	pub fn new(fd: FdRef) -> io::Result<Self> {
		os::Channel::new().map(|channel| Self::over(fd, channel))
	}

	fn over(fd: FdRef, (pipe, channel): (OsPipe, os::Channel)) -> Self {
		let wakers = Arc::new(Wakers::default());
		let waker = Waker::from(Arc::clone(&wakers));
		let bridge = Arc::new(Bridge {
			fd,
			state: Mutex::new(FeedState {
				pipe: Some(pipe),
				channel,
				chunk: Chunk::new(),
				filled: false,
				over: false,
			}),
			wakers,
			waker,
		});
		let host: Arc<dyn ReadAhead> = Arc::clone(&bridge) as _;
		bridge.fd.read_ahead(host);
		Self(bridge)
	}

	/// Whether this feed is filled from the engine object `fd`.
	pub fn feeds(&self, fd: &FdRef) -> bool {
		self.0.fd.same(fd) && !self.0.state.lock().over
	}

	/// A duplicate of the child's end for one more child fd.
	pub fn child_end(&self) -> io::Result<fs::File> {
		self.0.state.lock().channel.child_end()
	}

	/// Advance the pump; `cx`'s task is woken when it can go on.
	fn poll(&self, cx: &Context<'_>) {
		let Bridge { fd, state, wakers, waker } = &*self.0;
		wakers.add(cx.waker());
		state.lock().pump(fd, waker);
	}
}

impl Drop for Feed {
	fn drop(&mut self) {
		self.0.end();
	}
}

impl FeedState {
	/// Move what can be moved from `fd` into the pipe; `waker` is woken when
	/// more can.
	fn pump(&mut self, fd: &FdRef, waker: &Waker) {
		if self.over {
			return;
		}
		while self.channel.owes() && !self.channel.behind() {
			if self.poll_recall(waker).is_ready() {
				// The shell asked for it, so it goes first; this was woken to
				// write what it leaves.
				return;
			}
		}
		let Self { pipe, channel, chunk, filled, .. } = self;
		if let Some(p) = pipe {
			*filled = true;
			let mut cx = Context::from_waker(waker);
			let writes = if channel.owes() {
				// The shell's read is behind a child's and gets what the child
				// leaves of the next write. So one write at a time, once the
				// last is read, and what reads returned before goes first.
				if p.poll_flush(&cx).is_pending() {
					return;
				}
				chunk.put_back(channel.returned());
				1
			} else {
				usize::MAX
			};
			if chunk
				.poll_copy_writes(&mut cx, &mut Held(fd), p, writes)
				.is_ready()
				&& !fd.may_rewind()
			{
				// End of the engine object (flushed): the children read end of
				// file. A refused write cannot happen while we hold the read end;
				// any other failure keeps the unwritten bytes for the drop.
				*pipe = None;
			}
		}
	}

	/// Empty the pipe into the chunk, so the chunk starts at the head of the
	/// stream. Pending while a child is ahead of the shell in the pipe
	/// ([`os::Channel::recall`]).
	fn poll_recall(&mut self, waker: &Waker) -> Poll<()> {
		if self.filled {
			if self.pipe.is_none() {
				// Before the pipe is empty, or a child reads end of file there.
				// The pump closes it again once all is written.
				self.pipe = self.channel.writer();
			}
			let unread = std::task::ready!(self.channel.recall(self.pipe.as_ref(), waker));
			self.filled = false;
			if !unread.is_empty() {
				self.chunk.put_back(unread);
			}
			// The children get what the shell leaves.
			waker.wake_by_ref();
		}
		Poll::Ready(())
	}
}

impl ReadAhead for Bridge {
	fn poll_read(&self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		let mut st = self.state.lock();
		if st.over {
			// Another feed may read the object ahead by now.
			drop(st);
			return self.fd.poll_read(cx, buf);
		}
		let recalled = st.poll_recall(&self.waker);
		self.wakers.add(cx.waker());
		std::task::ready!(recalled);
		if !st.chunk.pending().is_empty() {
			// An empty `buf` asks whether there is input, which stays.
			return Poll::Ready(Ok(st.chunk.take(buf)));
		}
		// Still locked: the pump must not take these first.
		self
			.fd
			.poll_held(&mut Context::from_waker(&self.waker), buf)
	}

	fn seek(&self, pos: io::SeekFrom) -> io::Result<u64> {
		let mut st = self.state.lock();
		if st.over {
			drop(st);
			return self.fd.seek(pos);
		}
		// An object that cannot seek says so here, before anything moved.
		let held = self.fd.seek_held(io::SeekFrom::Current(0))?;
		// Behind a child, the shell's turn comes with more input or its end. An
		// object that can seek has those at hand, unless its storage hangs.
		let start = Instant::now();
		while st.poll_recall(&self.waker).is_pending() {
			if start.elapsed() > SEEK_LIMIT {
				return Err(io::ErrorKind::TimedOut.into());
			}
			if st.channel.behind() {
				st.pump(&self.fd, &self.waker);
			}
		}
		// The offset the shell and the children share.
		let at = held.saturating_sub(st.chunk.pending().len() as u64);
		let at = if pos == io::SeekFrom::Current(0) {
			Ok(at)
		} else {
			st.chunk.clear();
			self
				.fd
				.seek_held(io::SeekFrom::Start(at))
				.and_then(|_| self.fd.seek_held(pos))
		};
		drop(st);
		// The pump may have a pipe to fill again, and a virtual file drops the
		// read others wait for.
		self.waker.wake_by_ref();
		at
	}

	fn resume_eof(&self) {
		self.waker.wake_by_ref();
	}

	fn end(&self) {
		let mut st = self.state.lock();
		if std::mem::replace(&mut st.over, true) {
			return;
		}
		let FeedState { pipe, channel, chunk, .. } = &mut *st;
		let mut back = channel.close(pipe.take());
		back.extend_from_slice(chunk.pending());
		// An object that cannot take them back loses them.
		let _ = self.fd.end_read_ahead(&back);
		drop(st);
		// As after a seek.
		self.waker.wake_by_ref();
	}
}

#[cfg(test)]
mod feed_tests {
	use std::{io::Read, thread};

	use super::*;
	use crate::bash::mem::MemBuf;

	/// `len` bytes that tell their place in the stream apart.
	fn stream(len: usize) -> Arc<[u8]> {
		(0..len).map(|i| (i % 251) as u8).collect()
	}

	/// What one read of `fd` by the shell gets, while the externals sharing it
	/// drive `feed`, if any still do.
	fn shell_read(feed: Option<&Feed>, fd: &FdRef, len: usize) -> Vec<u8> {
		let mut buf = vec![0; len];
		let start = Instant::now();
		loop {
			match fd.poll_read(&mut Context::from_waker(Waker::noop()), &mut buf) {
				Poll::Ready(Ok(n)) => return buf[..n].to_vec(),
				// Its turn in the pipe has not come.
				Poll::Pending => {
					assert!(start.elapsed() < Duration::from_secs(10), "the shell is never served");
					if let Some(feed) = feed {
						feed.poll(&Context::from_waker(Waker::noop()));
					}
					thread::yield_now();
				},
				Poll::Ready(Err(e)) => panic!("{e}"),
			}
		}
	}

	/// What a child reads through its end of `feed`: `len` bytes, or fewer at
	/// end of file. The pump runs meanwhile, as it does while a child waits.
	fn child_read(feed: &Feed, mut child: &fs::File, len: usize) -> Vec<u8> {
		thread::scope(|scope| {
			let child = scope.spawn(move || {
				let mut got = vec![0; len];
				let mut n = 0;
				while n < len {
					match child.read(&mut got[n..]).unwrap() {
						0 => break,
						read => n += read,
					}
				}
				got.truncate(n);
				got
			});
			let start = Instant::now();
			while !child.is_finished() {
				if start.elapsed() > Duration::from_secs(10) {
					// Ends the child's read, or the scope waits for it.
					feed.0.end();
					let got = child.join().unwrap().len();
					panic!("the child is never served: {got} of {len} bytes");
				}
				feed.poll(&Context::from_waker(Waker::noop()));
				thread::yield_now();
			}
			child.join().unwrap()
		})
	}

	/// A shell and a child that share an object read one stream: whoever reads
	/// next gets the next bytes, wherever the pump has got to with them. When
	/// the shell asks for its offset, or moves it, the child reads on from
	/// there, also once the pump had closed the pipe at the end of the object.
	/// What nobody read is there again once the external is done.
	#[test]
	fn the_shell_and_a_child_read_one_stream() {
		// More than the OS pipe and the pump hold together.
		let data = stream(300_000);
		for channel in channels() {
			let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
			let feed = Feed::over(fd.clone(), channel);
			let child = feed.child_end().unwrap();
			let offset = || fd.seek(io::SeekFrom::Current(0)).unwrap() as usize;

			let mut got = child_read(&feed, &child, 3000);
			got.extend(shell_read(Some(&feed), &fd, 5000));
			assert_eq!(offset(), got.len());
			got.extend(child_read(&feed, &child, 1000));
			// Through the OS pipe and the pump, then past them.
			while got.len() < 200_000 {
				got.extend(shell_read(Some(&feed), &fd, 7919));
			}
			// A reader that took too much gives it back.
			feed.poll(&Context::from_waker(Waker::noop()));
			let read = shell_read(Some(&feed), &fd, 1000);
			got.extend(&read[..10]);
			fd.seek(io::SeekFrom::Current(10 - read.len() as i64))
				.unwrap();
			got.extend(child_read(&feed, &child, 1000));
			assert_eq!(offset(), got.len());
			assert!(got[..] == data[..got.len()], "{} bytes", got.len());

			// The pump reaches the end, and the shell goes back from there.
			fd.seek(io::SeekFrom::End(-3000)).unwrap();
			feed.poll(&Context::from_waker(Waker::noop()));
			assert!(shell_read(Some(&feed), &fd, 100)[..] == data[297_000..297_100]);
			assert!(child_read(&feed, &child, 400)[..] == data[297_100..297_500]);
			let read = shell_read(Some(&feed), &fd, 3000);
			assert!(read[..] == data[297_500..]);
			fd.seek(io::SeekFrom::Start(298_000)).unwrap();
			assert!(child_read(&feed, &child, 500)[..] == data[298_000..298_500]);
			drop(feed);
			assert!(shell_read(None, &fd, 3000)[..] == data[298_500..]);
		}
	}

	/// The pipes a feed may meet here: the usual one, on Linux a tiny one and
	/// the FIFO that Unix systems without `/proc` get, and on Windows one whose
	/// recalls outlast the wait for them.
	fn channels() -> Vec<(OsPipe, os::Channel)> {
		#[cfg_attr(not(windows), allow(unused_mut, reason = "only Windows changes it"))]
		let (pipe, mut odd) = os::Channel::new().unwrap();
		#[cfg(target_os = "linux")]
		{
			use std::os::fd::AsRawFd;

			let child = odd.child_end().unwrap();
			// SAFETY: resizes the pipe of an open descriptor.
			assert!(unsafe { libc::fcntl(child.as_raw_fd(), libc::F_SETPIPE_SZ, 4096) } > 0);
		}
		#[cfg(windows)]
		{
			odd.stall = Duration::from_millis(10);
		}
		vec![
			os::Channel::new().unwrap(),
			(pipe, odd),
			#[cfg(all(unix, not(target_os = "macos")))]
			os::Channel::fifo(&std::env::temp_dir()).unwrap(),
		]
	}

	/// Node and Bun wait for their input with kqueue, which reports the end of
	/// file of a pipe but never that of a FIFO: `echo x | node script` hung.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_child_waiting_with_kqueue_sees_the_end_of_its_input() {
		use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

		let fd = FdRef::mem(MemBuf::new(stream(5)));
		let feed = Feed::new(fd).unwrap();
		let mut child = feed.child_end().unwrap();
		// SAFETY: plain syscall; the descriptor it returns is ours.
		let kq = unsafe { OwnedFd::from_raw_fd(libc::kqueue()) };
		// SAFETY: `kevent` is plain data; zero is a valid value of every field.
		let mut event: libc::kevent = unsafe { std::mem::zeroed() };
		event.ident = child.as_raw_fd() as _;
		event.filter = libc::EVFILT_READ;
		event.flags = libc::EV_ADD;
		let start = Instant::now();
		let mut got = Vec::new();
		loop {
			assert!(start.elapsed() < Duration::from_secs(10), "no end of file after {got:?}");
			feed.poll(&Context::from_waker(Waker::noop()));
			let limit = libc::timespec { tv_sec: 0, tv_nsec: 1_000_000 };
			let mut out = event;
			// SAFETY: one valid change, room for one event, a valid timeout.
			let n = unsafe {
				libc::kevent(kq.as_raw_fd(), &raw const event, 1, &raw mut out, 1, &raw const limit)
			};
			if n == 1 && out.data > 0 {
				let mut buf = [0; 2];
				let n = child.read(&mut buf).unwrap();
				got.extend_from_slice(&buf[..n]);
			} else if n == 1 && out.flags & libc::EV_EOF != 0 {
				break;
			}
		}
		assert_eq!(got[..], stream(5)[..]);
	}

	/// A child holding the pipe must not make recall report it empty: bytes
	/// left behind would be read after later input.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_recall_leaves_nothing_behind_while_children_read() {
		use std::os::fd::AsRawFd;

		let cx = Context::from_waker(Waker::noop());
		for round in 0..40 {
			let left = thread::scope(|scope| {
				let (mut pipe, mut channel) = os::Channel::new().unwrap();
				let mut written = 0;
				while let Poll::Ready(n) = pipe.poll_write(&cx, &[7; 4096]) {
					let n = n.unwrap();
					assert!(n > 0);
					written += n;
				}
				assert!(written > 0, "no input in round {round}");
				for _ in 0..48 {
					let mut end = channel.child_end().unwrap();
					scope.spawn(move || while matches!(end.read(&mut [0]), Ok(1..)) {});
				}
				let end = channel.child_end().unwrap();
				assert!(channel.recall(Some(&pipe), Waker::noop()).is_ready());
				let mut left: libc::c_int = 0;
				// SAFETY: FIONREAD writes one int to `left` for this open
				// descriptor.
				let result = unsafe { libc::ioctl(end.as_raw_fd(), libc::FIONREAD, &raw mut left) };
				assert_eq!(result, 0);
				left
			});
			assert_eq!(left, 0, "bytes left behind in round {round}");
		}
	}

	/// End of input is not final until a buffered reader returns its excess.
	#[cfg(unix)]
	#[test]
	fn an_external_gets_the_input_a_buffered_reader_returns_at_eof() {
		use std::os::fd::AsRawFd;

		for returned in [0, 6] {
			let data = stream(10);
			let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
			let rewind = fd.hold_rewind().unwrap();
			let feed = Feed::new(fd.clone()).unwrap();
			let child = feed.child_end().unwrap();
			let cx = Context::from_waker(Waker::noop());
			feed.poll(&cx);
			assert_eq!(shell_read(Some(&feed), &fd, 64)[..], *data);
			feed.poll(&cx);

			let mut poll =
				libc::pollfd { fd: child.as_raw_fd(), events: libc::POLLIN, revents: 0 };
			// SAFETY: one live descriptor and a zero timeout.
			assert_eq!(unsafe { libc::poll(&raw mut poll, 1, 0) }, 0, "child saw EOF before rewind");

			if returned > 0 {
				fd.seek(io::SeekFrom::Start((data.len() - returned) as u64))
					.unwrap();
			}
			drop(rewind);
			assert_eq!(child_read(&feed, &child, 64)[..], data[data.len() - returned..]);
		}
	}

	/// Whether `part` is what is left of `whole` without some of its bytes.
	fn in_order(part: &[u8], whole: &[u8]) -> bool {
		let mut whole = whole.iter();
		part.iter().all(|b| whole.any(|w| w == b))
	}

	/// A child that reads as fast as it can while the shell does too: each byte
	/// goes to exactly one of them, and each gets its own in order.
	#[test]
	fn a_shell_and_a_child_racing_for_input_lose_and_repeat_nothing() {
		// Pseudo-random, so a byte lost and another repeated do not cancel out.
		let mut x = 1u32;
		let data: Arc<[u8]> = std::iter::repeat_with(|| {
			x ^= x << 13;
			x ^= x >> 17;
			x ^= x << 5;
			x as u8
		})
		.take(2 << 20)
		.collect();
		for channel in channels()
			.into_iter()
			.take(if cfg!(windows) { 1 } else { 3 })
		{
			let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
			let feed = Feed::over(fd.clone(), channel);
			let mut end = feed.child_end().unwrap();
			let child = thread::spawn(move || {
				let mut got = Vec::new();
				let mut buf = [0; 5000];
				loop {
					let len = 1 + got.len() % buf.len();
					match end.read(&mut buf[..len]).unwrap() {
						0 => return got,
						n => got.extend_from_slice(&buf[..n]),
					}
				}
			});
			let mut shell = Vec::new();
			while !child.is_finished() {
				feed.poll(&Context::from_waker(Waker::noop()));
				let mut buf = vec![0; 1 + shell.len() % 3000];
				if let Poll::Ready(read) =
					fd.poll_read(&mut Context::from_waker(Waker::noop()), &mut buf)
				{
					shell.extend_from_slice(&buf[..read.unwrap()]);
				}
				thread::yield_now();
			}
			let child = child.join().unwrap();
			drop(feed);
			loop {
				match shell_read(None, &fd, 4096) {
					read if read.is_empty() => break,
					read => shell.extend(read),
				}
			}
			assert_eq!(shell.len() + child.len(), data.len());
			let count = |parts: &[&[u8]]| {
				let mut count = [0usize; 256];
				for b in parts.iter().copied().flatten() {
					count[usize::from(*b)] += 1;
				}
				count
			};
			assert_eq!(count(&[&shell, &child]), count(&[&data]));
			assert!(in_order(&shell, &data) && in_order(&child, &data));
		}
	}

	/// A child that reads part of what it was sent and stops leaves the rest,
	/// wherever in the pipe or the pump it stopped.
	#[test]
	fn a_child_that_stops_early_leaves_the_rest() {
		let data = stream(300_000);
		for len in [0, 1, 4096, 65_535, 65_536, 65_537, 70_000, 140_000, 299_999, 300_000] {
			for channel in channels() {
				let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
				let feed = Feed::over(fd.clone(), channel);
				let child = feed.child_end().unwrap();
				feed.poll(&Context::from_waker(Waker::noop()));
				let mut got = child_read(&feed, &child, len);
				assert_eq!(got.len(), len);
				feed.poll(&Context::from_waker(Waker::noop()));
				drop(feed);
				loop {
					match shell_read(None, &fd, 9973) {
						read if read.is_empty() => break,
						read => got.extend(read),
					}
				}
				assert!(got[..] == data[..], "child read {len}, {} bytes in all", got.len());
			}
		}
	}

	/// The pump and the shell may wait for one read of a virtual file, which
	/// keeps its latest waker only and drops the read when it is moved. Both
	/// are woken either way, or a builtin or an external would wait forever.
	#[test]
	fn the_pump_and_the_shell_wait_for_one_read() {
		let read = Arc::new(Mutex::new(None));
		let fd = FdRef::from_file(Box::new(Slow(Arc::clone(&read))));
		let feed = Feed::new(fd.clone()).unwrap();
		let wait = || {
			let woken = [(); 2].map(|()| Arc::new(Woken::default()));
			let [pump, shell] = woken.each_ref().map(|w| Waker::from(Arc::clone(w)));
			feed.poll(&Context::from_waker(&pump));
			let polled = fd.poll_read(&mut Context::from_waker(&shell), &mut [0; 1]);
			assert!(polled.is_pending());
			move || {
				woken
					.each_ref()
					.map(|w| w.0.load(std::sync::atomic::Ordering::SeqCst))
			}
		};

		let woken = wait();
		let waker: Option<Waker> = read.lock().take();
		waker.unwrap().wake();
		assert_eq!(woken(), [true, true]);

		let woken = wait();
		fd.seek(io::SeekFrom::Current(0)).unwrap();
		assert_eq!(woken(), [true, true]);
	}

	/// A file whose reads never finish: the waker of the one in flight, which
	/// a seek drops.
	struct Slow(Arc<Mutex<Option<Waker>>>);

	impl File for Slow {
		fn poll_read(&mut self, cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
			*self.0.lock() = Some(cx.waker().clone());
			Poll::Pending
		}

		fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
			Poll::Ready(Err(io::ErrorKind::Unsupported.into()))
		}

		fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		fn seek(&mut self, _pos: io::SeekFrom) -> io::Result<u64> {
			*self.0.lock() = None;
			Ok(0)
		}

		fn kind(&self) -> crate::bash::FileKind {
			crate::bash::FileKind::Regular
		}

		fn os_handle(&self) -> Option<crate::bash::OsHandle> {
			None
		}

		fn dup(&self) -> io::Result<Box<dyn File>> {
			Ok(Box::new(Self(Arc::clone(&self.0))))
		}
	}

	/// A builtin reads on its own thread, giving back what it took too much,
	/// while externals come and go: the bytes a feed holds when it ends are
	/// back before that thread can read what follows them.
	#[test]
	fn a_shell_reader_on_another_thread_sees_feeds_come_and_go() {
		let data = stream(4 << 20);
		let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
		let reader = thread::spawn({
			let fd = fd.clone();
			move || {
				let mut got = Vec::new();
				loop {
					let mut read = shell_read(None, &fd, 777);
					if read.is_empty() {
						return got;
					}
					if got.len() % 5 == 0 {
						let excess = read.len() / 2;
						fd.seek(io::SeekFrom::Current(-(excess as i64))).unwrap();
						read.truncate(read.len() - excess);
					}
					got.extend(read);
				}
			}
		});
		while !reader.is_finished() {
			let feed = Feed::new(fd.clone()).unwrap();
			feed.poll(&Context::from_waker(Waker::noop()));
			thread::yield_now();
		}
		let got = reader.join().unwrap();
		assert!(got[..] == data[..], "{} bytes", got.len());
	}

	#[derive(Default)]
	struct Woken(std::sync::atomic::AtomicBool);

	impl Wake for Woken {
		fn wake(self: Arc<Self>) {
			self.0.store(true, std::sync::atomic::Ordering::SeqCst);
		}
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::io::Read;

	use super::*;

	/// An engine source that never has bytes and counts its live copies.
	struct Never(Arc<()>);

	impl File for Never {
		fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
			Poll::Pending
		}

		fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
			Poll::Pending
		}

		fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		fn seek(&mut self, _pos: io::SeekFrom) -> io::Result<u64> {
			Err(io::ErrorKind::Unsupported.into())
		}

		fn kind(&self) -> crate::bash::FileKind {
			crate::bash::FileKind::Pipe
		}

		fn os_handle(&self) -> Option<crate::bash::OsHandle> {
			None
		}

		fn dup(&self) -> io::Result<Box<dyn File>> {
			Ok(Box::new(Self(Arc::clone(&self.0))))
		}
	}

	/// Every output half reports its drain exactly once, however it ends: at
	/// end of file, or, dropped with its `ExtProc` while its child still
	/// holds the pipe, when the adopted rest reaches its end of file (not
	/// before: the output is not cut off).
	#[test]
	fn each_output_half_reports_its_drain_once() {
		// One drain more than there are halves: a half reporting twice would
		// reach zero.
		let tracker = Tracker::new(4);
		let (out_eof, child_out) = os::pipe(false).unwrap();
		let (out_open, child_open) = os::pipe(false).unwrap();
		let (duplex, child_duplex) = os::socket_pair().unwrap();
		let sink = || End::Fd(FdRef::from_file(Box::new(Never(Arc::new(())))));
		let mut pumps = Pumps::new(
			vec![
				Pump::Out(out_eof, sink()),
				Pump::Out(out_open, sink()),
				Pump::Duplex(sink(), duplex),
			],
			Vec::new(),
			&tracker,
		);
		drop(child_out);
		let mut cx = Context::from_waker(Waker::noop());
		pumps.poll(&mut cx, &tracker);
		pumps.poll(&mut cx, &tracker);
		assert_eq!(tracker.lock().draining(), 3, "end of file drained one half, once");
		drop(pumps);
		orphan::poll(&cx);
		assert_eq!(tracker.lock().draining(), 3, "adopted halves run on");
		drop((child_open, child_duplex));
		// Another test of this process may be polling the retained work.
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
		while tracker.lock().draining() > 1 {
			assert!(std::time::Instant::now() < deadline, "the adopted halves never drained");
			orphan::poll(&cx);
			std::thread::yield_now();
		}
		assert_eq!(tracker.lock().draining(), 1, "each drained once at its end of file");
	}

	/// An input pump waiting for engine bytes stops at the cancel: it is
	/// dropped at the next poll, releasing the engine object, and the cancel
	/// wakes the task that polls it even while output still drains.
	#[test]
	fn cancel_drops_input_waiting_on_the_engine() {
		let tracker = Tracker::new(1);
		let alive = Arc::new(());
		let src = End::File(Box::new(Never(Arc::clone(&alive))));
		let (ours, child) = os::pipe(true).unwrap();
		let mut pumps = Pumps::new(vec![Pump::In(src, ours)], Vec::new(), &tracker);
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let mut cx = Context::from_waker(&waker);
		pumps.poll(&mut cx, &tracker);
		assert!(tracker.poll(&cx).is_pending(), "output still draining");
		assert_eq!(Arc::strong_count(&alive), 2, "the pump holds the source");
		tracker.cancel_pumps();
		assert!(woken.0.load(std::sync::atomic::Ordering::SeqCst), "the cancel wakes the poller");
		pumps.poll(&mut cx, &tracker);
		assert_eq!(Arc::strong_count(&alive), 1, "the input work is gone");
		let mut rest = Vec::new();
		(&child).read_to_end(&mut rest).unwrap();
		assert!(rest.is_empty(), "the child reads end of file");
	}

	#[derive(Default)]
	struct Woken(std::sync::atomic::AtomicBool);

	impl Wake for Woken {
		fn wake(self: Arc<Self>) {
			self.0.store(true, std::sync::atomic::Ordering::SeqCst);
		}
	}
}
