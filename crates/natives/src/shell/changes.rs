//! Forwarding the files a shell run changed, and the kind of work it did, to
//! the host.
//!
//! [`FileChangeSink`] is the [`ChangeSink`] behind
//! `ShellFilesystem.onFileChange` and `ShellFilesystem.onAccess`. For
//! `onAccess` it keeps the most consequential [`FileAccess`] reported so far
//! and calls the host only when a new one exceeds it, so a run costs at most
//! three calls however many files it touches. For `onFileChange` it wants
//! only what a commit could hold:
//! files in a git work tree that git does not ignore and that are not part
//! of a `.git` directory. Logs, build output and scratch files under the
//! temp directory are never read. [`TouchSession`] applies the same rule
//! to the paths a touch channel (Unix socket or Windows named pipe) hears.
//! Paths are reported with each directory resolved to its real path, so a file
//! reached through a symlink (macOS's `/var` for `/private/var`) is one file.
//! [`resolve_touch_scope`] tells the hooks in programs a run launches which
//! writes they can drop before any syscall.

use std::{
	collections::HashMap,
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicU8, AtomicU64, Ordering},
	},
};

use ignore::{
	Match,
	gitignore::{Gitignore, GitignoreBuilder, gitconfig_excludes_path},
};
use napi::{bindgen_prelude::Buffer, threadsafe_function::ThreadsafeFunctionCallMode};
use napi_derive::napi;
use omp_vfs::{ChangeSink, FileAccess, Fs};
use parking_lot::Mutex;

use super::vfs::{ShellAccess, ShellAccessHandler, ShellFileChange, ShellFileChangeHandler};
use crate::task;

/// Bytes of file content one sink reports. Changes past it go unreported, so
/// a script rewriting files in a loop stops paying for the comparison.
const MAX_REPORTED_BYTES: u64 = 64 << 20;

/// Which paths git would track, cached per directory for one sink.
#[derive(Default)]
struct Tracked {
	/// The work tree above each directory asked about, with its shared
	/// rules; `None` outside any.
	trees:     HashMap<PathBuf, Option<WorkTree>>,
	/// Each directory's own `.gitignore`; empty where there is none.
	local:     HashMap<PathBuf, Gitignore>,
	/// Each existing directory asked about, and its real path.
	canonical: HashMap<PathBuf, PathBuf>,
}

/// A checkout and the ignore rules that hold for all of it.
#[derive(Clone)]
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
		shared.add(info.common_dir.join("info").join("exclude"));
		if let Some(global) = gitconfig_excludes_path() {
			shared.add(global);
		}
		Some(Self {
			shared: shared.build().unwrap_or_else(|_| Gitignore::empty()),
			root:   info.repo_root,
		})
	}
}

/// `path`'s real path, spelled as Windows programs spell it: without the
/// `\\?\` prefix `canonicalize` puts before a drive.
fn real_path(path: &Path) -> std::io::Result<PathBuf> {
	let real = std::fs::canonicalize(path)?;
	#[cfg(windows)]
	if let Some(std::path::Component::Prefix(prefix)) = real.components().next()
		&& let std::path::Prefix::VerbatimDisk(drive) = prefix.kind()
	{
		let mut plain = PathBuf::from(format!("{}:\\", char::from(drive)));
		// Past the prefix and the root.
		plain.extend(real.components().skip(2));
		return Ok(plain);
	}
	Ok(real)
}

/// Whether `path` lies in a `.git` directory.
fn in_git_dir(path: &Path) -> bool {
	path.components().any(|part| part.as_os_str() == ".git")
}

impl Tracked {
	/// `path` without doubled separators or `.` parts, and with each
	/// directory above it resolved to its real path. The file itself stays as
	/// spelled, so a symlink is reported as itself, not as its target. A
	/// directory not created yet resolves through the nearest one that is.
	fn canonicalize(&mut self, path: &Path) -> PathBuf {
		let clean: PathBuf = path.components().collect();
		let (Some(parent), Some(name)) = (clean.parent(), clean.file_name()) else {
			return clean;
		};
		if parent.as_os_str().is_empty() {
			return clean;
		}
		let mut real = self.canonicalize_dir(parent);
		real.push(name);
		real
	}

