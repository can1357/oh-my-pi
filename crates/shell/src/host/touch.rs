//! Touch channels: what a launched program or a daemon acting for it changes.
//!
//! The filesystem reports what the shell's own builtins and redirections
//! change ([`omp_vfs::Fs::begin_changes`]); a launched program writes on its
//! own. Python, Node and Bun are asked to say what they change: while the
//! coding agent records a run's changes, the run's environment carries the
//! hook (its `sitecustomize` on `PYTHONPATH`, its preload on `NODE_OPTIONS`
//! and `BUN_OPTIONS`) and names the run's touch channel in [`SOCK`]: a
//! Unix-domain socket, or a named pipe on Windows. Every Python, Node or Bun
//! in a launched program's process tree inherits them, sends each path it is
//! about to change, and waits for the host to snapshot it. ovnfs forwards the
//! channel to the daemon performing the requested merge.
//!
//! The host binds the channel ([`omp_vfs::TouchServer`]) when the first
//! external of the run launches. The server outlives each external, so a run
//! binds its channel once; the host counts the externals running under it
//! ([`TouchActive`]), and once the last of them exits reports what the
//! snapshotted paths became: a pipeline is reported once its last stage
//! exits, never mid-write, and a program's changes are reported before the
//! next command runs. A channel stays bound until the host retires it
//! (`TouchActive::close_sockets`, or the next run's channel) and no external
//! runs under it anymore. Without a change sink, or when the bind fails, the
//! external runs untracked.
//!
//! [`ROOTS`] confines the writers to the run's repository and [`SKIP`] names
//! directories in it they ignore. An external starting outside every root (a
//! script that `cd`s into another repository) launches without either, so its
//! writers track the repository it works in rather than skip every write.
//! The coding agent's eval kernels apply the same contract
//! (`src/eval/touch-hook/env.ts`); keep them in step.
//!
//! Outside Linux syscall tracking, not seen: native writes that do not report
//! over the channel, interpreters that drop the hook environment, and writes
//! made after the last external under the channel exits.

use std::{
	collections::HashMap,
	io,
	path::{Path, PathBuf},
	sync::Arc,
	task::{Context, Poll},
};

use bstr::ByteSlice;
use parking_lot::Mutex;

use crate::bash::{EnvView, ExitStatus, ExtProc, ProcEvent, ProcUsage, Signal, SpawnSpec};

/// The run's touch channel, bound by the host on the run's first launch.
const SOCK: &[u8] = b"PI_TOUCH_SOCK";
/// The run's repository roots; writers ignore paths outside all of them.
const ROOTS: &[u8] = b"PI_TOUCH_ROOTS";
/// Directory names under the roots writers ignore.
const SKIP: &[u8] = b"PI_TOUCH_SKIP";
/// The separator of [`ROOTS`] and [`SKIP`] entries.
const SEPARATOR: u8 = if cfg!(windows) { b';' } else { b':' };

/// The server of each touch channel and how many externals run under it,
/// shared by a host's spawns.
#[derive(Default)]
pub(super) struct TouchActive {
	/// The server bound at each touch channel.
	sockets: Mutex<HashMap<PathBuf, SocketSlot>>,
}

/// A bound touch socket.
struct SocketSlot {
	server:    omp_vfs::TouchServer,
	/// The server's collector, to report without holding the lock.
	collector: omp_vfs::ChangeCollector,
	/// Externals running under the socket.
	count:     usize,
	/// Retired: unbound once no external runs under it.
	closing:   bool,
}

/// A touch socket no external runs under anymore.
enum Idle {
	/// Still bound for the run's later commands: report what it heard.
	Open(omp_vfs::ChangeCollector),
	/// Retired: unbinding it reports what it heard.
	Retired(omp_vfs::TouchServer),
}

impl TouchActive {
	/// One more external runs under socket `path`, binding it to the
	/// collector `collector` makes when no server listens there yet; `false`
	/// when it makes none or the bind fails. Binding a new socket retires the
	/// others: it starts another run.
	fn enter_socket(
		&self,
		path: &Path,
		collector: impl FnOnce() -> Option<omp_vfs::ChangeCollector>,
	) -> bool {
		let retired = {
			let mut sockets = self.sockets.lock();
			if let Some(slot) = sockets.get_mut(path) {
				slot.count += 1;
				return true;
			}
			let Some(collector) = collector() else {
				return false;
			};
			let Ok(server) = omp_vfs::TouchServer::bind(path, collector.clone()) else {
				return false;
			};
			let retired = retire(&mut sockets);
			sockets.insert(path.to_owned(), SocketSlot {
				server,
				collector,
				count: 1,
				closing: false,
			});
			retired
		};
		// Unbound without the lock: each joins its server's thread.
		drop(retired);
		true
	}

