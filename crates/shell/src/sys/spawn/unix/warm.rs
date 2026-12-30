//! Warm Python: `python` externals that skip the interpreter's start-up.
//!
//! Python spends tens of milliseconds before a program's first line runs:
//! loading itself, `site`, and the standard modules the program then imports.
//! The spawner keeps *spares*, interpreters it started ahead of time that wait
//! on a control socket (`warm/boot.py`). A matching spawn hands a ready spare
//! its job instead of starting a process: the arguments, working directory,
//! umask, ignored signals, per-command variables and every descriptor
//! (`SCM_RIGHTS`). The spare installs them and runs the program the way the
//! interpreter's own `main` does, as the process the spawn returns: the
//! spawner's child, waited for, signalled and reaped like any other. A spare
//! serves one job, so nothing a program does (imports, patches, threads,
//! memory) reaches another; the spawner starts the next spare in the
//! background.
//!
//! **Matching** ([`Key`]): the same interpreter file, `argv[0]`, interpreter
//! options and environment, minus the per-command variables start-up never
//! reads ([`volatile`]): a spare starts without those and takes the job's,
//! in `os.environ` and in the environment block process scans read. A
//! start-up path relative to the working directory (`.venv/bin/python` or
//! `PYTHONPATH=src`) makes the directory part of the key.
//!
//! **Fidelity.** The spare re-creates the standard streams over the job's
//! descriptors as start-up does, sets `sys.argv`, `sys.orig_argv` and
//! `sys.path[0]`, and runs the program through the interpreter's `PyRun_*`
//! entry points: `__main__`, tracebacks, exit statuses and the SIGINT exit
//! after an unhandled `KeyboardInterrupt` are the interpreter's own. Listings
//! (`ps`, `pgrep -f`, `pkill -f`) show the job's arguments: the spare rewrites
//! its argument strings, and an idle one shows `omp: idle interpreter`.
//!
//! **Protocol** on the control socket (fd 3 in the spare): spare `R` (ready),
//! spawner the job ([`Job::message`]), spare `A` (installed) or `D`
//! (declined), spawner `G` (run). The program starts only on `G`: a spare
//! that declines, dies or stays silent for [`ANSWER`] is killed and the spawn
//! starts the program the ordinary way. A spare declines what it would run
//! differently from a fresh interpreter: stdin a terminal with no program (the
//! interactive interpreter), a program directory shadowing a module it
//! preloaded, an import directory changed since it started (an install),
//! arguments larger than its argument area.
//!
//! **Not served** (the ordinary spawn): a program not named like `python3`, a
//! script (a pyenv shim) or another launcher, interpreter options a spare
//! cannot share (`-i`, `-v`, `-x`, `-X importtime`, long options) or their
//! variables, child-side redirections, a controlling terminal, resource
//! limits, any placement but a new session, Linux file-change tracking and
//! measurement, more than [`MAX_FDS`] descriptors, and
//! `PI_DISABLE_WARM_PYTHON`.
//!
//! **Lifetime.** At most [`MAX_SPARES`] spares per process, the oldest
//! evicted; one idle for [`IDLE`] is killed. A spare that exits on its own
//! before it is ready marks its interpreter as unsupported (Python before
//! 3.10, other implementations, no `ctypes`) or as a launcher (below); one
//! killed then (`pkill python`) does not. No spare outlives omp: it exits when
//! its control socket closes.
//!
//! **Launchers.** A version manager's shim (mise: a link, a copy or a hard
//! link named `python3`) picks its interpreter from the directory it starts
//! in, so a spare started through one may be another version than the job's
//! directory asks for. The spare itself tells: its `sys.executable` is not the
//! file it was started from, and it exits before it is ready.

use std::{
	ffi::OsStr,
	fs,
	io::{self, Read as _},
	os::{
		fd::{AsRawFd, OwnedFd, RawFd},
		unix::{ffi::OsStrExt as _, fs::MetadataExt as _, net::UnixStream},
	},
	sync::Arc,
	thread,
	time::{Duration, Instant},
};

use bstr::{BStr, BString, ByteSlice};
use parking_lot::{Condvar, Mutex, MutexGuard};

use super::{Place, Program, Shared, Source, launch, lift};
use crate::bash::{EnvView, Platform, SigSet};

