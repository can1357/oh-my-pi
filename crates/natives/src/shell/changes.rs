//! Forwarding the files a shell run changed, and the kind of work it did, to
//! the host.
//!
//! [`FileChangeSink`] is the [`ChangeSink`] behind
//! `ShellFilesystem.onFileChange` and `ShellFilesystem.onAccess`. For
//! `onAccess` it keeps the most consequential [`FileAccess`] reported so far
//! and calls the host only when a new one exceeds it, so a run costs at most
//! three calls however many files it touches. Change tracking covers small
//! host text files inside Git worktrees, respecting destination ignore
//! rules and privacy boundaries, and skips files changed exactly as HEAD's
//! latest move changed them (Git's own checkouts) or deleted as their linked
//! worktree's HEAD recorded them (`git worktree remove`). [`TouchSession`]
//! applies the same policy.

use std::{
	collections::{HashMap, hash_map::Entry},
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicU8, AtomicU64, Ordering},
	},
};

use ignore::gitignore::{Gitignore, GitignoreBuilder, gitconfig_excludes_path};
use napi::{bindgen_prelude::Buffer, threadsafe_function::ThreadsafeFunctionCallMode};
use napi_derive::napi;
use omp_vcs::git::GitRepo;
use omp_vfs::{ChangeCollector, ChangeSink, FileAccess, Fs, TouchRoute};
use parking_lot::Mutex;

use super::{
	change_privacy::{FileChangePrivacy, Privacy},
	vfs::{ShellAccess, ShellAccessHandler, ShellFileChange, ShellFileChangeHandler},
};
use crate::task;

/// Bytes of file content one sink reports. Changes past it go unreported, so
/// a script rewriting files in a loop stops paying for the comparison.
const MAX_REPORTED_BYTES: u64 = 64 << 20;

/// Bound directory policy independently of snapshots: a run can visit any
/// number of ignored folders without ever capturing a file.
const MAX_RULE_CACHE: usize = 1024;

/// One directory map per run. Keys are resolved destinations, never logical
/// symlink spellings. A miss probes each new directory's *own* marker before
/// inheriting even a negative or ignored ancestor.
#[derive(Default)]
struct Tracked {
	dirs:         HashMap<PathBuf, Directory>,
	/// Linked worktrees found this run, by checkout root, as first seen.
	/// Never evicted: their deletion is judged after Git removed them.
	linked:       HashMap<PathBuf, Linked>,
	/// Check an observed pre-write to a rule file at the next snapshot, not
	/// every rule file on every touch. `changed` also handles overlapping
	/// writes.
	touched_rule: Option<TouchedRule>,
}

/// A linked worktree's HEAD before the run could remove it: `git worktree
/// remove` takes its admin directory, HEAD and reflog with it, leaving only
/// the shared objects to say what its files held.
struct Linked {
	/// The worktree's admin directory, `<common>/worktrees/<name>`.
	git_dir:    PathBuf,
	common_dir: PathBuf,
	/// The commit HEAD named.
	head:       String,
}

impl Linked {
	/// The linked worktree rooted at `root`; `None` for a primary checkout, a
	/// submodule or an unborn HEAD.
	fn at(root: &Path) -> Option<Self> {
		let repo = GitRepo::discover(root).ok()??;
		if !repo.is_linked_worktree() {
			return None;
		}
		let head = repo.head_sha().ok()??;
		let info = repo.info();
		Some(Self { git_dir: info.git_dir.clone(), common_dir: info.common_dir.clone(), head })
	}
}

struct TouchedRule {
	file:  PathBuf,
	stamp: Option<(std::time::SystemTime, u64)>,
}

#[derive(Clone, Default)]
enum Directory {
	#[default]
	Outside,
	Worktree {
		rules:   Arc<Rules>,
		ignored: bool,
	},
}

/// Only directories with patterns add a layer. Siblings and descendants
/// share the compiled matchers; the bottom layer is rooted at the checkout.
struct Rules {
	matcher: Gitignore,
	parent:  Option<Arc<Self>>,
}

impl Rules {
	fn ignores(&self, path: &Path, is_dir: bool) -> bool {
		let mut layer = Some(self);
		while let Some(rules) = layer {
			if !rules.matcher.is_empty() {
				let matched = rules.matcher.matched(path, is_dir);
				if !matched.is_none() {
					return matched.is_ignore();
				}
			}
			layer = rules.parent.as_deref();
		}
		false
	}

	fn with_local(self: Arc<Self>, dir: &Path) -> Arc<Self> {
		let file = dir.join(".gitignore");
		if std::fs::symlink_metadata(&file).is_ok_and(|meta| meta.is_file()) {
			let matcher = Gitignore::new(file).0;
			if !matcher.is_empty() {
				return Arc::new(Self { matcher, parent: Some(self) });
			}
		}
		self
	}
}

impl Directory {
	fn root(dir: &Path, common: &Path) -> Self {
		let mut builder = GitignoreBuilder::new(dir);
		if let Some(global) = gitconfig_excludes_path() {
			builder.add(global);
		}
		builder.add(common.join("info/exclude"));
		let matcher = builder.build().unwrap_or_else(|_| Gitignore::empty());
		Self::Worktree {
			rules:   Arc::new(Rules { matcher, parent: None }).with_local(dir),
			ignored: false,
		}
	}

