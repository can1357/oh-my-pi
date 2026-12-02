//! Touch routes: what a launched program or a daemon acting for it changes.
//!
//! The filesystem reports what the shell's own builtins and redirections
//! change ([`omp_vfs::Fs::begin_changes`]); launched programs report writes
//! through the daemon under the run's route ([`ID`]). The host registers the
//! route's collector on first launch, and Linux syscall tracking uses the
//! same collector. When the last external exits the host flushes the changes,
//! so a pipeline never reports mid-write. The route stays registered for later
//! commands until the host retires it and any running externals exit.
//!
//! [`ROOTS`] confines the writers to the run's repository and [`SKIP`] names
//! directories in it they ignore. An external starting outside every root
//! launches without either, so its writers track the repository it works in.

use std::{
	collections::HashMap,
	io,
	sync::Arc,
	task::{Context, Poll},
};

use bstr::ByteSlice;
use omp_vfs::{ChangeCollector, TouchRoute};
use parking_lot::Mutex;

use crate::bash::{EnvView, ExitStatus, ExtProc, ProcEvent, ProcUsage, Signal, SpawnSpec};

/// The run's daemon-assigned route id.
const ID: &[u8] = b"PI_TOUCH_ID";
/// The run's repository roots; writers ignore paths outside all of them.
const ROOTS: &[u8] = b"PI_TOUCH_ROOTS";
/// Directory names under the roots writers ignore.
const SKIP: &[u8] = b"PI_TOUCH_SKIP";
/// The separator of [`ROOTS`] and [`SKIP`] entries.
const SEPARATOR: u8 = if cfg!(windows) { b';' } else { b':' };

/// Routes and their running externals, shared by a host's spawns.
#[derive(Default)]
pub(super) struct TouchActive {
	routes: Mutex<HashMap<Arc<str>, RouteSlot>>,
}

struct RouteSlot {
	route:     TouchRoute,
	collector: ChangeCollector,
	count:     usize,
	closing:   bool,
}

/// A route no external runs under anymore.
enum Idle {
	/// Still registered for the run's later commands; flush it now.
	Open(ChangeCollector),
	/// Dropping the guard unregisters and flushes the route.
	Retired(RouteSlot),
}

impl TouchActive {
	/// Counts an external under `id`, registering a collector on first use
	/// and retiring older routes.
	fn enter_route(
		&self,
		id: &str,
		collector: impl FnOnce() -> Option<ChangeCollector>,
	) -> Option<Arc<str>> {
		let (id, retired) = {
			let mut routes = self.routes.lock();
			if let Some(slot) = routes.get_mut(id) {
				slot.count += 1;
				return Some(slot.route.id());
			}
			let collector = collector()?;
			let id: Arc<str> = id.into();
			let route = TouchRoute::register(Arc::clone(&id), collector.clone()).ok()?;
			let retired = retire(&mut routes);
			routes.insert(Arc::clone(&id), RouteSlot { route, collector, count: 1, closing: false });
			(id, retired)
		};
		// Dropping guards waits for in-flight reports and reads the files.
		drop(retired);
		Some(id)
	}

	/// One external under `id` exited; returns the route's disposition if it
	/// was the last.
	fn leave_route(&self, id: &str) -> Option<Idle> {
		let mut routes = self.routes.lock();
		let slot = routes.get_mut(id)?;
		slot.count -= 1;
		if slot.count > 0 {
			return None;
		}
		if !slot.closing {
			return Some(Idle::Open(slot.collector.clone()));
		}
		routes.remove(id).map(Idle::Retired)
	}

	/// Retires every touch route, unregistering idle ones now and the others
	/// when their last external exits.
	pub(super) fn close_routes(&self) {
		let retired = retire(&mut self.routes.lock());
		drop(retired);
	}
}

