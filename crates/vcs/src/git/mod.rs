//! Git backend: gitoxide-powered repository operations.
//!
//! Git subprocesses are reserved for credential-bound network transfers,
//! reftable repositories, whole-worktree status/untracked walks whose resource
//! failures must stay outside the driving process, and commit signing, which
//! must use the user's configured Git signing program.
//!
//! Repository discovery is a pure filesystem walk (no subprocess, no gix open):
//! it mirrors the battle-tested TypeScript walk it replaces — `.git` pointer
//! files, `commondir` indirection, reftable detection — and is cheap enough for
//! synchronous render paths.

mod cli;
mod diff;
mod filter;
mod mutate;
mod open;
mod patch;
mod read;
use std::{
	path::{Path, PathBuf},
	sync::OnceLock,
};

pub use cli::{COMMAND_TIMEOUT, NETWORK_TIMEOUT, OUTPUT_LIMIT_BYTES, SYNC_TIMEOUT, clone};
pub use mutate::detach_git_dir;
pub use patch::{join_patches, validate_hunk_selections};

use crate::{
	error::{Error, Result},
	types::{GitRepoInfo, LinkedWorktree},
};

/// An opened git repository.
///
/// Construction is filesystem-only; the gitoxide handle is opened lazily on
/// first object/index access and shared across threads.
pub struct GitRepo {
	info:           GitRepoInfo,
	/// Lazily opened gitoxide repository. `None` until an operation needs
	/// object database, index, or config access. On a reftable repository it
	/// serves objects and the index only ([`GitRepo::gix_objects`]); refs
	/// route through the CLI.
	pub(crate) gix: OnceLock<gix::ThreadSafeRepository>,
}

impl std::fmt::Debug for GitRepo {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("GitRepo")
			.field("info", &self.info)
			.finish_non_exhaustive()
	}
}

impl GitRepo {
	/// Discover the repository containing `dir` by walking toward the root.
	///
	/// A `.git` entry only counts when its resolved git dir contains `HEAD`;
	/// unpopulated `.git` directories are skipped, as `git rev-parse` does.
	/// Returns `Ok(None)` when `dir` is outside any git repository, or when a
	/// `.git` marker or its metadata is unreadable due to permissions (matching
	/// the historical wrapper, which treated that as "not a repo" rather than
	/// an error). An inaccessible nested boundary ends the walk instead of
	/// adopting an enclosing repository.
	pub fn discover(dir: &Path) -> Result<Option<Self>> {
		let Some(info) = discover_info(dir)? else {
			return Ok(None);
		};
		Ok(Some(Self { info, gix: OnceLock::new() }))
	}

	/// Like [`GitRepo::discover`], but a git directory the walk reaches — a
	/// bare repository, or a checkout's `.git` directory — is the repository
	/// itself, as git discovers it, rather than a step toward an enclosing
	/// checkout. Such a repository has no work tree
	/// ([`GitRepo::has_worktree`]); callers use it only for operations that
	/// need none, such as [`GitRepo::worktree_add`].
	pub fn discover_with_git_dirs(dir: &Path) -> Result<Option<Self>> {
		let Some(info) = discover_info_with(dir, true)? else {
			return Ok(None);
		};
		Ok(Some(Self { info, gix: OnceLock::new() }))
	}

	/// Whether the repository has a work tree here: false when discovery
	/// stopped at a git directory ([`GitRepo::discover_with_git_dirs`]).
	pub fn has_worktree(&self) -> bool {
		self.info.repo_root != self.info.git_dir
	}

	/// Like [`GitRepo::discover`], but errors with [`Error::NotARepository`]
	/// when `dir` is outside any repository.
	pub fn require(dir: &Path) -> Result<Self> {
		Self::discover(dir)?.ok_or_else(|| Error::NotARepository { path: dir.to_owned() })
	}

	/// Resolved repository metadata.
	pub const fn info(&self) -> &GitRepoInfo {
		&self.info
	}