	fn descend(self, dir: &Path) -> Self {
		match self {
			Self::Worktree { rules, ignored: false } if rules.ignores(dir, true) => {
				Self::Worktree { rules, ignored: true }
			},
			Self::Worktree { rules, ignored: false } => {
				Self::Worktree { rules: rules.with_local(dir), ignored: false }
			},
			// A nested .gitignore cannot re-include an excluded parent.
			other => other,
		}
	}

	fn holds(&self, path: &Path, is_dir: bool) -> bool {
		matches!(self, Self::Worktree { rules, ignored: false } if is_dir || !rules.ignores(path, false))
	}
}

fn rule_stamp(path: &Path) -> Option<(std::time::SystemTime, u64)> {
	let meta = std::fs::symlink_metadata(path).ok()?;
	Some((meta.modified().ok()?, meta.len()))
}

impl Tracked {
	fn invalidate_rules(&mut self, file: &Path) {
		// After a directory removal, retain its pre-removal policy for
		// reporting the deleted files, including its worktree membership.
		if let Some(dir) = file.parent()
			&& dir.is_dir()
		{
			self.dirs.retain(|p, _| !p.starts_with(dir));
		}
	}

	fn cache(&mut self, dir: &Path, state: &Directory) {
		if self.dirs.len() == MAX_RULE_CACHE {
			self.dirs.clear();
		}
		self.dirs.insert(dir.to_owned(), state.clone());
	}

	fn discover(&mut self, dir: &Path) -> Option<Directory> {
		let mut missing = Vec::new();
		let mut state = Directory::Outside;
		for ancestor in dir.ancestors() {
			if let Some(known) = self.dirs.get(ancestor) {
				state = known.clone();
				break;
			}
			if let Some(common) = omp_vcs::git::worktree_common_dir_at(ancestor).ok()? {
				state = Directory::root(ancestor, &common);
				self.cache(ancestor, &state);
				// A primary checkout's common dir is its own `.git`; only a
				// linked worktree (or submodule) points elsewhere.
				if common != ancestor.join(".git")
					&& !self.linked.contains_key(ancestor)
					&& let Some(linked) = Linked::at(ancestor)
				{
					self.linked.insert(ancestor.to_owned(), linked);
				}
				break;
			}
			missing.push(ancestor);
		}
		for child in missing.into_iter().rev() {
			state = state.descend(child);
			self.cache(child, &state);
		}
		Some(state)
	}

	/// `None` is an inconclusive probe, never a cacheable refusal.
	fn eligibility(&mut self, path: &Path, is_dir: bool) -> Option<bool> {
		let dir = if is_dir { path } else { path.parent()? };
		if let Some(state) = self.dirs.get(dir) {
			return Some(state.holds(path, is_dir));
		}
		self.discover(dir).map(|state| state.holds(path, is_dir))
	}

	fn holds(&mut self, path: &Path, is_dir: bool) -> bool {
		if let Some(rule) = self.touched_rule.take()
			&& rule_stamp(&rule.file) != rule.stamp
		{
			self.invalidate_rules(&rule.file);
		}
		let eligible = self.eligibility(path, is_dir) == Some(true);
		if !is_dir
			&& path.file_name().is_some_and(|name| name == ".gitignore")
			&& path.parent().is_some_and(|dir| {
				matches!(self.dirs.get(dir), Some(Directory::Worktree { ignored: false, .. }))
			}) {
			self.touched_rule = Some(TouchedRule { file: path.to_owned(), stamp: rule_stamp(path) });
		}
		eligible
	}
}

#[derive(Default)]
struct Policy {
	privacy: Privacy,
	tracked: Mutex<Tracked>,
	/// Repositories [`Policy::checked_out`] opened, by checkout root, and by
	/// common dir for removed linked worktrees.
	repos:   Mutex<HashMap<PathBuf, GitRepo>>,
}

impl Policy {
	fn resolve(&self, path: &Path) -> Option<PathBuf> {
		// change_path resolves the nearest existing parent. A `..` still
		// present in its missing suffix does not identify a real directory.
		self
			.privacy
			.resolve(path)
			.filter(|p| !p.components().any(|c| c == std::path::Component::ParentDir))
	}

	fn skip_touch_parent(&self, parent: &Path) -> bool {
		// The collector has admitted the file spelling through resolve()
		// and confirmed this immediate parent is itself canonical.
		self.tracked.lock().eligibility(parent, true) == Some(false)
	}

	/// Notes a change the collector found; whether to report it. An observed
	/// rule change invalidates its branch (including cached absences).
	/// Preserve the pre-removal policy for reporting deletions of a whole
	/// checkout. Unobserved topology changes are rechecked next run.
	fn changed(&self, path: &Path, before: Option<&[u8]>, after: Option<&[u8]>) -> bool {
		if path.file_name().is_some_and(|name| name == ".gitignore") {
			self.tracked.lock().invalidate_rules(path);
		}
		!self.checked_out(path, before, after)
	}

