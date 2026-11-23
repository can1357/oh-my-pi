//! Read-side operations on [`GitRepo`](super::GitRepo).

use std::{
	collections::{BTreeMap, BTreeSet, HashSet, VecDeque},
	io::{BufRead, BufReader, Read},
	path::{Path, PathBuf},
	time::Instant,
};

use gix::bstr::ByteSlice;
use tokio_util::sync::CancellationToken;

use super::{
	GitRepo, HEAD_LIMIT,
	filter::WorktreeFilter,
	open::{load_index_or_empty, passive_status},
	open_git_file, read_git_file,
};
use crate::{
	error::{Error, Result},
	types::{
		CommitAuthor, CommitDetails, HeadState, LogEntry, LogOptions, ShowResult, StatusOptions,
		StatusSummary, TreeDirEntry, TreeEntry, TreeEntryInfo, TreeNodeKind, UntrackedMode,
		WorktreeEntry,
	},
};

/// Bytes retained from a porcelain capture that only has to answer "any change
/// at all?". One status entry is enough; a few KiB leaves room for long paths.
const DIRTY_PROBE_CAPTURE_LIMIT: usize = 4 * 1024;

impl GitRepo {
	/// Resolve the repository HEAD, preserving an unborn symbolic branch.
	pub fn head(&self) -> Result<HeadState> {
		if self.is_reftable() {
			let symbolic = cli_try(self.root(), &["symbolic-ref", "HEAD"])?;
			let commit = cli_try(self.root(), &["rev-parse", "--verify", "HEAD"])?;
			return Ok(match symbolic {
				Some(ref_name) => HeadState::Ref {
					branch: ref_name.strip_prefix("refs/heads/").map(str::to_owned),
					ref_name,
					commit,
				},
				None => HeadState::Detached { commit },
			});
		}
		Ok(match read_head_file(&self.info().head_path)? {
			HeadFile::Symbolic(ref_name) => HeadState::Ref {
				branch: ref_name.strip_prefix("refs/heads/").map(str::to_owned),
				commit: self.peel_symbolic(self.read_ref(&ref_name)?)?,
				ref_name,
			},
			HeadFile::Detached(commit) => HeadState::Detached { commit: self.known_object(commit)? },
		})
	}

	/// Return the commit currently named by HEAD, if HEAD is born.
	pub fn head_sha(&self) -> Result<Option<String>> {
		Ok(self.head()?.commit().map(str::to_owned))
	}

	/// Return the checked-out local branch, or `None` for detached HEAD.
	pub fn current_branch(&self) -> Result<Option<String>> {
		Ok(match self.head()? {
			HeadState::Ref { ref_name, branch, .. } => Some(branch.unwrap_or(ref_name)),
			HeadState::Detached { .. } => None,
		})
	}

	/// Return the default branch advertised by origin or upstream.
	pub fn default_branch(&self) -> Result<Option<String>> {
		for remote in ["origin", "upstream"] {
			let name = format!("refs/remotes/{remote}/HEAD");
			let Some(value) = self.read_ref(&name)? else {
				continue;
			};
			let Some(target) = value.strip_prefix("ref:").map(str::trim) else {
				continue;
			};
			let prefix = format!("refs/remotes/{remote}/");
			if let Some(branch) = target.strip_prefix(&prefix).filter(|v| !v.is_empty()) {
				return Ok(Some(branch.to_owned()));
			}
		}
		Ok(None)
	}

	/// Resolve a ref name or revision expression to its object id.
	pub fn resolve_ref(&self, name: &str) -> Result<Option<String>> {
		if name == "HEAD" {
			return self.head_sha();
		}
		if self.is_reftable() {
			return cli_try(self.root(), &["rev-parse", "--verify", name]);
		}
		if name.starts_with("refs/") {
			return self
				.read_ref(name)
				.and_then(|value| self.peel_symbolic(value));
		}
		let repo = self.gix()?;
		match repo.rev_parse_single(name) {
			Ok(id) => Ok(Some(id.detach().to_string())),
			Err(_) => Ok(None),
		}
	}

	/// Abbreviate the object `rev` names to its shortest unambiguous id
	/// (honoring `core.abbrev`), as `git rev-parse --short` does.
	pub fn short_id(&self, rev: &str) -> Result<String> {
		if self.is_reftable() {
			return Ok(cli_text(self.root(), &["rev-parse", "--short", rev])?
				.trim()
				.to_owned());
		}
		let repo = self.gix()?;
		let id = repo
			.rev_parse_single(rev)
			.map_err(|err| Error::backend("git rev-parse", err))?;
		Ok(id
			.shorten()
			.map_err(|err| Error::backend("git rev-parse", err))?
			.to_string())
	}

	/// Test whether a ref or revision resolves.
	pub fn ref_exists(&self, name: &str) -> Result<bool> {
		Ok(self.resolve_ref(name)?.is_some())
	}

	/// List tags pointing at `rev`, peeled through annotated tags.
	pub fn tags_at(&self, rev: &str) -> Result<Vec<String>> {
		if self.is_reftable() {
			return cli_lines(self.root(), &[
				"for-each-ref",
				"--points-at",
				rev,
				"--sort=-version:refname",
				"--format=%(refname:strip=2)",
				"refs/tags",
			]);
		}
		let Some(target) = self.resolve_ref(rev)? else {
			return Ok(Vec::new());
		};
		let repo = self.gix()?;
		let refs = repo
			.references()
			.map_err(|err| Error::backend("git tags", err))?;
		let iter = refs.tags().map_err(|err| Error::backend("git tags", err))?;
		let mut tags = Vec::new();
		for reference in iter {
			let mut reference = reference.map_err(|err| Error::backend("git tags", err))?;
			let id = reference
				.peel_to_id()
				.map_err(|err| Error::backend("git tags", err))?;
			if id == target
				&& let Some(name) = reference
					.name()
					.as_bstr()
					.to_str()
					.ok()
					.and_then(|n| n.strip_prefix("refs/tags/"))
			{
				tags.push(name.to_owned());
			}
		}
		version_sort_desc(&mut tags);
		Ok(tags)
	}

	/// List local branches, optionally including remote-tracking branches.
	pub fn list_branches(&self, all: bool) -> Result<Vec<String>> {
		if self.is_reftable() {
			let mut args = vec!["branch"];
			if all {
				args.push("-a");
			}
			args.push("--format=%(refname:short)");
			return cli_lines(self.root(), &args);
		}
		let repo = self.gix()?;
		let refs = repo
			.references()
			.map_err(|err| Error::backend("git branch", err))?;
		let iter = refs
			.all()
			.map_err(|err| Error::backend("git branch", err))?;
		let mut out = Vec::new();
		for reference in iter {
			let reference = reference.map_err(|err| Error::backend("git branch", err))?;
			let name = reference
				.name()
				.as_bstr()
				.to_str()
				.map_err(|err| Error::backend("git branch", err))?;
			if let Some(short) = name.strip_prefix("refs/heads/") {
				out.push(short.to_owned());
			} else if all && let Some(short) = name.strip_prefix("refs/remotes/") {
				out.push(format!("remotes/{short}"));
			}
		}
		out.sort();
		Ok(out)
	}

	/// Whether default porcelain status reports a staged, unstaged, or untracked
	/// change.
	///
	/// Runs the same subprocess as [`Self::status_porcelain`] rather than its
	/// own in-process walk: this is a whole-worktree status with no pathspec,
	/// the exact shape whose peak memory and worker-thread spawn failures
	/// belong out of process (see [`Self::status_porcelain`]). Measured on a
	/// clean 4 GiB worktree the subprocess is also faster than the in-process
	/// walk, which no longer gets to stop at the first change.
	///
	/// The answer is a boolean, so the capture is capped at the first entries
	/// and the rest of the output is dropped as it arrives — a worktree with
	/// 100k untracked paths cannot make this allocate megabytes to decide
	/// `true`.
	pub fn is_dirty(&self) -> Result<bool> {
		self
			.status_porcelain_capped(&StatusOptions::default(), DIRTY_PROBE_CAPTURE_LIMIT)
			.map(|status| !status.is_empty())
	}

	/// Whether a merge, rebase, cherry-pick, revert, or `am` is underway in
	/// this checkout: the index holds unmerged entries, or the operation's
	/// state files remain because it is resolved but not yet committed or
	/// aborted (a phase `git ls-files --unmerged` no longer reports). A rebase
	/// is underway while its state directory exists; git leaves `REBASE_HEAD`
	/// behind after one finishes.
	pub fn operation_in_progress(&self) -> Result<bool> {
		Ok(self.operation_kind()?.is_some())
	}

