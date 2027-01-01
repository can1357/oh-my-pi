//! pi's engine host: [`PiHost`], the [`crate::bash::Host`] of an embedded
//! shell.
//!
//! Unlike `obash`'s `NativeHost`, an embedded host owns no part of the host
//! process: it installs no OS signal handlers, takes over no inherited fds,
//! never reports a terminal, and gives the shell standard streams that a
//! [`Session`](crate::session::Session) swaps per command
//! ([`StdStreams`]). Every external leads its own session and process group
//! (`Sessions::Detach`), so a cancel reaches its whole tree and nothing it
//! does can touch pi's terminal or process group.

use std::{
	cell::OnceCell,
	collections::HashMap,
	future::Future,
	hash::{BuildHasher, RandomState},
	io,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	task::{Context, Poll, Waker},
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bstr::{BStr, BString, ByteSlice};
use omp_builtins::extras::SpeechHost;
use parking_lot::Mutex;

use crate::{
	bash::{
		Deadline, EnvView, Event, ExitStatus, ExtProc, FdRef, File, FileKind, Fs, IntrinsicId,
		Invocation, JobToken, Lineage, ModeId, NativeRef, OsHandle, PipeMirror, ProcUsage,
		ResolveCtx, Resolved, Rlimit, RunId, Signal, SpawnFuture, SpawnSpec, StdFd, StdioSpec,
		SystemTimeLike, Task, Timer, TtyInfo, UnitAdmission, UnitIo, UnitStart, UserInfo, Verdict,
	},
	commands::{self, SessionCommands},
	output_decode,
	sys::{
		End, Exits, NativeSpawner, OutputDecoding, Relays, Sessions, SpawnChanges, SpawnConfig,
		StdFile,
	},
	taps::PipeTaps,
	tools::{SpawnLog, ToolConfig},
	units::{Admission, Units},
};

mod loopback;
mod python;
mod touch;
mod urls;

/// Time between TERM and KILL when a running external is abandoned (a cancel
/// unwinds the command that waits for it): pi's `TERM_GRACE`.
pub const TERM_GRACE: Duration = Duration::from_secs(1);

/// Told about every external a [`PiHost`] spawns, from the engine thread.
///
/// The [`Session`](crate::session::Session) lists a run's live children
/// through it (pi's `Shell::pids()`). Implementations must not block beyond
/// the spawn they run.
pub trait SpawnObserver: Send + Sync {
	/// Runs `spawn`, which starts an external, and records the child. It
	/// leads its own session and process group, so its process group id is
	/// its pid too (Unix). `detached`: it runs in a detached (`nohup`) tree
	/// ([`crate::bash::Lineage::detached`]).
	///
	/// The child runs before `spawn` returns, so an implementation that
	/// answers what is running must not answer from before the spawn until
	/// the child is recorded.
	fn launch(
		&self,
		lineage: Lineage,
		spawn: Box<dyn FnOnce() -> io::Result<Box<dyn ExtProc>> + '_>,
	) -> io::Result<Box<dyn ExtProc>>;
	/// `pid`'s exit was observed, or the engine abandoned it (the spawner
	/// then terminates it in the background).
	fn released(&self, pid: u32);
}

/// The shell's standard streams, replaced for each run.
///
/// Files acquired from [`crate::bash::Host::stdio`] retain their run's slots.
/// Clearing those slots closes the caller's pipe ends and makes subsequent
/// reads return EOF and writes discard their data, even if background jobs
/// still hold the files. Externals may independently hold the pipe open.
/// Cheap to clone; clones share the current generation.
#[derive(Clone, Default)]
pub struct StdStreams {
	slots:       Arc<Mutex<Arc<[Slot; 3]>>>,
	write_order: Arc<Mutex<Option<Arc<Mutex<()>>>>>,
	/// Observer and clock for the installed capture generation, registered
	/// lazily when its engine-side files are acquired.
	output_end:  Arc<Mutex<Option<CaptureObserver>>>,
	/// Stdout and stderr of the current run are one text capture
	/// ([`StdStreams::install`]).
	text:        Arc<AtomicBool>,
}

/// One swappable stream.
type Slot = Mutex<Option<Box<dyn File>>>;

struct CaptureObserver {
	events: Arc<dyn crate::bash::EventSink>,
	start:  Instant,
}

impl StdStreams {
	/// Install the three streams of the next command (`None`: like
	/// `/dev/null`). `text` says stdout and stderr are one pipe whose reader
	/// takes its bytes as shell text, so externals writing there are decoded
	/// ([`PiHost::set_output_decoding`]).
	pub fn install(&self, streams: [Option<std::fs::File>; 3], text: bool) {
		let slots =
			streams.map(|file| Mutex::new(file.map(|f| Box::new(StdFile::new(f)) as Box<dyn File>)));
		*self.slots.lock() = Arc::new(slots);
		*self.write_order.lock() = None;
		*self.output_end.lock() = None;
		self.text.store(text, Ordering::Release);
	}

	/// Whether `os` is the stdout or stderr of a text capture the run
	/// installed ([`StdStreams::install`]).
	fn is_text(&self, os: OsHandle) -> bool {
		if !self.text.load(Ordering::Acquire) {
			return false;
		}
		let slots = Arc::clone(&self.slots.lock());
		slots[1..]
			.iter()
			.any(|slot| slot.lock().as_ref().and_then(|f| f.os_handle()) == Some(os))
	}

	/// A dup of the text capture's stdout, which decoded text is forwarded
	/// into.
	fn text_sink(&self) -> Option<Box<dyn File>> {
		let slots = Arc::clone(&self.slots.lock());
		let stdout = slots[1].lock();
		stdout.as_ref()?.dup().ok()
	}

	/// Whether the run's stdin and stderr are both terminals: a shell
	/// reading its commands there is interactive.
	fn on_terminal(&self) -> bool {
		let slots = Arc::clone(&self.slots.lock());
		[0, 2].into_iter().all(|index| {
			slots[index]
				.lock()
				.as_ref()
				.is_some_and(|file| file.kind() == FileKind::Tty)
		})
	}

	/// Remove every stream, closing the files installed last.
	pub fn clear(&self) {
		let order = self.write_order.lock().clone();
		let _order = order.as_ref().map(|order| order.lock());
		let slots = self.slots.lock();
		let present = [slots[1].lock().is_some(), slots[2].lock().is_some()];
		for slot in slots.iter() {
			*slot.lock() = None;
		}
		drop(slots);
		let observer = self.output_end.lock().take();
		if let Some(CaptureObserver { events, start }) = observer {
			let t_ns = u64::try_from(start.elapsed().as_nanos()).unwrap_or(u64::MAX);
			if self.text.load(Ordering::Acquire) {
				if present.into_iter().any(|present| present) {
					events.output_end(t_ns, 1);
				}
			} else {
				for (index, present) in present.into_iter().enumerate() {
					if present {
						events.output_end(t_ns, index as i32 + 1);
					}
				}
			}
		}
	}

	/// The engine-side file of stream `fd`.
	fn file(
		&self,
		fd: StdFd,
		events: Option<Arc<dyn crate::bash::EventSink>>,
		start: Instant,
	) -> Box<dyn File> {
		let index = match fd {
			StdFd::Stdin => 0,
			StdFd::Stdout => 1,
			StdFd::Stderr => 2,
		};
		let write_order = if index != 0
			&& let Some(events) = &events
		{
			self
				.output_end
				.lock()
				.get_or_insert_with(|| CaptureObserver { events: Arc::clone(events), start });
			Some(Arc::clone(
				self
					.write_order
					.lock()
					.get_or_insert_with(|| Arc::new(Mutex::new(()))),
			))
		} else {
			None
		};
		Box::new(StreamFile {
			slots: Arc::clone(&self.slots.lock()),
			index,
			events,
			start,
			merged: self.text.load(Ordering::Acquire),
			write_order,
		})
	}
}

/// An engine [`File`] forwarding to one of the [`StdStreams`].
struct StreamFile {
	slots:       Arc<[Slot; 3]>,
	index:       usize,
	merged:      bool,
	write_order: Option<Arc<Mutex<()>>>,
	events:      Option<Arc<dyn crate::bash::EventSink>>,
	start:       Instant,
}

impl StreamFile {
	fn with<T>(&self, empty: T, f: impl FnOnce(&mut dyn File) -> T) -> T {
		self.slots[self.index]
			.lock()
			.as_mut()
			.map_or(empty, |file| f(&mut **file))
	}
}

impl File for StreamFile {
	fn observes_output(&self) -> bool {
		self.index != 0 && self.events.is_some()
	}

	fn output_key(&self) -> Option<(usize, i32)> {
		self.observes_output().then(|| {
			(Arc::as_ptr(&self.slots).addr(), if self.merged { 1 } else { self.index as i32 })
		})
	}

	fn poll_write_tagged(
		&mut self,
		cx: &mut Context<'_>,
		bytes: &[u8],
		tag: Option<crate::bash::CmdTag>,
	) -> Poll<io::Result<usize>> {
		let _order = self.write_order.as_ref().map(|order| order.lock());
		let mut slot = self.slots[self.index].lock();
		let Some(file) = slot.as_mut() else {
			return Poll::Ready(Ok(bytes.len()));
		};
		let result = file.poll_write(cx, bytes);
		if self.index != 0
			&& let Poll::Ready(Ok(n)) = &result
			&& *n != 0
			&& let Some(events) = &self.events
		{
			let t_ns = u64::try_from(self.start.elapsed().as_nanos()).unwrap_or(u64::MAX);
			let fd = if self.merged { 1 } else { self.index as i32 };
			events.output(tag, t_ns, fd, &bytes[..*n]);
		}
		result
	}

	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.with(Poll::Ready(Ok(0)), |f| f.poll_read(cx, buf))
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		self.poll_write_tagged(cx, buf, None)
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.with(Poll::Ready(Ok(())), |f| f.poll_flush(cx))
	}

	fn seek(&mut self, pos: io::SeekFrom) -> io::Result<u64> {
		self.with(Err(io::ErrorKind::Unsupported.into()), |f| f.seek(pos))
	}

	fn kind(&self) -> FileKind {
		self.with(FileKind::Device, |f| f.kind())
	}

	fn os_handle(&self) -> Option<OsHandle> {
		self.with(None, |f| f.os_handle())
	}

	fn os_output_handle(&self) -> Option<OsHandle> {
		self.with(None, |f| f.os_output_handle())
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		// Share the generation, not a duplicate OS handle: clear closes the
		// run's pipe even while a background job retains this file.
		Ok(Box::new(Self {
			slots:       Arc::clone(&self.slots),
			index:       self.index,
			merged:      self.merged,
			events:      self.events.clone(),
			write_order: self.write_order.clone(),
			start:       self.start,
		}))
	}
}