	/// Whether the change is exactly what HEAD's latest move (`worktree add`,
	/// clone, checkout, switch, reset, merge, pull) did to `path`, see
	/// [`GitRepo::checked_out`], or what `git worktree remove` deleted, see
	/// [`Policy::removed_with_worktree`]. A failed probe counts as an edit.
	fn checked_out(&self, path: &Path, before: Option<&[u8]>, after: Option<&[u8]>) -> bool {
		if let Some(removed) = self.removed_with_worktree(path, before, after) {
			return removed;
		}
		// A deletion may have taken the directory with it; discovery walks up.
		let Some(Ok(Some(found))) = path.parent().map(GitRepo::discover) else {
			return false;
		};
		let mut repos = self.repos.lock();
		let repo = repos.entry(found.root().to_owned()).or_insert(found);
		let Some(relative) = repo_relative(path, repo.root()) else {
			return false;
		};
		repo.checked_out(&relative, before, after).unwrap_or(false)
	}

	/// For `path` in a linked worktree this run saw whose admin directory is
	/// now gone (`git worktree remove`), whether it deleted content the
	/// worktree's HEAD recorded; `None` for any other path. Deleting a
	/// worktree Git still registers (`rm -rf`) stays an edit, as do files
	/// HEAD did not record, which Git deletes only with `--force`.
	fn removed_with_worktree(
		&self,
		path: &Path,
		before: Option<&[u8]>,
		after: Option<&[u8]>,
	) -> Option<bool> {
		let (common_dir, head, relative) = {
			let tracked = self.tracked.lock();
			let (root, linked) = path
				.ancestors()
				.skip(1)
				.find_map(|dir| tracked.linked.get_key_value(dir))?;
			if linked.git_dir.try_exists().unwrap_or(true) {
				return None;
			}
			(linked.common_dir.clone(), linked.head.clone(), repo_relative(path, root))
		};
		let (Some(data), None, Some(relative)) = (before, after, relative) else {
			return Some(false);
		};
		let mut repos = self.repos.lock();
		let repo = match repos.entry(common_dir) {
			Entry::Occupied(entry) => entry.into_mut(),
			Entry::Vacant(entry) => {
				let Ok(Some(repo)) = GitRepo::discover_with_git_dirs(entry.key()) else {
					return Some(false);
				};
				entry.insert(repo)
			},
		};
		Some(repo.records(&head, &relative, data).unwrap_or(false))
	}
}

/// `path` relative to checkout `root`, `/`-separated as Git spells it.
fn repo_relative(path: &Path, root: &Path) -> Option<String> {
	path
		.strip_prefix(root)
		.ok()
		.and_then(Path::to_str)
		.map(|p| p.replace(std::path::MAIN_SEPARATOR, "/"))
}

/// Sends eligible changes, and each escalation of the work done, to the host.
pub(super) struct FileChangeSink {
	handler:   Option<ShellFileChangeHandler>,
	on_access: Option<ShellAccessHandler>,
	/// The most consequential access reported: 0 for none, else
	/// [`access_rank`].
	access:    AtomicU8,
	policy:    Policy,
	/// Bytes of content sent so far, against [`MAX_REPORTED_BYTES`].
	reported:  AtomicU64,
}

impl FileChangeSink {
	pub(super) fn new(
		handler: Option<ShellFileChangeHandler>,
		on_access: Option<ShellAccessHandler>,
		privacy: Option<FileChangePrivacy>,
	) -> Self {
		Self {
			handler,
			on_access,
			access: AtomicU8::new(0),
			policy: Policy { privacy: privacy.unwrap_or_default().into(), ..Policy::default() },
			reported: AtomicU64::new(0),
		}
	}
}

/// `access`'s place in the escalation, from 1.
const fn access_rank(access: FileAccess) -> u8 {
	match access {
		FileAccess::Read => 1,
		FileAccess::Write => 2,
		FileAccess::Execute => 3,
	}
}

/// Whether `path` names a device, FIFO or socket: a stream (`/dev/null`, a
/// pipe), not a file whose content the work reads or writes. A path that
/// cannot be inspected (a URL, an entry about to be created) is a file.
fn is_stream(path: &Path) -> bool {
	std::fs::metadata(path).is_ok_and(|meta| !meta.is_file() && !meta.is_dir())
}

impl ChangeSink for FileChangeSink {
	fn resolve_path(&self, path: &Path) -> Option<PathBuf> {
		self.handler.as_ref()?;
		self.policy.resolve(path)
	}

	fn wants(&self, path: &Path) -> bool {
		self.handler.is_some()
			&& self.reported.load(Ordering::Relaxed) < MAX_REPORTED_BYTES
			&& self.policy.tracked.lock().holds(path, false)
	}

	fn wants_directory(&self, path: &Path) -> bool {
		self.handler.is_some()
			&& self.reported.load(Ordering::Relaxed) < MAX_REPORTED_BYTES
			&& self.policy.tracked.lock().holds(path, true)
	}

	fn public_subtrees(&self, path: &Path, visit: &mut dyn FnMut(&Path)) {
		if self.handler.is_some() {
			self.policy.privacy.public_subtrees(path, visit);
		}
	}

	fn skip_touch_parent(&self, parent: &Path) -> bool {
		self.handler.is_some() && self.policy.skip_touch_parent(parent)
	}