	/// Name the operation underway in this checkout, or `unmerged-index` for
	/// unresolved index entries without an operation's state files.
	///
	/// Rebase state takes precedence over individual replayed commits. The
	/// `applying` marker distinguishes `git am` from the apply rebase backend.
	pub fn operation_kind(&self) -> Result<Option<&'static str>> {
		let git_dir = &self.info.git_dir;
		if git_dir.join("rebase-merge").exists() {
			return Ok(Some("rebase"));
		}
		if git_dir.join("rebase-apply").exists() {
			return Ok(Some(if git_dir.join("rebase-apply/applying").exists() {
				"am"
			} else {
				"rebase"
			}));
		}
		for (marker, kind) in
			[("MERGE_HEAD", "merge"), ("CHERRY_PICK_HEAD", "cherry-pick"), ("REVERT_HEAD", "revert")]
		{
			if git_dir.join(marker).exists() {
				return Ok(Some(kind));
			}
		}
		if let Ok(todo) = std::fs::read_to_string(git_dir.join("sequencer/todo")) {
			for line in todo.lines().map(str::trim) {
				if line.is_empty() || line.starts_with('#') {
					continue;
				}
				if line.starts_with("revert ") {
					return Ok(Some("revert"));
				}
				if line.starts_with("pick ") {
					return Ok(Some("cherry-pick"));
				}
				break;
			}
		}
		if self.is_reftable() {
			return Ok((!cli_text(self.root(), &["ls-files", "--unmerged"])?.is_empty())
				.then_some("unmerged-index"));
		}
		let repo = self.gix()?;
		let index = load_index_or_empty(&repo, "git ls-files")?;
		Ok(index
			.entries()
			.iter()
			.any(|entry| entry.stage() != gix::index::entry::Stage::Unconflicted)
			.then_some("unmerged-index"))
	}

	/// Render git status in porcelain-v1 form.
	///
	/// Prefers the git CLI: whole-worktree status is the one read whose peak
	/// memory scales with worktree pathology. Tens of thousands of untracked
	/// files drove gitoxide's parallel walk into the Windows commit limit
	/// (os error 1455, `ERROR_COMMITMENT_LIMIT`), which panics in gix's
	/// worker-thread spawn (`.expect("valid name")`) and pins gigabytes of
	/// committed memory until process exit. A subprocess bounds that blast
	/// radius: its memory returns to the OS when it exits and failure is an
	/// exit code, not a panic. Hosts without a git binary — and checkouts git
	/// refuses under its `safe.directory` ownership check, which gitoxide opens
	/// with `Trust::Full` regardless — fall back to the in-process walk (never
	/// for reftable repos, which are unreadable in-process).
	///
	/// Neither path runs a program the repository's config names; see
	/// [`passive`](super::passive).
	pub fn status_porcelain(&self, options: &StatusOptions) -> Result<String> {
		self.status_porcelain_capped(options, super::cli::OUTPUT_LIMIT_BYTES)
	}

	/// [`Self::status_porcelain`] with an explicit retention cap for the
	/// subprocess capture. The in-process fallback ignores the cap: it builds
	/// the rendering itself and has nothing to drain.
	fn status_porcelain_capped(&self, options: &StatusOptions, limit: usize) -> Result<String> {
		let mut args = vec!["status".to_owned(), "--porcelain".to_owned()];
		args.push(match options.untracked {
			UntrackedMode::No => "--untracked-files=no".to_owned(),
			UntrackedMode::Normal => "--untracked-files=normal".to_owned(),
			UntrackedMode::All => "--untracked-files=all".to_owned(),
		});
		if options.nul_terminated {
			args.push("-z".to_owned());
		}
		let deadline = Instant::now() + super::cli::COMMAND_TIMEOUT;
		let output = self.status_guard(deadline).and_then(|guard| {
			if guard.ignore_submodules {
				args.push("--ignore-submodules=dirty".to_owned());
			}
			if !options.pathspecs.is_empty() {
				args.push("--".to_owned());
				args.extend(options.pathspecs.iter().cloned());
			}
			let timeout = deadline.saturating_duration_since(Instant::now());
			Ok(super::cli::run_status(self.root(), &args, &guard.overrides, timeout, limit)?
				.into_checked(&args)?
				.stdout)
		});
		match output {
			Err(err) if !self.is_reftable() && super::cli::prefers_in_process(&err) => {
				self.status_porcelain_gix(options)
			},
			result => result,
		}
	}

	/// In-process porcelain rendering via gitoxide; fallback for hosts
	/// without a git binary. Must stay byte-identical to `git status
	/// --porcelain` — the oracle test compares both against the real CLI —
	/// except that changes inside a submodule's checkout are not reported.
	pub(super) fn status_porcelain_gix(&self, options: &StatusOptions) -> Result<String> {
		let repo = self.gix_passive()?;
		let untracked = match options.untracked {
			UntrackedMode::No => gix::status::UntrackedFiles::None,
			UntrackedMode::Normal => gix::status::UntrackedFiles::Collapsed,
			UntrackedMode::All => gix::status::UntrackedFiles::Files,
		};
		let platform = passive_status(&repo, "git status")?.untracked_files(untracked);
		let iter = platform
			.into_iter(options.pathspecs.iter().map(|path| path.as_bytes().into()))
			.map_err(|err| Error::backend("git status", err))?;
		let mut states: BTreeMap<String, (char, char, Option<String>)> = BTreeMap::new();
		// git emits tracked changes first, then untracked entries, each block
		// sorted by path — not one merged sort.
		let mut untracked_paths: std::collections::BTreeSet<String> =
			std::collections::BTreeSet::new();
		for item in iter {
			let item = item.map_err(|err| Error::backend("git status", err))?;
			use gix::status::{Item, index_worktree};
			match item {
				Item::TreeIndex(change) => {
					use gix::diff::index::ChangeRef;
					match change {
						ChangeRef::Addition { location, .. } => {
							set_index(&mut states, &location, 'A', None);
						},
						ChangeRef::Deletion { location, .. } => {
							set_index(&mut states, &location, 'D', None);
						},
						ChangeRef::Modification { location, .. } => {
							set_index(&mut states, &location, 'M', None);
						},
						ChangeRef::Rewrite { source_location, location, copy, .. } => {
							set_index(
								&mut states,
								&location,
								if copy { 'C' } else { 'R' },
								Some(bytes_to_path(&source_location)),
							);
						},
					}
				},
				Item::IndexWorktree(change) => match change {
					index_worktree::Item::Modification { rela_path, status, .. } => {
						use gix::status::plumbing::index_as_worktree::{Change, EntryStatus};
						let code = match status {
							EntryStatus::Conflict { .. } => 'U',
							EntryStatus::Change(Change::Removed) => 'D',
							EntryStatus::Change(Change::Type { .. }) => 'T',
							EntryStatus::Change(
								Change::Modification { .. } | Change::SubmoduleModification(_),
							) => 'M',
							// git reports `git add -N` entries as worktree-side
							// additions (` A`); the index side stays clean.
							EntryStatus::IntentToAdd => 'A',
							EntryStatus::NeedsUpdate(_) => continue,
						};
						set_worktree(&mut states, rela_path.as_bstr(), code);
					},
					index_worktree::Item::DirectoryContents { entry, .. }
						if entry.status == gix::dir::entry::Status::Untracked =>
					{
						let mut path = bytes_to_path(entry.rela_path.as_bstr());
						// A collapsed untracked directory renders with a
						// trailing slash (`?? newdir/`).
						if entry.disk_kind == Some(gix::dir::entry::Kind::Directory) {
							// git only lists an untracked directory when at
							// least one file exists beneath it; a tree of
							// empty directories is invisible to status.
							if !dir_contains_file(&self.info().repo_root.join(&path)) {
								continue;
							}
							path.push('/');
						}
						untracked_paths.insert(path);
					},
					index_worktree::Item::Rewrite { source, dirwalk_entry, copy, .. } => {
						let old = match source {
							index_worktree::RewriteSource::RewriteFromIndex {
								source_rela_path, ..
							} => bytes_to_path(source_rela_path.as_bstr()),
							index_worktree::RewriteSource::CopyFromDirectoryEntry {
								source_dirwalk_entry,
								..
							} => bytes_to_path(source_dirwalk_entry.rela_path.as_bstr()),
						};
						let new = bytes_to_path(dirwalk_entry.rela_path.as_bstr());
						states.insert(new, (' ', if copy { 'C' } else { 'R' }, Some(old)));
					},
					_ => {},
				},
			}
		}
		let separator = if options.nul_terminated { '\0' } else { '\n' };
		let mut out = String::new();
		for (path, (x, y, old)) in states.into_iter().chain(
			untracked_paths
				.into_iter()
				.map(|path| (path, ('?', '?', None))),
		) {
			out.push(x);
			out.push(y);
			out.push(' ');
			if options.nul_terminated {
				out.push_str(&path);
				out.push(separator);
				if let Some(old) = old {
					out.push_str(&old);
					out.push(separator);
				}
			} else {
				if let Some(old) = old {
					out.push_str(&quote_path(&old));
					out.push_str(" -> ");
				}
				out.push_str(&quote_path(&path));
				out.push(separator);
			}
		}
		Ok(out)
	}

	/// Count staged, unstaged, and untracked status entries.
	pub fn status_summary(&self) -> Result<StatusSummary> {
		let text = self.status_porcelain(&StatusOptions {
			untracked: UntrackedMode::Normal,
			..Default::default()
		})?;
		let mut summary = StatusSummary::default();
		for line in text.lines().filter(|line| line.len() >= 2) {
			let bytes = line.as_bytes();
			if bytes[0] == b'?' && bytes[1] == b'?' {
				summary.untracked += 1;
			} else {
				if bytes[0] != b' ' {
					summary.staged += 1;
				}
				if bytes[1] != b' ' {
					summary.unstaged += 1;
				}
			}
		}
		Ok(summary)
	}

	/// Whether the repository's own config file contains `key`, without
	/// includes, global configuration, or environment overrides. Never invokes
	/// git.
	pub fn config_has_local(&self, key: &str) -> Result<bool> {
		let path = self.info().common_dir.join("config");
		if !path.exists() {
			return Ok(false);
		}
		let config = gix::config::File::from_path_no_includes(path, gix::config::Source::Local)
			.map_err(|e| Error::backend("git config", e))?;
		Ok(config.string(key).is_some())
	}

	/// Whether the repository's common git directory is configured as bare
	/// (`core.bare = true`), resolving repository-local includes and
	/// `config.worktree` without global/system configuration or environment
	/// overrides. Never invokes git.
	pub fn is_common_repo_bare(&self) -> Result<bool> {
		let common_dir = &self.info().common_dir;
		let Some(config) = load_local_config(common_dir.join("config"), common_dir)? else {
			return Ok(common_dir.file_name().is_none_or(|n| n != ".git"));
		};
		let wt_has_worktree = if matches!(config.boolean("extensions.worktreeConfig"), Ok(Some(true)))
			&& let Some(wt) = load_local_config(common_dir.join("config.worktree"), common_dir)?
		{
			match wt.boolean("core.bare") {
				Ok(Some(bare)) => return Ok(bare),
				Err(err) => return Err(Error::backend("git config", err)),
				Ok(None) => {},
			}
			wt.string("core.worktree").is_some()
		} else {
			false
		};
		match config.boolean("core.bare") {
			Ok(Some(bare)) => Ok(bare),
			Err(err) => Err(Error::backend("git config", err)),
			Ok(None) => Ok(!wt_has_worktree
				&& config.string("core.worktree").is_none()
				&& common_dir.file_name().is_none_or(|n| n != ".git")),
		}
	}

	/// Read a scalar git config value.
	pub fn config_get(&self, key: &str) -> Result<Option<String>> {
		if self.is_reftable() {
			return cli_try(self.root(), &["config", "--get", key]);
		}
		let repo = self.gix_fresh()?;
		Ok(repo
			.config_snapshot()
			.string(key)
			.and_then(|v| nonempty(v.to_str_lossy().trim())))
	}

	/// List configured remote names.
	pub fn remote_list(&self) -> Result<Vec<String>> {
		if self.is_reftable() {
			return cli_lines(self.root(), &["remote"]);
		}
		let repo = self.gix_fresh()?;
		let mut names = BTreeSet::new();
		for section in repo
			.config_snapshot()
			.sections_by_name("remote")
			.into_iter()
			.flatten()
		{
			if let Some(name) = section
				.header()
				.subsection_name()
				.and_then(|v| v.to_str().ok())
			{
				names.insert(name.to_owned());
			}
		}
		Ok(names.into_iter().collect())
	}

	/// Return a remote's fetch URL.
	pub fn remote_url(&self, name: &str) -> Result<Option<String>> {
		if self.is_reftable() {
			return cli_try(self.root(), &["remote", "get-url", name]);
		}
		let repo = self.gix_fresh()?;
		let Some(remote) = repo.try_find_remote(name.as_bytes().as_bstr()) else {
			return Ok(None);
		};
		let remote = remote.map_err(|err| Error::backend("git remote", err))?;
		Ok(remote
			.url(gix::remote::Direction::Fetch)
			.map(|url| url.to_bstring().to_str_lossy().into_owned()))
	}

	/// List the primary and linked worktrees.
	pub fn worktrees(&self) -> Result<Vec<WorktreeEntry>> {
		if self.is_reftable() {
			return Ok(parse_worktree_cli(&cli_text(self.root(), &[
				"worktree",
				"list",
				"--porcelain",
			])?));
		}
		let primary_root = self
			.info()
			.common_dir
			.parent()
			.filter(|_| {
				self
					.info()
					.common_dir
					.file_name()
					.is_some_and(|name| name == ".git")
			})
			.unwrap_or_else(|| self.root())
			.to_owned();
		let primary_head = self.worktree_head(&self.info().common_dir.join("HEAD"))?;
		let mut out = vec![entry_from_head(primary_root, &primary_head)];
		let admin_root = self.info().common_dir.join("worktrees");
		// Sandboxed code can plant `worktrees` (or an entry in it) as a link to
		// a host directory; only real directories are admin dirs.
		if !std::fs::symlink_metadata(&admin_root).is_ok_and(|meta| meta.is_dir()) {
			return Ok(out);
		}
		let Ok(admins) = std::fs::read_dir(admin_root) else {
			return Ok(out);
		};
		let Ok(resolved_root) = self
			.info()
			.common_dir
			.canonicalize()
			.map(|common| common.join("worktrees"))
		else {
			return Ok(out);
		};
		let mut admins: Vec<_> = admins
			.filter_map(std::result::Result::ok)
			.filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
			.collect();
		admins.sort_by_key(std::fs::DirEntry::file_name);
		for admin in admins {
			let Some((dir, root)) = linked_worktree(&resolved_root, &admin.path()) else {
				continue;
			};
			// An admin dir whose `HEAD` is unreadable or holds neither a ref nor
			// an object id (sandboxed code can create one) is skipped rather
			// than failing the whole listing.
			let Ok(head) = self.worktree_head(&dir.join("HEAD")) else {
				continue;
			};
			out.push(entry_from_head(root, &head));
		}
		Ok(out)
	}

	/// Return recent commit subjects, newest first.
	pub fn log_subjects(&self, count: usize) -> Result<Vec<String>> {
		if self.is_reftable() {
			return cli_lines(self.root(), &["log", &format!("-n{count}"), "--pretty=format:%s"]);
		}
		let repo = self.gix()?;
		let mut out = Vec::new();
		for id in self.walk_commit_ids("HEAD", count)? {
			let commit = repo
				.find_commit(id)
				.map_err(|err| Error::backend("git log", err))?;
			out.push(commit_subject(&commit).map_err(|err| Error::backend("git log", err))?);
		}
		Ok(out)
	}

	/// Return each stash entry's commit subject, `stash@{0}` first: git's
	/// `WIP on <branch>: …` or `On <branch>: <message>`.
	pub fn stash_subjects(&self) -> Result<Vec<String>> {
		if !self.ref_exists("refs/stash")? {
			return Ok(Vec::new());
		}
		Ok(cli_text(self.root(), &["log", "--walk-reflogs", "--format=%s", "refs/stash"])?
			.lines()
			.map(str::to_owned)
			.collect())
	}

	/// Return recent commits as `<short-sha> <subject>` lines.
	pub fn log_onelines(&self, count: usize) -> Result<Vec<String>> {
		if self.is_reftable() {
			return cli_lines(self.root(), &[
				"log",
				&format!("-{count}"),
				"--oneline",
				"--no-decorate",
			]);
		}
		let mut out = Vec::new();
		let repo = self.gix()?;
		for id in self.walk_commit_ids("HEAD", count)? {
			let commit = repo
				.find_commit(id)
				.map_err(|err| Error::backend("git log", err))?;
			let short = commit
				.short_id()
				.map_err(|err| Error::backend("git log", err))?;
			out.push(format!(
				"{} {}",
				short,
				commit_subject(&commit).map_err(|err| Error::backend("git log", err))?
			));
		}
		Ok(out)
	}

	/// Return structured commit log entries with optional range, path, and
	/// case-insensitive message substring filters. `cancel` stops the
	/// in-process walk with [`Error::Canceled`].
	pub fn log_commits(
		&self,
		options: &LogOptions,
		cancel: &CancellationToken,
	) -> Result<Vec<LogEntry>> {
		if options.limit == 0 {
			return Ok(Vec::new());
		}
		if options.rev.is_none() && options.base.is_none() && self.head_sha()?.is_none() {
			return Ok(Vec::new());
		}
		let mut args = vec![
			"log".to_owned(),
			"--no-show-signature".to_owned(),
			"-z".to_owned(),
			format!("--max-count={}", options.limit),
			"--format=%H%x00%h%x00%an%x00%aI%x00%s".to_owned(),
		];
		if let Some(needle) = options.grep.as_deref().filter(|s| !s.is_empty()) {
			args.push("--fixed-strings".to_owned());
			args.push("-i".to_owned());
			args.push(format!("--grep={needle}"));
		}
		args.push("--end-of-options".to_owned());
		let rev_spec = match (&options.base, &options.rev) {
			(Some(base), Some(rev)) => format!("{base}..{rev}"),
			(Some(base), None) => format!("{base}..HEAD"),
			(None, Some(rev)) => rev.clone(),
			(None, None) => "HEAD".to_owned(),
		};
		args.push(rev_spec);
		args.push("--".to_owned());
		if let Some(path) = options
			.path
			.as_deref()
			.map(|p| p.trim_matches('/'))
			.filter(|p| !p.is_empty())
		{
			args.push(literal_pathspec(path));
		}
		match cli_text_owned(self.root(), &args, super::cli::COMMAND_TIMEOUT) {
			Ok(raw) => {
				if super::cli::is_truncated(&raw) {
					return Err(Error::OutputTooLarge {
						operation: "logCommits",
						limit:     super::cli::OUTPUT_LIMIT_BYTES,
					});
				}
				let mut out = Vec::new();
				let mut fields = raw.split('\0');
				while let Some(sha) = fields.next() {
					if sha.is_empty() {
						continue;
					}
					let Some(short_sha) = fields.next() else {
						break;
					};
					let Some(author_name) = fields.next() else {
						break;
					};
					let Some(date) = fields.next() else { break };
					let Some(subject) = fields.next() else { break };
					out.push(LogEntry {
						sha:         sha.to_owned(),
						short_sha:   short_sha.to_owned(),
						author_name: author_name.to_owned(),
						date:        date.to_owned(),
						subject:     subject.trim_end_matches(['\r', '\n']).to_owned(),
					});
				}
				return Ok(out);
			},
			Err(err) if !self.is_reftable() && super::cli::prefers_in_process(&err) => {},
			Err(err) => return Err(err),
		}
		let repo = self.gix()?;
		let rev_name = options.rev.as_deref().unwrap_or("HEAD");
		let head_id = repo
			.rev_parse_single(rev_name)
			.map_err(|err| Error::backend("git log", err))?
			.object()
			.map_err(|err| Error::backend("git log", err))?
			.peel_to_commit()
			.map_err(|err| Error::backend("git log", err))?
			.id;
		let base_id = if let Some(base) = &options.base {
			Some(
				repo
					.rev_parse_single(base.as_str())
					.map_err(|err| Error::backend("git log", err))?
					.object()
					.map_err(|err| Error::backend("git log", err))?
					.peel_to_commit()
					.map_err(|err| Error::backend("git log", err))?
					.id,
			)
		} else {
			None
		};
		let mut walk = repo.rev_walk([head_id]);
		if let Some(base_id) = base_id {
			walk = walk.with_hidden([base_id]);
		}
		let walk = walk
			.sorting(gix::revision::walk::Sorting::ByCommitTime(
				gix::traverse::commit::simple::CommitTimeOrder::NewestFirst,
			))
			.all()
			.map_err(|err| Error::backend("git log", err))?;
		let needle = options
			.grep
			.as_deref()
			.filter(|s| !s.is_empty())
			.map(str::to_lowercase);
		let path_filter = options
			.path
			.as_deref()
			.map(|p| p.trim_matches('/'))
			.filter(|p| !p.is_empty());
		let mut out = Vec::new();
		for item in walk {
			if cancel.is_cancelled() {
				return Err(Error::Canceled);
			}
			let info = item.map_err(|err| Error::backend("git log", err))?;
			let commit = repo
				.find_commit(info.id)
				.map_err(|err| Error::backend("git log", err))?;
			if let Some(needle) = &needle {
				let message = commit
					.message_raw()
					.map_err(|err| Error::backend("git log", err))?
					.to_str_lossy()
					.to_lowercase();
				if !message.contains(needle) {
					continue;
				}
			}
			if let Some(path) = path_filter {
				let current = tree_entry_id_and_mode(
					&commit
						.tree()
						.map_err(|err| Error::backend("git log", err))?,
					path,
				)?;
				let mut parents = commit.parent_ids();
				if let Some(first_parent) = parents.next() {
					let mut treesame = false;
					for parent_id in std::iter::once(first_parent).chain(parents) {
						let Ok(parent_commit) = repo.find_commit(parent_id) else {
							continue;
						};
						let Ok(parent_tree) = parent_commit.tree() else {
							continue;
						};
						if tree_entry_id_and_mode(&parent_tree, path)? == current {
							treesame = true;
							break;
						}
					}
					if treesame {
						continue;
					}
				} else if current.is_none() {
					continue;
				}
			}
			let short_sha = commit
				.short_id()
				.map_err(|err| Error::backend("git log", err))?
				.to_string();
			let author = commit
				.author()
				.map_err(|err| Error::backend("git log", err))?;
			let date = author
				.time()
				.map_err(|err| Error::backend("git log", err))?
				.format(gix::date::time::format::ISO8601_STRICT)
				.map_err(|err| Error::backend("git log", err))?;
			let subject = commit_subject(&commit).map_err(|err| Error::backend("git log", err))?;
			out.push(LogEntry {
				sha: commit.id.to_string(),
				short_sha,
				author_name: author.name.to_str_lossy().into_owned(),
				date,
				subject,
			});
			if out.len() >= options.limit {
				break;
			}
		}
		Ok(out)
	}

	/// List commits in `base..head`, oldest first.
	pub fn rev_list_range(&self, base: &str, head: &str) -> Result<Vec<String>> {
		if self.is_reftable() {
			return cli_lines(self.root(), &["rev-list", "--reverse", &format!("{base}..{head}")]);
		}
		let repo = self.gix()?;
		let base_id = repo
			.rev_parse_single(base)
			.map_err(|err| Error::backend("git rev-list", err))?
			.detach();
		let head_id = repo
			.rev_parse_single(head)
			.map_err(|err| Error::backend("git rev-list", err))?
			.detach();
		let walk = repo
			.rev_walk([head_id])
			.with_hidden([base_id])
			.sorting(gix::revision::walk::Sorting::ByCommitTime(
				gix::traverse::commit::simple::CommitTimeOrder::NewestFirst,
			))
			.all()
			.map_err(|err| Error::backend("git rev-list", err))?;
		let mut out = walk
			.map(|r| {
				r.map(|i| i.id.to_string())
					.map_err(|e| Error::backend("git rev-list", e))
			})
			.collect::<Result<Vec<_>>>()?;
		out.reverse();
		Ok(out)
	}

	/// Return the best common ancestor of `a` and `b` (`git merge-base a b`),
	/// or `None` when their histories are unrelated. Used for PR-style diffs,
	/// which compare the merge base against the head rather than the two tips.
	pub fn merge_base(&self, a: &str, b: &str) -> Result<Option<String>> {
		if self.is_reftable() {
			// `git merge-base` exits 1 for unrelated histories but 128 for fatal
			// failures (missing ref, corrupt object); only the former is `None`.
			let args = ["merge-base".to_owned(), a.to_owned(), b.to_owned()];
			let out = super::cli::run_sync(self.root(), &args, super::cli::SYNC_TIMEOUT)?;
			return match out.exit_code {
				0 => Ok(nonempty(out.stdout.trim())),
				1 => Ok(None),
				_ => out.into_checked(&args).map(|_| None),
			};
		}
		let repo = self.gix()?;
		let a_id = repo
			.rev_parse_single(a)
			.map_err(|err| Error::backend("git merge-base", err))?
			.object()
			.map_err(|err| Error::backend("git merge-base", err))?
			.peel_to_commit()
			.map_err(|err| Error::backend("git merge-base", err))?
			.id;
		let b_id = repo
			.rev_parse_single(b)
			.map_err(|err| Error::backend("git merge-base", err))?
			.object()
			.map_err(|err| Error::backend("git merge-base", err))?
			.peel_to_commit()
			.map_err(|err| Error::backend("git merge-base", err))?
			.id;
		repo
			.merge_base(a_id, b_id)
			.map(|id| id.map(|id| id.detach().to_string()))
			.map_err(|err| Error::backend("git merge-base", err))
	}

	/// List commits touching `file`, newest first.
	pub fn rev_list_touching(&self, rev: &str, file: &str, limit: usize) -> Result<Vec<String>> {
		if self.is_reftable() {
			return cli_lines(self.root(), &[
				"rev-list",
				&format!("--max-count={limit}"),
				rev,
				"--",
				file,
			]);
		}
		let mut out = Vec::new();
		let repo = self.gix()?;
		for id in self.walk_commit_ids(rev, usize::MAX)? {
			let commit = repo
				.find_commit(id)
				.map_err(|err| Error::backend("git rev-list", err))?;
			let current = tree_entry_id(
				&commit
					.tree()
					.map_err(|e| Error::backend("git rev-list", e))?,
				file,
			)?;
			let parent = match commit.parent_ids().next() {
				Some(id) => tree_entry_id(
					&id.object()
						.map_err(|e| Error::backend("git rev-list", e))?
						.into_commit()
						.tree()
						.map_err(|e| Error::backend("git rev-list", e))?,
					file,
				)?,
				None => None,
			};
			if current != parent {
				out.push(id.to_string());
				if out.len() == limit {
					break;
				}
			}
		}
		Ok(out)
	}

	/// Read commit identity, parent ids, author, date, and full message.
	pub fn commit_details(&self, rev: &str) -> Result<CommitDetails> {
		if self.is_reftable() {
			let raw = cli_text(self.root(), &[
				"show",
				"-s",
				"--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%B",
				rev,
			])?;
			return Ok(parse_commit_details(&raw));
		}
		let repo = self.gix()?;
		let id = repo
			.rev_parse_single(rev)
			.map_err(|err| Error::backend("git show", err))?;
		let commit = id
			.object()
			.map_err(|err| Error::backend("git show", err))?
			.peel_to_commit()
			.map_err(|err| Error::backend("git show", err))?;
		let author = commit
			.author()
			.map_err(|err| Error::backend("git show", err))?;
		let date = author
			.time()
			.map_err(|err| Error::backend("git show", err))?
			.format(gix::date::time::format::ISO8601_STRICT)
			.map_err(|err| Error::backend("git show", err))?;
		let raw_message = commit
			.message_raw()
			.map_err(|err| Error::backend("git show", err))?
			.to_str_lossy();
		let message = raw_message
			.strip_suffix('\n')
			.unwrap_or_else(|| raw_message.as_ref())
			.to_owned();
		Ok(CommitDetails {
			sha: commit.id.to_string(),
			parents: commit
				.parent_ids()
				.map(|parent| parent.detach().to_string())
				.collect(),
			author: CommitAuthor {
				name:  author.name.to_str_lossy().into_owned(),
				email: author.email.to_str_lossy().into_owned(),
				date:  Some(date),
			},
			message,
		})
	}

	/// List index paths, or untracked paths when `others` is true.
	pub fn ls_files(&self, others: bool, exclude_standard: bool) -> Result<Vec<String>> {
		self.ls_files_at_paths(others, exclude_standard, &BTreeSet::new())
	}

	/// Untracked listing (`others`) is a whole-worktree walk, the same shape
	/// [`Self::status_porcelain`] moved into a subprocess so its peak memory and
	/// worker-thread spawn failures stay outside this process. The in-process
	/// gitoxide walk below covers the three cases the subprocess cannot: no git
	/// binary, a checkout git refuses under its `safe.directory` ownership check
	/// that gitoxide opens with `Trust::Full`, and output too large to capture.
	/// Tracked listing is a bounded index read and stays in-process (reftable
	/// repos excepted: unreadable in-process).
	/// `-z` keeps paths raw — the newline form quotes non-ASCII names, which the
	/// gitoxide path does not.
	pub(crate) fn ls_files_at_paths(
		&self,
		others: bool,
		exclude_standard: bool,
		paths: &BTreeSet<String>,
	) -> Result<Vec<String>> {
		if self.is_reftable() || others {
			let mut args = vec!["ls-files".to_owned(), "-z".to_owned()];
			if others {
				args.push("--others".to_owned());
			}
			if exclude_standard {
				args.push("--exclude-standard".to_owned());
			}
			if !paths.is_empty() {
				args.push("--".to_owned());
				args.extend(paths.iter().map(|path| literal_pathspec(path)));
			}
			// A whole-worktree walk legitimately outlives the interactive
			// deadline; the index read does not.
			let timeout = if others {
				super::cli::COMMAND_TIMEOUT
			} else {
				super::cli::SYNC_TIMEOUT
			};
			match cli_text_owned_capped(self.root(), &args, timeout, path_list_capture_limit()) {
				// The subprocess capture is capped, and this output is the
				// return value rather than a diagnostic: a short list would
				// silently hide paths, so re-run the walk in-process. Reftable
				Ok(text) if super::cli::is_truncated(&text) => {
					if self.is_reftable() {
						return Err(Error::backend(
							"git ls-files",
							"path list exceeded the subprocess capture limit",
						));
					}
				},
				Ok(text) => {
					return Ok(text
						.split('\0')
						.filter(|path| !path.is_empty())
						.map(str::to_owned)
						.collect());
				},
				Err(err) if self.is_reftable() || !super::cli::prefers_in_process(&err) => {
					return Err(err);
				},
				Err(_) => {},
			}
		}
		if !others {
			let repo = self.gix()?;
			let index = load_index_or_empty(&repo, "git ls-files")?;
			let mut out: Vec<_> = index
				.entries()
				.iter()
				.filter(|e| e.stage() == gix::index::entry::Stage::Unconflicted)
				.map(|e| bytes_to_path(e.path(&index)))
				.filter(|path| {
					paths.is_empty() || paths.iter().any(|wanted| path_matches(path, wanted))
				})
				.collect();
			out.sort();
			out.dedup();
			return Ok(out);
		}
		let repo = self.gix_passive()?;
		let mut platform =
			passive_status(&repo, "git ls-files")?.untracked_files(gix::status::UntrackedFiles::Files);
		if !exclude_standard {
			platform = platform.dirwalk_options(|opts| {
				opts.emit_ignored(Some(gix::dir::walk::EmissionMode::Matching))
			});
		}
		let iter = platform
			.into_index_worktree_iter(
				paths
					.iter()
					.map(|path| literal_pathspec(path).into_bytes().into()),
			)
			.map_err(|e| Error::backend("git ls-files", e))?;
		let mut out = Vec::new();
		for item in iter {
			if let gix::status::index_worktree::Item::DirectoryContents { entry, .. } =
				item.map_err(|e| Error::backend("git ls-files", e))?
			{
				let wanted = entry.status == gix::dir::entry::Status::Untracked
					|| (!exclude_standard
						&& matches!(entry.status, gix::dir::entry::Status::Ignored(_)));
				if wanted {
					out.push(bytes_to_path(entry.rela_path.as_bstr()));
				}
			}
		}
		out.sort();
		Ok(out)
	}

	/// List the blobs and symlinks of a tree recursively with their modes,
	/// sorted by path, optionally filtered by pathspec-like prefixes.
	pub fn ls_tree(&self, rev: &str, paths: &[String]) -> Result<Vec<TreeEntry>> {
		if self.is_reftable() {
			let mut owned =
				vec!["ls-tree".to_owned(), "-r".to_owned(), "-z".to_owned(), rev.to_owned()];
			if !paths.is_empty() {
				owned.push("--".to_owned());
				owned.extend(paths.iter().cloned());
			}
			// Records are `<mode> SP <type> SP <id> TAB <path>`; gitlinks have
			// type `commit`.
			return Ok(cli_text_owned(self.root(), &owned, super::cli::SYNC_TIMEOUT)?
				.split('\0')
				.filter_map(|record| {
					let (meta, path) = record.split_once('\t')?;
					let mut fields = meta.split(' ');
					let mode = u32::from_str_radix(fields.next()?, 8).ok()?;
					matches!(fields.next()?, "blob" | "commit")
						.then(|| TreeEntry { path: path.to_owned(), mode })
				})
				.collect());
		}
		let repo = self.gix()?;
		let tree = repo
			.rev_parse_single(rev)
			.map_err(|e| Error::backend("git ls-tree", e))?
			.object()
			.map_err(|e| Error::backend("git ls-tree", e))?
			.peel_to_tree()
			.map_err(|e| Error::backend("git ls-tree", e))?;
		let mut out: Vec<_> = tree
			.traverse()
			.breadthfirst
			.files()
			.map_err(|e| Error::backend("git ls-tree", e))?
			.into_iter()
			.filter(|e| e.mode.is_blob() || e.mode.is_link() || e.mode.is_commit())
			.map(|e| TreeEntry {
				path: bytes_to_path(e.filepath.as_bstr()),
				mode: u32::from(e.mode.value()),
			})
			.filter(|e| paths.is_empty() || paths.iter().any(|wanted| path_matches(&e.path, wanted)))
			.collect();
		out.sort_by(|a, b| a.path.cmp(&b.path));
		Ok(out)
	}

	/// List checked-out submodule paths recursively.
	pub fn submodule_paths(&self) -> Result<Vec<String>> {
		let mut out = Vec::new();
		let mut queue = VecDeque::from([(self.root().to_owned(), String::new())]);
		while let Some((root, prefix)) = queue.pop_front() {
			for path in parse_gitmodules(&root.join(".gitmodules")) {
				let Some(full) = submodule_checkout(&root, &path) else {
					continue;
				};
				let joined = if prefix.is_empty() {
					path
				} else {
					format!("{prefix}/{path}")
				};
				out.push(joined.clone());
				queue.push_back((full, joined));
			}
		}
		Ok(out)
	}

	/// Read an object or `rev:path` blob, with an optional byte cap.
	pub fn show_blob(&self, spec: &str, max_bytes: Option<usize>) -> Result<ShowResult> {
		if self.is_reftable() {
			let text = cli_text(self.root(), &["show", spec])?;
			return Ok(cap_bytes(text.into_bytes(), max_bytes));
		}
		let repo = self.gix()?;
		let id = repo
			.rev_parse_single(spec)
			.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
		let object = id
			.object()
			.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
		Ok(cap_bytes(
			{
				let mut blob = object
					.try_into_blob()
					.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
				blob.take_data()
			},
			max_bytes,
		))
	}

	fn resolve_commit_tree<'a>(
		&self,
		rev: &str,
		repo: &'a gix::Repository,
	) -> Result<gix::Tree<'a>> {
		let id = if rev.len() == repo.object_hash().len_in_hex()
			&& rev.as_bytes().iter().all(u8::is_ascii_hexdigit)
		{
			gix::ObjectId::from_hex(rev.as_bytes())
				.map_err(|_| Error::ObjectNotFound { spec: rev.to_owned() })?
		} else {
			let Some(sha) = self.resolve_ref(rev)? else {
				return Err(Error::ObjectNotFound { spec: rev.to_owned() });
			};
			gix::ObjectId::from_hex(sha.as_bytes())
				.map_err(|_| Error::ObjectNotFound { spec: rev.to_owned() })?
		};
		let object = repo
			.find_object(id)
			.map_err(|_| Error::ObjectNotFound { spec: rev.to_owned() })?;
		object
			.peel_to_tree()
			.map_err(|_| Error::ObjectNotFound { spec: rev.to_owned() })
	}

	fn lookup_tree_entry<'a>(
		repo: &'a gix::Repository,
		root: gix::Tree<'a>,
		rel: &str,
	) -> Result<Option<gix::objs::tree::Entry>> {
		let mut tree = root;
		let mut segments = rel.split('/').filter(|seg| !seg.is_empty()).peekable();
		while let Some(seg) = segments.next() {
			let Some(entry) = tree.find_entry(seg) else {
				return Ok(None);
			};
			if segments.peek().is_none() {
				return Ok(Some(gix::objs::tree::Entry {
					mode:     entry.mode(),
					filename: entry.filename().to_owned(),
					oid:      entry.oid().to_owned(),
				}));
			}
			if !entry.mode().is_tree() {
				return Ok(None);
			}
			tree = repo
				.find_tree(entry.oid())
				.map_err(|err| Error::backend("git tree", err))?;
		}
		Ok(None)
	}

	/// Inspect a single entry in the tree at `rev` without reading blob bytes.
	pub fn tree_entry_info(&self, rev: &str, path: &str) -> Result<Option<TreeEntryInfo>> {
		let Some(clean) = normalize_tree_path(path) else {
			return Ok(None);
		};
		let repo = self.gix_objects()?;
		let tree = self.resolve_commit_tree(rev, &repo)?;
		if clean.is_empty() {
			return Ok(Some(TreeEntryInfo { kind: TreeNodeKind::Tree, size: 0 }));
		}
		let Some(entry) = Self::lookup_tree_entry(&repo, tree, &clean)? else {
			return Ok(None);
		};
		let kind = entry_kind(entry.mode);
		let size = match kind {
			TreeNodeKind::Blob | TreeNodeKind::Symlink => repo
				.try_find_header(entry.oid)
				.map_err(|err| Error::backend("git tree", err))?
				.ok_or_else(|| Error::ObjectNotFound { spec: format!("{rev}:{clean}") })?
				.size(),
			TreeNodeKind::Tree | TreeNodeKind::Submodule => 0,
		};
		Ok(Some(TreeEntryInfo { kind, size }))
	}

	/// List immediate children of a directory inside the tree at `rev`, sorted
	/// by name.
	pub fn read_tree_dir(&self, rev: &str, dir_path: &str) -> Result<Vec<TreeDirEntry>> {
		let Some(clean) = normalize_tree_path(dir_path) else {
			return Err(Error::ObjectNotFound { spec: format!("{rev}:{dir_path}") });
		};
		let repo = self.gix_objects()?;
		let root_tree = self.resolve_commit_tree(rev, &repo)?;
		let target_tree = if clean.is_empty() {
			root_tree
		} else {
			let Some(entry) = Self::lookup_tree_entry(&repo, root_tree, &clean)? else {
				return Err(Error::ObjectNotFound { spec: format!("{rev}:{dir_path}") });
			};
			if entry.mode.kind() != gix::objs::tree::EntryKind::Tree {
				return Err(Error::backend("git tree", format!("{rev}:{dir_path} is not a directory")));
			}
			repo
				.find_tree(entry.oid)
				.map_err(|err| Error::backend("git tree", err))?
		};
		let mut entries = Vec::new();
		for item in target_tree.iter() {
			let item = item.map_err(|err| Error::backend("git tree", err))?;
			entries.push(TreeDirEntry {
				name: item.filename().to_str_lossy().into_owned(),
				kind: entry_kind(item.mode()),
			});
		}
		entries.sort_by(|a, b| a.name.cmp(&b.name));
		Ok(entries)
	}

	/// Read a blob or symlink target inside the tree at `rev`, optionally capped
	/// at `max_bytes`.
	pub fn read_tree_blob(
		&self,
		rev: &str,
		path: &str,
		max_bytes: Option<usize>,
	) -> Result<ShowResult> {
		let Some(clean) = normalize_tree_path(path) else {
			return Err(Error::ObjectNotFound { spec: format!("{rev}:{path}") });
		};
		if clean.is_empty() {
			return Err(Error::ObjectNotFound { spec: format!("{rev}:{path}") });
		}
		let repo = self.gix_objects()?;
		let root_tree = self.resolve_commit_tree(rev, &repo)?;
		let Some(entry) = Self::lookup_tree_entry(&repo, root_tree, &clean)? else {
			return Err(Error::ObjectNotFound { spec: format!("{rev}:{path}") });
		};
		match entry.mode.kind() {
			gix::objs::tree::EntryKind::Blob
			| gix::objs::tree::EntryKind::BlobExecutable
			| gix::objs::tree::EntryKind::Link => {},
			_ => return Err(Error::ObjectNotFound { spec: format!("{rev}:{path}") }),
		}
		let mut blob = repo
			.find_object(entry.oid)
			.map_err(|_| Error::ObjectNotFound { spec: format!("{rev}:{path}") })?
			.try_into_blob()
			.map_err(|_| Error::ObjectNotFound { spec: format!("{rev}:{path}") })?;
		Ok(cap_bytes(blob.take_data(), max_bytes))
	}

	/// Whether a change of repo-relative `path` (`/`-separated) from `before`
	/// to `after` (`None`: no file) is exactly what HEAD's latest move did to
	/// it, as `checkout`, `switch`, `reset`, `merge`, `pull`, `clone` and
	/// `worktree add` record it in HEAD's reflog:
	/// - `before` is the blob the previous HEAD recorded there, or no file where
	///   it recorded none (a new HEAD has no previous one);
	/// - `after` is the blob HEAD records, or, for a deletion, neither HEAD nor
	///   the index has the path.
	///
	/// Entries that left HEAD where it was are not moves: `worktree add -b`
	/// ends with one (its `reset --hard` to the new HEAD), and so does
	/// `reset --hard` on a branch. Uncommitted work they discard still fails
	/// the `before` test.
	///
	/// A latest entry made by a commit never matches, so content written and
	/// committed in one run counts as a change. Restoring HEAD's content over
	/// uncommitted work (`git checkout -- path`, `git reset --hard`, an edit)
	/// replaces content no previous HEAD recorded, so it counts too. Content
	/// is compared as `git add` would stage it (clean filters, line endings).
	/// `false` without a HEAD reflog, for an unborn HEAD, and for reftable
	/// repositories, which cannot be read in-process.
	///
	/// # Errors
	///
	/// Fails when the repository, the HEAD reflog, a commit or tree, the
	/// index, or a clean filter cannot be read.
	pub fn checked_out(
		&self,
		path: &str,
		before: Option<&[u8]>,
		after: Option<&[u8]>,
	) -> Result<bool> {
		const OP: &str = "git ls-tree";
		if self.is_reftable() {
			return Ok(false);
		}
		let repo = self.gix()?;
		let mut head = repo.head().map_err(|e| Error::backend(OP, e))?;
		if head.is_unborn() {
			return Ok(false);
		}
		let latest = match head.log_iter().rev() {
			Ok(Some(lines)) => lines
				.map(|line| line.map_err(|e| Error::backend(OP, e)))
				.find(|line| !line.as_ref().is_ok_and(|l| l.previous_oid == l.new_oid))
				.transpose()?,
			Ok(None) => None,
			Err(e) => return Err(Error::backend(OP, e)),
		};
		let Some(latest) = latest else {
			return Ok(false);
		};
		if latest.message.starts_with(b"commit") {
			return Ok(false);
		}
		let blob_at = |tree: &gix::Tree<'_>| -> Result<Option<gix::ObjectId>> {
			Ok(tree
				.lookup_entry_by_path(path)
				.map_err(|e| Error::backend(OP, e))?
				.filter(|entry| entry.mode().is_blob())
				.map(|entry| entry.object_id()))
		};
		let tree_of = |id: gix::ObjectId| {
			repo
				.find_commit(id)
				.map_err(|e| Error::backend(OP, e))?
				.tree()
				.map_err(|e| Error::backend(OP, e))
		};
		let previous = if latest.previous_oid.is_null() {
			None
		} else {
			blob_at(&tree_of(latest.previous_oid)?)?
		};
		let replaced = match (before, previous) {
			(None, None) => true,
			(Some(data), Some(id)) => staged_blob_is(&repo, path, data, |staged| staged == id)?,
			_ => false,
		};
		if !replaced {
			return Ok(false);
		}
		let current = blob_at(
			&head
				.peel_to_commit()
				.map_err(|e| Error::backend(OP, e))?
				.tree()
				.map_err(|e| Error::backend(OP, e))?,
		)?;
		match (after, current) {
			(Some(data), Some(id)) => staged_blob_is(&repo, path, data, |staged| staged == id),
			(None, None) => Ok(load_index_or_empty(&repo, OP)?
				.entry_by_path(path.as_bytes().as_bstr())
				.is_none()),
			_ => Ok(false),
		}
	}

	/// Resolve Git LFS's local object directory.
	pub fn lfs_media_dir(&self) -> Result<Option<PathBuf>> {
		let base = self.info().common_dir.clone();
		Ok(Some(match self.config_get("lfs.storage")? {
			Some(value) => {
				let path = PathBuf::from(value);
				if path.is_absolute() {
					path
				} else {
					base.join(path)
				}
			},
			None => base.join("lfs").join("objects"),
		}))
	}

	/// Return the filesystem target whose metadata changes when HEAD moves.
	pub fn head_watch_target(&self) -> PathBuf {
		if self.is_reftable() {
			self.info().git_dir.join("reftable")
		} else {
			self.info().head_path.clone()
		}
	}

	fn read_ref(&self, name: &str) -> Result<Option<String>> {
		if !valid_ref_path(name) {
			return Ok(None);
		}
		if self.is_reftable() {
			if let Some(target) = cli_try(self.root(), &["symbolic-ref", name])? {
				return Ok(Some(format!("ref: {target}")));
			}
			return cli_try(self.root(), &["rev-parse", "--verify", name]);
		}
		let info = self.info();
		let both = [info.git_dir.as_path(), info.common_dir.as_path()];
		let dirs = if info.git_dir == info.common_dir {
			&both[..1]
		} else {
			&both[..]
		};
		self.known_object(lookup_ref(dirs, name))
	}

	fn peel_symbolic(&self, value: Option<String>) -> Result<Option<String>> {
		let mut value = value;
		let mut seen = HashSet::new();
		while let Some(current) = value {
			let Some(target) = current.strip_prefix("ref:").map(str::trim) else {
				return Ok(Some(current));
			};
			if !seen.insert(target.to_owned()) {
				return Ok(None);
			}
			value = self.read_ref(target)?;
		}
		Ok(None)
	}

	/// `value` unless it is an object id this repository's object database
	/// lacks. Ref files are opened by path, and a link on a directory above
	/// one (`.git/refs -> /`, planted by sandboxed code) makes a host file
	/// holding 40 or 64 hex digits read as a ref; sandboxed code cannot create
	/// an object whose id equals an unknown secret, so only ids of existing
	/// objects are returned. Other values (`ref: <target>`) pass through.
	fn known_object(&self, value: Option<String>) -> Result<Option<String>> {
		let Some(value) = value else {
			return Ok(None);
		};
		if !is_object_id(&value) {
			return Ok(Some(value));
		}
		let repo = self.gix()?;
		Ok(gix::ObjectId::from_hex(value.as_bytes())
			.is_ok_and(|id| id.kind() == repo.object_hash() && repo.has_object(id))
			.then_some(value))
	}

	/// The state of the main or a linked worktree's `HEAD` at `head_path`,
	/// its branch resolved through the loose and packed refs of the common
	/// dir, its commit only when the object exists ([`Self::known_object`]).
	fn worktree_head(&self, head_path: &Path) -> Result<HeadState> {
		Ok(match read_head_file(head_path)? {
			HeadFile::Symbolic(ref_name) => HeadState::Ref {
				branch: ref_name.strip_prefix("refs/heads/").map(str::to_owned),
				commit: self.known_object(
					lookup_ref(&[&self.info().common_dir], &ref_name)
						.filter(|value| is_object_id(value)),
				)?,
				ref_name,
			},
			HeadFile::Detached(commit) => HeadState::Detached { commit: self.known_object(commit)? },
		})
	}

	/// The first `limit` commits reachable from `rev`, newest first. Like
	/// `git log -n<limit>`, the walk stops there, so older history is never
	/// read.
	fn walk_commit_ids(&self, rev: &str, limit: usize) -> Result<Vec<gix::ObjectId>> {
		let repo = self.gix()?;
		let id = repo
			.rev_parse_single(rev)
			.map_err(|err| Error::backend("git rev-list", err))?
			.detach();
		repo
			.rev_walk([id])
			.sorting(gix::revision::walk::Sorting::ByCommitTime(
				gix::traverse::commit::simple::CommitTimeOrder::NewestFirst,
			))
			.all()
			.map_err(|err| Error::backend("git rev-list", err))?
			.take(limit)
			.map(|item| {
				item
					.map(|info| info.id)
					.map_err(|err| Error::backend("git rev-list", err))
			})
			.collect()
	}
}