/// One inherited output slot rebound to a unit's pipe. Only text sinks that
/// need platform decoding withhold their OS handle to request a decoding relay.
struct UnitFile {
	inner:  Box<dyn File>,
	fd:     StdFd,
	decode: bool,
	key:    usize,
}

impl File for UnitFile {
	fn unit_output(&self) -> Option<StdFd> {
		Some(self.fd)
	}

	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.inner.poll_read(cx, buf)
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		self.inner.poll_write(cx, buf)
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.inner.poll_flush(cx)
	}

	fn seek(&mut self, pos: io::SeekFrom) -> io::Result<u64> {
		self.inner.seek(pos)
	}

	fn kind(&self) -> FileKind {
		self.inner.kind()
	}

	fn os_handle(&self) -> Option<OsHandle> {
		self.inner.os_handle()
	}

	fn os_output_handle(&self) -> Option<OsHandle> {
		if self.decode {
			None
		} else {
			self.inner.os_output_handle()
		}
	}

	fn output_key(&self) -> Option<(usize, i32)> {
		Some((self.key, -1))
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(Self {
			inner:  self.inner.dup()?,
			fd:     self.fd,
			decode: self.decode,
			key:    self.key,
		}))
	}
}

/// The last reader closes stream zero, even when stdout and stderr were
/// separate pipes.
struct UnitDrain(std::sync::Weak<dyn PipeMirror>);
impl Drop for UnitDrain {
	fn drop(&mut self) {
		if let Some(m) = self.0.upgrade() {
			m.close();
		}
	}
}

/// A request to the pump of a unit pipe forwarding to a run or an enclosing
/// unit: pass on the bytes already in the pipe, then answer `ack`; with
/// `stop`, forward nothing after them to that destination, only to the unit.
struct Boundary {
	ack:  tokio::sync::oneshot::Sender<()>,
	stop: bool,
}

type Cut = tokio::sync::mpsc::UnboundedSender<Boundary>;

/// The filesystem and session commands of one run ([`PiHost::bind_run`]).
struct RunBinding {
	filesystem: Option<omp_vfs::Fs>,
	commands:   Option<SessionCommands>,
}

/// The pumps reading one unit's output, and the flush a reap of the unit
/// awaits ([`PiHost::poll_unit_output`]).
#[derive(Default)]
struct UnitPumps {
	pumps:   Vec<Cut>,
	flushes: Vec<tokio::sync::oneshot::Receiver<()>>,
}

