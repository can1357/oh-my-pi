//! Touch routes: what a launched program or a daemon acting for it changes.
//!
//! The filesystem reports what the shell's own builtins and redirections
//! change ([`omp_vfs::Fs::begin_changes`]); launched programs report writes
//! through the daemon under the run's route ([`ID`]). The host registers the
//! route's collector on first launch, and Linux syscall tracking uses the
//! same collector. When the last external exits the host flushes the changes,
//! so a pipeline never reports mid-write. The route stays registered for later
//! commands until the host retires it and any running externals exit.

use std::{
	collections::HashMap,
	io,
	sync::Arc,
	task::{Context, Poll},
};

use bstr::{BStr, ByteSlice};
use omp_vfs::{ChangeCollector, TouchRoute};
use parking_lot::Mutex;

use crate::bash::{EnvView, ExitStatus, ExtProc, ProcEvent, ProcUsage, Signal, SpawnSpec};

/// The run's daemon-assigned route id.
const ID: &[u8] = b"PI_TOUCH_ID";

/// The directory of the hook that reports what a launched Python, Node or Bun
/// writes.
const HOOK: &[u8] = b"PI_TOUCH_HOOK";

/// The environment to launch with instead of `env` when the run names a
/// [`HOOK`]: `env` with the hook added to its `PYTHONPATH`, `NODE_OPTIONS` and
/// `BUN_OPTIONS`. The shell's own variables never hold the hook, so what a
/// command sets there stays and the hook loads all the same.
///
/// `touchHookEnv` (`src/eval/touch-hook/env.ts`) does this for the eval
/// kernels; keep them in step.
pub(super) fn hooked_env(env: &EnvView) -> Option<EnvView> {
	let hook = env.get(HOOK).filter(|hook| !hook.is_empty())?;
	let preload = hook.to_path().ok()?.join("_omp_preload.cjs");
	let preload = preload.to_str()?;
	let node = format!("--require {}", serde_json::to_string(preload).ok()?);
	let bun = format!("--preload={preload}");
	let own = |name: &str| env.get(name.as_bytes()).filter(|value| !value.is_empty());
	let mut pairs = env
		.iter()
		.map(|(name, value)| (name.to_owned(), value.to_owned()))
		.collect::<Vec<_>>();
	let mut set = |name: &str, separator: &str, parts: [Option<&BStr>; 2]| {
		pairs.push((name.into(), bstr::join(separator, parts.into_iter().flatten()).into()));
	};
	let path_separator = if cfg!(windows) { ";" } else { ":" };
	set("PYTHONPATH", path_separator, [Some(hook), own("PYTHONPATH")]);
	set("NODE_OPTIONS", " ", [own("NODE_OPTIONS"), Some(node.as_str().into())]);
	// `BUN_OPTIONS` cannot quote a path.
	if !preload.contains(char::is_whitespace) {
		set("BUN_OPTIONS", " ", [own("BUN_OPTIONS"), Some(bun.as_str().into())]);
	}
	Some(EnvView::new(pairs))
}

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
	/// Tracks this launch when its touch route (`PI_TOUCH_ID`) has a collector
	/// or `fs` can supply one.
	pub(super) fn start(env: &EnvView, fs: omp_vfs::Fs, active: &Arc<TouchActive>) -> Option<Self> {
		let id = env.get(ID).filter(|id| !id.is_empty())?.to_str().ok()?;
		let id = active.enter_route(id, || fs.change_collector())?;
		Some(Self { id, active: Arc::clone(active) })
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

	use bstr::BString;
	use omp_vfs::report_touch;

	use super::*;

	fn env(pairs: &[(&str, &str)]) -> EnvView {
		EnvView::new(
			pairs
				.iter()
				.map(|&(name, value)| (BString::from(name), BString::from(value)))
				.collect(),
		)
	}

	#[test]
	fn socket_without_a_route_does_not_track_externals() {
		let active = Arc::default();
		let command = env(&[("PI_TOUCH_SOCK", "daemon-endpoint")]);
		let fs = omp_vfs::Fs::native().with_change_sink(Arc::new(Heard::default()));
		assert!(TouchLog::start(&command, fs, &active).is_none());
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
		let file = omp_vfs::change_path(&scratch.path().join("notes.md"));
		std::fs::write(&file, "one\n").expect("write");
		let id = "shell-test-pipeline";
		let heard = Arc::new(Heard::default());
		let fs = omp_vfs::Fs::native().with_change_sink(heard.clone());
		let command = env(&[("PI_TOUCH_ID", id)]);
		let active: Arc<TouchActive> = Arc::default();
		let launch = || TouchLog::start(&command, fs.clone(), &active).expect("a touch route");
		let send = || report_touch(id, &file);
		let take = || std::mem::take(&mut *heard.0.lock());
		let change = |before: &str, after: &str| {
			vec![(file.clone(), Some(before.as_bytes().to_vec()), Some(after.as_bytes().to_vec()))]
		};

		assert!(!send());
		let first = launch();
		let second = launch();
		assert!(send());
		std::fs::write(&file, "two\n").expect("write");
		drop(first);
		assert!(take().is_empty());
		second.collector().touch(&file);
		std::fs::write(&file, "three\n").expect("write");
		drop(second);
		assert_eq!(take(), change("one\n", "three\n"));

		let next = launch();
		assert!(send());
		std::fs::write(&file, "four\n").expect("write");
		active.close_routes();
		assert!(send());
		drop(next);
		assert_eq!(take(), change("three\n", "four\n"));
		assert!(!send());
	}
}