/// Whether `matches` accepts the blob id of worktree `data` at `path`. Content
/// Git wrote without conversion matches byte for byte; only a miss pays for
/// the clean pipeline.
fn staged_blob_is(
	repo: &gix::Repository,
	path: &str,
	data: &[u8],
	matches: impl Fn(gix::ObjectId) -> bool,
) -> Result<bool> {
	const OP: &str = "git hash-object";
	let blob_id = |data: &[u8]| {
		gix::objs::compute_hash(repo.object_hash(), gix::objs::Kind::Blob, data)
			.map_err(|e| Error::backend(OP, e))
	};
	if matches(blob_id(data)?) {
		return Ok(true);
	}
	let staged = WorktreeFilter::renormalizing(repo, OP)?.worktree_to_git(path, data.to_vec())?;
	Ok(matches(blob_id(&staged)?))
}

fn nonempty(value: &str) -> Option<String> {
	(!value.is_empty()).then(|| value.to_owned())
}
/// Whether `name` is a ref path that stays inside the git dir it is joined
/// to: relative, no `.`/`..`/empty components, no `\` and no `:` (a Windows
/// drive prefix replaces the base on join; git refnames forbid both).
fn valid_ref_path(name: &str) -> bool {
	!name.is_empty()
		&& !name.starts_with('/')
		&& !name.contains(['\\', ':'])
		&& name
			.split('/')
			.all(|component| !matches!(component, "" | "." | ".."))
}