async fn drain_unit(
	mut reader: crate::sys::OsPipe,
	drain: Arc<UnitDrain>,
	mut forward: Option<FdRef>,
	requests: tokio::sync::mpsc::UnboundedReceiver<Boundary>,
) {
	use std::future::poll_fn;
	let mut buf = vec![0; 16 * 1024];
	let mut requests = Some(requests);
	let mut boundary: Option<Boundary> = None;
	let mut left = 0;
	loop {
		if left == 0
			&& let Some(Boundary { ack, stop }) = boundary.take()
		{
			if stop {
				// The job still owns its stream. A later reap must flush it
				// before reporting the job as settled.
				forward = None;
			}
			let _ = ack.send(());
		}
		let want = if left > 0 {
			left.min(buf.len())
		} else {
			buf.len()
		};
		let read = poll_fn(|cx| reader.poll_read(cx, &mut buf[..want]));
		// One boundary at a time: later requests wait in the channel.
		let read = if boundary.is_none()
			&& let Some(rx) = &mut requests
		{
			tokio::select! {
				biased;
				request = rx.recv() => {
					match request {
						Some(request) => {
							boundary = Some(request);
							left = reader.available().unwrap_or(0);
						},
						None => requests = None,
					}
					continue;
				},
				r = read => r,
			}
		} else {
			read.await
		};
		let n = match read {
			Ok(0) => break,
			Ok(n) => n,
			Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
			Err(_) => break,
		};
		left = left.saturating_sub(n);
		if let Some(m) = drain.0.upgrade() {
			m.write(&buf[..n]);
		}
		if let Some(sink) = &forward {
			let mut off = 0;
			while off < n {
				match poll_fn(|cx| sink.poll_write(cx, &buf[off..n])).await {
					Ok(0) | Err(_) => {
						forward = None;
						break;
					},
					Ok(count) => off += count,
				}
			}
		}
		tokio::task::consume_budget().await;
	}
}

/// pi's [`crate::bash::Host`]: the given filesystem, a process-group spawner,
/// per-command standard streams, and no OS signal, fd or terminal state of
/// the host process.
pub struct PiHost {
	fs:                   Box<dyn Fs + Send>,
	pub(crate) units:     Units,
	pub(crate) observing: Option<Admission>,
	/// Forwarding ends with the destination: the run (`None`) or a
	/// published parent job. Each pump also drains its own job's stream.
	capture_cuts:         HashMap<Option<JobToken>, Vec<Cut>>,
	/// The output pumps of each live unit.
	unit_pumps:           HashMap<JobToken, UnitPumps>,
	/// What each live run serves ([`PiHost::bind_run`]).
	runs:                 HashMap<RunId, RunBinding>,
	/// The run whose bindings the filesystem slot and the session commands
	/// hold now; `None` once neither is known to.
	entered:              Option<RunId>,
	/// Launches externals; a spawn that waits on the filesystem provider
	/// carries a clone.
	launcher:             Launcher,
	/// pi's commands that are host callouts ([`crate::tools`]).
	tools:                ToolConfig,
	runtime:              tokio::runtime::Handle,
	start:                Instant,
	random:               RandomState,
	draws:                u64,
	/// [`crate::bash::Host::user`], read once.
	user:                 OnceCell<UserInfo>,
	/// The omp-vfs filesystem behind `fs`, when there is one: what an
	/// external's URL arguments and working directory alias.
	vfs:                  Option<crate::vfs::VfsFs>,
	/// Mirrors the pipeline pipes of the command being run.
	pipe_tap:             Option<Arc<dyn crate::bash::PipeTap>>,
	/// Observes the events of the command being run.
	events:               Option<Arc<dyn crate::bash::EventSink>>,
	/// Collectors for touch routes and the externals running under them
	/// ([`touch`]).
	touch_active:         Arc<touch::TouchActive>,
}

/// What launching an external needs of a [`PiHost`], owned and cheap to
/// clone, so the future of a spawn that first resolves URLs
/// ([`crate::bash::SpawnFuture`]) holds no borrow of the host.
#[derive(Clone)]
struct Launcher {
	spawner:  NativeSpawner,
	streams:  StdStreams,
	observer: Option<Arc<dyn SpawnObserver>>,
	/// Externals of labeled subshell trees, for the tools.
	spawns:   SpawnLog,
	/// Decodes what externals write into a text sink; `None` where output
	/// needs none ([`output_decode::external_output_decoding`]).
	decoding: Option<Arc<dyn OutputDecoding>>,
}

/// A text sink a relay forwards into.
enum TextSink {
	/// The run's text capture.
	Run,
	/// A command substitution's capture.
	Capture(FdRef),
}

impl TextSink {
	fn is_same(&self, other: &Self) -> bool {
		match (self, other) {
			(Self::Run, Self::Run) => true,
			(Self::Capture(a), Self::Capture(b)) => {
				a.same(b)
					|| a
						.output_key()
						.is_some_and(|key| b.output_key() == Some(key))
			},
			_ => false,
		}
	}
}

impl Launcher {
	/// The text sink `stdio` writes into, if it is one.
	fn text_sink_of(&self, stdio: &StdioSpec) -> Option<TextSink> {
		match stdio {
			StdioSpec::Inherit(os) => self.streams.is_text(*os).then_some(TextSink::Run),
			StdioSpec::Pipe(fd) => {
				(fd.is_capture() || fd.observes_output() || fd.unit_output().is_some())
					.then(|| TextSink::Capture(fd.clone()))
			},
			StdioSpec::Null | StdioSpec::Closed | StdioSpec::File(_) => None,
		}
	}

	/// Route text captures and observed outputs through one relay per final
	/// sink, including inherited extra descriptors. Only text sinks decode;
	/// pipeline pipes and files are left alone.
	fn route_text(
		&self,
		spec: &mut SpawnSpec<'_>,
		relays: &mut Relays<'_>,
		visible_only: bool,
	) -> io::Result<()> {
		let mut routed: Vec<(TextSink, OsHandle)> = Vec::new();
		for stdio in spec.stdio[1..]
			.iter_mut()
			.chain(spec.extra_fds.iter_mut().map(|(_, stdio)| stdio))
		{
			if visible_only && !matches!(&*stdio, StdioSpec::Pipe(fd) if fd.observes_output()) {
				continue;
			}
			let Some(sink) = self.text_sink_of(stdio) else {
				continue;
			};
			let os = if let Some(&(_, os)) = routed.iter().find(|(known, _)| known.is_same(&sink)) {
				os
			} else {
				let end = match &sink {
					TextSink::Run => match self.streams.text_sink() {
						Some(file) => End::File(file),
						None => continue,
					},
					TextSink::Capture(fd) => End::Fd(fd.clone()),
				};
				let text = match &sink {
					TextSink::Run => true,
					TextSink::Capture(fd) => {
						fd.is_capture()
							|| (fd.unit_output().is_some() && !fd.observes_output())
							|| (fd.observes_output() && self.streams.text.load(Ordering::Acquire))
					},
				};
				let os = relays.attach(end, text)?;
				routed.push((sink, os));
				os
			};
			*stdio = StdioSpec::Inherit(os);
		}
		Ok(())
	}

