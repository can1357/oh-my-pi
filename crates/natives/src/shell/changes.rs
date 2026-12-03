//! Forwarding the files a shell run changed, and the kind of work it did, to
//! the host.
//!
//! [`FileChangeSink`] is the [`ChangeSink`] behind
//! `ShellFilesystem.onFileChange` and `ShellFilesystem.onAccess`. For
//! `onAccess` it keeps the most consequential [`FileAccess`] reported so far
//! and calls the host only when a new one exceeds it, so a run costs at most
//! three calls however many files it touches. Change tracking covers small
//! host text files inside and outside worktrees, respecting destination ignore
//! rules and privacy boundaries. [`TouchSession`] applies the same policy.

use std::{
	collections::{HashMap, HashSet},
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicU8, AtomicU64, Ordering},
	},
};

use ignore::gitignore::{Gitignore, GitignoreBuilder, gitconfig_excludes_path};
use napi::{bindgen_prelude::Buffer, threadsafe_function::ThreadsafeFunctionCallMode};
use napi_derive::napi;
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

/// Ignored folders do not cost a snapshot slot, so a walk can encounter
/// more rule files or repositories than the collector's own path cap.
const MAX_RULE_CACHE: usize = 1024;

/// Ignore rules for the destination worktree, not the shell's starting cwd.
#[derive(Default)]
struct Tracked {
	/// Shared excludes per discovered repository.
	trees: HashMap<PathBuf, Arc<WorkTree>>,
	/// Existing `.gitignore` files, invalidated on replacement/edit.
	local: HashMap<PathBuf, (std::time::SystemTime, u64, Gitignore)>,
}

/// A checkout and the ignore rules that hold for all of it.
struct WorkTree {
	root:   PathBuf,
	/// `info/exclude` and git's global excludes file, relative to `root`.
	shared: Gitignore,
}

impl WorkTree {
	fn above(dir: &Path) -> Option<Self> {
		let info = omp_vcs::git::discover_info(dir).ok()??;
		let mut shared = GitignoreBuilder::new(&info.repo_root);
		// A missing file adds no rule.
		if let Some(global) = gitconfig_excludes_path() {
			shared.add(global);
		}
		shared.add(info.common_dir.join("info").join("exclude"));
		Some(Self {
			shared: shared.build().unwrap_or_else(|_| Gitignore::empty()),
			root:   info.repo_root,
		})
	}
}

impl Tracked {
	/// Discover the nearest worktree, even below an ignored directory in a
	/// different repo. Never cache absence: a touched directory can subsequently
	/// be populated with a repository (rename, checkout, etc.).
	fn tree(&mut self, dir: &Path) -> Option<Arc<WorkTree>> {
		for ancestor in dir.ancestors() {
			if !ancestor.join(".git").exists() {
				continue;
			}
			if let Some(tree) = self.trees.get(ancestor) {
				return Some(tree.clone());
			}
			let tree = Arc::new(WorkTree::above(ancestor)?);
			if self.trees.len() == MAX_RULE_CACHE {
				self.trees.clear();
			}
			self.trees.insert(tree.root.clone(), tree.clone());
			return Some(tree);
		}
		None
	}

	fn rules(&mut self, dir: &Path) -> Option<&Gitignore> {
		let file = dir.join(".gitignore");
		let meta = std::fs::symlink_metadata(&file).ok()?;
		if !meta.is_file() {
			return None;
		}
		let stamp = meta.modified().ok()?;
		if self.local.len() == MAX_RULE_CACHE && !self.local.contains_key(dir) {
			self.local.clear();
		}
		let entry = self
			.local
			.entry(dir.to_owned())
			.or_insert_with(|| (stamp, meta.len(), Gitignore::new(&file).0));
		if entry.0 != stamp || entry.1 != meta.len() {
			*entry = (stamp, meta.len(), Gitignore::new(file).0);
		}
		Some(&entry.2)
	}

	fn holds(&mut self, path: &Path, is_dir: bool) -> bool {
		let Some(parent) = path.parent() else {
			return is_dir;
		};
		let Some(tree) = self.tree(if is_dir { path } else { parent }) else {
			return true;
		};
		// An ignored directory cannot be re-included by a nested .gitignore.
		let mut whitelisted = HashSet::new();
		for dir in parent.ancestors().take_while(|p| p.starts_with(&tree.root)) {
			let Some(rules) = self.rules(dir) else {
				continue;
			};
			for candidate in path.ancestors().take_while(|p| *p != dir) {
				if whitelisted.contains(candidate) {
					continue;
				}
				let matched = rules.matched(candidate, is_dir || candidate != path);
				if matched.is_ignore() {
					return false;
				}
				if matched.is_whitelist() {
					whitelisted.insert(candidate);
				}
			}
		}
		!path.ancestors().take_while(|p| *p != tree.root).any(|p| {
			!whitelisted.contains(p) && tree.shared.matched(p, is_dir || p != path).is_ignore()
		})
	}
}