/// The interpreter side of a spare, run with `-c`.
const BOOT: &str = include_str!("warm/boot.py");

/// The last variable of a spare's environment: its value is the room the
/// job's per-command variables take in the environment block.
const PAD: &[u8] = b"~OMP_WARM_PAD";

/// Bytes of [`PAD`]'s value.
const PAD_LEN: usize = 4096;

/// Empty arguments after the bootstrap. macOS listings show as many strings
/// as the spare was started with: a job with more arguments shows the rest
/// joined into the last one.
const SPARE_ARGS: usize = 32;

/// Spares kept per process.
const MAX_SPARES: usize = 2;

/// How long a spare waits for a job before the janitor kills it.
const IDLE: Duration = Duration::from_secs(600);

/// How long a ready spare may take to install a job.
const ANSWER: Duration = Duration::from_secs(2);

/// Descriptors a job may pass (`boot.py` receives as many).
const MAX_FDS: usize = 64;

/// Interpreters remembered as unsupported.
const MAX_BROKEN: usize = 16;

/// A spare's flags on send: a spare that died must not kill omp by
/// `SIGPIPE` (macOS sets `SO_NOSIGPIPE` on the socket instead).
#[cfg(target_os = "macos")]
const SEND_FLAGS: libc::c_int = 0;
#[cfg(not(target_os = "macos"))]
const SEND_FLAGS: libc::c_int = libc::MSG_NOSIGNAL;

/// Spares waiting for a job, process-wide.
static POOL: Mutex<Pool> = Mutex::new(Pool {
	spares:   Vec::new(),
	starting: Vec::new(),
	broken:   Vec::new(),
	janitor:  false,
});

/// Wakes the janitor when a spare joins the pool.
static JANITOR: Condvar = Condvar::new();

struct Pool {
	spares:   Vec<Spare>,
	/// Keys a spare is being started for.
	starting: Vec<Key>,
	/// Interpreters (path, file) whose spare died before it was ready.
	broken:   Vec<(BString, FileId)>,
	/// Whether the janitor thread runs.
	janitor:  bool,
}

impl Pool {
	fn is_broken(&self, key: &Key) -> bool {
		self
			.broken
			.iter()
			.any(|(path, file)| *path == key.path && *file == key.file)
	}

	fn mark_broken(&mut self, key: &Key) {
		if self.broken.len() >= MAX_BROKEN {
			self.broken.remove(0);
		}
		self.broken.push((key.path.clone(), key.file));
	}

	/// Add `spare`; the spares it evicts, to drop once the pool is unlocked.
	fn add(&mut self, spare: Spare) -> Vec<Spare> {
		let mut evicted = Vec::new();
		while self.spares.len() >= MAX_SPARES {
			let oldest = (0..self.spares.len())
				.min_by_key(|&i| self.spares[i].expires)
				.expect("a full pool has a spare");
			evicted.push(self.spares.swap_remove(oldest));
		}
		self.spares.push(spare);
		if !self.janitor {
			self.janitor = thread::Builder::new()
				.name("omp-warm-janitor".into())
				.stack_size(64 << 10)
				.spawn(janitor)
				.is_ok();
		}
		JANITOR.notify_one();
		evicted
	}
}

/// Kill the spares nobody claimed within [`IDLE`]; ends once the pool is
/// empty.
fn janitor() {
	let mut pool = POOL.lock();
	loop {
		let now = Instant::now();
		let expired: Vec<Spare> = pool.spares.extract_if(.., |s| s.expires <= now).collect();
		if !expired.is_empty() {
			MutexGuard::unlocked(&mut pool, || drop(expired));
			continue;
		}
		let Some(next) = pool.spares.iter().map(|s| s.expires).min() else {
			pool.janitor = false;
			return;
		};
		JANITOR.wait_until(&mut pool, next);
	}
}

/// What makes two spawns servable by the same spare.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Key {
	path:  BString,
	file:  FileId,
	argv0: BString,
	/// Interpreter options, one per element; `-W` and `-X` precede their
	/// value.
	flags: Vec<BString>,
	/// Digest of the environment without its [`volatile`] variables.
	env:   blake3::Hash,
	/// The working directory, when start-up resolves paths against it.
	cwd:   Option<BString>,
}

