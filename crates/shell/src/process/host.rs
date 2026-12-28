//! `NativeHost`: the engine's [`Host`](crate::bash::Host) over the real OS.

use std::{
	hash::{BuildHasher, RandomState},
	io::{self, IsTerminal, Write},
	sync::Arc,
	task::{Context, Poll, Waker},
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bstr::{BStr, BString, ByteSlice};

#[cfg(unix)]
use crate::bash::CpuTimes;
use crate::{
	bash::{
		ControlHandle, Deadline, Event, ExitStatus, ExtProc, File, Fs, IntrinsicId, Invocation,
		ModeId, NativeRef, ProcEvent, ProcUsage, ResolveCtx, Resolved, Rlimit, SpawnFuture,
		SpawnSpec, StdFd, SystemTimeLike, Task, Timer, TtyInfo, UserInfo, Verdict, Vpid,
	},
	process::{pending_fs::PendingFs, signals::Signals, timer::Timers},
	sys::{Exits, NativeSpawner, Sessions, SpawnConfig, StdFs, std_stream},
	tools::{SpawnLog, ToolCalls, ToolConfig},
};

/// The real OS as the engine's host: `std::fs`, the process-group spawner,
/// the process's own stdio, and an optional JSON-lines event sink.
pub struct NativeHost {
	/// `StdFs`, or `PendingFs<StdFs>` under `PI_SHELL_FS=pending`.
	fs:        Box<dyn Fs>,
	spawner:   NativeSpawner,
	events:    Option<Box<dyn Write>>,
	/// A run observer (`obash --trace`).
	sink:      Option<Arc<dyn crate::bash::EventSink>>,
	start:     Instant,
	random:    RandomState,
	draws:     u64,
	timers:    Timers,
	signals:   Signals,
	/// Inherited fds above 2, handed to the shell once at creation.
	inherited: Vec<(i32, Box<dyn File>)>,
	/// Signals ignored when the first process of this shell started; a
	/// process the fault injector re-executes inherits `trap ''`
	/// dispositions too, so it takes the set over instead of asking the OS.
	ignored:   crate::bash::SigSet,
	/// [`crate::bash::Host::user`], read once: the ids, groups and the
	/// process's `USER`/`HOME` never change in obash (a startup asked for it
	/// five times: 20 id and `getgroups` syscalls).
	user:      std::cell::OnceCell<UserInfo>,
	/// The shell caught OS signals go to ([`Self::bind_signals`]): every
	/// external this host spawns hands them over when its exit is observed.
	bridge:    Option<(ControlHandle, Vpid)>,
	/// The process's terminals ([`crate::bash::Host::terminal`]).
	#[cfg(any(unix, windows))]
	terminal:  crate::sys::tty::NativeTerminal,
	/// The OS's stream sockets ([`crate::bash::Host::sockets`]).
	#[cfg(unix)]
	sockets:   crate::sys::socket::NativeSockets,
	/// pi's builtin utilities ([`Self::offer_extras`]); `None` offers none.
	extras:    Option<Extras>,
}

/// Where a process shell offers pi's extras ([`NativeHost::offer_extras`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExtrasOrder {
	/// Ahead of `PATH`, as in pi's own shell (`obash`): `type` reports them
	/// as builtins, and those that run command lines (`awk`, `perl`,
	/// `xargs`, `find`, …) run them through the driver's
	/// [`Callouts`](crate::process::Callouts).
	BeforePath,
	/// Only for a command `PATH` lacks ([`crate::bash::Host::fallback`]:
	/// `omp zsh` on Windows, for the Unix tools it lacks); `type` answers
	/// from `PATH`. Those that run command lines are not offered.
	AfterPath,
}

/// The utilities a process shell offers and the runtime they run on,
/// started on first use.
struct Extras {
	order:   ExtrasOrder,
	tools:   ToolConfig,
	/// The externals of the callouts' labeled subshell trees.
	spawns:  SpawnLog,
	runtime: Option<tokio::runtime::Runtime>,
}