/// Sends eligible changes, and each escalation of the work done, to the host.
pub(super) struct FileChangeSink {
	handler:   Option<ShellFileChangeHandler>,
	on_access: Option<ShellAccessHandler>,
	/// The most consequential access reported: 0 for none, else
	/// [`access_rank`].
	access:    AtomicU8,
	privacy:   Privacy,
	tracked:   Mutex<Tracked>,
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
			privacy: privacy.unwrap_or_default().into(),
			tracked: Mutex::default(),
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
		self.privacy.resolve(path)
	}

	fn wants(&self, path: &Path) -> bool {
		self.handler.is_some()
			&& self.reported.load(Ordering::Relaxed) < MAX_REPORTED_BYTES
			&& self.tracked.lock().holds(path, false)
	}

	fn wants_directory(&self, path: &Path) -> bool {
		self.handler.is_some()
			&& self.reported.load(Ordering::Relaxed) < MAX_REPORTED_BYTES
			&& self.tracked.lock().holds(path, true)
	}

	fn public_subtrees(&self, path: &Path, visit: &mut dyn FnMut(&Path)) {
		if self.handler.is_some() {
			self.privacy.public_subtrees(path, visit);
		}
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
#[derive(Default)]
struct Collected {
	privacy: Privacy,
	tracked: Mutex<Tracked>,
	changes: Mutex<Vec<ShellFileChange>>,
}

impl ChangeSink for Collected {
	fn resolve_path(&self, path: &Path) -> Option<PathBuf> {
		self.privacy.resolve(path)
	}

	fn wants(&self, path: &Path) -> bool {
		self.tracked.lock().holds(path, false)
	}

	fn wants_directory(&self, path: &Path) -> bool {
		self.tracked.lock().holds(path, true)
	}

	fn public_subtrees(&self, path: &Path, visit: &mut dyn FnMut(&Path)) {
		self.privacy.public_subtrees(path, visit);
	}

	fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
		self.changes.lock().extend(file_change(path, before, after));
	}
}

/// Tracks pre-write touches and committed splices for an eval cell. `flush()`
/// (a mid-cell sync) or `close()` (the cell's end) returns eligible changes,
/// as `ShellFilesystem.onFileChange` reports a command's changes.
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
		let sink = Arc::new(Collected {
			privacy: privacy.unwrap_or_default().into(),
			..Collected::default()
		});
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

	#[test]
	fn excludes_ignored_paths_in_their_own_worktree() {
		let outside = tempfile::tempdir().expect("temp dir");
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
		write("sub/.gitignore", "local.txt\n");
		std::fs::create_dir_all(root.join("build/deep")).expect("directory");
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
			"scratch/notes.md",
			".git/config",
		]
		.map(|name| wants(&mut tracked, &root.join(name)));

		assert_eq!(held, [true, true, true, true, false, false, false, false, false]);
		assert!(wants(&mut tracked, &outside.path().join("file.rs")));
		std::fs::create_dir_all(outside.path().join(".git")).unwrap();
		std::fs::write(outside.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
		std::fs::write(outside.path().join(".gitignore"), "src.rs\n").unwrap();
		assert!(!wants(&mut tracked, &outside.path().join("src.rs")));
		assert!(wants(&mut tracked, &outside.path().join("build/a.o")));
		// Directory-only rules prune an ordinary build, but a direct touch
		// inside a nested checkout belongs to that checkout's own rules.
		assert!(!wants(&mut tracked, &root.join("build")));
		write("build/.git/HEAD", "ref: refs/heads/main\n");
		write("build/.gitignore", "*.bak\n");
		assert!(wants(&mut tracked, &root.join("build")));
		assert!(wants(&mut tracked, &root.join("build/nested.txt")));
		assert!(!wants(&mut tracked, &root.join("build/nested.bak")));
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
		write(".gitignore", "build/\n");
		write("notes.md", "one\n");
		write("build/out.txt", "a\n");
		let real = real_path(&root).expect("real path").join("notes.md");

		let id = "eval-test-tracked-changes";
		let session = TouchSession::open(id.to_owned(), None).expect("touch session");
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
	fn nonrepo_csv_requires_small_text_on_both_sides() {
		let temp = tempfile::tempdir().unwrap();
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
}