	/// One external under socket `path` exited; what to do with the socket
	/// when it was the last.
	fn leave_socket(&self, path: &Path) -> Option<Idle> {
		let mut sockets = self.sockets.lock();
		let slot = sockets.get_mut(path)?;
		slot.count -= 1;
		if slot.count > 0 {
			return None;
		}
		if !slot.closing {
			return Some(Idle::Open(slot.collector.clone()));
		}
		sockets.remove(path).map(|slot| Idle::Retired(slot.server))
	}

	/// Retires every touch socket: unbinds the idle ones now and the others
	/// once their last external exits.
	pub(super) fn close_sockets(&self) {
		let retired = retire(&mut self.sockets.lock());
		// Unbound without the lock: each joins its server's thread.
		drop(retired);
	}
}

/// Marks every socket in `sockets` retired and takes out the idle ones.
fn retire(sockets: &mut HashMap<PathBuf, SocketSlot>) -> Vec<SocketSlot> {
	sockets
		.extract_if(|_, slot| {
			slot.closing = true;
			slot.count == 0
		})
		.map(|(_, slot)| slot)
		.collect()
}

/// Whether this external is the ovnfs CLI, which may auto-start a daemon.
pub(super) fn starts_ovnfs(spec: &SpawnSpec<'_>) -> bool {
	let basename = spec.path.rsplit(|&c| c == b'/').next().unwrap_or(spec.path);
	basename == b"ovnfs"
		|| spec.env.get(b"PI_TOUCH_OVNFS").is_some_and(|command| {
			if command.contains(&b'/') {
				command == spec.path
			} else {
				command == basename
			}
		})
}

/// One running external under a touch channel; the last one under it to
/// drop reports what its writers changed.
pub(super) struct TouchLog {
	/// The channel's path.
	sock:   PathBuf,
	active: Arc<TouchActive>,
}

impl TouchLog {
	/// A log reporting to `fs` for `spec`, counted in `active`, when its
	/// environment names a touch channel (`PI_TOUCH_SOCK`) and its server is
	/// or gets bound; `None` otherwise. The environment to launch it with
	/// instead of `spec.env` comes along when `spec.cwd` lies outside every
	/// [`ROOTS`] entry.
	pub(super) fn start(
		spec: &SpawnSpec<'_>,
		fs: omp_vfs::Fs,
		active: &Arc<TouchActive>,
	) -> Option<(Self, Option<EnvView>)> {
		let sock = spec.env.get(SOCK).filter(|sock| !sock.is_empty())?;
		let sock = Path::new(sock.to_os_str().ok()?);
		if !active.enter_socket(sock, || fs.change_collector()) {
			return None;
		}
		let env = spec
			.env
			.get(ROOTS)
			.filter(|roots| {
				!roots.is_empty()
					&& !roots
						.split(|&byte| byte == SEPARATOR)
						.any(|root| within(spec.cwd, root))
			})
			.map(|_| untracked(spec.env));
		Some((Self { sock: sock.to_owned(), active: Arc::clone(active) }, env))
	}

	/// The collector installed for this socket, also used by Linux syscall
	/// tracking.
	pub(super) fn collector(&self) -> omp_vfs::ChangeCollector {
		self.active.sockets.lock()[&self.sock].collector.clone()
	}

	/// `child`, reporting this log once it exits.
	pub(super) fn watch(self, child: Box<dyn ExtProc>) -> Box<dyn ExtProc> {
		Box::new(Logged { child, log: Some(self) })
	}
}

impl Drop for TouchLog {
	fn drop(&mut self) {
		// `leave_socket` releases the lock before the report reads the files.
		match self.active.leave_socket(&self.sock) {
			Some(Idle::Open(collector)) => collector.flush(),
			Some(Idle::Retired(server)) => server.close(),
			None => {},
		}
	}
}

/// Whether `path` is `root` or lies below it; separators ending `root` do not
/// count, and an empty entry names no root.
fn within(path: &[u8], root: &[u8]) -> bool {
	if root.is_empty() {
		return false;
	}
	let end = root
		.iter()
		.rposition(|&byte| !is_separator(byte))
		.map_or(0, |last| last + 1);
	path
		.strip_prefix(&root[..end])
		.is_some_and(|rest| rest.first().is_none_or(|&byte| is_separator(byte)))
}

/// A path component separator.
const fn is_separator(byte: u8) -> bool {
	byte == b'/' || (cfg!(windows) && byte == b'\\')
}

/// `env` without [`ROOTS`] and [`SKIP`], for an external working outside the
/// run's repository.
fn untracked(env: &EnvView) -> EnvView {
	EnvView::new(
		env.iter()
			.filter(|&(name, _)| name != ROOTS && name != SKIP)
			.map(|(name, value)| (name.to_owned(), value.to_owned()))
			.collect(),
	)
}