	/// Checkout root (may be a linked worktree root).
	pub fn root(&self) -> &Path {
		&self.info.repo_root
	}

	/// Primary checkout root, or the shared common dir for bare-repo worktrees.
	pub fn primary_root(&self) -> PathBuf {
		if self
			.info
			.common_dir
			.file_name()
			.is_some_and(|name| name == ".git")
		{
			return self
				.info
				.common_dir
				.parent()
				.unwrap_or(&self.info.common_dir)
				.to_owned();
		}
		if self.is_linked_worktree() {
			return self.info.common_dir.clone();
		}
		self.info.repo_root.clone()
	}

	/// Linked-worktree metadata, or `None` for the primary checkout.
	pub fn linked_worktree(&self) -> Option<LinkedWorktree> {
		if !self.is_linked_worktree() {
			return None;
		}
		Some(LinkedWorktree {
			root:         self.info.repo_root.clone(),
			primary_root: self.primary_root(),
			registered:   entry_lists_checkout(&self.info.git_dir, &self.info.git_entry_path),
		})
	}

	/// Whether this checkout is a linked worktree sharing a primary repo's
	/// metadata through a `commondir` pointer file.
	pub fn is_linked_worktree(&self) -> bool {
		self.info.git_dir != self.info.common_dir && self.info.git_dir.join("commondir").is_file()
	}

	/// Whether refs live in the reftable format. Operations on such repos fall
	/// back to the git CLI for ref access.
	pub const fn is_reftable(&self) -> bool {
		self.info.is_reftable
	}

	/// Path of `dir` relative to the checkout root with a trailing slash —
	/// `git rev-parse --show-prefix` equivalent. Empty for the root itself;
	/// `None` when `dir` is outside the checkout.
	pub fn prefix_of(&self, dir: &Path) -> Option<String> {
		relative_prefix(&self.info.repo_root, dir)
	}
}

/// Pin the worktree index mtime to reproduce same-tick snapshot races in tests.
#[cfg(test)]
pub(crate) fn pin_index_mtime(repo: &GitRepo) {
	let pinned = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
	std::fs::File::options()
		.write(true)
		.open(repo.info().git_dir.join("index"))
		.expect("open index")
		.set_modified(pinned)
		.expect("pin index mtime");
}
/// Discover repository metadata for `dir` without opening gitoxide.
///
/// The walk goes up `dir`'s real path, as git does: a shell reports the
/// directory it reached through a symbolic link (`$PWD`), whose parents as
/// spelled may lie outside the checkout the link leads into, or in another
/// one. The repository found comes back as spelled only when the spelled
/// walk reaches the same checkout root.
pub fn discover_info(dir: &Path) -> Result<Option<GitRepoInfo>> {
	discover_info_with(dir, false)
}

/// [`discover_info`], also stopping at a git directory when `git_dirs` is set.
fn discover_info_with(dir: &Path, git_dirs: bool) -> Result<Option<GitRepoInfo>> {
	let spelled = std::path::absolute(dir)?;
	let real = match std::fs::canonicalize(&spelled) {
		Ok(real) if real != spelled => real,
		_ => return walk_up(spelled, git_dirs),
	};
	let Some(found) = walk_up(real, git_dirs)? else {
		return Ok(None);
	};
	if let Ok(Some(as_spelled)) = walk_up(spelled, git_dirs)
		&& std::fs::canonicalize(&as_spelled.repo_root).is_ok_and(|root| root == found.repo_root)
	{
		return Ok(Some(as_spelled));
	}
	Ok(Some(found))
}

/// The repository holding `current` (an absolute path), up its parents as
/// spelled. With `git_dirs`, a git directory on the way (git's
/// `is_git_directory`) is the repository, with no work tree.
fn walk_up(current: PathBuf, git_dirs: bool) -> Result<Option<GitRepoInfo>> {
	walk_up_with(current, git_dirs, |path| std::fs::metadata(path))
}