/// Whether `value` is a full SHA-1 or SHA-256 object id in hex.
fn is_object_id(value: &str) -> bool {
	matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Largest `packed-refs` read. A line is an object id, a space and a ref
/// name (about 100 bytes), so this covers a few million refs, beyond the
/// largest monorepos, while bounding what a planted file can make the host
/// allocate.
const PACKED_REFS_LIMIT: u64 = 256 << 20;

/// Longest `packed-refs` line: an object id and a ref name, which is a path
/// in a git dir (loose refs are capped at the same size).
const PACKED_REF_LINE_LIMIT: u64 = HEAD_LIMIT;

/// Largest `.gitmodules` read: a submodule entry takes about 150 bytes, so
/// this covers about a hundred thousand submodules.
const GITMODULES_LIMIT: u64 = 16 << 20;

/// A `HEAD` file's content: a symbolic ref or a (possibly empty) detached
/// object id.
enum HeadFile {
	Symbolic(String),
	Detached(Option<String>),
}

/// Read and classify the `HEAD` at `path`. Sandboxed code can plant links,
/// FIFOs and arbitrary content there, so the file is read without following
/// links and its content is only returned when it is `ref: <ref path>` or an
/// object id; anything else fails without echoing it.
fn read_head_file(path: &Path) -> Result<HeadFile> {
	let bytes = read_git_file(path, HEAD_LIMIT, false)?;
	let content = String::from_utf8_lossy(&bytes);
	let value = content.trim();
	if let Some(name) = value.strip_prefix("ref:").map(str::trim) {
		if !valid_ref_path(name) {
			return Err(Error::backend("git read HEAD", "HEAD names an invalid ref path"));
		}
		return Ok(HeadFile::Symbolic(name.to_owned()));
	}
	if value.is_empty() {
		return Ok(HeadFile::Detached(None));
	}
	if !is_object_id(value) {
		return Err(Error::backend("git read HEAD", "HEAD holds neither a ref nor an object id"));
	}
	Ok(HeadFile::Detached(Some(value.to_owned())))
}

/// The value of ref `name` from the first of `dirs` holding it as a loose
/// ref, else from their `packed-refs`: `ref: <target>` or an object id.
/// Files are read without following links (sandboxed code can plant links
/// and FIFOs in a git dir); unreadable files and content that is neither a
/// symbolic ref nor an object id are skipped, never returned.
fn lookup_ref(dirs: &[&Path], name: &str) -> Option<String> {
	if !valid_ref_path(name) {
		return None;
	}
	for dir in dirs {
		if let Ok(bytes) = read_git_file(&dir.join(name), HEAD_LIMIT, false) {
			let content = String::from_utf8_lossy(&bytes);
			let value = content.trim();
			let valid = match value.strip_prefix("ref:") {
				Some(target) => valid_ref_path(target.trim()),
				None => is_object_id(value),
			};
			if valid {
				return Some(value.to_owned());
			}
		}
	}
	for dir in dirs {
		let Ok((file, _)) = open_git_file(&dir.join("packed-refs"), PACKED_REFS_LIMIT, false) else {
			continue;
		};
		if let Some(sha) = find_packed_ref(file, name) {
			return Some(sha);
		}
	}
	None
}

/// The object id the `packed-refs` content in `reader` records for ref
/// `name`. Read a line at a time, holding one line at most: up to
/// [`PACKED_REFS_LIMIT`] bytes overall (the file may grow after its size
/// check) and [`PACKED_REF_LINE_LIMIT`] per line. A longer line ends the
/// search; git rejects such a file as malformed too.
fn find_packed_ref(reader: impl Read, name: &str) -> Option<String> {
	let mut reader = BufReader::new(reader.take(PACKED_REFS_LIMIT));
	let mut line = Vec::new();
	loop {
		line.clear();
		let read = (&mut reader)
			.take(PACKED_REF_LINE_LIMIT)
			.read_until(b'\n', &mut line)
			.ok()?;
		if read == 0
			|| (!line.ends_with(b"\n")
				&& u64::try_from(read).is_ok_and(|read| read >= PACKED_REF_LINE_LIMIT))
		{
			return None;
		}
		let text = line.trim_ascii();
		if text.starts_with(b"#") || text.starts_with(b"^") {
			continue;
		}
		let Some(space) = text.iter().position(|&byte| byte == b' ') else {
			continue;
		};
		if &text[space + 1..] == name.as_bytes()
			&& let Ok(sha) = std::str::from_utf8(&text[..space])
			&& is_object_id(sha)
		{
			return Some(sha.to_owned());
		}
	}
}

/// The admin dir (resolved) and checkout of the linked worktree whose
/// admin entry is `admin`. Git lists every admin entry whose `gitdir` it can
/// read, and marks one prunable (still listed, its branch still checked out)
/// when the `.git` that `gitdir` names no longer exists. This accepts such
/// an entry when `admin` resolves to a directory directly under `admins`
/// (the resolved `<common>/worktrees`) and, when the named `.git` exists,
/// only if it points back at `admin`; when nothing exists at the checkout
/// path (its folder was deleted), the entry is listed as git lists it.
/// Sandboxed code can plant admin entries, swap them for links to another
/// repository's, and write any path into `gitdir`; such an entry is
/// skipped. Files are read without following links.
fn linked_worktree(admins: &Path, admin: &Path) -> Option<(PathBuf, PathBuf)> {
	let admin = admin.canonicalize().ok()?;
	if admin.parent() != Some(admins) {
		return None;
	}
	let pointer = read_git_file(&admin.join("gitdir"), HEAD_LIMIT, false).ok()?;
	let dotgit = admin.join(String::from_utf8_lossy(&pointer).trim());
	let root = dotgit.parent()?.to_owned();
	let back = match read_git_file(&dotgit, HEAD_LIMIT, false) {
		Ok(back) => back,
		Err(err)
			if err.kind() == std::io::ErrorKind::NotFound
				&& std::fs::symlink_metadata(&root)
					.is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound) =>
		{
			return Some((admin, root));
		},
		Err(_) => return None,
	};
	let back = String::from_utf8_lossy(&back);
	let target = root.join(back.trim().strip_prefix("gitdir:")?.trim());
	(target.canonicalize().ok()? == admin).then_some((admin, root))
}

/// `<root>/<path>`, a submodule checkout listed in `root`'s `.gitmodules`,
/// when it has a `.git` and neither it, a directory on the way to it below
/// `root`, nor its `.git` is a link. Sandboxed code can plant
/// `sub -> <host repo>`; following it would probe host paths, read the host
/// repo's `.gitmodules` and hand its directory on as a submodule (Git's
/// leading-symlink check refuses such paths too).
fn submodule_checkout(root: &Path, path: &str) -> Option<PathBuf> {
	let mut full = root.to_owned();
	for component in Path::new(path).components() {
		full.push(component);
		if std::fs::symlink_metadata(&full)
			.ok()?
			.file_type()
			.is_symlink()
		{
			return None;
		}
	}
	let dotgit = std::fs::symlink_metadata(full.join(".git")).ok()?;
	(!dotgit.file_type().is_symlink()).then_some(full)
}

fn bytes_to_path(value: &gix::bstr::BStr) -> String {
	value.to_str_lossy().into_owned()
}

/// Whether any regular file (or symlink) exists beneath `dir`. git omits
/// untracked directories that hold nothing but empty directories.
fn dir_contains_file(dir: &Path) -> bool {
	let Ok(entries) = std::fs::read_dir(dir) else {
		return false;
	};
	for entry in entries.flatten() {
		match entry.file_type() {
			Ok(kind) if kind.is_dir() => {
				if dir_contains_file(&entry.path()) {
					return true;
				}
			},
			Ok(_) => return true,
			Err(_) => {},
		}
	}
	false
}
fn set_index(
	states: &mut BTreeMap<String, (char, char, Option<String>)>,
	path: &gix::bstr::BStr,
	code: char,
	old: Option<String>,
) {
	states
		.entry(bytes_to_path(path))
		.and_modify(|s| {
			s.0 = code;
			s.2.clone_from(&old);
		})
		.or_insert((code, ' ', old));
}
fn set_worktree(
	states: &mut BTreeMap<String, (char, char, Option<String>)>,
	path: &gix::bstr::BStr,
	code: char,
) {
	states
		.entry(bytes_to_path(path))
		.and_modify(|s| s.1 = code)
		.or_insert((' ', code, None));
}