fn retire(routes: &mut HashMap<Arc<str>, RouteSlot>) -> Vec<RouteSlot> {
	routes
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

/// The last external under a route to drop reports what its writers changed.
pub(super) struct TouchLog {
	id:     Arc<str>,
	active: Arc<TouchActive>,
}

impl TouchLog {
	/// Tracks `spec` when its touch route (`PI_TOUCH_ID`) has a collector
	/// or `fs` can supply one. Returns a replacement environment when
	/// `spec.cwd` lies outside every [`ROOTS`] entry.
	pub(super) fn start(
		spec: &SpawnSpec<'_>,
		fs: omp_vfs::Fs,
		active: &Arc<TouchActive>,
	) -> Option<(Self, Option<EnvView>)> {
		let id = spec
			.env
			.get(ID)
			.filter(|id| !id.is_empty())?
			.to_str()
			.ok()?;
		let id = active.enter_route(id, || fs.change_collector())?;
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
		Some((Self { id, active: Arc::clone(active) }, env))
	}

	/// The route's collector, also used by Linux syscall tracking.
	pub(super) fn collector(&self) -> ChangeCollector {
		self.active.routes.lock()[&self.id].collector.clone()
	}

	/// `child`, reporting this log once it exits.
	pub(super) fn watch(self, child: Box<dyn ExtProc>) -> Box<dyn ExtProc> {
		Box::new(Logged { child, log: Some(self) })
	}
}

impl Drop for TouchLog {
	fn drop(&mut self) {
		// `leave_route` releases the lock before the report reads the files.
		match self.active.leave_route(&self.id) {
			Some(Idle::Open(collector)) => collector.flush(),
			Some(Idle::Retired(slot)) => drop(slot),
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

/// An external whose touch route is released once it exits, or once the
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
	use std::path::{Path, PathBuf};

	use bstr::{BStr, BString};
	use omp_vfs::{TouchBefore, report_touch};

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

	/// A filesystem with a change sink, so a touch route registers.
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

	#[test]
	fn socket_without_a_route_does_not_track_externals() {
		let active = Arc::default();
		let command = env(&[("PI_TOUCH_SOCK", "daemon-endpoint")]);
		assert!(start(&command, "/repo", &active).is_none());
	}

	#[test]
	fn keeps_the_environment_inside_the_roots() {
		let id = "shell-test-inside";
		let command =
			env(&[("PI_TOUCH_ID", id), ("PI_TOUCH_ROOTS", &roots(&["/private/repo", "/repo/"]))]);
		let active = Arc::default();
		for cwd in ["/repo", "/repo/src", "/private/repo/a/b"] {
			let (_, launch) = start(&command, cwd, &active).expect(cwd);
			assert!(launch.is_none(), "{cwd}");
		}
	}

	#[test]
	fn drops_the_roots_outside_them() {
		let id = "shell-test-outside";
		let command = env(&[
			("PI_TOUCH_SOCK", "daemon-endpoint"),
			("PI_TOUCH_ID", id),
			("PI_TOUCH_ROOTS", "/repo"),
			("PI_TOUCH_SKIP", "target"),
		]);
		let active = Arc::default();
		for outside in ["/elsewhere", "/repo2"] {
			let (_touch, launch) = start(&command, outside, &active).expect("a touch route");
			let launch = launch.expect("an environment without the roots");
			assert_eq!(launch.get(b"PI_TOUCH_ROOTS"), None);
			assert_eq!(launch.get(b"PI_TOUCH_SKIP"), None);
			assert_eq!(launch.get(b"PI_TOUCH_ID"), Some(BStr::new(id)));
			assert_eq!(launch.get(b"PI_TOUCH_SOCK"), Some(BStr::new("daemon-endpoint")));
		}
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

	/// A run shares its collector with the syscall tracer, reports a pipeline
	/// only once all stages exit, and retires the route after the last external.
	#[test]
	fn shares_a_touch_route_across_pipeline_stages() {
		let scratch = tempfile::tempdir().expect("scratch directory");
		let file = scratch.path().join("notes.md");
		std::fs::write(&file, "one\n").expect("write");
		let id = "shell-test-pipeline";
		let heard = Arc::new(Heard::default());
		let fs = omp_vfs::Fs::native().with_change_sink(heard.clone());
		let command = env(&[("PI_TOUCH_ID", id)]);
		let active: Arc<TouchActive> = Arc::default();
		let launch = || {
			TouchLog::start(&spec(&command, "/repo"), fs.clone(), &active)
				.expect("a touch route")
				.0
		};
		let send = |before| report_touch(id, &file, before);
		let take = || std::mem::take(&mut *heard.0.lock());
		let change = |before: &str, after: &str| {
			vec![(file.clone(), Some(before.as_bytes().to_vec()), Some(after.as_bytes().to_vec()))]
		};

		assert!(!send(TouchBefore::Disk));
		let first = launch();
		let second = launch();
		assert!(send(TouchBefore::Disk));
		std::fs::write(&file, "two\n").expect("write");
		drop(first);
		assert!(take().is_empty());
		second.collector().touch(&file);
		std::fs::write(&file, "three\n").expect("write");
		drop(second);
		assert_eq!(take(), change("one\n", "three\n"));

		let next = launch();
		assert!(send(TouchBefore::Disk));
		std::fs::write(&file, "four\n").expect("write");
		active.close_routes();
		assert!(send(TouchBefore::Disk));
		drop(next);
		assert_eq!(take(), change("three\n", "four\n"));
		assert!(!send(TouchBefore::Disk));
	}
}