fn walk_up_with(
	mut current: PathBuf,
	git_dirs: bool,
	metadata: impl Fn(&Path) -> std::io::Result<std::fs::Metadata>,
) -> Result<Option<GitRepoInfo>> {
	let info = |repo_root: PathBuf, git_entry_path: PathBuf, git_dir: PathBuf| {
		let common_dir = resolve_common_dir(&git_dir);
		let is_reftable = read_optional(&common_dir.join("config"))
			.is_some_and(|config| config_has_reftable(&config));
		GitRepoInfo {
			repo_root,
			git_entry_path,
			head_path: git_dir.join("HEAD"),
			git_dir,
			common_dir,
			is_reftable,
		}
	};
	loop {
		let git_entry_path = current.join(".git");
		// An absent or invalid marker is skipped, as git does. Permission
		// failures are different: an inaccessible repository here must not be
		// mistaken for a folder of an enclosing repository.
		match git_dir_at(&git_entry_path, |p| match metadata(p) {
			Ok(meta) => Ok(Some(meta)),
			Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => Err(err),
			Err(_) => Ok(None),
		}) {
			Ok(Some(git_dir)) => return Ok(Some(info(current, git_entry_path, git_dir))),
			Ok(None) => {},
			Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => return Ok(None),
			Err(err) => return Err(err.into()),
		}
		if git_dirs {
			match is_git_directory_with(&current, &metadata) {
				Ok(true) => return Ok(Some(info(current.clone(), current.clone(), current))),
				Ok(false) => {},
				Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => return Ok(None),
				Err(err) => return Err(err.into()),
			}
		}
		if !current.pop() {
			return Ok(None);
		}
	}
}

/// Probe just `dir` for a worktree root, without climbing its ancestors,
/// reading the index or opening a repository. Linked worktrees return the
/// shared metadata directory containing `info/exclude`.
pub fn worktree_common_dir_at(dir: &Path) -> std::io::Result<Option<PathBuf>> {
	Ok(git_dir_at(&dir.join(".git"), metadata_at)?.map(|git_dir| resolve_common_dir(&git_dir)))
}

/// Whether `dir` is itself a git directory, as git's `is_git_directory`
/// decides: a `HEAD` file plus `objects` and `refs` directories in its common
/// dir (itself, unless it is a linked worktree's admin directory).
fn is_git_directory_with(
	dir: &Path,
	metadata: &impl Fn(&Path) -> std::io::Result<std::fs::Metadata>,
) -> std::io::Result<bool> {
	match metadata(&dir.join("HEAD")) {
		Ok(meta) if meta.is_file() => {},
		Ok(_) => return Ok(false),
		Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => return Err(err),
		Err(_) => return Ok(false),
	}
	let common = resolve_common_dir(dir);
	for entry in ["objects", "refs"] {
		match metadata(&common.join(entry)) {
			Ok(meta) if meta.is_dir() => {},
			Ok(_) => return Ok(false),
			Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => return Err(err),
			Err(_) => return Ok(false),
		}
	}
	Ok(true)
}

fn metadata_at(path: &Path) -> std::io::Result<Option<std::fs::Metadata>> {
	match std::fs::metadata(path) {
		Ok(meta) => Ok(Some(meta)),
		Err(err)
			if matches!(
				err.kind(),
				std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
			) =>
		{
			Ok(None)
		},
		Err(err) => Err(err),
	}
}

/// Resolve a directory or gitfile marker. An empty `.git` is not a
/// repository; a fresh checkout with an unborn HEAD is.
fn git_dir_at(
	git_entry: &Path,
	metadata: impl Fn(&Path) -> std::io::Result<Option<std::fs::Metadata>>,
) -> std::io::Result<Option<PathBuf>> {
	let Some(meta) = metadata(git_entry)? else {
		return Ok(None);
	};
	let git_dir = if meta.is_dir() {
		git_entry.to_owned()
	} else if meta.is_file() {
		let content = std::fs::read_to_string(git_entry)?;
		let Some(target) = parse_gitdir_pointer(&content) else {
			return Ok(None);
		};
		normalize_path(&git_entry.with_file_name(target))
	} else {
		return Ok(None);
	};
	Ok(metadata(&git_dir.join("HEAD"))?
		.is_some_and(|m| m.is_file())
		.then_some(git_dir))
}