impl Extras {
	/// The runtime the utilities run on; `None` when it cannot start.
	fn runtime(&mut self) -> Option<tokio::runtime::Handle> {
		if self.runtime.is_none() {
			let mut builder = tokio::runtime::Builder::new_multi_thread();
			builder
				.worker_threads(2)
				.thread_name("pi-shell-extras")
				.enable_all();
			#[cfg(unix)]
			builder.on_thread_start(block_signals);
			self.runtime = builder.build().ok();
		}
		self.runtime.as_ref().map(|r| r.handle().clone())
	}
}

/// Block every signal on the calling thread (an extras runtime thread) but
/// the faults a thread raises itself. A signal sent to the process then
/// reaches the shell's own thread, whose park it ends, and an extra writing
/// to a pipe nobody reads gets `EPIPE` (pi's emulated `SIGPIPE`) instead of
/// killing a shell that keeps `SIGPIPE`'s default action. The programs an
/// extra starts get an empty mask from std's `Command`.
#[cfg(unix)]
fn block_signals() {
	// SAFETY: sigset_t is plain data; the calls only read and write `set`.
	unsafe {
		let mut set = std::mem::zeroed::<libc::sigset_t>();
		libc::sigfillset(&raw mut set);
		for fault in
			[libc::SIGSEGV, libc::SIGBUS, libc::SIGFPE, libc::SIGILL, libc::SIGTRAP, libc::SIGSYS]
		{
			libc::sigdelset(&raw mut set, fault);
		}
		libc::pthread_sigmask(libc::SIG_BLOCK, &raw const set, std::ptr::null_mut());
	}
}

impl Drop for Extras {
	/// A utility still running (a cancelled one finishing) is not waited
	/// for: the shell is done.
	fn drop(&mut self) {
		if let Some(rt) = self.runtime.take() {
			rt.shutdown_background();
		}
	}
}

