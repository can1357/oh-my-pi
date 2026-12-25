//! Lazy gitoxide handle management for [`GitRepo`](super::GitRepo).
//!
//! Owns the single place a `gix::ThreadSafeRepository` is opened: isolated
//! from ambient `GIT_DIR`/`GIT_INDEX_FILE`-style environment overrides (the
//! wrapper always operates on the discovered repository), while still honoring
//! user/system config for identity and diff settings. gitoxide cannot read
//! reftable references: a reftable repository opens only for object-database
//! and index work ([`GitRepo::gix_objects`], [`GitRepo::gix_commit`]), and
//! every ref or revision on it resolves through [`super::cli`].

use gix::{
	open::{Options, Permissions, permissions},
	sec::{Permission, Trust},
};

use super::{GitRepo, cli};
use crate::error::{Error, Result};

impl GitRepo {
	/// Thread-local gitoxide repository for this checkout, opening the shared
	/// thread-safe handle on first use.
	///
	/// Errors on reftable repositories: they are unreadable in-process and
	/// every operation on them must use the CLI fallback instead.
	pub(crate) fn gix(&self) -> Result<gix::Repository> {
		if self.info().is_reftable {
			return Err(Error::backend(
				"git open",
				"reftable repository cannot be opened in-process; use the CLI fallback",
			));
		}
		self.gix_objects()
	}

	/// [`gix`](Self::gix) for work on objects and index files alone, which
	/// opens reftable repositories too. gitoxide sees none of their refs, so
	/// code on this handle must never resolve a ref or revision through it:
	/// use [`resolve_ref`](Self::resolve_ref) / [`head_sha`](Self::head_sha).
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
		self.open_fresh(open_options())
	}

	/// Freshly opened handle for the commit path, with the `GIT_*` config that
	/// [`commit_open_options`] allows. Never build pathspecs on it. Opens
	/// reftable repositories like [`gix_objects`](Self::gix_objects): the
	/// commit path reads and moves `HEAD` through the backend-aware helpers.
	pub(crate) fn gix_commit(&self) -> Result<gix::Repository> {
		Ok(open_discovered(self, commit_open_options())?.to_thread_local())
	}

	fn open_fresh(&self, options: Options) -> Result<gix::Repository> {
		if self.info().is_reftable {
			return Err(Error::backend(
				"git open",
				"reftable repository cannot be opened in-process; use the CLI fallback",
			));
		}
		Ok(open_discovered(self, options)?.to_thread_local())
	}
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
/// exists. A reftable repository's `HEAD` resolves through the CLI.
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
		Err(err) if is_missing_index_file(&err) => {
			// gitoxide cannot read a reftable `HEAD`: its stub names
			// `refs/heads/.invalid`.
			let reftable = repo
				.config_snapshot()
				.string("extensions.refStorage")
				.is_some_and(|value| value.eq_ignore_ascii_case(b"reftable"));
			if !reftable {
				return Ok(repo
					.index_or_load_from_head_or_empty()
					.map_err(|err| Error::backend(op, err))?
					.into_owned());
			}
			match reftable_head_tree(repo)? {
				Some(tree) => repo
					.index_from_tree(&tree)
					.map_err(|err| Error::backend(op, err)),
				None => Ok(repo
					.index_or_empty()
					.map_err(|err| Error::backend(op, err))?
					.into_owned_or_cloned()),
			}
		},
		Err(err) => Err(Error::backend(op, err)),
	}
}

/// `HEAD^{tree}` of a reftable repository through the CLI; `None` while `HEAD`
/// is unborn.
fn reftable_head_tree(repo: &gix::Repository) -> Result<Option<gix::hash::ObjectId>> {
	let args = ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"].map(str::to_owned);
	let output = cli::run_sync(repo.git_dir(), &args, cli::COMMAND_TIMEOUT)?;
	// `--verify --quiet` exits 1 for an unborn `HEAD`; anything else is a real
	// failure.
	if output.exit_code == 1 {
		return Ok(None);
	}
	let output = output.into_checked(&args)?;
	gix::hash::ObjectId::from_hex(output.stdout.trim().as_bytes())
		.map(Some)
		.map_err(|err| Error::backend("git rev-parse HEAD^{tree}", err))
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

/// [`status_with_fresh_index`] that stays out of submodule checkouts, which
/// gitoxide would walk under their own config, filter drivers included. Pair it
/// with [`GitRepo::gix_passive`].
pub(crate) fn passive_status<'repo>(
	repo: &'repo gix::Repository,
	op: &'static str,
) -> Result<gix::status::Platform<'repo, gix::progress::Discard>> {
	Ok(status_with_fresh_index(repo, op)?.index_worktree_submodules(gix::status::Submodule::Given {
		ignore:      gix::submodule::config::Ignore::Dirty,
		check_dirty: false,
	}))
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

/// How long an index write waits for another git process (a prompt's or an
/// editor's `git status`) to release `index.lock` before it fails.
const INDEX_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Takes the lock of the index at `index_path` (the repository's without
/// one), waiting up to [`INDEX_LOCK_WAIT`] for its holder. Taken before the
/// read a write derives from, so another process's write in between is not
/// overwritten.
pub(crate) fn lock_index(
	repo: &gix::Repository,
	index_path: Option<&std::path::Path>,
) -> Result<gix::lock::File> {
	gix::lock::File::acquire_to_update_resource(
		index_path.map_or_else(|| repo.index_path(), std::path::Path::to_owned),
		gix::lock::acquire::Fail::AfterDurationWithBackoff(INDEX_LOCK_WAIT),
		None,
		0,
	)
	.map_err(|err| Error::backend("git lock index", err))
}

/// Writes `index` into its held `lock` with `options`, for the caller to
/// commit over the index; `op` names the operation in errors.
pub(crate) fn write_index_to_lock(
	index: &gix::index::File,
	lock: gix::lock::File,
	options: gix::index::write::Options,
	op: &'static str,
) -> Result<gix::lock::File> {
	let mut out = std::io::BufWriter::with_capacity(64 * 1024, lock);
	index
		.write_to(&mut out, options)
		.map_err(|err| Error::backend(op, err))?;
	out.into_inner()
		.map_err(|err| Error::backend(op, err.into_error()))
}