/// An interpreter file's identity: a replaced binary is another interpreter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileId {
	dev:   u64,
	ino:   u64,
	size:  u64,
	mtime: (i64, i64),
}

/// How the interpreter's main finds the program (`boot.py` numbers them so).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
enum Mode {
	Script  = 0,
	Command = 1,
	Module  = 2,
	Stdin   = 3,
}

/// A `python` spawn a spare could serve.
pub(super) struct Job<'a> {
	key:      Key,
	mode:     Mode,
	/// The script, command or module name.
	operand:  &'a [u8],
	/// `sys.argv` as the interpreter's main sets it.
	sys_argv: Vec<&'a [u8]>,
	argv:     &'a [BString],
	env:      &'a EnvView,
}

impl<'a> Job<'a> {
	/// The job of running `argv` with `path` in `env` and `cwd`; `None` when
	/// no spare could serve it.
	pub(super) fn new(
		path: &'a [u8],
		argv: &'a [BString],
		env: &'a EnvView,
		cwd: &'a [u8],
	) -> Option<Self> {
		if !is_python(path) || refuses(env) {
			return None;
		}
		let Parsed { flags, mode, operand, sys_argv } = parse(argv)?;
		let argv0 = argv.first()?;
		let key = Key {
			path: path.into(),
			file: interpreter(path)?,
			argv0: argv0.clone(),
			flags,
			env: digest(env),
			cwd: startup_reads_cwd(argv0, env).then(|| cwd.into()),
		};
		Some(Self { key, mode, operand, sys_argv, argv, env })
	}

	/// The job as `boot.py` reads it: a little-endian `u32` length, then the
	/// mode, `sys.argv`, the full argument vector, the operand, the working
	/// directory, the umask, the ignored signals, the descriptor targets in
	/// `SCM_RIGHTS` order, the targets to close, and the per-command
	/// variables.
	fn message(&self, prog: &Program<'_>, fds: &[(i32, Source)]) -> Vec<u8> {
		let mut out = Message(vec![0; 4]);
		out.0.push(self.mode as u8);
		out.list(self.sys_argv.iter().copied());
		out.list(self.argv.iter().map(|arg| arg.as_slice()));
		out.bytes(self.operand);
		out.bytes(prog.cwd);
		out.u32(prog.umask);
		let ignored: Vec<u32> = prog
			.ign
			.iter()
			.map(|sig| u32::from(sig.number(Platform::current())))
			.collect();
		out.numbers(&ignored);
		let targets: Vec<u32> = fds
			.iter()
			.map(|&(target, _)| target.cast_unsigned())
			.collect();
		out.numbers(&targets);
		let closed: Vec<u32> = prog
			.closed
			.iter()
			.map(|target| target.cast_unsigned())
			.collect();
		out.numbers(&closed);
		let vars: Vec<_> = self.env.iter().filter(|(name, _)| volatile(name)).collect();
		out.count(vars.len());
		for (name, value) in vars {
			out.bytes(name);
			out.bytes(value);
		}
		let mut out = out.0;
		let len = u32::try_from(out.len() - 4).unwrap_or(u32::MAX);
		out[..4].copy_from_slice(&len.to_le_bytes());
		out
	}
}

/// [`Job::message`]'s encoder.
struct Message(Vec<u8>);

impl Message {
	fn u32(&mut self, n: u32) {
		self.0.extend_from_slice(&n.to_le_bytes());
	}

	fn count(&mut self, n: usize) {
		self.u32(u32::try_from(n).unwrap_or(u32::MAX));
	}

	fn bytes(&mut self, bytes: &[u8]) {
		self.count(bytes.len());
		self.0.extend_from_slice(bytes);
	}

	fn list<'b>(&mut self, items: impl ExactSizeIterator<Item = &'b [u8]>) {
		self.count(items.len());
		for item in items {
			self.bytes(item);
		}
	}

	fn numbers(&mut self, numbers: &[u32]) {
		self.count(numbers.len());
		for &n in numbers {
			self.u32(n);
		}
	}
}