impl NativeHost {
	/// Host writing events as JSON lines to `events`, if given; with
	/// `pending_fs` every fs operation answers `Pending` before completing;
	/// `inherited` are the process's open fds above 2 ([`inherited_fds`]);
	/// `ignored` the signals ignored on entry ([`ignored_on_entry`], or the
	/// first process's set after a fault-injector re-exec); the clock starts
	/// at `elapsed_ns` (non-zero when a re-executed process continues a
	/// shell, so deadlines and `$SECONDS` carry on).
	///
	/// Standalone (`embedded` false), it is created during process startup,
	/// before any worker threads exist: the process umask is read by setting
	/// and restoring it, and the drive loop's [`Parker`](crate::sys::Parker)
	/// waits for the exits of externals itself (Linux). Embedded in another
	/// runtime (`omp zsh`), the process has threads of its own: the spawner
	/// reads the umask without changing it, a waiter thread per external
	/// observes its exit (as [`crate::host::PiHost`] does inside Bun), and
	/// the terminals' modes are put back when the host is dropped.
	#[cfg_attr(
		not(unix),
		expect(
			clippy::default_constructed_unit_structs,
			reason = "`Signals` (and the spawner) are unit structs off Unix and stateful on Unix"
		)
	)]
	pub fn new(
		events: Option<Box<dyn Write>>,
		pending_fs: bool,
		inherited: Vec<(i32, Box<dyn File>)>,
		ignored: crate::bash::SigSet,
		elapsed_ns: u64,
		embedded: bool,
	) -> Self {
		// Unlike an embedded host, this standalone process is still
		// single-threaded here, and nothing in it changes the mask later:
		// read and restore it directly rather than forking a helper.
		#[cfg(unix)]
		// SAFETY: umask has no preconditions; nothing can create files
		// concurrently before this host starts its workers.
		let umask = (!embedded).then(|| unsafe {
			let mask = libc::umask(0);
			libc::umask(mask);
			mask as u32
		});
		#[cfg(not(unix))]
		let umask = None;
		let std_fs = StdFs { umask };
		let fs: Box<dyn Fs> = if pending_fs {
			Box::new(PendingFs(std_fs))
		} else {
			Box::new(std_fs)
		};
		Self {
			fs,
			// A non-interactive bash keeps its children in its own process
			// group and session (they share its terminal: `read < /dev/tty`
			// in a nested shell works). The drive loop parks in a `Parker`,
			// which waits for the exits itself (Linux).
			spawner: NativeSpawner::new(SpawnConfig {
				sessions: Sessions::Inherit,
				exits: if embedded { Exits::Thread } else { Exits::Park },
				#[cfg(unix)]
				umask,
				..SpawnConfig::default()
			}),
			events,
			sink: None,
			start: Instant::now()
				.checked_sub(Duration::from_nanos(elapsed_ns))
				.unwrap_or_else(Instant::now),
			random: RandomState::new(),
			draws: 0,
			timers: Timers::default(),
			signals: Signals::default(),
			inherited,
			ignored,
			user: std::cell::OnceCell::new(),
			bridge: None,
			#[cfg(any(unix, windows))]
			terminal: crate::sys::tty::NativeTerminal::new(embedded),
			#[cfg(unix)]
			sockets: crate::sys::socket::NativeSockets,
			extras: None,
		}
	}

	/// Offer pi's builtin utilities where `order` puts them, as `env` allows
	/// them (`PI_DISABLE_UUTILS_BUILTINS`, …).
	pub fn offer_extras(&mut self, env: &[(BString, BString)], order: ExtrasOrder) {
		let var = |name: &str| {
			env.iter()
				.rev()
				.find(|(k, _)| k == name.as_bytes())
				.and_then(|(_, v)| v.to_str().ok())
		};
		let tools = ToolConfig {
			extras: crate::extras::ExtrasGate::from_switches(|name| crate::git::flag_on(var(name))),
			..ToolConfig::default()
		};
		self.extras = Some(Extras { order, tools, spawns: SpawnLog::default(), runtime: None });
	}

	/// The host callouts of the extras that run command lines, whose workers
	/// wake the driver with `waker`; `None` unless the extras come before
	/// `PATH`, or when their runtime cannot start.
	pub(crate) fn tool_calls(&mut self, waker: Waker) -> Option<ToolCalls> {
		let extras = self
			.extras
			.as_mut()
			.filter(|extras| extras.order == ExtrasOrder::BeforePath)?;
		let config = ToolConfig { runtime: Some(extras.runtime()?), ..extras.tools.clone() };
		Some(ToolCalls::new(config, extras.spawns.clone(), waker))
	}

	/// Deliver the OS signals caught before an external's exit to the root
	/// vproc `root` of the shell `ctl` controls as soon as the engine
	/// observes that exit, before the command after it runs. bash handles a
	/// signal that arrived while it waited for a foreground child before
	/// its next command; obash's run loop forwards caught signals only
	/// between steps, and a step that reaps the child would otherwise run
	/// on into the next command first (`/bin/kill -USR1 $$; echo after`
	/// printed `after` without the trap's output). Called by `main` and
	/// the fault injector right after `Shell::create` / `Shell::restore`;
	/// externals spawned for an earlier shell keep its handle.
	pub fn bind_signals(&mut self, ctl: ControlHandle, root: Vpid) {
		self.bridge = Some((ctl, root));
	}

	/// The signals ignored on entry this host reports
	/// ([`crate::bash::Host::ignored_signals`]); the fault injector passes
	/// them to the process it re-executes (Unix only).
	#[cfg(unix)]
	pub const fn entry_ignored(&self) -> crate::bash::SigSet {
		self.ignored
	}

	/// Forward OS signals captured by active traps to the root vproc.
	pub fn dispatch_signals(ctl: &crate::bash::ControlHandle, root: crate::bash::Vpid) {
		Signals::dispatch(ctl, root);
	}

	/// Flush the event sink.
	pub fn flush(&mut self) -> io::Result<()> {
		self.events.as_mut().map_or(Ok(()), |w| w.flush())
	}

	/// Forward every event to `sink` as well (the caller sets the shell's
	/// event mask to cover what it wants).
	pub fn set_event_sink(&mut self, sink: Option<Arc<dyn crate::bash::EventSink>>) {
		self.sink = sink;
	}
}