	fn accessed(&self, access: FileAccess, path: Option<&Path>) {
		let Some(on_access) = &self.on_access else {
			return;
		};
		let rank = access_rank(access);
		if self.access.load(Ordering::Relaxed) >= rank || path.is_some_and(is_stream) {
			return;
		}
		if self.access.fetch_max(rank, Ordering::Relaxed) >= rank {
			return;
		}
		let access = match access {
			FileAccess::Read => ShellAccess::Read,
			FileAccess::Write => ShellAccess::Write,
			FileAccess::Execute => ShellAccess::Execute,
		};
		// Dropped when the callback's queue is closing: nothing is listening.
		let _ = on_access.call(Ok(access), ThreadsafeFunctionCallMode::NonBlocking);
	}

	fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
		let Some(handler) = &self.handler else {
			return;
		};
		if !self
			.policy
			.changed(&path, before.as_deref(), after.as_deref())
		{
			return;
		}
		let bytes = before.as_ref().map_or(0, Vec::len) + after.as_ref().map_or(0, Vec::len);
		let Some(change) = file_change(path, before, after) else {
			return;
		};
		if self
			.reported
			.try_update(Ordering::Relaxed, Ordering::Relaxed, |sum| {
				let next = sum + bytes as u64;
				(next <= MAX_REPORTED_BYTES).then_some(next)
			})
			.is_err()
		{
			return;
		}
		// Dropped when the callback's queue is closing: nothing is listening.
		let _ = handler.call(Ok(change), ThreadsafeFunctionCallMode::NonBlocking);
	}
}

/// A change as the host receives it; `None` for a path that is not UTF-8.
fn file_change(
	path: PathBuf,
	before: Option<Vec<u8>>,
	after: Option<Vec<u8>>,
) -> Option<ShellFileChange> {
	let path = path.into_os_string().into_string().ok()?;
	Some(ShellFileChange { path, before: before.map(Buffer::from), after: after.map(Buffer::from) })
}

/// Collects eligible host text changes for [`TouchSession`].
struct Collected {
	policy:  Arc<Policy>,
	changes: Mutex<Vec<ShellFileChange>>,
}

impl ChangeSink for Collected {
	fn resolve_path(&self, path: &Path) -> Option<PathBuf> {
		self.policy.resolve(path)
	}

	fn wants(&self, path: &Path) -> bool {
		self.policy.tracked.lock().holds(path, false)
	}

	fn wants_directory(&self, path: &Path) -> bool {
		self.policy.tracked.lock().holds(path, true)
	}

	fn public_subtrees(&self, path: &Path, visit: &mut dyn FnMut(&Path)) {
		self.policy.privacy.public_subtrees(path, visit);
	}

	fn skip_touch_parent(&self, parent: &Path) -> bool {
		self.policy.skip_touch_parent(parent)
	}

	fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
		if self
			.policy
			.changed(&path, before.as_deref(), after.as_deref())
		{
			self.changes.lock().extend(file_change(path, before, after));
		}
	}
}

/// Tracks pre-write touches and committed splices for an eval cell. `flush()`
/// (a mid-cell sync) or `close()` (the cell's end) returns eligible changes,
/// as `ShellFilesystem.onFileChange` reports a command's changes. Only small
/// non-ignored host text files inside a destination Git worktree qualify;
/// new and unindexed files are eligible.
#[napi]
pub struct TouchSession {
	/// `None` once closed.
	route:     Mutex<Option<TouchRoute>>,
	collector: ChangeCollector,
	sink:      Arc<Collected>,
}

#[napi]
impl TouchSession {
	/// Registers the eval collector for a daemon-assigned touch route.
	#[napi(factory)]
	pub fn open(id: String, privacy: Option<FileChangePrivacy>) -> napi::Result<Self> {
		let session = Self::local(privacy)?;
		let route = TouchRoute::register(id.into(), session.collector.clone()).map_err(|err| {
			napi::Error::from_reason(format!("Failed to register touch route: {err}"))
		})?;
		*session.route.lock() = Some(route);
		Ok(session)
	}

	/// Snapshot a path before a host-side write, without registering a route.
	#[napi(ts_return_type = "Promise<TouchSession>")]
	#[allow(clippy::use_self, reason = "napi's generated wrapper needs the class name")]
	pub fn snapshot(
		path: String,
		privacy: Option<FileChangePrivacy>,
	) -> task::Promise<TouchSession> {
		task::blocking("shell.touch_session.snapshot", (), move |_| {
			let session = Self::local(privacy)?;
			session.collector.touch(Path::new(&path));
			Ok(session)
		})
	}

	/// Snapshot one write independently, sharing this cell's destination
	/// worktree and privacy policy without draining its pending changes.
	#[napi(ts_return_type = "Promise<TouchSession>")]
	#[allow(clippy::use_self, reason = "napi's generated wrapper needs the class name")]
	pub fn before_write(&self, path: String) -> task::Promise<TouchSession> {
		let policy = Arc::clone(&self.sink.policy);
		task::blocking("shell.touch_session.before_write", (), move |_| {
			let session = Self::with_policy(policy)?;
			session.collector.touch(Path::new(&path));
			Ok(session)
		})
	}