/// Serve `job` with a ready spare: the pid of the process it became, or
/// `None` when the spawn must start the program itself. Unless a spare for
/// the job is ready or starting, starts one for the next such job.
pub(super) fn claim(
	shared: &Arc<Shared>,
	job: &Job<'_>,
	prog: &Program<'_>,
	fds: &[(i32, Source)],
) -> Option<i32> {
	let key = &job.key;
	let gone: Vec<Spare> = {
		let mut pool = POOL.lock();
		if pool.is_broken(key) {
			return None;
		}
		pool
			.spares
			.extract_if(.., |s| s.key == *key && s.check() == Readiness::Gone)
			.collect()
	};
	// An interpreter that cannot be a spare returns before it is ready; a
	// spare killed while it started (`pkill python`) proves nothing.
	let mut unsupported = false;
	for mut spare in gone {
		let status = spare.end();
		unsupported |= libc::WIFEXITED(status) && !spare.ready;
	}
	let mut pool = POOL.lock();
	if unsupported {
		pool.mark_broken(key);
		return None;
	}
	let ready = (fds.len() <= MAX_FDS)
		.then(|| pool.spares.iter().position(|s| s.key == *key && s.ready))
		.flatten();
	let spare = ready.map(|i| pool.spares.swap_remove(i));
	let start = !pool.starting.contains(key) && !pool.spares.iter().any(|s| s.key == *key);
	if start {
		pool.starting.push(key.clone());
	}
	drop(pool);
	let served = spare.and_then(|spare| spare.serve(job, prog, fds));
	if start {
		start_spare(shared, job);
	}
	served
}

/// Start a spare for `job`'s key on a thread of its own; `job.key` is in
/// [`Pool::starting`] until it joined the pool or failed.
fn start_spare(shared: &Arc<Shared>, job: &Job<'_>) {
	let recipe = Recipe::new(job);
	let shared = Arc::clone(shared);
	let key = job.key.clone();
	let started = thread::Builder::new()
		.name("omp-warm-start".into())
		.stack_size(256 << 10)
		.spawn(move || {
			let spare = recipe.launch(&shared, key.clone());
			let mut pool = POOL.lock();
			pool.starting.retain(|k| *k != key);
			let evicted = spare.map_or_default(|spare| pool.add(spare));
			drop(pool);
			drop(evicted);
		});
	if started.is_err() {
		POOL.lock().starting.retain(|k| *k != job.key);
	}
}

/// What a spare for a job runs.
struct Recipe {
	path: BString,
	argv: Vec<BString>,
	env:  EnvView,
	cwd:  BString,
}

impl Recipe {
	/// `python [options] -c BOOT PATH '' …` in the job's environment without
	/// its per-command variables, [`PAD`] last.
	fn new(job: &Job<'_>) -> Self {
		let mut argv = Vec::with_capacity(job.key.flags.len() + 4 + SPARE_ARGS);
		argv.push(job.key.argv0.clone());
		argv.extend(job.key.flags.iter().cloned());
		argv.push("-c".into());
		argv.push(BOOT.into());
		argv.push(job.key.path.clone());
		argv.resize(argv.len() + SPARE_ARGS, BString::default());
		let mut env: Vec<(BString, BString)> = job
			.env
			.iter()
			.filter(|(name, _)| !volatile(name))
			.map(|(name, value)| (name.to_owned(), value.to_owned()))
			.collect();
		env.push((PAD.into(), vec![b'.'; PAD_LEN].into()));
		Self {
			path: job.key.path.clone(),
			argv,
			env: EnvView::new(env),
			cwd: job.key.cwd.clone().unwrap_or_else(|| "/".into()),
		}
	}

	/// Start the spare: a session of its own, `/dev/null` for its standard
	/// streams, the control socket on fd 3.
	fn launch(&self, shared: &Shared, key: Key) -> io::Result<Spare> {
		let (ours, theirs) = UnixStream::pair()?;
		#[cfg(target_os = "macos")]
		no_sigpipe(&ours)?;
		ours.set_nonblocking(true)?;
		let null: OwnedFd = fs::File::options()
			.read(true)
			.write(true)
			.open("/dev/null")?
			.into();
		let mut fds = vec![
			(0, Source::Owned(null.try_clone()?)),
			(1, Source::Owned(null.try_clone()?)),
			(2, Source::Owned(null)),
			(3, Source::Owned(theirs.into())),
		];
		lift(&mut fds)?;
		let program = Program {
			path:    &self.path,
			argv:    &self.argv,
			env:     &self.env,
			cwd:     &self.cwd,
			umask:   shared.state.umask().unwrap_or(0o022),
			ign:     SigSet::EMPTY,
			rlimits: &[],
			tty:     None,
			closed:  &[],
		};
		let (pid, _) = launch(&shared.state, &program, &fds, Place::Session, None)?;
		Ok(Spare {
			key,
			pid,
			ctl: ours,
			ready: false,
			released: false,
			expires: Instant::now() + IDLE,
		})
	}
}