impl crate::bash::Host for NativeHost {
	fn resolve(&mut self, name: &BStr, mode: ModeId, why: ResolveCtx) -> Resolved {
		if why.has_slash {
			return Resolved::NotFound;
		}
		if let Some(id) = IntrinsicId::lookup(name, mode) {
			return Resolved::Intrinsic(id);
		}
		let Some(extras) = self
			.extras
			.as_ref()
			.filter(|extras| extras.order == ExtrasOrder::BeforePath)
		else {
			return Resolved::NotFound;
		};
		if let Some(tool) = extras.tools.extra(name) {
			return Resolved::Tool(tool);
		}
		extras
			.tools
			.native_extra(name)
			.map_or(Resolved::NotFound, Resolved::Native)
	}

	/// As in pi's shell ([`crate::extras::defers_to_path`]); only an extra
	/// resolves to the host's own here.
	fn defers_to_path(&mut self, name: &BStr, argv: &[BString]) -> bool {
		crate::extras::defers_to_path(name, argv)
	}

	/// As in pi's shell ([`crate::extras::prefers_background_program`]).
	fn prefers_background_program(&mut self, name: &BStr, resolved: &Resolved) -> bool {
		crate::extras::prefers_background_program(name, resolved)
	}

	/// As in pi's shell ([`crate::extras::stands_in_for_system_program`]).
	fn stands_in_for_system_program(&mut self, name: &BStr) -> bool {
		crate::extras::stands_in_for_system_program(name)
	}

	fn start(&mut self, cmd: &NativeRef, inv: Invocation<'_>) -> io::Result<Box<dyn Task>> {
		let extras = self.extras.as_mut().ok_or(io::ErrorKind::Unsupported)?;
		let name = crate::extras::native_name(*cmd).ok_or(io::ErrorKind::NotFound)?;
		let runtime = extras.runtime().ok_or(io::ErrorKind::Unsupported)?;
		let mut invocation = crate::extras::invocation(
			inv.argv,
			inv.env,
			inv.cwd,
			&inv.stdio,
			inv.extra_fds,
			inv.umask,
			&extras.tools,
		);
		name.clone_into(&mut invocation.name);
		Ok(Box::new(crate::extras::ExtraTask::start(&runtime, invocation)))
	}

	fn fallback(&mut self, name: &BStr) -> Option<NativeRef> {
		self.extras.as_ref()?.tools.native_extra(name)
	}

	fn restore_task(&mut self, _cmd: &NativeRef, _state: &[u8]) -> io::Result<Box<dyn Task>> {
		Err(io::ErrorKind::Unsupported.into())
	}

	/// Launches at once (a local process, no I/O to wait for): the future is
	/// already complete.
	fn spawn(&mut self, spec: SpawnSpec<'_>) -> SpawnFuture {
		let lineage = spec.lineage;
		let spawned = self.spawner.spawn(spec).map(|child| -> Box<dyn ExtProc> {
			// A callout's `KILL` reaches the externals its tree left running.
			let child = match &self.extras {
				Some(extras) => extras.spawns.track(lineage, child),
				None => child,
			};
			match &self.bridge {
				Some((ctl, root)) => Box::new(SignalsOnExit { child, ctl: ctl.clone(), root: *root }),
				None => child,
			}
		});
		Box::pin(std::future::ready(spawned))
	}

	/// Unix spawns fork: the child opens any path of the host's filesystem.
	fn child_opens(&mut self, _path: &BStr) -> bool {
		cfg!(unix)
	}

