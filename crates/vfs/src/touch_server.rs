//! Local channel server for child-process touch hooks: a Unix-domain socket,
//! or a named pipe on Windows.
//!
//! A hook writes `<path>\0` and waits for ACK 1 before changing the path.
//! A client that already has the before contents can instead start with `\0`
//! and wait for ACK 2. On that connection, subsequent frames are two
//! little-endian `u32` lengths (path and contents), followed by an absolute
//! path and the before bytes (`u32::MAX` means absent, with no content bytes).
//! The server records each complete frame before replying with ACK 1.

use std::{
	io,
	path::{Path, PathBuf},
	sync::atomic::{AtomicU64, Ordering},
	thread::JoinHandle,
};

#[cfg(unix)]
use self::unix as sys;
#[cfg(windows)]
use self::windows as sys;
use crate::ChangeCollector;

const MAX_PATH_BYTES: usize = 64 * 1024;
const MAX_PREIMAGE_BYTES: u32 = 4 << 20;
const ACK: u8 = 1;
const PREIMAGE_ACK: u8 = 2;

/// Local channel server that receives host paths from child process hooks
/// right before they write, snapshots them through a [`ChangeCollector`], and
/// replies with a 1-byte ACK.
pub struct TouchServer {
	path:      PathBuf,
	collector: ChangeCollector,
	stop:      Option<sys::Stop>,
	thread:    Option<JoinHandle<()>>,
}

impl TouchServer {
	/// Serves at `path`: a Unix-domain socket (replacing a stale one there),
	/// readable and writable by the owner only, or a named pipe
	/// (`\\.\pipe\...`) on Windows that refuses remote clients.
	pub fn bind(path: impl Into<PathBuf>, collector: ChangeCollector) -> io::Result<Self> {
		let path = path.into();
		let (stop, thread) = sys::serve(&path, collector.clone())?;
		Ok(Self { path, collector, stop: Some(stop), thread: Some(thread) })
	}

	/// Serves at a fresh path: a short socket path in the temp directory (well
	/// under the 104-byte `sun_path` limit of macOS), or a pipe name on
	/// Windows.
	pub fn start(collector: ChangeCollector) -> io::Result<Self> {
		static NEXT: AtomicU64 = AtomicU64::new(0);
		let seq = NEXT.fetch_add(1, Ordering::Relaxed);
		Self::bind(sys::channel_path(&format!("omp-ts-{}-{seq}", std::process::id())), collector)
	}

	/// Where clients connect.
	pub fn socket_path(&self) -> &Path {
		&self.path
	}

	/// Reports what every path touched so far became.
	pub fn flush(&self) {
		self.collector.flush();
	}

	/// Stops serving, removes the socket, and reports pending changes.
	pub fn close(mut self) {
		self.shutdown();
		self.collector.flush();
	}

	/// Signals the server thread, waits for it to finish (no `touch` runs
	/// after this returns), and removes the socket.
	fn shutdown(&mut self) {
		if let Some(stop) = self.stop.take() {
			stop.signal();
		}
		if let Some(thread) = self.thread.take() {
			let _ = thread.join();
		}
		#[cfg(unix)]
		let _ = std::fs::remove_file(&self.path);
	}
}

impl Drop for TouchServer {
	fn drop(&mut self) {
		if self.thread.is_some() {
			self.shutdown();
			self.collector.flush();
		}
	}
}

#[derive(Default)]
enum Wire {
	#[default]
	Initial,
	Legacy,
	Preimages(Option<Preimage>),
}

struct Preimage {
	path_len:    usize,
	content_len: Option<usize>,
}

impl Preimage {
	fn parse(header: &[u8]) -> Result<Self, ()> {
		let path_len = u32::from_le_bytes(*header.first_chunk().unwrap()) as usize;
		let content_len = u32::from_le_bytes(*header[4..].first_chunk().unwrap());
		if path_len == 0
			|| path_len > MAX_PATH_BYTES
			|| (content_len != u32::MAX && content_len > MAX_PREIMAGE_BYTES)
		{
			return Err(());
		}
		Ok(Self { path_len, content_len: (content_len != u32::MAX).then_some(content_len as usize) })
	}
}

/// One client's framing state. Only incomplete frames are buffered.
#[derive(Default)]
struct Frames {
	wire:    Wire,
	partial: Vec<u8>,
}

