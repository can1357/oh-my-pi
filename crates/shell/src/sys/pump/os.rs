//! The OS side of pumps and relays: our private end of a pipe (or, on Unix,
//! of a socket pair) as pollable I/O, and a one-shot timer, both waking the
//! polling task without blocking it.
//!
//! - **Unix**: our end is non-blocking (it is ours alone: close-on-exec and
//!   never handed to a child, so `O_NONBLOCK` on its open file description
//!   affects nobody else). I/O that would wait registers the task's waker with
//!   the process-wide readiness poller ([`ready::rewatch`]). The timer is a
//!   `timerfd` (Linux) or a kqueue timer (BSD, macOS), watched the same way.
//! - **Windows**: anonymous pipes cannot do overlapped I/O, so a pump pipe is a
//!   private named-pipe instance: our server end is overlapped, the child's
//!   client end is an ordinary synchronous handle. Our end is bound to the
//!   system thread pool (`CreateThreadpoolIo`); one read, write or connect is
//!   in flight at a time. Its OVERLAPPED and buffer live in a shared allocation
//!   the completion callback holds a reference to, so dropping the end never
//!   waits: it cancels the operation, closes the handle, and the completion
//!   (which only records the result and wakes the stored waker) frees the rest.
//!   The timer is a thread-pool timer whose callback likewise only wakes, and
//!   frees the timer once its owner is gone. No engine future is polled outside
//!   the task polling it.
//!
//! [`ready::rewatch`]: crate::sys::ready::rewatch

use std::{
	fs, io,
	task::{Context, Poll},
	time::{Duration, Instant},
};

#[cfg(windows)]
pub use self::imp::PIPE_PREFIX;
#[cfg(unix)]
pub use self::imp::socket_pair;
pub use self::imp::{Channel, OsPipe, Timer};

/// A pipe between a pump and a child: our end, and the child's end (`true`
/// = the child reads).
pub fn pipe(child_reads: bool) -> io::Result<(OsPipe, fs::File)> {
	imp::pipe(child_reads)
}

/// A named pipe the child opens by path (a process substitution's
/// `/dev/fd/N` on Windows, where no fd is inherited): our server end, which
/// waits for the child's open ([`imp::Bridge`]), and the path.
#[cfg(windows)]
pub fn named_pipe(child_reads: bool) -> io::Result<(OsPipe, String)> {
	imp::named_pipe(child_reads)
}

impl OsPipe {
	/// Read into `buf`; `Ok(0)` at end of file (every writer closed).
	pub fn poll_read(&mut self, cx: &Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.0.poll_read(cx, buf)
	}

	/// Write a prefix of `buf`; fails once the child's end is closed.
	pub fn poll_write(&mut self, cx: &Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		self.0.poll_write(cx, buf)
	}

	/// Ready once every byte accepted by [`OsPipe::poll_write`] is in the
	/// pipe (Windows completes writes in the background; Unix writes are
	/// immediate).
	#[cfg_attr(
		unix,
		allow(clippy::missing_const_for_fn, reason = "Windows waits for its write in flight")
	)]
	pub fn poll_flush(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
		self.0.poll_flush(cx)
	}

	/// Bytes waiting to be read: in the pipe, plus (Windows) those a
	/// finished read holds for the next [`OsPipe::poll_read`].
	#[cfg_attr(
		unix,
		allow(clippy::needless_pass_by_ref_mut, reason = "Windows collects a finished read")
	)]
	pub fn available(&mut self) -> io::Result<usize> {
		self.0.available()
	}

	/// Our end of a [`named_pipe`] the child reads, before there is data
	/// for it: keep it listening (spares, and instances whose client left),
	/// so the child's opens find an instance however slow the producer is.
	#[cfg_attr(
		unix,
		allow(
			clippy::unused_self,
			clippy::missing_const_for_fn,
			clippy::needless_pass_by_ref_mut,
			reason = "Unix pipes are connected"
		)
	)]
	pub fn poll_listening(&mut self, cx: &Context<'_>) {
		#[cfg(windows)]
		self.0.poll_listening(cx);
		#[cfg(unix)]
		let _ = cx;
	}

	/// Our end of a [`named_pipe`] no client holds: the child never opened
	/// it, or left without writing (no end of file comes from it).
	#[cfg_attr(
		unix,
		allow(
			clippy::unused_self,
			clippy::missing_const_for_fn,
			clippy::needless_pass_by_ref_mut,
			reason = "Unix pipes are connected"
		)
	)]
	pub fn poll_unopened(&mut self, cx: &Context<'_>) -> bool {
		#[cfg(windows)]
		{
			self.0.poll_unopened(cx)
		}
		#[cfg(unix)]
		{
			let _ = cx;
			false
		}
	}
}

impl Timer {
	/// A timer due `after` from now.
	pub fn after(after: Duration) -> Self {
		Self(imp::TimerImp::new(Instant::now() + after))
	}

	/// Ready once due. A timer the OS cannot arm is due at once, so a wait
	/// bounded by it ends early rather than never.
	pub fn poll(&mut self, cx: &Context<'_>) -> Poll<()> {
		self.0.poll(cx)
	}
}

#[cfg(unix)]
mod imp {
	#[cfg(not(target_os = "macos"))]
	use std::{
		ffi::CString,
		os::unix::{ffi::OsStrExt, fs::OpenOptionsExt},
		path::{Path, PathBuf},
		sync::atomic::{AtomicU32, Ordering},
	};
	use std::{
		fs,
		io::{self, Read, Write},
		os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
		ptr,
		task::{Context, Poll, Waker},
		time::{Duration, Instant},
	};

	use crate::sys::ready;

	/// Our non-blocking end of a pump pipe or socket pair.
	pub struct OsPipe(pub(super) UnixEnd);

	/// A one-shot timer.
	pub struct Timer(pub(super) TimerImp);

	pub struct UnixEnd {
		/// Readiness waits, one per direction (a socket pair end is pumped
		/// both ways). Declared first: forgotten by the readiness thread
		/// before the descriptor closes.
		read_watch:  Option<ready::Watch>,
		write_watch: Option<ready::Watch>,
		/// Tells when a feed's children have read all of the pipe ([`drained`]);
		/// set for those pipes only.
		#[cfg(target_os = "macos")]
		drained:     Option<OwnedFd>,
		file:        fs::File,
	}

	pub fn pipe(child_reads: bool) -> io::Result<(OsPipe, fs::File)> {
		let (r, w) = io::pipe()?;
		let (ours, theirs) = if child_reads {
			(OwnedFd::from(w), OwnedFd::from(r))
		} else {
			(OwnedFd::from(r), OwnedFd::from(w))
		};
		Ok((OsPipe(UnixEnd::new(ours)?), fs::File::from(theirs)))
	}

	/// A socket pair for a duplex pump: our end, and the child's.
	pub fn socket_pair() -> io::Result<(OsPipe, fs::File)> {
		let (ours, theirs) = std::os::unix::net::UnixStream::pair()?;
		Ok((OsPipe(UnixEnd::new(OwnedFd::from(ours))?), fs::File::from(OwnedFd::from(theirs))))
	}

	impl OsPipe {
		/// Shut down one direction of a socket pair end (`shutdown(2)`):
		/// the child reads end of file, or its writes fail.
		pub fn shutdown(&self, how: std::net::Shutdown) {
			let how = match how {
				std::net::Shutdown::Read => libc::SHUT_RD,
				std::net::Shutdown::Write => libc::SHUT_WR,
				std::net::Shutdown::Both => libc::SHUT_RDWR,
			};
			// SAFETY: plain syscall on our open descriptor.
			unsafe { libc::shutdown(self.0.file.as_raw_fd(), how) };
		}
	}