	/// Returns tracked changes so far without closing the route. A path
	/// reported again is snapshotted afresh.
	#[napi]
	pub fn flush(&self) -> task::Promise<Vec<ShellFileChange>> {
		let collector = self.collector.clone();
		let sink = Arc::clone(&self.sink);
		task::blocking("shell.touch_session.flush", (), move |_| Ok(flushed(&collector, &sink)))
	}

	/// Unregisters the route and returns tracked changes since the last flush.
	#[napi]
	pub fn close(&self) -> task::Promise<Vec<ShellFileChange>> {
		let route = self.route.lock().take();
		let sink = Arc::clone(&self.sink);
		let collector = self.collector.clone();
		task::blocking("shell.touch_session.close", (), move |_| {
			drop(route);
			Ok(flushed(&collector, &sink))
		})
	}
}

/// What the paths `collector` heard so far became.
fn flushed(collector: &ChangeCollector, sink: &Collected) -> Vec<ShellFileChange> {
	collector.flush();
	std::mem::take(&mut *sink.changes.lock())
}

impl TouchSession {
	fn local(privacy: Option<FileChangePrivacy>) -> napi::Result<Self> {
		Self::with_policy(Arc::new(Policy {
			privacy: privacy.unwrap_or_default().into(),
			..Policy::default()
		}))
	}

	fn with_policy(policy: Arc<Policy>) -> napi::Result<Self> {
		let sink = Arc::new(Collected { policy, changes: Mutex::default() });
		let collector = Fs::native()
			.with_change_sink(sink.clone())
			.change_collector()
			.ok_or_else(|| napi::Error::from_reason("Touch session without a change sink"))?;
		Ok(Self { route: Mutex::new(None), collector, sink })
	}
}

/// Whether the embedded shell traces external writes through Linux
/// `seccomp_unotify`, requiring no `PYTHONPATH`/`NODE_OPTIONS`/`BUN_OPTIONS`
/// hook injection for bash runs.
#[napi]
pub fn has_seccomp_tracking() -> bool {
	omp_shell::has_seccomp_tracking()
}

#[cfg(test)]
mod tests {
	use omp_vfs::{canonical_host_path as real_path, change_path};

	use super::*;

	/// Check the same path spelling and resolved work tree rules as a collector.
	fn wants(tracked: &mut Tracked, path: &Path) -> bool {
		Privacy::default()
			.resolve(path)
			.is_some_and(|p| tracked.holds(&p, p.is_dir()))
	}

	fn init_repo(root: &Path) {
		std::fs::create_dir_all(root.join(".git")).unwrap();
		std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
	}

	#[test]
	fn excludes_ignored_paths_in_their_own_worktree() {
		let repo = tempfile::tempdir().expect("temp dir");
		let root = repo.path();
		let write = |name: &str, content: &str| {
			let path = root.join(name);
			std::fs::create_dir_all(path.parent().expect("parent")).expect("directory");
			std::fs::write(path, content).expect("write");
		};
		write(".git/HEAD", "ref: refs/heads/main\n");
		write(".git/info/exclude", "scratch/\n");
		write(".gitignore", "build/\n*.out\n!kept.out\n");
		write("sub/.gitignore", "local.txt\n!override.out\n");
		write("build/deep/.gitignore", "!a.o\n");
		std::fs::create_dir_all(root.join("scratch")).expect("directory");

		let mut tracked = Tracked::default();
		let held = [
			"src.rs",
			"sub/src.rs",
			"sub/new/later.rs",
			"kept.out",
			"build/deep/a.o",
			"run.out",
			"sub/local.txt",
			"sub/override.out",
			"scratch/notes.md",
			".git/config",
		]
		.map(|name| wants(&mut tracked, &root.join(name)));

		assert_eq!(held, [true, true, true, true, false, false, false, true, false, false]);
		assert!(!wants(&mut tracked, &root.join("build")));
		// New directory below an already-cached excluded ancestor: its
		// linked worktree owns its files, including its shared info/exclude.
		write(".git/worktrees/inner/HEAD", "ref: refs/heads/inner\n");
		write(".git/worktrees/inner/commondir", "../..\n");
		write("build/inner/.git", "gitdir: ../../.git/worktrees/inner\n");
		write("build/inner/.gitignore", "*.bak\n");
		assert!(wants(&mut tracked, &root.join("build/inner")));
		assert!(wants(&mut tracked, &root.join("build/inner/new.txt")));
		assert!(!wants(&mut tracked, &root.join("build/inner/new.bak")));
		assert!(!wants(&mut tracked, &root.join("build/inner/scratch/new.txt")));
		// The exact ignored directory is already known; only the next
		// run reprobes it for a checkout created in the meantime.
		init_repo(&root.join("build"));
		assert!(!wants(&mut tracked, &root.join("build/another.txt")));
		assert!(wants(&mut Tracked::default(), &root.join("build/another.txt")));
	}