	/// Start the external `spec` names, now, in its [`launch_env`]. Text
	/// routing and the observer see a spawn only once it succeeded.
	fn launch(
		&self,
		spec: SpawnSpec<'_>,
		changes: Option<SpawnChanges>,
	) -> io::Result<Box<dyn ExtProc>> {
		let env = launch_env(spec.path, spec.env);
		let mut spec = match &env {
			Some(env) => SpawnSpec { env, ..spec },
			None => spec,
		};
		let observed = spec.stdio[1..]
			.iter()
			.chain(spec.extra_fds.iter().map(|(_, stdio)| stdio))
			.any(|stdio| matches!(stdio, StdioSpec::Pipe(fd) if fd.observes_output()));
		let mut relays =
			(self.decoding.is_some() || observed).then(|| Relays::new(self.decoding.as_deref()));
		if let Some(relays) = &mut relays {
			self.route_text(&mut spec, relays, self.decoding.is_none())?;
		}
		let lineage = spec.lineage;
		// Custody of observed work belongs to its controller. Dropping its
		// native handle (including at external-host exit) is not cancellation.
		spec.lineage.detached |= lineage.unit.is_some();
		let spawn = move || {
			if self.spawns.measured(lineage.label) {
				self.spawner.spawn_measured_tracked(spec, changes)
			} else {
				self.spawner.spawn_tracked(spec, changes)
			}
		};
		let mut child = match &self.observer {
			Some(observer) => observer.launch(lineage, Box::new(spawn))?,
			None => spawn()?,
		};
		if let Some(relays) = relays {
			child = relays.wrap(child);
		}
		child = self.spawns.track(lineage, child);
		Ok(match &self.observer {
			Some(observer) => {
				Box::new(Observed { child, observer: Arc::clone(observer), released: false })
			},
			None => child,
		})
	}
}

/// The environment to launch `path` with instead of `env`: with the run's
/// touch hook ([`touch::hook_vars`]), and the agent's `PYTHONUNBUFFERED` only
/// for a Python launcher ([`python`]). `None` launches with `env`.
fn launch_env(path: &[u8], env: &EnvView) -> Option<EnvView> {
	let hook = touch::hook_vars(env);
	let withheld = python::withheld(path, env);
	if hook.is_none() && !withheld {
		return None;
	}
	let kept = env
		.iter()
		.filter(|&(name, _)| !(withheld && name == python::NAME))
		.map(|(name, value)| (name.to_owned(), value.to_owned()));
	Some(EnvView::new(kept.chain(hook.into_iter().flatten()).collect()))
}

impl PiHost {
	/// A host over `fs` whose timers run on `runtime`.
	///
	/// Externals lead their own sessions; one abandoned while running (a
	/// cancel) gets TERM, then KILL after [`TERM_GRACE`].
	pub fn new(fs: Box<dyn Fs + Send>, runtime: tokio::runtime::Handle) -> Self {
		Self::with_sessions(fs, runtime, Sessions::Detach)
	}

	/// [`Self::new`], with externals placed as `sessions` says:
	/// [`Sessions::Inherit`] for a process that is the shell of its own
	/// terminal ([`Session::for_process`](crate::session::Session::for_process)).
	pub fn with_sessions(
		fs: Box<dyn Fs + Send>,
		runtime: tokio::runtime::Handle,
		sessions: Sessions,
	) -> Self {
		Self {
			fs,
			launcher: Launcher {
				spawner:  NativeSpawner::new(SpawnConfig {
					grace: TERM_GRACE,
					sessions,
					// The session driver is an async task: exits wake its waker
					// from waiter threads.
					exits: Exits::Thread,
					umask: None,
					warm_python: sessions == Sessions::Detach,
				}),
				streams:  StdStreams::default(),
				observer: None,
				spawns:   SpawnLog::default(),
				decoding: output_decode::external_output_decoding(),
			},
			tools: ToolConfig::default(),
			runtime,
			start: Instant::now(),
			random: RandomState::new(),
			draws: 0,
			user: OnceCell::new(),
			vfs: None,
			units: Units::default(),
			observing: None,
			capture_cuts: HashMap::new(),
			unit_pumps: HashMap::new(),
			runs: HashMap::new(),
			entered: None,
			pipe_tap: None,
			events: None,
			touch_active: Arc::default(),
		}
	}

	/// Wait for the flushes that reaps of ended units asked for, so the next
	/// step reaps them. False when none was asked for.
	pub(crate) async fn flush_ended_units(&mut self) -> bool {
		let mut flushed = false;
		for unit in self
			.unit_pumps
			.values_mut()
			.filter(|u| !u.flushes.is_empty())
		{
			for done in unit.flushes.drain(..) {
				let _ = done.await;
			}
			// Nothing is left to ask: `poll_unit_output` answers `Ready`.
			unit.pumps.clear();
			flushed = true;
		}
		flushed
	}

	/// Stop forwarding to the old run once bytes already in each unit pipe
	/// reach its sink. Do not wait for outstanding writers to exit.
	pub(crate) async fn finish_unit_capture(&mut self) {
		let Some(cuts) = self.capture_cuts.remove(&None) else {
			return;
		};
		let mut pending = Vec::new();
		for cut in cuts {
			let (ack, done) = tokio::sync::oneshot::channel();
			if cut.send(Boundary { ack, stop: true }).is_ok() {
				pending.push(done);
			}
		}
		// Each pump forwards just its snapshot of bytes already written, not
		// until EOF. Later writes go only to its unit, not the next run.
		for done in pending {
			let _ = done.await;
		}
	}

	/// Decode external text output with `decoding` instead of the platform
	/// default.
	pub fn set_output_decoding(&mut self, decoding: Option<Arc<dyn OutputDecoding>>) {
		self.launcher.decoding = decoding;
	}

	/// Serve externals the paths `vfs` aliases: a `scheme://` argument,
	/// program or working directory the filesystem backs with a host file is
	/// handed to the external as that file (see [`PiHost::spawn`]).
	pub fn set_vfs(&mut self, vfs: Option<crate::vfs::VfsFs>) {
		// Each route reports to the filesystem it was registered for.
		self.touch_active.close_routes();
		self.vfs = vfs;
	}

	/// The omp-vfs filesystem slot set by [`PiHost::set_vfs`].
	pub const fn vfs(&self) -> Option<&crate::vfs::VfsFs> {
		self.vfs.as_ref()
	}