fn cli_try(cwd: &Path, args: &[&str]) -> Result<Option<String>> {
	let owned: Vec<_> = args.iter().map(|v| (*v).to_owned()).collect();
	let out = super::cli::run_sync(cwd, &owned, super::cli::SYNC_TIMEOUT)?;
	if out.exit_code != 0 {
		return Ok(None);
	}
	Ok(nonempty(out.stdout.trim()))
}
fn cli_text(cwd: &Path, args: &[&str]) -> Result<String> {
	let owned: Vec<_> = args.iter().map(|v| (*v).to_owned()).collect();
	cli_text_owned(cwd, &owned, super::cli::SYNC_TIMEOUT)
}
fn cli_text_owned(cwd: &Path, args: &[String], timeout: std::time::Duration) -> Result<String> {
	Ok(super::cli::run_sync(cwd, args, timeout)?
		.into_checked(args)?
		.stdout)
}

/// [`cli_text_owned`] with an explicit retention cap, for reads whose output is
/// the return value rather than a diagnostic.
fn cli_text_owned_capped(
	cwd: &Path,
	args: &[String],
	timeout: std::time::Duration,
	limit: usize,
) -> Result<String> {
	Ok(super::cli::run_sync_capped(cwd, args, timeout, limit)?
		.into_checked(args)?
		.stdout)
}

/// Retention cap for path-list captures.
///
/// A thread-local in test builds: the walk runs on the calling thread, so a
/// test lowers the cap for its own invocations without truncating captures in
/// tests running concurrently.
#[cfg(test)]
fn path_list_capture_limit() -> usize {
	tests::CAPTURE_LIMIT.get()
}

#[cfg(not(test))]
const fn path_list_capture_limit() -> usize {
	super::cli::OUTPUT_LIMIT_BYTES
}
fn cli_lines(cwd: &Path, args: &[&str]) -> Result<Vec<String>> {
	Ok(cli_text(cwd, args)?
		.lines()
		.filter(|s| !s.is_empty())
		.map(str::to_owned)
		.collect())
}

fn quote_path(path: &str) -> String {
	if path
		.bytes()
		.all(|b| (0x20..0x7f).contains(&b) && b != b'"' && b != b'\\')
	{
		return path.to_owned();
	}
	let mut out = String::from("\"");
	for byte in path.bytes() {
		match byte {
			b'\\' => out.push_str("\\\\"),
			b'"' => out.push_str("\\\""),
			b'\n' => out.push_str("\\n"),
			b'\r' => out.push_str("\\r"),
			b'\t' => out.push_str("\\t"),
			0x20..=0x7e => out.push(char::from(byte)),
			_ => {
				use std::fmt::Write as _;
				let _ = write!(out, "\\{byte:03o}");
			},
		}
	}
	out.push('"');
	out
}
fn version_sort_desc(values: &mut [String]) {
	values.sort_by(|a, b| version_key(b).cmp(&version_key(a)).then_with(|| b.cmp(a)));
}
fn version_key(value: &str) -> Vec<(bool, String)> {
	value
		.split_inclusive(|c: char| c.is_ascii_digit())
		.map(|s| {
			let digits = s.trim_matches(|c: char| !c.is_ascii_digit());
			(
				!digits.is_empty(),
				if digits.is_empty() {
					s.to_owned()
				} else {
					format!("{:020}", digits.parse::<u64>().unwrap_or(u64::MAX))
				},
			)
		})
		.collect()
}

fn entry_from_head(path: PathBuf, head: &HeadState) -> WorktreeEntry {
	WorktreeEntry {
		path,
		head: head.commit().map(str::to_owned),
		branch: match head {
			HeadState::Ref { ref_name, .. } => Some(ref_name.clone()),
			HeadState::Detached { .. } => None,
		},
		detached: matches!(head, HeadState::Detached { .. }),
	}
}
fn parse_worktree_cli(raw: &str) -> Vec<WorktreeEntry> {
	let mut out = Vec::new();
	for record in raw.split("\n\n") {
		let mut path = None;
		let mut head = None;
		let mut branch = None;
		let mut detached = false;
		for line in record.lines() {
			if let Some(v) = line.strip_prefix("worktree ") {
				path = Some(PathBuf::from(v));
			} else if let Some(v) = line.strip_prefix("HEAD ") {
				head = nonempty(v);
			} else if let Some(v) = line.strip_prefix("branch ") {
				branch = nonempty(v);
			} else if line == "detached" {
				detached = true;
			}
		}
		if let Some(path) = path {
			out.push(WorktreeEntry { path, head, branch, detached });
		}
	}
	out
}
fn commit_subject(commit: &gix::Commit<'_>) -> gix::Result<String> {
	Ok(commit
		.message()?
		.title
		.to_str_lossy()
		.trim_end_matches('\n')
		.to_owned())
}
fn tree_entry_id(tree: &gix::Tree<'_>, path: &str) -> Result<Option<String>> {
	Ok(tree
		.lookup_entry_by_path(path)
		.map_err(|e| Error::backend("git rev-list", e))?
		.map(|e| e.id().detach().to_string()))
}
fn tree_entry_id_and_mode(
	tree: &gix::Tree<'_>,
	path: &str,
) -> Result<Option<(gix::object::tree::EntryMode, gix::ObjectId)>> {
	Ok(tree
		.lookup_entry_by_path(path)
		.map_err(|e| Error::backend("git log", e))?
		.map(|e| (e.mode(), e.object_id())))
}
fn parse_commit_details(raw: &str) -> CommitDetails {
	let mut fields = raw.splitn(6, '\0');
	let sha = fields.next().unwrap_or_default().to_owned();
	let parents = fields
		.next()
		.unwrap_or_default()
		.split_whitespace()
		.map(str::to_owned)
		.collect();
	let name = fields.next().unwrap_or_default().to_owned();
	let email = fields.next().unwrap_or_default().to_owned();
	let date = fields.next().and_then(nonempty);
	let raw_message = fields.next().unwrap_or_default();
	let message = raw_message
		.strip_suffix('\n')
		.unwrap_or(raw_message)
		.to_owned();
	CommitDetails { sha, parents, author: CommitAuthor { name, email, date }, message }
}
pub(crate) fn literal_pathspec(path: &str) -> String {
	format!(":(literal){path}")
}
fn normalize_tree_path(path: &str) -> Option<String> {
	let mut parts = Vec::new();
	for segment in path.split('/') {
		if segment.is_empty() || segment == "." {
			continue;
		}
		if segment == ".." {
			return None;
		}
		parts.push(segment);
	}
	Some(parts.join("/"))
}
const fn entry_kind(mode: gix::objs::tree::EntryMode) -> TreeNodeKind {
	match mode.kind() {
		gix::objs::tree::EntryKind::Tree => TreeNodeKind::Tree,
		gix::objs::tree::EntryKind::Blob | gix::objs::tree::EntryKind::BlobExecutable => {
			TreeNodeKind::Blob
		},
		gix::objs::tree::EntryKind::Link => TreeNodeKind::Symlink,
		gix::objs::tree::EntryKind::Commit => TreeNodeKind::Submodule,
	}
}

fn path_matches(path: &str, wanted: &str) -> bool {
	let wanted = wanted.trim_end_matches('/');
	path == wanted
		|| path
			.strip_prefix(wanted)
			.is_some_and(|rest| rest.starts_with('/'))
}
/// `path =` values from `.gitmodules`, keeping only plain relative paths:
/// like Git, reject absolute, `.`, and `..` components, which could escape
/// the checkout or make the recursive walk revisit a parent forever. The
/// file is in a checkout sandboxed code can write, so a link (Git refuses to
/// index a symlinked `.gitmodules` too), FIFO or oversized file reads as none.
fn parse_gitmodules(path: &Path) -> Vec<String> {
	let Ok(bytes) = read_git_file(path, GITMODULES_LIMIT, false) else {
		return Vec::new();
	};
	String::from_utf8_lossy(&bytes)
		.lines()
		.filter_map(|line| {
			let line = line.trim();
			let (key, value) = line.split_once('=')?;
			let value = value.trim();
			(key.trim().eq_ignore_ascii_case("path")
				&& !value.is_empty()
				&& Path::new(value)
					.components()
					.all(|component| matches!(component, std::path::Component::Normal(_))))
			.then(|| value.to_owned())
		})
		.collect()
}
fn cap_bytes(mut bytes: Vec<u8>, max: Option<usize>) -> ShowResult {
	let truncated = max.is_some_and(|cap| bytes.len() > cap);
	if let Some(cap) = max {
		bytes.truncate(cap);
	}
	ShowResult { bytes, truncated }
}

/// Load a repository-local git config file (`config` or `config.worktree`)
/// and resolve its `[include]` / `[includeIf]` directives without loading
/// global/system config or environment overrides.
fn load_local_config(
	path: std::path::PathBuf,
	common_dir: &Path,
) -> Result<Option<gix::config::File>> {
	match std::fs::metadata(&path) {
		Ok(_) => {},
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
		Err(err) => return Err(Error::backend("git config", err)),
	}
	let mut config = gix::config::File::from_path_no_includes(path, gix::config::Source::Local)
		.map_err(|e| Error::backend("git config", e))?;
	let home_dir = std::env::var_os("HOME")
		.or_else(|| std::env::var_os("USERPROFILE"))
		.map(std::path::PathBuf::from);
	let head_ref = read_git_file(&common_dir.join("HEAD"), HEAD_LIMIT, false)
		.ok()
		.and_then(|bytes| String::from_utf8(bytes).ok())
		.and_then(|head| {
			head
				.trim()
				.strip_prefix("ref:")
				.map(str::trim)
				.map(str::to_owned)
		})
		.and_then(|target| gix::refs::FullName::try_from(target).ok());
	let interpolate = gix::config::path::interpolate::Context {
		git_install_dir: None,
		home_dir:        home_dir.as_deref(),
		home_for_user:   Some(gix::config::path::interpolate::home_for_user),
	};
	let conditional = gix::config::file::includes::conditional::Context {
		git_dir:     Some(common_dir),
		branch_name: head_ref.as_ref().map(gix::refs::FullName::as_ref),
	};
	let options = gix::config::file::init::Options {
		includes: gix::config::file::includes::Options::follow(interpolate, conditional).strict(),
		..Default::default()
	};
	config
		.resolve_includes(options)
		.map_err(|e| Error::backend("git config", e))?;
	Ok(Some(config))
}

#[cfg(test)]
mod tests {
	use std::{fs, process::Command};

	use tempfile::TempDir;

	use super::*;

	type TestResult = std::result::Result<(), Box<dyn std::error::Error>>;

	fn git(cwd: &Path, args: &[&str]) -> std::result::Result<String, Box<dyn std::error::Error>> {
		let output = Command::new("git").current_dir(cwd).args(args).output()?;
		if !output.status.success() {
			return Err(
				format!("git {} failed: {}", args.join(" "), String::from_utf8_lossy(&output.stderr))
					.into(),
			);
		}
		Ok(String::from_utf8(output.stdout)?)
	}

	fn repo() -> std::result::Result<(TempDir, GitRepo), Box<dyn std::error::Error>> {
		let dir = tempfile::tempdir()?;
		git(dir.path(), &["init", "-b", "main"])?;
		git(dir.path(), &["config", "user.name", "Test User"])?;
		git(dir.path(), &["config", "user.email", "test@example.com"])?;
		let repo = GitRepo::require(dir.path())?;
		Ok((dir, repo))
	}

	fn commit(cwd: &Path, name: &str, contents: &str, subject: &str) -> TestResult {
		fs::write(cwd.join(name), contents)?;
		git(cwd, &["add", name])?;
		git(cwd, &["commit", "-m", subject])?;
		Ok(())
	}

	#[test]
	fn checked_out_matches_only_what_heads_latest_move_wrote() -> TestResult {
		let (dir, repo) = repo()?;
		let root = dir.path();
		commit(root, "f.txt", "one\n", "one")?;
		commit(root, "gone.txt", "gone\n", "gone")?;
		commit(root, "f.txt", "two\n", "two")?;
		let one = Some(b"one\n".as_slice());
		let two = Some(b"two\n".as_slice());

		// A commit wrote f.txt: content written and committed in one run is a
		// change.
		assert!(!repo.checked_out("f.txt", one, two)?);

		// A checkout rewrote f.txt and removed gone.txt, exactly as the move did.
		git(root, &["checkout", "-q", "--detach", "HEAD~2"])?;
		assert!(repo.checked_out("f.txt", two, one)?);
		assert!(repo.checked_out("gone.txt", Some(b"gone\n"), None)?);
		// Restoring HEAD's content over other content is not what the move did.
		assert!(!repo.checked_out("f.txt", Some(b"uncommitted\n"), one)?);
		// Deleting an untracked file is never Git's.
		assert!(!repo.checked_out("draft.txt", Some(b"gone\n"), None)?);

		// `reset --hard` over uncommitted work does not move HEAD: the discard
		// counts.
		git(root, &["reset", "-q", "--hard"])?;
		assert!(!repo.checked_out("f.txt", Some(b"uncommitted\n"), one)?);

		// A new worktree's files are its HEAD's, created where no previous HEAD
		// was.
		let added = root.join("added");
		git(root, &["worktree", "add", "-q", "--detach", "added", "main"])?;
		let worktree = GitRepo::require(&added)?;
		assert!(worktree.checked_out("f.txt", None, two)?);
		assert!(!worktree.checked_out("f.txt", None, one)?);

		// `worktree add -b` ends with a `reset --hard` that logs a no-op move;
		// the files are still the new HEAD's.
		let branched = root.join("branched");
		git(root, &["worktree", "add", "-q", "-b", "wt", "branched", "main"])?;
		let worktree = GitRepo::require(&branched)?;
		assert!(worktree.checked_out("f.txt", None, two)?);
		// A later `reset --hard` on the branch logs another no-op move; the
		// work it discards still counts.
		git(&branched, &["reset", "-q", "--hard"])?;
		assert!(!worktree.checked_out("f.txt", Some(b"uncommitted\n"), two)?);
		Ok(())
	}

	#[test]
	fn operation_kind_names_state_files_and_distinguishes_am_from_rebase() -> TestResult {
		let (_dir, repo) = repo()?;
		let git_dir = &repo.info().git_dir;
		assert_eq!(repo.operation_kind()?, None);
		assert!(!repo.operation_in_progress()?);
		for (marker, kind) in
			[("MERGE_HEAD", "merge"), ("CHERRY_PICK_HEAD", "cherry-pick"), ("REVERT_HEAD", "revert")]
		{
			fs::write(git_dir.join(marker), "")?;
			assert_eq!(repo.operation_kind()?, Some(kind));
			assert!(repo.operation_in_progress()?);
			fs::remove_file(git_dir.join(marker))?;
		}
		fs::create_dir(git_dir.join("rebase-merge"))?;
		assert_eq!(repo.operation_kind()?, Some("rebase"));
		assert!(repo.operation_in_progress()?);
		fs::remove_dir(git_dir.join("rebase-merge"))?;
		fs::create_dir(git_dir.join("rebase-apply"))?;
		assert_eq!(repo.operation_kind()?, Some("rebase"));
		assert!(repo.operation_in_progress()?);
		fs::write(git_dir.join("rebase-apply/applying"), "")?;
		assert_eq!(repo.operation_kind()?, Some("am"));
		assert!(repo.operation_in_progress()?);
		fs::remove_dir_all(git_dir.join("rebase-apply"))?;
		// Git can retain REBASE_HEAD after the rebase has finished.
		fs::write(git_dir.join("REBASE_HEAD"), "")?;
		assert_eq!(repo.operation_kind()?, None);
		assert!(!repo.operation_in_progress()?);
		// Multi-commit cherry-pick/revert sequencer without
		// CHERRY_PICK_HEAD/REVERT_HEAD.
		fs::create_dir_all(git_dir.join("sequencer"))?;
		fs::write(git_dir.join("sequencer/todo"), "pick deadbeef\n")?;
		assert_eq!(repo.operation_kind()?, Some("cherry-pick"));
		fs::write(git_dir.join("CHERRY_PICK_HEAD"), "deadbeef\n")?;
		assert_eq!(repo.operation_kind()?, Some("cherry-pick"));
		fs::remove_file(git_dir.join("CHERRY_PICK_HEAD"))?;
		fs::write(git_dir.join("sequencer/todo"), "revert deadbeef\n")?;
		assert_eq!(repo.operation_kind()?, Some("revert"));
		fs::remove_dir_all(git_dir.join("sequencer"))?;
		Ok(())
	}

