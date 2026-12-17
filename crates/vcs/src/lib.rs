//! In-process version control for the coding agent.
//!
//! Collapses the git and Jujutsu CLI wrappers into one Rust interface:
//! - **git** ([`git::GitRepo`]) runs primarily on gitoxide. The git binary
//!   handles credential-bound network transfers, reftable repositories,
//!   whole-worktree status/untracked walks whose resource failures must stay
//!   outside the driving process, and configured commit signing.
//! - **jj** ([`jj::JjWorkspace`]) runs on jj-lib, which shares the same
//!   gitoxide stack for its git backend. No subprocess at all.
//!
//! Discovery ([`GitRepo::discover`], [`JjWorkspace::discover`], [`detect`]) is
//! a pure filesystem walk, cheap enough to call from synchronous render paths.
//!
//! [`GitRepo::discover`]: git::GitRepo::discover
//! [`JjWorkspace::discover`]: jj::JjWorkspace::discover
#![cfg_attr(unix, feature(process_setsid))]

pub mod error;
pub mod git;
pub mod jj;
pub mod types;

use std::{
	path::{Path, PathBuf},
	sync::Arc,
};

pub use error::{Error, Result};
pub use types::*;

/// Capability points where the backends genuinely diverge. Everything else
/// on [`Repo`] is implemented by both backends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Feature {
	/// Index-relative diffs ([`DiffOptions::cached`]). Git only.
	StagedDiff,
	/// Two-revision diffs ([`DiffOptions::base`]/[`DiffOptions::head`]). Git
	/// only.
	RevDiff,
}

impl Feature {
	/// Parse the camelCase feature name used across the N-API boundary.
	pub fn parse(name: &str) -> Option<Self> {
		match name {
			"stagedDiff" => Some(Self::StagedDiff),
			"revDiff" => Some(Self::RevDiff),
			_ => None,
		}
	}
}

/// A discovered repository, dispatching portable operations to its backend.
#[derive(Debug, Clone)]
pub enum Repo {
	/// Git owns the directory (including jj-git colocated workspaces).
	Git(Arc<git::GitRepo>),
	/// Jujutsu owns the directory (its root is strictly deeper than any git
	/// checkout).
	Jj(Arc<jj::JjWorkspace>),
}

impl Repo {
	/// Which VCS backs this repository.
	pub const fn kind(&self) -> VcsKind {
		match self {
			Self::Git(_) => VcsKind::Git,
			Self::Jj(_) => VcsKind::Jj,
		}
	}

	/// Checkout or workspace root.
	pub fn root(&self) -> &Path {
		match self {
			Self::Git(repo) => repo.root(),
			Self::Jj(workspace) => workspace.root(),
		}
	}

	/// Primary checkout or default workspace root.
	pub fn primary_root(&self) -> PathBuf {
		match self {
			Self::Git(repo) => repo.primary_root(),
			Self::Jj(workspace) => workspace.primary_root(),
		}
	}

	/// Path of `dir` relative to the checkout or workspace root.
	pub fn prefix_of(&self, dir: &Path) -> Option<String> {
		match self {
			Self::Git(repo) => repo.prefix_of(dir),
			Self::Jj(workspace) => git::relative_prefix(workspace.root(), dir),
		}
	}

	/// Whether this backend implements `feature`.
	pub const fn supports(&self, feature: Feature) -> bool {
		match self {
			Self::Git(_) => true,
			Self::Jj(_) => match feature {
				Feature::StagedDiff | Feature::RevDiff => false,
			},
		}
	}

	/// Human label for the working copy: branch for git, bookmark or change id
	/// for Jujutsu.
	pub fn label(&self) -> Result<Option<String>> {
		match self {
			Self::Git(repo) => repo.current_branch(),
			Self::Jj(workspace) => workspace.working_copy_label(),
		}
	}

	/// Commit id currently checked out by the working copy.
	pub fn head_id(&self) -> Result<Option<String>> {
		match self {
			Self::Git(repo) => repo.head_sha(),
			Self::Jj(workspace) => workspace.head_id(),
		}
	}