/// A started interpreter waiting for its job. Dropping one that did not
/// become a job kills and reaps it.
struct Spare {
	key:      Key,
	pid:      i32,
	ctl:      UnixStream,
	/// It sent `R`.
	ready:    bool,
	/// It runs a job: the spawn's `ExtProc` owns the process.
	released: bool,
	/// When the janitor kills it unless a job takes it first.
	expires:  Instant,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Readiness {
	Ready,
	Starting,
	Gone,
}

impl Spare {
	/// Whether the spare finished starting: its `R` is read the first time.
	fn check(&mut self) -> Readiness {
		if self.ready {
			return Readiness::Ready;
		}
		let mut byte = [0];
		match (&self.ctl).read(&mut byte) {
			Ok(1) if byte == *b"R" => {
				self.ready = true;
				Readiness::Ready
			},
			Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {
				Readiness::Starting
			},
			_ => Readiness::Gone,
		}
	}

	/// Hand the spare `job`: its pid once it runs the program; `None` (the
	/// spare killed) when it declined or failed before the program started.
	fn serve(mut self, job: &Job<'_>, prog: &Program<'_>, fds: &[(i32, Source)]) -> Option<i32> {
		if self.hand(job, prog, fds).ok()? && send(&self.ctl, b"G", &[]).is_ok() {
			self.released = true;
			return Some(self.pid);
		}
		None
	}

