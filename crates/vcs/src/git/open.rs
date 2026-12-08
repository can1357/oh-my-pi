//! Lazy gitoxide handle management for [`GitRepo`](super::GitRepo).
//!
//! Owns the single place a `gix::ThreadSafeRepository` is opened: isolated
//! from ambient `GIT_DIR`/`GIT_INDEX_FILE`-style environment overrides (the
//! wrapper always operates on the discovered repository), while still honoring
//! user/system config for identity and diff settings. Reftable refs are
//! unreadable in-process: [`GitRepo::gix`] refuses such repositories, and only
//! [`GitRepo::gix_objects`] and [`GitRepo::gix_commit`] open them, for work
//! whose refs callers resolve through [`super::cli`].

use gix::{
	open::{Options, Permissions, permissions},
	sec::{Permission, Trust},
};

use super::GitRepo;
use crate::error::{Error, Result};

impl GitRepo {
	/// Thread-local gitoxide repository for this checkout, opening the shared
	/// thread-safe handle on first use.
	///
	/// Errors on reftable repositories: their refs are unreadable in-process
	/// and every operation on them must use the CLI fallback instead.
	pub(crate) fn gix(&self) -> Result<gix::Repository> {
		if self.info().is_reftable {
			return Err(reftable_refused());
		}
		self.gix_objects()
	}

	/// [`Self::gix`] that also opens reftable repositories, for object, index,
	/// config, and filter work. Never read or write a ref through it: on a
	/// reftable repository gitoxide fails on `HEAD` and finds no other ref.
	/// Resolve revisions with [`Self::resolve_ref`]/[`Self::head_sha`] first.
	pub(crate) fn gix_objects(&self) -> Result<gix::Repository> {
		if let Some(repo) = self.gix.get() {
			return Ok(repo.to_thread_local());
		}
		let opened = open_discovered(self, open_options())?;
		// A concurrent open may have won the race; either handle is equivalent.
		let repo = self.gix.get_or_init(move || opened);
		Ok(repo.to_thread_local())
	}

	/// Freshly opened gitoxide repository, bypassing the cached handle.
	///
	/// The cached handle snapshots config and refs at first open; callers that
	/// must observe out-of-band mutations (config writes, remote edits) pay
	/// for a fresh open instead.
	pub(crate) fn gix_fresh(&self) -> Result<gix::Repository> {
		if self.info().is_reftable {
			return Err(reftable_refused());
		}
		Ok(open_discovered(self, open_options())?.to_thread_local())
	}

	/// Freshly opened handle for the commit path, with the `GIT_*` config that
	/// [`commit_open_options`] allows. Never build pathspecs on it. Opens
	/// reftable repositories too: the commit path reads and moves `HEAD`
	/// itself, through the CLI on those (see [`Self::gix_objects`]).
	pub(crate) fn gix_commit(&self) -> Result<gix::Repository> {
		Ok(open_discovered(self, commit_open_options())?.to_thread_local())
	}
}

fn reftable_refused() -> Error {
	Error::backend(
		"git open",
		"reftable repository cannot be opened in-process; use the CLI fallback",
	)
}

/// Open the discovered `.git` entry (directory, or gitfile for linked
/// worktrees and separate git dirs).
///
/// Never pass the checkout root: gix treats any `*.git` path as the metadata
/// directory itself instead of probing `<path>/.git`, so a checkout named
/// `repo.git` would fail to open. The entry also keeps gix deriving the work
/// tree from it, which the resolved `git_dir` alone cannot for separate git
/// dirs.
fn open_discovered(repo: &GitRepo, options: Options) -> Result<gix::ThreadSafeRepository> {
	options
		.open(&repo.info().git_entry_path)
		.map_err(|err| Error::backend("git open", err))
}

/// Load the persisted worktree index straight from disk, reconstructing it from
/// `HEAD^{tree}` (or an empty index when `HEAD` is unborn) if no index file
/// exists.
///
/// Reads bypass gix's shared, mtime-gated index snapshot. The cached
/// [`gix`](GitRepo::gix) handle shares one
/// `SharedFileSnapshot<gix_index::File>` across every thread-local clone and
/// only reloads it when the index file's mtime is *strictly* newer than the
/// snapshot — gix's freshness check is deliberately sub-second-racy (`gix_fs`
/// `recent_snapshot` notes it "relies on sub-section precision or else is a
/// race … up to the caller"). The in-process mutators here write a fresh index
/// within the same mtime tick as the read that populated the snapshot, so a
/// later read through that snapshot would return the pre-mutation index — e.g.
/// a commit right after staging sees an unchanged tree and fails with "nothing
/// to commit, working tree clean". Reading the index from disk makes
/// mutate→read deterministic regardless of filesystem timestamp granularity.
pub(crate) fn load_index_or_head(
	repo: &gix::Repository,
	op: &'static str,
) -> Result<gix::index::File> {
	match repo.open_index() {
		Ok(index) => Ok(index),
		Err(err) if is_missing_index_file(&err) => Ok(repo
			.index_or_load_from_head_or_empty()
			.map_err(|err| Error::backend(op, err))?
			.into_owned()),
		Err(err) => Err(Error::backend(op, err)),
	}
}