	/// Count the current staged, unstaged, and untracked changes.
	pub fn status_summary(&self) -> Result<StatusSummary> {
		match self {
			Self::Git(repo) => repo.status_summary(),
			Self::Jj(workspace) => workspace.status_summary(),
		}
	}

	/// Render current changes in git porcelain-v1 form.
	pub fn status_porcelain(&self, options: &StatusOptions) -> Result<String> {
		match self {
			Self::Git(repo) => repo.status_porcelain(options),
			Self::Jj(workspace) => workspace.status_porcelain(options),
		}
	}

	/// Render the selected changes as a git-format patch.
	pub fn diff_text(&self, options: &DiffOptions) -> Result<String> {
		match self {
			Self::Git(repo) => repo.diff_text(options),
			Self::Jj(workspace) => {
				require_jj_diff_options(options)?;
				// Jujutsu rendering has no cap to enforce (`JjWorkspace::diff_text`
				// takes no byte budget), so a caller-supplied `max_bytes` or
				// `max_input_bytes` would silently go unhonored here; refuse them
				// instead of pretending to bound memory we cannot bound.
				// `changed_files`/`numstat` below share `require_jj_diff_options`
				// for the cached/base/head checks but never render text, so caps
				// inert for them must not be rejected (see the P2 finding on this
				// validator).
				if options.max_bytes.is_some() || options.max_input_bytes.is_some() {
					return Err(Error::Unsupported {
						operation: "diffMaxBytes",
						backend:   VcsKind::Jj,
					});
				}
				workspace.diff_text(&options.files, true)
			},
		}
	}

	/// Return changed paths, using destination paths for renames.
	pub fn changed_files(&self, options: &DiffOptions) -> Result<Vec<String>> {
		match self {
			Self::Git(repo) => repo.changed_files(options),
			Self::Jj(workspace) => {
				require_jj_diff_options(options)?;
				workspace.changed_files(&options.files, true)
			},
		}
	}

	/// Return per-file added and removed line counts.
	pub fn numstat(&self, options: &DiffOptions) -> Result<Vec<NumstatEntry>> {
		match self {
			Self::Git(repo) => repo.numstat(options),
			Self::Jj(workspace) => {
				require_jj_diff_options(options)?;
				workspace.numstat(&options.files)
			},
		}
	}

	/// Render every working-copy change since the last commit.
	pub fn uncommitted_diff(&self, files: &[String]) -> Result<String> {
		match self {
			Self::Git(repo) => {
				if repo.head_sha()?.is_none() {
					let unstaged = repo
						.diff_text(&DiffOptions { files: files.to_vec(), ..DiffOptions::default() })?;
					let staged = repo.diff_text(&DiffOptions {
						cached: true,
						files: files.to_vec(),
						..DiffOptions::default()
					})?;
					Ok(git::join_patches(&[unstaged, staged]))
				} else {
					repo.diff_text(&DiffOptions {
						base: Some("HEAD".to_owned()),
						files: files.to_vec(),
						..DiffOptions::default()
					})
				}
			},
			Self::Jj(workspace) => workspace.diff_text(files, true),
		}
	}

	/// Return recent commit subjects, newest first.
	pub fn log_subjects(&self, count: usize) -> Result<Vec<String>> {
		match self {
			Self::Git(repo) => repo.log_subjects(count),
			Self::Jj(workspace) => workspace.log_subjects(count),
		}
	}

	/// Return recent commits in compact one-line form.
	pub fn log_onelines(&self, count: usize) -> Result<Vec<String>> {
		match self {
			Self::Git(repo) => repo.log_onelines(count),
			Self::Jj(workspace) => workspace.log_onelines(count),
		}
	}

	/// Read commit identity, parents, author, date, and full message.
	pub fn commit_details(&self, rev: &str) -> Result<CommitDetails> {
		match self {
			Self::Git(repo) => repo.commit_details(rev),
			Self::Jj(workspace) => workspace.commit_details(rev),
		}
	}

	/// List tracked paths, or untracked paths when `others` is true.
	pub fn ls_files(&self, others: bool, exclude_standard: bool) -> Result<Vec<String>> {
		match self {
			Self::Git(repo) => repo.ls_files(others, exclude_standard),
			Self::Jj(workspace) => workspace.ls_files(others),
		}
	}