	/// `dir`'s real path, through its nearest existing parent when it does
	/// not exist.
	fn canonicalize_dir(&mut self, dir: &Path) -> PathBuf {
		if let Some(real) = self.canonical.get(dir) {
			return real.clone();
		}
		if let Ok(real) = real_path(dir) {
			self.canonical.insert(dir.to_path_buf(), real.clone());
			return real;
		}
		// Left uncached: a symlink created at `dir` later must be followed.
		match (dir.parent(), dir.file_name()) {
			(Some(parent), Some(name)) if !parent.as_os_str().is_empty() => {
				let mut real = self.canonicalize_dir(parent);
				real.push(name);
				real
			},
			_ => dir.to_path_buf(),
		}
	}

	/// Whether `path` names a file git would track: in a work tree, outside
	/// `.git`, and not ignored. The nearest `.gitignore` with a rule for the
	/// path decides, then the work tree's shared rules.
	fn holds(&mut self, path: &Path) -> bool {
		if in_git_dir(path) {
			return false;
		}
		// Resolved, so a path reached through a symlink is matched against
		// the rules of the work tree it lands in, and respelled as the work
		// tree root is: the ignore matchers strip their root by bytes and
		// panic on a path they cannot strip it from (`T//repo` under `T/repo`).
		let path = self.canonicalize(path);
		let path = path.as_path();
		if in_git_dir(path) {
			return false;
		}
		let Some(dir) = path.parent() else {
			return false;
		};
		let Some(tree) = self
			.trees
			.entry(dir.to_path_buf())
			.or_insert_with(|| WorkTree::above(dir))
			.clone()
		else {
			return false;
		};
		// Relative, under a directory that does not exist: its rules cannot be
		// matched by path.
		if !path.starts_with(&tree.root) {
			return true;
		}
		for dir in dir.ancestors() {
			let rules = self
				.local
				.entry(dir.to_path_buf())
				.or_insert_with(|| Gitignore::new(dir.join(".gitignore")).0);
			match rules.matched_path_or_any_parents(path, false) {
				Match::Ignore(_) => return false,
				Match::Whitelist(_) => return true,
				Match::None => {},
			}
			if dir == tree.root {
				break;
			}
		}
		!tree
			.shared
			.matched_path_or_any_parents(path, false)
			.is_ignore()
	}
}

/// Sends the changed files git would track, and each escalation of the work
/// done, to the host callbacks.
pub(super) struct FileChangeSink {
	handler:   Option<ShellFileChangeHandler>,
	on_access: Option<ShellAccessHandler>,
	/// The most consequential access reported: 0 for none, else
	/// [`access_rank`].
	access:    AtomicU8,
	tracked:   Mutex<Tracked>,
	/// Bytes of content sent so far, against [`MAX_REPORTED_BYTES`].
	reported:  AtomicU64,
}