impl Frames {
	/// Consumes input through the next ACK, or buffers a partial frame. An
	/// invalid frame closes the connection without an ACK.
	fn next_ack(
		&mut self,
		input: &mut &[u8],
		collector: &ChangeCollector,
	) -> Result<Option<u8>, ()> {
		let Some((&first, rest)) = input.split_first() else {
			return Ok(None);
		};
		if matches!(self.wire, Wire::Initial) {
			if first == 0 {
				self.wire = Wire::Preimages(None);
				*input = rest;
				return Ok(Some(PREIMAGE_ACK));
			}
			self.wire = Wire::Legacy;
		}
		let Wire::Preimages(lengths) = &mut self.wire else {
			return self.legacy(input, collector);
		};
		let lengths = match lengths {
			Some(lengths) => lengths,
			slot @ None => {
				let Some(header) = frame_bytes(&mut self.partial, input, 8) else {
					return Ok(None);
				};
				let frame = Preimage::parse(header)?;
				self.partial.clear();
				slot.insert(frame)
			},
		};
		let len = lengths.path_len + lengths.content_len.unwrap_or(0);
		let Some(body) = frame_bytes(&mut self.partial, input, len) else {
			return Ok(None);
		};
		let (path, bytes) = body.split_at(lengths.path_len);
		let path = wire_path(path, true).ok_or(())?;
		collector.touch_preimage(path, lengths.content_len.map(|_| bytes));
		self.partial.clear();
		self.wire = Wire::Preimages(None);
		Ok(Some(ACK))
	}

	fn legacy(&mut self, input: &mut &[u8], collector: &ChangeCollector) -> Result<Option<u8>, ()> {
		let end = input.iter().position(|&b| b == 0);
		let len = end.unwrap_or(input.len());
		if len > MAX_PATH_BYTES - self.partial.len() {
			return Err(());
		}
		let (part, rest) = input.split_at(len);
		if end.is_none() {
			self.partial.extend_from_slice(part);
			*input = rest;
			return Ok(None);
		}

		*input = &rest[1..];
		let frame = if self.partial.is_empty() {
			part
		} else {
			self.partial.extend_from_slice(part);
			&self.partial
		};
		if !frame.is_empty()
			&& let Some(path) = wire_path(frame, false)
		{
			collector.touch(path);
		}
		self.partial.clear();
		Ok(Some(ACK))
	}
}

/// Borrows a complete field directly from the input if contiguous, otherwise
/// assembles it in `partial`. `len` was already bounded by the frame header.
fn frame_bytes<'a, 'b: 'a>(
	partial: &'a mut Vec<u8>,
	input: &mut &'b [u8],
	len: usize,
) -> Option<&'a [u8]> {
	let take = (len - partial.len()).min(input.len());
	let (bytes, rest) = input.split_at(take);
	*input = rest;
	if partial.is_empty() && take == len {
		return Some(bytes);
	}
	partial.extend_from_slice(bytes);
	(partial.len() == len).then_some(partial.as_slice())
}

fn wire_path(bytes: &[u8], absolute: bool) -> Option<&Path> {
	#[cfg(unix)]
	let path = {
		use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
		Path::new(OsStr::from_bytes(bytes))
	};
	#[cfg(windows)]
	let path = Path::new(std::str::from_utf8(bytes).ok()?);
	(!absolute || (path.is_absolute() && !bytes.contains(&0))).then_some(path)
}

#[cfg(unix)]
mod unix {
	use std::{
		fs::Permissions,
		io::{self, Read, Write},
		os::{
			fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
			unix::{
				fs::PermissionsExt,
				net::{UnixListener, UnixStream},
			},
		},
		path::{Path, PathBuf},
		thread::JoinHandle,
	};

	use super::Frames;
	use crate::ChangeCollector;

	/// How long one blocked ACK write waits for room before the client is
	/// dropped.
	const WRITE_WAIT_MS: libc::c_int = 500;

	pub(super) fn channel_path(name: &str) -> PathBuf {
		std::env::temp_dir().join(format!("{name}.sock"))
	}

	/// Write end of a pipe whose byte (or hang-up) wakes the server's `poll()`
	/// loop to shut down.
	pub(super) struct Stop(OwnedFd);

	impl Stop {
		pub(super) fn signal(self) {
			// SAFETY: `self.0` is an open pipe write end owned here; the buffer is
			// one valid byte. A full pipe already holds a wake-up byte.
			unsafe { libc::write(self.0.as_raw_fd(), [1u8].as_ptr().cast(), 1) };
		}
	}