	impl UnixEnd {
		fn new(fd: OwnedFd) -> io::Result<Self> {
			let raw = fd.as_raw_fd();
			// SAFETY: fcntl on a descriptor we own. Its open file description
			// is ours alone (close-on-exec, never handed to a child).
			let flags = unsafe { libc::fcntl(raw, libc::F_GETFL) };
			// SAFETY: as above.
			if flags < 0 || unsafe { libc::fcntl(raw, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
				return Err(io::Error::last_os_error());
			}
			Ok(Self {
				read_watch: None,
				write_watch: None,
				#[cfg(target_os = "macos")]
				drained: None,
				file: fs::File::from(fd),
			})
		}

		pub fn poll_read(&mut self, cx: &Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
			let Self { read_watch, file, .. } = self;
			let fd = file.as_raw_fd();
			poll_io(cx, fd, ready::READ, read_watch, || (&*file).read(buf))
		}

		pub fn poll_write(&mut self, cx: &Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
			let Self { write_watch, file, .. } = self;
			let fd = file.as_raw_fd();
			poll_io(cx, fd, ready::WRITE, write_watch, || (&*file).write(buf))
		}

		#[cfg(not(target_os = "macos"))]
		#[allow(
			clippy::unused_self,
			clippy::needless_pass_by_ref_mut,
			reason = "same shape as the Windows end, which writes behind"
		)]
		pub const fn poll_flush(&mut self, _cx: &Context<'_>) -> Poll<io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		/// Ready at once, but a feed's pipe only once its children have read all
		/// of it ([`Channel`]).
		#[cfg(target_os = "macos")]
		pub fn poll_flush(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			let Self { write_watch, drained: Some(drained), .. } = self else {
				return Poll::Ready(Ok(()));
			};
			let fd = drained.as_raw_fd();
			poll_io(cx, fd, ready::READ, write_watch, || {
				let now = libc::timespec { tv_sec: 0, tv_nsec: 0 };
				// SAFETY: `kevent` is plain data; zero is a valid value of every
				// field.
				let mut event: libc::kevent = unsafe { std::mem::zeroed() };
				// Asked itself, the kqueue looks at the pipe again; `select` may
				// still report it as it was before the last write.
				// SAFETY: no change, room for one event, a valid timeout.
				match unsafe { libc::kevent(fd, ptr::null(), 0, &raw mut event, 1, &raw const now) } {
					0 => Err(io::ErrorKind::WouldBlock.into()),
					1.. => Ok(0),
					_ => Err(io::Error::last_os_error()),
				}
			})
			.map_ok(|_| ())
		}

		pub fn available(&self) -> io::Result<usize> {
			waiting(&self.file)
		}
	}

	/// Bytes waiting in the pipe whose read end is `read`.
	fn waiting(read: &fs::File) -> io::Result<usize> {
		let mut n: libc::c_int = 0;
		// SAFETY: FIONREAD stores the byte count into `n` for our open
		// descriptor.
		if unsafe { libc::ioctl(read.as_raw_fd(), libc::FIONREAD as _, &raw mut n) } < 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(usize::try_from(n).unwrap_or(0))
	}

	/// The children's side of a feed's pipe, and the way back out of it.
	///
	/// Children hold duplicates of the read end and wait in it, so it cannot be
	/// made non-blocking. Nothing opens a pipe a second time on macOS
	/// (`/dev/fd/N` only duplicates the descriptor), and a FIFO is no way out:
	/// kqueue never reports its end of file, so a child with an event loop
	/// (Node, Bun) would wait for it forever. So the shell reads through the
	/// children's end ([`read_waiting`]), and the write end, which could not be
	/// opened again, closes only once the children have read everything.
	#[cfg(target_os = "macos")]
	pub struct Channel(fs::File);

	#[cfg(target_os = "macos")]
	impl Channel {
		pub fn new() -> io::Result<(OsPipe, Self)> {
			let (mut pipe, read) = pipe(true)?;
			pipe.0.drained = Some(drained(&pipe.0.file)?);
			Ok((pipe, Self(read)))
		}

		/// A duplicate of the children's end.
		pub fn child_end(&self) -> io::Result<fs::File> {
			self.0.try_clone()
		}

		/// Take back all that no child has read from the pipe. Never pending: a
		/// read that would wait is called off.
		#[allow(clippy::needless_pass_by_ref_mut, reason = "same shape as the Windows channel")]
		pub fn recall(&mut self, _pipe: Option<&OsPipe>, _waker: &Waker) -> Poll<Vec<u8>> {
			let mut back = Vec::new();
			while let Ok(n @ 1..) = waiting(&self.0) {
				match read_waiting(&self.0, n) {
					Ok(got) if !got.is_empty() => back.extend(got),
					// Called off, but bytes may be left: a child holding the pipe
					// kept the read waiting.
					Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
					_ => break,
				}
			}
			Poll::Ready(back)
		}

		/// Never: a recall is never pending.
		#[allow(clippy::unused_self, reason = "same shape as the Windows channel")]
		pub const fn owes(&self) -> bool {
			false
		}