	/// Retire every touch route; idle ones unregister at once, busy ones when
	/// their last external exits.
	pub fn close_touch_routes(&self) {
		self.touch_active.close_routes();
	}

	/// Mirror the pipeline pipes of the commands run from now on to `tap`
	/// (`None`: none).
	pub fn set_pipe_tap(&mut self, tap: Option<Arc<dyn crate::bash::PipeTap>>) {
		self.pipe_tap = tap;
	}

	/// Forward the events of the commands run from now on to `sink`
	/// (`None`: none). The caller sets the shell's event mask to match.
	pub fn set_event_sink(&mut self, sink: Option<Arc<dyn crate::bash::EventSink>>) {
		self.events = sink;
	}

	/// Where builtins report an error their exit status hides (jq after a
	/// failing input), for the command being run; `None` when nobody asks.
	pub fn reported_error(&self) -> Option<Arc<AtomicBool>> {
		self.tools.reported_error.get()
	}

	/// Set the flag of [`PiHost::reported_error`] for the commands run from
	/// now on.
	pub fn set_reported_error(&self, flag: Option<Arc<AtomicBool>>) {
		self.tools.reported_error.set(flag);
	}

	/// Set the speech synthesizer `say` speaks through for the commands run
	/// from now on; `None` leaves it the system's.
	pub fn set_speech(&self, speech: Option<Arc<dyn SpeechHost>>) {
		self.tools.speech.set(speech);
	}

	/// What run `run` and the vprocs descended from it see: `filesystem`
	/// (`None`: the session's own) and `commands`, resolved after pi's extras
	/// and before shell functions, aliases and `PATH` (`None`: no session
	/// commands). Kept until the engine releases the run
	/// ([`crate::bash::Host::run_released`]), so a job the run leaves keeps
	/// them after it returned.
	pub fn bind_run(
		&mut self,
		run: RunId,
		filesystem: Option<omp_vfs::Fs>,
		commands: Option<SessionCommands>,
	) {
		self.runs.insert(run, RunBinding { filesystem, commands });
		self.entered = None;
		crate::bash::Host::enter_run(self, run);
	}

	/// The standard streams the shell's fds 0, 1 and 2 forward to.
	pub const fn streams(&self) -> &StdStreams {
		&self.launcher.streams
	}

	/// Report every external spawned from now on to `observer`.
	pub fn set_spawn_observer(&mut self, observer: Arc<dyn SpawnObserver>) {
		self.launcher.observer = Some(observer);
	}

	/// The spawner (leak checks: [`NativeSpawner::leftovers`]).
	pub const fn spawner(&self) -> &NativeSpawner {
		&self.launcher.spawner
	}

	/// Resolve the commands `config` names to its tools.
	pub fn set_tools(&mut self, config: ToolConfig) {
		self.tools = config;
	}

	/// Where externals of labeled subshell trees are recorded.
	pub fn spawn_log(&self) -> SpawnLog {
		self.launcher.spawns.clone()
	}
}

impl crate::bash::Host for PiHost {
	/// pi's order ([`crate::extras`]): the engine's intrinsics (`suspend`
	/// withheld), the tools (`timeout`, `nohup`, `git`, the extras that run
	/// command lines), the other extras, the shells the engine runs itself
	/// (`sh`, `bash`, `zsh`: [`loopback`]), the run's session commands
	/// ([`crate::commands`], which the engine asks for before functions and
	/// aliases: [`Self::preempts_functions`]), then `PATH`. A name with a slash
	/// is only ever a path; `exec` searches `PATH` without asking.
	fn resolve(&mut self, name: &BStr, mode: ModeId, why: ResolveCtx) -> Resolved {
		if why.has_slash {
			return Resolved::NotFound;
		}
		if let Some(id) = IntrinsicId::lookup(name, mode) {
			return if id == IntrinsicId::Suspend {
				Resolved::Native(crate::extras::SUSPEND)
			} else {
				Resolved::Intrinsic(id)
			};
		}
		if let Some(tool) = self.tools.lookup(name) {
			return Resolved::Tool(tool);
		}
		if let Some(native) = self.tools.native_extra(name) {
			return Resolved::Native(native);
		}
		if crate::sys::shebang::is_self_shell(name) {
			return Resolved::SelfShell;
		}
		if let Some(command) = self.tools.commands.lookup(name) {
			return Resolved::Device(command);
		}
		Resolved::NotFound
	}

	/// An extra or tool written for the program it shadows
	/// ([`crate::extras::defers_to_path`]), or a tool given an option it does
	/// not implement (`time -o`), goes to `PATH`'s program of that name. A
	/// shell command line the engine's own shell does not stand in for
	/// (`bash -i`, restricted mode) goes to `PATH`'s shell
	/// ([`loopback::needs_program`]).
	fn defers_to_path(&mut self, name: &BStr, argv: &[BString]) -> bool {
		if crate::sys::shebang::is_self_shell(name) {
			return loopback::needs_program(argv, self.launcher.streams.on_terminal());
		}
		crate::extras::defers_to_path(name, argv)
			|| (!cfg!(windows) && crate::tools::lacks_option(name, argv))
	}

	/// [`crate::extras::prefers_background_program`]. `nohup` stays the tool:
	/// only it detaches its operand from the cancel and the teardown
	/// (`PATH`'s `nohup` would die with them), and its `$!` already names the
	/// operand's process.
	fn prefers_background_program(&mut self, name: &BStr, resolved: &Resolved) -> bool {
		crate::extras::prefers_background_program(name, resolved)
	}

	/// The run's session commands ([`crate::commands`]) come before shell
	/// functions and aliases of their names, so nothing the persistent shell
	/// defined earlier stands in for one.
	fn preempts_functions(&mut self, name: &BStr) -> bool {
		self.tools.commands.lookup(name).is_some()
	}

	/// Runs the extra `cmd` names ([`crate::extras::ExtraTask`]) on the
	/// extras' runtime ([`ToolConfig::runtime`], else the host's), or the
	/// run's session command it names ([`crate::commands`]), or refuses
	/// `suspend`.
	fn start(&mut self, cmd: &NativeRef, inv: Invocation<'_>) -> io::Result<Box<dyn Task>> {
		if *cmd == crate::extras::SUSPEND {
			let [_, _, stderr] = inv.stdio;
			return Ok(Box::new(crate::extras::Refusal::new(b"suspend", stderr)));
		}
		if commands::is_command(*cmd) {
			let commands = self.tools.commands.get().ok_or(io::ErrorKind::NotFound)?;
			return Ok(Box::new(commands.start(&self.runtime, *cmd, inv)?));
		}
		let name = crate::extras::native_name(*cmd).ok_or(io::ErrorKind::NotFound)?;
		let mut invocation = crate::extras::invocation(
			inv.argv,
			inv.env,
			inv.cwd,
			&inv.stdio,
			inv.extra_fds,
			inv.umask,
			&self.tools,
		);
		// The table's spelling selects the extra (`sg` stays `sg`).
		name.clone_into(&mut invocation.name);
		let runtime = self.tools.runtime.as_ref().unwrap_or(&self.runtime);
		Ok(Box::new(crate::extras::ExtraTask::start(runtime, invocation)))
	}