	pub(super) fn serve(
		path: &Path,
		collector: ChangeCollector,
	) -> io::Result<(Stop, JoinHandle<()>)> {
		let _ = std::fs::remove_file(path);
		if let Some(parent) = path.parent()
			&& !parent.as_os_str().is_empty()
		{
			std::fs::create_dir_all(parent)?;
		}
		let listener = UnixListener::bind(path)?;
		let setup = (|| {
			std::fs::set_permissions(path, Permissions::from_mode(0o600))?;
			listener.set_nonblocking(true)?;
			let (stop_rx, stop_tx) = pipe()?;
			let thread = std::thread::Builder::new()
				.name("omp-touch-uds".into())
				.stack_size(128 << 10)
				.spawn(move || run(listener, stop_rx, collector))?;
			Ok((Stop(stop_tx), thread))
		})();
		if setup.is_err() {
			let _ = std::fs::remove_file(path);
		}
		setup
	}

	/// A non-blocking, close-on-exec pipe: `(read end, write end)`.
	fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
		let mut fds = [0 as RawFd; 2];
		// SAFETY: `fds` has room for the two descriptors `pipe` writes.
		if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: `pipe` succeeded, so both descriptors are open and owned by
		// nobody else.
		let ends = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
		for fd in [ends.0.as_raw_fd(), ends.1.as_raw_fd()] {
			// SAFETY: `fd` is open for the duration of these calls.
			unsafe {
				let fl = libc::fcntl(fd, libc::F_GETFL);
				let fd_fl = libc::fcntl(fd, libc::F_GETFD);
				if fl < 0
					|| fd_fl < 0
					|| libc::fcntl(fd, libc::F_SETFL, fl | libc::O_NONBLOCK) < 0
					|| libc::fcntl(fd, libc::F_SETFD, fd_fl | libc::FD_CLOEXEC) < 0
				{
					return Err(io::Error::last_os_error());
				}
			}
		}
		Ok(ends)
	}

	struct Client {
		stream: UnixStream,
		frames: Frames,
	}

	impl Client {
		/// Reads what is available and answers every complete frame; `false`
		/// once the client is gone or misbehaving.
		fn service(&mut self, collector: &ChangeCollector) -> bool {
			let mut chunk = [0u8; 4096];
			let mut input = loop {
				match self.stream.read(&mut chunk) {
					Ok(0) => return false,
					Ok(n) => break &chunk[..n],
					Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
					Err(err) if err.kind() == io::ErrorKind::WouldBlock => return true,
					Err(_) => return false,
				}
			};
			loop {
				match self.frames.next_ack(&mut input, collector) {
					Ok(Some(ack)) if write_ack(&mut self.stream, ack) => {},
					Ok(None) => return true,
					_ => return false,
				}
			}
		}
	}

	/// Writes one ACK, waiting briefly for room in a full socket buffer.
	fn write_ack(stream: &mut UnixStream, ack: u8) -> bool {
		loop {
			match stream.write(&[ack]) {
				Ok(1) => return true,
				Ok(_) => return false,
				Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
				Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
					let mut pfd =
						libc::pollfd { fd: stream.as_raw_fd(), events: libc::POLLOUT, revents: 0 };
					// SAFETY: `pfd` is one valid pollfd for an open descriptor.
					let ready = unsafe { libc::poll(&raw mut pfd, 1, WRITE_WAIT_MS) };
					if ready == 0
						|| (ready < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted)
					{
						return false;
					}
				},
				Err(_) => return false,
			}
		}
	}

	/// One-thread event loop: accepts clients and answers their frames until a
	/// byte (or hang-up) arrives on `stop_rx`.
	fn run(listener: UnixListener, stop_rx: OwnedFd, collector: ChangeCollector) {
		let mut clients: Vec<Client> = Vec::new();
		let mut pollfds: Vec<libc::pollfd> = Vec::new();
		let entry = |fd: RawFd| libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
		loop {
			pollfds.clear();
			pollfds.push(entry(stop_rx.as_raw_fd()));
			pollfds.push(entry(listener.as_raw_fd()));
			pollfds.extend(clients.iter().map(|c| entry(c.stream.as_raw_fd())));
			// SAFETY: `pollfds` holds `len` valid pollfds for descriptors kept
			// open by `stop_rx`, `listener`, and `clients` across the call.
			let n = unsafe { libc::poll(pollfds.as_mut_ptr(), pollfds.len() as libc::nfds_t, -1) };
			if n < 0 {
				if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
					continue;
				}
				return;
			}
			if pollfds[0].revents != 0 {
				return;
			}
			// Clients first: their indices in `pollfds` match before any accept.
			let mut i = 0;
			clients.retain_mut(|client| {
				let revents = pollfds[2 + i].revents;
				i += 1;
				revents == 0 || client.service(&collector)
			});
			if pollfds[1].revents != 0 {
				loop {
					match listener.accept() {
						Ok((stream, _)) => {
							if stream.set_nonblocking(true).is_ok() {
								clients.push(Client { stream, frames: Frames::default() });
							}
						},
						Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
						Err(_) => break,
					}
				}
			}
		}
	}
}