		/// Never, as [`Self::owes`].
		#[allow(
			clippy::unused_self,
			clippy::needless_pass_by_ref_mut,
			reason = "same shape as the Windows channel"
		)]
		pub const fn behind(&mut self) -> bool {
			false
		}

		/// Nothing, as [`Self::owes`].
		#[allow(
			clippy::unused_self,
			clippy::needless_pass_by_ref_mut,
			reason = "same shape as the Windows channel"
		)]
		pub const fn returned(&mut self) -> Vec<u8> {
			Vec::new()
		}

		/// None: once the write end closed, nothing is left to write again.
		#[allow(clippy::unused_self, reason = "same shape as the Linux channel")]
		pub const fn writer(&self) -> Option<OsPipe> {
			None
		}

		/// Close the write end `pipe`, the only one, and return what no child
		/// read.
		#[allow(clippy::needless_pass_by_ref_mut, reason = "same shape as the Windows channel")]
		pub fn close(&mut self, pipe: Option<OsPipe>) -> Vec<u8> {
			drop(pipe);
			let mut back = Vec::new();
			// Ends at end of file: there is no writer left.
			let _ = (&self.0).read_to_end(&mut back);
			back
		}
	}

	/// Read the `len` bytes that were waiting in the pipe `read` a moment ago,
	/// or what children have left of them since. A read of an empty pipe waits,
	/// so a thread does it, and a signal ends its wait. The signal cannot cost
	/// bytes: a read that took some returns them.
	///
	/// # Errors
	///
	/// `Interrupted` if the read was called off, with the pipe empty or in use
	/// by a child; otherwise whatever kept the read or its thread from running.
	#[cfg(target_os = "macos")]
	fn read_waiting(read: &fs::File, len: usize) -> io::Result<Vec<u8>> {
		use std::{
			os::unix::thread::JoinHandleExt,
			sync::{
				LazyLock,
				mpsc::{RecvTimeoutError, channel},
			},
		};

		/// Ignored unless handled, and nobody else's: only the wait it ends
		/// shows.
		const CALL_OFF: libc::c_int = libc::SIGURG;
		/// A read of waiting bytes takes microseconds.
		const PATIENCE: Duration = Duration::from_millis(1);
		static HANDLED: LazyLock<bool> = LazyLock::new(|| {
			const extern "C" fn end_the_wait(_: libc::c_int) {}
			// SAFETY: `sigaction` is plain data; zero is an empty mask and no
			// flags, so without `SA_RESTART` a waiting read returns.
			let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
			action.sa_sigaction = end_the_wait as *const () as usize;
			// SAFETY: a valid action whose handler does nothing.
			unsafe { libc::sigaction(CALL_OFF, &raw const action, ptr::null_mut()) == 0 }
		});

		if !*HANDLED {
			return Err(io::ErrorKind::Unsupported.into());
		}
		let mut read = read.try_clone()?;
		let (done, returned) = channel::<()>();
		let reader = std::thread::Builder::new()
			.name("shell-recall".into())
			.stack_size(64 << 10)
			.spawn(move || {
				// SAFETY: a valid set; changes this thread's mask only.
				unsafe {
					let mut set: libc::sigset_t = std::mem::zeroed();
					libc::sigemptyset(&raw mut set);
					libc::sigaddset(&raw mut set, CALL_OFF);
					libc::pthread_sigmask(libc::SIG_UNBLOCK, &raw const set, ptr::null_mut());
				}
				// In one read, or a child could take bytes from the middle.
				let mut got = vec![0; len];
				let n = read.read(&mut got);
				drop(done);
				got.truncate(n?);
				Ok(got)
			})?;
		// Again if it came before the read did.
		while returned.recv_timeout(PATIENCE) == Err(RecvTimeoutError::Timeout) {
			// SAFETY: the thread is not joined yet, so its handle is valid.
			unsafe { libc::pthread_kill(reader.as_pthread_t(), CALL_OFF) };
		}
		reader
			.join()
			.unwrap_or_else(|_| Err(io::Error::other("the recalling thread panicked")))
	}

	/// A kqueue with an event pending while the pipe that `write` writes to is
	/// empty: it asks for more space than a pipe has, which the kernel takes as
	/// all of it.
	#[cfg(target_os = "macos")]
	fn drained(write: &fs::File) -> io::Result<OwnedFd> {
		// SAFETY: `kevent` is plain data; zero is a valid value of every field.
		let mut event: libc::kevent = unsafe { std::mem::zeroed() };
		event.ident = write.as_raw_fd() as _;
		event.filter = libc::EVFILT_WRITE;
		event.flags = libc::EV_ADD;
		event.fflags = libc::NOTE_LOWAT;
		event.data = isize::MAX;
		kqueue(&event)
	}

	/// The children's side of a feed's pipe, and the way back out of it.
	///
	/// Children hold duplicates of `read` and wait in it, so it cannot be made
	/// non-blocking itself. The shell reads through an open file description of
	/// its own, which takes a path to the pipe: Linux has `/proc/self/fd/N`;
	/// elsewhere (`/dev/fd/N` only duplicates the descriptor) the pipe is a
	/// FIFO.
	#[cfg(not(target_os = "macos"))]
	pub struct Channel {
		read:   fs::File,
		/// Our own reader, once needed.
		reader: Option<fs::File>,
		path:   PathBuf,
		/// `path` is a FIFO of ours, to remove.
		fifo:   bool,
	}

	#[cfg(not(target_os = "macos"))]
	impl Channel {
		pub fn new() -> io::Result<(OsPipe, Self)> {
			#[cfg(any(target_os = "linux", target_os = "android"))]
			if Path::new("/proc/self/fd").is_dir() {
				let (pipe, read) = pipe(true)?;
				let path = format!("/proc/self/fd/{}", read.as_raw_fd()).into();
				return Ok((pipe, Self { read, reader: None, path, fifo: false }));
			}
			Self::fifo(&std::env::temp_dir()).or_else(|_| {
				// Nowhere to put one: the children keep what is in the pipe.
				let (pipe, read) = pipe(true)?;
				Ok((pipe, Self { read, reader: None, path: PathBuf::new(), fifo: false }))
			})
		}

		/// A channel over a new FIFO in `dir`.
		pub(in crate::sys::pump) fn fifo(dir: &Path) -> io::Result<(OsPipe, Self)> {
			static SEQ: AtomicU32 = AtomicU32::new(0);
			let path = loop {
				let seq = SEQ.fetch_add(1, Ordering::Relaxed);
				let path = dir.join(format!("omp-feed-{}-{seq}", std::process::id()));
				let name = CString::new(path.as_os_str().as_bytes())?;
				// SAFETY: `name` is NUL-terminated.
				if unsafe { libc::mkfifo(name.as_ptr(), 0o600) } == 0 {
					break path;
				}
				let e = io::Error::last_os_error();
				// Else left by a killed process that had our id.
				if e.kind() != io::ErrorKind::AlreadyExists {
					return Err(e);
				}
			};
			let opened = open(&path, fs::OpenOptions::new().read(true)).and_then(|read| {
				// Opened without waiting for a writer, but children wait in it.
				// SAFETY: clears the status flags of our open descriptor.
				if unsafe { libc::fcntl(read.as_raw_fd(), libc::F_SETFL, 0) } < 0 {
					return Err(io::Error::last_os_error());
				}
				Ok((open_writer(&path)?, read))
			});
			match opened {
				Ok((pipe, read)) => Ok((pipe, Self { read, reader: None, path, fifo: true })),
				Err(e) => {
					let _ = fs::remove_file(&path);
					Err(e)
				},
			}
		}

		/// A duplicate of the children's end.
		pub fn child_end(&self) -> io::Result<fs::File> {
			self.read.try_clone()
		}

		/// Take back all that no child has read from the pipe; nothing where
		/// the shell cannot have a reader of its own. Never pending: our reads
		/// do not wait.
		pub fn recall(&mut self, _pipe: Option<&OsPipe>, _waker: &Waker) -> Poll<Vec<u8>> {
			let mut back = Vec::new();
			while let Ok(n @ 1..) = waiting(&self.read) {
				if self.reader.is_none() {
					self.reader = open(&self.path, fs::OpenOptions::new().read(true)).ok();
				}
				let Some(mut reader) = self.reader.as_ref() else {
					break;
				};
				// In one read, or a child could take bytes from the middle.
				let start = back.len();
				back.resize(start + n, 0);
				let got = reader.read(&mut back[start..]);
				back.truncate(start + got.as_ref().map_or(0, |n| *n));
				match got {
					Ok(1..) => {},
					Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
					// A child was faster.
					_ => break,
				}
			}
			Poll::Ready(back)
		}

		/// Never: a recall is never pending.
		#[allow(clippy::unused_self, reason = "same shape as the Windows channel")]
		pub const fn owes(&self) -> bool {
			false
		}

		/// Never, as [`Self::owes`].
		#[allow(
			clippy::unused_self,
			clippy::needless_pass_by_ref_mut,
			reason = "same shape as the Windows channel"
		)]
		pub const fn behind(&mut self) -> bool {
			false
		}

		/// Nothing, as [`Self::owes`].
		#[allow(
			clippy::unused_self,
			clippy::needless_pass_by_ref_mut,
			reason = "same shape as the Windows channel"
		)]
		pub const fn returned(&mut self) -> Vec<u8> {
			Vec::new()
		}

		/// A new write end, once the pipe's own is closed.
		pub fn writer(&self) -> Option<OsPipe> {
			open_writer(&self.path).ok()
		}

		/// Close the write end `pipe`, the only one, and return what no child
		/// read.
		#[allow(clippy::needless_pass_by_ref_mut, reason = "same shape as the Windows channel")]
		pub fn close(&mut self, pipe: Option<OsPipe>) -> Vec<u8> {
			drop(pipe);
			let mut back = Vec::new();
			// Ends at end of file: there is no writer left.
			let _ = (&self.read).read_to_end(&mut back);
			back
		}
	}

	#[cfg(not(target_os = "macos"))]
	impl Drop for Channel {
		fn drop(&mut self) {
			if self.fifo {
				let _ = fs::remove_file(&self.path);
			}
		}
	}

	/// Open the pipe at `path` without waiting for its other side.
	#[cfg(not(target_os = "macos"))]
	fn open(path: &Path, options: &mut fs::OpenOptions) -> io::Result<fs::File> {
		options.custom_flags(libc::O_NONBLOCK).open(path)
	}

	#[cfg(not(target_os = "macos"))]
	fn open_writer(path: &Path) -> io::Result<OsPipe> {
		let file = open(path, fs::OpenOptions::new().write(true))?;
		UnixEnd::new(OwnedFd::from(file)).map(OsPipe)
	}

	/// Run `op` on the non-blocking `fd`; on `WouldBlock` register the
	/// waker for `events` (an earlier wait takes it in place, so only the
	/// latest waker is kept) and try once more, as readiness may have come
	/// before the registration did.
	fn poll_io(
		cx: &Context<'_>,
		fd: RawFd,
		events: i16,
		watch: &mut Option<ready::Watch>,
		mut op: impl FnMut() -> io::Result<usize>,
	) -> Poll<io::Result<usize>> {
		let mut registered = false;
		loop {
			match op() {
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				Err(e) if e.kind() == io::ErrorKind::WouldBlock => {},
				r => {
					*watch = None;
					return Poll::Ready(r);
				},
			}
			if registered {
				return Poll::Pending;
			}
			if let Err(e) = ready::rewatch(watch, fd, events, cx.waker()) {
				return Poll::Ready(Err(e));
			}
			registered = true;
		}
	}

	pub struct TimerImp {
		/// Declared first: forgotten before the timer descriptor closes.
		watch:    Option<ready::Watch>,
		fd:       Option<OwnedFd>,
		deadline: Instant,
	}

	impl TimerImp {
		pub const fn new(deadline: Instant) -> Self {
			Self { watch: None, fd: None, deadline }
		}

		pub fn poll(&mut self, cx: &Context<'_>) -> Poll<()> {
			if Instant::now() >= self.deadline {
				self.watch = None;
				return Poll::Ready(());
			}
			if self.fd.is_none() {
				match arm(self.deadline) {
					Ok(fd) => self.fd = Some(fd),
					Err(_) => return Poll::Ready(()),
				}
			}
			let Some(fd) = self.fd.as_ref().map(AsRawFd::as_raw_fd) else {
				return Poll::Ready(());
			};
			if ready::rewatch(&mut self.watch, fd, ready::READ, cx.waker()).is_err() {
				return Poll::Ready(());
			}
			if Instant::now() >= self.deadline {
				Poll::Ready(())
			} else {
				Poll::Pending
			}
		}
	}

	/// Time left until `deadline`, rounded up so the OS timer never fires
	/// before the [`Instant`] check agrees.
	fn left(deadline: Instant) -> Duration {
		deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(1)
	}

	/// A descriptor that turns readable at `deadline` (`timerfd`).
	#[cfg(any(target_os = "linux", target_os = "android"))]
	fn arm(deadline: Instant) -> io::Result<OwnedFd> {
		let left = left(deadline);
		// SAFETY: plain syscall; the descriptor it returns is ours.
		let fd = unsafe {
			libc::timerfd_create(libc::CLOCK_MONOTONIC, libc::TFD_CLOEXEC | libc::TFD_NONBLOCK)
		};
		if fd < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: a fresh descriptor nobody else owns.
		let fd = unsafe { OwnedFd::from_raw_fd(fd) };
		let spec = libc::itimerspec {
			it_interval: libc::timespec { tv_sec: 0, tv_nsec: 0 },
			it_value:    libc::timespec {
				tv_sec:  left.as_secs() as _,
				tv_nsec: left.subsec_nanos() as _,
			},
		};
		// SAFETY: `spec` is valid; the old value is not wanted.
		if unsafe { libc::timerfd_settime(fd.as_raw_fd(), 0, &raw const spec, ptr::null_mut()) } < 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(fd)
	}

	/// A descriptor that turns readable at `deadline`: a kqueue holding one
	/// timer event (a kqueue polls readable while it has pending events).
	#[cfg(any(
		target_vendor = "apple",
		target_os = "freebsd",
		target_os = "netbsd",
		target_os = "openbsd",
		target_os = "dragonfly"
	))]
	fn arm(deadline: Instant) -> io::Result<OwnedFd> {
		// SAFETY: `kevent` is plain data; zero is a valid value of every field.
		let mut event: libc::kevent = unsafe { std::mem::zeroed() };
		event.ident = 1;
		event.filter = libc::EVFILT_TIMER;
		event.flags = libc::EV_ADD | libc::EV_ONESHOT;
		// Milliseconds, the default unit.
		event.data = left(deadline).as_millis().min(i32::MAX as u128) as _;
		kqueue(&event)
	}

	/// A kqueue that watches for the one `event`.
	#[cfg(any(
		target_vendor = "apple",
		target_os = "freebsd",
		target_os = "netbsd",
		target_os = "openbsd",
		target_os = "dragonfly"
	))]
	fn kqueue(event: &libc::kevent) -> io::Result<OwnedFd> {
		// SAFETY: plain syscall; the descriptor it returns is ours.
		let kq = unsafe { libc::kqueue() };
		if kq < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: a fresh descriptor nobody else owns.
		let kq = unsafe { OwnedFd::from_raw_fd(kq) };
		// SAFETY: fcntl on our descriptor (a kqueue is not inherited by a fork;
		// close-on-exec keeps it out of an exec'd child as well).
		unsafe { libc::fcntl(kq.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
		// SAFETY: one valid change, no event list, no timeout.
		if unsafe { libc::kevent(kq.as_raw_fd(), event, 1, ptr::null_mut(), 0, ptr::null()) } < 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(kq)
	}

	/// No pollable timer here: the timer is due at once.
	#[cfg(not(any(
		target_os = "linux",
		target_os = "android",
		target_vendor = "apple",
		target_os = "freebsd",
		target_os = "netbsd",
		target_os = "openbsd",
		target_os = "dragonfly"
	)))]
	fn arm(_deadline: Instant) -> io::Result<OwnedFd> {
		Err(io::ErrorKind::Unsupported.into())
	}
}