fn is_missing_index_file(err: &gix::Error) -> bool {
	err.downcast_any_ref::<gix::index::file::init::OpenError>()
		.is_some_and(|err| err.source.kind() == std::io::ErrorKind::NotFound)
}

/// Load the persisted worktree index straight from disk, falling back to an
/// empty index (never `HEAD^{tree}`) when no index file exists.
///
/// Same snapshot-bypass rationale as [`load_index_or_head`]; the empty-index
/// fallback matches gix's [`index_or_empty`](gix::Repository::index_or_empty).
pub(crate) fn load_index_or_empty(
	repo: &gix::Repository,
	op: &'static str,
) -> Result<gix::index::File> {
	match repo.open_index() {
		Ok(index) => Ok(index),
		Err(err) if is_missing_index_file(&err) => Ok(repo
			.index_or_empty()
			.map_err(|err| Error::backend(op, err))?
			.into_owned_or_cloned()),
		Err(err) => Err(Error::backend(op, err)),
	}
}

/// Start a status query over an explicitly supplied index.
pub(crate) fn status_with_index<'repo>(
	repo: &'repo gix::Repository,
	op: &'static str,
	index: gix::index::File,
) -> Result<gix::status::Platform<'repo, gix::progress::Discard>> {
	Ok(repo
		.status(gix::progress::Discard)
		.map_err(|err| Error::backend(op, err))?
		.index(index.into()))
}

/// Start a status query with an index loaded directly from disk.
///
/// Supplying the index is required even after other read paths bypass the
/// shared snapshot: [`gix::Repository::status`] otherwise reacquires that same
/// mtime-gated snapshot internally.
pub(crate) fn status_with_fresh_index<'repo>(
	repo: &'repo gix::Repository,
	op: &'static str,
) -> Result<gix::status::Platform<'repo, gix::progress::Discard>> {
	status_with_index(repo, op, load_index_or_empty(repo, op)?)
}

/// Open options for repositories the agent operates on.
///
/// - Environment: deny `GIT_*` location/object overrides — operations bind to
///   the discovered repository, mirroring the env-stripping the subprocess
///   wrapper performed. Home/XDG stay allowed so user config resolves.
/// - Config: user/system/git config allowed (identity, diff drivers), without
///   ever executing the git binary for its install-prefix config.
/// - Trust: full. This is a local dev tool operating on the user's own
///   checkout; ownership quarantine would only reject repos the user already
///   chose to work in.
fn open_options() -> Options {
	open_options_with(Permission::Deny)
}

/// [`open_options`] for the commit path (`commitCreate` and its hooks), with
/// `GIT_*` variables allowed as `git commit` allows them: gix reads
/// `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM` and `GIT_CONFIG_NOSYSTEM` under
/// `git_prefix`, so the identity and hooks the user's global config names take
/// effect (#19819). The same gate lets `GIT_*_PATHSPECS` reach every pathspec
/// gix builds, so use this handle only for commit-path config reads; the
/// commit path builds no pathspec.
fn commit_open_options() -> Options {
	open_options_with(Permission::Allow)
}

fn open_options_with(prefix: Permission) -> Options {
	Options::default()
		.permissions(Permissions {
			env:        permissions::Environment {
				xdg_config_home: Permission::Allow,
				home:            Permission::Allow,
				http_transport:  Permission::Deny,
				identity:        Permission::Allow,
				objects:         Permission::Deny,
				git_prefix:      prefix,
				other:           Permission::Deny,
				ssh_prefix:      Permission::Deny,
			},
			config:     permissions::Config::all(),
			attributes: permissions::Attributes::all(),
		})
		.with(Trust::Full)
}

/// The index at `index_path`, or the repository's when `None`; `None` when an
/// alternate index does not exist yet.
pub(crate) fn load_index_at(
	repo: &gix::Repository,
	index_path: Option<&std::path::Path>,
) -> Result<Option<gix::index::File>> {
	let Some(path) = index_path else {
		return load_index_or_head(repo, "git read index").map(Some);
	};
	match std::fs::metadata(path) {
		Ok(_) => gix::index::File::at(
			path,
			repo.object_hash(),
			false,
			gix::index::decode::Options::default(),
		)
		.map(Some)
		.map_err(|err| Error::backend("git read alternate index", err)),
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
		Err(err) => Err(err.into()),
	}
}