#[cfg(windows)]
mod windows {
	use std::{
		io,
		path::{Path, PathBuf},
		sync::{Arc, mpsc},
		thread::JoinHandle,
	};

	use tokio::{
		io::{AsyncReadExt, AsyncWriteExt},
		net::windows::named_pipe::{NamedPipeServer, PipeMode, ServerOptions},
		sync::oneshot,
	};

	use super::Frames;
	use crate::ChangeCollector;

	/// Pipe instances kept waiting for a client, so several hooks connecting
	/// at once do not see `ERROR_PIPE_BUSY` while a replacement is created.
	const LISTENING_INSTANCES: usize = 4;

	pub(super) fn channel_path(name: &str) -> PathBuf {
		PathBuf::from(format!(r"\\.\pipe\{name}"))
	}

	/// Wakes the server thread to shut down; dropping it does too.
	pub(super) struct Stop(oneshot::Sender<()>);

	impl Stop {
		pub(super) fn signal(self) {
			let _ = self.0.send(());
		}
	}

	/// One pipe instance at `name`; the first one claims the name, failing
	/// when another server holds it.
	fn instance(name: &Path, first: bool) -> io::Result<NamedPipeServer> {
		ServerOptions::new()
			.first_pipe_instance(first)
			.reject_remote_clients(true)
			.pipe_mode(PipeMode::Byte)
			.create(name)
	}

	/// Starts a thread running a current-thread runtime that serves `path`
	/// until [`Stop`] fires. The runtime and its pipes live and die on that
	/// thread: joining it guarantees every pipe is closed and no `touch` runs.
	pub(super) fn serve(
		path: &Path,
		collector: ChangeCollector,
	) -> io::Result<(Stop, JoinHandle<()>)> {
		let name: Arc<Path> = Arc::from(path);
		let (stop_tx, stop_rx) = oneshot::channel();
		let (ready_tx, ready_rx) = mpsc::sync_channel(1);
		let thread = std::thread::Builder::new()
			.name("omp-touch-pipe".into())
			.spawn(move || {
				let setup = (|| -> io::Result<_> {
					let runtime = tokio::runtime::Builder::new_current_thread()
						.enable_io()
						.build()?;
					let instances = {
						let _context = runtime.enter();
						(0..LISTENING_INSTANCES)
							.map(|i| instance(&name, i == 0))
							.collect::<io::Result<Vec<_>>>()?
					};
					Ok((runtime, instances))
				})();
				let (runtime, instances) = match setup {
					Ok(ready) => {
						let _ = ready_tx.send(Ok(()));
						ready
					},
					Err(err) => {
						let _ = ready_tx.send(Err(err));
						return;
					},
				};
				runtime.block_on(async move {
					for server in instances {
						tokio::spawn(listen(Arc::clone(&name), server, collector.clone()));
					}
					let _ = stop_rx.await;
				});
			})?;
		match ready_rx.recv() {
			Ok(Ok(())) => Ok((Stop(stop_tx), thread)),
			Ok(Err(err)) => {
				let _ = thread.join();
				Err(err)
			},
			Err(_) => {
				let _ = thread.join();
				Err(io::Error::other("touch server thread exited during setup"))
			},
		}
	}

	/// Waits for a client on `server`, replaces the instance so the name keeps
	/// listening, hands the client to its own task, and repeats.
	async fn listen(name: Arc<Path>, mut server: NamedPipeServer, collector: ChangeCollector) {
		loop {
			let connected = server.connect().await.is_ok();
			let Ok(next) = instance(&name, false) else {
				if connected {
					answer(server, collector).await;
				}
				return;
			};
			let client = std::mem::replace(&mut server, next);
			if connected {
				tokio::spawn(answer(client, collector.clone()));
			}
		}
	}

	/// Answers one client's frames until it hangs up or misbehaves.
	async fn answer(mut pipe: NamedPipeServer, collector: ChangeCollector) {
		let mut frames = Frames::default();
		let mut chunk = [0u8; 4096];
		loop {
			let mut input = match pipe.read(&mut chunk).await {
				Ok(0) | Err(_) => return,
				Ok(n) => &chunk[..n],
			};
			loop {
				match frames.next_ack(&mut input, &collector) {
					Ok(Some(ack)) => {
						if pipe.write_all(&[ack]).await.is_err() {
							return;
						}
					},
					Ok(None) => break,
					Err(()) => return,
				}
			}
		}
	}
}