	/// Filesystem target whose metadata changes when the repository head moves.
	pub fn watch_target(&self) -> PathBuf {
		match self {
			Self::Git(repo) => repo.head_watch_target(),
			Self::Jj(workspace) => workspace.watch_target(),
		}
	}

	/// Access the git-specific handle when this is a git repository.
	pub const fn as_git(&self) -> Option<&Arc<git::GitRepo>> {
		match self {
			Self::Git(repo) => Some(repo),
			Self::Jj(_) => None,
		}
	}

	/// Access the Jujutsu-specific handle when this is a Jujutsu workspace.
	pub const fn as_jj(&self) -> Option<&Arc<jj::JjWorkspace>> {
		match self {
			Self::Git(_) => None,
			Self::Jj(workspace) => Some(workspace),
		}
	}
}

/// Options rejected on every Jujutsu operation: staged diffs and revision
/// ranges have no jj-lib equivalent this backend implements. `max_bytes` is
/// deliberately excluded — it only constrains rendering, so `diff_text`
/// checks it itself and `changed_files`/`numstat` (non-rendering, sharing
/// this validator) must not reject a `DiffOptions` that merely happens to
/// carry a cap meant for a sibling `diff_text` call.
const fn require_jj_diff_options(options: &DiffOptions) -> Result<()> {
	if options.cached {
		return Err(Error::Unsupported { operation: "stagedDiff", backend: VcsKind::Jj });
	}
	if options.base.is_some() || options.head.is_some() {
		return Err(Error::Unsupported { operation: "revDiff", backend: VcsKind::Jj });
	}
	Ok(())
}

/// Detect which VCS owns `dir`.
///
/// Both lookups walk upward; the deeper root wins because it is the tree the
/// user actually works in.
///
/// Colocated jj-git workspaces (same root) resolve to [`Repo::Git`] — git
/// automation is safe there. Returns `Ok(None)` for directories backed by
/// neither tool.
pub fn detect(dir: &Path) -> Result<Option<Repo>> {
	detect_with(dir, git::GitRepo::discover)
}

/// Like [`detect`], but stops at a git directory the walk reaches.
///
/// A bare repository, or a checkout's `.git` directory, is the repository
/// itself, as [`git::GitRepo::discover_with_git_dirs`] finds it, rather than a
/// step toward an enclosing checkout. The result is the nearest repository of
/// either kind around `dir`: a jj workspace kept inside a bare repository's
/// directory is nearer than the bare repository, and a bare repository kept
/// inside a jj workspace is nearer than the workspace. A [`Repo::Git`] found at
/// a git directory has no work tree ([`git::GitRepo::has_worktree`]).
pub fn detect_with_git_dirs(dir: &Path) -> Result<Option<Repo>> {
	detect_with(dir, git::GitRepo::discover_with_git_dirs)
}

/// [`detect`] over a choice of git discovery.
fn detect_with(
	dir: &Path,
	discover_git: fn(&Path) -> Result<Option<git::GitRepo>>,
) -> Result<Option<Repo>> {
	detect_with_backends(dir, discover_git, jj::JjWorkspace::discover, false)
}

fn detect_with_backends(
	dir: &Path,
	discover_git: fn(&Path) -> Result<Option<git::GitRepo>>,
	discover_jj: impl FnOnce(&Path) -> Result<Option<jj::JjWorkspace>>,
	prefer_jj_tie: bool,
) -> Result<Option<Repo>> {
	let jj = match discover_jj(dir) {
		Ok(jj) => jj,
		Err(Error::InaccessibleWorkspace { path, source }) => {
			// A confirmed Git checkout at or below the denied boundary is nearer
			// and remains usable. Operational detection also keeps a resolved Git
			// root unrelated to the spelled boundary. Only a boundary strictly
			// inside the Git checkout makes that repository's ownership
			// indeterminate.
			if let Some(repo) = discover_git(dir)?
				&& (repo.root().starts_with(&path)
					|| (!prefer_jj_tie && !is_strict_descendant(&path, repo.root())))
			{
				return Ok(Some(Repo::Git(Arc::new(repo))));
			}
			return Err(Error::InaccessibleWorkspace { path, source });
		},
		Err(error) => return Err(error),
	};
	let Some(jj) = jj else {
		return Ok(discover_git(dir)?.map(|repo| Repo::Git(Arc::new(repo))));
	};
	match discover_git(dir)? {
		Some(repo)
			if is_strict_descendant(repo.root(), jj.root())
				|| (!prefer_jj_tie && !is_strict_descendant(jj.root(), repo.root())) =>
		{
			Ok(Some(Repo::Git(Arc::new(repo))))
		},
		_ => Ok(Some(Repo::Jj(Arc::new(jj)))),
	}
}