/// Parse the `gitdir: <path>` pointer written into linked-worktree `.git`
/// files.
fn parse_gitdir_pointer(content: &str) -> Option<&str> {
	let rest = content.trim().strip_prefix("gitdir:")?;
	let target = rest.trim();
	(!target.is_empty()).then_some(target)
}

/// `path` with the directory that holds it resolved through symlinks and its
/// last component left as spelled. A symlink named `.git` that points into
/// another checkout is an alias of that checkout's file, not the file itself,
/// so resolving the last component as well would make the two compare equal.
fn resolve_parent(path: &Path) -> PathBuf {
	path
		.parent()
		.zip(path.file_name())
		.and_then(|(parent, name)| Some(std::fs::canonicalize(parent).ok()?.join(name)))
		.unwrap_or_else(|| normalize_path(path))
}

/// Whether the worktree entry `admin` (`<common dir>/worktrees/<id>`) lists the
/// checkout whose `.git` file is `git_entry`: the entry's `gitdir` file records
/// that file. A relative `gitdir` (git writes one with
/// `worktree.useRelativePaths`) is joined to the entry's directory, as git
/// joins it. The two compare by the directory that holds each file, resolved
/// through symlinks, so a link to the checkout directory is the checkout, and a
/// link to its `.git` file is not.
fn entry_lists_checkout(admin: &Path, git_entry: &Path) -> bool {
	let Ok(recorded) = std::fs::read_to_string(admin.join("gitdir")) else {
		return false;
	};
	resolve_parent(&admin.join(recorded.trim())) == resolve_parent(git_entry)
}

/// The worktree entry a checkout's `.git` file points to, when that entry
/// lists the checkout back.
fn registered_admin(git_entry: &Path) -> Result<Option<PathBuf>> {
	let text = std::fs::read_to_string(git_entry)?;
	let Some(target) = parse_gitdir_pointer(&text) else {
		return Ok(None);
	};
	let admin = normalize_path(
		&git_entry
			.parent()
			.unwrap_or_else(|| Path::new("."))
			.join(target),
	);
	Ok(entry_lists_checkout(&admin, git_entry).then_some(admin))
}

fn resolve_common_dir(git_dir: &Path) -> PathBuf {
	match read_optional(&git_dir.join("commondir")) {
		Some(content) => {
			let relative = content.trim();
			if relative.is_empty() {
				git_dir.to_owned()
			} else {
				normalize_path(&git_dir.join(relative))
			}
		},
		None => git_dir.to_owned(),
	}
}

fn read_optional(path: &Path) -> Option<String> {
	std::fs::read_to_string(path).ok()
}

/// Lexically normalize `.`/`..` segments without touching the filesystem, so
/// relative `gitdir`/`commondir` pointers resolve the same way git does.
pub(crate) fn normalize_path(path: &Path) -> PathBuf {
	let mut out = PathBuf::new();
	for component in path.components() {
		match component {
			std::path::Component::CurDir => {},
			std::path::Component::ParentDir => {
				if !out.pop() {
					out.push(component);
				}
			},
			other => out.push(other),
		}
	}
	out
}
/// Return `dir` relative to `root` with a trailing slash.
pub(crate) fn relative_prefix(root: &Path, dir: &Path) -> Option<String> {
	let absolute = std::path::absolute(dir).ok()?;
	let relative = absolute.strip_prefix(root).ok()?;
	if relative.is_empty() {
		return Some(String::new());
	}
	let mut prefix = relative
		.to_string_lossy()
		.replace(std::path::MAIN_SEPARATOR, "/");
	prefix.push('/');
	Some(prefix)
}

