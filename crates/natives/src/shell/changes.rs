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
//! temp directory are never read.

use std::{
	collections::HashMap,
	path::{Path, PathBuf},
	sync::atomic::{AtomicU8, AtomicU64, Ordering},
};

use ignore::{
	Match,
	gitignore::{Gitignore, GitignoreBuilder, gitconfig_excludes_path},
};
use napi::{bindgen_prelude::Buffer, threadsafe_function::ThreadsafeFunctionCallMode};
use omp_vfs::{ChangeSink, FileAccess};
use parking_lot::Mutex;

use super::vfs::{ShellAccess, ShellAccessHandler, ShellFileChange, ShellFileChangeHandler};

/// Bytes of file content one sink reports. Changes past it go unreported, so
/// a script rewriting files in a loop stops paying for the comparison.
const MAX_REPORTED_BYTES: u64 = 64 << 20;

/// Which paths git would track, cached per directory for one sink.
#[derive(Default)]
struct Tracked {
	/// The work tree above each directory asked about, with its shared
	/// rules; `None` outside any.
	trees: HashMap<PathBuf, Option<WorkTree>>,
	/// Each directory's own `.gitignore`; empty where there is none.
	local: HashMap<PathBuf, Gitignore>,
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

impl Tracked {
	/// Whether `path` names a file git would track: in a work tree, outside
	/// `.git`, and not ignored. The nearest `.gitignore` with a rule for the
	/// path decides, then the work tree's shared rules.
	fn holds(&mut self, path: &Path) -> bool {
		if path.components().any(|part| part.as_os_str() == ".git") {
			return false;
		}
		// Respelled without doubled separators or `.` parts, as the work tree
		// root is: the ignore matchers strip their root by bytes and panic on
		// a path they cannot strip it from (`T//repo` under `T/repo`).
		let path: PathBuf = path.components().collect();
		let path = path.as_path();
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
		// Reached through a symlink: its rules cannot be matched by path.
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
		let Ok(path) = path.into_os_string().into_string() else {
			return;
		};
		let bytes = before.as_ref().map_or(0, Vec::len) + after.as_ref().map_or(0, Vec::len);
		self.reported.fetch_add(bytes as u64, Ordering::Relaxed);
		let change =
			ShellFileChange { path, before: before.map(Buffer::from), after: after.map(Buffer::from) };
		// Dropped when the callback's queue is closing: nothing is listening.
		let _ = handler.call(Ok(change), ThreadsafeFunctionCallMode::NonBlocking);
	}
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
}