/// Detect which VCS should present `dir` in the status line and footer.
///
/// Same as [`detect`], except equal-root jj+git ties prefer Jujutsu:
/// colocated workspaces resolve to [`Repo::Jj`]. A strictly deeper nested
/// git checkout still wins (it is the tree the user works in), and
/// [`is_pure_jj`] keeps using [`detect`], so git-mutating automation policy
/// is unchanged. Existing [`Repo`] dispatch serves both detectors without a
/// colocated variant: presentation reads the label through the returned
/// backend (status counts stay on the operational handle), while automation
/// keeps the [`detect`] result.
pub fn detect_for_display(dir: &Path) -> Result<Option<Repo>> {
	detect_with_backends(dir, git::GitRepo::discover, jj::JjWorkspace::discover, true)
}

/// Detect a "pure" Jujutsu workspace — one where git-mutating automation has
/// no safe target because jj is the nearest (or only) VCS ancestor.
///
/// Colocated
/// workspaces and git checkouts nested under a jj tree return `false`.
pub fn is_pure_jj(dir: &Path) -> Result<bool> {
	Ok(matches!(detect(dir)?, Some(Repo::Jj(_))))
}

/// Whether `child` is a strict descendant of `ancestor` (equal paths are not).
/// Both must be absolute; the comparison is lexical.
fn is_strict_descendant(child: &Path, ancestor: &Path) -> bool {
	child != ancestor && child.starts_with(ancestor)
}
#[cfg(test)]
mod tests {
	use std::{fs, path::Path, process::Command};

	use super::*;