/// Whether a git config file selects the reftable ref storage.
///
/// Minimal INI scan of `[extensions] refstorage`, honoring quoted values and
/// `;`/`#` comments outside quotes — enough to classify a repo without a full
/// config parser (reftable repos never reach gitoxide, so its parser is not
/// available for them by construction).
fn config_has_reftable(content: &str) -> bool {
	let mut in_extensions = false;
	for line in content.lines() {
		let line = strip_config_comment(line);
		let line = line.trim();
		if let Some(section) = line.strip_circumfix('[', ']') {
			in_extensions = section.trim().eq_ignore_ascii_case("extensions");
			continue;
		}
		if !in_extensions {
			continue;
		}
		let Some((key, value)) = line.split_once('=') else {
			continue;
		};
		if !key.trim().eq_ignore_ascii_case("refstorage") {
			continue;
		}
		let mut value = value.trim();
		if let Some(inner) = value.strip_circumfix('"', '"') {
			value = inner.trim();
		}
		let value = value.to_ascii_lowercase();
		if value == "reftable" || value.starts_with("reftable:") {
			return true;
		}
	}
	false
}

/// Truncate a config line at the first `;`/`#` outside double quotes.
fn strip_config_comment(line: &str) -> &str {
	let mut in_quotes = false;
	for (index, ch) in line.char_indices() {
		match ch {
			'"' => in_quotes = !in_quotes,
			';' | '#' if !in_quotes => return &line[..index],
			_ => {},
		}
	}
	line
}

#[cfg(test)]
mod tests {
	use std::{fs, process::Command};

	use super::*;

	fn run_git(root: &Path, args: &[&str]) {
		let output = Command::new("git")
			.current_dir(root)
			.args(args)
			.output()
			.unwrap();
		assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	}

	#[test]
	fn reftable_detection_honors_quotes_and_comments() {
		assert!(config_has_reftable("[extensions]\n\trefStorage = reftable\n"));
		assert!(config_has_reftable("[extensions]\nrefstorage = \"reftable\" ; comment\n"));
		assert!(!config_has_reftable("[extensions]\nrefstorage = files\n"));
		assert!(!config_has_reftable("[core]\nrefstorage = reftable\n"));
		assert!(!config_has_reftable("[extensions]\n# refstorage = reftable\n"));
	}

	#[test]
	fn gitdir_pointer_parsing() {
		assert_eq!(
			parse_gitdir_pointer("gitdir: /a/b/.git/worktrees/x\n"),
			Some("/a/b/.git/worktrees/x")
		);
		assert_eq!(parse_gitdir_pointer("gitdir:../relative"), Some("../relative"));
		assert_eq!(parse_gitdir_pointer("not a pointer"), None);
		assert_eq!(parse_gitdir_pointer("gitdir:   "), None);
	}

	#[test]
	fn discovery_ignores_an_empty_dot_git_directory() {
		let temp = tempfile::tempdir().unwrap();
		let fence = temp.path().join("fence");
		fs::create_dir_all(fence.join(".git")).unwrap();
		let project = fence.join("project");
		fs::create_dir_all(&project).unwrap();

		// `git rev-parse` walks past a `.git` directory without `HEAD`; with no
		// repository above the temp dir, discovery must come up empty instead of
		// adopting the fence and failing later on the missing `HEAD`.
		let found = discover_info(&project).unwrap();
		assert!(found.is_none(), "unpopulated `.git` reported as a repository: {found:?}");
	}

	#[test]
	fn discovery_walks_past_an_empty_dot_git_to_the_enclosing_repository() {
		let temp = tempfile::tempdir().unwrap();
		run_git(temp.path(), &["init", "-q", "-b", "main"]);
		let fence = temp.path().join("fence");
		fs::create_dir_all(fence.join(".git")).unwrap();
		let project = fence.join("project");
		fs::create_dir_all(&project).unwrap();

		let info = discover_info(&project)
			.unwrap()
			.expect("enclosing repository");
		assert_eq!(info.repo_root, std::path::absolute(temp.path()).unwrap());
		assert_eq!(info.git_dir, info.repo_root.join(".git"));
	}