	#[test]
	fn operation_kind_detects_unmerged_index_without_state_files() -> TestResult {
		let (dir, repo) = repo()?;
		let root = dir.path();
		commit(root, "conflict.txt", "base\n", "base")?;
		fs::write(root.join("conflict.txt"), "stashed\n")?;
		git(root, &["stash", "push", "-m", "stashed"])?;
		commit(root, "conflict.txt", "main\n", "main")?;
		assert!(git(root, &["stash", "pop"]).is_err());
		assert!(!git(root, &["ls-files", "--unmerged"])?.is_empty());
		for marker in
			["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]
		{
			assert!(!repo.info().git_dir.join(marker).exists());
		}
		assert_eq!(repo.operation_kind()?, Some("unmerged-index"));
		assert!(repo.operation_in_progress()?);
		fs::write(root.join("conflict.txt"), "resolved\n")?;
		git(root, &["add", "conflict.txt"])?;
		assert_eq!(repo.operation_kind()?, None);
		assert!(!repo.operation_in_progress()?);
		Ok(())
	}

	#[test]
	fn bounded_logs_read_only_the_requested_prefix_like_git_log() -> TestResult {
		let (dir, repo) = repo()?;
		commit(dir.path(), "one", "one\n", "first")?;
		let first = repo.head_sha()?.ok_or("missing HEAD")?;
		commit(dir.path(), "two", "two\n", "second")?;
		commit(dir.path(), "three", "three\n", "third")?;
		assert_eq!(repo.log_subjects(1)?, ["third"]);
		assert!(repo.log_subjects(0)?.is_empty());
		assert!(repo.log_onelines(0)?.is_empty());
		assert_eq!(
			repo.log_onelines(1)?,
			git(dir.path(), &["log", "-1", "--oneline", "--no-decorate"])?
				.lines()
				.map(str::to_owned)
				.collect::<Vec<_>>()
		);
		fs::remove_file(
			dir.path()
				.join(".git/objects")
				.join(&first[..2])
				.join(&first[2..]),
		)?;
		// A fresh handle cannot satisfy the missing ancestor from an object
		// cache. A prefix that stops before it never reads it, as `git log -1`
		// does not; a walk that reaches it reports it.
		let repo = GitRepo::require(dir.path())?;
		assert_eq!(repo.log_subjects(1)?, ["third"]);
		assert_eq!(repo.log_onelines(1)?.len(), 1);
		assert!(repo.log_subjects(0)?.is_empty());
		for result in [repo.log_subjects(3), repo.log_onelines(3)] {
			assert!(matches!(result, Err(Error::Backend { context: "git rev-list", .. })));
		}
		Ok(())
	}

	#[test]
	fn submodule_paths_skip_escaping_and_self_referential_entries() -> TestResult {
		let outer = tempfile::tempdir()?;
		let root = outer.path().join("root");
		fs::create_dir_all(root.join("sub"))?;
		fs::create_dir_all(outer.path().join("victim"))?;
		git(&root, &["init", "-q"])?;
		git(&root.join("sub"), &["init", "-q"])?;
		git(&outer.path().join("victim"), &["init", "-q"])?;
		// `.` and `a/..` would re-enqueue the root forever; `../victim` and the
		// absolute path point at a real checkout outside the repository.
		let absolute = outer.path().join("victim");
		fs::write(
			root.join(".gitmodules"),
			format!(
				"[submodule \"self\"]\n\tpath = .\n[submodule \"up\"]\n\tpath = sub/..\n[submodule \
				 \"escape\"]\n\tpath = ../victim\n[submodule \"abs\"]\n\tpath = {}\n[submodule \
				 \"sub\"]\n\tpath = sub\n",
				absolute.display()
			),
		)?;
		assert_eq!(GitRepo::require(&root)?.submodule_paths()?, ["sub"]);
		Ok(())
	}

	thread_local! {
		/// Retention cap consulted by [`path_list_capture_limit`]; per-thread so
		/// lowering it here cannot truncate captures in concurrent tests.
		pub(super) static CAPTURE_LIMIT: std::cell::Cell<usize> =
			const { std::cell::Cell::new(super::super::cli::OUTPUT_LIMIT_BYTES) };
	}

	/// Run `f` with the path-list capture cap lowered to `limit`.
	fn with_capture_limit<R>(limit: usize, f: impl FnOnce() -> R) -> R {
		struct Restore(usize);
		impl Drop for Restore {
			fn drop(&mut self) {
				CAPTURE_LIMIT.set(self.0);
			}
		}
		let _restore = Restore(CAPTURE_LIMIT.get());
		CAPTURE_LIMIT.set(limit);
		f()
	}

	/// Create `count` untracked files whose combined path bytes exceed any small
	/// capture cap, and return them in the order git reports.
	fn untracked_fixture(
		root: &Path,
		count: usize,
	) -> std::result::Result<Vec<String>, Box<dyn std::error::Error>> {
		let mut expected = Vec::with_capacity(count);
		for index in 0..count {
			let name = format!("{}-{index:03}.txt", "u".repeat(40));
			fs::write(root.join(&name), "x")?;
			expected.push(name);
		}
		expected.sort();
		Ok(expected)
	}

	#[test]
	fn is_dirty_answers_from_a_capped_capture() -> TestResult {
		let (dir, repo) = repo()?;
		let root = dir.path();
		commit(root, "tracked", "tracked\n", "tracked")?;
		assert!(!repo.is_dirty()?);

		// Enough entries that the porcelain rendering outgrows
		// DIRTY_PROBE_CAPTURE_LIMIT, so the answer has to survive a capture that
		// was cut short rather than depend on reading the whole listing.
		untracked_fixture(root, 150)?;
		let full = repo.status_porcelain(&StatusOptions::default())?;
		assert!(
			full.len() > DIRTY_PROBE_CAPTURE_LIMIT,
			"fixture must outgrow the probe cap, got {} bytes",
			full.len()
		);
		assert!(repo.is_dirty()?);
		Ok(())
	}

	#[test]
	fn ls_files_returns_every_untracked_path_when_the_capture_truncates() -> TestResult {
		let (dir, repo) = repo()?;
		let root = dir.path();
		commit(root, "tracked", "tracked\n", "tracked")?;
		let expected = untracked_fixture(root, 60)?;
		// Pin the precondition: at this cap the subprocess capture really is cut
		// short, so the equality below is evidence of the in-process retry and
		// not of a capture that happened to fit.
		let capped = cli_text_owned_capped(
			root,
			&["ls-files".to_owned(), "-z".to_owned(), "--others".to_owned()],
			super::super::cli::SYNC_TIMEOUT,
			256,
		)?;
		assert!(super::super::cli::is_truncated(&capped), "fixture must overflow the cap");

		let listed = with_capture_limit(256, || repo.ls_files(true, true))?;
		assert_eq!(listed, expected);
		Ok(())
	}

	/// Initialize a reftable repository, or report that this git cannot.
	///
	/// `--ref-format` arrived in git 2.45. There is no way to fake the fixture
	/// on an older binary: writing `extensions.refstorage = reftable` by hand
	/// makes git reject the repository outright, so every command in the test
	/// would fail for the wrong reason.
	fn init_reftable(root: &Path) -> std::result::Result<bool, Box<dyn std::error::Error>> {
		let out = Command::new("git")
			.current_dir(root)
			.args(["init", "-q", "-b", "main", "--ref-format=reftable"])
			.output()?;
		if out.status.success() {
			return Ok(true);
		}
		let stderr = String::from_utf8_lossy(&out.stderr);
		if stderr.contains("ref-format") {
			eprintln!("skipping reftable coverage: this git has no --ref-format ({})", stderr.trim());
			return Ok(false);
		}
		Err(format!("git init --ref-format=reftable failed: {stderr}").into())
	}

	#[test]
	fn reftable_ls_files_errors_rather_than_returning_a_truncated_prefix() -> TestResult {
		let dir = tempfile::tempdir()?;
		let root = dir.path();
		if !init_reftable(root)? {
			return Ok(());
		}
		git(root, &["config", "user.name", "Test User"])?;
		git(root, &["config", "user.email", "test@example.com"])?;
		let repo = GitRepo::require(root)?;
		assert!(repo.is_reftable(), "fixture must use reftable ref storage");
		let expected = untracked_fixture(root, 60)?;

		// Uncapped, the reftable repo reads through the same CLI path.
		assert_eq!(repo.ls_files(true, true)?, expected);

		// Capped, there is no in-process walk to fall back to, so a short list
		// must surface as an error instead of a silent prefix.
		let err = with_capture_limit(256, || repo.ls_files(true, true))
			.expect_err("truncated reftable listing must fail");
		assert!(err.to_string().contains("capture limit"), "unexpected error: {err}");
		Ok(())
	}

	#[test]
	fn read_head_branch_detached_unborn_and_packed() -> TestResult {
		let (dir, repo) = repo()?;
		assert_eq!(repo.head()?, HeadState::Ref {
			ref_name: "refs/heads/main".to_owned(),
			branch:   Some("main".to_owned()),
			commit:   None,
		});
		commit(dir.path(), "one", "one\n", "one")?;
		let sha = git(dir.path(), &["rev-parse", "HEAD"])?.trim().to_owned();
		assert_eq!(repo.head_sha()?, Some(sha.clone()));
		git(dir.path(), &["pack-refs", "--all", "--prune"])?;
		assert_eq!(repo.head_sha()?, Some(sha.clone()));
		git(dir.path(), &["checkout", "--detach"])?;
		assert_eq!(repo.head()?, HeadState::Detached { commit: Some(sha) });
		assert_eq!(repo.current_branch()?, None);
		Ok(())
	}

	#[test]
	fn merge_base_resolves_rejects_and_errors() -> TestResult {
		let (dir, repo) = repo()?;
		let root = dir.path();
		commit(root, "base", "base\n", "base")?;
		let fork = git(root, &["rev-parse", "HEAD"])?.trim().to_owned();

		git(root, &["checkout", "-b", "feature"])?;
		commit(root, "feature", "feature\n", "feature")?;
		git(root, &["checkout", "main"])?;
		commit(root, "advance", "advance\n", "advance")?;

		// Divergent branches share the fork commit as their merge base.
		assert_eq!(repo.merge_base("main", "feature")?, Some(fork));

		// Orphan branch has no common ancestor: `None`, not an error.
		git(root, &["checkout", "--orphan", "orphan"])?;
		git(root, &["rm", "-rf", "."])?;
		commit(root, "other", "other\n", "orphan")?;
		assert_eq!(repo.merge_base("main", "orphan")?, None);

		// A missing ref is a fatal failure, never reported as "no merge base".
		assert!(repo.merge_base("main", "does-not-exist").is_err());
		Ok(())
	}
	#[test]
	fn read_status_porcelain_survives_output_larger_than_pipe_buffer() -> TestResult {
		let (dir, repo) = repo()?;
		commit(dir.path(), "seed", "seed\n", "initial")?;
		// >64 KiB of porcelain output: the sync CLI runner used to poll
		// `try_wait` without draining the pipes, so a chatty child blocked on
		// a full pipe and died as a spurious `CliTimeout`.
		for i in 0..3000 {
			fs::write(
				dir.path()
					.join(format!("untracked-scratch-file-{i:04}.txt")),
				"x\n",
			)?;
		}
		let text = repo.status_porcelain(&StatusOptions {
			untracked: UntrackedMode::All,
			..Default::default()
		})?;
		assert_eq!(text.lines().count(), 3000);
		Ok(())
	}

	#[test]
	fn read_status_matches_porcelain_oracle() -> TestResult {
		let (dir, repo) = repo()?;
		commit(dir.path(), "rename-me", "rename\n", "initial")?;
		fs::write(dir.path().join("staged"), "staged\n")?;
		git(dir.path(), &["add", "staged"])?;
		fs::write(dir.path().join("staged"), "staged\nmodified\n")?;
		git(dir.path(), &["mv", "rename-me", "renamed"])?;
		fs::write(dir.path().join("untracked"), "new\n")?;
		// Intent-to-add (`git add -N`) must surface as an unstaged addition
		// (` A`); it was previously skipped and invisible to the git TUI.
		fs::write(dir.path().join("promised"), "promised\n")?;
		git(dir.path(), &["add", "-N", "promised"])?;
		// An untracked DIRECTORY must collapse to one entry (git porcelain
		// default) — the status line summary counted 25 instead of 5 on a
		// real repo when this used per-file emission.
		fs::create_dir(dir.path().join("newdir"))?;
		fs::write(dir.path().join("newdir").join("a"), "a\n")?;
		fs::write(dir.path().join("newdir").join("b"), "b\n")?;
		// Directories containing no files anywhere beneath them are invisible
		// to `git status`, even when nested (regression: phantom `?? undefined/`
		// entries for empty scaffold dirs).
		fs::create_dir_all(dir.path().join("empty").join("nested"))?;
		let expected = git(dir.path(), &["status", "--porcelain", "--untracked-files=normal"])?;
		let actual = repo.status_porcelain(&StatusOptions::default())?;
		assert_eq!(actual.as_bytes(), expected.as_bytes());
		// The in-process gitoxide fallback (hosts without a git binary) must
		// render the same bytes as the CLI-first public path.
		let fallback = repo.status_porcelain_gix(&StatusOptions::default())?;
		assert_eq!(fallback.as_bytes(), expected.as_bytes());
		assert_eq!(repo.status_summary()?, StatusSummary {
			staged:    2,
			unstaged:  2,
			untracked: 2,
		});
		Ok(())
	}

	#[test]
	fn read_range_is_oldest_first_and_config_is_trimmed() -> TestResult {
		let (dir, repo) = repo()?;
		commit(dir.path(), "one", "one\n", "one")?;
		let base = git(dir.path(), &["rev-parse", "HEAD"])?.trim().to_owned();
		commit(dir.path(), "two", "two\n", "two")?;
		let second = git(dir.path(), &["rev-parse", "HEAD"])?.trim().to_owned();
		commit(dir.path(), "three", "three\n", "three")?;
		let third = git(dir.path(), &["rev-parse", "HEAD"])?.trim().to_owned();
		assert_eq!(repo.rev_list_range(&base, "HEAD")?, vec![second, third]);
		git(dir.path(), &["config", "custom.value", "  configured  "])?;
		assert_eq!(repo.config_get("custom.value")?, Some("configured".to_owned()));
		assert_eq!(repo.config_get("custom.missing")?, None);
		Ok(())
	}

	#[test]
	fn read_objects_logs_and_refs() -> TestResult {
		let (dir, repo) = repo()?;
		commit(dir.path(), "one", "one\n", "first subject")?;
		let first = repo.head_sha()?.ok_or("missing HEAD")?;
		commit(dir.path(), "two", "two\n", "second subject")?;
		let second = repo.head_sha()?.ok_or("missing HEAD")?;
		git(dir.path(), &["tag", "-a", "v1.2.0", "-m", "release", "HEAD"])?;

		assert_eq!(repo.resolve_ref("main")?, Some(second.clone()));
		assert!(repo.ref_exists("refs/heads/main")?);
		assert_eq!(repo.tags_at("HEAD")?, vec!["v1.2.0"]);
		assert_eq!(repo.list_branches(false)?, vec!["main"]);
		assert_eq!(repo.log_subjects(2)?, vec!["second subject", "first subject"]);
		let expected_onelines: Vec<_> =
			git(dir.path(), &["log", "-2", "--oneline", "--no-decorate"])?
				.lines()
				.map(str::to_owned)
				.collect();
		assert_eq!(repo.log_onelines(2)?, expected_onelines);
		assert_eq!(repo.rev_list_touching("HEAD", "two", 10)?, vec![second.clone()]);
		assert_eq!(repo.ls_tree("HEAD", &[])?, vec![
			TreeEntry { path: "one".to_owned(), mode: 0o100644 },
			TreeEntry { path: "two".to_owned(), mode: 0o100644 },
		]);
		let shown = repo.show_blob("HEAD:two", Some(3))?;
		assert_eq!(shown.bytes, b"two");
		assert!(shown.truncated);
		let details = repo.commit_details("HEAD")?;
		assert_eq!(details.sha, second);
		assert_eq!(details.parents, vec![first]);
		assert_eq!(details.author.name, "Test User");
		assert_eq!(details.message, "second subject");

		git(dir.path(), &["remote", "add", "origin", "https://example.test/repo"])?;
		assert_eq!(repo.remote_list()?, vec!["origin"]);
		assert_eq!(repo.remote_url("origin")?.as_deref(), Some("https://example.test/repo"));
		assert_eq!(repo.lfs_media_dir()?, Some(repo.info().common_dir.join("lfs").join("objects")));
		assert_eq!(repo.head_watch_target(), repo.info().head_path);
		Ok(())
	}

	#[test]
	fn read_ls_tree_includes_gitlinks_without_loading_their_objects() -> TestResult {
		let (dir, repo) = repo()?;
		commit(dir.path(), "plain", "text\n", "seed")?;
		let missing = "1234567890123456789012345678901234567890";
		git(dir.path(), &[
			"update-index",
			"--add",
			"--cacheinfo",
			&format!("160000,{missing},nested/module"),
		])?;
		git(dir.path(), &["commit", "-qm", "gitlink"])?;
		let expected =
			vec![TreeEntry { path: "nested/module".to_owned(), mode: 0o160000 }, TreeEntry {
				path: "plain".to_owned(),
				mode: 0o100644,
			}];
		assert_eq!(repo.ls_tree("HEAD", &[])?, expected);
		assert_eq!(repo.ls_tree("HEAD", &["nested".to_owned()])?, expected[..1]);
		Ok(())
	}

	#[test]
	fn read_ls_files_honors_standard_excludes() -> TestResult {
		let (dir, repo) = repo()?;
		commit(dir.path(), "tracked", "tracked\n", "initial")?;
		fs::write(dir.path().join(".gitignore"), "ignored\n")?;
		fs::write(dir.path().join("ignored"), "ignored\n")?;
		fs::write(dir.path().join("visible"), "visible\n")?;
		let all = repo.ls_files(true, false)?;
		let expected_all: Vec<_> = git(dir.path(), &["ls-files", "--others"])?
			.lines()
			.map(str::to_owned)
			.collect();
		assert_eq!(all, expected_all);
		let filtered = repo.ls_files(true, true)?;
		let expected_filtered: Vec<_> =
			git(dir.path(), &["ls-files", "--others", "--exclude-standard"])?
				.lines()
				.map(str::to_owned)
				.collect();
		assert_eq!(filtered, expected_filtered);
		Ok(())
	}

	#[test]
	fn read_worktrees_and_remote_default_branch() -> TestResult {
		let (dir, repo) = repo()?;
		commit(dir.path(), "tracked", "tracked\n", "initial")?;
		git(dir.path(), &["update-ref", "refs/remotes/origin/main", "HEAD"])?;
		git(dir.path(), &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])?;
		assert_eq!(repo.default_branch()?, Some("main".to_owned()));

		let linked = dir.path().join("linked");
		let linked_text = linked.to_string_lossy().into_owned();
		git(dir.path(), &["worktree", "add", "-b", "linked-branch", &linked_text])?;
		let worktrees = repo.worktrees()?;
		assert_eq!(worktrees.len(), 2);
		assert_eq!(worktrees[0].path, dir.path());
		// git records the real path, with `/` separators on Windows; compare
		// resolved locations rather than spellings.
		assert_eq!(worktrees[1].path.canonicalize()?, linked.canonicalize()?);
		assert_eq!(worktrees[1].branch.as_deref(), Some("refs/heads/linked-branch"));
		Ok(())
	}