	fn signal_process(&mut self, pid: i32, signal: Option<crate::bash::Signal>) -> io::Result<()> {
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
			let _ = (pid, signal);
			Err(io::ErrorKind::Unsupported.into())
		}
	}

	fn ignored_signals(&self) -> crate::bash::SigSet {
		self.ignored
	}

	fn set_signal_trap(
		&mut self,
		signal: crate::bash::Signal,
		action: Option<&BStr>,
	) -> io::Result<bool> {
		self.signals.set(signal, action)
	}

	fn forget_ignored(&mut self, signal: crate::bash::Signal) {
		self.signals.forget_ignored(signal);
	}

	fn fs(&mut self) -> &mut dyn Fs {
		&mut *self.fs
	}

	fn stdio(&mut self, fd: StdFd) -> Option<Box<dyn File>> {
		std_stream(fd)
	}

	fn now_ns(&self) -> u64 {
		self.start.elapsed().as_nanos() as u64
	}

	fn timer(&mut self, at: Deadline) -> Box<dyn Timer> {
		self.timers.arm(self.start + Duration::from_nanos(at.0))
	}

	fn wall(&self) -> SystemTimeLike {
		let d = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.unwrap_or_default();
		SystemTimeLike { secs: d.as_secs() as i64, nanos: d.subsec_nanos() }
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
			unsafe { libc::getppid() as u32 }
		}
		#[cfg(not(unix))]
		0
	}

	fn user(&self) -> UserInfo {
		self.user.get_or_init(crate::sys::user::read_user).clone()
	}

	fn login_shell(&self) -> Option<BString> {
		read_login_shell()
	}

	fn login_shell_initializer(&self) -> Option<fn() -> Option<BString>> {
		Some(read_login_shell)
	}

	fn umask(&self) -> u32 {
		// The spawner read it at creation: externals then match the process
		// mask and take the `posix_spawn` path.
		self.spawner.umask().unwrap_or(0o022)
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

	fn uname(&self) -> Option<(BString, BString, BString)> {
		crate::sys::uname::uname()
	}

	fn tty(&mut self, fd: i32) -> Option<TtyInfo> {
		let is_tty = match fd {
			0 => io::stdin().is_terminal(),
			1 => io::stdout().is_terminal(),
			2 => io::stderr().is_terminal(),
			_ => false,
		};
		if !is_tty {
			return None;
		}
		#[cfg(unix)]
		{
			let mut ws = libc::winsize { ws_row: 0, ws_col: 0, ws_xpixel: 0, ws_ypixel: 0 };
			// SAFETY: TIOCGWINSZ writes one `winsize` into the valid pointer.
			if unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &raw mut ws) } == 0 {
				return Some(TtyInfo { rows: ws.ws_row, cols: ws.ws_col });
			}
		}
		Some(TtyInfo { rows: 24, cols: 80 })
	}

	#[cfg(any(unix, windows))]
	fn terminal(&mut self) -> Option<&mut dyn crate::bash::Terminal> {
		Some(&mut self.terminal)
	}

	#[cfg(unix)]
	fn sockets(&mut self) -> Option<&mut dyn crate::bash::Sockets> {
		Some(&mut self.sockets)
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

	fn inherited_fds(&mut self) -> Vec<(i32, Box<dyn File>)> {
		std::mem::take(&mut self.inherited)
	}

	fn rlimit(&self, res: Rlimit) -> io::Result<(Option<u64>, Option<u64>)> {
		crate::sys::rlimit::get(res)
	}

	fn logins(&self) -> io::Result<crate::bash::Logins> {
		crate::sys::utmp::logins()
	}

	#[cfg(unix)]
	fn cpu_times(&self) -> io::Result<CpuTimes> {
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
		Ok(CpuTimes { user_ns, sys_ns, child_user_ns, child_sys_ns })
	}

	fn event(&mut self, ev: &Event<'_>) -> Verdict {
		if let Some(w) = self.events.as_mut() {
			// A broken event sink must not change what the script does.
			let _ = serde_json::to_writer(&mut *w, ev)
				.map_err(io::Error::from)
				.and_then(|()| w.write_all(b"\n"));
		}
		if let Some(sink) = &self.sink {
			sink.event(ev);
		}
		Verdict::Continue
	}
}

/// An external spawned by a [`NativeHost`] bound to a shell
/// ([`NativeHost::bind_signals`]): when its exit is observed, the OS signals
/// caught until then reach the shell's control first, so the engine (which
/// checks the control word before every op) handles them before the next
/// command. A signal the child sent to the shell before exiting is pending
/// in this process by then: the handler runs before the call that observed
/// the exit returns.
struct SignalsOnExit {
	child: Box<dyn ExtProc>,
	ctl:   ControlHandle,
	root:  Vpid,
}

impl ExtProc for SignalsOnExit {
	fn pid(&self) -> u32 {
		self.child.pid()
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		let status = std::task::ready!(self.child.poll_wait(cx));
		Signals::dispatch(&self.ctl, self.root);
		Poll::Ready(status)
	}