impl FileChangeSink {
	pub(super) fn new(
		handler: Option<ShellFileChangeHandler>,
		on_access: Option<ShellAccessHandler>,
	) -> Self {
		Self {
			handler,
			on_access,
			access: AtomicU8::new(0),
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
	fn wants(&self, path: &Path) -> bool {
		self.handler.is_some()
			&& self.reported.load(Ordering::Relaxed) < MAX_REPORTED_BYTES
			&& self.tracked.lock().holds(path)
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
		let path = self.tracked.lock().canonicalize(&path);
		let Some(change) = file_change(path, before, after) else {
			return;
		};
		self.reported.fetch_add(bytes as u64, Ordering::Relaxed);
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

/// Collects the changed files git would track, for [`TouchSession`].
#[derive(Default)]
struct Collected {
	tracked: Mutex<Tracked>,
	changes: Mutex<Vec<ShellFileChange>>,
}

impl ChangeSink for Collected {
	fn wants(&self, path: &Path) -> bool {
		self.tracked.lock().holds(path)
	}

	fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
		let path = self.tracked.lock().canonicalize(&path);
		self.changes.lock().extend(file_change(path, before, after));
	}
}

/// The touch channel of an eval cell (a Unix socket, or a named pipe on
/// Windows): the hooks in the cell's processes send each path before
/// changing it, the host snapshots the ones git would track, and `flush()`
/// (a mid-cell sync) or `close()` (the cell's end) returns what they became,
/// as `ShellFilesystem.onFileChange` reports a command's changes.
#[napi]
pub struct TouchSession {
	/// `None` once closed.
	server:      Mutex<Option<omp_vfs::TouchServer>>,
	/// The server's collector, flushed without the server.
	collector:   omp_vfs::ChangeCollector,
	sink:        Arc<Collected>,
	socket_path: String,
}

#[napi]
impl TouchSession {
	/// Binds a fresh touch channel: a socket in the temp directory, or a
	/// named pipe on Windows.
	#[napi(factory)]
	pub fn open() -> napi::Result<Self> {
		let sink = Arc::new(Collected::default());
		let collector = Fs::native()
			.with_change_sink(sink.clone())
			.change_collector()
			.ok_or_else(|| napi::Error::from_reason("Touch session without a change sink"))?;
		let server = omp_vfs::TouchServer::start(collector.clone())
			.map_err(|err| napi::Error::from_reason(format!("Failed to bind touch channel: {err}")))?;
		let socket_path = server
			.socket_path()
			.to_str()
			.ok_or_else(|| napi::Error::from_reason("Touch channel path is not UTF-8"))?
			.to_owned();
		Ok(Self { server: Mutex::new(Some(server)), collector, sink, socket_path })
	}

	/// The channel path, for `PI_TOUCH_SOCK`.
	#[napi(getter)]
	pub fn socket_path(&self) -> String {
		self.socket_path.clone()
	}

	/// What the paths heard so far became, in files git would track; the
	/// channel stays open, and a path heard again is snapshotted afresh.
	#[napi]
	pub fn flush(&self) -> task::Promise<Vec<ShellFileChange>> {
		let collector = self.collector.clone();
		let sink = Arc::clone(&self.sink);
		task::blocking("shell.touch_session.flush", (), move |_| Ok(flushed(&collector, &sink)))
	}

	/// Unbinds the channel, then returns what the paths heard since the last
	/// flush became, in files git would track.
	#[napi]
	pub fn close(&self) -> task::Promise<Vec<ShellFileChange>> {
		let server = self.server.lock().take();
		let sink = Arc::clone(&self.sink);
		task::blocking("shell.touch_session.close", (), move |_| Ok(closed(server, &sink)))
	}
}

/// What the paths `collector` heard so far became.
fn flushed(collector: &omp_vfs::ChangeCollector, sink: &Collected) -> Vec<ShellFileChange> {
	collector.flush();
	std::mem::take(&mut *sink.changes.lock())
}

/// Unbinds `server` (which flushes it), then what the paths it heard became.
fn closed(server: Option<omp_vfs::TouchServer>, sink: &Collected) -> Vec<ShellFileChange> {
	if let Some(server) = server {
		server.close();
	}
	std::mem::take(&mut *sink.changes.lock())
}

/// Whether the embedded shell traces external writes through Linux
/// `seccomp_unotify`, requiring no `PYTHONPATH`/`NODE_OPTIONS`/`BUN_OPTIONS`
/// hook injection for bash runs.
#[napi]
pub fn has_seccomp_tracking() -> bool {
	omp_shell::has_seccomp_tracking()
}

/// Directory basenames the hooks skip whatever the repository ignores.
const BUILTIN_SKIP: [&str; 5] =
	["__pycache__", ".git", "node_modules", "site-packages", "dist-packages"];

/// Repository root(s) and provably gitignored directory basenames for
/// fast-path hook filtering.
#[napi(object)]
pub struct TouchScope {
	/// Absolute root path(s) of the git worktree (canonical root, plus
	/// logical root if `cwd` uses a symlinked prefix).
	pub roots: Vec<String>,
	/// Directory basenames git ignores with no conflicting `!` whitelist
	/// rules.
	pub skip:  Vec<String>,
}

/// Resolves the git worktree scope for `cwd` so child hooks skip out-of-repo
/// and ignored directory writes without syscalls.
#[napi]
pub fn resolve_touch_scope(cwd: String) -> Option<TouchScope> {
	let cwd_path = Path::new(&cwd);
	let info = omp_vcs::git::discover_info(cwd_path).ok()??;
	let canonical_root = real_path(&info.repo_root).unwrap_or_else(|_| info.repo_root.clone());

	let mut logical = vec![info.repo_root.components().collect::<PathBuf>()];
	// `cwd` as spelled, less the parts below the root: the root as `cwd`
	// reaches it through a symlink.
	if let Ok(spelled) = std::path::absolute(cwd_path) {
		let spelled: PathBuf = spelled.components().collect();
		if let Ok(real_cwd) = real_path(&spelled)
			&& let Ok(rel) = real_cwd.strip_prefix(&canonical_root)
			&& spelled.ends_with(rel)
			&& let Some(root) = spelled.ancestors().nth(rel.components().count())
		{
			logical.push(root.to_path_buf());
		}
	}
	let mut roots = vec![canonical_root.to_str()?.to_owned()];
	for root in logical {
		if let Some(root) = root.to_str()
			&& !roots.iter().any(|known| known == root)
		{
			roots.push(root.to_owned());
		}
	}

	// Lowest precedence first: a later rule wins in one matcher, as the root
	// `.gitignore` wins over `info/exclude` and the global excludes in git.
	let sources = [
		gitconfig_excludes_path(),
		Some(info.common_dir.join("info").join("exclude")),
		Some(canonical_root.join(".gitignore")),
	];
	let mut rules = GitignoreBuilder::new(&canonical_root);
	let mut texts = Vec::new();
	for source in sources.into_iter().flatten() {
		let Ok(text) = std::fs::read_to_string(&source) else {
			continue;
		};
		rules.add(&source);
		texts.push(text);
	}
	let rules = rules.build().unwrap_or_else(|_| Gitignore::empty());
	let lines = || texts.iter().flat_map(|text| text.lines());
	// A directory these rules ignore is only re-included by a `!` rule in
	// them: git never reads a `.gitignore` inside an ignored directory.
	let negations: Vec<&str> = lines()
		.filter_map(|line| line.trim().strip_prefix('!'))
		.collect();
	let mut skip: Vec<String> = lines()
		.filter_map(skip_candidate)
		.filter(|name| !BUILTIN_SKIP.iter().any(|builtin| builtin == name))
		.filter(|name| {
			!negations
				.iter()
				.any(|rule| rule.contains(['*', '?', '[', '\\']) || rule.contains(name))
		})
		.filter(|name| {
			rules
				.matched_path_or_any_parents(canonical_root.join(name), true)
				.is_ignore()
		})
		.map(str::to_owned)
		.collect();
	skip.sort_unstable();
	skip.dedup();
	Some(TouchScope { roots, skip })
}

/// The directory basename ignore rule `line` names plainly, so ignored at
/// any depth: `name` or `name/`. Rules anchored at the root (`/name`), with
/// a path, wildcards or escapes are not plain.
fn skip_candidate(line: &str) -> Option<&str> {
	if line.starts_with(['#', '!', '/']) {
		return None;
	}
	let name = line.trim_end_matches(' ');
	let name = name.strip_suffix('/').unwrap_or(name);
	(!name.is_empty()
		&& name != "."
		&& name != ".."
		&& !name.contains(['/', '*', '?', '[', ']', '\\']))
	.then_some(name)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn holds_only_what_git_would_track() {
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
		.map(|name| tracked.holds(&root.join(name)));

		assert_eq!(held, [true, true, true, true, false, false, false, false, false]);
		assert!(!tracked.holds(&outside.path().join("file.rs")));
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
		assert!(tracked.holds(&spelled("dst/sub/a")));
		assert!(!tracked.holds(&spelled("scratch/notes.md")));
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
		assert!(tracked.holds(&link.join("src.rs")));
		assert!(!tracked.holds(&link.join("build/a.o")));
		assert!(!tracked.holds(&link.join("build/new/a.o")));
		assert_eq!(tracked.canonicalize(&link.join("new/dir/file.rs")), real.join("new/dir/file.rs"));
		// The file itself is not followed.
		assert_eq!(tracked.canonicalize(&link.join("alias.rs")), real.join("alias.rs"));
	}

	/// A cell's socket reports the tracked files its processes changed at each
	/// flush, snapshots a file heard again after a flush afresh, and goes
	/// once closed.
	#[test]
	fn touch_session_reports_what_its_socket_heard() {
		use std::io::{Read, Write};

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

		let session = TouchSession::open().expect("touch session");
		let sock = PathBuf::from(session.socket_path());
		#[cfg(unix)]
		let mut stream = std::os::unix::net::UnixStream::connect(&sock).expect("connect");
		#[cfg(windows)]
		let mut stream = std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open(&sock)
			.expect("connect");
		let mut send = |name: &str| {
			stream
				.write_all(root.join(name).to_str().expect("UTF-8 path").as_bytes())
				.and_then(|()| stream.write_all(b"\0"))
				.expect("send");
			let mut ack = [0u8];
			stream.read_exact(&mut ack).expect("ack");
			assert_eq!(ack, [1]);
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

		send("notes.md");
		send("build/out.txt");
		write("notes.md", "two\n");
		write("build/out.txt", "b\n");
		assert_eq!(summary(flushed(&session.collector, &session.sink)), change("one\n", "two\n"));

		send("notes.md");
		write("notes.md", "three\n");
		assert_eq!(
			summary(closed(session.server.lock().take(), &session.sink)),
			change("two\n", "three\n")
		);
		#[cfg(unix)]
		assert!(!sock.exists());
	}

	#[test]
	fn resolves_touch_scope_of_a_work_tree() {
		let temp = tempfile::tempdir().expect("temp dir");
		let root = temp.path().join("repo");
		let write = |name: &str, content: &str| {
			let path = root.join(name);
			std::fs::create_dir_all(path.parent().expect("parent")).expect("directory");
			std::fs::write(path, content).expect("write");
		};
		write(".git/HEAD", "ref: refs/heads/main\n");
		write(".gitignore", "dist/\nbuild/\n!build/keep.txt\n*.log\ntarget\n");
		std::fs::create_dir_all(root.join("sub")).expect("directory");
		let text = |path: &Path| path.to_str().expect("utf-8").to_owned();
		let real = text(&real_path(&root).expect("real path"));

		assert!(resolve_touch_scope(text(temp.path())).is_none());

		let scope = resolve_touch_scope(text(&root.join("sub"))).expect("work tree");
		assert_eq!(scope.roots[0], real);
		assert!(scope.skip.iter().any(|name| name == "dist"));
		assert!(scope.skip.iter().any(|name| name == "target"));
		assert!(
			!scope
				.skip
				.iter()
				.any(|name| name == "build" || name.contains('*'))
		);

		#[cfg(unix)]
		{
			let link = temp.path().join("link");
			std::os::unix::fs::symlink(&root, &link).expect("symlink");
			let scope = resolve_touch_scope(text(&link.join("sub"))).expect("work tree");
			assert_eq!(scope.roots[0], real);
			assert!(scope.roots.contains(&text(&link)));
		}
	}
}