	// Diff oracles pass `--no-ext-diff`: a developer's `diff.external` (e.g.
	// difftastic) would otherwise replace git's patch with its own output.
	fn run_git(root: &Path, args: &[&str]) -> String {
		let output = Command::new("git")
			.current_dir(root)
			.args(args)
			.output()
			.unwrap();
		assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout).unwrap()
	}

	fn init_git(root: &Path) {
		run_git(root, &["init", "-q"]);
		run_git(root, &["config", "user.name", "VCS Test"]);
		run_git(root, &["config", "user.email", "vcs@example.com"]);
	}

	fn detect_with_jj_probe_error(
		dir: &Path,
		discover_git: fn(&Path) -> Result<Option<git::GitRepo>>,
		blocked: &Path,
		operation: &str,
	) -> Result<Option<Repo>> {
		detect_with_backends(
			dir,
			discover_git,
			|current| {
				jj::JjWorkspace::discover_with(
					current,
					|path| {
						if operation == "metadata" && path == blocked {
							Err(std::io::ErrorKind::PermissionDenied.into())
						} else {
							fs::metadata(path)
						}
					},
					|path| {
						if operation == "read" && path == blocked {
							Err(std::io::ErrorKind::PermissionDenied.into())
						} else {
							fs::read_to_string(path)
						}
					},
				)
			},
			false,
		)
	}

	#[test]
	fn repo_reports_backend_capabilities() {
		let git_dir = tempfile::tempdir().unwrap();
		init_git(git_dir.path());
		let git = detect(git_dir.path()).unwrap().unwrap();
		assert!(git.supports(Feature::StagedDiff));
		assert!(git.supports(Feature::RevDiff));

		let jj_dir = tempfile::tempdir().unwrap();
		fs::create_dir_all(jj_dir.path().join(".jj/repo")).unwrap();
		let jj = detect(jj_dir.path()).unwrap().unwrap();
		assert!(!jj.supports(Feature::StagedDiff));
		assert!(!jj.supports(Feature::RevDiff));
	}

	#[test]
	fn jj_rejects_git_only_diff_options() {
		let temp = tempfile::tempdir().unwrap();
		fs::create_dir_all(temp.path().join(".jj/repo")).unwrap();
		let repo = detect(temp.path()).unwrap().unwrap();

		let staged = repo
			.diff_text(&DiffOptions { cached: true, ..DiffOptions::default() })
			.unwrap_err();
		assert_eq!(staged.kind(), "Unsupported");
		assert!(matches!(staged, Error::Unsupported {
			operation: "stagedDiff",
			backend:   VcsKind::Jj,
		}));

		let revision = repo
			.diff_text(&DiffOptions { base: Some("main".to_owned()), ..DiffOptions::default() })
			.unwrap_err();
		assert_eq!(revision.kind(), "Unsupported");
		assert!(matches!(revision, Error::Unsupported {
			operation: "revDiff",
			backend:   VcsKind::Jj,
		}));

		let capped = repo
			.diff_text(&DiffOptions { max_bytes: Some(1), ..DiffOptions::default() })
			.unwrap_err();
		assert_eq!(capped.kind(), "Unsupported");
		assert!(matches!(capped, Error::Unsupported {
			operation: "diffMaxBytes",
			backend:   VcsKind::Jj,
		}));

		let input_capped = repo
			.diff_text(&DiffOptions { max_input_bytes: Some(1024), ..DiffOptions::default() })
			.unwrap_err();
		assert_eq!(input_capped.kind(), "Unsupported");
		assert!(matches!(input_capped, Error::Unsupported {
			operation: "diffMaxBytes",
			backend:   VcsKind::Jj,
		}));
	}

	#[test]
	fn git_uncommitted_diff_matches_head_with_staged_and_unstaged_changes() {
		let temp = tempfile::tempdir().unwrap();
		init_git(temp.path());
		fs::write(temp.path().join("tracked.txt"), "base\n").unwrap();
		run_git(temp.path(), &["add", "tracked.txt"]);
		run_git(temp.path(), &["commit", "-q", "-m", "base"]);

		fs::write(temp.path().join("tracked.txt"), "base\nunstaged\n").unwrap();
		fs::write(temp.path().join("staged.txt"), "staged\n").unwrap();
		run_git(temp.path(), &["add", "staged.txt"]);

		let expected = run_git(temp.path(), &["diff", "--no-ext-diff", "HEAD"]);
		let actual = detect(temp.path())
			.unwrap()
			.unwrap()
			.uncommitted_diff(&[])
			.unwrap();

		assert_eq!(actual, expected);
	}

	#[test]
	fn display_prefers_jj_on_equal_root_ties() {
		let temp = tempfile::tempdir().unwrap();
		init_git(temp.path());
		fs::create_dir_all(temp.path().join(".jj/repo")).unwrap();
		assert!(matches!(detect(temp.path()).unwrap(), Some(Repo::Git(_))));
		assert!(matches!(detect_for_display(temp.path()).unwrap(), Some(Repo::Jj(_))));
	}

	#[test]
	fn display_matches_detect_for_pure_and_nested_roots() {
		// Pure git.
		let git_dir = tempfile::tempdir().unwrap();
		init_git(git_dir.path());
		assert!(matches!(detect(git_dir.path()).unwrap(), Some(Repo::Git(_))));
		assert!(matches!(detect_for_display(git_dir.path()).unwrap(), Some(Repo::Git(_))));

		// Pure jj.
		let jj_dir = tempfile::tempdir().unwrap();
		fs::create_dir_all(jj_dir.path().join(".jj/repo")).unwrap();
		assert!(matches!(detect(jj_dir.path()).unwrap(), Some(Repo::Jj(_))));
		assert!(matches!(detect_for_display(jj_dir.path()).unwrap(), Some(Repo::Jj(_))));

		// Nested git checkout under an outer jj workspace: the strictly
		// deeper git root still wins in both detectors.
		let outer = tempfile::tempdir().unwrap();
		fs::create_dir_all(outer.path().join(".jj/repo")).unwrap();
		let inner = outer.path().join("sub");
		fs::create_dir_all(&inner).unwrap();
		init_git(&inner);
		assert!(matches!(detect(&inner).unwrap(), Some(Repo::Git(_))));
		assert!(matches!(detect_for_display(&inner).unwrap(), Some(Repo::Git(_))));

		// Jj nested inside an unrelated git checkout: the deeper root wins
		// in both detectors.
		let git_outer = tempfile::tempdir().unwrap();
		init_git(git_outer.path());
		let jj_inner = git_outer.path().join("sub");
		fs::create_dir_all(jj_inner.join(".jj/repo")).unwrap();
		assert!(matches!(detect(&jj_inner).unwrap(), Some(Repo::Jj(_))));
		assert!(matches!(detect_for_display(&jj_inner).unwrap(), Some(Repo::Jj(_))));
	}

	#[cfg(unix)]
	#[test]
	fn detection_prefers_a_resolved_git_root_over_an_unrelated_spelled_jj_root() {
		let temp = tempfile::tempdir().unwrap();
		let jj = temp.path().join("jj");
		let git = temp.path().join("other-git");
		fs::create_dir_all(jj.join(".jj/repo")).unwrap();
		fs::create_dir_all(git.join("src")).unwrap();
		init_git(&git);
		let link = jj.join("link");
		std::os::unix::fs::symlink(git.join("src"), &link).unwrap();

		for found in [detect(&link), detect_with_git_dirs(&link)] {
			let found = found.unwrap().expect("resolved Git repository");
			assert!(
				matches!(&found, Repo::Git(repo) if repo.root() == git),
				"unrelated spelled jj root displaced resolved Git: {found:?}"
			);
		}

		let blocked = jj.join(".jj/repo");
		for discover_git in [git::GitRepo::discover, git::GitRepo::discover_with_git_dirs] {
			let found = detect_with_jj_probe_error(&link, discover_git, &blocked, "metadata")
				.unwrap()
				.expect("resolved Git repository past an unrelated inaccessible jj boundary");
			assert!(
				matches!(&found, Repo::Git(repo) if repo.root() == git),
				"unrelated inaccessible jj boundary rejected resolved Git: {found:?}"
			);
		}
	}

	#[test]
	fn git_dir_detection_rejects_an_inaccessible_nested_jj_boundary() {
		let temp = tempfile::tempdir().unwrap();
		init_git(temp.path());
		let nested = temp.path().join("service");
		let project = nested.join("project");
		fs::create_dir_all(&project).unwrap();
		fs::create_dir(nested.join(".jj")).unwrap();
		let blocked = nested.join(".jj/repo");
		fs::write(&blocked, "../../.jj/repo\n").unwrap();

		for operation in ["metadata", "read"] {
			// A non-root process gets EACCES below a mode-000 `.jj`, or reading a
			// mode-000 repo file. Inject both failures so this also runs as root.
			let found = detect_with_jj_probe_error(
				&project,
				git::GitRepo::discover_with_git_dirs,
				&blocked,
				operation,
			);
			assert!(
				found.is_err(),
				"inaccessible jj {operation} probe fell through to Git: {found:?}"
			);
		}
	}

	#[test]
	fn git_dir_detection_preserves_a_nearer_git_checkout_when_jj_is_inaccessible() {
		let temp = tempfile::tempdir().unwrap();
		let project = temp.path().join("project");
		fs::create_dir(&project).unwrap();
		init_git(&project);
		fs::create_dir(temp.path().join(".jj")).unwrap();
		let blocked = temp.path().join(".jj/repo");
		fs::write(&blocked, "repo\n").unwrap();

		for operation in ["metadata", "read"] {
			let found = detect_with_jj_probe_error(
				&project,
				git::GitRepo::discover_with_git_dirs,
				&blocked,
				operation,
			)
			.unwrap()
			.expect("nearer Git checkout");
			assert!(
				matches!(&found, Repo::Git(repo) if repo.root() == project),
				"jj {operation} error hid the nearer Git checkout"
			);
		}
	}

	#[test]
	fn git_dir_detection_stops_at_a_bare_repository_kept_in_a_checkout() {
		let temp = tempfile::tempdir().unwrap();
		let root = fs::canonicalize(temp.path()).unwrap();
		init_git(&root);
		run_git(&root, &["init", "-q", "--bare", "bare.git"]);
		let bare = root.join("bare.git");
		fs::create_dir_all(root.join("plain/sub")).unwrap();

		// Plain detection climbs past a git directory to the checkout around it;
		// the git-directory-aware one stops there, also for a path below it that
		// does not exist.
		for dir in [bare.clone(), bare.join("refs"), bare.join("no/such/folder")] {
			assert_eq!(detect(&dir).unwrap().unwrap().root(), root);
			let owner = detect_with_git_dirs(&dir).unwrap().unwrap();
			assert!(matches!(&owner, Repo::Git(repo) if !repo.has_worktree()));
			assert_eq!(owner.root(), bare);
		}
		// A folder of the checkout, existing or not, is the checkout's in both.
		for dir in [root.join("plain/sub"), root.join("no/such/folder")] {
			assert_eq!(detect(&dir).unwrap().unwrap().root(), root);
			assert_eq!(detect_with_git_dirs(&dir).unwrap().unwrap().root(), root);
		}
		// Outside any repository neither finds one.
		let outside = tempfile::tempdir().unwrap();
		assert!(detect(outside.path()).unwrap().is_none());
		assert!(detect_with_git_dirs(outside.path()).unwrap().is_none());
	}

	#[test]
	fn git_dir_detection_keeps_the_nearest_of_git_and_jj() {
		let temp = tempfile::tempdir().unwrap();
		let root = fs::canonicalize(temp.path()).unwrap();

		// A bare repository kept inside a jj workspace is nearer than the
		// workspace, which plain detection prefers because it cannot see the
		// bare repository.
		let workspace = root.join("workspace");
		fs::create_dir_all(workspace.join(".jj/repo")).unwrap();
		run_git(&workspace, &["init", "-q", "--bare", "bare.git"]);
		let bare = workspace.join("bare.git");
		assert!(matches!(detect(&bare).unwrap(), Some(Repo::Jj(_))));
		let owner = detect_with_git_dirs(&bare).unwrap().unwrap();
		assert!(matches!(owner, Repo::Git(_)));
		assert_eq!(owner.root(), bare);

		// A jj workspace kept inside a bare repository's directory is nearer than
		// the bare repository, in a checkout that keeps one too.
		let checkout = root.join("checkout");
		fs::create_dir_all(&checkout).unwrap();
		init_git(&checkout);
		run_git(&checkout, &["init", "-q", "--bare", "bare.git"]);
		let kept = checkout.join("bare.git/jj");
		fs::create_dir_all(kept.join(".jj/repo")).unwrap();
		fs::create_dir_all(kept.join("sub")).unwrap();
		for dir in [kept.clone(), kept.join("sub")] {
			assert!(matches!(detect(&dir).unwrap(), Some(Repo::Jj(_))));
			let owner = detect_with_git_dirs(&dir).unwrap().unwrap();
			assert!(matches!(owner, Repo::Jj(_)));
			assert_eq!(owner.root(), kept);
		}

		// A jj workspace kept inside a checkout, and a colocated one, as with
		// `detect`: the strictly deeper root wins, and equal roots are git's.
		let nested = checkout.join("nested");
		fs::create_dir_all(nested.join(".jj/repo")).unwrap();
		assert!(matches!(detect_with_git_dirs(&nested).unwrap(), Some(Repo::Jj(_))));
		fs::create_dir_all(checkout.join(".jj/repo")).unwrap();
		assert!(matches!(detect_with_git_dirs(&checkout).unwrap(), Some(Repo::Git(_))));
	}

	#[test]
	fn git_uncommitted_diff_matches_both_unborn_head_comparisons() {
		let temp = tempfile::tempdir().unwrap();
		init_git(temp.path());
		fs::write(temp.path().join("new.txt"), "staged\n").unwrap();
		run_git(temp.path(), &["add", "new.txt"]);
		fs::write(temp.path().join("new.txt"), "staged\nunstaged\n").unwrap();

		let expected = git::join_patches(&[
			run_git(temp.path(), &["diff", "--no-ext-diff"]),
			run_git(temp.path(), &["diff", "--no-ext-diff", "--cached"]),
		]);
		let actual = detect(temp.path())
			.unwrap()
			.unwrap()
			.uncommitted_diff(&[])
			.unwrap();
		assert_eq!(actual, expected);
	}
}