	/// pi's extras keep no state across a snapshot ([`Task::checkpoint`] is
	/// `None`), so there is nothing to restore: a task in flight is lost.
	fn restore_task(&mut self, _cmd: &NativeRef, _state: &[u8]) -> io::Result<Box<dyn Task>> {
		Err(io::ErrorKind::Unsupported.into())
	}

	/// Spawns through the process-group spawner. With a omp-vfs filesystem,
	/// an external sees no URL it cannot open: a `scheme://` program,
	/// argument (bare, or attached to an option: `--root=skill://x`,
	/// `-oskill://x`, `@skill://x`), environment value or working directory
	/// the filesystem backs with a host file is handed over as that file,
	/// and the child's `PWD` names the host directory. A working directory
	/// backed by nothing, or one the filesystem refuses to change, refuses
	/// the command, as does a program the provider cannot resolve; an
	/// argument or environment value it cannot resolve stays as written, and
	/// `omp` is handed every one as written ([`urls`]). Only a spawn that
	/// names a URL asks the provider, and it
	/// awaits the answer: the returned future owns a copy of the names and
	/// the spawn's descriptors, and launches (routing, observer and all)
	/// only after the resolution succeeded, so dropping it earlier spawns
	/// nothing. Any other spawn launches at once and returns a ready future.
	///
	/// While the environment names a touch route, the filesystem reports what
	/// the externals changed once the last of them exits ([`touch`]).
	fn spawn(&mut self, spec: SpawnSpec<'_>) -> SpawnFuture {
		// Every external launches through here: the filesystem's sink hears
		// that the run left the process.
		if let Some(vfs) = &self.vfs {
			vfs.filesystem()
				.note_access(omp_vfs::FileAccess::Execute, None);
		}
		let log = self
			.vfs
			.as_ref()
			.and_then(|vfs| touch::TouchLog::start(spec.env, vfs.filesystem(), &self.touch_active));
		// Use one baseline when a pipeline mixes syscalls and daemon-reported
		// writes. The ovnfs CLI can auto-start a daemon that would inherit
		// seccomp for its lifetime; its worktree mutations come through the touch
		// channel instead.
		let changes = if crate::sys::has_seccomp_tracking() && !touch::starts_ovnfs(&spec) {
			match &log {
				Some(log) => Some(SpawnChanges::Shared(log.collector())),
				None => self
					.vfs
					.as_ref()
					.and_then(|vfs| vfs.filesystem().change_collector())
					.map(SpawnChanges::Child),
			}
		} else {
			None
		};
		let logged = move |child: io::Result<Box<dyn ExtProc>>| match log {
			Some(log) => child.map(|child| log.watch(child)),
			None => child,
		};
		let Some(fs) = self
			.vfs
			.as_ref()
			.filter(|_| urls::names_url(&spec))
			.map(crate::vfs::VfsFs::filesystem)
		else {
			return Box::pin(std::future::ready(logged(self.launcher.launch(spec, changes))));
		};
		let launcher = self.launcher.clone();
		let (names, rest) = urls::split(spec);
		Box::pin(async move {
			let hosted = urls::resolve(&fs, &names).await?;
			logged(rest.launch(&hosted, |spec| launcher.launch(spec, changes)))
		})
	}

	/// A forked child opens a redirection itself only on Unix (the spawner
	/// cannot elsewhere) and only for a native-local path: it sees the host
	/// filesystem, not pi's providers.
	fn child_opens(&mut self, path: &BStr) -> bool {
		cfg!(unix)
			&& self
				.vfs
				.as_ref()
				.is_none_or(|vfs| vfs.is_native_local(path))
	}

	fn signal_process(&mut self, pid: i32, signal: Option<Signal>) -> io::Result<()> {
		// As pi's `kill`: `-0` only probes, so it may name anything.
		if signal.is_some() {
			check_signal_target(pid)?;
		}
		#[cfg(unix)]
		{
			let number =
				signal.map_or(0, |sig| i32::from(sig.number(crate::bash::Platform::current())));
			// SAFETY: kill accepts integer process and signal numbers.
			if unsafe { libc::kill(pid, number) } == 0 {
				Ok(())
			} else {
				Err(io::Error::last_os_error())
			}
		}
		#[cfg(not(unix))]
		{
			let _ = signal;
			Err(io::ErrorKind::Unsupported.into())
		}
	}

	fn pipe_tap(&mut self, unit: Option<JobToken>) -> Option<Arc<dyn crate::bash::PipeTap>> {
		match unit {
			Some(token) => self
				.units
				.streams(token)
				.map(|s| s as Arc<dyn crate::bash::PipeTap>),
			None => self.pipe_tap.clone(),
		}
	}