	/// A stop hands the terminal back to the shell as an exit does: the
	/// signals caught until then go first.
	fn poll_event(&mut self, cx: &mut Context<'_>) -> Poll<ProcEvent> {
		let event = std::task::ready!(self.child.poll_event(cx));
		Signals::dispatch(&self.ctl, self.root);
		Poll::Ready(event)
	}

	fn pgid(&self) -> Option<u32> {
		self.child.pgid()
	}

	fn signal(&mut self, sig: crate::bash::Signal) -> io::Result<()> {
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

/// The signals this process ignores now: call at startup, before any trap,
/// for the set [`NativeHost::new`] reports as ignored on entry.
#[cfg_attr(
	not(unix),
	expect(clippy::missing_const_for_fn, reason = "the Unix version queries sigaction")
)]
pub fn ignored_on_entry() -> crate::bash::SigSet {
	Signals::ignored()
}

/// The open fds above 2 this process inherited (`obash ./x 3<file`), as
/// files; call before the process opens any fd of its own.
///
/// Only descriptors without close-on-exec count: `exec` closed every one
/// that had it, so such a descriptor was opened in this process before
/// `main` (by the runtime or a library loaded into it, such as cango's
/// file-access tracer, which keeps its log at fd 256 under
/// `DYLD_INSERT_LIBRARIES`). Taken over, it would be a host fd no snapshot
/// can carry, and every snapshot of the shell would be skipped.
///
/// Standalone (`embedded` false) they are taken over and become
/// close-on-exec: the engine passes them to externals itself. Embedded in
/// another runtime, which owns every descriptor of its process, each is
/// duplicated instead (close-on-exec, at 10 or above) and the original is
/// left alone; descriptors that are not files, pipes, sockets or devices
/// (a runtime's kqueue or eventfd) are skipped.
#[cfg(unix)]
pub fn inherited_fds(embedded: bool) -> Vec<(i32, Box<dyn File>)> {
	use std::os::fd::FromRawFd;

	#[cfg(target_os = "linux")]
	let mut fds = open_fds();
	#[cfg(not(target_os = "linux"))]
	let mut fds: Vec<i32> = {
		let Ok(entries) = std::fs::read_dir("/dev/fd") else {
			return Vec::new();
		};
		entries
			.filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
			.filter(|&fd| fd > 2)
			.collect()
	};
	fds.sort_unstable();
	// The listing's own descriptor is closed by now (F_GETFD fails); one
	// with close-on-exec set is this process's own (see above).
	fds.retain(|&fd| {
		// SAFETY: F_GETFD only reads the descriptor flags.
		let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
		flags != -1 && flags & libc::FD_CLOEXEC == 0
	});
	if embedded {
		return fds
			.into_iter()
			.filter(|&fd| user_fd(fd))
			.filter_map(|fd| {
				let copy = crate::sys::tty::dup_high(fd).ok()?;
				let file = std::fs::File::from(copy);
				Some((fd, Box::new(crate::sys::StdFile::new(file)) as Box<dyn File>))
			})
			.collect();
	}
	fds.into_iter()
		.map(|fd| {
			// SAFETY: F_SETFD sets the descriptor flags; it changes no ownership.
			unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
			// SAFETY: the fd is open and inherited (close-on-exec was clear),
			// so nothing else in this process owns it.
			let file = unsafe { std::fs::File::from_raw_fd(fd) };
			(fd, Box::new(crate::sys::StdFile::new(file)) as Box<dyn File>)
		})
		.collect()
}