	#[test]
	fn is_common_repo_bare_distinguishes_separate_git_dir_from_bare_dot_git() -> TestResult {
		let (dir, normal) = repo()?;
		commit(dir.path(), "tracked", "tracked\n", "initial")?;
		assert!(!normal.is_common_repo_bare()?);

		let parent = tempfile::tempdir()?;
		let separate_worktree = parent.path().join("sep-main");
		let separate_git_dir = parent.path().join("sep-git");
		git(parent.path(), &[
			"init",
			"-b",
			"main",
			"--separate-git-dir",
			&separate_git_dir.to_string_lossy(),
			&separate_worktree.to_string_lossy(),
		])?;
		git(&separate_worktree, &["config", "user.name", "Test User"])?;
		git(&separate_worktree, &["config", "user.email", "test@example.com"])?;
		commit(&separate_worktree, "tracked", "tracked\n", "initial")?;
		let sep_linked = parent.path().join("sep-linked");
		git(&separate_worktree, &["worktree", "add", "-b", "topic", &sep_linked.to_string_lossy()])?;
		assert!(!GitRepo::require(&sep_linked)?.is_common_repo_bare()?);

		let bare = parent.path().join("bare.git");
		git(parent.path(), &[
			"clone",
			"--bare",
			&dir.path().to_string_lossy(),
			&bare.to_string_lossy(),
		])?;
		let bare_linked = parent.path().join("bare-linked");
		git(&bare, &["worktree", "add", &bare_linked.to_string_lossy(), "main"])?;
		assert!(GitRepo::require(&bare_linked)?.is_common_repo_bare()?);

		let bare_dot_git = parent.path().join("bare-holder/.git");
		fs::create_dir_all(&bare_dot_git)?;
		git(parent.path(), &[
			"clone",
			"--bare",
			&dir.path().to_string_lossy(),
			&bare_dot_git.to_string_lossy(),
		])?;
		let bare_dot_git_linked = parent.path().join("bare-dot-git-linked");
		git(&bare_dot_git, &[
			"worktree",
			"add",
			"-b",
			"other",
			&bare_dot_git_linked.to_string_lossy(),
			"main",
		])?;
		assert!(GitRepo::require(&bare_dot_git_linked)?.is_common_repo_bare()?);

		// `extensions.worktreeConfig = true`: `config.worktree` overrides common
		// `core.bare`.
		git(&separate_worktree, &["config", "extensions.worktreeConfig", "true"])?;
		fs::write(separate_git_dir.join("config.worktree"), "[core]\n\tbare = true\n")?;
		assert!(GitRepo::require(&sep_linked)?.is_common_repo_bare()?);

		// Repository-local `[include]` overriding `core.bare` and
		// `extensions.worktreeConfig`.
		let inc_wt = parent.path().join("inc-main");
		let inc_git = parent.path().join("inc-git");
		git(parent.path(), &[
			"init",
			"-b",
			"main",
			"--separate-git-dir",
			&inc_git.to_string_lossy(),
			&inc_wt.to_string_lossy(),
		])?;
		git(&inc_wt, &["config", "user.name", "Test User"])?;
		git(&inc_wt, &["config", "user.email", "test@example.com"])?;
		commit(&inc_wt, "tracked", "tracked\n", "initial")?;
		let inc_linked = parent.path().join("inc-linked");
		git(&inc_wt, &["worktree", "add", "-b", "topic", &inc_linked.to_string_lossy()])?;
		assert!(!GitRepo::require(&inc_linked)?.is_common_repo_bare()?);
		fs::write(inc_git.join("bare-override.cfg"), "[core]\n\tbare = true\n")?;
		git(&inc_wt, &["config", "include.path", "bare-override.cfg"])?;
		assert!(GitRepo::require(&inc_linked)?.is_common_repo_bare()?);

		// `[include]` enabling `extensions.worktreeConfig` with `config.worktree`
		// setting `core.bare = true`.
		fs::write(inc_git.join("bare-override.cfg"), "[extensions]\n\tworktreeConfig = true\n")?;
		fs::write(inc_git.join("config.worktree"), "[core]\n\tbare = true\n")?;
		assert!(GitRepo::require(&inc_linked)?.is_common_repo_bare()?);
		Ok(())
	}

	#[test]
	fn log_commits_filters_by_rev_range_path_grep_and_limit() -> TestResult {
		let (dir, repo) = repo()?;
		let root = dir.path();
		fs::create_dir_all(root.join("src"))?;
		commit(root, "README.md", "one\n", "Initial readme")?;
		commit(root, "src/a.ts", "export const a = 1;\n", "feat: add alpha")?;
		git(root, &["branch", "base"])?;
		commit(root, "src/b.ts", "export const b = 2;\n", "fix: patch beta")?;
		commit(root, "README.md", "two\n", "docs: update readme")?;
		git(root, &["checkout", "-b", "topic", "base"])?;
		commit(root, "src/topic.ts", "export const t = 3;\n", "feat: topic change")?;
		git(root, &["checkout", "main"])?;

		let cancel = CancellationToken::new();
		let all = repo.log_commits(&LogOptions { limit: 10, ..Default::default() }, &cancel)?;
		assert_eq!(all.iter().map(|e| e.subject.as_str()).collect::<Vec<_>>(), vec![
			"docs: update readme",
			"fix: patch beta",
			"feat: add alpha",
			"Initial readme"
		]);
		assert_eq!(all[0].author_name, "Test User");
		assert_eq!(all[0].sha.len(), 40);
		assert!(!all[0].short_sha.is_empty());
		assert!(all[0].date.contains('T'));

		let limited = repo.log_commits(&LogOptions { limit: 2, ..Default::default() }, &cancel)?;
		assert_eq!(
			limited
				.iter()
				.map(|e| e.subject.as_str())
				.collect::<Vec<_>>(),
			vec!["docs: update readme", "fix: patch beta"]
		);

		let topic_log = repo.log_commits(
			&LogOptions {
				rev: Some("topic".to_owned()),
				base: Some("main".to_owned()),
				limit: 10,
				..Default::default()
			},
			&cancel,
		)?;
		assert_eq!(
			topic_log
				.iter()
				.map(|e| e.subject.as_str())
				.collect::<Vec<_>>(),
			vec!["feat: topic change"]
		);

		let dir_filtered = repo.log_commits(
			&LogOptions { path: Some("src".to_owned()), limit: 10, ..Default::default() },
			&cancel,
		)?;
		assert_eq!(
			dir_filtered
				.iter()
				.map(|e| e.subject.as_str())
				.collect::<Vec<_>>(),
			vec!["fix: patch beta", "feat: add alpha"]
		);

		let file_filtered = repo.log_commits(
			&LogOptions { path: Some("src/a.ts".to_owned()), limit: 10, ..Default::default() },
			&cancel,
		)?;
		assert_eq!(
			file_filtered
				.iter()
				.map(|e| e.subject.as_str())
				.collect::<Vec<_>>(),
			vec!["feat: add alpha"]
		);

		let grepped = repo.log_commits(
			&LogOptions { grep: Some("BETA".to_owned()), limit: 10, ..Default::default() },
			&cancel,
		)?;
		assert_eq!(
			grepped
				.iter()
				.map(|e| e.subject.as_str())
				.collect::<Vec<_>>(),
			vec!["fix: patch beta"]
		);
		Ok(())
	}

	/// Content that would pass as an object id, so only refusing the link or
	/// the escaping ref path (not content validation) keeps it out.
	fn secret_id() -> String {
		format!("5ec2e7{}", "d".repeat(34))
	}

	/// A result rendered with its value or its error (`Display` and `Debug`),
	/// to check that no secret leaks through either.
	fn shown<T: std::fmt::Debug>(result: &Result<T>) -> String {
		match result {
			Ok(value) => format!("{value:?}"),
			Err(err) => format!("{err} {err:?}"),
		}
	}