	/// Send the job; whether the spare installed it.
	fn hand(&self, job: &Job<'_>, prog: &Program<'_>, fds: &[(i32, Source)]) -> io::Result<bool> {
		self.ctl.set_nonblocking(false)?;
		self.ctl.set_read_timeout(Some(ANSWER))?;
		self.ctl.set_write_timeout(Some(ANSWER))?;
		let raw: Vec<RawFd> = fds.iter().map(|(_, fd)| fd.as_raw_fd()).collect();
		send(&self.ctl, &job.message(prog, fds), &raw)?;
		let mut answer = [0];
		(&self.ctl).read_exact(&mut answer)?;
		Ok(answer == *b"A")
	}
}

impl Spare {
	/// Kill and reap the spare: its wait status (an exit it made itself, if
	/// it had already exited).
	fn end(&mut self) -> libc::c_int {
		self.released = true;
		// SAFETY: plain syscall; the spare is our unreaped child, so its pid
		// cannot have been recycled.
		unsafe { libc::kill(self.pid, libc::SIGKILL) };
		let mut status = 0;
		// SAFETY: `status` is writable; `pid` is our unreaped child.
		while unsafe { libc::waitpid(self.pid, &raw mut status, 0) } < 0
			&& io::Error::last_os_error().kind() == io::ErrorKind::Interrupted
		{}
		status
	}
}

impl Drop for Spare {
	fn drop(&mut self) {
		if !self.released {
			self.end();
		}
	}
}

/// Send all of `data` on `sock`, `fds` (`SCM_RIGHTS`) with its first byte.
fn send(sock: &UnixStream, mut data: &[u8], mut fds: &[RawFd]) -> io::Result<()> {
	let fd_bytes = size_of_val(fds);
	// SAFETY: CMSG_SPACE only computes a size.
	let space =
		unsafe { libc::CMSG_SPACE(u32::try_from(fd_bytes).map_err(io::Error::other)?) } as usize;
	// `u64`s align the control buffer for `cmsghdr`.
	let mut control = vec![0u64; space.div_ceil(8)];
	while !data.is_empty() {
		let mut iov = libc::iovec { iov_base: data.as_ptr().cast_mut().cast(), iov_len: data.len() };
		// SAFETY: msghdr is plain data, valid zeroed.
		let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
		msg.msg_iov = &raw mut iov;
		msg.msg_iovlen = 1;
		if !fds.is_empty() {
			msg.msg_control = control.as_mut_ptr().cast();
			msg.msg_controllen = space as _;
			// SAFETY: the control buffer holds one header and `fds`
			// (CMSG_SPACE), aligned for `cmsghdr`; the data may be unaligned.
			unsafe {
				let cmsg = libc::CMSG_FIRSTHDR(&raw const msg);
				(*cmsg).cmsg_level = libc::SOL_SOCKET;
				(*cmsg).cmsg_type = libc::SCM_RIGHTS;
				(*cmsg).cmsg_len = libc::CMSG_LEN(fd_bytes as u32) as _;
				let out = libc::CMSG_DATA(cmsg).cast::<RawFd>();
				for (i, &fd) in fds.iter().enumerate() {
					out.add(i).write_unaligned(fd);
				}
			}
		}
		// SAFETY: `msg` points at live buffers for the call.
		let sent = unsafe { libc::sendmsg(sock.as_raw_fd(), &raw const msg, SEND_FLAGS) };
		if let Ok(sent) = usize::try_from(sent) {
			data = &data[sent..];
			fds = &[];
		} else {
			let error = io::Error::last_os_error();
			if error.kind() != io::ErrorKind::Interrupted {
				return Err(error);
			}
		}
	}
	Ok(())
}

#[cfg(target_os = "macos")]
fn no_sigpipe(sock: &UnixStream) -> io::Result<()> {
	let on: libc::c_int = 1;
	// SAFETY: a valid socket and an option buffer of the size passed.
	let rc = unsafe {
		libc::setsockopt(
			sock.as_raw_fd(),
			libc::SOL_SOCKET,
			libc::SO_NOSIGPIPE,
			(&raw const on).cast(),
			size_of::<libc::c_int>() as libc::socklen_t,
		)
	};
	if rc == 0 {
		Ok(())
	} else {
		Err(io::Error::last_os_error())
	}
}

/// Whether `path` names an interpreter: `python`, `python3`, `python3.N`,
/// optionally free-threaded (`python3.13t`).
fn is_python(path: &[u8]) -> bool {
	let name = path.rsplit(|&b| b == b'/').next().unwrap_or(path);
	let Some(version) = name.strip_prefix(b"python") else {
		return false;
	};
	let version = version
		.strip_suffix(b"t")
		.filter(|v| !v.is_empty())
		.unwrap_or(version);
	match version {
		b"" | b"3" => true,
		_ => version
			.strip_prefix(b"3.")
			.is_some_and(|minor| !minor.is_empty() && minor.iter().all(u8::is_ascii_digit)),
	}
}

/// Variables that may differ between the spare and its job: per-command
/// values interpreter start-up never reads.
fn volatile(name: &[u8]) -> bool {
	matches!(name, b"_" | b"PWD" | b"OLDPWD" | b"COLUMNS" | b"LINES")
		|| name.starts_with(b"PI_")
		|| name.starts_with(b"OMP_")
}

/// Whether `env` asks for start-up output a spare already spent (`-v`,
/// `-X importtime`), an interactive session after the program, or no spare.
fn refuses(env: &EnvView) -> bool {
	let set = |name: &[u8]| env.get(name).is_some_and(|value| !value.is_empty());
	set(b"PYTHONINSPECT")
		|| set(b"PYTHONVERBOSE")
		|| set(b"PYTHONPROFILEIMPORTTIME")
		|| crate::git::flag_on(
			env.get(b"PI_DISABLE_WARM_PYTHON")
				.and_then(|v| v.to_str().ok()),
		)
}

/// Python resolves a relative interpreter path in `argv[0]` against its
/// startup directory to find `sys.executable` and the adjacent `pyvenv.cfg`.
/// Paths in the environment may also depend on that directory.
fn startup_reads_cwd(argv0: &[u8], env: &EnvView) -> bool {
	if !argv0.starts_with(b"/") && argv0.contains(&b'/') {
		return true;
	}
	let relative = |value: &BStr| !value.is_empty() && !value.starts_with(b"/");
	env.get(b"PYTHONPATH").is_some_and(|path| {
		!path.is_empty()
			&& path
				.split(|&b| b == b':')
				.any(|entry| !entry.starts_with(b"/"))
	}) || [&b"PYTHONHOME"[..], b"PYTHONUSERBASE", b"PYTHONPYCACHEPREFIX"]
		.iter()
		.any(|name| env.get(name).is_some_and(relative))
}

fn digest(env: &EnvView) -> blake3::Hash {
	let mut hasher = blake3::Hasher::new();
	for (name, value) in env.iter().filter(|(name, _)| !volatile(name)) {
		hasher.update(&(name.len() as u64).to_le_bytes());
		hasher.update(name);
		hasher.update(&(value.len() as u64).to_le_bytes());
		hasher.update(value);
	}
	hasher.finalize()
}

/// The identity of the interpreter at `path`; `None` for a script (`#!`),
/// whose interpreter may depend on the directory (pyenv and asdf shims). Other
/// launchers show only once started (`boot.py`).
fn interpreter(path: &[u8]) -> Option<FileId> {
	let mut file = fs::File::open(OsStr::from_bytes(path)).ok()?;
	let mut head = [0; 2];
	file.read_exact(&mut head).ok()?;
	if head == *b"#!" {
		return None;
	}
	let meta = file.metadata().ok()?;
	Some(FileId {
		dev:   meta.dev(),
		ino:   meta.ino(),
		size:  meta.size(),
		mtime: (meta.mtime(), meta.mtime_nsec()),
	})
}

/// A `python` command line split as the interpreter's option parser splits
/// it.
#[derive(Debug, PartialEq, Eq)]
struct Parsed<'a> {
	/// Interpreter options, one per element.
	flags:    Vec<BString>,
	mode:     Mode,
	/// The script, command or module name.
	operand:  &'a [u8],
	sys_argv: Vec<&'a [u8]>,
}