	fn unit_started(&mut self, unit: &UnitStart<'_>) -> UnitAdmission {
		if unit.parent.is_none() && self.observing.is_none() {
			return UnitAdmission::Untracked;
		}
		let origin = match self.units.admission(unit, self.observing) {
			Ok(Some(a)) => a,
			Ok(None) => return UnitAdmission::Untracked,
			Err(message) => return UnitAdmission::Refused { message },
		};
		let streams = Arc::new(PipeTaps::new());
		let output = streams.open_output();
		let drain = Arc::new(UnitDrain(Arc::downgrade(&output)));
		let mut unit_pumps = UnitPumps::default();
		let mut make = |fd, inherited: &FdRef| -> io::Result<UnitFile> {
			let (reader, writer) = crate::sys::pump_pipe(false)?;
			// Preserve the inherited route through the parent pipe, including
			// when the foreground run has already returned.
			let parent = unit.parent.filter(|_| inherited.unit_output().is_some());
			let sink = if parent.is_some() {
				Some(inherited.dup()?)
			} else if self.observing.is_some_and(|a| a.run == origin.run) {
				// Forward to the run without attributing the job's output to
				// the command that spawned it.
				Some(FdRef::from_file(self.streams().file(fd, self.events.clone(), self.start)))
			} else {
				None
			};
			let file = StdFile::new(writer);
			let key = Arc::as_ptr(&drain).addr();
			let (tx, requests) = tokio::sync::mpsc::unbounded_channel();
			if sink.is_some() {
				let cuts = self.capture_cuts.entry(parent).or_default();
				if cuts.len() == cuts.capacity() {
					cuts.retain(|tx| !tx.is_closed());
				}
				cuts.push(tx.clone());
			}
			unit_pumps.pumps.push(tx);
			self
				.runtime
				.spawn(drain_unit(reader, drain.clone(), sink, requests));
			Ok(UnitFile {
				inner: Box::new(file),
				fd,
				decode: origin.text && self.launcher.decoding.is_some(),
				key,
			})
		};
		let captured = (|| -> io::Result<UnitIo> {
			let stdout = unit.std_out.map(|f| make(StdFd::Stdout, f)).transpose()?;
			let stderr = if unit.std_err.is_some()
				&& origin.text
				&& let Some(out) = &stdout
			{
				Some(UnitFile {
					inner:  out.inner.dup()?,
					fd:     StdFd::Stderr,
					decode: out.decode,
					key:    out.key,
				})
			} else {
				unit.std_err.map(|f| make(StdFd::Stderr, f)).transpose()?
			};
			Ok(UnitIo {
				stdout: stdout.map(|f| Box::new(f) as Box<dyn File>),
				stderr: stderr.map(|f| Box::new(f) as Box<dyn File>),
			})
		})();
		match captured {
			Ok(io) => match self.units.start(unit, origin, streams, output) {
				Ok(Some(token)) => {
					if !unit_pumps.pumps.is_empty() {
						self.unit_pumps.insert(token, unit_pumps);
					}
					UnitAdmission::Tracked { token, io }
				},
				Ok(None) => UnitAdmission::Untracked,
				Err(message) => UnitAdmission::Refused { message },
			},
			Err(e) => UnitAdmission::Refused {
				message: format!("omp: could not capture background job: {e}").into(),
			},
		}
	}

	fn unit_identified(
		&mut self,
		token: JobToken,
		number: Option<u32>,
		pid: Option<u32>,
		detached: bool,
	) {
		self.units.identify(token, number, pid, detached);
	}

	fn poll_unit_output(&mut self, token: JobToken, cx: &mut Context<'_>) -> Poll<()> {
		let Some(unit) = self.unit_pumps.get_mut(&token) else {
			return Poll::Ready(());
		};
		if unit.flushes.is_empty() {
			for pump in &unit.pumps {
				let (ack, done) = tokio::sync::oneshot::channel();
				if pump.send(Boundary { ack, stop: false }).is_ok() {
					unit.flushes.push(done);
				}
			}
		}
		// A pump that ended (its pipe at EOF) answers by dropping `ack`.
		unit
			.flushes
			.retain_mut(|done| std::pin::Pin::new(done).poll(cx).is_pending());
		if unit.flushes.is_empty() {
			self.unit_pumps.remove(&token);
			Poll::Ready(())
		} else {
			Poll::Pending
		}
	}

	fn unit_ended(&mut self, token: JobToken, status: i32) {
		self.unit_pumps.remove(&token);
		let published = self.units.ended(token, status);
		// An unpublished group's pipe can still carry a live descendant's
		// output to the enclosing job. Only cut at a public job boundary.
		if let Some(cuts) = self.capture_cuts.remove(&Some(token))
			&& published
		{
			for cut in cuts {
				let (ack, _) = tokio::sync::oneshot::channel();
				let _ = cut.send(Boundary { ack, stop: true });
			}
		}
	}

	fn enter_run(&mut self, run: RunId) {
		if self.entered == Some(run) {
			return;
		}
		self.entered = Some(run);
		let binding = self.runs.get(&run);
		self
			.tools
			.commands
			.set(binding.and_then(|b| b.commands.clone()));
		if let Some(vfs) = &self.vfs {
			match binding.and_then(|b| b.filesystem.clone()) {
				Some(fs) => vfs.set_filesystem(fs),
				None => vfs.install_base(),
			}
		}
	}

	fn run_released(&mut self, run: RunId) {
		// Dropping the binding drops its commands' lease and its filesystem.
		if self.runs.remove(&run).is_some() && self.entered == Some(run) {
			self.entered = None;
			self.tools.commands.set(None);
			if let Some(vfs) = &self.vfs {
				vfs.install_base();
			}
		}
	}

	fn fs(&mut self) -> &mut dyn Fs {
		&mut *self.fs
	}

	fn stdio(&mut self, fd: StdFd) -> Option<Box<dyn File>> {
		Some(
			self
				.launcher
				.streams
				.file(fd, self.events.clone(), self.start),
		)
	}

	fn now_ns(&self) -> u64 {
		u64::try_from(self.start.elapsed().as_nanos()).unwrap_or(u64::MAX)
	}

	fn timer(&mut self, at: Deadline) -> Box<dyn Timer> {
		let deadline = tokio::time::Instant::from_std(self.start + Duration::from_nanos(at.0));
		let shared = Arc::new(TimerShared::default());
		let fire = Arc::clone(&shared);
		let task = self.runtime.spawn(async move {
			tokio::time::sleep_until(deadline).await;
			fire.fired.store(true, Ordering::Release);
			let waker = fire.waker.lock().take();
			if let Some(waker) = waker {
				waker.wake();
			}
		});
		Box::new(RuntimeTimer { shared, task })
	}

	fn wall(&self) -> SystemTimeLike {
		let d = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.unwrap_or_default();
		SystemTimeLike {
			secs:  i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
			nanos: d.subsec_nanos(),
		}
	}

	fn random(&mut self) -> u64 {
		self.draws += 1;
		self.random.hash_one(self.draws)
	}

	fn shell_pid(&self) -> u32 {
		std::process::id()
	}

	fn ppid(&self) -> u32 {
		#[cfg(unix)]
		{
			// SAFETY: getppid has no preconditions.
			u32::try_from(unsafe { libc::getppid() }).unwrap_or(0)
		}
		#[cfg(not(unix))]
		0
	}

	fn user(&self) -> UserInfo {
		self.user.get_or_init(crate::sys::user::read_user).clone()
	}

	fn umask(&self) -> u32 {
		self.launcher.spawner.umask().unwrap_or(0o022)
	}

	fn hostname(&self) -> BString {
		#[cfg(unix)]
		{
			let mut buf = [0u8; 256];
			// SAFETY: the buffer is valid for `len` bytes; gethostname
			// NUL-terminates on success.
			if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0 {
				let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
				return BString::from(&buf[..end]);
			}
		}
		std::env::var_os("COMPUTERNAME")
			.map_or_else(|| BString::from("localhost"), |v| BString::from(v.as_encoded_bytes()))
	}

	fn tty(&mut self, _fd: i32) -> Option<TtyInfo> {
		None
	}