#[cfg(windows)]
mod imp {
	use std::{
		cell::UnsafeCell,
		ffi::c_void,
		fs,
		io::{self, Read},
		mem,
		os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
		ptr,
		sync::{
			Arc, LazyLock,
			atomic::{AtomicU32, Ordering},
			mpsc::{Receiver, RecvTimeoutError, channel},
		},
		task::{Context, Poll, Waker},
		time::{Duration, Instant},
	};

	use parking_lot::Mutex;
	use windows_sys::Win32::{
		Foundation::{
			ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_PIPE_CONNECTED,
			ERROR_PIPE_NOT_CONNECTED, FILETIME, GENERIC_READ, GENERIC_WRITE, HANDLE,
			INVALID_HANDLE_VALUE, STATUS_PENDING,
		},
		Storage::FileSystem::{
			CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_READ_ATTRIBUTES,
			FILE_WRITE_ATTRIBUTES, OPEN_EXISTING, PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND, ReadFile,
			WriteFile,
		},
		System::{
			IO::{CancelIoEx, OVERLAPPED},
			Pipes::{
				ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
				PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
				PeekNamedPipe,
			},
			Threading::{
				CancelThreadpoolIo, CloseThreadpoolIo, CloseThreadpoolTimer, CreateThreadpoolIo,
				CreateThreadpoolTimer, PTP_CALLBACK_INSTANCE, PTP_IO, PTP_TIMER, SetThreadpoolTimer,
				StartThreadpoolIo,
			},
		},
	};

	/// Pipe buffer size, and the size of one read or write in flight.
	const BUF: usize = 64 << 10;

	/// Our overlapped end of a pump pipe (or the instances of a
	/// [`named_pipe`] still choosing it).
	pub struct OsPipe(pub(super) WinPipe);

	/// A one-shot timer.
	pub struct Timer(pub(super) TimerImp);

