//! Local channel server for child-process touch hooks: a Unix-domain socket,
//! or a named pipe on Windows.
//!
//! A hook connects once, then for every host path it is about to change
//! writes `<path>\0` and waits for a 1-byte ACK. The server snapshots the path
//! through a [`ChangeCollector`] before acknowledging, so the child's write
//! cannot race the snapshot.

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

/// Longest unterminated frame a client may buffer before it is dropped.
const MAX_FRAME_BYTES: usize = 64 * 1024;
/// Reply sent once a path has been snapshotted.
const ACK: u8 = 0x01;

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

/// Hands every complete frame at the front of `buf` to `touch`, removes them,
/// and returns how many there were (one ACK each); `None` when the rest is an
/// unterminated frame over [`MAX_FRAME_BYTES`].
fn take_frames(buf: &mut Vec<u8>, mut touch: impl FnMut(&[u8])) -> Option<usize> {
	let mut start = 0;
	let mut frames = 0;
	while let Some(end) = buf[start..].iter().position(|&b| b == 0) {
		let frame = &buf[start..start + end];
		if !frame.is_empty() {
			touch(frame);
		}
		start += end + 1;
		frames += 1;
	}
	buf.drain(..start);
	(buf.len() <= MAX_FRAME_BYTES).then_some(frames)
}

#[cfg(unix)]
mod unix {
	use std::{
		ffi::OsStr,
		fs::Permissions,
		io::{self, Read, Write},
		os::{
			fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
			unix::{
				ffi::OsStrExt,
				fs::PermissionsExt,
				net::{UnixListener, UnixStream},
			},
		},
		path::{Path, PathBuf},
		thread::JoinHandle,
	};

	use super::{ACK, take_frames};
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
		buf:    Vec<u8>,
	}

	impl Client {
		/// Reads what is available and answers every complete frame; `false`
		/// once the client is gone or misbehaving.
		fn service(&mut self, collector: &ChangeCollector) -> bool {
			let mut chunk = [0u8; 4096];
			let mut open = true;
			loop {
				match self.stream.read(&mut chunk) {
					Ok(0) => {
						open = false;
						break;
					},
					Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
					Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
					Err(err) if err.kind() == io::ErrorKind::WouldBlock => break,
					Err(_) => return false,
				}
			}
			let Some(frames) = take_frames(&mut self.buf, |frame| {
				collector.touch(Path::new(OsStr::from_bytes(frame)));
			}) else {
				return false;
			};
			(0..frames).all(|_| write_ack(&mut self.stream)) && open
		}
	}

	/// Writes one ACK, waiting briefly for room in a full socket buffer.
	fn write_ack(stream: &mut UnixStream) -> bool {
		loop {
			match stream.write(&[ACK]) {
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
								clients.push(Client { stream, buf: Vec::new() });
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

	use super::{ACK, take_frames};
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

	/// Answers one client's frames until it hangs up or misbehaves. Frames are
	/// UTF-8 paths; an invalid one is acknowledged without a snapshot.
	async fn answer(mut pipe: NamedPipeServer, collector: ChangeCollector) {
		let mut buf = Vec::new();
		let mut chunk = [0u8; 4096];
		loop {
			let n = match pipe.read(&mut chunk).await {
				Ok(0) | Err(_) => return,
				Ok(n) => n,
			};
			buf.extend_from_slice(&chunk[..n]);
			let Some(frames) = take_frames(&mut buf, |frame| {
				if let Ok(path) = std::str::from_utf8(frame) {
					collector.touch(Path::new(path));
				}
			}) else {
				return;
			};
			for _ in 0..frames {
				if pipe.write_all(&[ACK]).await.is_err() {
					return;
				}
			}
		}
	}
}