/// Enumerate inherited descriptor candidates without libc's 32 KiB
/// directory buffer, which otherwise faults in unused startup pages.
#[cfg(target_os = "linux")]
fn open_fds() -> Vec<i32> {
	use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

	// SAFETY: the path is terminated; open creates a private directory fd.
	let raw = unsafe {
		libc::open(c"/proc/self/fd".as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC)
	};
	if raw < 0 {
		return Vec::new();
	}
	// SAFETY: open returned a new descriptor owned by this function.
	let dir = unsafe { OwnedFd::from_raw_fd(raw) };
	let mut fds = Vec::new();
	let mut buf = [0u8; 1024];
	loop {
		// SAFETY: getdents64 writes at most buf.len() bytes into buf and
		// neither retains the buffer nor changes descriptor ownership.
		let count = unsafe {
			libc::syscall(libc::SYS_getdents64, dir.as_raw_fd(), buf.as_mut_ptr(), buf.len())
		};
		if count < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
			continue;
		}
		if count <= 0 {
			break;
		}
		let mut entries = &buf[..count as usize];
		// linux_dirent64 has two u64 fields, a u16 length, a u8 type,
		// then the NUL-terminated name, independent of the userspace ABI.
		while entries.len() >= 20 {
			let len = usize::from(u16::from_ne_bytes([entries[16], entries[17]]));
			if len < 20 || len > entries.len() {
				return fds;
			}
			let name = &entries[19..len];
			let end = name.iter().position(|&b| b == 0).unwrap_or(name.len());
			if let Ok(name) = std::str::from_utf8(&name[..end])
				&& let Ok(fd) = name.parse::<i32>()
				&& fd > 2
				&& fd != raw
			{
				fds.push(fd);
			}
			entries = &entries[len..];
		}
	}
	fds
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn open_fds_spans_directory_batches() {
	use std::os::fd::AsRawFd;

	let files: Vec<_> = (0..96)
		.map(|_| std::fs::File::open("/dev/null").unwrap())
		.collect();
	let fds = open_fds();
	for file in &files {
		assert!(fds.contains(&file.as_raw_fd()), "missing descriptor {}", file.as_raw_fd());
	}
	assert!(fds.iter().all(|&fd| fd > 2));
}

/// Whether `fd` is a file, directory, pipe, socket or device (what a user
/// redirects), not an anonymous kernel object such as a kqueue or eventfd.
#[cfg(unix)]
fn user_fd(fd: i32) -> bool {
	let mut st = std::mem::MaybeUninit::<libc::stat>::zeroed();
	// SAFETY: fstat writes one stat into the valid pointer.
	if unsafe { libc::fstat(fd, st.as_mut_ptr()) } != 0 {
		return false;
	}
	// SAFETY: fstat succeeded.
	let mode = unsafe { st.assume_init() }.st_mode & libc::S_IFMT;
	matches!(
		mode,
		libc::S_IFREG
			| libc::S_IFDIR
			| libc::S_IFIFO
			| libc::S_IFSOCK
			| libc::S_IFCHR
			| libc::S_IFBLK
	)
}

/// No inherited fds are taken over off Unix.
#[cfg(not(unix))]
pub fn inherited_fds(_embedded: bool) -> Vec<(i32, Box<dyn File>)> {
	Vec::new()
}

fn read_login_shell() -> Option<BString> {
	#[cfg(unix)]
	{
		// SAFETY: getuid has no preconditions.
		login_shell(unsafe { libc::getuid() })
			.or_else(|| std::env::var_os("SHELL").map(|v| BString::from(v.as_encoded_bytes())))
	}
	#[cfg(not(unix))]
	std::env::var_os("SHELL").map(|v| BString::from(v.as_encoded_bytes()))
}

/// The login shell of `uid` from the password database (bash sets `SHELL`
/// from it when the environment has none).
#[cfg(unix)]
fn login_shell(uid: libc::uid_t) -> Option<BString> {
	let mut buf = vec![0u8; 4096];
	let mut pw = std::mem::MaybeUninit::<libc::passwd>::zeroed();
	let mut found: *mut libc::passwd = std::ptr::null_mut();
	// SAFETY: every pointer is valid for the call; `buf` holds the strings
	// `pw` points into and outlives their use below.
	let rc = unsafe {
		libc::getpwuid_r(uid, pw.as_mut_ptr(), buf.as_mut_ptr().cast(), buf.len(), &raw mut found)
	};
	if rc != 0 || found.is_null() {
		return None;
	}
	// SAFETY: getpwuid_r succeeded, so `pw` is initialized and `pw_shell`
	// is null or a NUL-terminated string inside `buf`.
	let shell = unsafe { pw.assume_init().pw_shell };
	if shell.is_null() {
		return None;
	}
	// SAFETY: see above.
	let bytes = unsafe { std::ffi::CStr::from_ptr(shell) }.to_bytes();
	(!bytes.is_empty()).then(|| BString::from(bytes))
}