	/// Run `f` on another thread, failing instead of hanging when a planted
	/// FIFO blocks it.
	#[cfg(unix)]
	fn without_blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
		let (sender, receiver) = std::sync::mpsc::channel();
		std::thread::spawn(move || {
			let _ = sender.send(f());
		});
		receiver
			.recv_timeout(std::time::Duration::from_secs(20))
			.expect("blocked, presumably opening a FIFO")
	}

	#[cfg(unix)]
	fn mkfifo(path: &Path) {
		assert!(Command::new("mkfifo").arg(path).status().unwrap().success());
	}

	/// A repository at `<outer>/repo` with one commit, so `../../<name>` from
	/// its git dir names `<outer>/<name>`.
	fn nested_repo()
	-> std::result::Result<(TempDir, PathBuf, GitRepo, String), Box<dyn std::error::Error>> {
		nested_repo_with_format("sha1")
	}

	/// [`nested_repo`] hashing with `object_format` (`sha1` or `sha256`).
	fn nested_repo_with_format(
		object_format: &str,
	) -> std::result::Result<(TempDir, PathBuf, GitRepo, String), Box<dyn std::error::Error>> {
		let outer = tempfile::tempdir()?;
		let root = outer.path().join("repo");
		fs::create_dir(&root)?;
		git(&root, &["init", "-q", "-b", "main", &format!("--object-format={object_format}")])?;
		git(&root, &["config", "user.name", "Test User"])?;
		git(&root, &["config", "user.email", "test@example.com"])?;
		commit(&root, "one", "one\n", "one")?;
		let sha = git(&root, &["rev-parse", "HEAD"])?.trim().to_owned();
		let repo = GitRepo::require(&root)?;
		Ok((outer, root, repo, sha))
	}

	#[test]
	fn ref_paths_and_object_ids_are_recognized() {
		assert!(valid_ref_path("refs/heads/main"));
		for name in ["", "/etc/passwd", "../x", "refs/../x", "refs//x", "refs\\x", "C:/x", "C:x"] {
			assert!(!valid_ref_path(name), "{name}");
		}
		assert!(is_object_id(&"a".repeat(40)));
		assert!(is_object_id(&"0".repeat(64)));
		for value in ["a".repeat(39), "a".repeat(41), "g".repeat(40), String::new()] {
			assert!(!is_object_id(&value), "{value}");
		}
	}

	#[cfg(unix)]
	#[test]
	fn head_and_refs_linked_to_host_files_are_not_followed() -> TestResult {
		use std::os::unix::fs::symlink;
		let (outer, root, repo, sha) = nested_repo()?;
		let secret = secret_id();
		let secret_file = outer.path().join("secret");
		fs::write(&secret_file, format!("{secret}\n"))?;
		let words = outer.path().join("words");
		fs::write(&words, "token=hunter2\n")?;
		let git_dir = root.join(".git");
		let head = git_dir.join("HEAD");

		for target in [&secret_file, &words] {
			fs::remove_file(&head)?;
			symlink(target, &head)?;
			let state = repo.head();
			assert!(state.is_err(), "{state:?}");
			let listed = repo.worktrees();
			assert!(listed.is_err(), "{listed:?}");
			for text in [shown(&state), shown(&listed)] {
				assert!(!text.contains(&secret) && !text.contains("hunter2"), "{text}");
			}
		}
		fs::remove_file(&head)?;
		fs::write(&head, "ref: refs/heads/main\n")?;

		// A loose ref linked to a host file is skipped for `packed-refs`.
		let loose = git_dir.join("refs/heads/main");
		fs::remove_file(&loose)?;
		symlink(&secret_file, &loose)?;
		let packed = git_dir.join("packed-refs");
		fs::write(&packed, format!("{sha} refs/heads/main\n"))?;
		assert_eq!(repo.head_sha()?, Some(sha.clone()));
		assert_eq!(repo.worktrees()?[0].head, Some(sha));

		// So is a linked `packed-refs`.
		fs::remove_file(&packed)?;
		symlink(&words, &packed)?;
		fs::write(&words, format!("{secret} refs/heads/main\n"))?;
		assert_eq!(repo.head_sha()?, None);
		assert_eq!(repo.worktrees()?[0].head, None);
		Ok(())
	}

	#[test]
	fn log_commits_skips_treesame_merge_commits() -> TestResult {
		let (dir, repo) = repo()?;
		let root = dir.path();
		fs::create_dir_all(root.join("src"))?;
		commit(root, "README.md", "one\n", "Initial readme")?;
		git(root, &["checkout", "-b", "side"])?;
		commit(root, "src/a.txt", "alpha\n", "feat: add src/a.txt on side")?;
		git(root, &["checkout", "main"])?;
		commit(root, "README.md", "two\n", "docs: advance main")?;
		git(root, &["merge", "--no-ff", "side", "-m", "Merge side"])?;

		let entries = repo.log_commits(
			&LogOptions { path: Some("src/a.txt".to_owned()), limit: 10, ..Default::default() },
			&CancellationToken::new(),
		)?;
		assert_eq!(
			entries
				.iter()
				.map(|e| e.subject.as_str())
				.collect::<Vec<_>>(),
			vec!["feat: add src/a.txt on side"]
		);
		Ok(())
	}

	#[test]
	fn tree_entry_dir_and_blob_read_in_process() -> TestResult {
		let (dir, repo) = repo()?;
		let root = dir.path();
		fs::create_dir_all(root.join("sub/deep"))?;
		fs::write(root.join("README.md"), "hello\n")?;
		fs::write(root.join("sub/file.txt"), "0123456789")?;
		fs::write(root.join("sub/deep/leaf.txt"), "leaf\n")?;
		#[cfg(unix)]
		std::os::unix::fs::symlink("file.txt", root.join("sub/link"))?;
		git(root, &["add", "."])?;
		git(root, &["commit", "-m", "tree fixture"])?;

		assert_eq!(
			repo.tree_entry_info("HEAD", "")?,
			Some(TreeEntryInfo { kind: TreeNodeKind::Tree, size: 0 })
		);
		assert_eq!(
			repo.tree_entry_info("HEAD", "sub/file.txt")?,
			Some(TreeEntryInfo { kind: TreeNodeKind::Blob, size: 10 })
		);
		assert_eq!(repo.tree_entry_info("HEAD", "missing.txt")?, None);
		#[cfg(unix)]
		assert_eq!(
			repo.tree_entry_info("HEAD", "sub/link")?,
			Some(TreeEntryInfo { kind: TreeNodeKind::Symlink, size: 8 })
		);

		let root_entries = repo.read_tree_dir("HEAD", "")?;
		assert_eq!(
			root_entries
				.iter()
				.map(|e| (e.name.as_str(), e.kind))
				.collect::<Vec<_>>(),
			vec![("README.md", TreeNodeKind::Blob), ("sub", TreeNodeKind::Tree)]
		);
		#[cfg(unix)]
		assert_eq!(
			repo
				.read_tree_dir("HEAD", "sub")?
				.iter()
				.map(|e| (e.name.as_str(), e.kind))
				.collect::<Vec<_>>(),
			vec![
				("deep", TreeNodeKind::Tree),
				("file.txt", TreeNodeKind::Blob),
				("link", TreeNodeKind::Symlink),
			]
		);

		let full = repo.read_tree_blob("HEAD", "sub/file.txt", None)?;
		assert!(!full.truncated);
		assert_eq!(full.bytes, b"0123456789");

		let capped = repo.read_tree_blob("HEAD", "sub/file.txt", Some(4))?;
		assert!(capped.truncated);
		assert_eq!(capped.bytes, b"0123");
		assert!(repo.read_tree_blob("HEAD", "missing.txt", None).is_err());
		Ok(())
	}

	#[test]
	fn lookup_beneath_blob_or_gitlink_returns_none() -> TestResult {
		let (dir, repo) = repo()?;
		let root = dir.path();
		fs::write(root.join("blob.txt"), "hello\n")?;
		git(root, &["add", "blob.txt"])?;
		git(root, &["commit", "-m", "initial"])?;
		let sub_sha = git(root, &["rev-parse", "HEAD"])?;
		git(root, &[
			"update-index",
			"--add",
			"--cacheinfo",
			&format!("160000,{},submod", sub_sha.trim()),
		])?;
		git(root, &["commit", "-m", "blob and gitlink"])?;

		assert_eq!(repo.tree_entry_info("HEAD", "blob.txt/child")?, None);
		assert_eq!(repo.tree_entry_info("HEAD", "submod/child")?, None);
		assert!(repo.read_tree_dir("HEAD", "blob.txt/child").is_err());
		assert!(repo.read_tree_dir("HEAD", "submod/child").is_err());
		assert!(matches!(
			repo.read_tree_blob("HEAD", "blob.txt/child", None),
			Err(Error::ObjectNotFound { .. })
		));
		assert!(matches!(
			repo.read_tree_blob("HEAD", "submod/child", None),
			Err(Error::ObjectNotFound { .. })
		));
		Ok(())
	}

	#[test]
	fn head_refs_escaping_the_git_dir_are_rejected() -> TestResult {
		let (outer, root, repo, _) = nested_repo()?;
		let secret = secret_id();
		let secret_file = outer.path().join("secret");
		fs::write(&secret_file, format!("{secret}\n"))?;
		let linked = outer.path().join("linked");
		git(&root, &["worktree", "add", "-q", "-b", "linked", &linked.to_string_lossy()])?;
		let head = root.join(".git/HEAD");
		let linked_head = root.join(".git/worktrees/linked/HEAD");
		let absolute = format!("ref: {}\n", secret_file.display());

		for content in [absolute.as_str(), "ref: ../../secret\n"] {
			fs::write(&linked_head, content)?;
			let listed = repo.worktrees();
			assert_eq!(listed.as_ref().map(Vec::len).ok(), Some(1), "{listed:?}");
			assert!(!shown(&listed).contains(&secret));

			fs::write(&head, content)?;
			let state = repo.head();
			assert!(state.is_err(), "{state:?}");
			let listed = repo.worktrees();
			assert!(listed.is_err(), "{listed:?}");
			for text in [shown(&state), shown(&listed)] {
				assert!(!text.contains(&secret), "{text}");
			}
			fs::write(&head, "ref: refs/heads/main\n")?;
		}
		Ok(())
	}

	#[cfg(unix)]
	#[test]
	fn fifos_planted_in_the_git_dir_and_checkout_do_not_block() -> TestResult {
		let (outer, root, repo, sha) = nested_repo()?;
		let linked = outer.path().join("linked");
		git(&root, &["worktree", "add", "-q", "-b", "linked", &linked.to_string_lossy()])?;
		let git_dir = root.join(".git");
		mkfifo(&outer.path().join("fifo"));

		// A linked worktree's HEAD naming a FIFO outside, or being one.
		let admin = git_dir.join("worktrees/linked");
		fs::write(admin.join("HEAD"), "ref: ../../fifo\n")?;
		let repo = std::sync::Arc::new(repo);
		let listed = without_blocking({
			let repo = repo.clone();
			move || repo.worktrees().map(|list| list.len())
		});
		assert_eq!(listed?, 1);
		fs::remove_file(admin.join("HEAD"))?;
		mkfifo(&admin.join("HEAD"));
		let listed = without_blocking({
			let repo = repo.clone();
			move || repo.worktrees().map(|list| list.len())
		});
		assert_eq!(listed?, 1);
		fs::remove_dir_all(&admin)?;

		// A planted admin dir whose `gitdir` is a FIFO.
		fs::create_dir(git_dir.join("worktrees/planted"))?;
		mkfifo(&git_dir.join("worktrees/planted/gitdir"));
		let listed = without_blocking({
			let repo = repo.clone();
			move || repo.worktrees().map(|list| list.len())
		});
		assert_eq!(listed?, 1);

		// A loose ref that is a FIFO falls back to `packed-refs`.
		let loose = git_dir.join("refs/heads/main");
		fs::remove_file(&loose)?;
		mkfifo(&loose);
		fs::write(git_dir.join("packed-refs"), format!("{sha} refs/heads/main\n"))?;
		let commit = without_blocking({
			let repo = repo.clone();
			move || repo.head_sha()
		});
		assert_eq!(commit?, Some(sha));

		// `HEAD` itself.
		let head = git_dir.join("HEAD");
		fs::remove_file(&head)?;
		mkfifo(&head);
		let state = without_blocking({
			let repo = repo.clone();
			move || repo.head()
		});
		assert!(state.is_err(), "{state:?}");

		// `.gitmodules` in the checkout.
		mkfifo(&root.join(".gitmodules"));
		let modules = without_blocking(move || repo.submodule_paths());
		assert!(modules?.is_empty());
		Ok(())
	}

	#[test]
	fn head_and_ref_content_that_is_no_ref_or_object_id_is_not_echoed() -> TestResult {
		let (_outer, root, repo, sha) = nested_repo()?;
		let git_dir = root.join(".git");
		let head = git_dir.join("HEAD");
		fs::write(&head, "token=hunter2 not an id\n")?;
		let state = repo.head();
		assert!(state.is_err(), "{state:?}");
		let listed = repo.worktrees();
		assert!(listed.is_err(), "{listed:?}");
		for text in [shown(&state), shown(&listed)] {
			assert!(!text.contains("hunter2"), "{text}");
		}

		// A detached object id that exists, and an empty HEAD, still read.
		fs::write(&head, format!("{sha}\n"))?;
		assert_eq!(repo.head()?, HeadState::Detached { commit: Some(sha.clone()) });
		fs::write(&head, "")?;
		assert_eq!(repo.head()?, HeadState::Detached { commit: None });

		// A loose ref or packed line with junk is skipped, never returned.
		fs::write(&head, "ref: refs/heads/main\n")?;
		fs::write(git_dir.join("refs/heads/main"), "token=hunter2\n")?;
		assert_eq!(repo.head_sha()?, None);
		fs::write(
			git_dir.join("packed-refs"),
			format!("hunter2 refs/heads/main\n{sha} refs/heads/main\n"),
		)?;
		assert_eq!(repo.head_sha()?, Some(sha.clone()));
		assert_eq!(repo.worktrees()?[0].head, Some(sha));
		Ok(())
	}

	#[cfg(unix)]
	#[test]
	fn worktree_admin_dirs_linked_to_host_directories_are_skipped() -> TestResult {
		use std::os::unix::fs::symlink;
		let (outer, root, repo, sha) = nested_repo()?;
		// A host directory shaped like a worktree admin dir.
		let host = outer.path().join("host");
		let host_admin = host.join("admin");
		fs::create_dir_all(&host_admin)?;
		fs::write(host_admin.join("gitdir"), "/host/secret-path/.git\n")?;
		fs::write(host_admin.join("HEAD"), format!("{sha}\n"))?;

		let worktrees = root.join(".git/worktrees");
		symlink(&host, &worktrees)?;
		let listed = repo.worktrees()?;
		assert_eq!(listed.len(), 1, "{listed:?}");
		fs::remove_file(&worktrees)?;

		fs::create_dir(&worktrees)?;
		symlink(&host_admin, worktrees.join("planted"))?;
		let listed = repo.worktrees()?;
		assert_eq!(listed.len(), 1, "{listed:?}");
		Ok(())
	}

	#[cfg(unix)]
	#[test]
	fn gitmodules_linked_to_a_host_file_is_ignored() -> TestResult {
		use std::os::unix::fs::symlink;
		let (outer, root, repo, _) = nested_repo()?;
		fs::create_dir(root.join("sub"))?;
		git(&root.join("sub"), &["init", "-q"])?;
		let host = outer.path().join("modules");
		fs::write(&host, "[submodule \"sub\"]\n\tpath = sub\n")?;
		symlink(&host, root.join(".gitmodules"))?;
		assert!(repo.submodule_paths()?.is_empty());
		fs::remove_file(root.join(".gitmodules"))?;
		fs::copy(&host, root.join(".gitmodules"))?;
		assert_eq!(repo.submodule_paths()?, ["sub"]);
		Ok(())
	}

	/// `.git/refs` or `.git/refs/heads` linked to a host directory holding a
	/// file of 40 or 64 hex digits (an id of either hash length), with HEAD
	/// naming that file, resolves to no commit; so does a detached HEAD
	/// naming no object. Real commits of either hash still resolve.
	#[cfg(unix)]
	#[test]
	fn refs_resolve_only_to_objects_the_repository_has() -> TestResult {
		use std::os::unix::fs::symlink;
		for object_format in ["sha1", "sha256"] {
			let (outer, root, repo, sha) = nested_repo_with_format(object_format)?;
			let git_dir = root.join(".git");
			let head = git_dir.join("HEAD");
			let host = outer.path().join("host");
			fs::create_dir(&host)?;
			let saved = outer.path().join("saved");
			for secret in [secret_id(), format!("5ec2e7{}", "d".repeat(58))] {
				fs::write(host.join("key"), format!("{secret}\n"))?;
				for (linked, name) in [("refs", "refs/key"), ("refs/heads", "refs/heads/key")] {
					let link = git_dir.join(linked);
					fs::rename(&link, &saved)?;
					symlink(&host, &link)?;
					fs::write(&head, format!("ref: {name}\n"))?;
					let state = repo.head();
					let listed = repo.worktrees();
					let resolved = repo.resolve_ref(name);
					fs::remove_file(&link)?;
					fs::rename(&saved, &link)?;
					assert_eq!(state?, HeadState::Ref {
						ref_name: name.to_owned(),
						branch:   name.strip_prefix("refs/heads/").map(str::to_owned),
						commit:   None,
					});
					assert_eq!(listed?[0].head, None);
					assert_eq!(resolved?, None);
				}
				fs::write(&head, format!("{secret}\n"))?;
				assert_eq!(repo.head()?, HeadState::Detached { commit: None });
				assert_eq!(repo.worktrees()?[0].head, None);
			}
			fs::write(&head, "ref: refs/heads/main\n")?;
			assert_eq!(repo.head_sha()?, Some(sha.clone()));
			assert_eq!(repo.worktrees()?[0].head, Some(sha.clone()));
			assert_eq!(repo.resolve_ref("refs/heads/main")?, Some(sha.clone()));
			fs::write(&head, format!("{sha}\n"))?;
			assert_eq!(repo.head()?, HeadState::Detached { commit: Some(sha) });
		}
		Ok(())
	}

	/// A planted admin dir whose `gitdir` names another repository's
	/// worktree (whose `.git` points at that repository's admin dir) is
	/// skipped; a real linked worktree is listed, and resolves its branch
	/// through the common dir.
	#[test]
	fn worktree_admin_entries_not_pointed_back_at_are_skipped() -> TestResult {
		let (outer, root, repo, sha) = nested_repo()?;
		let linked = outer.path().join("linked");
		git(&root, &["worktree", "add", "-q", "-b", "linked", &linked.to_string_lossy()])?;
		let other = outer.path().join("other");
		fs::create_dir(&other)?;
		git(&other, &["init", "-q", "-b", "main"])?;
		git(&other, &["config", "user.name", "Test User"])?;
		git(&other, &["config", "user.email", "test@example.com"])?;
		commit(&other, "two", "two\n", "two")?;
		let other_tree = outer.path().join("other-tree");
		git(&other, &[
			"worktree",
			"add",
			"-q",
			"-b",
			"secret-branch",
			&other_tree.to_string_lossy(),
		])?;

		let planted = root.join(".git/worktrees/planted");
		fs::create_dir(&planted)?;
		fs::write(planted.join("gitdir"), format!("{}\n", other_tree.join(".git").display()))?;
		fs::write(planted.join("HEAD"), format!("{sha}\n"))?;
		let listed = repo.worktrees()?;
		assert_eq!(listed.len(), 2, "{listed:?}");
		assert_eq!(listed[1].path.canonicalize()?, linked.canonicalize()?);
		assert_eq!(listed[1].head, Some(sha.clone()));
		assert_eq!(GitRepo::require(&linked)?.head_sha()?, Some(sha));
		Ok(())
	}

	/// A linked worktree whose folder was deleted is still listed with its
	/// branch and commit, as git lists it (prunable); one whose folder exists
	/// without a `.git` pointing back is not.
	#[test]
	fn linked_worktree_with_deleted_folder_is_still_listed() -> TestResult {
		let (outer, root, repo, sha) = nested_repo()?;
		let linked = outer.path().join("linked");
		git(&root, &["worktree", "add", "-q", "-b", "linked", &linked.to_string_lossy()])?;
		let before = repo.worktrees()?;
		assert_eq!(before.len(), 2, "{before:?}");

		fs::remove_dir_all(&linked)?;
		let listed = repo.worktrees()?;
		assert_eq!(listed.len(), 2, "{listed:?}");
		assert_eq!(listed[1].path, before[1].path);
		assert_eq!(listed[1].branch.as_deref(), Some("refs/heads/linked"));
		assert_eq!(listed[1].head, Some(sha));
		assert!(!listed[1].detached);

		fs::create_dir(&linked)?;
		assert_eq!(repo.worktrees()?.len(), 1);
		Ok(())
	}

	/// An admin entry that resolves outside `<common>/worktrees` (a link to
	/// another repository's admin dir, swapped in after the directory check)
	/// is skipped even though that admin dir is consistent in itself.
	#[cfg(unix)]
	#[test]
	fn linked_worktree_requires_the_admin_dir_under_the_common_dir() -> TestResult {
		let (outer, root, ..) = nested_repo()?;
		let other = outer.path().join("other");
		fs::create_dir(&other)?;
		git(&other, &["init", "-q", "-b", "main"])?;
		git(&other, &["config", "user.name", "Test User"])?;
		git(&other, &["config", "user.email", "test@example.com"])?;
		commit(&other, "two", "two\n", "two")?;
		let other_tree = outer.path().join("other-tree");
		git(&other, &[
			"worktree",
			"add",
			"-q",
			"-b",
			"secret-branch",
			&other_tree.to_string_lossy(),
		])?;
		let other_admin = other.join(".git/worktrees/other-tree");
		let other_admins = other.join(".git/worktrees").canonicalize()?;
		assert!(linked_worktree(&other_admins, &other_admin).is_some());

		let admins = root.join(".git/worktrees");
		fs::create_dir(&admins)?;
		let alias = admins.join("alias");
		std::os::unix::fs::symlink(&other_admin, &alias)?;
		assert_eq!(linked_worktree(&admins.canonicalize()?, &alias), None);
		Ok(())
	}

	/// A submodule path that is a link, runs through one, or whose `.git` is
	/// one is not listed, and the linked repository's `.gitmodules` is not
	/// followed; a real submodule checkout is.
	#[cfg(unix)]
	#[test]
	fn submodules_reached_through_links_are_skipped() -> TestResult {
		use std::os::unix::fs::symlink;
		let (outer, root, repo, _) = nested_repo()?;
		let host_repo = outer.path().join("host-repo");
		fs::create_dir_all(host_repo.join("inner"))?;
		git(&host_repo, &["init", "-q"])?;
		git(&host_repo.join("inner"), &["init", "-q"])?;
		fs::write(host_repo.join(".gitmodules"), "[submodule \"inner\"]\n\tpath = inner\n")?;
		let host_dir = outer.path().join("host-dir");
		fs::create_dir_all(host_dir.join("nested"))?;
		git(&host_dir.join("nested"), &["init", "-q"])?;

		symlink(&host_repo, root.join("sub"))?;
		symlink(&host_dir, root.join("dir"))?;
		fs::create_dir(root.join("dotgit"))?;
		symlink(host_repo.join(".git"), root.join("dotgit/.git"))?;
		fs::create_dir(root.join("real"))?;
		git(&root.join("real"), &["init", "-q"])?;
		let modules = ["sub", "dir/nested", "dotgit", "real"]
			.map(|path| format!("[submodule \"{path}\"]\n\tpath = {path}\n"))
			.concat();
		fs::write(root.join(".gitmodules"), modules)?;
		assert_eq!(repo.submodule_paths()?, ["real"]);
		Ok(())
	}

	#[test]
	fn packed_refs_are_read_a_bounded_line_at_a_time() -> TestResult {
		let name = "refs/heads/main";
		let sha = "a".repeat(40);
		let line_limit = usize::try_from(PACKED_REF_LINE_LIMIT)?;
		// A comment line of exactly the cap is read past; the match is found.
		let fits = format!("#{}\n{sha} {name}\n", "x".repeat(line_limit - 2));
		assert_eq!(find_packed_ref(fits.as_bytes(), name), Some(sha.clone()));
		// One byte longer ends the search.
		let long = format!("#{}\n{sha} {name}\n", "x".repeat(line_limit - 1));
		assert_eq!(find_packed_ref(long.as_bytes(), name), None);
		// An endless line is given up on after about one line's worth.
		let mut endless = std::io::repeat(b'x').take(PACKED_REFS_LIMIT);
		assert_eq!(find_packed_ref(&mut endless, name), None);
		let consumed = PACKED_REFS_LIMIT - endless.limit();
		assert!(consumed <= 2 * PACKED_REF_LINE_LIMIT, "read {consumed} bytes");
		Ok(())
	}
}