	#[test]
	fn outside_directories_are_cached_but_new_nested_checkouts_are_detected() {
		let temp = tempfile::tempdir().unwrap();
		let root = temp.path();
		let deep = root.join("loose/deep");
		std::fs::create_dir_all(&deep).unwrap();
		let mut tracked = Tracked::default();
		assert!(!wants(&mut tracked, &deep.join("first")));
		// Both the immediate parent and the intervening loose ancestor were
		// blacklisted by that touch. Siblings inherit without rediscovery.
		init_repo(&root.join("loose"));
		assert!(!wants(&mut tracked, &deep.join("second")));
		assert!(!wants(&mut tracked, &root.join("loose/sibling/new")));
		let nested = deep.join("nested");
		init_repo(&nested);
		assert!(wants(&mut tracked, &nested.join("unindexed")));
		assert!(!wants(&mut tracked, &root.join("still-outside")));
		// Membership belongs to one run, not the process.
		assert!(wants(&mut Tracked::default(), &deep.join("second")));
	}

	#[test]
	fn rule_changes_invalidate_inherited_patterns_and_cached_absences() {
		let temp = tempfile::tempdir().unwrap();
		let root = temp.path();
		init_repo(root);
		let dir = root.join("sub");
		std::fs::create_dir_all(dir.join("deep")).unwrap();
		let session = TouchSession::local(None).unwrap();
		let policy = &session.sink.policy;
		let file = policy.resolve(&dir.join("deep/new.txt")).unwrap();
		let rules = dir.join(".gitignore");
		assert!(session.sink.wants(&file));
		session.collector.touch(&rules);
		std::fs::write(&rules, "*.txt\n").unwrap();
		// The next pre-write must apply the new rules before a flush.
		assert!(!session.sink.wants(&file));
		flushed(&session.collector, &session.sink);
		assert!(!session.sink.wants(&file));
		session.collector.touch(&rules);
		std::fs::write(&rules, "!new.txt\n").unwrap();
		flushed(&session.collector, &session.sink);
		assert!(session.sink.wants(&file));
	}

	#[test]
	fn holds_paths_spelled_with_doubled_separators() {
		let outside = tempfile::tempdir().expect("temp dir");
		let root = outside.path().join("repo");
		let write = |name: &str, content: &str| {
			let path = root.join(name);
			std::fs::create_dir_all(path.parent().expect("parent")).expect("directory");
			std::fs::write(path, content).expect("write");
		};
		write(".git/HEAD", "ref: refs/heads/main\n");
		write(".git/info/exclude", "scratch/\n");
		// `${TMPDIR}/repo` where TMPDIR ends in `/`, as on macOS.
		let spelled =
			|name: &str| PathBuf::from(format!("{}//repo/{name}", outside.path().display()));

		let mut tracked = Tracked::default();
		assert!(wants(&mut tracked, &spelled("dst/sub/a")));
		assert!(!wants(&mut tracked, &spelled("scratch/notes.md")));
	}

	#[cfg(unix)]
	#[test]
	fn holds_ignored_paths_reached_through_a_symlink() {
		let temp = tempfile::tempdir().expect("temp dir");
		let root = temp.path().join("repo");
		let write = |name: &str, content: &str| {
			let path = root.join(name);
			std::fs::create_dir_all(path.parent().expect("parent")).expect("directory");
			std::fs::write(path, content).expect("write");
		};
		write(".git/HEAD", "ref: refs/heads/main\n");
		write(".gitignore", "build/\n");
		write("src.rs", "");
		std::fs::create_dir_all(root.join("build")).expect("directory");
		std::os::unix::fs::symlink("src.rs", root.join("alias.rs")).expect("symlink");
		let link = temp.path().join("link");
		std::os::unix::fs::symlink(&root, &link).expect("symlink");
		let real = real_path(&root).expect("real path");

		let mut tracked = Tracked::default();
		assert!(wants(&mut tracked, &link.join("src.rs")));
		assert!(!wants(&mut tracked, &link.join("build/a.o")));
		assert!(!wants(&mut tracked, &link.join("build/new/a.o")));
		assert_eq!(change_path(&link.join("new/dir/file.rs")), real.join("new/dir/file.rs"));
		// The file itself is not followed.
		assert_eq!(change_path(&link.join("alias.rs")), real.join("alias.rs"));
		let outside = temp.path().join("outside");
		std::fs::create_dir(&outside).unwrap();
		std::fs::remove_file(&link).unwrap();
		std::os::unix::fs::symlink(&outside, &link).unwrap();
		assert!(!wants(&mut tracked, &link.join("src.rs")));
		let back = root.join("alias-parent");
		std::os::unix::fs::symlink(&outside, &back).unwrap();
		assert!(!wants(&mut tracked, &back.join("../src.rs")));
	}