	fn tz_offset(&self, tz: Option<&BStr>, unix_s: i64) -> (i32, BString) {
		let Ok(ts) = jiff::Timestamp::from_second(unix_s) else {
			return (0, "UTC".into());
		};
		// Like the C library: a leading `:` or a name in the tz database
		// selects that zone, anything else is read as a POSIX TZ string; an
		// unusable value means UTC.
		let zone = match tz.map(|t| t.to_str_lossy()) {
			None => jiff::tz::TimeZone::system(),
			Some(text) => {
				let name = text.strip_prefix(':').unwrap_or(&text);
				jiff::tz::TimeZone::get(name)
					.or_else(|_| jiff::tz::TimeZone::posix(name))
					.unwrap_or(jiff::tz::TimeZone::UTC)
			},
		};
		let info = zone.to_offset_info(ts);
		(info.offset().seconds(), BString::from(info.abbreviation()))
	}

	fn rlimit(&self, res: Rlimit) -> io::Result<(Option<u64>, Option<u64>)> {
		crate::sys::rlimit::get(res)
	}

	#[cfg(unix)]
	fn cpu_times(&self) -> io::Result<crate::bash::CpuTimes> {
		let usage = |who| {
			let mut ru = std::mem::MaybeUninit::<libc::rusage>::zeroed();
			// SAFETY: getrusage writes one `rusage` into the valid pointer.
			if unsafe { libc::getrusage(who, ru.as_mut_ptr()) } != 0 {
				return Err(io::Error::last_os_error());
			}
			// SAFETY: getrusage succeeded, so the struct is initialized.
			let ru = unsafe { ru.assume_init() };
			let ns = |tv: libc::timeval| {
				u64::try_from(tv.tv_sec).unwrap_or(0) * 1_000_000_000
					+ u64::try_from(tv.tv_usec).unwrap_or(0) * 1_000
			};
			Ok((ns(ru.ru_utime), ns(ru.ru_stime)))
		};
		let (user_ns, sys_ns) = usage(libc::RUSAGE_SELF)?;
		let (child_user_ns, child_sys_ns) = usage(libc::RUSAGE_CHILDREN)?;
		Ok(crate::bash::CpuTimes { user_ns, sys_ns, child_user_ns, child_sys_ns })
	}

	fn event(&mut self, ev: &Event<'_>) -> Verdict {
		if let Some(sink) = &self.events {
			sink.event(ev);
		}
		Verdict::Continue
	}
}

/// Refuse a signal that would reach pi itself.
///
/// Refused: this process (`pid` equal to ours), its own process group (`0`, or
/// `-pgid`), every process (`-1`), or one of its ancestors or their process
/// groups. Everything above pi in the process tree is load-bearing for the
/// session (the terminal, the harness). The tree is resolved at each call, not
/// cached: a recycled pid of an ancestor that exited is not protected.
///
/// # Errors
///
/// `PermissionDenied` for a protected target.
pub fn check_signal_target(pid: i32) -> io::Result<()> {
	let refused = || {
		// pi's wording (`kill: (PID) - refusing to signal the shell process`).
		Err(io::Error::new(io::ErrorKind::PermissionDenied, "refusing to signal the shell process"))
	};
	if pid == 0 || pid == -1 {
		return refused();
	}
	let protected = protected_processes();
	let hit = if pid > 0 {
		protected.iter().any(|&(p, _)| p == pid)
	} else {
		protected.iter().any(|&(_, g)| g == -pid)
	};
	if hit { refused() } else { Ok(()) }
}

/// This process and its ancestors with their process groups, nearest first.
/// A recorded parent is followed only while it started no later than its
/// child: a younger process holding the number is a recycled pid.
#[cfg(unix)]
fn protected_processes() -> Vec<(i32, i32)> {
	let Ok(me) = i32::try_from(std::process::id()) else {
		return Vec::new();
	};
	// SAFETY: getpgrp has no preconditions.
	let own_group = unsafe { libc::getpgrp() };
	let mut chain = vec![(me, own_group)];
	let Some(mut cur) = crate::sys::proc::info(me) else {
		return chain;
	};
	// A process tree is shallow; the bound only guards a malformed table.
	for _ in 0..64 {
		if cur.ppid <= 0 || cur.ppid == cur.pid {
			break;
		}
		let Some(parent) = crate::sys::proc::info(cur.ppid) else {
			break;
		};
		if parent.start > cur.start {
			break;
		}
		chain.push((parent.pid, parent.pgid));
		cur = parent;
	}
	chain
}

/// Only this process off Unix.
#[cfg(not(unix))]
fn protected_processes() -> Vec<(i32, i32)> {
	i32::try_from(std::process::id()).map_or_else(|_| Vec::new(), |me| vec![(me, me)])
}

/// An external reported to a [`SpawnObserver`].
struct Observed {
	child:    Box<dyn ExtProc>,
	observer: Arc<dyn SpawnObserver>,
	released: bool,
}

impl Observed {
	fn release(&mut self) {
		if !self.released {
			self.released = true;
			self.observer.released(self.child.pid());
		}
	}
}

impl ExtProc for Observed {
	fn take_custody(&mut self) {
		self.child.take_custody();
	}

	fn pid(&self) -> u32 {
		self.child.pid()
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		let status = std::task::ready!(self.child.poll_wait(cx));
		self.release();
		Poll::Ready(status)
	}

	fn pgid(&self) -> Option<u32> {
		self.child.pgid()
	}

	fn signal(&mut self, sig: Signal) -> io::Result<()> {
		self.child.signal(sig)
	}

	fn stop(&mut self) -> io::Result<()> {
		self.child.stop()
	}

	fn cont(&mut self) -> io::Result<()> {
		self.child.cont()
	}

	fn usage(&mut self) -> Option<ProcUsage> {
		self.child.usage()
	}
}

impl Drop for Observed {
	fn drop(&mut self) {
		self.release();
	}
}

/// State a [`RuntimeTimer`] shares with its sleeping task.
#[derive(Default)]
struct TimerShared {
	fired: AtomicBool,
	waker: Mutex<Option<Waker>>,
}

/// A timer sleeping on the tokio runtime; dropping it aborts the sleep.
struct RuntimeTimer {
	shared: Arc<TimerShared>,
	task:   tokio::task::JoinHandle<()>,
}

impl Timer for RuntimeTimer {
	fn poll(&mut self, cx: &mut Context<'_>) -> Poll<()> {
		if self.shared.fired.load(Ordering::Acquire) {
			return Poll::Ready(());
		}
		*self.shared.waker.lock() = Some(cx.waker().clone());
		// The task may have fired between the check and the store.
		if self.shared.fired.load(Ordering::Acquire) {
			Poll::Ready(())
		} else {
			Poll::Pending
		}
	}
}

impl Drop for RuntimeTimer {
	fn drop(&mut self) {
		self.task.abort();
	}
}