	#[cfg(unix)]
	#[test]
	fn discovery_walks_past_a_cyclic_marker_but_exact_probes_are_inconclusive() {
		let temp = tempfile::tempdir().unwrap();
		fs::create_dir(temp.path().join(".git")).unwrap();
		fs::write(temp.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
		let nested = temp.path().join("nested");
		fs::create_dir(&nested).unwrap();
		std::os::unix::fs::symlink(".git", nested.join(".git")).unwrap();

		assert!(worktree_common_dir_at(&nested).is_err());
		let info = discover_info(&nested).unwrap().expect("enclosing checkout");
		assert_eq!(info.repo_root, std::path::absolute(temp.path()).unwrap());
	}

	#[test]
	fn discovery_rejects_an_inaccessible_nested_repository_boundary() {
		let temp = tempfile::tempdir().unwrap();
		run_git(temp.path(), &["init", "-q", "-b", "main"]);
		let nested = temp.path().join("service");
		let project = nested.join("project");
		fs::create_dir_all(&project).unwrap();
		fs::create_dir(nested.join(".git")).unwrap();
		let blocked = nested.join(".git/HEAD");
		fs::write(&blocked, "ref: refs/heads/main\n").unwrap();

		// A non-root process gets EACCES for HEAD below a mode-000 `.git`. Inject
		// that metadata failure so this regression also runs as root.
		let found = walk_up_with(project, true, |path| {
			if path == blocked {
				Err(std::io::ErrorKind::PermissionDenied.into())
			} else {
				fs::metadata(path)
			}
		})
		.unwrap();
		assert!(
			found.is_none(),
			"inaccessible nested repository fell through to the parent: {found:?}"
		);
	}

	#[test]
	fn discovery_rejects_an_inaccessible_bare_repository_boundary() {
		let temp = tempfile::tempdir().unwrap();
		run_git(temp.path(), &["init", "-q", "-b", "main"]);
		let bare = temp.path().join("cache.git");
		fs::create_dir_all(bare.join("objects")).unwrap();
		fs::create_dir_all(bare.join("refs")).unwrap();
		fs::write(bare.join("HEAD"), "ref: refs/heads/main\n").unwrap();

		for component in ["objects", "refs"] {
			let blocked = bare.join(component);
			let found = walk_up_with(bare.clone(), true, |path| {
				if path == blocked {
					Err(std::io::ErrorKind::PermissionDenied.into())
				} else {
					fs::metadata(path)
				}
			})
			.unwrap();
			assert!(
				found.is_none(),
				"inaccessible bare {component} probe fell through to the parent: {found:?}"
			);
		}
	}

	#[test]
	fn discovery_ignores_a_gitfile_whose_target_has_no_head() {
		let temp = tempfile::tempdir().unwrap();
		let fence = temp.path().join("fence");
		let project = fence.join("project");
		fs::create_dir_all(&project).unwrap();
		fs::create_dir_all(fence.join("store")).unwrap();
		fs::write(fence.join(".git"), "gitdir: store\n").unwrap();

		let found = discover_info(&project).unwrap();
		assert!(
			found.is_none(),
			"gitfile to an unpopulated directory reported as a repository: {found:?}"
		);
	}

	#[test]
	fn discovery_accepts_a_fresh_repository_with_an_unborn_head() {
		let temp = tempfile::tempdir().unwrap();
		run_git(temp.path(), &["init", "-q", "-b", "main"]);
		let nested = temp.path().join("src");
		fs::create_dir_all(&nested).unwrap();

		let info = discover_info(&nested).unwrap().expect("primary checkout");
		let root = std::path::absolute(temp.path()).unwrap();
		assert_eq!(info.repo_root, root);
		assert_eq!(info.git_dir, root.join(".git"));
		assert_eq!(info.common_dir, info.git_dir);
		assert!(info.head_path.is_file());
		assert!(
			!GitRepo::discover(&nested)
				.unwrap()
				.unwrap()
				.is_linked_worktree()
		);
	}

	#[cfg(unix)]
	#[test]
	fn discovery_follows_a_symlink_into_a_checkouts_subdirectory() {
		let temp = tempfile::tempdir().unwrap();
		let repo = temp.path().join("monorepo");
		fs::create_dir_all(repo.join("projects/app")).unwrap();
		run_git(&repo, &["init", "-q", "-b", "main"]);
		// `cd ~/app` through `~/app -> ~/monorepo/projects/app`: the shell's
		// `$PWD` keeps the link, whose parents hold no `.git`.
		let link = temp.path().join("app");
		std::os::unix::fs::symlink(repo.join("projects/app"), &link).unwrap();

		let info = discover_info(&link)
			.unwrap()
			.expect("the checkout the link leads into");
		assert_eq!(info.repo_root, fs::canonicalize(&repo).unwrap());
	}

	#[cfg(unix)]
	#[test]
	fn discovery_through_a_symlink_into_another_checkout_finds_that_checkout() {
		let temp = tempfile::tempdir().unwrap();
		let a = temp.path().join("repos/A");
		let b = temp.path().join("repos/B");
		fs::create_dir_all(&a).unwrap();
		fs::create_dir_all(b.join("subdir")).unwrap();
		run_git(&a, &["init", "-q", "-b", "main"]);
		run_git(&b, &["init", "-q", "-b", "main"]);
		// `cd /repos/A/link` through `link -> /repos/B/subdir`: the spelled
		// parents reach A, but the shell works in B, as git sees it.
		let link = a.join("link");
		std::os::unix::fs::symlink(b.join("subdir"), &link).unwrap();

		let info = discover_info(&link)
			.unwrap()
			.expect("the checkout the link leads into");
		assert_eq!(info.repo_root, fs::canonicalize(&b).unwrap());
		let info = discover_info(&a).unwrap().expect("checkout A");
		assert_eq!(
			info.repo_root,
			std::path::absolute(&a).unwrap(),
			"spelled when it is the same checkout"
		);
	}

	#[test]
	fn discovery_accepts_a_linked_worktree_gitfile() {
		let temp = tempfile::tempdir().unwrap();
		let main = temp.path().join("main");
		fs::create_dir_all(&main).unwrap();
		run_git(&main, &["init", "-q", "-b", "main"]);
		run_git(&main, &["config", "user.name", "VCS Test"]);
		run_git(&main, &["config", "user.email", "vcs@example.com"]);
		run_git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
		let linked = temp.path().join("linked");
		run_git(&main, &["worktree", "add", "-q", linked.to_str().unwrap(), "-b", "wt"]);
		assert!(linked.join(".git").is_file(), "linked worktree `.git` is a gitfile");

		let info = discover_info(&linked).unwrap().expect("linked worktree");
		assert_eq!(info.repo_root, std::path::absolute(&linked).unwrap());
		assert!(info.head_path.is_file());
		assert_ne!(info.git_dir, info.common_dir);
		assert!(
			GitRepo::discover(&linked)
				.unwrap()
				.unwrap()
				.is_linked_worktree()
		);
	}

	/// The repository lists a worktree it made, also after `git worktree move`,
	/// when its entry records a relative `gitdir`, and when the checkout is
	/// reached through a symlink to its directory. It does not list a copy of
	/// a worktree, one moved without `git worktree move` (its entry still
	/// records the old place), one whose entry records nothing, nor a
	/// directory whose `.git` is a symlink to a listed worktree's `.git` file.
	/// `registered_admin` agrees with `linked_worktree().registered`.
	#[test]
	fn linked_worktree_reports_whether_the_repository_lists_it() {
		let temp = tempfile::tempdir().unwrap();
		let main = temp.path().join("main");
		fs::create_dir_all(&main).unwrap();
		run_git(&main, &["init", "-q", "-b", "main"]);
		run_git(&main, &["config", "user.name", "VCS Test"]);
		run_git(&main, &["config", "user.email", "vcs@example.com"]);
		run_git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
		let add = |name: &str| {
			let path = temp.path().join(name);
			run_git(&main, &["worktree", "add", "-q", path.to_str().unwrap(), "-b", name]);
			path
		};
		let registered = |dir: &Path| {
			GitRepo::discover(dir)
				.unwrap()
				.expect("checkout")
				.linked_worktree()
				.expect("linked worktree")
				.registered
		};

		let listed = add("listed");
		assert!(registered(&listed));
		let by_git = temp.path().join("moved-by-git");
		run_git(&main, &["worktree", "move", listed.to_str().unwrap(), by_git.to_str().unwrap()]);
		assert!(registered(&by_git));

		// A checkout reached through a symlink is the checkout its entry
		// records, and so is one the entry records through a symlink.
		#[cfg(unix)]
		{
			let link = temp.path().join("moved-by-git-link");
			std::os::unix::fs::symlink(&by_git, &link).unwrap();
			assert!(registered(&link));
			let record = main.join(".git/worktrees/listed/gitdir");
			let original = fs::read_to_string(&record).unwrap();
			fs::write(&record, format!("{}\n", link.join(".git").display())).unwrap();
			assert!(registered(&by_git));
			fs::write(&record, original).unwrap();
		}

		// A directory whose `.git` is a symlink to a listed worktree's `.git` is
		// an alias of that file, not the checkout the entry records.
		#[cfg(unix)]
		{
			let alias = temp.path().join("gitfile-alias");
			fs::create_dir(&alias).unwrap();
			std::os::unix::fs::symlink(by_git.join(".git"), alias.join(".git")).unwrap();
			assert!(!registered(&alias));
			assert!(registered_admin(&alias.join(".git")).unwrap().is_none());
		}

		// The entry is `main/.git/worktrees/relative`: four `..` reach the
		// directory that holds both checkouts.
		let relative = add("relative");
		fs::write(main.join(".git/worktrees/relative/gitdir"), "../../../../relative/.git\n")
			.unwrap();
		assert!(registered(&relative));
		assert!(registered_admin(&relative.join(".git")).unwrap().is_some());

		let copy = temp.path().join("copy");
		fs::create_dir(&copy).unwrap();
		fs::copy(relative.join(".git"), copy.join(".git")).unwrap();
		assert!(!registered(&copy));
		assert!(registered_admin(&copy.join(".git")).unwrap().is_none());

		let moved_from = add("moved-from");
		let moved = temp.path().join("moved");
		fs::rename(&moved_from, &moved).unwrap();
		assert!(!registered(&moved));

		let no_record = add("no-record");
		fs::remove_file(main.join(".git/worktrees/no-record/gitdir")).unwrap();
		assert!(!registered(&no_record));
	}

	#[test]
	fn gix_opens_checkouts_whose_directory_name_ends_in_dot_git() {
		let temp = tempfile::tempdir().unwrap();
		let main = temp.path().join("repo.git");
		fs::create_dir_all(&main).unwrap();
		run_git(&main, &["init", "-q", "-b", "main"]);
		run_git(&main, &["config", "user.name", "VCS Test"]);
		run_git(&main, &["config", "user.email", "vcs@example.com"]);
		run_git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
		let linked = temp.path().join("linked.git");
		run_git(&main, &["worktree", "add", "-q", linked.to_str().unwrap(), "-b", "wt"]);

		// gix treats a `*.git` path as the metadata directory itself, so the
		// checkout root must never be handed to it in place of the `.git` entry.
		for (root, git_dir) in
			[(&main, main.join(".git")), (&linked, main.join(".git/worktrees/linked.git"))]
		{
			let repo = GitRepo::discover(root).unwrap().expect("checkout");
			for opened in [repo.gix().unwrap(), repo.gix_fresh().unwrap()] {
				assert_eq!(
					fs::canonicalize(opened.git_dir()).unwrap(),
					fs::canonicalize(&git_dir).unwrap()
				);
				assert_eq!(
					fs::canonicalize(opened.workdir().expect("non-bare checkout")).unwrap(),
					fs::canonicalize(root).unwrap()
				);
				opened.head_id().expect("HEAD resolves");
			}
		}
	}
}