	fn owned(h: HANDLE) -> io::Result<OwnedHandle> {
		if h.is_null() || h == INVALID_HANDLE_VALUE {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: a fresh, valid handle nobody else owns.
		Ok(unsafe { OwnedHandle::from_raw_handle(h.cast()) })
	}

	fn raw(h: &OwnedHandle) -> HANDLE {
		h.as_raw_handle().cast()
	}

	fn is_os(e: &io::Error, code: u32) -> bool {
		e.raw_os_error() == Some(code as i32)
	}

	/// The writer is gone: end of file for a reader.
	fn hung_up(e: &io::Error) -> bool {
		is_os(e, ERROR_BROKEN_PIPE) || is_os(e, ERROR_PIPE_NOT_CONNECTED)
	}

	/// Where this process may create named pipes: `\\.\pipe\LOCAL\` inside an
	/// `AppContainer`, which may create them nowhere else (any other name fails
	/// with access denied, so every spawn would), else `\\.\pipe\`. Not
	/// `LOCAL\` everywhere: outside an `AppContainer` it is a plain name with a
	/// backslash, and programs that probe the path first, like `cmd`'s
	/// `type`, report it not found.
	pub static PIPE_PREFIX: LazyLock<&'static str> = LazyLock::new(|| {
		use windows_sys::Win32::{
			Foundation::CloseHandle,
			Security::{GetTokenInformation, TOKEN_QUERY, TokenIsAppContainer},
			System::Threading::{GetCurrentProcess, OpenProcessToken},
		};
		let mut token: HANDLE = ptr::null_mut();
		// SAFETY: the pseudo handle needs no closing; `token` is written on
		// success.
		if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
			return r"\\.\pipe\";
		}
		let mut is_app_container = 0u32;
		let mut len = 0u32;
		// SAFETY: a valid token and a u32 buffer of the size we pass.
		let ok = unsafe {
			GetTokenInformation(
				token,
				TokenIsAppContainer,
				(&raw mut is_app_container).cast(),
				size_of::<u32>() as u32,
				&mut len,
			)
		};
		// SAFETY: `token` is ours and still open.
		unsafe { CloseHandle(token) };
		if ok != 0 && is_app_container != 0 {
			r"\\.\pipe\LOCAL\"
		} else {
			r"\\.\pipe\"
		}
	});

	/// A fresh pipe name `<PIPE_PREFIX>obash-pump-<pid>-<n>` (NUL-terminated
	/// UTF-16 beside it).
	fn pipe_name() -> (String, Vec<u16>) {
		static SEQ: AtomicU32 = AtomicU32::new(0);
		let name = format!(
			"{}obash-pump-{}-{}",
			*PIPE_PREFIX,
			std::process::id(),
			SEQ.fetch_add(1, Ordering::Relaxed)
		);
		let wide = name.encode_utf16().chain([0]).collect();
		(name, wide)
	}

	/// An overlapped server instance of pipe `wide` (the first creates it),
	/// of at most `max` instances, buffering `buf` bytes; ours, not inheritable.
	fn instance(
		wide: &[u16],
		child_reads: bool,
		first: bool,
		max: u32,
		buf: usize,
	) -> io::Result<OwnedHandle> {
		let access = if child_reads {
			PIPE_ACCESS_OUTBOUND
		} else {
			PIPE_ACCESS_INBOUND
		};
		let first = if first {
			FILE_FLAG_FIRST_PIPE_INSTANCE
		} else {
			0
		};
		// SAFETY: `wide` is NUL-terminated; null security attributes.
		owned(unsafe {
			CreateNamedPipeW(
				wide.as_ptr(),
				access | first | FILE_FLAG_OVERLAPPED,
				PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
				max,
				buf as u32,
				buf as u32,
				0,
				ptr::null(),
			)
		})
	}

	pub fn pipe(child_reads: bool) -> io::Result<(OsPipe, fs::File)> {
		pipe_of(child_reads, BUF)
	}

	/// [`pipe`] buffering `buf` bytes.
	fn pipe_of(child_reads: bool, buf: usize) -> io::Result<(OsPipe, fs::File)> {
		let (_, wide) = pipe_name();
		let server = instance(&wide, child_reads, true, 1, buf)?;
		// The access `CreatePipe` gives its ends: the child can query and set
		// the pipe state of its own end.
		let desired = if child_reads {
			GENERIC_READ | FILE_WRITE_ATTRIBUTES
		} else {
			GENERIC_WRITE | FILE_READ_ATTRIBUTES
		};
		// SAFETY: opens the client end of the instance just created,
		// synchronous (no FILE_FLAG_OVERLAPPED), as children expect.
		let client = owned(unsafe {
			CreateFileW(wide.as_ptr(), desired, 0, ptr::null(), OPEN_EXISTING, 0, ptr::null_mut())
		})?;
		Ok((OsPipe(WinPipe::End(WinEnd::new(server)?)), fs::File::from(client)))
	}

	pub fn named_pipe(child_reads: bool) -> io::Result<(OsPipe, String)> {
		let (name, wide) = pipe_name();
		let first = WinEnd::new(instance(&wide, child_reads, true, PIPE_UNLIMITED_INSTANCES, BUF)?)?;
		let bridge = Bridge {
			wide,
			child_reads,
			listeners: vec![Listener { end: first, since: None }],
			chosen: None,
			timer: None,
		};
		Ok((OsPipe(WinPipe::Bridge(Box::new(bridge))), name))
	}

	/// Our side of a pump pipe: one end, or a [`Bridge`] still choosing it.
	pub enum WinPipe {
		End(WinEnd),
		Bridge(Box<Bridge>),
	}

	impl WinPipe {
		pub fn poll_read(&mut self, cx: &Context<'_>, out: &mut [u8]) -> Poll<io::Result<usize>> {
			match self {
				Self::End(e) => e.poll_read(cx, out),
				Self::Bridge(b) => b.poll_read(cx, out),
			}
		}

		pub fn poll_write(&mut self, cx: &Context<'_>, data: &[u8]) -> Poll<io::Result<usize>> {
			match self {
				Self::End(e) => e.poll_write(cx, data),
				Self::Bridge(b) => b.poll_write(cx, data),
			}
		}

		pub fn poll_flush(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			match self {
				Self::End(e) => e.poll_flush(cx),
				Self::Bridge(b) => b
					.chosen
					.as_mut()
					.map_or(Poll::Ready(Ok(())), |e| e.poll_flush(cx)),
			}
		}

		pub fn available(&mut self) -> io::Result<usize> {
			match self {
				Self::End(e) => e.available(),
				Self::Bridge(b) => b.chosen.as_mut().map_or(Ok(0), WinEnd::available),
			}
		}

		/// [`OsPipe::poll_listening`].
		pub fn poll_listening(&mut self, cx: &Context<'_>) {
			if let Self::Bridge(b) = self
				&& b.child_reads
				&& b.chosen.is_none()
				&& b.poll_listen(cx).is_ok()
			{
				for l in &mut b.listeners {
					if l.since.is_some() && l.end.inflight == Inflight::Idle && !l.end.client_open() {
						if l.end.inflight == Inflight::Idle {
							l.end.relisten();
						}
						l.since = None;
					}
				}
				let _ = b.poll_listen(cx);
			}
		}

		/// [`OsPipe::poll_unopened`]: the connects that completed taken first.
		pub fn poll_unopened(&mut self, cx: &Context<'_>) -> bool {
			match self {
				Self::Bridge(b) if b.chosen.is_none() => {
					b.poll_listen(cx).is_err() || b.listeners.iter().all(|l| l.since.is_none())
				},
				_ => false,
			}
		}

		/// Whether a pipe without a buffer ([`Channel`]) holds unread bytes.
		fn unread(&self) -> bool {
			matches!(self, Self::End(e) if e.writing())
		}
	}

	/// How long a connection must last before the child's reading takes it
	/// for its real open: programs open a path once just to look at it
	/// (`cmd`'s `type`, the MSYS runtime's `stat`) and close it at once.
	const SETTLE: std::time::Duration = std::time::Duration::from_millis(30);

	/// Server instances kept listening while a [`Bridge`] chooses.
	const SPARE: usize = 2;

	/// At most this many instances (connections) while choosing.
	const MAX_INSTANCES: usize = 16;

	/// A named pipe a child opens by path ([`named_pipe`]). A probing open
	/// would take a single instance for good (the real open then finds every
	/// instance busy), so instances keep listening until the connection the
	/// child uses is known: for its reading, the newest still open once it
	/// settled ([`SETTLE`]); for its writing, the first that delivers bytes.
	/// The others close.
	pub struct Bridge {
		wide:        Vec<u16>,
		child_reads: bool,
		listeners:   Vec<Listener>,
		chosen:      Option<WinEnd>,
		timer:       Option<TimerImp>,
	}

	struct Listener {
		end:   WinEnd,
		/// When its client connected; `None` while listening.
		since: Option<Instant>,
	}

	impl Bridge {
		/// Drive the instances' connects, keeping [`SPARE`] listening.
		fn poll_listen(&mut self, cx: &Context<'_>) -> io::Result<()> {
			loop {
				let mut i = 0;
				while i < self.listeners.len() {
					let l = &mut self.listeners[i];
					if l.since.is_none() {
						match l.end.poll_connect(cx) {
							Poll::Ready(Ok(())) => l.since = Some(Instant::now()),
							Poll::Ready(Err(e)) => {
								if self.listeners.len() == 1 {
									return Err(e);
								}
								self.listeners.swap_remove(i);
								continue;
							},
							Poll::Pending => {},
						}
					}
					i += 1;
				}
				let waiting = self.listeners.iter().filter(|l| l.since.is_none()).count();
				if waiting >= SPARE || self.listeners.len() >= MAX_INSTANCES {
					return Ok(());
				}
				let end = WinEnd::new(instance(
					&self.wide,
					self.child_reads,
					false,
					PIPE_UNLIMITED_INSTANCES,
					BUF,
				)?)?;
				self.listeners.push(Listener { end, since: None });
			}
		}

		/// The child reads: the newest connection still open once settled.
		fn poll_write(&mut self, cx: &Context<'_>, data: &[u8]) -> Poll<io::Result<usize>> {
			loop {
				if let Some(end) = &mut self.chosen {
					return end.poll_write(cx, data);
				}
				if let Err(e) = self.poll_listen(cx) {
					return Poll::Ready(Err(e));
				}
				let newest = self
					.listeners
					.iter()
					.enumerate()
					.filter_map(|(i, l)| l.since.map(|t| (i, t)))
					.max_by_key(|&(_, t)| t);
				let Some((i, since)) = newest else {
					return Poll::Pending;
				};
				let settled = since + SETTLE;
				if Instant::now() < settled {
					let timer = self.timer.get_or_insert_with(|| TimerImp::new(settled));
					if timer.poll(cx).is_pending() {
						return Poll::Pending;
					}
					self.timer = None;
					continue;
				}
				if self.listeners[i].end.client_open() {
					self.chosen = Some(self.listeners.swap_remove(i).end);
					self.listeners.clear();
				} else {
					let l = &mut self.listeners[i];
					if l.end.inflight == Inflight::Idle {
						l.end.relisten();
					}
					l.since = None;
				}
			}
		}

		/// The child writes: the first connection that delivers bytes.
		fn poll_read(&mut self, cx: &Context<'_>, out: &mut [u8]) -> Poll<io::Result<usize>> {
			if let Some(end) = &mut self.chosen {
				return end.poll_read(cx, out);
			}
			if out.is_empty() {
				return Poll::Ready(Ok(0));
			}
			if let Err(e) = self.poll_listen(cx) {
				return Poll::Ready(Err(e));
			}
			for i in 0..self.listeners.len() {
				if self.listeners[i].since.is_none() {
					continue;
				}
				match self.listeners[i].end.poll_read(cx, out) {
					Poll::Ready(Ok(n)) if n > 0 => {
						self.chosen = Some(self.listeners.swap_remove(i).end);
						self.listeners.clear();
						return Poll::Ready(Ok(n));
					},
					// A client gone without writing (a probe, or a child that
					// wrote nothing): listen again.
					Poll::Ready(_) => {
						let l = &mut self.listeners[i];
						l.end.relisten();
						l.since = None;
						cx.waker().wake_by_ref();
					},
					Poll::Pending => {},
				}
			}
			Poll::Pending
		}
	}

	/// How long the shell waits for a recall's read, which takes microseconds
	/// unless a child is ahead of it, before it goes on to other work.
	const PATIENCE: Duration = Duration::from_millis(5);

	/// How long the pump leaves the pipe alone for a recall's read to return.
	const TURN: Duration = Duration::from_millis(50);

	/// The children's side of a feed's pipe, and the way back out of it.
	///
	/// The pipe has no buffer of its own, so a write is in flight exactly while
	/// the children have not read all of it, and one read takes the rest of it
	/// back. That read goes through the children's end, the pipe's only client
	/// handle, which is synchronous: the system runs one operation on it at a
	/// time, and one that queues behind a child's blocking read cannot be
	/// cancelled. A child may get there first, so a thread does the reading,
	/// and the shell waits its turn as a second reader of one pipe does.
	pub struct Channel {
		read: fs::File,
		/// The read a thread is in, until it returned.
		reading: Option<Receiver<Vec<u8>>>,
		/// What reads returned, in order, that no recall has handed out.
		back: Vec<u8>,
		/// Holds each read up, as a busy system may.
		#[cfg(test)]
		pub(in crate::sys::pump) stall: Duration,
	}

	impl Channel {
		pub fn new() -> io::Result<(OsPipe, Self)> {
			let (pipe, read) = pipe_of(true, 0)?;
			let channel = Self {
				read,
				reading: None,
				back: Vec::new(),
				#[cfg(test)]
				stall: Duration::ZERO,
			};
			Ok((pipe, channel))
		}

		/// A duplicate of the children's end.
		pub fn child_end(&self) -> io::Result<fs::File> {
			self.read.try_clone()
		}

		/// Take back all that no child has read from the pipe. Pending when a
		/// child got to it first and waits for more; `waker` is woken once the
		/// shell's turn came. Ready only with no read under way and the pipe
		/// empty, so what it returns is the head of the stream, whatever was
		/// written meanwhile.
		pub fn recall(&mut self, pipe: Option<&OsPipe>, waker: &Waker) -> Poll<Vec<u8>> {
			if self.is_reading(Duration::ZERO) {
				return Poll::Pending;
			}
			// That read left nothing. Not asked again after it: the write's
			// status trails it by a moment, and a second read would wait.
			if pipe.is_some_and(|p| p.0.unread())
				&& self.start_read(waker.clone()).is_ok()
				&& self.is_reading(PATIENCE)
			{
				return Poll::Pending;
			}
			Poll::Ready(self.returned())
		}

		fn start_read(&mut self, waker: Waker) -> io::Result<()> {
			let mut read = self.read.try_clone()?;
			let (done, reading) = channel();
			#[cfg(test)]
			let stall = self.stall;
			std::thread::Builder::new()
				.name("shell-recall".into())
				.stack_size(64 << 10)
				.spawn(move || {
					// All of one write: never more is in the pipe.
					let mut got = vec![0; BUF];
					#[cfg(test)]
					std::thread::sleep(stall);
					let n = read.read(&mut got).unwrap_or(0);
					#[cfg(test)]
					std::thread::sleep(stall);
					got.truncate(n);
					let _ = done.send(got);
					waker.wake();
				})?;
			self.reading = Some(reading);
			Ok(())
		}

		/// Whether the read under way has still not returned after `limit`.
		fn is_reading(&mut self, limit: Duration) -> bool {
			let Some(reading) = &self.reading else {
				return false;
			};
			match reading.recv_timeout(limit) {
				Ok(mut got) => self.back.append(&mut got),
				Err(RecvTimeoutError::Timeout) => return true,
				Err(RecvTimeoutError::Disconnected) => {},
			}
			self.reading = None;
			false
		}

		/// Whether a pending [`Self::recall`] is still to be taken up.
		pub const fn owes(&self) -> bool {
			self.reading.is_some() || !self.back.is_empty()
		}

		/// Whether a pending [`Self::recall`] is behind a child, which only
		/// more input moves on. Its thread may as well hold bytes that go
		/// before any more, so this gives it [`TURN`] to return them.
		pub fn behind(&mut self) -> bool {
			self.is_reading(TURN)
		}

		/// What reads returned that no [`Self::recall`] handed out.
		pub fn returned(&mut self) -> Vec<u8> {
			mem::take(&mut self.back)
		}

		/// None: the write end closes only once the children read everything,
		/// so nothing is left to write again, and a closed pipe is gone.
		#[allow(clippy::unused_self, reason = "same shape as the Unix channel")]
		pub const fn writer(&self) -> Option<OsPipe> {
			None
		}

		/// Close the write end `pipe`, the only one, and return what no child
		/// read.
		pub fn close(&mut self, pipe: Option<OsPipe>) -> Vec<u8> {
			if let Poll::Ready(back) = self.recall(pipe.as_ref(), Waker::noop()) {
				return back;
			}
			// Closing discards a write still in flight, so the read, or a child
			// ahead of it, must have it first.
			while pipe.as_ref().is_some_and(|p| p.0.unread()) {
				std::thread::yield_now();
			}
			// Ends every read that waits.
			drop(pipe);
			while self.is_reading(TURN) {}
			self.returned()
		}
	}

	impl OsPipe {
		/// Our overlapped server end of a named pipe (a process
		/// substitution's), not connected yet.
		pub fn server(handle: OwnedHandle) -> io::Result<Self> {
			WinEnd::new(handle).map(|e| Self(WinPipe::End(e)))
		}

		/// Ready once a client connected (also when it already left: the I/O
		/// then reports end of file or a broken pipe).
		pub fn poll_connect(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			match &mut self.0 {
				WinPipe::End(e) => e.poll_connect(cx),
				WinPipe::Bridge(_) => Poll::Ready(Ok(())),
			}
		}
	}

	/// The completion side of an end: the OVERLAPPED of the operation in
	/// flight (first, so the completion's OVERLAPPED pointer is this
	/// allocation's), its buffer, and what the owner learns. The kernel and
	/// the owner take turns on `ov` and `buf`: the owner touches them only
	/// with no operation in flight.
	#[repr(C)]
	struct Op {
		ov:    UnsafeCell<OVERLAPPED>,
		buf:   UnsafeCell<Box<[u8]>>,
		state: Mutex<OpState>,
	}

	#[derive(Default)]
	struct OpState {
		/// The finished operation: its Win32 error (0: success) and the bytes
		/// it moved.
		done:   Option<(u32, usize)>,
		waker:  Option<Waker>,
		/// The owner is gone while the operation ran: the completion closes
		/// the I/O object (the handle is closed already).
		orphan: Option<PTP_IO>,
	}

	#[allow(
		clippy::non_send_fields_in_send_ty,
		reason = "the OVERLAPPED's raw handle is only touched by the kernel or the owner, never both"
	)]
	// SAFETY: `ov` and `buf` are used by the kernel during an operation and
	// by the owner between operations, never both; `state` is locked.
	unsafe impl Send for Op {}
	// SAFETY: as above.
	unsafe impl Sync for Op {}

	/// Thread-pool completion of an operation on an end: record the result,
	/// wake the owner's task, release the operation's reference (freeing the
	/// buffer once the owner is gone) and, for a gone owner, the I/O object.
	/// It never polls anything.
	unsafe extern "system" fn on_complete(
		_instance: PTP_CALLBACK_INSTANCE,
		_context: *mut c_void,
		overlapped: *mut c_void,
		result: u32,
		moved: usize,
		_io: PTP_IO,
	) {
		if overlapped.is_null() {
			return;
		}
		// SAFETY: `overlapped` is the `ov` of an `Op`, its first field, whose
		// reference `WinEnd::start` handed to this completion.
		let op = unsafe { Arc::from_raw(overlapped.cast::<Op>().cast_const()) };
		let (waker, orphan) = {
			let mut st = op.state.lock();
			st.done = Some((result, moved));
			(st.waker.take(), st.orphan.take())
		};
		if let Some(tp) = orphan {
			// SAFETY: handed over by the gone owner, its handle closed and
			// nothing in flight any more; freed once this callback returns.
			unsafe { CloseThreadpoolIo(tp) };
		}
		if let Some(w) = waker {
			w.wake();
		}
	}

	/// The operation in flight on a [`WinEnd`].
	#[derive(Clone, Copy, PartialEq, Eq)]
	enum Inflight {
		Idle,
		Connecting,
		Reading,
		/// A write of the first `len` bytes of the buffer.
		Writing {
			len: usize,
		},
	}

	/// An operation to start.
	#[derive(Clone, Copy)]
	enum Kind {
		Connect,
		Read,
		Write(usize),
	}

	pub struct WinEnd {
		/// Our end; `None` only while dropping.
		handle:   Option<OwnedHandle>,
		/// The thread-pool I/O object our handle is bound to.
		tp:       PTP_IO,
		op:       Arc<Op>,
		inflight: Inflight,
		/// A finished read's bytes not handed out yet: `buf[start..end]`.
		start:    usize,
		end:      usize,
		eof:      bool,
	}

	impl WinEnd {
		fn new(handle: OwnedHandle) -> io::Result<Self> {
			// SAFETY: binds our overlapped handle to the default thread pool;
			// completions come to `on_complete`.
			let tp = unsafe {
				CreateThreadpoolIo(raw(&handle), Some(on_complete), ptr::null_mut(), ptr::null())
			};
			if tp == 0 {
				return Err(io::Error::last_os_error());
			}
			let op = Arc::new(Op {
				ov:    UnsafeCell::new(OVERLAPPED::default()),
				buf:   UnsafeCell::new(vec![0; BUF].into_boxed_slice()),
				state: Mutex::default(),
			});
			Ok(Self {
				handle: Some(handle),
				tp,
				op,
				inflight: Inflight::Idle,
				start: 0,
				end: 0,
				eof: false,
			})
		}

		fn raw(&self) -> HANDLE {
			self.handle.as_ref().map_or(INVALID_HANDLE_VALUE, raw)
		}

		/// The buffer, between operations.
		fn buf(&mut self) -> &mut [u8] {
			// SAFETY: no operation is in flight (callers check `inflight`), so
			// the kernel does not use it.
			unsafe { &mut *self.op.buf.get() }
		}

		/// Start an operation; on `Ok` its completion comes (also for one
		/// that finished at once: our handle is not set to skip completion
		/// packets on success).
		fn start(&mut self, kind: Kind) -> io::Result<()> {
			self.op.state.lock().done = None;
			let ov = self.op.ov.get();
			// SAFETY: no operation is in flight: only we touch `ov`.
			unsafe { *ov = OVERLAPPED::default() };
			let reference = Arc::into_raw(Arc::clone(&self.op));
			let h = self.raw();
			// SAFETY: announces the operation started below to the thread pool.
			unsafe { StartThreadpoolIo(self.tp) };
			// SAFETY: `ov` and the buffer live in `op`, which the completion
			// keeps alive through `reference`; nothing else touches them
			// until it came.
			let ok = unsafe {
				let buf = &mut *self.op.buf.get();
				match kind {
					Kind::Connect => ConnectNamedPipe(h, ov),
					Kind::Read => ReadFile(h, buf.as_mut_ptr(), buf.len() as u32, ptr::null_mut(), ov),
					Kind::Write(len) => WriteFile(h, buf.as_ptr(), len as u32, ptr::null_mut(), ov),
				}
			};
			if ok == 0 {
				let e = io::Error::last_os_error();
				if !is_os(&e, ERROR_IO_PENDING) {
					// A call that failed at once queues no completion.
					// SAFETY: undoes the `StartThreadpoolIo` above.
					unsafe { CancelThreadpoolIo(self.tp) };
					// SAFETY: the reference made above, never handed out.
					drop(unsafe { Arc::from_raw(reference) });
					return Err(e);
				}
			}
			self.inflight = match kind {
				Kind::Connect => Inflight::Connecting,
				Kind::Read => Inflight::Reading,
				Kind::Write(len) => Inflight::Writing { len },
			};
			Ok(())
		}

		/// The result of the operation in flight once it completed; else
		/// `cx`'s task is woken by the completion.
		fn poll_op(&mut self, cx: &Context<'_>) -> Poll<io::Result<usize>> {
			let mut st = self.op.state.lock();
			if let Some((code, moved)) = st.done.take() {
				drop(st);
				self.inflight = Inflight::Idle;
				return Poll::Ready(if code == 0 {
					Ok(moved)
				} else {
					Err(io::Error::from_raw_os_error(code as i32))
				});
			}
			if !st.waker.as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
				st.waker = Some(cx.waker().clone());
			}
			Poll::Pending
		}

		/// Take a finished read's result into `start..end` / `eof`.
		fn took(&mut self, r: io::Result<usize>) -> io::Result<()> {
			match r {
				// A zero-byte write on the other end completes a read with
				// nothing: not the end of the stream.
				Ok(n) => {
					self.start = 0;
					self.end = n;
					Ok(())
				},
				Err(e) if hung_up(&e) => {
					self.eof = true;
					Ok(())
				},
				Err(e) => Err(e),
			}
		}

		fn poll_connect(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			let r = match self.inflight {
				Inflight::Idle => match self.start(Kind::Connect) {
					Ok(()) => return self.poll_connect(cx),
					Err(e) => Err(e),
				},
				Inflight::Connecting => std::task::ready!(self.poll_op(cx)).map(drop),
				Inflight::Reading | Inflight::Writing { .. } => Ok(()),
			};
			Poll::Ready(match r {
				// Connected before we asked, or connected and gone already.
				Err(e) if is_os(&e, ERROR_PIPE_CONNECTED) || is_os(&e, ERROR_NO_DATA) => Ok(()),
				r => r,
			})
		}

		/// After its client left (a [`Bridge`] instance a probing open took):
		/// disconnect and listen again, the next [`Self::poll_connect`]
		/// waiting for a new client. Only with no operation in flight.
		fn relisten(&mut self) {
			// SAFETY: our own server handle; nothing is in flight on it.
			unsafe { DisconnectNamedPipe(self.raw()) };
			self.inflight = Inflight::Idle;
			self.start = 0;
			self.end = 0;
			self.eof = false;
		}

		/// Whether the connected client still holds its end: asking to
		/// connect again fails with `ERROR_PIPE_CONNECTED` then, and with
		/// `ERROR_NO_DATA` once it closed. Nothing reaches the client (a
		/// write, even of zero bytes, could end its pending read with
		/// nothing, which it takes for end of file). Only with no operation
		/// in flight; a connect that waits (the instance listens again)
		/// stays in flight, and the client counts as gone.
		fn client_open(&mut self) -> bool {
			match self.start(Kind::Connect) {
				Err(e) => is_os(&e, ERROR_PIPE_CONNECTED),
				Ok(()) => false,
			}
		}

		pub fn poll_read(&mut self, cx: &Context<'_>, out: &mut [u8]) -> Poll<io::Result<usize>> {
			loop {
				if self.start < self.end {
					let n = out.len().min(self.end - self.start);
					let (start, end) = (self.start, self.start + n);
					out[..n].copy_from_slice(&self.buf()[start..end]);
					self.start = end;
					return Poll::Ready(Ok(n));
				}
				if self.eof || out.is_empty() {
					return Poll::Ready(Ok(0));
				}
				let r = match self.inflight {
					Inflight::Idle => match self.start(Kind::Read) {
						Ok(()) => continue,
						Err(e) => Err(e),
					},
					Inflight::Reading => std::task::ready!(self.poll_op(cx)),
					Inflight::Connecting | Inflight::Writing { .. } => {
						return Poll::Ready(Err(io::ErrorKind::Unsupported.into()));
					},
				};
				if let Err(e) = self.took(r) {
					return Poll::Ready(Err(e));
				}
			}
		}

		/// Wait for the write in flight; a partial one is resubmitted.
		fn poll_settle(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			loop {
				let Inflight::Writing { len } = self.inflight else {
					return Poll::Ready(Ok(()));
				};
				let n = match std::task::ready!(self.poll_op(cx)) {
					Ok(n) => n,
					Err(e) => return Poll::Ready(Err(e)),
				};
				if n >= len {
					return Poll::Ready(Ok(()));
				}
				self.buf().copy_within(n..len, 0);
				if let Err(e) = self.start(Kind::Write(len - n)) {
					return Poll::Ready(Err(e));
				}
			}
		}

		/// Write behind: the bytes are copied and accepted once the operation
		/// is started, and the next write (or flush) waits for them to be in
		/// the pipe.
		pub fn poll_write(&mut self, cx: &Context<'_>, data: &[u8]) -> Poll<io::Result<usize>> {
			if let Err(e) = std::task::ready!(self.poll_settle(cx)) {
				return Poll::Ready(Err(e));
			}
			if self.inflight != Inflight::Idle {
				return Poll::Ready(Err(io::ErrorKind::Unsupported.into()));
			}
			if data.is_empty() {
				return Poll::Ready(Ok(0));
			}
			let n = data.len().min(BUF);
			self.buf()[..n].copy_from_slice(&data[..n]);
			Poll::Ready(self.start(Kind::Write(n)).map(|()| n))
		}

		pub fn poll_flush(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			self.poll_settle(cx)
		}

		pub fn available(&mut self) -> io::Result<usize> {
			if self.inflight == Inflight::Reading {
				let done = self.op.state.lock().done.take();
				if let Some((code, moved)) = done {
					self.inflight = Inflight::Idle;
					let r = if code == 0 {
						Ok(moved)
					} else {
						Err(io::Error::from_raw_os_error(code as i32))
					};
					self.took(r)?;
				}
			}
			let mut waiting = 0u32;
			// SAFETY: a zero-size peek on our open pipe handle takes no buffer
			// and reports the bytes waiting.
			let ok = unsafe {
				PeekNamedPipe(
					self.raw(),
					ptr::null_mut(),
					0,
					ptr::null_mut(),
					&raw mut waiting,
					ptr::null_mut(),
				)
			};
			if ok == 0 {
				let e = io::Error::last_os_error();
				if !hung_up(&e) {
					return Err(e);
				}
				waiting = 0;
			}
			Ok(self.end - self.start + waiting as usize)
		}

		/// Whether a write is in flight, by the status the kernel keeps: the
		/// completion callback comes later. That status trails the read that
		/// ends the write by a moment, hence the second look.
		fn writing(&self) -> bool {
			let ov = self.op.ov.get();
			matches!(self.inflight, Inflight::Writing { .. })
				&& (0..3).all(|look| {
					if look > 0 {
						std::thread::yield_now();
					}
					// SAFETY: reads the status the kernel writes into the
					// OVERLAPPED at completion (`HasOverlappedIoCompleted`);
					// volatile, as the kernel may write it concurrently.
					let status = unsafe { ptr::read_volatile(&raw const (*ov).Internal) };
					status == STATUS_PENDING as usize
				})
		}
	}

	impl Drop for WinEnd {
		/// Never waits. With an operation in flight it is cancelled and our
		/// handle closed; the completion that still comes owns the buffer
		/// (through its reference) and closes the I/O object.
		fn drop(&mut self) {
			let Some(handle) = self.handle.take() else {
				return;
			};
			let mut st = self.op.state.lock();
			if self.inflight != Inflight::Idle && st.done.is_none() {
				// Under the lock: the completion cannot close the I/O object
				// before the handle is closed, as the thread pool asks.
				// SAFETY: the operation in flight on our open handle.
				unsafe { CancelIoEx(raw(&handle), self.op.ov.get()) };
				drop(handle);
				st.orphan = Some(self.tp);
				return;
			}
			drop(st);
			drop(handle);
			// SAFETY: nothing is in flight on it; a completion callback still
			// returning keeps it alive until it has.
			unsafe { CloseThreadpoolIo(self.tp) };
		}
	}

	/// What a timer and its thread-pool callback share.
	struct TimerShared {
		state: Mutex<TimerState>,
	}

	struct TimerState {
		waker:      Option<Waker>,
		fired:      bool,
		/// The owner is gone before the callback: it closes the timer.
		owner_gone: bool,
		timer:      PTP_TIMER,
	}

	/// Thread-pool timer callback (runs once): wake the owner's task, or
	/// close the timer when the owner is gone. It never polls anything.
	unsafe extern "system" fn on_timer(
		_instance: PTP_CALLBACK_INSTANCE,
		context: *mut c_void,
		_timer: PTP_TIMER,
	) {
		// SAFETY: the reference `TimerImp::arm` handed to this one-shot
		// callback.
		let shared = unsafe { Arc::from_raw(context.cast::<TimerShared>().cast_const()) };
		let (waker, close) = {
			let mut st = shared.state.lock();
			st.fired = true;
			(st.waker.take(), st.owner_gone.then_some(st.timer))
		};
		if let Some(timer) = close {
			// SAFETY: its owner is gone; freed once this callback returns.
			unsafe { CloseThreadpoolTimer(timer) };
		}
		if let Some(w) = waker {
			w.wake();
		}
	}

	pub struct TimerImp {
		deadline: Instant,
		armed:    Option<Arc<TimerShared>>,
	}

	impl TimerImp {
		pub const fn new(deadline: Instant) -> Self {
			Self { deadline, armed: None }
		}

		/// A thread-pool timer due at the deadline (rounded up to the next
		/// 100 ns tick past it).
		fn arm(&self, waker: &Waker) -> io::Result<Arc<TimerShared>> {
			let shared = Arc::new(TimerShared {
				state: Mutex::new(TimerState {
					waker:      Some(waker.clone()),
					fired:      false,
					owner_gone: false,
					timer:      0,
				}),
			});
			let context = Arc::into_raw(Arc::clone(&shared));
			// SAFETY: `context` stays valid until the callback, which always
			// runs once the timer is set, reclaims it.
			let timer = unsafe {
				CreateThreadpoolTimer(Some(on_timer), context.cast_mut().cast(), ptr::null())
			};
			if timer == 0 {
				let e = io::Error::last_os_error();
				// SAFETY: the reference made above, never handed out.
				drop(unsafe { Arc::from_raw(context) });
				return Err(e);
			}
			shared.state.lock().timer = timer;
			let left = self.deadline.saturating_duration_since(Instant::now());
			// Relative due times are negative, in 100 ns units.
			let due = -i64::try_from(left.as_nanos() / 100 + 1).unwrap_or(i64::MAX);
			let due = FILETIME { dwLowDateTime: due as u32, dwHighDateTime: (due >> 32) as u32 };
			// SAFETY: our timer; a one-shot due time.
			unsafe { SetThreadpoolTimer(timer, &raw const due, 0, 0) };
			Ok(shared)
		}

		pub fn poll(&mut self, cx: &Context<'_>) -> Poll<()> {
			if Instant::now() >= self.deadline {
				return Poll::Ready(());
			}
			match &self.armed {
				Some(shared) => {
					let mut st = shared.state.lock();
					if !st.waker.as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
						st.waker = Some(cx.waker().clone());
					}
				},
				None => match self.arm(cx.waker()) {
					Ok(shared) => self.armed = Some(shared),
					Err(_) => return Poll::Ready(()),
				},
			}
			if Instant::now() >= self.deadline {
				Poll::Ready(())
			} else {
				Poll::Pending
			}
		}
	}

	impl Drop for TimerImp {
		/// Never waits: a timer that has fired is closed here, one that has
		/// not is left to its callback, which runs once at the deadline.
		fn drop(&mut self) {
			let Some(shared) = self.armed.take() else {
				return;
			};
			let mut st = shared.state.lock();
			if st.fired {
				let timer = st.timer;
				drop(st);
				// SAFETY: fired, so nothing will start its callback again; a
				// callback still returning keeps it alive until it has.
				unsafe { CloseThreadpoolTimer(timer) };
			} else {
				st.owner_gone = true;
			}
		}
	}
}