/// Split `argv`; `None` for options a spare cannot share.
fn parse(argv: &[BString]) -> Option<Parsed<'_>> {
	let mut flags = Vec::new();
	let mut i = 1;
	while let Some(arg) = argv.get(i) {
		let arg = arg.as_slice();
		if arg == b"--" {
			i += 1;
			break;
		}
		if arg == b"-" || !arg.starts_with(b"-") {
			break;
		}
		if arg.starts_with(b"--") {
			return None;
		}
		let mut j = 1;
		while let Some(&c) = arg.get(j) {
			j += 1;
			match c {
				b'b' | b'B' | b'E' | b'I' | b'O' | b'P' | b'q' | b'R' | b's' | b'S' | b'u' => {
					flags.push(BString::from(vec![b'-', c]));
				},
				b'c' | b'm' => {
					let (operand, rest) = if j < arg.len() {
						(&arg[j..], i + 1)
					} else {
						(argv.get(i + 1)?.as_slice(), i + 2)
					};
					let (mode, name): (_, &[u8]) = if c == b'c' {
						(Mode::Command, b"-c")
					} else {
						(Mode::Module, b"-m")
					};
					let rest = argv.get(rest..).unwrap_or_default();
					let sys_argv = std::iter::once(name)
						.chain(rest.iter().map(|arg| arg.as_slice()))
						.collect();
					return Some(Parsed { flags, mode, operand, sys_argv });
				},
				b'W' | b'X' => {
					let value = if j < arg.len() {
						&arg[j..]
					} else {
						i += 1;
						argv.get(i)?.as_slice()
					};
					if c == b'X' && (value == b"importtime" || value.starts_with(b"importtime=")) {
						return None;
					}
					flags.push(BString::from(vec![b'-', c]));
					flags.push(value.into());
					break;
				},
				_ => return None,
			}
		}
		i += 1;
	}
	let rest = argv.get(i..).unwrap_or_default();
	let sys_argv: Vec<&[u8]> = rest.iter().map(|arg| arg.as_slice()).collect();
	let none: &[u8] = b"";
	let (mode, operand, sys_argv) = match rest.first() {
		None => (Mode::Stdin, none, vec![none]),
		Some(first) if first == "-" => (Mode::Stdin, none, sys_argv),
		Some(script) => (Mode::Script, script.as_slice(), sys_argv),
	};
	Some(Parsed { flags, mode, operand, sys_argv })
}

/// The ready spares: pid and key.
#[cfg(test)]
fn ready_spares() -> Vec<(i32, Key)> {
	let mut pool = POOL.lock();
	pool
		.spares
		.iter_mut()
		.filter_map(|s| (s.check() == Readiness::Ready).then(|| (s.pid, s.key.clone())))
		.collect()
}

#[cfg(test)]
mod tests;