	/// A cell's route reports the tracked files its processes changed at each
	/// flush, then rejects reports after close.
	#[test]
	fn touch_session_reports_tracked_changes_until_close() {
		let temp = tempfile::tempdir().expect("temp dir");
		let root = temp.path().join("repo");
		let write = |name: &str, content: &str| {
			let path = root.join(name);
			std::fs::create_dir_all(path.parent().expect("parent")).expect("directory");
			std::fs::write(path, content).expect("write");
		};
		write(".git/HEAD", "ref: refs/heads/main\n");
		write(".gitignore", "build/\n*.out\n");
		write("notes.md", "one\n");
		write("build/out.txt", "a\n");
		let real = real_path(&root).expect("real path").join("notes.md");

		let id = "eval-test-tracked-changes";
		let session = TouchSession::open(id.to_owned(), None).expect("touch session");
		use omp_vfs::TouchDisposition::{Handled, SkipParent};
		let canonical = real_path(&root).unwrap();
		let filtered = |path: PathBuf| omp_vfs::report_filtered_touch(id, &path);
		assert_eq!(filtered(canonical.join("build/ignored")), SkipParent);
		assert_eq!(filtered(canonical.join("skip.out")), Handled);
		assert_eq!(filtered(canonical.join("build")), Handled);
		assert_eq!(filtered(real_path(temp.path()).unwrap().join("outside")), SkipParent);
		let send = |name: &str| omp_vfs::report_touch(id, &root.join(name));
		let splice = |name: &str, old, new| {
			omp_vfs::report_splice(id, &root.join(name), omp_vfs::TouchSplice {
				prefix: 0,
				suffix: 0,
				old:    Some(old),
				new:    Some(new),
			})
		};
		let summary = |changes: Vec<ShellFileChange>| {
			changes
				.into_iter()
				.map(|change| {
					let text = |content: Option<Buffer>| {
						content.map(|content| String::from_utf8_lossy(&content).into_owned())
					};
					(PathBuf::from(change.path), text(change.before), text(change.after))
				})
				.collect::<Vec<_>>()
		};
		let change = |before: &str, after: &str| {
			vec![(real.clone(), Some(before.to_owned()), Some(after.to_owned()))]
		};

		assert!(send("notes.md"));
		write("notes.md", "two\n");
		write("build/out.txt", "b\n");
		assert!(splice("build/out.txt", b"a\n", b"b\n"));
		assert_eq!(summary(flushed(&session.collector, &session.sink)), change("one\n", "two\n"));

		write("notes.md", "three\n");
		assert!(splice("notes.md", b"two\n", b"three\n"));
		assert_eq!(
			{
				drop(session.route.lock().take());
				summary(flushed(&session.collector, &session.sink))
			},
			change("two\n", "three\n")
		);
		assert!(!send("notes.md"));
	}

	#[test]
	fn unindexed_csv_requires_small_text_on_both_sides() {
		let temp = tempfile::tempdir().unwrap();
		init_repo(temp.path());
		let session = TouchSession::local(None).unwrap();
		let csv = b"a,b\n".repeat(2_500_000);
		for (name, old, new) in [
			("small.csv", 8, 12),
			("shrink.csv", csv.len(), 12),
			("grow.csv", 8, csv.len()),
			("large.csv", csv.len(), csv.len() - 4),
		] {
			let path = temp.path().join(name);
			std::fs::write(&path, &csv[..old]).unwrap();
			session.collector.touch(&path);
			std::fs::write(&path, &csv[..new]).unwrap();
		}
		let changes = flushed(&session.collector, &session.sink);
		assert_eq!(changes.len(), 1);
		let change = &changes[0];
		assert!(change.path.ends_with("small.csv"));
		assert_eq!(change.before.as_ref().map(|b| &b[..]), Some(b"a,b\na,b\n".as_slice()));
		assert_eq!(change.after.as_ref().map(|b| &b[..]), Some(b"a,b\na,b\na,b\n".as_slice()));
	}

	#[test]
	fn directory_creation_and_removal_prune_credentials_state_and_ignored_dirs() {
		let temp = tempfile::tempdir().unwrap();
		init_repo(temp.path());
		let dir = temp.path().join("tree");
		let spell = |path: PathBuf| path.to_str().unwrap().to_owned();
		let session = TouchSession::local(Some(FileChangePrivacy {
			state_roots:   vec![
				spell(dir.join("state")),
				spell(dir.join("equal")),
				spell(dir.join(".cache/managed")),
			],
			work_roots:    vec![
				spell(dir.join("state/work")),
				spell(dir.join("equal")),
				spell(dir.join(".cache/managed/wt/repo")),
				spell(dir.join(".cache/managed/masked")),
				spell(temp.path().to_owned()),
			],
			private_paths: vec![
				spell(dir.join("state/work/secret")),
				spell(dir.join("private")),
				spell(dir.join(".cache/managed/masked")),
			],
		}))
		.unwrap();
		let files = [
			".git/HEAD",
			".gitignore",
			".env.private",
			".env.example",
			".ssh/key.txt",
			".docker/config.json",
			".config/gh/hosts.yml",
			"build/nope",
			"node_modules/private.js",
			"state/nope",
			"state/work/file",
			"state/work/secret/private",
			"state/workspace/nope",
			"state-other/ok",
			"equal/no",
			"private",
			"dist/ok",
			".cache/managed/wt/repo/.git/HEAD",
			".cache/managed/wt/repo/file",
			".cache/managed/wt/repo/.cache/inner",
			".cache/managed/masked/no",
			".cache/scratch",
		];
		session.collector.touch(&dir);
		for name in files {
			let path = dir.join(name);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(
				path,
				if name == ".gitignore" {
					"!*\nbuild/\n"
				} else {
					"text"
				},
			)
			.unwrap();
		}
		let names = |changes: Vec<ShellFileChange>| {
			let root = real_path(temp.path()).unwrap().join("tree");
			let mut names = changes
				.into_iter()
				.map(|c| Path::new(&c.path).strip_prefix(&root).unwrap().to_owned())
				.collect::<Vec<_>>();
			names.sort();
			names
		};
		let mut expected = [
			".env.example",
			".gitignore",
			"dist/ok",
			"state-other/ok",
			"state/work/file",
			".cache/managed/wt/repo/file",
		]
		.map(PathBuf::from);
		expected.sort();
		assert_eq!(names(flushed(&session.collector, &session.sink)), expected);
		session.collector.touch(&dir);
		std::fs::remove_dir_all(&dir).unwrap();
		assert_eq!(names(flushed(&session.collector, &session.sink)), expected);
	}