/// An external whose touch channel is released once it exits, or once the
/// engine lets go of it.
struct Logged {
	child: Box<dyn ExtProc>,
	/// Dropping it releases it.
	log:   Option<TouchLog>,
}

impl ExtProc for Logged {
	fn pid(&self) -> u32 {
		self.child.pid()
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		let status = std::task::ready!(self.child.poll_wait(cx));
		self.log = None;
		Poll::Ready(status)
	}

	fn poll_event(&mut self, cx: &mut Context<'_>) -> Poll<ProcEvent> {
		let event = std::task::ready!(self.child.poll_event(cx));
		if matches!(event, ProcEvent::Exited(_)) {
			self.log = None;
		}
		Poll::Ready(event)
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

#[cfg(test)]
mod tests {
	use bstr::{BStr, BString};

	use super::*;
	use crate::bash::{CmdTag, JobId, Lineage, PgroupSpec, RunId, SigSet, StdioSpec, Vpid};

	fn env(pairs: &[(&str, &str)]) -> EnvView {
		EnvView::new(
			pairs
				.iter()
				.map(|&(name, value)| (BString::from(name), BString::from(value)))
				.collect(),
		)
	}

	/// A launch of nothing in particular from `cwd` with `env`.
	fn spec<'a>(env: &'a EnvView, cwd: &'a str) -> SpawnSpec<'a> {
		SpawnSpec {
			path: BStr::new("/bin/true"),
			argv: &[],
			env,
			cwd: BStr::new(cwd),
			stdio: [StdioSpec::Null, StdioSpec::Null, StdioSpec::Null],
			extra_fds: Vec::new(),
			pgroup: PgroupSpec::New(JobId(1)),
			tag: CmdTag { run: RunId(1), vpid: Vpid(Vpid::BASE), seq: 1 },
			vpid: Vpid(Vpid::BASE),
			umask: 0o022,
			sigmask_ign: SigSet::EMPTY,
			rlimits: &[],
			lineage: Lineage::default(),
			redirs: None,
			ctty: None,
		}
	}

	/// A fresh touch channel path: a socket under `scratch`, or a named pipe
	/// on Windows.
	fn channel(scratch: &tempfile::TempDir, name: &str) -> String {
		#[cfg(windows)]
		{
			let _ = scratch;
			format!(r"\\.\pipe\omp-ts-test-{}-{name}", std::process::id())
		}
		#[cfg(not(windows))]
		{
			scratch
				.path()
				.join(format!("{name}.sock"))
				.to_str()
				.expect("UTF-8 path")
				.to_owned()
		}
	}

	/// A filesystem with a change sink, so a touch channel binds.
	fn sinking() -> omp_vfs::Fs {
		omp_vfs::Fs::native().with_change_sink(Arc::new(Heard::default()))
	}

	fn roots(entries: &[&str]) -> String {
		entries.join(char::from(SEPARATOR).to_string().as_str())
	}

	fn start(
		command: &EnvView,
		cwd: &str,
		active: &Arc<TouchActive>,
	) -> Option<(TouchLog, Option<EnvView>)> {
		TouchLog::start(&spec(command, cwd), sinking(), active)
	}

	/// A run that records nothing must not pay for touch channels.
	#[test]
	fn starts_nothing_without_a_channel() {
		let active: Arc<TouchActive> = Arc::default();
		for command in [env(&[("HOME", "/home/me")]), env(&[("PI_TOUCH_SOCK", "")])] {
			assert!(start(&command, "/repo", &active).is_none());
		}
		assert!(active.sockets.lock().is_empty());
	}

	/// Without a change sink the external runs untracked: no channel binds.
	#[test]
	fn starts_nothing_without_a_sink() {
		let scratch = tempfile::tempdir().expect("scratch directory");
		let sock = channel(&scratch, "nosink");
		let command = env(&[("PI_TOUCH_SOCK", &sock)]);
		let active: Arc<TouchActive> = Arc::default();
		assert!(TouchLog::start(&spec(&command, "/repo"), omp_vfs::Fs::native(), &active).is_none());
		assert!(active.sockets.lock().is_empty());
	}

	/// Inside the run's repository the command's environment launches as is.
	#[test]
	fn keeps_the_environment_inside_the_roots() {
		let scratch = tempfile::tempdir().expect("scratch directory");
		let sock = channel(&scratch, "inside");
		let command =
			env(&[("PI_TOUCH_SOCK", &sock), ("PI_TOUCH_ROOTS", &roots(&["/private/repo", "/repo/"]))]);
		let active = Arc::default();
		for cwd in ["/repo", "/repo/src", "/private/repo/a/b"] {
			let (touch, launch) = start(&command, cwd, &active).expect(cwd);
			assert!(launch.is_none(), "{cwd}");
			assert_eq!(touch.sock, Path::new(&sock));
		}
	}

	/// A command that `cd`s into another repository must report what it
	/// changes there instead of having every write skipped as outside the
	/// roots.
	#[test]
	fn drops_the_roots_outside_them() {
		let scratch = tempfile::tempdir().expect("scratch directory");
		let sock = channel(&scratch, "outside");
		let command = env(&[
			("PI_TOUCH_SOCK", &sock),
			("PI_TOUCH_ROOTS", "/repo"),
			("PI_TOUCH_SKIP", "target"),
			("HOME", "/home/me"),
		]);
		let (_touch, launch) =
			start(&command, "/elsewhere", &Arc::default()).expect("a touch channel");
		let launch = launch.expect("an environment without the roots");
		assert_eq!(launch.get(b"PI_TOUCH_ROOTS"), None);
		assert_eq!(launch.get(b"PI_TOUCH_SKIP"), None);
		assert_eq!(launch.get(b"PI_TOUCH_SOCK"), Some(BStr::new(&sock)));
		assert_eq!(launch.get(b"HOME"), Some(BStr::new("/home/me")));
	}

	/// A sibling sharing the root's name as a prefix is another directory.
	#[test]
	fn a_shared_prefix_is_outside_the_root() {
		let scratch = tempfile::tempdir().expect("scratch directory");
		let sock = channel(&scratch, "prefix");
		let command = env(&[("PI_TOUCH_SOCK", &sock), ("PI_TOUCH_ROOTS", "/repo")]);
		let (_touch, launch) = start(&command, "/repo2", &Arc::default()).expect("a touch channel");
		assert!(launch.is_some());
	}

	/// Records every change it hears of.
	type RecordedChange = (PathBuf, Option<Vec<u8>>, Option<Vec<u8>>);

	#[derive(Default)]
	struct Heard(Mutex<Vec<RecordedChange>>);

	impl omp_vfs::ChangeSink for Heard {
		fn wants(&self, _: &Path) -> bool {
			true
		}

		fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
			self.0.lock().push((path, before, after));
		}
	}

	/// A run binds its socket once, on its first launch, and reports what
	/// each command's writers changed before the next command runs; the
	/// socket goes once the host retires it and no external runs under it.
	#[test]
	fn serves_a_socket_across_the_run() {
		use std::io::{Read, Write};

		let scratch = tempfile::tempdir().expect("scratch directory");
		let file = scratch.path().join("notes.md");
		std::fs::write(&file, "one\n").expect("write");
		let sock = PathBuf::from(channel(&scratch, "t"));
		let heard = Arc::new(Heard::default());
		let fs = omp_vfs::Fs::native().with_change_sink(heard.clone());
		let command = env(&[("PI_TOUCH_SOCK", sock.to_str().expect("UTF-8 path"))]);
		let active: Arc<TouchActive> = Arc::default();
		let launch = || {
			let (touch, launch) =
				TouchLog::start(&spec(&command, "/repo"), fs.clone(), &active).expect("a touch socket");
			assert!(launch.is_none());
			touch
		};
		#[cfg(unix)]
		let connect = || std::os::unix::net::UnixStream::connect(&sock).expect("connect");
		#[cfg(windows)]
		let connect = || {
			std::fs::OpenOptions::new()
				.read(true)
				.write(true)
				.open(&sock)
				.expect("connect")
		};
		fn send(stream: &mut (impl Read + Write), file: &Path) {
			stream
				.write_all(file.to_str().expect("UTF-8 path").as_bytes())
				.and_then(|()| stream.write_all(b"\0"))
				.expect("send");
			let mut ack = [0u8];
			stream.read_exact(&mut ack).expect("ack");
			assert_eq!(ack, [1]);
		}
		let take = || std::mem::take(&mut *heard.0.lock());
		let change = |before: &str, after: &str| {
			vec![(file.clone(), Some(before.as_bytes().to_vec()), Some(after.as_bytes().to_vec()))]
		};

		#[cfg(unix)]
		assert!(!sock.exists());
		let first = launch();
		#[cfg(unix)]
		assert!(sock.exists(), "not bound on the first launch");
		let mut stream = connect();
		send(&mut stream, &file);
		std::fs::write(&file, "two\n").expect("write");
		drop(first);
		assert_eq!(take(), change("one\n", "two\n"));
		#[cfg(unix)]
		assert!(sock.exists(), "unbound before the run's next command");

		let second = launch();
		send(&mut stream, &file);
		std::fs::write(&file, "three\n").expect("write");
		active.close_sockets();
		#[cfg(unix)]
		assert!(sock.exists(), "unbound under a running external");
		drop(second);
		assert_eq!(take(), change("two\n", "three\n"));
		#[cfg(unix)]
		assert!(!sock.exists(), "bound after the last external of a retired socket");
		assert!(active.sockets.lock().is_empty());
	}
}