	#[cfg(unix)]
	#[test]
	fn aliases_cannot_move_a_snapshot_or_splice_across_privacy_boundaries() {
		use std::os::unix::fs::symlink;
		let temp = tempfile::tempdir().unwrap();
		let root = temp.path();
		init_repo(root);
		let private = root.join("hidden");
		let public = root.join("public");
		std::fs::create_dir(&private).unwrap();
		std::fs::create_dir(&public).unwrap();
		symlink(&private, root.join("alias")).unwrap();
		symlink(&private, root.join("other-alias")).unwrap();
		symlink(public.join("later"), root.join("configured")).unwrap();
		symlink(&public, private.join("exit")).unwrap();
		symlink(private.join("secret"), root.join("leaf")).unwrap();
		std::fs::write(private.join("secret"), "s").unwrap();
		std::fs::write(public.join("ordinary"), "a").unwrap();
		let id = "eval-test-private-aliases";
		let session = TouchSession::open(
			id.into(),
			Some(FileChangePrivacy {
				private_paths: ["alias", "configured"]
					.map(|p| root.join(p).to_str().unwrap().into())
					.into(),
				..Default::default()
			}),
		)
		.unwrap();
		let splice = |p: &Path| {
			assert!(omp_vfs::report_splice(id, p, omp_vfs::TouchSplice {
				prefix: 0,
				suffix: 0,
				old:    Some(b"a"),
				new:    Some(b"b"),
			}))
		};
		for p in [
			private.join("secret"),
			root.join("leaf"),
			root.join("alias/exit/ordinary"),
			root.join("other-alias/exit/ordinary"),
			public.join("later"),
		] {
			session.collector.touch(&p);
			std::fs::write(&p, "b").unwrap();
			splice(&p);
		}
		// A remembered key can itself acquire a symlinked parent before
		// flush; it must not capture the newly accessible private postimage.
		std::fs::write(public.join("cached"), "b").unwrap();
		splice(&public.join("cached"));
		std::fs::write(private.join("cached"), "b").unwrap();
		let path = public.join("new");
		session.collector.touch(&path);
		std::fs::rename(&public, root.join("old")).unwrap();
		symlink(&private, &public).unwrap();
		std::fs::write(&path, "private after").unwrap();
		session.collector.touch(&path);
		splice(&path);
		assert!(flushed(&session.collector, &session.sink).is_empty());
	}

	/// `git worktree remove` deletes what the worktree's HEAD recorded: Git's
	/// bookkeeping. Content HEAD did not record (`--force` over local work)
	/// is reported, and so is deleting a worktree Git still has registered.
	#[test]
	fn git_worktree_remove_reports_only_content_head_did_not_record() {
		let temp = tempfile::tempdir().unwrap();
		let base = real_path(temp.path()).unwrap();
		let git = |args: &[&str]| {
			let status = std::process::Command::new("git")
				.current_dir(&base)
				.args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
				.args(["-c", "commit.gpgsign=false"])
				.args(args)
				.output()
				.unwrap();
			assert!(
				status.status.success(),
				"git {args:?}: {}",
				String::from_utf8_lossy(&status.stderr)
			);
		};
		git(&["init", "-q", "-b", "main", "r"]);
		for name in ["f1.txt", "f2.txt"] {
			std::fs::write(base.join("r").join(name), name).unwrap();
		}
		git(&["-C", "r", "add", "."]);
		git(&["-C", "r", "commit", "-qm", "init"]);
		git(&["-C", "r", "worktree", "add", "-q", "-b", "wt", "../removed"]);
		git(&["-C", "r", "worktree", "add", "-q", "--detach", "../deleted"]);
		std::fs::write(base.join("removed/f2.txt"), "local work").unwrap();
		std::fs::write(base.join("removed/draft.txt"), "new").unwrap();

		let session = TouchSession::local(None).unwrap();
		for tree in ["removed", "deleted"] {
			for name in [".git", "f1.txt", "f2.txt", "draft.txt"] {
				session.collector.touch(&base.join(tree).join(name));
			}
		}
		git(&["-C", "r", "worktree", "remove", "--force", "../removed"]);
		// The branch going too leaves the removed HEAD's commit readable.
		git(&["-C", "r", "branch", "-D", "wt"]);
		std::fs::remove_dir_all(base.join("deleted")).unwrap();
		let mut names = flushed(&session.collector, &session.sink)
			.into_iter()
			.map(|c| Path::new(&c.path).strip_prefix(&base).unwrap().to_owned())
			.collect::<Vec<_>>();
		names.sort();
		assert_eq!(
			names,
			["deleted/f1.txt", "deleted/f2.txt", "removed/draft.txt", "removed/f2.txt"]
				.map(PathBuf::from)
		);
	}
}
