//! In-process local Git mutations.

use std::{
	borrow::Cow,
	collections::{BTreeMap, BTreeSet, HashSet},
	ffi::{OsStr, OsString},
	fs,
	io::{self, Read, Write},
	path::{Path, PathBuf},
	process::{Command, Stdio},
	sync::OnceLock,
};

use gix::bstr::{BString, ByteSlice};

use super::{
	GitRepo, HEAD_LIMIT,
	filter::WorktreeFilter,
	normalize_path,
	open::{
		load_index_at, load_index_or_empty, load_index_or_head, lock_index, status_with_fresh_index,
		status_with_index, write_index_to_lock,
	},
	patch::{worktree_leaf, write_worktree_blob},
	read::literal_pathspec,
	read_git_file, read_optional_file, replace_git_file, unique_file_name,
};
use crate::{
	error::{Error, Result},
	types::{
		CleanOptions, CommitAuthor, CommitOptions, DetachGitDirResult, HookRun, ResetMode,
		RestoreOptions, WorktreeAddOptions, WorktreeAddResult, WorktreeClone,
	},
};

const INDEX_WRITE: gix::index::write::Options = gix::index::write::Options {
	extensions: gix::index::write::Extensions::None,
	skip_hash:  false,
};

enum CloneAttemptError {
	Unavailable(String),
	Other(Error),
}

impl From<Error> for CloneAttemptError {
	fn from(err: Error) -> Self {
		Self::Other(err)
	}
}

impl From<io::Error> for CloneAttemptError {
	fn from(err: io::Error) -> Self {
		Self::from(Error::from(err))
	}
}

/// Apply a ref update, synthesizing a committer for the reflog entry when no
/// identity is configured. Reflog lines require a signature, but git never
/// fails branch/reset/stash ref updates over missing identity — only
/// `git commit` demands one — so parity requires a fallback here.
pub(crate) fn update_reference(
	repo: &gix::Repository,
	op: &'static str,
	name: &str,
	id: gix::hash::ObjectId,
	expected: gix::refs::transaction::PreviousValue,
	message: &str,
	force_create_reflog: bool,
) -> Result<()> {
	let name: gix::refs::FullName = name.try_into().map_err(|err| Error::backend(op, err))?;
	let edit = gix::refs::transaction::RefEdit {
		change: gix::refs::transaction::Change::Update {
			log: gix::refs::transaction::LogChange {
				mode: gix::refs::transaction::RefLog::AndReference,
				force_create_reflog,
				message: message.into(),
			},
			expected,
			new: gix::refs::Target::Object(id),
		},
		name,
		deref: false,
	};
	let now;
	let committer = if let Some(signature) = repo
		.committer()
		.transpose()
		.map_err(|err| Error::backend(op, err))?
	{
		signature
	} else {
		now = format!(
			"{} +0000",
			std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.map_or(0, |elapsed| elapsed.as_secs())
		);
		gix::actor::SignatureRef { name: "omp".into(), email: "omp@localhost".into(), time: &now }
	};
	repo
		.edit_references_as(Some(edit), Some(committer))
		.map_err(|err| Error::backend(op, err))?;
	Ok(())
}

/// Translate a lost compare-and-swap on HEAD into [`Error::HeadMoved`], the
/// failure [`CommitOptions::expected_head`] documents. Returns `None` for
/// reference errors that are not precondition failures (locks, IO, name
/// validation), which stay backend errors.
///
/// `expected` is the commit the update started from. `actual` is the value that
/// broke the swap; a reference that disappeared leaves it `None`, the same way
/// an unborn HEAD is reported.
fn head_moved_at_commit(expected: Option<gix::hash::ObjectId>, err: &gix::Error) -> Option<Error> {
	use gix::refs::file::transaction::prepare::{MustNotExist, ReferenceOutOfDate};
	let actual = if let Some(ReferenceOutOfDate { actual, .. }) = err.downcast_any_ref() {
		match actual {
			gix::refs::Target::Object(id) => Some(id.to_hex().to_string()),
			gix::refs::Target::Symbolic(_) => None,
		}
	} else if let Some(MustNotExist { actual: gix::refs::Target::Object(id), .. }) =
		err.downcast_any_ref()
	{
		Some(id.to_hex().to_string())
	} else if is_missing_reference(err) {
		None
	} else {
		return None;
	};
	Some(Error::HeadMoved { expected: commit_head_label(expected), actual })
}

/// A must-exist precondition failed: gix reports it as a not-found message,
/// unlike filesystem not-found errors, which carry an I/O error.
fn is_missing_reference(err: &gix::Error) -> bool {
	err.classify().any(|classification| {
		classification.class() == gix::error::Class::NotFound && classification.io_kind().is_none()
	})
}

fn commit_head_label(head: Option<gix::ObjectId>) -> String {
	head.map_or_else(|| "(unborn)".into(), |id| id.to_hex().to_string())
}

impl GitRepo {
	/// Stage worktree files, or every change when `files` is empty.
	///
	/// Empty `files` matches `git add -A`: refresh tracked paths and add
	/// untracked files that survive the standard ignore stack (nested
	/// `.gitignore`, exclude files). Content goes through the worktree-to-git
	/// filter pipeline (`.gitattributes` `text`/`eol`, `core.autocrlf`, clean
	/// drivers) so the index blob matches what `git add` would store — a
	/// `*.cmd text eol=crlf` file stages as LF even though the checkout is
	/// CRLF. When `core.precomposeUnicode` is set,
	/// a worktree path that is a unicode-composition equivalent of an
	/// existing index path (macOS NFD dirent vs NFC index name) is stored
	/// under the index name. Unrelated names that share an inode (hardlinks)
	/// and distinct NFC/NFD files when precompose is off stay separate.
	pub fn stage_files(&self, files: &[String]) -> Result<()> {
		let repo = self.gix()?;
		let lock = lock_index(&repo, None)?;
		let mut index = load_index_or_head(&repo, "git add")?;
		// Whole seconds since the epoch before any file is stat'ed (see
		// `stage_one`).
		let staging_started = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map_or(0, |elapsed| elapsed.as_secs());
		let all = files.is_empty();
		let mut requested: BTreeSet<String> = files
			.iter()
			.map(|path| normalize_stage_path(path))
			.collect();
		if precompose_unicode_enabled(&repo) {
			requested = remap_composed_index_paths(self.root(), &index, requested);
		}
		let mut selected = collect_stage_paths(self, &requested, all)?;
		for entry in index.entries() {
			let path = entry.path(&index).to_str_lossy().into_owned();
			if (all
				|| requested
					.iter()
					.any(|wanted| stage_path_matches(&path, wanted)))
				&& fs::symlink_metadata(self.root().join(&path)).is_ok()
			{
				selected.insert(path);
			}
		}
		index.remove_entries(|_, path, _| {
			let path = path.to_str_lossy();
			(all
				|| requested
					.iter()
					.any(|wanted| stage_path_matches(&path, wanted)))
				&& !selected.contains(path.as_ref())
		});
		let (mut filter, filter_index) = repo
			.filter_pipeline(None)
			.map_err(|err| Error::backend("git add", err))?;
		// Hash every selected path first, then rewrite the index in one pass:
		// removing entries path by path rescans the whole index each time.
		let mut replaced = std::collections::HashSet::<BString>::new();
		let mut staged = Vec::new();
		for path in selected {
			match stage_one(self.root(), &mut filter, &filter_index, &path, staging_started)? {
				Staged::Entry(entry) => {
					replaced.insert(path.into());
					staged.push(entry);
				},
				Staged::Removed => {
					replaced.insert(path.into());
				},
				Staged::Kept => {},
			}
		}
		index.remove_entries(|_, path, _| replaced.contains(path));
		// A kept entry's stat as new as the old index is racy: only that
		// index's timestamp makes git re-check the file's content, and the
		// index written here is newer, so the stat is dropped to keep the
		// check (git smudges such entries when it writes an index).
		let racy_from = index.timestamp();
		for entry in index.entries_mut() {
			if entry.stat.is_racy(racy_from, Default::default()) {
				entry.stat = gix::index::entry::Stat::default();
			}
		}
		for entry in staged {
			index.dangerously_push_entry(
				entry.stat,
				entry.id,
				gix::index::entry::Flags::empty(),
				entry.mode,
				entry.path.as_bstr(),
			);
		}
		index.sort_entries();
		write_index_to_lock(&index, lock, INDEX_WRITE, "git add")?
			.commit()
			.map_err(|err| Error::backend("git add", err.error))?;
		Ok(())
	}

	/// Reset selected index entries to HEAD while preserving the worktree.
	pub fn unstage(&self, files: &[String]) -> Result<()> {
		let repo = self.gix()?;
		let head = head_tree(&repo)?;
		let head_index = index_for_tree(&repo, head.as_ref())?;
		let mut current = load_index_or_head(&repo, "git reset")?;
		copy_index_paths(&mut current, &head_index, files);
		current
			.write(INDEX_WRITE)
			.map_err(|err| Error::backend("git reset", err))
	}

	/// Create a commit and return its object id. With `commit.gpgSign` enabled
	/// the object is written by `git commit-tree -S` so Git runs the
	/// configured signer; a signer failure leaves HEAD unchanged.
	pub fn commit_create(&self, message: &str, options: &CommitOptions) -> Result<String> {
		self
			.commit_with_index(message, options, None)
			.map(|(id, _)| id)
	}

	/// Publish a private-index commit and its shared-index reconciliation.
	/// `selection` is the patch applied to the private index; overlapping
	/// staged edits are preserved and reported. A missing expected HEAD means
	/// the branch must be unborn.
	pub fn commit_reconciled(
		&self,
		message: &str,
		options: &CommitOptions,
		selection: &str,
	) -> Result<(String, Vec<String>)> {
		if options.index_path.is_none() || !options.files.is_empty() {
			return Err(Error::backend(
				"git commit",
				"reconciliation requires a complete private index",
			));
		}
		self.commit_with_index(message, options, Some(selection))
	}

	fn commit_with_index(
		&self,
		message: &str,
		options: &CommitOptions,
		reconcile: Option<&str>,
	) -> Result<(String, Vec<String>)> {
		let repo = self.gix_commit()?;
		// Git rejects a malformed value before doing any work; reading it as
		// `false` would silently write unsigned commits.
		let sign = repo
			.config_snapshot()
			.try_boolean("commit.gpgSign")
			.map_err(|err| Error::backend("git commit read commit.gpgSign", err))?
			.unwrap_or(false);
		let index_path = options.index_path.as_deref();
		// An alternate index that does not exist is a caller error, never a
		// silent fallback to the repository's index.
		let load_index = || match index_path {
			Some(path) => load_index_at(&repo, Some(path))?.ok_or_else(|| {
				Error::backend("git commit", format!("index file not found: {}", path.display()))
			}),
			None => load_index_or_head(&repo, "git commit"),
		};
		// Refuse unresolved stages before hooks or HEAD updates. Omitting
		// stages 1-3 while writing the tree deletes those paths from the
		// commit; `git commit` rejects them in prepare_index and does not
		// run hooks. A pathspec commit copies only the selected paths, so
		// conflicts elsewhere in the index must be caught here, not by
		// `write_index_tree`.
		let mut index = load_index()?;
		reject_unmerged_index(&index, "git commit")?;
		let selected_tree = (reconcile.is_some() && !options.no_verify)
			.then(|| write_index_tree(&repo, &index))
			.transpose()?;
		if !options.no_verify {
			run_commit_hook(self, &repo, "pre-commit", &[], options)?;
			// The hook may have edited the index.
			index = load_index()?;
			reject_unmerged_index(&index, "git commit")?;
		}
		let old_commit = self.head_commit(&repo)?;
		if let Some(expected) = options.expected_head.as_deref() {
			let expected = self.commit_id(&repo, expected)?;
			if old_commit != Some(expected) {
				return Err(Error::HeadMoved {
					expected: commit_head_label(Some(expected)),
					actual:   old_commit.map(|id| id.to_hex().to_string()),
				});
			}
		} else if reconcile.is_some() && old_commit.is_some() {
			return Err(Error::HeadMoved {
				expected: commit_head_label(None),
				actual:   old_commit.map(|id| id.to_hex().to_string()),
			});
		}
		let tree = if options.files.is_empty() {
			write_index_tree(&repo, &index)?
		} else {
			let base = index_for_tree(
				&repo,
				old_commit
					.as_ref()
					.map(|id| commit_tree(&repo, id))
					.transpose()?
					.as_ref(),
			)?;
			let mut partial = base;
			copy_index_paths(&mut partial, &index, &options.files);
			write_index_tree(&repo, &partial)?
		};
		let (parents, inherited_author) = if options.amend {
			let id = old_commit
				.ok_or_else(|| Error::backend("git commit", "cannot amend an unborn HEAD"))?;
			let commit = repo
				.find_commit(id)
				.map_err(|err| Error::backend("git commit", err))?;
			let parents: Vec<gix::hash::ObjectId> =
				commit.parent_ids().map(|id| id.detach()).collect();
			let author = commit
				.author()
				.map_err(|err| Error::backend("git commit", err))?
				.to_owned()
				.map_err(|err| Error::backend("git commit", err))?;
			(parents, Some(author))
		} else {
			(old_commit.into_iter().collect(), None)
		};
		if !options.allow_empty {
			if let Some(parent) = parents.first() {
				if commit_tree(&repo, parent)? == tree {
					return Err(Error::backend("git commit", "nothing to commit, working tree clean"));
				}
			} else if tree == repo.empty_tree().id {
				return Err(Error::backend("git commit", "nothing to commit, working tree clean"));
			}
		}
		let committer = repo
			.committer()
			.ok_or_else(|| Error::backend("git commit", "committer identity is not configured"))?
			.map_err(|err| Error::backend("git commit", err))?;
		let override_author = options.author.as_ref().map(signature_for).transpose()?;
		let mut author_time = gix::date::parse::TimeBuf::default();
		let author = if let Some(author) = override_author.as_ref() {
			author.to_ref(&mut author_time)
		} else if let Some(author) = inherited_author.as_ref() {
			author.to_ref(&mut author_time)
		} else {
			repo
				.author()
				.ok_or_else(|| Error::backend("git commit", "author identity is not configured"))?
				.map_err(|err| Error::backend("git commit", err))?
		};
		// A commit with a hook session runs its hooks as `git commit -m` does
		// (`prepare-commit-msg`, `GIT_EDITOR=:`). Without a session the hooks
		// and message are as callers always saw them.
		let git_like = options.hook_session.is_some();
		// Not `.git/COMMIT_EDITMSG`: overlapping calls reread whichever message
		// landed last, so the hooks edit a private file and only it is read back.
		let message_file = CommitMessageFile::create(&self.info().git_dir, message)?;
		// Hooks that read `.git/COMMIT_EDITMSG` instead of `$1` still see this
		// message, as under `git commit`; only the private copy is read back.
		let commit_editmsg = self.info().git_dir.join("COMMIT_EDITMSG");
		let _ = replace_git_file(&commit_editmsg, message.as_bytes());
		if git_like {
			// Git runs `prepare-commit-msg` even under `--no-verify`.
			run_commit_hook(
				self,
				&repo,
				"prepare-commit-msg",
				&[message_file.path.as_os_str(), OsStr::new("message")],
				options,
			)?;
			// Under git `$1` is `COMMIT_EDITMSG`, so a later hook reading that
			// file sees this hook's edit.
			if let Ok(edited) = message_file.read_back() {
				let _ = replace_git_file(&commit_editmsg, edited.as_bytes());
			}
		}
		if !options.no_verify {
			run_commit_hook(self, &repo, "commit-msg", &[message_file.path.as_os_str()], options)?;
		}
		let mut message = message_file
			.read_back()
			.map_err(|err| Error::backend("git commit read hook-edited message", err))?;
		if git_like {
			// Differs from git: it also treats a sign-off-only message as empty
			// and honours `commit.cleanup`; this checks for blanks only.
			if message
				.bytes()
				.all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
			{
				return Err(Error::backend(
					"git commit",
					"Aborting commit due to empty commit message.",
				));
			}
			// Git always ends the stored message with a newline, whatever a hook
			// did.
			if !message.ends_with('\n') {
				message.push('\n');
			}
			let _ = replace_git_file(&commit_editmsg, message.as_bytes());
		}
		let id = if sign {
			sign_commit(self, &message, tree, &parents, author, committer)?
		} else {
			repo
				.new_commit_as(committer, author, message, tree, parents)
				.map_err(|err| Error::backend("git commit", err))?
				.id
		};
		let prepared_index = if let Some(selection) = reconcile {
			let hook_patch = match selected_tree {
				Some(selected) if selected != tree => {
					self.diff_tree(&selected.to_hex().to_string(), &tree.to_hex().to_string(), true)?
				},
				_ => String::new(),
			};
			Some(Self::prepare_commit_index(&repo, selection, &hook_patch, old_commit)?)
		} else {
			None
		};
		self.swap_head(
			&repo,
			id,
			old_commit,
			if options.amend {
				"commit (amend)"
			} else {
				"commit"
			},
		)?;
		let notes = if let Some((lock, mut notes)) = prepared_index {
			// As in Git, publish the written index after the ref swap succeeds.
			// A failed swap drops the lock and leaves the original index in place.
			if let Err(err) = lock.commit() {
				notes.push(format!(
					"Commit {id} was published, but the prepared shared index could not be installed \
					 ({}); inspect `git diff --cached` before committing again.",
					err.error
				));
			}
			notes
		} else {
			Vec::new()
		};
		let _ = run_commit_hook(self, &repo, "post-commit", &[], options);
		Ok((id.to_hex().to_string(), notes))
	}

	/// The commit `HEAD` names, `None` while it is unborn.
	fn head_commit(&self, repo: &gix::Repository) -> Result<Option<gix::hash::ObjectId>> {
		if self.is_reftable() {
			return self
				.head_sha()?
				.map(|sha| parse_object_id(&sha, "git commit read HEAD"))
				.transpose();
		}
		Ok(repo
			.head()
			.map_err(|err| Error::backend("git commit", err))?
			.try_peel_to_id()
			.map_err(|err| Error::backend("git commit", err))?
			.map(|id| id.detach()))
	}

	/// The commit object `rev` names.
	fn commit_id(&self, repo: &gix::Repository, rev: &str) -> Result<gix::hash::ObjectId> {
		if self.is_reftable() {
			let sha = self
				.resolve_ref(&format!("{rev}^{{commit}}"))?
				.ok_or_else(|| Error::ObjectNotFound { spec: rev.to_owned() })?;
			return parse_object_id(&sha, "git commit resolve expected HEAD");
		}
		Ok(repo
			.rev_parse_single(rev)
			.map_err(|err| Error::backend("git commit resolve expected HEAD", err))?
			.detach())
	}

	/// The tree object `treeish` names.
	fn tree_id(&self, repo: &gix::Repository, treeish: &str) -> Result<gix::hash::ObjectId> {
		if !self.is_reftable() {
			return resolve_tree(repo, treeish);
		}
		let sha = self
			.resolve_ref(&format!("{treeish}^{{tree}}"))?
			.ok_or_else(|| Error::ObjectNotFound { spec: treeish.to_owned() })?;
		parse_object_id(&sha, "git read-tree")
	}

	/// Move `HEAD` (through its branch) from `old` to `new`, failing with
	/// [`Error::HeadMoved`] when it no longer names `old`.
	fn swap_head(
		&self,
		repo: &gix::Repository,
		new: gix::hash::ObjectId,
		old: Option<gix::hash::ObjectId>,
		message: &str,
	) -> Result<()> {
		if self.is_reftable() {
			// The null id as the old value requires `HEAD` to be unborn.
			let old_value = old.unwrap_or_else(|| repo.object_hash().null());
			let args = vec![
				"update-ref".to_owned(),
				"-m".to_owned(),
				message.to_owned(),
				"HEAD".to_owned(),
				new.to_hex().to_string(),
				old_value.to_hex().to_string(),
			];
			let input = super::cli::SyncWrite { stdin: &[], env: &[] };
			let output =
				super::cli::run_sync_write(self.root(), &args, super::cli::COMMAND_TIMEOUT, &input)?;
			if output.exit_code == 0 {
				return Ok(());
			}
			// Only a lost swap moves HEAD; anything else keeps git's error.
			let actual = self.head_sha()?;
			if actual != old.map(|id| id.to_hex().to_string()) {
				return Err(Error::HeadMoved { expected: commit_head_label(old), actual });
			}
			output.into_checked(&args)?;
			return Ok(());
		}
		let expected = old.map_or(gix::refs::transaction::PreviousValue::MustNotExist, |old| {
			gix::refs::transaction::PreviousValue::MustExistAndMatch(old.into())
		});
		let edit = repo.edit_reference(gix::refs::transaction::RefEdit {
			change: gix::refs::transaction::Change::Update {
				log: gix::refs::transaction::LogChange {
					mode:                gix::refs::transaction::RefLog::AndReference,
					force_create_reflog: false,
					message:             message.into(),
				},
				expected,
				new: gix::refs::Target::Object(new),
			},
			name:   "HEAD"
				.try_into()
				.map_err(|err| Error::backend("git commit", err))?,
			deref:  true,
		});
		if let Err(err) = edit {
			// HEAD moved after the check above, inside the hook/signing window:
			// the swap lost, which is the `HeadMoved` this option documents, not
			// a backend failure. Everything else keeps its backend error.
			if let Some(moved) = head_moved_at_commit(old, &err) {
				return Err(moved);
			}
			return Err(Error::backend("git commit", err));
		}
		Ok(())
	}

	/// Write a commit object for `tree` on top of `parents` without touching
	/// HEAD, the index, any ref, or the worktree (`git commit-tree`). No hooks
	/// run. Returns the new commit id.
	pub fn commit_tree(
		&self,
		tree: &str,
		parents: &[String],
		message: &str,
		author: Option<&CommitAuthor>,
	) -> Result<String> {
		let repo = self.gix()?;
		let tree = resolve_tree(&repo, tree)?;
		let parents = parents
			.iter()
			.map(|parent| resolve_commit(&repo, parent))
			.collect::<Result<Vec<_>>>()?;
		let committer = repo
			.committer()
			.ok_or_else(|| Error::backend("git commit-tree", "committer identity is not configured"))?
			.map_err(|err| Error::backend("git commit-tree", err))?;
		let override_author = author.map(signature_for).transpose()?;
		let mut author_time = gix::date::parse::TimeBuf::default();
		let author = if let Some(author) = override_author.as_ref() {
			author.to_ref(&mut author_time)
		} else {
			repo
				.author()
				.ok_or_else(|| Error::backend("git commit-tree", "author identity is not configured"))?
				.map_err(|err| Error::backend("git commit-tree", err))?
		};
		let commit = repo
			.new_commit_as(committer, author, message, tree, parents)
			.map_err(|err| Error::backend("git commit-tree", err))?;
		Ok(commit.id.to_hex().to_string())
	}

	/// Checkout a branch or detached revision without overwriting local changes.
	pub fn checkout(&self, rev: &str) -> Result<()> {
		let repo = self.gix()?;
		let (target, symbolic) = resolve_checkout_target(&repo, rev)?;
		checkout_tree(self, &repo, target, false)?;
		write_head(self.info().head_path.as_path(), symbolic.as_deref(), target)?;
		Ok(())
	}

	/// Create or force-move a local branch.
	pub fn create_branch(&self, name: &str, start: &str, force: bool) -> Result<()> {
		let repo = self.gix()?;
		let id = resolve_commit(&repo, start)?;
		let full = format!("refs/heads/{name}");
		if force && self.branch_is_checked_out(&full)? {
			return Err(Error::backend(
				"git branch",
				format!(
					"cannot force update the branch '{name}' checked out at '{}'",
					self.root().display()
				),
			));
		}
		let constraint = if force {
			gix::refs::transaction::PreviousValue::Any
		} else {
			gix::refs::transaction::PreviousValue::MustNotExist
		};
		// git's reflog tells a `-f` move apart from a creation.
		let exists = force
			&& repo
				.try_find_reference(&full)
				.map_err(|e| Error::backend("git branch", e))?
				.is_some();
		let message = if exists {
			format!("branch: Reset to {start}")
		} else {
			format!("branch: Created from {start}")
		};
		update_reference(&repo, "git branch", &full, id, constraint, &message, false)?;
		Ok(())
	}

	/// Delete a local branch, returning false for missing or unsafe deletion.
	pub fn delete_branch(&self, name: &str, force: bool) -> Result<bool> {
		let repo = self.gix()?;
		let full = format!("refs/heads/{name}");
		if self.branch_is_checked_out(&full)? {
			return Ok(false);
		}
		let Ok(mut reference) = repo.find_reference(&full) else {
			return Ok(false);
		};
		let id = match reference.peel_to_id() {
			Ok(id) => id.detach(),
			Err(_) => return Ok(false),
		};
		if !force {
			let Ok(head) = repo.head_commit() else {
				return Ok(false);
			};
			let mut walk = head
				.ancestors()
				.all()
				.map_err(|err| Error::backend("git branch", err))?;
			let merged = walk.any(|item| item.is_ok_and(|info| info.id == id));
			if !merged {
				return Ok(false);
			}
		}
		let edit = gix::refs::transaction::RefEdit {
			change: gix::refs::transaction::Change::Delete {
				expected: gix::refs::transaction::PreviousValue::MustExistAndMatch(id.into()),
				log:      gix::refs::transaction::RefLog::AndReference,
			},
			name:   full
				.try_into()
				.map_err(|err| Error::backend("git branch", err))?,
			deref:  false,
		};
		Ok(repo.edit_reference(edit).is_ok())
	}

	/// Create a branch at HEAD and switch to it without touching files.
	pub fn checkout_new_branch(&self, name: &str) -> Result<()> {
		self.create_branch(name, "HEAD", false)?;
		replace_git_file(&self.info().head_path, format!("ref: refs/heads/{name}\n").as_bytes())?;
		Ok(())
	}

	/// Restore index and/or worktree paths from a selected source.
	pub fn restore(&self, options: &RestoreOptions) -> Result<()> {
		let repo = self.gix()?;
		let restore_worktree = options.worktree || !options.staged;
		let mut index = load_index_or_head(&repo, "git restore")?;
		if options.staged {
			let source = resolve_tree(&repo, options.source.as_deref().unwrap_or("HEAD"))?;
			let source_index = index_for_tree(&repo, Some(&source))?;
			copy_index_paths(&mut index, &source_index, &options.files);
			index
				.write(INDEX_WRITE)
				.map_err(|e| Error::backend("git restore", e))?;
		}
		if restore_worktree {
			let source_index = if let Some(source) = options.source.as_deref() {
				index_for_tree(&repo, Some(&resolve_tree(&repo, source)?))?
			} else {
				index
			};
			restore_index_paths(self.root(), &repo, &source_index, &options.files)?;
		}
		Ok(())
	}

	/// Write the checkout's uncommitted changes to tracked files as a stash
	/// commit, leaving the working tree, the index, and the stash list as they
	/// are. `None` when nothing is uncommitted. Git cannot record unmerged
	/// entries, so this fails mid-conflict.
	pub fn stash_create(&self) -> Result<Option<String>> {
		let create = ["stash", "create"].map(str::to_owned);
		let created = super::cli::run_sync(self.root(), &create, super::cli::COMMAND_TIMEOUT)?
			.into_checked(&create)?;
		let id = created.stdout.trim();
		Ok((!id.is_empty()).then(|| id.to_owned()))
	}

	/// Point `reference` at `id`, recording `message` on its reflog.
	pub fn record_ref(&self, reference: &str, id: &str, message: &str) -> Result<()> {
		let update =
			["update-ref", "--create-reflog", "-m", message, reference, id].map(str::to_owned);
		super::cli::run_sync(self.root(), &update, super::cli::COMMAND_TIMEOUT)?
			.into_checked(&update)?;
		Ok(())
	}

	/// Reset HEAD, index, and optionally the worktree to a target commit.
	pub fn reset(&self, mode: ResetMode, target: Option<&str>) -> Result<()> {
		// Read before anything moves: a `HEAD` that cannot be read safely
		// leaves the index and worktree as they were.
		let head = read_head(&self.info().head_path)?;
		let repo = self.gix()?;
		let id = resolve_commit(&repo, target.unwrap_or("HEAD"))?;
		if mode == ResetMode::Hard {
			checkout_tree(self, &repo, id, true)?;
		} else if mode == ResetMode::Mixed {
			self.read_tree(&id.to_hex().to_string(), None)?;
		}
		update_current_head(&repo, &self.info().head_path, &head, id)?;
		Ok(())
	}

	/// Remove untracked files and directories according to ignore mode.
	pub fn clean(&self, options: &CleanOptions) -> Result<()> {
		self.clean_with(options, remove_existing)
	}

	/// [`Self::clean`], removing each entry with `remove`.
	fn clean_with(
		&self,
		options: &CleanOptions,
		remove: impl Fn(&Path) -> Result<()>,
	) -> Result<()> {
		// `.` (and `./`) normalize to "" and mean "everything", so they drop out
		// of the restriction set. A literally empty string is rejected the way
		// git rejects it instead of silently widening to the whole worktree.
		let mut paths = BTreeSet::new();
		for raw in &options.paths {
			if raw.is_empty() {
				return Err(Error::backend("git clean", "empty string is not a valid pathspec"));
			}
			let normalized = normalize_stage_path(raw);
			if !normalized.is_empty() {
				paths.insert(normalized);
			}
		}

		// Fresh open: the cached handle snapshots config, so a
		// `core.excludesFile` configured after first use would be missed and
		// its excluded files deleted.
		let repo = self.gix_fresh()?;
		let mut platform =
			status_with_index(&repo, "git clean", load_index_or_head(&repo, "git clean")?)?
				.untracked_files(gix::status::UntrackedFiles::Files);
		let emit_ignored = options.include_ignored || options.ignored_only;
		let for_deletion = if emit_ignored {
			gix::dir::walk::ForDeletionMode::FindNonBareRepositoriesInIgnoredDirectories
		} else {
			gix::dir::walk::ForDeletionMode::IgnoredDirectoriesCanHideNestedRepositories
		};
		platform = platform.dirwalk_options(|opts| {
			let opts = opts
				.emit_empty_directories(true)
				.for_deletion(Some(for_deletion));
			if emit_ignored {
				opts.emit_ignored(Some(gix::dir::walk::EmissionMode::Matching))
			} else {
				opts
			}
		});

		let iter = platform
			.into_index_worktree_iter(
				paths
					.iter()
					.map(|path| literal_pathspec(path).into_bytes().into()),
			)
			.map_err(|e| Error::backend("git clean", e))?;

		for item in iter {
			let item = item.map_err(|e| Error::backend("git clean", e))?;
			let gix::status::index_worktree::Item::DirectoryContents { entry, .. } = item else {
				continue;
			};
			if entry.disk_kind == Some(gix::dir::entry::Kind::Repository) {
				continue;
			}
			let wanted = if options.ignored_only {
				matches!(entry.status, gix::dir::entry::Status::Ignored(_))
			} else if options.include_ignored {
				entry.status == gix::dir::entry::Status::Untracked
					|| matches!(entry.status, gix::dir::entry::Status::Ignored(_))
			} else {
				entry.status == gix::dir::entry::Status::Untracked
			};
			if !wanted {
				continue;
			}
			let full = self.root().join(entry.rela_path.to_str_lossy().as_ref());
			remove(&full)?;
			prune_empty_parents(self.root(), full.parent(), &paths)?;
		}
		Ok(())
	}

	/// Replace an index file with the entries from `treeish`.
	pub fn read_tree(&self, treeish: &str, index_path: Option<&Path>) -> Result<()> {
		let repo = self.gix()?;
		let tree = resolve_tree(&repo, treeish)?;
		let mut index = repo
			.index_from_tree(&tree)
			.map_err(|e| Error::backend("git read-tree", e))?;
		if let Some(path) = index_path {
			index.set_path(path);
		}
		index
			.write(INDEX_WRITE)
			.map_err(|e| Error::backend("git read-tree", e))
	}

	/// Write bytes as a blob and return its full object id.
	pub fn write_blob(&self, bytes: &[u8]) -> Result<String> {
		self
			.gix_objects()?
			.write_blob(bytes)
			.map(|id| id.detach().to_hex().to_string())
			.map_err(|err| Error::backend("git write blob", err))
	}

	/// Seed a private index from `treeish`, retaining the shared index's
	/// sparse-checkout exclusions.
	///
	/// Hooks run against the private index; without skip-worktree bits they see
	/// excluded paths as deletions.
	pub fn read_tree_keeping_sparse(&self, treeish: &str, index_path: &Path) -> Result<()> {
		let repo = self.gix_objects()?;
		let tree = self.tree_id(&repo, treeish)?;
		let mut index = repo
			.index_from_tree(&tree)
			.map_err(|e| Error::backend("git read-tree", e))?;
		let shared = load_index_or_head(&repo, "git read-tree")?;
		mark_skipped_like(&mut index, &shared);
		index.set_path(index_path);
		index
			.write(INDEX_WRITE)
			.map_err(|e| Error::backend("git read-tree", e))
	}

	/// Write an index as a tree object and return its object id.
	pub fn write_tree(&self, index_path: Option<&Path>) -> Result<String> {
		let repo = self.gix()?;
		let index = match index_path {
			Some(path) => gix::index::File::at(path, repo.object_hash(), false, Default::default())
				.map_err(|e| Error::backend("git write-tree", e))?,
			None => repo
				.open_index()
				.map_err(|e| Error::backend("git write-tree", e))?,
		};
		Ok(write_index_tree(&repo, &index)?.to_hex().to_string())
	}

	/// Set one repository-local configuration value while preserving formatting.
	pub fn config_set(&self, key: &str, value: &str) -> Result<()> {
		// Sandboxed code cannot plant entries at the repository config, so a
		// symlinked one is the user's: update its target, as git does.
		let path = self.info().common_dir.join("config");
		let path = fs::canonicalize(&path).unwrap_or(path);
		set_config_file(&path, key, value)
	}

	/// Add a remote idempotently when its URL already matches.
	pub fn remote_add(&self, name: &str, url: &str) -> Result<()> {
		let key = format!("remote.{name}.url");
		let repo = self.gix()?;
		if let Some(existing) = repo.config_snapshot().string(&key) {
			let existing = existing.to_str_lossy();
			if existing == url {
				return Ok(());
			}
			return Err(Error::backend(
				"git remote add",
				format!("remote {name} already exists with URL {existing}, expected {url}"),
			));
		}
		self.config_set(&key, url)
	}

	/// Create a linked worktree and materialize its checkout.
	pub fn worktree_add(
		&self,
		path: &Path,
		ref_name: &str,
		options: WorktreeAddOptions,
	) -> Result<WorktreeAddResult> {
		let repo = self.gix()?;
		let id = resolve_commit(&repo, ref_name)?;
		if path.exists() && fs::read_dir(path)?.next().is_some() {
			return Err(Error::backend(
				"git worktree add",
				"destination already exists and is not empty",
			));
		}
		if options.keep_changes {
			if !self.has_worktree() {
				return Err(Error::backend(
					"git worktree add",
					"keeping uncommitted changes needs a source work tree",
				));
			}
			let source_head = repo
				.head_id()
				.map_err(|e| Error::backend("git worktree add", e))?
				.detach();
			if source_head != id {
				return Err(Error::backend(
					"git worktree add",
					"keeping uncommitted changes requires the target to be the source HEAD",
				));
			}
		}
		let head = if options.detach {
			id.to_hex().to_string()
		} else {
			let full = if ref_name.starts_with("refs/heads/") {
				ref_name.to_owned()
			} else {
				format!("refs/heads/{ref_name}")
			};
			if self.branch_is_checked_out(&full)? {
				return Err(Error::backend(
					"git worktree add",
					format!("'{full}' is already checked out"),
				));
			}
			if repo
				.try_find_reference(&full)
				.map_err(|e| Error::backend("git worktree add", e))?
				.is_none()
			{
				update_reference(
					&repo,
					"git worktree add",
					full.as_str(),
					id,
					gix::refs::transaction::PreviousValue::MustNotExist,
					"branch: Created from worktree add",
					false,
				)?;
			}
			format!("ref: {full}")
		};

		// Without a work tree there is no checkout to clone from.
		let preferred = match options.clone {
			_ if !self.has_worktree() => None,
			WorktreeClone::Off => None,
			WorktreeClone::Auto => Some(None),
			WorktreeClone::Prefer(kind) => Some(Some(kind)),
		};
		let mut clone_error = None;
		if let Some(preferred) = preferred {
			for kind in omp_iso::clone_candidates(preferred) {
				match self.worktree_add_cloned(path, id, &head, kind, options.keep_changes) {
					Ok(()) => {
						return Ok(WorktreeAddResult { cloned_with: Some(kind), clone_error });
					},
					Err(CloneAttemptError::Unavailable(reason)) => {
						cleanup_worktree_add(path, &self.info().common_dir);
						if matches!(options.clone, WorktreeClone::Prefer(_)) {
							clone_error = Some(reason);
						}
					},
					Err(CloneAttemptError::Other(err)) => {
						clone_error = Some(err.to_string());
						cleanup_worktree_add(path, &self.info().common_dir);
					},
				}
			}
		}

		fs::create_dir_all(path)?;
		let admin = register_worktree(path, &self.info().common_dir, &head)?;
		let linked = Self::require(path)?;
		let linked_repo = linked.gix()?;
		checkout_tree(&linked, &linked_repo, id, true)?;
		if options.keep_changes {
			self.seed_worktree_changes(path, &admin, id)?;
		}
		Ok(WorktreeAddResult { cloned_with: None, clone_error })
	}

	/// Paths under the source root, relative to it, that a clone into `path`
	/// must leave out: `path` itself and every other worktree of the repository.
	fn clone_holes(&self, path: &Path) -> Result<Vec<PathBuf>> {
		let root = fs::canonicalize(self.root())?;
		let mut holes = Vec::new();
		let mut add = |candidate: PathBuf| {
			if let Ok(relative) = candidate.strip_prefix(&root)
				&& !relative.as_os_str().is_empty()
			{
				holes.push(relative.to_path_buf());
			}
		};
		add(canonical_target(path)?);
		for worktree in self.worktrees()? {
			if let Ok(canonical) = fs::canonicalize(&worktree.path) {
				add(canonical);
			}
		}
		Ok(holes)
	}

	/// Replicate the source checkout's uncommitted state onto a worktree at
	/// `path` freshly checked out at the source `HEAD` (`head_commit`): copy
	/// every staged, dirty tracked, and untracked file (deleting what the
	/// source deleted), then install the source index so staged hunks stay
	/// staged, with its stat cache rebased onto the files now on disk.
	fn seed_worktree_changes(
		&self,
		path: &Path,
		admin: &Path,
		head_commit: gix::hash::ObjectId,
	) -> Result<()> {
		let repo = self.gix()?;
		let (dirty_tracked, untracked) = collect_clone_reconciliation_paths(&repo)?;
		// One snapshot of the source index decides which paths to copy and is
		// what gets installed, so a concurrent `git add` in the source cannot
		// split the two.
		let source_index = if self.info().git_dir.join("index").is_file() {
			Some(load_index_or_empty(&repo, "git worktree add")?)
		} else {
			None
		};
		// The checkout wrote `HEAD` content, so paths whose index entry differs
		// from `HEAD` (staged edits, additions, and deletions) need the source
		// bytes too, even when the source worktree matches its index.
		let staged = match &source_index {
			Some(source_index) => {
				let head_index = repo
					.index_from_tree(&commit_tree(&repo, &head_commit)?)
					.map_err(|err| Error::backend("git worktree add", err))?;
				index_diff_paths(source_index, &head_index)
			},
			None => BTreeSet::new(),
		};

		for relative in dirty_tracked.iter().chain(&untracked).chain(&staged) {
			copy_worktree_path(self.root(), path, relative.as_bstr())?;
		}
		let Some(mut index) = source_index else {
			return Ok(());
		};
		// The source stat cache describes the source files. Checkout filters
		// (e.g. `core.autocrlf`) can write clean files at a different size, and
		// git reports a size mismatch as modified without hashing the content.
		refresh_clean_index_stats(&mut index, path, &dirty_tracked)?;
		index.set_path(admin.join("index"));
		index
			.write(INDEX_WRITE)
			.map_err(|err| Error::backend("git worktree add", err))
	}

	fn worktree_add_cloned(
		&self,
		path: &Path,
		id: gix::hash::ObjectId,
		head: &str,
		kind: omp_iso::BackendKind,
		keep_changes: bool,
	) -> std::result::Result<(), CloneAttemptError> {
		let repo = self.gix()?;
		for key in ["core.sparseCheckout", "core.splitIndex"] {
			if repo.config_snapshot().string(key).is_some_and(|value| {
				!matches!(value.to_str_lossy().as_ref(), "false" | "no" | "off" | "0")
			}) {
				return Err(Error::backend("git worktree add", format!("{key} is enabled")).into());
			}
		}
		let source_index = self.info().git_dir.join("index");
		if !source_index.is_file() {
			return Err(Error::backend("git worktree add", "source index is missing").into());
		}

		// The destination and the other worktrees may sit inside the source
		// (`.worktrees/x`): cloning them would copy the clone into itself and
		// drag other checkouts along.
		let holes = self.clone_holes(path)?;
		clone_tree_with_holes(omp_iso::backend(kind), self.root(), path, &holes, true).map_err(
			|err| {
				if err.is_unavailable() {
					CloneAttemptError::Unavailable(format!("git worktree add: {err}"))
				} else {
					CloneAttemptError::Other(Error::backend("git worktree add", err))
				}
			},
		)?;
		let admin = register_worktree(path, &self.info().common_dir, head)?;
		let index = read_optional_file(&source_index)?
			.ok_or_else(|| Error::backend("git worktree add", "source index is missing"))?;
		replace_git_file(&admin.join("index"), &index)?;

		let (dirty_tracked, _) = collect_clone_reconciliation_paths(&repo)?;
		let linked = Self::require(path)?;
		let linked_repo = linked.gix()?;
		let mut current = load_index_or_empty(&linked_repo, "git worktree add")?;
		// Backends may clone entire subtrees atomically. Apply the same
		// nonrelocatable-directory policy to every backend's disposable copy,
		// independently of Git's ignore rules.
		let excluded = prune_nonrelocatable_clone_dirs(path, &current)?;
		if keep_changes {
			// Environment artifacts are never portable, but tracked edits
			// beneath an excluded directory still belong to the user.
			if !excluded.is_empty() {
				for entry in current.entries() {
					let relative = entry.path(&current);
					if relative
						.to_path_lossy()
						.ancestors()
						.any(|parent| excluded.contains(parent))
					{
						copy_worktree_path(self.root(), path, relative)?;
					}
				}
			}
			// The clone already mirrors the source's live tree and the copied
			// index carries its staged state. Only the stat cache is stale
			// (new inodes); refresh it for entries the source reports clean so
			// dirty files still hash on the next status.
			refresh_clean_index_stats(&mut current, path, &dirty_tracked)?;
			return current
				.write(INDEX_WRITE)
				.map_err(|err| Error::backend("git worktree add", err).into());
		}
		let tree = commit_tree(&linked_repo, &id)?;
		let mut target = linked_repo
			.index_from_tree(&tree)
			.map_err(|err| Error::backend("git worktree add", err))?;

		let differing = index_diff_paths(&current, &target);
		let (write_paths, removed): (BTreeSet<BString>, BTreeSet<BString>) = differing
			.into_iter()
			.partition(|entry_path| target.entry_by_path(entry_path.as_bstr()).is_some());
		let mut delete = removed;
		delete.extend(
			dirty_tracked
				.iter()
				.filter(|entry_path| target.entry_by_path(entry_path.as_bstr()).is_none())
				.cloned(),
		);

		let mut write = write_paths;
		if !excluded.is_empty() {
			write.extend(target.entries().iter().filter_map(|entry| {
				let relative = entry.path(&target);
				relative
					.to_path_lossy()
					.ancestors()
					.any(|parent| excluded.contains(parent))
					.then(|| relative.to_owned())
			}));
		}
		write.extend(
			dirty_tracked
				.iter()
				.filter(|entry_path| target.entry_by_path(entry_path.as_bstr()).is_some())
				.cloned(),
		);

		// The clone carries the source's permission bits, so open each real
		// directory leading to an entry about to be removed or written. Behind
		// a symlinked ancestor the entry may lie outside the clone: leave it,
		// and gix replaces that ancestor with a directory on write.
		let mut open = HashSet::new();
		for relative in &delete {
			let full = path.join(relative.to_path_lossy());
			if !unlock_parents(path, &full, &mut open)? {
				continue;
			}
			match fs::remove_file(&full) {
				Ok(()) => prune_empty_parents(path, full.parent(), &BTreeSet::new())?,
				Err(err) if err.kind() == std::io::ErrorKind::NotFound => {},
				Err(err) => return Err(err.into()),
			}
		}
		// gix overwrites an existing file in place, which a read-only copy
		// refuses, and clears a colliding directory with a plain
		// `remove_dir_all`, which a read-only subtree refuses. Clear each target
		// first so gix creates it fresh, as git's checkout does; submodule
		// checkouts stay.
		for relative in &write {
			let gitlink = target
				.entry_by_path(relative.as_bstr())
				.is_some_and(|entry| entry.mode == gix::index::entry::Mode::COMMIT);
			let full = path.join(relative.to_path_lossy());
			if !gitlink && unlock_parents(path, &full, &mut open)? {
				force_remove(path, &full)?;
			}
		}

		// `remove_entries` keeps the path backing even when it drops every
		// entry, and gix's checkout asserts the two are empty together; a
		// clone that already matches the target tree must not enter it.
		let changed = if write.is_empty() {
			None
		} else {
			let mut changed = target.clone();
			changed.remove_entries(|_, entry_path, _| !write.contains(entry_path));
			let mut checkout_options = linked_repo
				.checkout_options(gix::worktree::stack::state::attributes::Source::IdMapping)
				.map_err(|err| Error::backend("git worktree add", err))?;
			checkout_options.overwrite_existing = true;
			let progress = gix::progress::Discard;
			let interrupt = std::sync::atomic::AtomicBool::new(false);
			let outcome = gix::worktree::state::checkout(
				&mut changed,
				path,
				linked_repo
					.objects
					.into_arc()
					.map_err(|err| Error::backend("git worktree add", err))?,
				&progress,
				&progress,
				&interrupt,
				checkout_options,
			)
			.map_err(|err| Error::backend("git worktree add", with_causes(&err)))?;
			if !outcome.collisions.is_empty() || !outcome.errors.is_empty() {
				return Err(
					Error::backend(
						"git worktree add",
						format!(
							"checkout reported {} collisions and {} errors",
							outcome.collisions.len(),
							outcome.errors.len()
						),
					)
					.into(),
				);
			}
			Some(changed)
		};

		for (entry, entry_path) in target.entries_mut_with_paths() {
			if let Some(written) = changed
				.as_ref()
				.and_then(|changed| changed.entry_by_path(entry_path))
			{
				entry.stat = written.stat;
			} else {
				let metadata = gix::index::fs::Metadata::from_path_no_follow(
					&path.join(entry_path.to_path_lossy()),
				)?;
				entry.stat = gix::index::entry::Stat::from_fs(&metadata)
					.map_err(|err| Error::backend("git worktree add", err))?;
			}
		}
		target
			.write(INDEX_WRITE)
			.map_err(|err| Error::backend("git worktree add", err))?;
		// The source can ignore paths that the target does not, and vice
		// versa. Only now are the target's ignore files and index in place.
		// Clean this fresh clone through the existing repository-safe walk;
		// keep target-ignored caches and never enter nested repositories.
		linked
			.clean_with(&CleanOptions::default(), |full| force_remove(path, full))
			.map_err(Into::into)
	}

	/// Resolve the executable hook `name` as git's `find_hook` does: under
	/// `core.hooksPath`, read as a git pathname (`~/`, `~user/` and
	/// `%(prefix)/` expand; a relative value resolves against the checkout
	/// root), or else the shared `hooks` directory, which linked worktrees read
	/// from the common dir. `None` when the hook is missing or not executable.
	///
	/// # Errors
	/// [`Error::Backend`] when `core.hooksPath` cannot be interpolated (e.g.
	/// `~/` without a home directory, unknown `~user`), where git also fails.
	pub fn hook_path(&self, name: &str) -> Result<Option<PathBuf>> {
		self.hook_path_in(&self.gix()?, name)
	}

	/// [`Self::hook_path`] read through `repo`'s config; the commit path passes
	/// its handle so a `core.hooksPath` from `GIT_CONFIG_GLOBAL` applies.
	fn hook_path_in(&self, repo: &gix::Repository, name: &str) -> Result<Option<PathBuf>> {
		let config = repo.config_snapshot();
		// Git looks up `/<name>` for an empty value, so no hooks-directory
		// hook runs; gix refuses to interpolate an empty path.
		if config
			.string("core.hooksPath")
			.is_some_and(|value| value.is_empty())
		{
			return Ok(None);
		}
		let configured = config
			.trusted_path("core.hooksPath")
			.map_err(|err| Error::backend("git core.hooksPath", err))?;
		let dir = configured
			.map_or_else(|| self.info().common_dir.join("hooks"), |path| self.root().join(path));
		let hook = dir.join(name);
		Ok(hook_is_executable(&hook).then_some(hook))
	}

	/// Remove a linked worktree, returning false when dirty and not forced.
	pub fn worktree_remove(&self, path: &Path, force: bool) -> Result<bool> {
		let Some(linked) = Self::discover(path)? else {
			return Ok(false);
		};
		if !force && tracked_worktree_dirty(&linked)? {
			return Ok(false);
		}
		let common = &self.info().common_dir;
		let admin = linked.info().git_dir.clone();
		let admin = if admin.starts_with(common.join("worktrees")) {
			Some(admin_dir(common, &admin, "git worktree remove")?)
		} else {
			None
		};
		fs::remove_dir_all(path)?;
		if let Some(admin) = admin {
			remove_admin_dir(common, &admin, "git worktree remove")?;
		}
		Ok(true)
	}

	/// Prune linked-worktree administration entries whose back-reference
	/// vanished. As `git worktree prune`, a locked entry is kept and a
	/// relative `gitdir` is read from the entry's own directory. Stricter
	/// than git, a final symlink is never followed (git follows one in a
	/// relative `gitdir`), and an entry it cannot judge (a `gitdir` that is
	/// unreadable or not a small regular file, a target whose lookup fails
	/// other than with "not found") and a non-directory file in place of an
	/// entry's directory are kept. A symlink in place of an entry is removed
	/// without following it. A `worktrees` that is missing, not a real
	/// directory, or resolves outside the repository prunes nothing.
	pub fn worktree_prune(&self) -> Result<()> {
		let Ok(Some(root)) = existing_worktrees_dir(&self.info().common_dir, "git worktree prune")
		else {
			return Ok(());
		};
		for entry in fs::read_dir(&root)? {
			let entry = entry?;
			let kind = entry.file_type()?;
			// Git never writes a link here; drop it without following it.
			if kind.is_symlink() {
				remove_link(&entry.path())?;
				continue;
			}
			if kind.is_dir() && worktree_entry_is_dead(&entry.path()) {
				remove_admin_dir(&self.info().common_dir, &entry.path(), "git worktree prune")?;
			}
		}
		Ok(())
	}
}

/// Whether a `worktrees/<id>` administration entry may be pruned.
///
/// `locked` and the `gitdir` target are tested without following a final
/// symlink: a dangling link is something there, not something gone. Git does
/// the same for `locked` and an absolute target, but resolves a relative
/// target through its last symlink first. A relative `gitdir` (git writes one
/// with `worktree.useRelativePaths`) is joined to the entry's directory, as
/// git joins it. The caller passes only real directories. A `gitdir` that is
/// not a small regular file was not written by git, so the entry is kept.
fn worktree_entry_is_dead(entry: &Path) -> bool {
	if !is_not_found(fs::symlink_metadata(entry.join("locked"))) {
		return false;
	}
	let back = match read_git_file(&entry.join("gitdir"), HEAD_LIMIT, false) {
		Ok(bytes) => String::from_utf8_lossy_owned(bytes),
		Err(err) => return err.kind() == io::ErrorKind::NotFound,
	};
	let back = Path::new(back.trim());
	if back.as_os_str().is_empty() {
		return true;
	}
	is_not_found(fs::symlink_metadata(entry.join(back)))
}

/// Whether a metadata lookup found nothing at its path (any other error means
/// it cannot tell).
fn is_not_found(metadata: io::Result<fs::Metadata>) -> bool {
	matches!(metadata, Err(err) if err.kind() == io::ErrorKind::NotFound)
}

/// One call's commit message. Dropped on every exit, including hook, signer,
/// and ref-update failures.
///
/// The message hooks edit the path they are given. Sharing
/// `.git/COMMIT_EDITMSG` lets an overlapping `commit_create` replace that file
/// between the write and the reread, so both commits record the other call's
/// subject and body.
#[must_use = "dropping the guard deletes the commit message file"]
struct CommitMessageFile {
	path: PathBuf,
}

impl CommitMessageFile {
	fn create(git_dir: &Path, message: &str) -> Result<Self> {
		let path = git_dir.join(unique_file_name("commit-msg"));
		// `create_new` (`O_EXCL`) fails on any entry already at the path,
		// a planted link included, instead of writing through it. Close
		// before the guard exists so a failed write can unlink the partial
		// file on Windows, where an open handle blocks removal.
		let mut file = fs::OpenOptions::new()
			.write(true)
			.create_new(true)
			.open(&path)?;
		let written = file.write_all(message.as_bytes());
		drop(file);
		let message_file = Self { path };
		written?;
		Ok(message_file)
	}

	/// The message as `commit-msg` left it. The hook, possibly contained
	/// code, may have swapped the file for a link to a host secret; the
	/// errors name the violation, never the content.
	fn read_back(&self) -> io::Result<String> {
		let bytes = read_git_file(&self.path, COMMIT_MESSAGE_LIMIT, true)?;
		String::from_utf8(bytes)
			.map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "message is not valid UTF-8"))
	}
}

impl Drop for CommitMessageFile {
	fn drop(&mut self) {
		// Unlinks the entry itself; a link the hook left there is removed,
		// never its target.
		let _ = fs::remove_file(&self.path);
	}
}

/// Environment every hook gets when the commit has a hook session: what
/// `git commit -m` exports (`GIT_EDITOR=:`, since no editor runs; hooks such as
/// trailer stampers test it) plus the `OMPCODE`/`CLAUDECODE` markers the shell
/// tool sets in `buildSpawnEnv` (`packages/utils/src/procmgr.ts`). Those two
/// keys must stay in sync with it; its other keys are not mirrored.
const SESSION_HOOK_ENV: [(&str, &str); 3] =
	[("GIT_EDITOR", ":"), ("OMPCODE", "1"), ("CLAUDECODE", "1")];

/// Largest commit message read back from the `commit-msg` hook.
const COMMIT_MESSAGE_LIMIT: u64 = 4 << 20;

/// Run a commit hook; `index_path` is exported as `GIT_INDEX_FILE` when the
/// commit is built from an alternate index, as `git commit --only` does.
/// `hook_runner`, when given, starts the hook in place of the native spawn,
/// with the same program, arguments, directory and variables.
///
/// Like `git commit`, the hook's stdout goes to its stderr: a rejection
/// carries both streams, interleaved, in the `stderr` of [`Error::Cli`], so
/// hooks that report on stdout (the `pre-commit` framework) still explain the
/// failure.
fn run_commit_hook(
	repository: &GitRepo,
	repo: &gix::Repository,
	name: &str,
	args: &[&OsStr],
	options: &CommitOptions,
) -> Result<()> {
	let configured = hook_configured(repo, name);
	let mut command = match repository.hook_path_in(repo, name)? {
		// Windows CreateProcess cannot execute a shebang script directly.
		Some(hook) if !configured && !cfg!(windows) => {
			let mut command = Command::new(hook);
			export_git_exec_path(&mut command, repository.root());
			command
		},
		None if !configured => return Ok(()),
		// Only git runs config-defined hooks, together with the hooks-directory
		// file in its own order, and through its own shell on Windows, exactly
		// as `git commit` does.
		_ => {
			let mut command = Command::new("git");
			command.args(["hook", "run", "--ignore-missing", name, "--"]);
			command
		},
	};
	let command_name = || format!("git commit ({name} hook)");
	let io_failed = |err: io::Error| Error::Cli {
		command:   command_name(),
		exit_code: 1,
		stdout:    String::new(),
		stderr:    err.to_string(),
	};
	if let Some(index_path) = &options.index_path {
		command.env("GIT_INDEX_FILE", index_path);
	}
	if let Some(session) = &options.hook_session {
		command
			.env("PI_SESSION_ID", &session.session_id)
			.env("PI_SESSION_FILE", &session.session_file)
			.env("PI_TOOL_CALL_ID", &session.tool_call_id)
			.envs(SESSION_HOOK_ENV);
	}
	command
		.args(args)
		.current_dir(repository.root())
		.env("GIT_DIR", &repository.info().git_dir)
		.env("GIT_WORK_TREE", repository.root())
		.env("GIT_TERMINAL_PROMPT", "0");
	let (exit_code, output) = if let Some(runner) = &options.hook_runner {
		let exit = runner
			.run(HookRun {
				name: name.to_owned(),
				argv: std::iter::once(command.get_program())
					.chain(command.get_args())
					.map(OsStr::to_os_string)
					.collect(),
				cwd:  repository.root().to_path_buf(),
				env:  command
					.get_envs()
					.filter_map(|(key, value)| {
						Some((key.to_string_lossy().into_owned(), value?.to_os_string()))
					})
					.collect(),
			})
			.map_err(io_failed)?;
		(exit.exit_code, exit.output)
	} else {
		super::cli::detach_from_terminal(&mut command);
		let (mut reader, writer) = io::pipe().map_err(io_failed)?;
		let stderr = writer.try_clone().map_err(io_failed)?;
		let mut child = command
			.stdin(Stdio::null())
			.stdout(writer)
			.stderr(stderr)
			.spawn()
			.map_err(io_failed)?;
		// `command` holds the parent's write ends; the read below sees EOF
		// only once they are closed.
		drop(command);
		let mut output = Vec::new();
		let read = reader.read_to_end(&mut output);
		let status = child.wait().map_err(io_failed)?;
		read.map_err(io_failed)?;
		if status.success() {
			return Ok(());
		}
		(status.code().unwrap_or(1), String::from_utf8_lossy_owned(output))
	};
	if exit_code == 0 {
		return Ok(());
	}
	Err(Error::Cli { command: command_name(), exit_code, stdout: String::new(), stderr: output })
}

/// Give a hook the helper executes itself what git's `setup_path()` exports to
/// every hook `git commit` runs: `GIT_EXEC_PATH`, and that directory first on
/// `PATH`. Formatters test the variable to detect hook mode and otherwise stage
/// the whole worktree diff. Both stay inherited when [`git_exec_path`] has no
/// answer.
fn export_git_exec_path(command: &mut Command, cwd: &Path) {
	let Some(exec_path) = git_exec_path(cwd) else {
		return;
	};
	// Git keeps the exported value verbatim, but anchors the PATH entry
	// before starting the hook so it survives a change of directory.
	let mut path = cwd.join(&exec_path).into_os_string();
	if let Some(inherited) = std::env::var_os("PATH") {
		path.push(if cfg!(windows) { ";" } else { ":" });
		path.push(inherited);
	}
	command.env("GIT_EXEC_PATH", exec_path).env("PATH", path);
}

/// Git's exec directory as `git --exec-path` resolves it: a non-empty
/// `GIT_EXEC_PATH` verbatim, bytes intact, else the installation's built-in
/// directory. `None` when git cannot report the built-in directory or reports
/// one that is not UTF-8, which the captured output can only hold lossily.
fn git_exec_path(cwd: &Path) -> Option<OsString> {
	if let Some(path) = std::env::var_os("GIT_EXEC_PATH").filter(|path| !path.is_empty()) {
		return Some(path);
	}
	static BUILT_IN: OnceLock<Option<String>> = OnceLock::new();
	BUILT_IN
		.get_or_init(|| {
			let args = ["--exec-path".to_owned()];
			let out = super::cli::run_sync(cwd, &args, super::cli::SYNC_TIMEOUT).ok()?;
			let path = out.stdout.trim_end_matches(['\r', '\n']);
			(out.exit_code == 0 && !path.is_empty() && !path.contains(char::REPLACEMENT_CHARACTER))
				.then(|| path.to_owned())
		})
		.as_ref()
		.map(OsString::from)
}

/// Whether any `hook.<id>.event` names the hook `name`. Git (2.54+) runs such
/// config-defined hooks in addition to the hooks-directory file; whether one is
/// disabled or lacks a command is left to `git hook run`.
fn hook_configured(repo: &gix::Repository, name: &str) -> bool {
	repo
		.config_snapshot()
		.sections_by_name("hook")
		.into_iter()
		.flatten()
		.any(|section| section.values("event").iter().any(|event| event == name))
}

/// Write a signed commit object through `git commit-tree -S`, which runs the
/// signer configured by `gpg.format`/`gpg.program`/`user.signingKey`.
/// gitoxide cannot sign, so this is the one commit path that leaves the
/// process; HEAD is still updated in-process by the caller.
fn sign_commit(
	repository: &GitRepo,
	message: &str,
	tree: gix::hash::ObjectId,
	parents: &[gix::hash::ObjectId],
	author: gix::actor::SignatureRef<'_>,
	committer: gix::actor::SignatureRef<'_>,
) -> Result<gix::hash::ObjectId> {
	let mut args = vec![
		// The repository was opened with `Trust::Full`; without this override
		// git's ownership check rejects checkouts owned by another user
		// (host-mounted repositories in containers) that commit fine unsigned.
		"-c".to_owned(),
		"safe.directory=*".to_owned(),
		"commit-tree".to_owned(),
		"-S".to_owned(),
		tree.to_hex().to_string(),
	];
	for parent in parents {
		args.push("-p".to_owned());
		args.push(parent.to_hex().to_string());
	}
	// Raw `<seconds> <offset>` dates need the `@` marker: without it git falls
	// back to its approximate-date parser, which rejects timestamps under
	// nine digits.
	let author_date = format!("@{}", author.time);
	let committer_date = format!("@{}", committer.time);
	let env: [(&str, &OsStr); 6] = [
		("GIT_AUTHOR_NAME", &author.name.to_os_str_lossy()),
		("GIT_AUTHOR_EMAIL", &author.email.to_os_str_lossy()),
		("GIT_AUTHOR_DATE", author_date.as_ref()),
		("GIT_COMMITTER_NAME", &committer.name.to_os_str_lossy()),
		("GIT_COMMITTER_EMAIL", &committer.email.to_os_str_lossy()),
		("GIT_COMMITTER_DATE", committer_date.as_ref()),
	];
	// The message travels over stdin so it reaches git byte-for-byte, with no
	// file path to re-encode.
	let output = super::cli::run_sync_write(
		repository.root(),
		&args,
		super::cli::COMMAND_TIMEOUT,
		&super::cli::SyncWrite { stdin: message.as_bytes(), env: &env },
	)?
	.into_checked(&args)?;
	gix::hash::ObjectId::from_hex(output.stdout.trim().as_bytes())
		.map_err(|err| Error::backend("git commit-tree", err))
}

/// Mirrors git's `find_hook`: any failure to stat the hook (missing, or
/// `core.hooksPath` pointing at a non-directory such as `/dev/null`) means
/// "no hook", never a commit failure.
fn hook_is_executable(path: &Path) -> bool {
	let Ok(metadata) = fs::metadata(path) else {
		return false;
	};
	#[cfg(unix)]
	{
		use std::os::unix::fs::PermissionsExt;
		metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
	}
	#[cfg(not(unix))]
	{
		metadata.is_file()
	}
}

/// Sever a copied linked worktree from its source metadata without copying
/// objects.
pub fn detach_git_dir(
	worktree_root: &Path,
	source_common_dir: &Path,
) -> Result<DetachGitDirResult> {
	let git_entry = worktree_root.join(".git");
	let meta = match fs::symlink_metadata(&git_entry) {
		Ok(meta) => meta,
		Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(DetachGitDirResult::NoGit),
		Err(e) => return Err(e.into()),
	};
	let source_common =
		fs::canonicalize(source_common_dir).unwrap_or_else(|_| normalize_path(source_common_dir));
	let original = GitRepo::require(worktree_root)?;
	let iso_common = fs::canonicalize(&original.info().common_dir)
		.unwrap_or_else(|_| normalize_path(&original.info().common_dir));
	if iso_common != source_common {
		return Ok(DetachGitDirResult::Independent);
	}
	let repo = original.gix()?;
	let head = read_optional_file(&original.info().head_path)?;
	let index = read_optional_file(&original.info().git_dir.join("index"))?;
	let refs = snapshot_refs(&repo)?;
	let config_values = [
		"user.name",
		"user.email",
		"core.fileMode",
		"core.splitIndex",
		"core.sparseCheckout",
		"core.sparseCheckoutCone",
	]
	.into_iter()
	.filter_map(|key| {
		repo
			.config_snapshot()
			.string(key)
			.map(|v| (key, v.to_str_lossy().into_owned()))
	})
	.collect::<Vec<_>>();
	let shared = copy_named_files(&original.info().git_dir, "sharedindex.")?;
	let sparse = read_optional_file(&original.info().git_dir.join("info/sparse-checkout"))?;
	let shallow = read_optional_file(&source_common.join("shallow"))?;
	let own_admin = if meta.is_file() {
		registered_admin(&git_entry)?
			.map(|admin| admin_dir(&source_common, &admin, "detach git dir"))
			.transpose()?
	} else {
		None
	};
	if meta.is_dir() {
		fs::remove_dir_all(&git_entry)?;
	} else {
		fs::remove_file(&git_entry)?;
	}
	if let Some(admin) = own_admin {
		remove_admin_dir(&source_common, &admin, "detach git dir")?;
	}
	gix::init(worktree_root).map_err(|e| Error::backend("git init", e))?;
	let objects_info = git_entry.join("objects/info");
	fs::create_dir_all(&objects_info)?;
	let mut alternates = vec![source_common.join("objects")];
	if let Some(chained) = read_optional_file(&source_common.join("objects/info/alternates"))
		.ok()
		.flatten()
		.and_then(|bytes| String::from_utf8(bytes).ok())
	{
		for line in chained
			.lines()
			.map(str::trim)
			.filter(|line| !line.is_empty())
		{
			let path = Path::new(line);
			alternates.push(if path.is_absolute() {
				path.to_owned()
			} else {
				source_common.join("objects").join(path)
			});
		}
	}
	let alternate_text = alternates
		.iter()
		.map(|p| p.to_string_lossy())
		.collect::<Vec<_>>()
		.join("\n")
		+ "\n";
	replace_git_file(&objects_info.join("alternates"), alternate_text.as_bytes())?;
	for (name, id) in refs {
		write_loose_ref(&git_entry, &name, id)?;
	}
	if let Some(head) = head {
		replace_git_file(&git_entry.join("HEAD"), &head)?;
	}
	for (key, value) in config_values {
		set_config_file(&git_entry.join("config"), key, &value)?;
	}
	if let Some(bytes) = shallow {
		replace_git_file(&git_entry.join("shallow"), &bytes)?;
	}
	if let Some(bytes) = sparse {
		fs::create_dir_all(git_entry.join("info"))?;
		replace_git_file(&git_entry.join("info/sparse-checkout"), &bytes)?;
	}
	for (name, bytes) in shared {
		replace_git_file(&git_entry.join(name), &bytes)?;
	}
	if let Some(bytes) = index {
		replace_git_file(&git_entry.join("index"), &bytes)?;
	} else if let Ok(detached) = GitRepo::require(worktree_root)
		&& resolve_commit(&detached.gix()?, "HEAD").is_ok()
	{
		detached.read_tree("HEAD", None)?;
	}
	Ok(DetachGitDirResult::Detached)
}

/// Author signature for an explicit [`CommitAuthor`]; a missing date means now.
fn signature_for(author: &CommitAuthor) -> Result<gix::actor::Signature> {
	let time = match &author.date {
		Some(date) => {
			gix::date::parse(date, None).map_err(|err| Error::backend("git commit", err))?
		},
		None => gix::date::Time::now_local_or_utc(),
	};
	Ok(gix::actor::Signature {
		name: author.name.clone().into(),
		email: author.email.clone().into(),
		time,
	})
}

fn resolve_commit(repo: &gix::Repository, spec: &str) -> Result<gix::hash::ObjectId> {
	let id = repo
		.rev_parse_single(spec)
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
	let object = id
		.object()
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
	object
		.peel_to_commit()
		.map(|commit| commit.id)
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })
}

/// An object id the git CLI printed.
fn parse_object_id(hex: &str, op: &'static str) -> Result<gix::hash::ObjectId> {
	gix::hash::ObjectId::from_hex(hex.trim().as_bytes()).map_err(|err| Error::backend(op, err))
}

fn resolve_tree(repo: &gix::Repository, spec: &str) -> Result<gix::hash::ObjectId> {
	let id = repo
		.rev_parse_single(spec)
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
	let object = id
		.object()
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
	object
		.peel_to_tree()
		.map(|tree| tree.id)
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })
}

/// Match skipped files and sparse-directory prefixes from the shared index
/// against the tree index.
fn mark_skipped_like(index: &mut gix::index::State, shared: &gix::index::State) {
	use gix::index::entry::{Flags, Mode};

	let mut files = HashSet::new();
	let mut dirs = Vec::new();
	for entry in shared
		.entries()
		.iter()
		.filter(|entry| entry.flags.contains(Flags::SKIP_WORKTREE))
	{
		let path = entry.path(shared);
		if entry.mode == Mode::DIR {
			// Sparse-directory paths end in `/`, keeping prefix matching on
			// component boundaries.
			debug_assert!(path.ends_with(b"/"));
			dirs.push(path);
		} else {
			files.insert(path);
		}
	}
	if files.is_empty() && dirs.is_empty() {
		return;
	}
	// Sparse directories are maximal excluded subtrees, so they are sorted and
	// never nested: only the last dir <= path can contain `path`.
	for (entry, path) in index.entries_mut_with_paths() {
		let enclosing = dirs
			.partition_point(|dir| *dir <= path)
			.checked_sub(1)
			.map(|i| dirs[i]);
		if files.contains(path) || enclosing.is_some_and(|dir| path.starts_with(dir)) {
			entry.flags.insert(Flags::EXTENDED | Flags::SKIP_WORKTREE);
		}
	}
}

pub(super) fn commit_tree(
	repo: &gix::Repository,
	id: &gix::hash::ObjectId,
) -> Result<gix::hash::ObjectId> {
	let commit = repo
		.find_commit(*id)
		.map_err(|e| Error::backend("git commit", e))?;
	commit
		.tree_id()
		.map(|id| id.detach())
		.map_err(|e| Error::backend("git commit", e))
}

fn head_tree(repo: &gix::Repository) -> Result<Option<gix::hash::ObjectId>> {
	match repo
		.head()
		.map_err(|e| Error::backend("git reset", e))?
		.try_peel_to_id()
		.map_err(|e| Error::backend("git reset", e))?
	{
		Some(id) => Ok(Some(
			id.object()
				.map_err(|e| Error::backend("git reset", e))?
				.peel_to_commit()
				.map_err(|e| Error::backend("git reset", e))?
				.tree_id()
				.map_err(|e| Error::backend("git reset", e))?
				.detach(),
		)),
		None => Ok(None),
	}
}

fn index_for_tree(
	repo: &gix::Repository,
	tree: Option<&gix::hash::ObjectId>,
) -> Result<gix::index::File> {
	match tree {
		Some(tree) => repo
			.index_from_tree(tree)
			.map_err(|e| Error::backend("git index", e)),
		None => Ok(gix::index::File::from_state(
			gix::index::State::new(repo.object_hash()),
			repo.index_path(),
		)),
	}
}

fn collect_stage_paths(
	repo: &GitRepo,
	requested: &BTreeSet<String>,
	all: bool,
) -> Result<BTreeSet<String>> {
	let untracked = if all || requested.contains("") {
		repo.ls_files(true, true)?
	} else {
		repo.ls_files_at_paths(true, true, requested)?
	};
	Ok(untracked.into_iter().collect())
}

fn normalize_stage_path(path: &str) -> String {
	let normalized = path.replace('\\', "/");
	let mut relative = normalized.as_str();
	while let Some(stripped) = relative.strip_prefix("./") {
		relative = stripped;
	}
	if relative == "." {
		String::new()
	} else {
		relative.trim_end_matches('/').to_owned()
	}
}

fn stage_path_matches(path: &str, wanted: &str) -> bool {
	wanted.is_empty() || path_matches(path, wanted)
}

fn remap_composed_index_paths(
	root: &Path,
	index: &gix::index::File,
	selected: BTreeSet<String>,
) -> BTreeSet<String> {
	let mut exact = BTreeSet::new();
	let mut by_composed = BTreeMap::new();
	let mut dir_by_composed: BTreeMap<String, String> = BTreeMap::new();
	for entry in index.entries() {
		let Ok(name) = entry.path(index).to_str() else {
			continue;
		};
		exact.insert(name.to_owned());
		by_composed
			.entry(precomposed(name).into_owned())
			.or_insert_with(|| name.to_owned());
		let mut start = 0;
		while let Some(slash) = name[start..].find('/') {
			let dir = &name[..start + slash];
			if !dir.is_empty() {
				dir_by_composed
					.entry(precomposed(dir).into_owned())
					.or_insert_with(|| dir.to_owned());
			}
			start += slash + 1;
		}
	}
	selected
		.into_iter()
		.map(|path| {
			if exact.contains(&path) {
				return path;
			}
			if let Some(alias) = by_composed.get(precomposed(&path).as_ref())
				&& alias != &path
			{
				let Ok(meta) = fs::symlink_metadata(root.join(&path)) else {
					return path;
				};
				let Ok(imeta) = fs::symlink_metadata(root.join(alias)) else {
					return path;
				};
				if same_worktree_file(&meta, &imeta) {
					return alias.clone();
				}
			}
			let composed = precomposed(&path);
			if let Some(alias_dir) = dir_by_composed.get(composed.as_ref())
				&& alias_dir != &path
			{
				let Ok(meta) = fs::symlink_metadata(root.join(&path)) else {
					return path;
				};
				let Ok(imeta) = fs::symlink_metadata(root.join(alias_dir)) else {
					return path;
				};
				if same_worktree_file(&meta, &imeta) {
					return alias_dir.clone();
				}
			}
			path
		})
		.collect()
}

fn precompose_unicode_enabled(repo: &gix::Repository) -> bool {
	repo
		.config_snapshot()
		.boolean("core.precomposeUnicode")
		.unwrap_or(false)
}

fn precomposed(path: &str) -> std::borrow::Cow<'_, str> {
	gix_utils::str::precompose(std::borrow::Cow::Borrowed(path))
}

#[cfg(unix)]
fn same_worktree_file(left: &fs::Metadata, right: &fs::Metadata) -> bool {
	use std::os::unix::fs::MetadataExt;
	left.dev() == right.dev() && left.ino() == right.ino()
}

#[cfg(not(unix))]
#[allow(clippy::missing_const_for_fn, reason = "matches non-const unix signature")]
fn same_worktree_file(_: &fs::Metadata, _: &fs::Metadata) -> bool {
	false
}

/// The new index entry for a staged path.
struct StagedEntry {
	path: BString,
	stat: gix::index::entry::Stat,
	id:   gix::ObjectId,
	mode: gix::index::entry::Mode,
}

/// What staging a path does to its index entries.
enum Staged {
	/// Replace them with this entry.
	Entry(StagedEntry),
	/// Drop them: the path vanished or is untrackable (socket), as `git add`
	/// would.
	Removed,
	/// Leave them: a plain directory.
	Kept,
}

/// Write the filtered worktree content at `path` into the object database.
fn stage_one(
	root: &Path,
	filter: &mut gix::filter::Pipeline<'_>,
	filter_index: &gix::index::State,
	path: &str,
	staging_started: u64,
) -> Result<Staged> {
	use gix::objs::tree::EntryKind;
	let rela_path = path.as_bytes().as_bstr();
	// Stat before reading, as `git add` does, so the entry keeps a valid stat
	// cache: a write landing after the stat changes the file's stat and later
	// status calls re-hash it. A file last changed in the second staging
	// began could change again within that second and keep its stat, so its
	// stat is not recorded and the next status compares contents instead.
	let stat = gix::index::fs::Metadata::from_path_no_follow(&root.join(path))
		.ok()
		.and_then(|metadata| gix::index::entry::Stat::from_fs(&metadata).ok())
		.filter(|stat| u64::from(stat.mtime.secs) < staging_started)
		.unwrap_or_default();
	let Some((id, kind, _)) = filter
		.worktree_file_to_object(rela_path, filter_index)
		.map_err(|err| Error::backend("git add", err))?
	else {
		return Ok(Staged::Removed);
	};
	let mode = match kind {
		EntryKind::Blob => gix::index::entry::Mode::FILE,
		EntryKind::BlobExecutable => gix::index::entry::Mode::FILE_EXECUTABLE,
		EntryKind::Link => gix::index::entry::Mode::SYMLINK,
		EntryKind::Commit => gix::index::entry::Mode::COMMIT,
		EntryKind::Tree => return Ok(Staged::Kept),
	};
	Ok(Staged::Entry(StagedEntry { path: rela_path.to_owned(), stat, id, mode }))
}

fn copy_index_paths(dest: &mut gix::index::File, source: &gix::index::File, files: &[String]) {
	let all = files.is_empty();
	dest.remove_entries(|_, path, _| {
		all || files
			.iter()
			.any(|wanted| path_matches(&path.to_str_lossy(), wanted))
	});
	for entry in source.entries() {
		let path = entry.path(source);
		if all
			|| files
				.iter()
				.any(|wanted| path_matches(&path.to_str_lossy(), wanted))
		{
			dest.dangerously_push_entry(entry.stat, entry.id, entry.flags, entry.mode, path);
		}
	}
	dest.sort_entries();
}

#[derive(Default)]
struct TreeNode {
	files: Vec<(BString, gix::index::entry::Mode, gix::hash::ObjectId)>,
	dirs:  BTreeMap<BString, Self>,
}

/// Refuse to serialize `index` while any entry is still at a conflict stage.
/// A tree can store only stage 0; dropping stages 1-3 deletes that path.
pub(super) fn reject_unmerged_index(index: &gix::index::File, context: &'static str) -> Result<()> {
	let mut paths = BTreeSet::new();
	for entry in index.entries() {
		if entry.stage() != gix::index::entry::Stage::Unconflicted {
			paths.insert(entry.path(index).to_str_lossy().into_owned());
		}
	}
	if paths.is_empty() {
		return Ok(());
	}
	Err(Error::backend(
		context,
		format!(
			"the index has unmerged entries: {}",
			paths.into_iter().collect::<Vec<_>>().join(", ")
		),
	))
}

fn write_index_tree(
	repo: &gix::Repository,
	index: &gix::index::File,
) -> Result<gix::hash::ObjectId> {
	// Filtering to stage 0 would omit a path that exists only as conflict
	// stages and delete it from the tree. `git write-tree` refuses instead.
	reject_unmerged_index(index, "git write-tree")?;
	let mut root = TreeNode::default();
	for entry in index
		.entries()
		.iter()
		.filter(|e| e.stage() == gix::index::entry::Stage::Unconflicted)
	{
		let path = entry.path(index).as_bytes();
		if entry.mode == gix::index::entry::Mode::DIR {
			// A sparse-directory entry already carries the collapsed subtree
			// object for its path (which ends in `/`). Insert that tree id as a
			// single directory entry instead of expanding every out-of-cone
			// leaf: expanding re-serializes the whole excluded tree on every
			// commit and splits the path into an empty trailing filename.
			let collapsed = path.strip_suffix(b"/").unwrap_or(path);
			insert_tree_entry(&mut root, collapsed, entry.mode, entry.id);
		} else {
			insert_tree_entry(&mut root, path, entry.mode, entry.id);
		}
	}
	write_tree_node(repo, root)
}

fn insert_tree_entry(
	root: &mut TreeNode,
	path: &[u8],
	mode: gix::index::entry::Mode,
	id: gix::hash::ObjectId,
) {
	let parts: Vec<&[u8]> = path.split(|b| *b == b'/').collect();
	let mut node = root;
	for part in &parts[..parts.len().saturating_sub(1)] {
		node = node.dirs.entry(BString::from(*part)).or_default();
	}
	if let Some(name) = parts.last() {
		node.files.push((BString::from(*name), mode, id));
	}
}

fn write_tree_node(repo: &gix::Repository, node: TreeNode) -> Result<gix::hash::ObjectId> {
	let mut entries = Vec::with_capacity(node.files.len() + node.dirs.len());
	for (name, mode, oid) in node.files {
		let mode = gix::objs::tree::EntryMode::try_from(mode.bits())
			.map_err(|m| Error::backend("git write-tree", format!("invalid mode {m:o}")))?;
		entries.push(gix::objs::tree::Entry { mode, filename: name, oid });
	}
	for (name, child) in node.dirs {
		entries.push(gix::objs::tree::Entry {
			mode:     gix::objs::tree::EntryKind::Tree.into(),
			filename: name,
			oid:      write_tree_node(repo, child)?,
		});
	}
	entries.sort();
	repo
		.write_object(&gix::objs::Tree { entries })
		.map(|id| id.detach())
		.map_err(|e| Error::backend("git write-tree", e))
}

fn resolve_checkout_target(
	repo: &gix::Repository,
	rev: &str,
) -> Result<(gix::hash::ObjectId, Option<String>)> {
	let branch = if rev.starts_with("refs/heads/") {
		Some(rev.to_owned())
	} else {
		let full = format!("refs/heads/{rev}");
		repo
			.try_find_reference(&full)
			.map_err(|e| Error::backend("git checkout", e))?
			.map(|_| full)
	};
	Ok((resolve_commit(repo, branch.as_deref().unwrap_or(rev))?, branch))
}

fn checkout_tree(
	owner: &GitRepo,
	repo: &gix::Repository,
	commit: gix::hash::ObjectId,
	overwrite: bool,
) -> Result<()> {
	let tree = commit_tree(repo, &commit)?;
	let mut target = repo
		.index_from_tree(&tree)
		.map_err(|e| Error::backend("git checkout", e))?;
	let current = load_index_or_head(repo, "git checkout")?;
	let conflicts = checkout_conflicts(owner.root(), repo, &current, &target)?;
	if !overwrite && !conflicts.is_empty() {
		return Err(Error::Conflict { paths: conflicts });
	}
	let mut collisions = Vec::new();
	for entry in target.entries() {
		let path = entry.path(&target).to_str_lossy().into_owned();
		if current.entry_by_path(path.as_bytes().as_bstr()).is_none()
			&& fs::symlink_metadata(owner.root().join(&path)).is_ok()
		{
			collisions.push(path);
		}
	}
	if !collisions.is_empty() {
		return Err(Error::Conflict { paths: collisions });
	}
	let target_paths: BTreeSet<String> = target
		.entries()
		.iter()
		.map(|e| e.path(&target).to_str_lossy().into_owned())
		.collect();
	for entry in current.entries() {
		let path = entry.path(&current).to_str_lossy();
		if !target_paths.contains(path.as_ref())
			&& let Some(full) = worktree_leaf(owner.root(), &path)?
			&& fs::symlink_metadata(&full).is_ok()
		{
			fs::remove_file(full)?;
		}
	}
	let mut opts = repo
		.checkout_options(gix::worktree::stack::state::attributes::Source::IdMapping)
		.map_err(|e| Error::backend("git checkout", e))?;
	opts.overwrite_existing = true;
	let progress = gix::progress::Discard;
	let interrupt = std::sync::atomic::AtomicBool::new(false);
	gix::worktree::state::checkout(
		&mut target,
		owner.root(),
		repo
			.objects
			.clone()
			.into_arc()
			.map_err(|e| Error::backend("git checkout", e))?,
		&progress,
		&progress,
		&interrupt,
		opts,
	)
	.map_err(|e| Error::backend("git checkout", with_causes(&e)))?;
	target
		.write(INDEX_WRITE)
		.map_err(|e| Error::backend("git checkout", e))
}

fn checkout_conflicts(
	root: &Path,
	repo: &gix::Repository,
	current: &gix::index::File,
	target: &gix::index::File,
) -> Result<Vec<String>> {
	let mut conflicts = Vec::new();
	let mut filter = WorktreeFilter::staging(repo, "git checkout")?;
	for entry in current.entries() {
		let path = entry.path(current).to_str_lossy().into_owned();
		let target_entry = target.entry_by_path(path.as_bytes().as_bstr());
		if target_entry.is_some_and(|e| e.id == entry.id && e.mode == entry.mode) {
			continue;
		}
		if worktree_id(repo, &mut filter, root, &path, entry.mode)? != Some(entry.id) {
			conflicts.push(path);
		}
	}
	conflicts.sort();
	conflicts.dedup();
	Ok(conflicts)
}

/// Blob id the worktree entry at repo-relative `path` would be staged as —
/// regular files pass through the clean filters, so a CRLF checkout under
/// `core.autocrlf` matches its LF blob — or `None` when it is missing.
fn worktree_id(
	repo: &gix::Repository,
	filter: &mut WorktreeFilter<'_>,
	root: &Path,
	path: &str,
	mode: gix::index::entry::Mode,
) -> Result<Option<gix::hash::ObjectId>> {
	let absolute = root.join(path);
	if !absolute.exists() && fs::symlink_metadata(&absolute).is_err() {
		return Ok(None);
	}
	let data = if mode == gix::index::entry::Mode::SYMLINK {
		fs::read_link(&absolute)?
			.to_string_lossy()
			.into_owned()
			.into_bytes()
	} else {
		filter.worktree_to_git(path, fs::read(&absolute)?)?
	};
	Ok(Some(
		gix::objs::compute_hash(repo.object_hash(), gix::objs::Kind::Blob, &data)
			.map_err(|e| Error::backend("git checkout", e))?,
	))
}

fn write_head(path: &Path, symbolic: Option<&str>, id: gix::hash::ObjectId) -> Result<()> {
	let content = match symbolic {
		Some(name) => format!("ref: {name}\n"),
		None => format!("{}\n", id.to_hex()),
	};
	replace_git_file(path, content.as_bytes())?;
	Ok(())
}

/// `HEAD`'s content, empty when missing. Sandboxed code can plant a link or
/// FIFO there; anything but a small regular file fails.
fn read_head(path: &Path) -> Result<String> {
	match read_git_file(path, HEAD_LIMIT, false) {
		Ok(bytes) => Ok(String::from_utf8_lossy_owned(bytes)),
		Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(String::new()),
		Err(err) => Err(Error::backend("git reset read HEAD", err)),
	}
}

/// Point `HEAD`, whose content [`read_head`] returned, at `id`: move the
/// branch it names, or rewrite a detached `HEAD`.
fn update_current_head(
	repo: &gix::Repository,
	path: &Path,
	content: &str,
	id: gix::hash::ObjectId,
) -> Result<()> {
	if let Some(name) = content.trim().strip_prefix("ref: ") {
		update_reference(
			repo,
			"git reset",
			name,
			id,
			gix::refs::transaction::PreviousValue::Any,
			"reset: moving to target",
			false,
		)?;
	} else {
		write_head(path, None, id)?;
	}
	Ok(())
}

fn restore_index_paths(
	root: &Path,
	repo: &gix::Repository,
	index: &gix::index::File,
	files: &[String],
) -> Result<()> {
	let mut filter = WorktreeFilter::staging(repo, "git restore")?;
	for entry in index.entries() {
		let path = entry.path(index).to_str_lossy();
		if files.is_empty() || files.iter().any(|wanted| path_matches(&path, wanted)) {
			let object = repo
				.find_object(entry.id)
				.map_err(|e| Error::backend("git restore", e))?;
			let mut blob = object
				.try_into_blob()
				.map_err(|e| Error::backend("git restore", e))?;
			write_worktree_blob(root, &mut filter, &path, entry.mode, blob.take_data())?;
		}
	}
	Ok(())
}

fn path_matches(path: &str, wanted: &str) -> bool {
	let wanted = wanted.trim_end_matches('/');
	path == wanted
		|| path
			.strip_prefix(wanted)
			.is_some_and(|r| r.starts_with('/'))
}

fn set_config_file(path: &Path, key: &str, value: &str) -> Result<()> {
	let mut config = if path.exists() {
		gix::config::File::from_path_no_includes(path.to_owned(), gix::config::Source::Local)
			.map_err(|e| Error::backend("git config", e))?
	} else {
		gix::config::File::default()
	};
	config
		.set_raw_value(key, value)
		.map_err(|e| Error::backend("git config", e))?;
	let mut bytes = Vec::new();
	config.write_to(&mut bytes)?;
	replace_git_file(path, &bytes)?;
	Ok(())
}

/// Paths whose entry differs between `left` and `right` (blob id or mode), or
/// that exist on only one side.
fn index_diff_paths(left: &gix::index::File, right: &gix::index::File) -> BTreeSet<BString> {
	let mut paths = BTreeSet::new();
	for entry in left.entries() {
		let entry_path = entry.path(left);
		if right
			.entry_by_path(entry_path)
			.is_none_or(|other| other.id != entry.id || other.mode != entry.mode)
		{
			paths.insert(entry_path.to_owned());
		}
	}
	for entry in right.entries() {
		let entry_path = entry.path(right);
		if left.entry_by_path(entry_path).is_none() {
			paths.insert(entry_path.to_owned());
		}
	}
	paths
}

/// Point the stat cache of every index entry outside `dirty` at the file now
/// under `root`, so entries whose content matches the index read as clean.
fn refresh_clean_index_stats(
	index: &mut gix::index::File,
	root: &Path,
	dirty: &BTreeSet<BString>,
) -> Result<()> {
	for (entry, entry_path) in index.entries_mut_with_paths() {
		if dirty.contains(entry_path) {
			continue;
		}
		let Ok(metadata) =
			gix::index::fs::Metadata::from_path_no_follow(&root.join(entry_path.to_path_lossy()))
		else {
			continue;
		};
		entry.stat = gix::index::entry::Stat::from_fs(&metadata)
			.map_err(|err| Error::backend("git worktree add", err))?;
	}
	Ok(())
}

fn collect_clone_reconciliation_paths(
	repo: &gix::Repository,
) -> Result<(BTreeSet<BString>, BTreeSet<BString>)> {
	let platform = status_with_fresh_index(repo, "git worktree add")?
		.untracked_files(gix::status::UntrackedFiles::Files);
	let iter = platform
		.into_iter(std::iter::empty::<gix::bstr::BString>())
		.map_err(|err| Error::backend("git worktree add", err))?;
	let mut dirty_tracked = BTreeSet::new();
	let mut untracked = BTreeSet::new();
	for item in iter {
		let item = item.map_err(|err| Error::backend("git worktree add", err))?;
		let gix::status::Item::IndexWorktree(change) = item else {
			continue;
		};
		use gix::status::index_worktree;
		match change {
			index_worktree::Item::Modification { rela_path, status, .. }
				if !matches!(
					status,
					gix::status::plumbing::index_as_worktree::EntryStatus::NeedsUpdate(_)
				) =>
			{
				dirty_tracked.insert(rela_path);
			},
			index_worktree::Item::DirectoryContents { entry, .. }
				if entry.status == gix::dir::entry::Status::Untracked =>
			{
				untracked.insert(entry.rela_path);
			},
			index_worktree::Item::Rewrite { source, dirwalk_entry, .. } => {
				dirty_tracked.insert(dirwalk_entry.rela_path);
				match source {
					index_worktree::RewriteSource::RewriteFromIndex { source_rela_path, .. } => {
						dirty_tracked.insert(source_rela_path);
					},
					index_worktree::RewriteSource::CopyFromDirectoryEntry {
						source_dirwalk_entry,
						..
					} => {
						untracked.insert(source_dirwalk_entry.rela_path);
					},
				}
			},
			_ => {},
		}
	}
	Ok((dirty_tracked, untracked))
}

/// `path` with symlinks resolved, for a path that may not exist yet: the
/// nearest existing ancestor is canonicalized and the rest appended.
fn canonical_target(path: &Path) -> Result<PathBuf> {
	let absolute = std::path::absolute(path)?;
	let mut existing = absolute.as_path();
	let mut rest = Vec::new();
	loop {
		match fs::canonicalize(existing) {
			Ok(canonical) => {
				return Ok(rest
					.iter()
					.rev()
					.fold(canonical, |acc, part| acc.join(part)));
			},
			Err(err) if err.kind() == io::ErrorKind::NotFound => {
				let (Some(parent), Some(name)) = (existing.parent(), existing.file_name()) else {
					return Err(err.into());
				};
				rest.push(name.to_os_string());
				existing = parent;
			},
			Err(err) => return Err(err.into()),
		}
	}
}

/// Clone `source` into `target`, leaving out each path in `holes` (relative
/// to `source`) and, at the top level, `.git`. A hole's ancestors are cloned
/// level by level so their other entries still come along.
fn clone_tree_with_holes(
	backend: &dyn omp_iso::IsolationBackend,
	source: &Path,
	target: &Path,
	holes: &[PathBuf],
	top: bool,
) -> omp_iso::IsoResult<()> {
	let mut skip: Vec<&OsStr> = Vec::new();
	if top {
		skip.push(OsStr::new(".git"));
	}
	let mut nested: BTreeMap<&OsStr, Vec<PathBuf>> = BTreeMap::new();
	let mut whole: HashSet<&OsStr> = HashSet::new();
	for hole in holes {
		let mut components = hole.components();
		let Some(std::path::Component::Normal(first)) = components.next() else {
			continue;
		};
		if !skip.contains(&first) {
			skip.push(first);
		}
		let rest = components.as_path();
		if rest.as_os_str().is_empty() {
			whole.insert(first);
		} else {
			nested.entry(first).or_default().push(rest.to_path_buf());
		}
	}
	backend.clone_tree(source, target, &skip)?;
	for (name, rest) in nested {
		let src = source.join(name);
		if whole.contains(name) || !fs::symlink_metadata(&src).is_ok_and(|meta| meta.is_dir()) {
			continue;
		}
		clone_tree_with_holes(backend, &src, &target.join(name), &rest, false)?;
	}
	Ok(())
}

/// Whether `name` is a dotenv file (`.env`, `.env.local`, …).
fn is_dotenv(name: &OsStr) -> bool {
	name
		.to_str()
		.is_some_and(|name| name == ".env" || name.starts_with(".env."))
}

/// Drop source-bound environments and untracked dotenv secrets from a fresh
/// clone, never following symlinks or walking Git metadata. `index` is the
/// source index the clone carries; a dotenv file it tracks stays. Return the
/// removed directory paths so target-tracked entries can be checked out even
/// when both indexes agree.
fn prune_nonrelocatable_clone_dirs(
	root: &Path,
	index: &gix::index::File,
) -> Result<BTreeSet<PathBuf>> {
	let mut excluded = BTreeSet::new();
	let mut pending = vec![root.to_path_buf()];
	while let Some(dir) = pending.pop() {
		let marked = dir.join("pyvenv.cfg").is_file() || dir.join("CMakeCache.txt").is_file();
		if marked && dir != root {
			force_remove(root, &dir)?;
			excluded.insert(
				dir.strip_prefix(root)
					.expect("cloned directory is under root")
					.to_path_buf(),
			);
			continue;
		}
		for entry in fs::read_dir(&dir)? {
			let entry = entry?;
			if entry.file_name() == ".git" {
				continue;
			}
			let file_type = entry.file_type()?;
			if marked {
				force_remove(root, &entry.path())?;
			} else if file_type.is_dir() {
				pending.push(entry.path());
			} else if is_dotenv(&entry.file_name()) {
				let path = entry.path();
				let relative = path.strip_prefix(root).expect("cloned entry is under root");
				let tracked = gix::path::into_bstr(relative).is_ok_and(|key| {
					index
						.entry_by_path(&gix::path::to_unix_separators_on_windows(key))
						.is_some()
				});
				if !tracked {
					force_remove(root, &path)?;
				}
			}
		}
		if marked {
			excluded.insert(PathBuf::new());
		}
	}
	Ok(excluded)
}

/// Carry one live source path without following symlinks, including a
/// deletion. Used both by ordinary-checkout seeding and by tracked files
/// restored after clone exclusions.
fn copy_worktree_path(source: &Path, target: &Path, relative: &gix::bstr::BStr) -> Result<()> {
	let relative = relative.to_path_lossy();
	let src = source.join(&relative);
	let dst = target.join(&relative);
	match fs::symlink_metadata(&src) {
		Ok(meta) if meta.file_type().is_symlink() => {
			remove_existing(&dst)?;
			if let Some(parent) = dst.parent() {
				fs::create_dir_all(parent)?;
			}
			copy_symlink(&src, &dst)?;
		},
		Ok(meta) if meta.is_file() => {
			remove_existing(&dst)?;
			if let Some(parent) = dst.parent() {
				fs::create_dir_all(parent)?;
			}
			fs::copy(&src, &dst)?;
		},
		Ok(_) => {},
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
			remove_existing(&dst)?;
			prune_empty_parents(target, dst.parent(), &BTreeSet::new())?;
		},
		Err(err) => return Err(err.into()),
	}
	Ok(())
}

fn git_metadata_path(path: &Path) -> Cow<'_, str> {
	let display = path.to_string_lossy();
	if cfg!(windows) {
		Cow::Owned(display.replace('\\', "/"))
	} else {
		display
	}
}

/// `err` followed by its causes: gix's checkout errors name the operation but
/// keep the OS error in their source.
fn with_causes(err: &dyn std::error::Error) -> String {
	let mut message = err.to_string();
	let mut cause = err.source();
	while let Some(err) = cause {
		message.push_str(": ");
		message.push_str(&err.to_string());
		cause = err.source();
	}
	message
}

fn register_worktree(path: &Path, common: &Path, head: &str) -> Result<PathBuf> {
	fs::create_dir_all(path)?;
	let worktrees = worktrees_dir(common)?;
	let name = worktree_admin_name(common, path);
	let admin = create_admin_dir(common, &worktrees, &name)?;
	replace_git_file(
		&path.join(".git"),
		format!("gitdir: {}\n", git_metadata_path(&admin)).as_bytes(),
	)?;
	replace_git_file(
		&admin.join("gitdir"),
		format!("{}\n", git_metadata_path(&path.join(".git"))).as_bytes(),
	)?;
	replace_git_file(&admin.join("commondir"), b"../..\n")?;
	replace_git_file(&admin.join("HEAD"), format!("{head}\n").as_bytes())?;
	Ok(admin)
}

/// `common/worktrees`, created when missing. Sandboxed code can plant it as a
/// link that would carry the admin files out of the repository, so anything
/// but a real directory fails.
fn worktrees_dir(common: &Path) -> Result<PathBuf> {
	if let Some(worktrees) = existing_worktrees_dir(common, "git worktree add")? {
		return Ok(worktrees);
	}
	let worktrees = common.join("worktrees");
	fs::create_dir(&worktrees)?;
	Ok(worktrees)
}

/// `common/worktrees` when it exists, `None` when it does not. Fails unless it
/// is a real directory resolving to `common/worktrees`: sandboxed code can
/// plant a link there, and anything written or deleted below it would then
/// land outside the repository.
fn existing_worktrees_dir(common: &Path, op: &'static str) -> Result<Option<PathBuf>> {
	let worktrees = common.join("worktrees");
	match fs::symlink_metadata(&worktrees) {
		Ok(meta) if meta.is_dir() => {},
		Ok(_) => {
			return Err(Error::backend(op, format!("{} is not a directory", worktrees.display())));
		},
		Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
		Err(err) => return Err(err.into()),
	}
	if fs::canonicalize(&worktrees)? != fs::canonicalize(common)?.join("worktrees") {
		return Err(Error::backend(
			op,
			format!("{} resolves outside {}", worktrees.display(), common.display()),
		));
	}
	Ok(Some(worktrees))
}

/// The admin directory `admin` as `common/worktrees/<name>`, after checking
/// [`existing_worktrees_dir`], that `admin`'s parent resolves to it, and that
/// the entry is a real directory. A planted link in either place fails
/// instead of letting a recursive delete reach host files.
fn admin_dir(common: &Path, admin: &Path, op: &'static str) -> Result<PathBuf> {
	let refuse = || {
		Error::backend(
			op,
			format!("{} is not a worktree admin directory of {}", admin.display(), common.display()),
		)
	};
	let worktrees = existing_worktrees_dir(common, op)?.ok_or_else(refuse)?;
	let (Some(parent), Some(name)) = (admin.parent(), admin.file_name()) else {
		return Err(refuse());
	};
	if fs::canonicalize(parent)? != fs::canonicalize(common)?.join("worktrees") {
		return Err(refuse());
	}
	let admin = worktrees.join(name);
	if !fs::symlink_metadata(&admin)?.is_dir() {
		return Err(refuse());
	}
	Ok(admin)
}

/// Recursively delete the admin directory `admin` once [`admin_dir`] accepts
/// it.
fn remove_admin_dir(common: &Path, admin: &Path, op: &'static str) -> Result<()> {
	fs::remove_dir_all(admin_dir(common, admin, op)?)?;
	Ok(())
}

/// Remove the link at `path` itself. Windows deletes a directory link or
/// junction with `remove_dir`, which never touches the target and fails on a
/// non-empty real directory.
fn remove_link(path: &Path) -> Result<()> {
	match fs::remove_file(path) {
		Err(_) if cfg!(windows) => fs::remove_dir(path)?,
		result => result?,
	}
	Ok(())
}

/// Create the admin directory `name` under `worktrees`. `create_dir` fails on
/// any entry already there, a dangling link included, and the result must
/// resolve to `common/worktrees/<name>`, so a `worktrees` swapped for a link
/// after [`worktrees_dir`] checked it fails instead of receiving the files.
fn create_admin_dir(common: &Path, worktrees: &Path, name: &str) -> Result<PathBuf> {
	let admin = worktrees.join(name);
	fs::create_dir(&admin)?;
	let expected = fs::canonicalize(common)?.join("worktrees").join(name);
	if fs::canonicalize(&admin)? != expected {
		return Err(Error::backend(
			"git worktree add",
			format!("{} resolves outside {}", admin.display(), common.display()),
		));
	}
	Ok(admin)
}

/// Give the owner access to each directory from `root` down to the parent
/// of `path`, without following symlinks; `open` caches directories already
/// handled. Returns false, without touching anything further, at the first
/// ancestor that is missing or not a real directory.
fn unlock_parents(root: &Path, path: &Path, open: &mut HashSet<PathBuf>) -> Result<bool> {
	let pending: Vec<_> = path
		.ancestors()
		.skip(1)
		.take_while(|dir| dir.starts_with(root) && !open.contains(*dir))
		.collect();
	for dir in pending.into_iter().rev() {
		if !unlock_dir(dir)? {
			return Ok(false);
		}
		open.insert(dir.to_path_buf());
	}
	Ok(true)
}

/// [`remove_existing`] inside the disposable clone at `root`. The clone
/// copies the source's permission bits, so a refused removal is retried once
/// after giving the owner access to the directories leading to and inside
/// `path`.
fn force_remove(root: &Path, path: &Path) -> Result<()> {
	let err = match remove_existing(path) {
		Err(Error::Io(err)) if err.kind() == std::io::ErrorKind::PermissionDenied => err,
		result => return result,
	};
	if !unlock_parents(root, path, &mut HashSet::new())? {
		return Err(err.into());
	}
	unlock_tree(path)?;
	remove_existing(path)
}

/// [`unlock_dir`] `dir` and every directory below it, never entering symlinks.
fn unlock_tree(dir: &Path) -> Result<()> {
	if unlock_dir(dir)? {
		for entry in fs::read_dir(dir)? {
			let entry = entry?;
			if entry.file_type()?.is_dir() {
				unlock_tree(&entry.path())?;
			}
		}
	}
	Ok(())
}

/// Add owner read, write and search permission to the directory at `path`,
/// without following symlinks; off Unix, directory permission bits do not
/// restrict removal. Returns whether `path` is a directory.
fn unlock_dir(path: &Path) -> Result<bool> {
	match fs::symlink_metadata(path) {
		Ok(meta) if meta.is_dir() => {
			#[cfg(unix)]
			{
				use std::os::unix::fs::PermissionsExt;
				let mode = meta.permissions().mode();
				if mode & 0o700 != 0o700 {
					fs::set_permissions(path, fs::Permissions::from_mode(mode | 0o700))?;
				}
			}
			Ok(true)
		},
		Ok(_) => Ok(false),
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
		Err(err) => Err(err.into()),
	}
}

fn cleanup_worktree_add(path: &Path, common: &Path) {
	let admin = registered_admin(&path.join(".git")).ok().flatten();
	// Rooted at `path` itself, so only the failed worktree is unlocked.
	let _ = force_remove(path, path);
	if let Some(admin) = admin {
		let _ = remove_admin_dir(common, &admin, "git worktree add");
	}
}

/// Remove a file, symlink, or directory tree at `path`; missing is fine.
fn remove_existing(path: &Path) -> Result<()> {
	match fs::symlink_metadata(path) {
		Ok(meta) if meta.is_dir() => fs::remove_dir_all(path)?,
		Ok(_) => fs::remove_file(path)?,
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => {},
		Err(err) => return Err(err.into()),
	}
	Ok(())
}

/// Recreate the symlink at `src` as `dst` (a plain file holding the link
/// target on platforms without symlinks, matching git's `core.symlinks=false`).
fn copy_symlink(src: &Path, dst: &Path) -> Result<()> {
	let target = fs::read_link(src)?;
	#[cfg(unix)]
	std::os::unix::fs::symlink(&target, dst)?;
	#[cfg(not(unix))]
	fs::write(dst, target.to_string_lossy().as_bytes())?;
	Ok(())
}

/// Remove now-empty ancestors of a deleted entry, walking up from `parent`
/// and stopping at `root`, the first non-empty directory, or — when `scope`
/// is non-empty — the first directory outside every scoped pathspec.
fn prune_empty_parents(
	root: &Path,
	mut parent: Option<&Path>,
	scope: &BTreeSet<String>,
) -> Result<()> {
	while let Some(dir) = parent {
		if dir == root {
			break;
		}
		if !scope.is_empty() {
			let Ok(rel) = dir.strip_prefix(root) else {
				break;
			};
			let rel = rel.to_string_lossy().replace('\\', "/");
			let in_scope = scope.iter().any(|p| {
				*p == rel
					|| rel
						.strip_prefix(p.as_str())
						.is_some_and(|r| r.starts_with('/'))
			});
			if !in_scope {
				break;
			}
		}
		match fs::remove_dir(dir) {
			Ok(()) => parent = dir.parent(),
			Err(err)
				if matches!(
					err.kind(),
					std::io::ErrorKind::NotFound | std::io::ErrorKind::DirectoryNotEmpty
				) =>
			{
				break;
			},
			Err(err) => return Err(err.into()),
		}
	}
	Ok(())
}

fn worktree_admin_name(common: &Path, path: &Path) -> String {
	let base = path
		.file_name()
		.and_then(|s| s.to_str())
		.filter(|s| !s.is_empty())
		.unwrap_or("worktree");
	let mut name = base.to_owned();
	let mut n = 1;
	// No-follow probe: a dangling link counts as taken.
	while fs::symlink_metadata(common.join("worktrees").join(&name)).is_ok() {
		name = format!("{base}{n}");
		n += 1;
	}
	name
}

impl GitRepo {
	/// Whether a worktree of the repository has `full_ref` checked out. A bare
	/// repository's own `HEAD` checks nothing out, as git's `is_shared_symref`
	/// skips a bare main worktree. A `HEAD` that is not a small regular file
	/// (sandboxed code can plant links and FIFOs there) checks out nothing.
	fn branch_is_checked_out(&self, full_ref: &str) -> Result<bool> {
		let common = &self.info().common_dir;
		let expected = format!("ref: {full_ref}");
		let points_at = |head: &Path| {
			read_git_file(head, HEAD_LIMIT, false)
				.is_ok_and(|bytes| bytes.trim_ascii() == expected.as_bytes())
		};
		if points_at(&common.join("HEAD")) && !self.is_common_repo_bare()? {
			return Ok(true);
		}
		let Ok(entries) = fs::read_dir(common.join("worktrees")) else {
			return Ok(false);
		};
		Ok(entries
			.filter_map(std::result::Result::ok)
			.any(|entry| points_at(&entry.path().join("HEAD"))))
	}
}

fn tracked_worktree_dirty(repo: &GitRepo) -> Result<bool> {
	let gix = repo.gix()?;
	let index = load_index_or_head(&gix, "git worktree remove")?;
	let mut filter = WorktreeFilter::staging(&gix, "git worktree remove")?;
	for entry in index.entries() {
		let path = entry.path(&index).to_str_lossy();
		if worktree_id(&gix, &mut filter, repo.root(), &path, entry.mode)? != Some(entry.id) {
			return Ok(true);
		}
	}
	Ok(false)
}

fn snapshot_refs(repo: &gix::Repository) -> Result<Vec<(String, gix::hash::ObjectId)>> {
	let platform = repo
		.references()
		.map_err(|e| Error::backend("git detach", e))?;
	let iter = platform
		.all()
		.map_err(|e| Error::backend("git detach", e))?;
	let mut out = Vec::new();
	for reference in iter {
		let mut reference = reference.map_err(|e| Error::backend("git detach", e))?;
		let name = reference.name().as_bstr().to_str_lossy().into_owned();
		if let Ok(id) = reference.peel_to_id() {
			out.push((name, id.detach()));
		}
	}
	Ok(out)
}

fn copy_named_files(dir: &Path, prefix: &str) -> Result<Vec<(String, Vec<u8>)>> {
	let mut out = Vec::new();
	let Ok(entries) = fs::read_dir(dir) else {
		return Ok(out);
	};
	for entry in entries {
		let entry = entry?;
		let name = entry.file_name().to_string_lossy().into_owned();
		if name.starts_with(prefix) {
			out.push((name, read_git_file(&entry.path(), u64::MAX, false)?));
		}
	}
	Ok(out)
}

fn registered_admin(git_entry: &Path) -> Result<Option<PathBuf>> {
	let text = String::from_utf8_lossy_owned(read_git_file(git_entry, HEAD_LIMIT, false)?);
	let Some(raw) = text.trim().strip_prefix("gitdir:") else {
		return Ok(None);
	};
	let admin = normalize_path(
		&git_entry
			.parent()
			.unwrap_or_else(|| Path::new("."))
			.join(raw.trim()),
	);
	let back = read_git_file(&admin.join("gitdir"), HEAD_LIMIT, false)
		.map_or_else(|_| String::new(), String::from_utf8_lossy_owned);
	let real_back =
		fs::canonicalize(back.trim()).unwrap_or_else(|_| normalize_path(Path::new(back.trim())));
	let real_entry = fs::canonicalize(git_entry).unwrap_or_else(|_| normalize_path(git_entry));
	Ok((real_back == real_entry).then_some(admin))
}

fn write_loose_ref(git_dir: &Path, name: &str, id: gix::hash::ObjectId) -> Result<()> {
	let path = git_dir.join(name);
	if let Some(parent) = path.parent() {
		fs::create_dir_all(parent)?;
	}
	replace_git_file(&path, format!("{}\n", id.to_hex()).as_bytes())?;
	Ok(())
}
#[cfg(test)]
mod tests {
	use std::process::Command;

	use tempfile::TempDir;

	use super::*;
	#[cfg(unix)]
	use crate::types::CommitHookSession;
	use crate::types::{CommitAuthor, HookRunner};

	fn git(dir: &Path, args: &[&str]) -> String {
		let output = Command::new("git")
			.arg("-C")
			.arg(dir)
			.args(args)
			.output()
			.unwrap();
		assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout)
			.unwrap()
			.trim_end()
			.to_owned()
	}

	fn fixture() -> (TempDir, GitRepo) {
		let temp = tempfile::tempdir().unwrap();
		git(temp.path(), &["init", "-q", "-b", "main"]);
		git(temp.path(), &["config", "user.name", "Test"]);
		git(temp.path(), &["config", "user.email", "test@example.com"]);
		// gix reads the developer's `~/.gitconfig`, where a global
		// `core.hooksPath` would redirect hook lookup away from this fixture.
		git(temp.path(), &["config", "core.hooksPath", ".git/hooks"]);
		// Assertions compare exact worktree bytes; Git for Windows' system
		// `core.autocrlf=true` would check them out as CRLF. Tests covering
		// line-ending conversion opt back in explicitly.
		git(temp.path(), &["config", "core.autocrlf", "false"]);
		fs::write(temp.path().join("a"), "one\n").unwrap();
		fs::write(temp.path().join("b"), "two\n").unwrap();
		git(temp.path(), &["add", "."]);
		git(temp.path(), &["commit", "-qm", "base"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		(temp, repo)
	}

	#[test]
	fn mutate_stage_commit_amend_and_empty() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join("a"), "changed\n").unwrap();
		fs::write(temp.path().join("new"), "new\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "M  a\n?? new");
		let first = repo
			.commit_create("change", &CommitOptions {
				author: Some(CommitAuthor {
					name:  "Other".into(),
					email: "other@example.com".into(),
					date:  Some("2020-01-02T03:04:05Z".into()),
				}),
				..Default::default()
			})
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), first);
		assert_eq!(
			git(temp.path(), &["show", "-s", "--format=%an <%ae>", "HEAD"]),
			"Other <other@example.com>"
		);
		assert!(
			repo
				.commit_create("empty", &CommitOptions::default())
				.is_err()
		);
		fs::write(temp.path().join("a"), "amended\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let amended = repo
			.commit_create("amended", &CommitOptions { amend: true, ..Default::default() })
			.unwrap();
		assert_ne!(first, amended);
		assert_eq!(git(temp.path(), &["rev-list", "--count", "HEAD"]), "2");
		repo.stage_files(&[]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "A  new");
		repo.unstage(&[]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "?? new");
	}

	/// Build `<git_dir>/alt-index` from HEAD plus a changed `a`, leaving the
	/// repository's own index untouched.
	fn alternate_index(temp: &TempDir) -> PathBuf {
		let alt = temp.path().join(".git").join("alt-index");
		let alt_str = alt.to_str().unwrap();
		let blob = {
			fs::write(temp.path().join("a.tmp"), "alt\n").unwrap();
			let id = git(temp.path(), &["hash-object", "-w", "a.tmp"]);
			fs::remove_file(temp.path().join("a.tmp")).unwrap();
			id
		};
		let run = |args: &[&str]| {
			let output = Command::new("git")
				.arg("-C")
				.arg(temp.path())
				.args(args)
				.env("GIT_INDEX_FILE", alt_str)
				.output()
				.unwrap();
			assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
		};
		run(&["read-tree", "HEAD"]);
		run(&["update-index", "--cacheinfo", &format!("100644,{blob},a")]);
		alt
	}

	#[test]
	fn commit_from_alternate_index_leaves_real_index_untouched() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join("b"), "staged\n").unwrap();
		git(temp.path(), &["add", "b"]);
		let real_index = temp.path().join(".git").join("index");
		let before = fs::read(&real_index).unwrap();
		let alt = alternate_index(&temp);
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		let id = repo
			.commit_create("alt", &CommitOptions {
				index_path: Some(alt),
				expected_head: Some(head),
				..Default::default()
			})
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), id);
		assert_eq!(git(temp.path(), &["show", "HEAD:a"]), "alt");
		assert_eq!(git(temp.path(), &["show", "HEAD:b"]), "two");
		assert_eq!(fs::read(&real_index).unwrap(), before);
		let missing = repo.commit_create("missing", &CommitOptions {
			index_path: Some(temp.path().join(".git").join("nope")),
			allow_empty: true,
			..Default::default()
		});
		assert!(missing.is_err());
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), id);
	}

	#[test]
	fn commit_expected_head_mismatch_is_head_moved() {
		let (temp, repo) = fixture();
		let base = git(temp.path(), &["rev-parse", "HEAD"]);
		git(temp.path(), &["commit", "-q", "--allow-empty", "-m", "moved"]);
		let moved = git(temp.path(), &["rev-parse", "HEAD"]);
		let alt = alternate_index(&temp);
		for amend in [false, true] {
			let err = repo
				.commit_create("stale", &CommitOptions {
					index_path: Some(alt.clone()),
					expected_head: Some(base.clone()),
					amend,
					..Default::default()
				})
				.unwrap_err();
			assert_eq!(err.kind(), "HeadMoved");
			assert!(matches!(&err, Error::HeadMoved { expected, actual }
				if *expected == base && actual.as_deref() == Some(moved.as_str())));
			assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), moved);
		}
	}

	#[cfg(unix)]
	#[test]
	fn commit_hooks_see_alternate_index() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		let hook = temp.path().join(".git").join("hooks").join("pre-commit");
		fs::create_dir_all(hook.parent().unwrap()).unwrap();
		let seen = temp.path().join(".git").join("seen-index");
		fs::write(
			&hook,
			format!("#!/bin/sh\nprintf %s \"$GIT_INDEX_FILE\" > '{}'\n", seen.display()),
		)
		.unwrap();
		fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
		let alt = alternate_index(&temp);
		repo
			.commit_create("hooked", &CommitOptions {
				index_path: Some(alt.clone()),
				..Default::default()
			})
			.unwrap();
		assert_eq!(fs::read_to_string(&seen).unwrap(), alt.to_str().unwrap());
	}

	#[cfg(unix)]
	#[test]
	fn commit_no_verify_skips_rejecting_hooks() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		let hooks = temp.path().join(".git").join("hooks");
		fs::create_dir_all(&hooks).unwrap();
		for name in ["pre-commit", "commit-msg"] {
			let hook = hooks.join(name);
			fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
			fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
		}
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		let options = CommitOptions { allow_empty: true, ..Default::default() };
		repo.commit_create("verified", &options).unwrap_err();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
		let id = repo
			.commit_create("unverified", &CommitOptions { no_verify: true, ..options })
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), id);
	}

	#[cfg(unix)]
	fn install_hook(temp: &TempDir, name: &str, body: &str) {
		let hooks = temp.path().join(".git").join("hooks");
		fs::create_dir_all(&hooks).unwrap();
		write_hook(&hooks.join(name), body, true);
	}

	#[cfg(unix)]
	fn session(id: &str) -> Option<CommitHookSession> {
		Some(CommitHookSession {
			session_id:   id.into(),
			session_file: "/tmp/sess.jsonl".into(),
			tool_call_id: "call".into(),
		})
	}

	/// With a hook session, `prepare-commit-msg` runs after `pre-commit` and
	/// before `commit-msg` with `<file> message`, its edit reaches the commit
	/// and `.git/COMMIT_EDITMSG`, and `--no-verify` skips the other two but not
	/// this one, as under `git commit -m`.
	#[cfg(unix)]
	#[test]
	fn session_commit_runs_prepare_commit_msg_like_git_commit() {
		let (temp, repo) = fixture();
		let log = temp.path().join(".git").join("order");
		let editmsg = temp.path().join(".git").join("COMMIT_EDITMSG");
		install_hook(&temp, "pre-commit", &format!("echo pre-commit >> '{}'", log.display()));
		install_hook(
			&temp,
			"commit-msg",
			&format!(
				"echo \"commit-msg $(grep -c Trailer '{}')\" >> '{}'\nprintf 'X: y' >> \"$1\"",
				editmsg.display(),
				log.display()
			),
		);
		install_hook(
			&temp,
			"prepare-commit-msg",
			&format!(
				"echo \"prepare-commit-msg $2\" >> '{}'\nprintf 'Trailer: yes\\n' >> \"$1\"",
				log.display()
			),
		);
		let options =
			CommitOptions { allow_empty: true, hook_session: session("s"), ..Default::default() };
		repo.commit_create("subject\n\n", &options).unwrap();
		assert_eq!(
			fs::read_to_string(&log).unwrap(),
			"pre-commit\nprepare-commit-msg message\ncommit-msg 1\n"
		);
		assert_eq!(git(temp.path(), &["log", "-1", "--format=%B"]), "subject\n\nTrailer: yes\nX: y");
		assert_eq!(fs::read_to_string(&editmsg).unwrap(), "subject\n\nTrailer: yes\nX: y\n");

		fs::remove_file(&log).unwrap();
		repo
			.commit_create("again\n\n", &CommitOptions { no_verify: true, ..options })
			.unwrap();
		assert_eq!(fs::read_to_string(&log).unwrap(), "prepare-commit-msg message\n");
	}

	/// Callers without a hook session keep the base behaviour: no
	/// `prepare-commit-msg`, the message untouched.
	#[cfg(unix)]
	#[test]
	fn commit_without_hook_session_skips_prepare_commit_msg() {
		let (temp, repo) = fixture();
		install_hook(&temp, "prepare-commit-msg", "exit 1");
		repo
			.commit_create("plain", &CommitOptions { allow_empty: true, ..Default::default() })
			.unwrap();
		assert_eq!(git(temp.path(), &["log", "-1", "--format=%B"]), "plain");
	}

	#[cfg(unix)]
	#[test]
	fn rejecting_prepare_commit_msg_aborts_the_session_commit() {
		let (temp, repo) = fixture();
		install_hook(&temp, "prepare-commit-msg", "exit 1");
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		repo
			.commit_create("rejected", &CommitOptions {
				allow_empty: true,
				hook_session: session("s"),
				..Default::default()
			})
			.unwrap_err();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
	}

	/// A trailer stamper keyed on `GIT_EDITOR=:` and `PI_SESSION_ID` gets its
	/// trailer into the committed message.
	#[cfg(unix)]
	#[test]
	fn session_commit_gets_trailer_from_editor_keyed_hook() {
		let (temp, repo) = fixture();
		install_hook(
			&temp,
			"prepare-commit-msg",
			"[ \"$GIT_EDITOR\" = : ] && [ -n \"$PI_SESSION_ID\" ] && printf '\\nAgent-Session: x\\n' \
			 >> \"$1\"\nexit 0",
		);
		repo
			.commit_create("subject\n", &CommitOptions {
				allow_empty: true,
				hook_session: session("s"),
				..Default::default()
			})
			.unwrap();
		assert_eq!(git(temp.path(), &["log", "-1", "--format=%B"]), "subject\n\nAgent-Session: x");
	}

	/// A hook that leaves the message without its final newline still yields
	/// a commit object ending in one, as git writes it.
	#[cfg(unix)]
	#[test]
	fn session_commit_ends_hook_edited_message_with_newline() {
		let (temp, repo) = fixture();
		install_hook(&temp, "prepare-commit-msg", "printf 'rewritten' > \"$1\"");
		repo
			.commit_create("subject\n", &CommitOptions {
				allow_empty: true,
				hook_session: session("s"),
				..Default::default()
			})
			.unwrap();
		let raw = Command::new("git")
			.arg("-C")
			.arg(temp.path())
			.args(["cat-file", "commit", "HEAD"])
			.output()
			.unwrap()
			.stdout;
		assert!(raw.ends_with(b"rewritten\n"), "commit object: {:?}", String::from_utf8_lossy(&raw));
	}

	#[cfg(unix)]
	#[test]
	fn session_commit_refuses_message_emptied_by_hook() {
		let (temp, repo) = fixture();
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		for body in [": > \"$1\"", "printf ' \\t\\r\\n\\n' > \"$1\""] {
			install_hook(&temp, "prepare-commit-msg", body);
			let err = repo
				.commit_create("subject", &CommitOptions {
					allow_empty: true,
					hook_session: session("s"),
					..Default::default()
				})
				.unwrap_err();
			assert!(
				err.to_string()
					.contains("Aborting commit due to empty commit message.")
			);
			assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
		}
	}

	/// A hook session reaches every commit hook with `GIT_EDITOR=:` and the
	/// agent markers. The parent's own values differ: the test re-runs itself
	/// with `parent` in all three, so it fails without the overlay whatever
	/// environment the runner has.
	#[cfg(unix)]
	#[test]
	fn commit_hooks_see_hook_session_env() {
		const TEST: &str = "git::mutate::tests::commit_hooks_see_hook_session_env";
		if std::env::var_os("OMP_VCS_HOOK_ENV_CHILD").is_none() {
			let output = Command::new(std::env::current_exe().unwrap())
				.args(["--exact", TEST])
				.env("OMP_VCS_HOOK_ENV_CHILD", "1")
				.env("OMPCODE", "parent")
				.env("CLAUDECODE", "parent")
				.env("GIT_EDITOR", "parent")
				.output()
				.unwrap();
			let stdout = String::from_utf8_lossy(&output.stdout);
			// A renamed test would run nothing and pass.
			assert!(
				output.status.success() && stdout.contains(" 1 passed;"),
				"{stdout}{}",
				String::from_utf8_lossy(&output.stderr)
			);
			return;
		}
		let (temp, repo) = fixture();
		let log = temp.path().join(".git").join("env");
		let names = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"];
		for name in names {
			install_hook(
				&temp,
				name,
				&format!(
					"echo \"{name} $PI_SESSION_ID $GIT_EDITOR $OMPCODE $CLAUDECODE\" >> '{}'",
					log.display()
				),
			);
		}
		repo
			.commit_create("hooked", &CommitOptions {
				allow_empty: true,
				hook_session: session("sess"),
				..Default::default()
			})
			.unwrap();
		let expected: String = names
			.iter()
			.map(|name| format!("{name} sess : 1 1\n"))
			.collect();
		assert_eq!(fs::read_to_string(&log).unwrap(), expected);
	}

	/// Compare native and helper hook environments with an unset, relative, or
	/// non-UTF-8 `GIT_EXEC_PATH`. The PATH entry must work even after the hook
	/// changes directories, and the exported bytes must stay intact.
	#[cfg(unix)]
	#[test]
	fn commit_hooks_see_git_exec_path_like_git_commit() {
		use std::os::unix::ffi::OsStrExt;
		const TEST: &str = "git::mutate::tests::commit_hooks_see_git_exec_path_like_git_commit";
		if std::env::var_os("OMP_VCS_HOOK_EXEC_PATH_CHILD").is_none() {
			let relative = OsStr::new("relative-git-exec");
			let non_utf8 = OsStr::from_bytes(b"/tmp/git-exec-\xff");
			for exec_path in [None, Some(relative), Some(non_utf8)] {
				let mut command = Command::new(std::env::current_exe().unwrap());
				command
					.args(["--exact", TEST])
					.env("OMP_VCS_HOOK_EXEC_PATH_CHILD", "1")
					.env_remove("GIT_EXEC_PATH");
				if let Some(exec_path) = exec_path {
					command.env("GIT_EXEC_PATH", exec_path);
				}
				let output = command.output().unwrap();
				let stdout = String::from_utf8_lossy(&output.stdout);
				// A renamed test would run nothing and pass.
				assert!(
					output.status.success() && stdout.contains(" 1 passed;"),
					"GIT_EXEC_PATH={exec_path:?}: {stdout}{}",
					String::from_utf8_lossy(&output.stderr)
				);
			}
			return;
		}
		let (temp, _) = fixture();
		// Git can spell a symlinked temp root (such as /var on macOS)
		// differently.
		let root = fs::canonicalize(temp.path()).unwrap();
		let repo = GitRepo::require(&root).unwrap();
		let log = temp.path().join(".git").join("env");
		install_hook(
			&temp,
			"pre-commit",
			&format!(
				"printf '%s\\n%s\\n' \"${{GIT_EXEC_PATH-unset}}\" \"$PATH\" > '{}'",
				log.display()
			),
		);
		git(&root, &["commit", "-q", "--allow-empty", "-m", "native"]);
		let native = fs::read(&log).unwrap();
		assert!(!native.starts_with(b"unset\n"), "{}", String::from_utf8_lossy(&native));
		let alt = alternate_index(&temp);
		repo
			.commit_create("helper", &CommitOptions {
				allow_empty: true,
				index_path: Some(alt),
				..Default::default()
			})
			.unwrap();
		assert_eq!(fs::read(&log).unwrap(), native);
	}

	/// Config-defined hooks (`hook.<id>.event`, git 2.54+) run exactly when
	/// `git commit` runs them; older git ignores them on both paths.
	#[cfg(unix)]
	#[test]
	fn commit_runs_config_defined_hooks_like_git_commit() {
		let (temp, repo) = fixture();
		let options = CommitOptions { allow_empty: true, ..Default::default() };
		git(temp.path(), &["config", "hook.trailer.event", "commit-msg"]);
		git(temp.path(), &["config", "hook.trailer.command", "printf '\\nHook: ran\\n' >> \"$1\""]);
		git(temp.path(), &["commit", "-q", "--allow-empty", "-m", "subject"]);
		let expected = git(temp.path(), &["log", "-1", "--format=%B"]);
		repo.commit_create("subject\n", &options).unwrap();
		assert_eq!(git(temp.path(), &["log", "-1", "--format=%B"]), expected);

		git(temp.path(), &["config", "hook.policy.event", "pre-commit"]);
		git(temp.path(), &["config", "hook.policy.command", "exit 1"]);
		let git_rejects = !Command::new("git")
			.arg("-C")
			.arg(temp.path())
			.args(["commit", "-q", "--allow-empty", "-m", "policy"])
			.status()
			.unwrap()
			.success();
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		// The cached gix handle snapshots config at first use.
		let repo = GitRepo::require(temp.path()).unwrap();
		assert_eq!(repo.commit_create("policy", &options).is_err(), git_rejects);
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]) == head, git_rejects);
	}

	/// `core.hooksPath` is a git pathname: `~/` expands to `$HOME` (#22113).
	/// The test re-runs itself with a temporary `HOME` holding the hook.
	#[cfg(unix)]
	#[test]
	fn commit_hooks_path_expands_home() {
		const TEST: &str = "git::mutate::tests::commit_hooks_path_expands_home";
		if std::env::var_os("OMP_VCS_HOOKS_PATH_HOME_CHILD").is_none() {
			let home = tempfile::tempdir().unwrap();
			let output = Command::new(std::env::current_exe().unwrap())
				.args(["--exact", TEST])
				.env("OMP_VCS_HOOKS_PATH_HOME_CHILD", "1")
				.env("HOME", home.path())
				.output()
				.unwrap();
			let stdout = String::from_utf8_lossy(&output.stdout);
			// A renamed test would run nothing and pass.
			assert!(
				output.status.success() && stdout.contains(" 1 passed;"),
				"{stdout}{}",
				String::from_utf8_lossy(&output.stderr)
			);
			return;
		}
		let hooks = PathBuf::from(std::env::var_os("HOME").unwrap()).join("hooks");
		fs::create_dir_all(&hooks).unwrap();
		let log = hooks.join("calls.log");
		for name in ["pre-commit", "commit-msg"] {
			write_hook(&hooks.join(name), &format!("echo {name} >> '{}'", log.display()), true);
		}
		let (temp, _) = fixture();
		git(temp.path(), &["config", "core.hooksPath", "~/hooks"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		repo
			.commit_create("hooked", &CommitOptions { allow_empty: true, ..Default::default() })
			.unwrap();
		assert_eq!(fs::read_to_string(&log).unwrap(), "pre-commit\ncommit-msg\n");
	}

	#[cfg(unix)]
	#[test]
	fn rejecting_hook_reports_stdout_and_stderr_in_order() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		let hooks = temp.path().join(".git").join("hooks");
		fs::create_dir_all(&hooks).unwrap();
		let hook = hooks.join("pre-commit");
		fs::write(
			&hook,
			"#!/bin/sh\necho start >&2\necho 'some-hook....Failed'\necho 'files were modified' \
			 >&2\nexit 3\n",
		)
		.unwrap();
		fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
		let err = repo
			.commit_create("rejected", &CommitOptions { allow_empty: true, ..Default::default() })
			.unwrap_err();
		let Error::Cli { exit_code, ref stderr, .. } = err else {
			panic!("expected a hook failure, got {err:?}");
		};
		assert_eq!(exit_code, 3);
		assert_eq!(stderr, "start\nsome-hook....Failed\nfiles were modified\n");
		assert_eq!(err.to_string(), "start\nsome-hook....Failed\nfiles were modified");
	}

	#[cfg(unix)]
	#[test]
	fn commit_respects_configured_signing_and_refuses_failed_signatures() {
		let (temp, _) = fixture();
		// A pre-1973 author date: git rejects a bare `<seconds> <offset>` under
		// nine digits, so the amend below proves the raw date reaches the
		// signed commit intact.
		git(temp.path(), &["commit", "-q", "--amend", "--no-edit", "--date=@86400 +0130"]);
		let key = temp.path().join("signing-key");
		let output = Command::new("ssh-keygen")
			.args(["-q", "-t", "ed25519", "-N", "", "-f"])
			.arg(&key)
			.output()
			.unwrap();
		assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
		let signers = temp.path().join("allowed-signers");
		fs::write(
			&signers,
			format!("test@example.com {}\n", fs::read_to_string(key.with_extension("pub")).unwrap()),
		)
		.unwrap();
		git(temp.path(), &["config", "gpg.format", "ssh"]);
		git(temp.path(), &["config", "user.signingkey", key.to_str().unwrap()]);
		git(temp.path(), &["config", "gpg.ssh.allowedSignersFile", signers.to_str().unwrap()]);
		git(temp.path(), &["config", "commit.gpgsign", "true"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		let identity = |rev: &str| {
			git(temp.path(), &["log", "-1", "--date=raw", "--format=%an|%ae|%ad|%cn|%ce", rev])
		};

		fs::write(temp.path().join("a"), "amended\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let amended = repo
			.commit_create("signed amend", &CommitOptions { amend: true, ..Default::default() })
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), amended);
		git(temp.path(), &["verify-commit", "HEAD"]);
		assert_eq!(identity("HEAD"), "Test|test@example.com|86400 +0130|Test|test@example.com");
		assert_eq!(git(temp.path(), &["rev-list", "--count", "HEAD"]), "1");

		let message = "subject ünïcode\n\nbody line\n";
		fs::write(temp.path().join("b"), "signed\n").unwrap();
		repo.stage_files(&["b".into()]).unwrap();
		let signed = repo
			.commit_create(message, &CommitOptions::default())
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), signed);
		git(temp.path(), &["verify-commit", "HEAD"]);
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD^"]), amended);
		let raw = git(temp.path(), &["cat-file", "commit", "HEAD"]);
		assert!(raw.ends_with(&format!("\n\n{}", message.trim_end())), "{raw}");

		git(temp.path(), &["config", "user.signingkey", "/no-such-signing-key"]);
		fs::write(temp.path().join("a"), "must not commit\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let error = repo
			.commit_create("failed signer", &CommitOptions::default())
			.unwrap_err();
		assert!(matches!(error, Error::Cli { .. }), "{error:?}");
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), signed);

		// Git refuses a malformed boolean; committing unsigned instead would
		// silently drop the signature the user asked for.
		git(temp.path(), &["config", "commit.gpgsign", "sometimes"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		assert!(
			repo
				.commit_create("malformed config", &CommitOptions::default())
				.is_err()
		);
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), signed);

		git(temp.path(), &["config", "commit.gpgsign", "false"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		repo
			.commit_create("unsigned by choice", &CommitOptions::default())
			.unwrap();
		assert!(!git(temp.path(), &["cat-file", "-p", "HEAD"]).contains("\ngpgsig "));
	}

	/// Staged entries record the file's stat so later status calls can skip
	/// re-hashing them; a zeroed stat would force a content check every time.
	/// A file changed in the second staging began could change again within
	/// that second without its stat changing, so it records none.
	#[test]
	fn stage_files_records_the_stat_cache_unless_racy() {
		let (temp, repo) = fixture();
		let set_mtime = |path: &str, when: std::time::SystemTime| {
			fs::OpenOptions::new()
				.write(true)
				.open(temp.path().join(path))
				.and_then(|file| file.set_modified(when))
				.unwrap();
		};
		let now = std::time::SystemTime::now();
		fs::write(temp.path().join("a"), "changed content\n").unwrap();
		set_mtime("a", now - std::time::Duration::from_secs(30));
		set_mtime("b", now + std::time::Duration::from_secs(60));
		repo.stage_files(&[]).unwrap();
		let index = gix::open(temp.path()).unwrap().open_index().unwrap();
		let stat = |path: &str| index.entry_by_path(path.into()).unwrap().stat;
		let size = fs::metadata(temp.path().join("a")).unwrap().len();
		assert_eq!(u64::from(stat("a").size), size, "a records its size");
		assert_ne!(stat("a").mtime, gix::index::entry::stat::Time::default(), "a records its mtime");
		assert_eq!(stat("b"), gix::index::entry::Stat::default(), "a racy stat is not recorded");
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "M  a");
	}

	#[test]
	fn stage_files_waits_for_another_process_to_release_the_index_lock() {
		// Regression: `git add` gave up at once on a held `index.lock` (an
		// agent's `git status`), so AI staging left its new files unstaged.
		let (temp, repo) = fixture();
		fs::write(temp.path().join("new.txt"), "new\n").unwrap();
		let lock = temp.path().join(".git/index.lock");
		fs::write(&lock, b"").unwrap();
		std::thread::scope(|scope| {
			scope.spawn(|| {
				std::thread::sleep(std::time::Duration::from_millis(150));
				fs::remove_file(&lock).unwrap();
			});
			repo
				.stage_files(&["new.txt".to_owned()])
				.expect("stage once the lock is free");
		});
		assert_eq!(git(temp.path(), &["status", "--porcelain", "new.txt"]), "A  new.txt");
	}

	#[test]
	fn stage_applies_worktree_to_git_filters() {
		// Regression: staging stored raw worktree bytes, so under
		// `*.cmd text eol=crlf` a CRLF checkout staged a CRLF blob over the LF
		// HEAD blob. `stage_files(&[])` re-stages every tracked path, so every
		// untouched .cmd file surfaced as modified in both index and worktree.
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitattributes"), "*.cmd text eol=crlf\n").unwrap();
		fs::write(temp.path().join("run.cmd"), "echo one\r\necho two\r\n").unwrap();
		git(temp.path(), &["add", "."]);
		git(temp.path(), &["commit", "-qm", "crlf"]);
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");

		repo.stage_files(&[]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");

		fs::write(temp.path().join("run.cmd"), "echo one\r\necho three\r\n").unwrap();
		repo.stage_files(&["run.cmd".into()]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "M  run.cmd");
		assert_eq!(git(temp.path(), &["show", ":run.cmd"]), "echo one\necho three");
	}

	#[test]
	fn stage_all_skips_nested_gitignore_like_git_add() {
		let (temp, repo) = fixture();
		fs::create_dir_all(temp.path().join("tests/e2e/screenshots")).unwrap();
		fs::write(temp.path().join("tests/e2e/.gitignore"), "screenshots/\ntest-results/\n").unwrap();
		fs::write(temp.path().join("tests/e2e/screenshots/homepage.png"), "png").unwrap();
		fs::write(temp.path().join("tests/e2e/visible.txt"), "ok\n").unwrap();
		repo.stage_files(&[]).unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(!status.contains("screenshots"), "nested-ignored screenshot was staged:\n{status}");
		assert!(
			status.contains("tests/e2e/.gitignore"),
			"gitignore itself should be staged:\n{status}"
		);
		assert!(
			status.contains("tests/e2e/visible.txt"),
			"unignored sibling should be staged:\n{status}"
		);
	}

	#[test]
	fn stage_explicit_ignored_file_is_skipped() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitignore"), "secret\n").unwrap();
		fs::write(temp.path().join("secret"), "x\n").unwrap();
		fs::write(temp.path().join("visible"), "y\n").unwrap();
		repo
			.stage_files(&["secret".into(), "visible".into()])
			.unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(!status.contains("secret"), "explicit ignored path was staged:\n{status}");
		assert!(status.contains("visible"), "explicit unignored path should be staged:\n{status}");
	}

	#[test]
	fn stage_dot_pathspec_matches_repository_root() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join("a"), "changed\n").unwrap();
		fs::write(temp.path().join(".gitignore"), "secret\n").unwrap();
		fs::write(temp.path().join("visible"), "visible\n").unwrap();
		fs::write(temp.path().join("secret"), "secret\n").unwrap();

		repo.stage_files(&[".".into()]).unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(status.contains("M  a"), "tracked root file should be staged:\n{status}");
		assert!(status.contains("A  visible"), "untracked root file should be staged:\n{status}");
		assert!(
			!git(temp.path(), &["ls-files"])
				.lines()
				.any(|path| path == "secret"),
			"ignored root file must stay untracked"
		);
	}

	#[test]
	fn stage_dot_prefixed_directory_pathspec_is_scoped() {
		let (temp, repo) = fixture();
		fs::create_dir(temp.path().join("dir")).unwrap();
		fs::write(temp.path().join("dir/tracked"), "base\n").unwrap();
		git(temp.path(), &["add", "--", "dir/tracked"]);
		git(temp.path(), &["commit", "-qm", "directory"]);
		fs::write(temp.path().join("dir/tracked"), "changed\n").unwrap();
		fs::write(temp.path().join("dir/new"), "new\n").unwrap();
		fs::write(temp.path().join("outside"), "outside\n").unwrap();

		repo.stage_files(&["./dir".into()]).unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(status.contains("M  dir/tracked"), "tracked child should be staged:\n{status}");
		assert!(status.contains("A  dir/new"), "untracked child should be staged:\n{status}");
		assert!(status.contains("?? outside"), "unrequested path should stay untracked:\n{status}");
	}

	#[test]
	fn stage_explicit_metachar_directory_is_literal() {
		let (temp, repo) = fixture();
		fs::create_dir(temp.path().join("[x]")).unwrap();
		fs::create_dir(temp.path().join("x")).unwrap();
		fs::write(temp.path().join("[x]/selected"), "selected\n").unwrap();
		fs::write(temp.path().join("x/unselected"), "unselected\n").unwrap();

		repo.stage_files(&["[x]".into()]).unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(
			status.contains("A  [x]/selected"),
			"literal metacharacter directory should be staged:\n{status}"
		);
		assert!(
			status.contains("?? x/"),
			"pattern lookalike directory should stay untracked:\n{status}"
		);
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn stage_all_does_not_add_nfd_duplicate_of_nfc_index_path() {
		let (temp, repo) = fixture();
		let nfc = "caf\u{e9}.txt";
		let nfd = "cafe\u{301}.txt";
		fs::write(temp.path().join(nfc), "hello\n").unwrap();
		git(temp.path(), &["add", "--", nfc]);
		git(temp.path(), &["commit", "-qm", "accent"]);
		let before = git(temp.path(), &["ls-files", "-z"]);
		assert!(
			before.split('\0').filter(|p| p.contains("caf")).count() == 1,
			"setup should track one NFC path, got {before:?}"
		);
		assert!(!before.contains('\u{301}'), "git add should store NFC, got {before:?}");

		repo.stage_files(&[]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");
		let after = git(temp.path(), &["ls-files", "-z"]);
		let cafe: Vec<_> = after.split('\0').filter(|p| p.contains("caf")).collect();
		assert_eq!(cafe, [nfc], "native add created a unicode duplicate: {after:?}");

		repo.stage_files(&[nfd.to_owned()]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");
		let after_explicit = git(temp.path(), &["ls-files", "-z"]);
		let cafe: Vec<_> = after_explicit
			.split('\0')
			.filter(|p| p.contains("caf"))
			.collect();
		assert_eq!(cafe, [nfc], "explicit NFD add created a unicode duplicate: {after_explicit:?}");
	}

	#[cfg(unix)]
	#[test]
	fn stage_explicit_hardlink_keeps_unrelated_name() {
		let (temp, repo) = fixture();
		fs::hard_link(temp.path().join("a"), temp.path().join("link")).unwrap();
		repo.stage_files(&["link".into()]).unwrap();
		let files = git(temp.path(), &["ls-files"]);
		assert!(files.contains('a'), "tracked original must remain:\n{files}");
		assert!(
			files.contains("link"),
			"unrelated hardlink name must be staged as its own path:\n{files}"
		);
	}

	#[test]
	fn stage_keeps_distinct_nfc_and_nfd_when_precompose_is_off() {
		let temp = tempfile::tempdir().unwrap();
		git(temp.path(), &["init", "-q", "-b", "main"]);
		git(temp.path(), &["config", "user.name", "Test"]);
		git(temp.path(), &["config", "user.email", "test@example.com"]);
		git(temp.path(), &["config", "core.precomposeunicode", "false"]);
		fs::write(temp.path().join("tracked"), "base\n").unwrap();
		git(temp.path(), &["add", "."]);
		git(temp.path(), &["commit", "-qm", "base"]);
		let repo = GitRepo::require(temp.path()).unwrap();

		let nfc = "caf\u{e9}.txt";
		let nfd = "cafe\u{301}.txt";
		fs::write(temp.path().join(nfc), "nfc\n").unwrap();
		fs::write(temp.path().join(nfd), "nfd\n").unwrap();
		let nfc_body = fs::read_to_string(temp.path().join(nfc)).unwrap();
		let nfd_body = fs::read_to_string(temp.path().join(nfd)).unwrap();
		if nfc_body == nfd_body {
			return;
		}

		git(temp.path(), &["add", "--", nfc]);
		git(temp.path(), &["commit", "-qm", "nfc"]);
		repo.stage_files(&[nfd.to_owned()]).unwrap();
		let files = git(temp.path(), &["ls-files", "-z"]);
		let cafe: Vec<_> = files.split('\0').filter(|p| p.contains("caf")).collect();
		assert_eq!(cafe.len(), 2, "NFC and NFD must stay distinct when precompose is off: {files:?}");
		assert!(cafe.contains(&nfc), "{cafe:?}");
		assert!(cafe.contains(&nfd), "{cafe:?}");
	}

	#[cfg(unix)]
	fn write_hook(path: &Path, body: &str, executable: bool) {
		use std::os::unix::fs::PermissionsExt;
		fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
		let mode = if executable { 0o755 } else { 0o644 };
		fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
	}

	#[cfg(windows)]
	fn write_hook(path: &Path, body: &str, _executable: bool) {
		fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
	}

	#[test]
	fn stage_commit_survives_unadvanced_index_mtime() {
		// Regression: a commit right after staging on the same cached handle used
		// to read a stale in-memory index snapshot when the on-disk index mtime
		// did not advance past the snapshot's (sub-second writes / coarse mtime
		// filesystems), failing with "nothing to commit, working tree clean".
		let (temp, repo) = fixture();
		// Pin the mtime so the snapshot captured while staging and the index the
		// write leaves behind collide on the exact same tick.
		crate::git::pin_index_mtime(&repo);

		fs::write(temp.path().join("a"), "changed\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		// Staging bumped the mtime; forcing it back reproduces the same-tick
		// collision that made gix serve the pre-stage index.
		crate::git::pin_index_mtime(&repo);

		let sha = repo
			.commit_create("change", &CommitOptions::default())
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), sha);
		// The commit must carry the staged content, not the stale base index.
		assert_eq!(git(temp.path(), &["show", "HEAD:a"]), "changed");
	}

	#[test]
	fn commit_hooks_match_git_commit_behavior() {
		let (temp, repo) = fixture();
		let hooks = temp.path().join(".git/hooks");
		let pre_commit = hooks.join("pre-commit");
		write_hook(&pre_commit, "echo 'policy says no' >&2\nexit 1", true);
		fs::write(temp.path().join("a"), "blocked\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let before = git(temp.path(), &["rev-parse", "HEAD"]);
		let error = repo
			.commit_create("blocked", &CommitOptions::default())
			.unwrap_err();
		assert!(matches!(
			&error,
			Error::Cli { stderr, .. } if stderr.contains("policy says no")
		));
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), before);

		fs::remove_file(&pre_commit).unwrap();
		write_hook(
			&hooks.join("commit-msg"),
			"printf 'rewritten subject\\n\\nrewritten body\\n' > \"$1\"",
			true,
		);
		repo
			.commit_create("original", &CommitOptions::default())
			.unwrap();
		assert_eq!(
			git(temp.path(), &["log", "-1", "--pretty=%B"]),
			"rewritten subject\n\nrewritten body"
		);

		fs::write(temp.path().join("b"), "changed again\n").unwrap();
		repo.stage_files(&["b".into()]).unwrap();
		fs::remove_file(hooks.join("commit-msg")).unwrap();
		repo
			.commit_create("missing hook is skipped", &CommitOptions::default())
			.unwrap();

		#[cfg(unix)]
		{
			fs::write(temp.path().join("b"), "one more\n").unwrap();
			repo.stage_files(&["b".into()]).unwrap();
			write_hook(&pre_commit, "echo should-not-run >&2\nexit 1", false);
			repo
				.commit_create("non-executable hook is skipped", &CommitOptions::default())
				.unwrap();
		}
		#[cfg(unix)]
		fs::remove_file(&pre_commit).unwrap();
		repo
			.commit_create("subject\n\nbody\n\n", &CommitOptions {
				allow_empty: true,
				..CommitOptions::default()
			})
			.unwrap();
		assert_eq!(repo.commit_details("HEAD").unwrap().message, "subject\n\nbody\n");
	}

	/// A hook runner starts every hook in place of the native spawn, with the
	/// program, arguments, directory and variables the native spawn would
	/// use; its exits keep their meaning (pre-commit and commit-msg failures
	/// abort, commit-msg edits the message, post-commit failure is ignored).
	#[cfg(unix)]
	#[test]
	fn commit_hook_runner_replaces_the_native_spawn() {
		use std::sync::{Arc, Mutex};

		use crate::types::HookExit;
		let (temp, repo) = fixture();
		// `core.hooksPath` is `.git/hooks`, resolved against the checkout root.
		let hooks = repo.root().join(".git/hooks");
		fs::create_dir_all(&hooks).unwrap();
		// Each hook, run natively, would leave a marker: the runner must not.
		for name in ["pre-commit", "commit-msg", "post-commit"] {
			write_hook(
				&hooks.join(name),
				&format!("touch '{}'", hooks.join(format!("{name}.ran")).display()),
				true,
			);
		}
		let alt = alternate_index(&temp);
		let runs: Arc<Mutex<Vec<HookRun>>> = Arc::default();
		let runner = |reject: Option<&'static str>| {
			let runs = Arc::clone(&runs);
			HookRunner::new(move |run: HookRun| {
				runs.lock().unwrap().push(run.clone());
				if run.name == "commit-msg" {
					fs::write(&run.argv[1], "rewritten by runner\n")?;
				}
				let rejected = reject == Some(run.name.as_str());
				Ok(HookExit {
					exit_code: if rejected { 7 } else { 0 },
					output:    if rejected {
						"contained hook said no\n".into()
					} else {
						String::new()
					},
				})
			})
		};
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		let options = |reject| CommitOptions {
			allow_empty: true,
			index_path: Some(alt.clone()),
			hook_runner: Some(runner(reject)),
			..Default::default()
		};

		let error = repo
			.commit_create("rejected", &options(Some("pre-commit")))
			.unwrap_err();
		let Error::Cli { command, exit_code, stderr, .. } = &error else {
			panic!("expected a hook failure, got {error:?}");
		};
		assert_eq!(command, "git commit (pre-commit hook)");
		assert_eq!(*exit_code, 7);
		assert_eq!(stderr, "contained hook said no\n");
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
		let pre_commit = runs.lock().unwrap().remove(0);
		assert!(runs.lock().unwrap().is_empty());
		let root = repo.root().to_path_buf();
		let git_dir = repo.info().git_dir.clone();
		// As under `git commit`: git's exec directory, also first on PATH.
		let exec_path = git(temp.path(), &["--exec-path"]);
		let mut path = root.join(&exec_path).into_os_string();
		if let Some(inherited) = std::env::var_os("PATH") {
			path.push(":");
			path.push(inherited);
		}
		assert_eq!(pre_commit, HookRun {
			name: "pre-commit".into(),
			argv: vec![hooks.join("pre-commit").into()],
			cwd:  root.clone(),
			env:  vec![
				("GIT_DIR".into(), git_dir.into()),
				("GIT_EXEC_PATH".into(), exec_path.into()),
				("GIT_INDEX_FILE".into(), alt.clone().into()),
				("GIT_TERMINAL_PROMPT".into(), "0".into()),
				("GIT_WORK_TREE".into(), root.into()),
				("PATH".into(), path),
			],
		});

		let error = repo
			.commit_create("rejected", &options(Some("commit-msg")))
			.unwrap_err();
		assert!(
			matches!(&error, Error::Cli { command, .. } if command == "git commit (commit-msg hook)")
		);
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
		runs.lock().unwrap().clear();

		let id = repo
			.commit_create("original", &options(Some("post-commit")))
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), id);
		assert_eq!(git(temp.path(), &["log", "-1", "--pretty=%B"]), "rewritten by runner");
		let runs = runs.lock().unwrap();
		let names: Vec<&str> = runs.iter().map(|run| run.name.as_str()).collect();
		assert_eq!(names, ["pre-commit", "commit-msg", "post-commit"]);
		assert_eq!(runs[1].argv[0], hooks.join("commit-msg").into_os_string());
		assert_eq!(runs[1].argv.len(), 2);
		for name in ["pre-commit", "commit-msg", "post-commit"] {
			assert!(!hooks.join(format!("{name}.ran")).exists(), "{name} ran natively");
		}
	}

	/// A runner that cannot start the hook fails the commit like a native
	/// spawn failure; git-run hooks reach the runner as `git hook run`.
	#[test]
	fn commit_hook_runner_start_failure_and_git_run_hooks() {
		let (temp, repo) = fixture();
		git(temp.path(), &["config", "hook.policy.event", "pre-commit"]);
		git(temp.path(), &["config", "hook.policy.command", "exit 0"]);
		let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
		let recorded = std::sync::Arc::clone(&seen);
		let runner = HookRunner::new(move |run: HookRun| {
			recorded.lock().unwrap().push(run.argv);
			Err(io::Error::other("sandbox unavailable"))
		});
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		let error = repo
			.commit_create("never", &CommitOptions {
				allow_empty: true,
				hook_runner: Some(runner),
				..Default::default()
			})
			.unwrap_err();
		assert!(matches!(
			&error,
			Error::Cli { exit_code: 1, stderr, .. } if stderr == "sandbox unavailable"
		));
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
		let argv: Vec<std::ffi::OsString> =
			["git", "hook", "run", "--ignore-missing", "pre-commit", "--"]
				.map(Into::into)
				.into();
		assert_eq!(*seen.lock().unwrap(), [argv]);
	}

	#[test]
	fn mutate_checkout_branches_and_resets() {
		let (temp, repo) = fixture();
		repo.create_branch("other", "HEAD", false).unwrap();
		fs::write(temp.path().join("a"), "main\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let main = repo
			.commit_create("main", &CommitOptions::default())
			.unwrap();
		fs::write(temp.path().join("a"), "dirty\n").unwrap();
		assert!(matches!(repo.checkout("other"), Err(Error::Conflict { .. })));
		fs::write(temp.path().join("a"), "main\n").unwrap();
		repo.checkout("other").unwrap();
		assert_eq!(git(temp.path(), &["symbolic-ref", "--short", "HEAD"]), "other");
		repo.checkout("main").unwrap();
		repo.reset(ResetMode::Soft, Some("HEAD^")).unwrap();
		assert!(git(temp.path(), &["status", "--porcelain"]).starts_with("M  a"));
		repo.reset(ResetMode::Hard, Some(&main)).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");
		fs::write(temp.path().join("a"), "mixed\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		repo.reset(ResetMode::Mixed, Some("HEAD^")).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), " M a");
		repo.reset(ResetMode::Hard, Some(&main)).unwrap();
		assert!(repo.delete_branch("other", true).unwrap());
		assert!(!repo.delete_branch("missing", true).unwrap());
	}

	#[test]
	fn checkout_restore_and_worktree_remove_honor_autocrlf() {
		// Regression: conflict and dirty checks hashed raw worktree bytes, so a
		// CRLF checkout under `core.autocrlf=true` (the Git for Windows default)
		// read as modified and blocked the next checkout or a non-forced
		// worktree removal, and restore wrote LF where git writes CRLF.
		let (temp, repo) = fixture();
		git(temp.path(), &["config", "core.autocrlf", "true"]);
		repo.create_branch("other", "HEAD", false).unwrap();
		fs::write(temp.path().join("a"), "main\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		repo
			.commit_create("main", &CommitOptions::default())
			.unwrap();
		repo.checkout("other").unwrap();
		assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "one\r\n");
		repo.checkout("main").unwrap();
		assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "main\r\n");
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");

		fs::write(temp.path().join("a"), "dirty\r\n").unwrap();
		assert!(matches!(repo.checkout("other"), Err(Error::Conflict { .. })));
		repo
			.restore(&RestoreOptions { files: vec!["a".into()], ..Default::default() })
			.unwrap();
		assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "main\r\n");
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");

		let linked = temp.path().join("../linked-autocrlf");
		let _ = fs::remove_dir_all(&linked);
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
			})
			.unwrap();
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "main\r\n");
		assert!(repo.worktree_remove(&linked, false).unwrap(), "clean CRLF checkout is not dirty");
	}

	#[test]
	fn mutate_clean_and_alternate_index() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitignore"), "ignored\n").unwrap();
		repo.stage_files(&[".gitignore".into()]).unwrap();
		repo
			.commit_create("ignore", &CommitOptions::default())
			.unwrap();
		fs::write(temp.path().join("ignored"), "x").unwrap();
		fs::write(temp.path().join("untracked"), "x").unwrap();
		repo.clean(&CleanOptions::default()).unwrap();
		assert!(temp.path().join("ignored").exists());
		assert!(!temp.path().join("untracked").exists());
		repo
			.clean(&CleanOptions { ignored_only: true, ..Default::default() })
			.unwrap();
		assert!(!temp.path().join("ignored").exists());
		fs::write(temp.path().join("ignored"), "x").unwrap();
		fs::write(temp.path().join("untracked"), "x").unwrap();
		repo
			.clean(&CleanOptions { include_ignored: true, ..Default::default() })
			.unwrap();
		assert!(!temp.path().join("ignored").exists());
		assert!(!temp.path().join("untracked").exists());
		let alternate = temp.path().join("alternate-index");
		repo.read_tree("HEAD", Some(&alternate)).unwrap();
		assert_eq!(
			repo.write_tree(Some(&alternate)).unwrap(),
			git(temp.path(), &["rev-parse", "HEAD^{tree}"])
		);
	}

	#[test]
	fn clean_respects_nested_ignores_and_preserves_submodules() {
		let (temp, repo) = fixture();
		let outside = tempfile::tempdir().unwrap();
		// 1. Nested gitignore
		let nested = temp.path().join("nested");
		fs::create_dir_all(&nested).unwrap();
		fs::write(nested.join(".gitignore"), "secret.env\n").unwrap();
		repo.stage_files(&["nested/.gitignore".into()]).unwrap();
		repo
			.commit_create("add nested gitignore", &CommitOptions::default())
			.unwrap();
		fs::write(nested.join("secret.env"), "secret\n").unwrap();
		fs::write(nested.join("untracked.txt"), "delete\n").unwrap();

		// 2. Checked-out submodule
		let sub = temp.path().join("sub-repo");
		fs::create_dir_all(&sub).unwrap();
		git(&sub, &["init", "-q", "-b", "main"]);
		git(&sub, &["config", "user.email", "test@example.com"]);
		git(&sub, &["config", "user.name", "test"]);
		fs::write(sub.join("sub-file.txt"), "committed-in-sub\n").unwrap();
		git(&sub, &["add", "."]);
		git(&sub, &["commit", "-qm", "sub init"]);

		git(temp.path(), &[
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"-q",
			"add",
			sub.to_str().unwrap(),
			"my-submodule",
		]);
		git(temp.path(), &["commit", "-qm", "add submodule"]);

		let checked_out_sub = temp.path().join("my-submodule");
		fs::write(checked_out_sub.join("dirty-untracked.txt"), "sub untracked\n").unwrap();
		fs::write(checked_out_sub.join("sub-file.txt"), "sub modified\n").unwrap();

		// 3. Parent untracked file
		fs::write(temp.path().join("parent-untracked.txt"), "delete\n").unwrap();

		// 4. Global excludesfile (core.excludesFile), configured *after* `repo`'s
		//    cached gix handle was opened by the staging calls above. The clean
		//    below must observe it or `global.env` is deleted.
		let global_exclude = outside.path().join("global-excludes");
		fs::write(&global_exclude, "global.env\n").unwrap();
		git(temp.path(), &["config", "core.excludesFile", global_exclude.to_str().unwrap()]);
		fs::write(temp.path().join("global.env"), "global-secret\n").unwrap();

		// 4b. Repository-local `.git/info/exclude`
		let info_dir = repo.info().git_dir.join("info");
		fs::create_dir_all(&info_dir).unwrap();
		fs::write(info_dir.join("exclude"), "info-excluded.env\n").unwrap();
		fs::write(temp.path().join("info-excluded.env"), "info-secret\n").unwrap();

		// 5. Untracked nested repository
		let untracked_repo = temp.path().join("untracked-nested-repo");
		fs::create_dir_all(&untracked_repo).unwrap();
		git(&untracked_repo, &["init", "-q", "-b", "main"]);
		fs::write(untracked_repo.join("nested.txt"), "nested content\n").unwrap();

		// 6. Symlink to directory (must unlink the symlink, not delete the target
		//    directory)
		#[cfg(unix)]
		let target_dir = outside.path().join("target-dir");
		#[cfg(unix)]
		{
			fs::create_dir_all(&target_dir).unwrap();
			fs::write(target_dir.join("important.txt"), "keep this\n").unwrap();
			std::os::unix::fs::symlink(&target_dir, temp.path().join("symlink-to-dir")).unwrap();
		}

		// 7. Untracked directory with file inside: empty directory gets pruned
		let to_prune = temp.path().join("untracked-dir/subdir");
		fs::create_dir_all(&to_prune).unwrap();
		fs::write(to_prune.join("leaf.txt"), "leaf\n").unwrap();

		// 8. Untracked directory initially empty: pruned (-d contract)
		let initially_empty = temp.path().join("initially-empty-dir");
		fs::create_dir_all(&initially_empty).unwrap();

		// 9. Ignored empty directory: MUST SURVIVE
		let ignored_empty = temp.path().join("ignored-empty-dir");
		fs::create_dir_all(&ignored_empty).unwrap();
		let sub_gitignore = temp.path().join(".gitignore");
		let mut current_gitignore = fs::read_to_string(&sub_gitignore).unwrap_or_default();
		current_gitignore.push_str("ignored-empty-dir/\n");
		fs::write(&sub_gitignore, current_gitignore).unwrap();

		repo
			.clean(&CleanOptions { paths: vec!["nested".into()], ..Default::default() })
			.unwrap();
		assert!(
			!nested.join("untracked.txt").exists(),
			"pathspec-scoped clean removes matches under the path"
		);
		assert!(
			nested.join("secret.env").exists(),
			"pathspec-scoped clean still honors nested ignores"
		);
		assert!(
			temp.path().join("parent-untracked.txt").exists(),
			"pathspec-scoped clean leaves paths outside the pathspec"
		);
		assert!(
			initially_empty.exists(),
			"pathspec-scoped clean leaves directories outside the pathspec"
		);
		// 10. Pathspec scoping: cleaning with a pathspec prunes empty dirs inside
		//     the pathspec but preserves the parent
		let pathspec_dir = temp.path().join("pathspec-parent/child/grandchild");
		fs::create_dir_all(&pathspec_dir).unwrap();
		fs::write(pathspec_dir.join("leaf.txt"), "leaf\n").unwrap();
		repo
			.clean(&CleanOptions { paths: vec!["pathspec-parent/child".into()], ..Default::default() })
			.unwrap();
		assert!(
			!temp.path().join("pathspec-parent/child").exists(),
			"empty dir inside pathspec must be pruned"
		);
		assert!(
			temp.path().join("pathspec-parent").exists(),
			"parent directory outside pathspec must not be pruned"
		);

		repo.clean(&CleanOptions::default()).unwrap();

		// Untracked files deleted and parent directories pruned
		assert!(!temp.path().join("parent-untracked.txt").exists());
		assert!(!nested.join("untracked.txt").exists());
		assert!(!temp.path().join("untracked-dir").exists());
		assert!(!temp.path().join("pathspec-parent").exists());
		assert!(!initially_empty.exists(), "empty untracked directory must be pruned by -d");

		// Ignored empty directory MUST SURVIVE
		assert!(ignored_empty.exists(), "ignored empty directory must survive clean");

		// Nested ignored file MUST SURVIVE
		assert!(nested.join("secret.env").exists());
		assert_eq!(fs::read_to_string(nested.join("secret.env")).unwrap(), "secret\n");

		// Global excluded file MUST SURVIVE (config set after the handle was
		// cached)
		assert!(temp.path().join("global.env").exists());
		assert_eq!(fs::read_to_string(temp.path().join("global.env")).unwrap(), "global-secret\n");

		// `.git/info/exclude` file MUST SURVIVE
		assert_eq!(
			fs::read_to_string(temp.path().join("info-excluded.env")).unwrap(),
			"info-secret\n"
		);

		// Submodule files and .git MUST SURVIVE
		assert!(checked_out_sub.join(".git").exists());
		assert!(checked_out_sub.join("sub-file.txt").exists());
		assert_eq!(
			fs::read_to_string(checked_out_sub.join("sub-file.txt")).unwrap(),
			"sub modified\n"
		);
		assert!(checked_out_sub.join("dirty-untracked.txt").exists());

		// Untracked nested repo MUST SURVIVE
		assert!(untracked_repo.join(".git").exists());
		assert!(untracked_repo.join("nested.txt").exists());
		// Symlink to directory: symlink is removed, target directory content
		// survives
		#[cfg(unix)]
		{
			assert!(!temp.path().join("symlink-to-dir").exists());
			assert!(target_dir.join("important.txt").exists());
		}
	}

	#[test]
	fn clean_rejects_empty_pathspec_and_treats_dot_as_everything() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join("untracked.txt"), "x").unwrap();

		let err = repo
			.clean(&CleanOptions { paths: vec![String::new()], ..Default::default() })
			.unwrap_err();
		assert!(
			err.to_string()
				.contains("empty string is not a valid pathspec"),
			"{err}"
		);
		assert!(
			temp.path().join("untracked.txt").exists(),
			"an empty pathspec must not widen to the whole worktree"
		);

		repo
			.clean(&CleanOptions { paths: vec!["./".into()], ..Default::default() })
			.unwrap();
		assert!(!temp.path().join("untracked.txt").exists(), "`.` selects everything like git");
	}

	#[cfg(unix)]
	#[test]
	fn detach_git_dir_does_not_mutate_when_index_snapshot_fails() {
		use std::os::unix::fs::PermissionsExt;

		let (temp, repo) = fixture();
		let linked = temp.path().join("../linked-unreadable-index");
		let _ = fs::remove_dir_all(&linked);
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
			})
			.unwrap();
		let common = fs::canonicalize(repo.info().common_dir.clone()).unwrap();
		let linked_repo = GitRepo::require(&linked).unwrap();
		let index_path = linked_repo.info().git_dir.join("index");
		let original_mode = fs::metadata(&index_path).unwrap().permissions().mode();
		let pointer_before = fs::read(linked.join(".git")).unwrap();
		fs::set_permissions(&index_path, fs::Permissions::from_mode(0o000)).unwrap();

		let result = detach_git_dir(&linked, &common);
		fs::set_permissions(&index_path, fs::Permissions::from_mode(original_mode)).unwrap();
		assert!(matches!(
			&result,
			Err(Error::Io(err)) if err.kind() == std::io::ErrorKind::PermissionDenied
		));
		assert_eq!(fs::read(linked.join(".git")).unwrap(), pointer_before);
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), git(&linked, &["rev-parse", "HEAD"]));
		let _ = fs::remove_dir_all(linked);
	}

	#[test]
	fn worktree_registration_paths_are_accepted_by_git() {
		let (temp, repo) = fixture();
		let linked_dir = tempfile::tempdir().unwrap();
		let linked = linked_dir.path().to_path_buf();
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
			})
			.unwrap();

		let admin = registered_admin(&linked.join(".git")).unwrap().unwrap();
		assert_eq!(
			fs::read_to_string(linked.join(".git")).unwrap(),
			format!("gitdir: {}\n", git_metadata_path(&admin))
		);
		assert_eq!(
			fs::read_to_string(admin.join("gitdir")).unwrap(),
			format!("{}\n", git_metadata_path(&linked.join(".git")))
		);

		let listed = git(temp.path(), &["worktree", "list", "--porcelain"]);
		let expected = format!("worktree {}", git_metadata_path(&linked));
		assert!(listed.lines().any(|line| line == expected), "{listed}");
		git(temp.path(), &["worktree", "repair", linked.to_str().unwrap()]);
	}

	/// `worktree_prune` drops only an entry whose checkout is known to be
	/// gone and that nobody locked. As `git worktree prune`, it keeps a
	/// locked entry (a worktree on a disk that is not mounted here) and
	/// reads a relative `gitdir` from the entry's directory. It does not
	/// follow a final symlink: a dangling `locked`, or a dangling `.git`
	/// where the checkout's `.git` was, keeps the entry (git keeps both as
	/// well for an absolute `gitdir`). Stricter than git, it also keeps an
	/// entry it cannot judge: a `gitdir` it cannot read, a target it cannot
	/// check, or a file in place of the entry's directory.
	#[test]
	fn worktree_prune_keeps_locked_and_unsure_entries() {
		let (_temp, repo) = fixture();
		let add = |name: &str| {
			let dir = tempfile::tempdir().unwrap();
			let linked = dir.path().join(name);
			repo
				.worktree_add(&linked, "main", WorktreeAddOptions {
					detach:       true,
					clone:        WorktreeClone::Off,
					keep_changes: false,
				})
				.unwrap();
			let admin = registered_admin(&linked.join(".git")).unwrap().unwrap();
			// Set the lock state here, whatever an add-time wrapper did.
			let _ = fs::remove_file(admin.join("locked"));
			(dir, linked, admin)
		};
		let (_live_dir, _live, live) = add("live");
		let (dead_dir, _dead, dead) = add("dead");
		let (locked_dir, _locked, locked) = add("locked");
		fs::write(locked.join("locked"), "on a disk that is not mounted\n").unwrap();
		drop(dead_dir);
		drop(locked_dir);
		#[cfg(unix)]
		let (dangling_lock, dangling_git, _dangling_git_dir) = {
			let nowhere = tempfile::tempdir().unwrap().path().join("nowhere");
			let (dangling_lock_dir, _, dangling_lock) = add("dangling-lock");
			std::os::unix::fs::symlink(&nowhere, dangling_lock.join("locked")).unwrap();
			drop(dangling_lock_dir);
			let (dangling_git_dir, dangling_git_worktree, dangling_git) = add("dangling-git");
			fs::remove_file(dangling_git_worktree.join(".git")).unwrap();
			std::os::unix::fs::symlink(&nowhere, dangling_git_worktree.join(".git")).unwrap();
			(dangling_lock, dangling_git, dangling_git_dir)
		};
		let worktrees = repo.info().common_dir.join("worktrees");
		let relative = worktrees.join("relative");
		fs::create_dir_all(&relative).unwrap();
		fs::write(relative.join("gitdir"), "../../elsewhere/.git\n").unwrap();
		// A relative `gitdir` that names, from the entry's directory, a
		// checkout which is there.
		let relative_live = worktrees.join("relative-live");
		fs::create_dir_all(&relative_live).unwrap();
		let relative_checkout = repo.info().common_dir.join("relative-checkout");
		fs::create_dir_all(&relative_checkout).unwrap();
		fs::write(relative_checkout.join(".git"), "gitdir: elsewhere\n").unwrap();
		fs::write(relative_live.join("gitdir"), "../../relative-checkout/.git\n").unwrap();
		let no_gitdir = worktrees.join("no-gitdir");
		fs::create_dir_all(&no_gitdir).unwrap();
		let empty_gitdir = worktrees.join("empty-gitdir");
		fs::create_dir_all(&empty_gitdir).unwrap();
		fs::write(empty_gitdir.join("gitdir"), "\n").unwrap();
		// A directory in place of the `gitdir` file cannot be read as one.
		let unreadable_gitdir = worktrees.join("unreadable-gitdir");
		fs::create_dir_all(unreadable_gitdir.join("gitdir")).unwrap();
		let not_a_directory = worktrees.join("not-a-directory");
		fs::write(&not_a_directory, "").unwrap();
		#[cfg(unix)]
		let (unknowable, _loop_dir) = {
			// A lookup through a link to itself fails with ELOOP, not "not found".
			let loop_dir = tempfile::tempdir().unwrap();
			let looped = loop_dir.path().join("loop");
			std::os::unix::fs::symlink(&looped, &looped).unwrap();
			let unknowable = worktrees.join("unknowable-target");
			fs::create_dir_all(&unknowable).unwrap();
			let target = looped.join("checkout/.git");
			fs::write(unknowable.join("gitdir"), format!("{}\n", target.display())).unwrap();
			(unknowable, loop_dir)
		};

		repo.worktree_prune().unwrap();

		assert!(live.exists(), "a live worktree's entry was pruned");
		assert!(!dead.exists(), "a dead worktree's entry was kept");
		assert!(locked.exists(), "a locked dead worktree's entry was pruned");
		assert!(!relative.exists(), "an entry whose relative gitdir names nothing was kept");
		assert!(relative_live.exists(), "an entry whose relative gitdir names a checkout was pruned");
		assert!(!no_gitdir.exists(), "an entry with no gitdir file was kept");
		assert!(!empty_gitdir.exists(), "an entry with an empty gitdir was kept");
		assert!(unreadable_gitdir.exists(), "an entry whose gitdir cannot be read was pruned");
		assert!(not_a_directory.exists(), "a file in place of an entry was pruned");
		#[cfg(unix)]
		{
			assert!(
				dangling_lock.exists(),
				"a dead worktree's entry whose `locked` is a dangling link was pruned"
			);
			assert!(
				dangling_git.exists(),
				"an entry whose checkout's `.git` is a dangling link was pruned"
			);
			assert!(unknowable.exists(), "an entry whose target cannot be checked was pruned");
		}
	}

	#[test]
	fn clone_first_worktree_reconciles_source_state_to_target_tree() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitignore"), "build/\n").unwrap();
		git(temp.path(), &["add", ".gitignore"]);
		git(temp.path(), &["commit", "-qm", "ignore build"]);
		git(temp.path(), &["checkout", "-qb", "target"]);
		fs::write(temp.path().join("a"), "target\n").unwrap();
		fs::remove_file(temp.path().join("b")).unwrap();
		fs::write(temp.path().join("c"), "added\n").unwrap();
		git(temp.path(), &["add", "-A"]);
		git(temp.path(), &["commit", "-qm", "target tree"]);
		git(temp.path(), &["checkout", "-q", "main"]);
		fs::write(temp.path().join("a"), "dirty\n").unwrap();
		fs::write(temp.path().join("untracked"), "untracked\n").unwrap();
		fs::create_dir_all(temp.path().join("build")).unwrap();
		fs::write(temp.path().join("build/out.txt"), "ignored\n").unwrap();

		let linked = temp.path().join("../linked-clone-first");
		let _ = fs::remove_dir_all(&linked);
		let result = repo
			.worktree_add(&linked, "target", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})
			.unwrap();

		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "target\n");
		assert_eq!(fs::read_to_string(linked.join("c")).unwrap(), "added\n");
		assert!(!linked.join("b").exists());
		assert!(!linked.join("untracked").exists());
		assert!(
			fs::read_to_string(linked.join(".git"))
				.unwrap()
				.starts_with("gitdir: ")
		);
		let linked_repo = GitRepo::require(&linked).unwrap();
		assert_eq!(
			fs::read_to_string(&linked_repo.info().head_path).unwrap(),
			"ref: refs/heads/target\n"
		);
		let gix = linked_repo.gix().unwrap();
		let mut status = status_with_fresh_index(&gix, "git status")
			.unwrap()
			.untracked_files(gix::status::UntrackedFiles::Files)
			.into_iter(std::iter::empty::<BString>())
			.unwrap();
		assert!(status.next().is_none());

		if result.cloned_with.is_some() {
			assert_eq!(fs::read_to_string(linked.join("build/out.txt")).unwrap(), "ignored\n");
		} else {
			assert!(!linked.join("build/out.txt").exists());
			assert!(result.clone_error.is_none(), "{:?}", result.clone_error);
		}
		let _ = repo.worktree_remove(&linked, true);
	}

	#[cfg(unix)]
	#[test]
	fn clone_first_worktree_handles_read_only_entries_copied_from_the_source() {
		use std::os::unix::fs::PermissionsExt;
		let chmod = |path: &Path, mode: u32| {
			fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
		};
		let (temp, repo) = fixture();
		if !clone_works_on(temp.path()) {
			return;
		}
		fs::write(temp.path().join(".gitignore"), "kept/\n").unwrap();
		fs::write(temp.path().join("c"), "three\n").unwrap();
		git(temp.path(), &["add", "c"]);
		git(temp.path(), &["add", ".gitignore"]);
		git(temp.path(), &["commit", "-qm", "ignore kept"]);
		git(temp.path(), &["branch", "target"]);
		fs::write(temp.path().join("a"), "newer\n").unwrap();
		fs::write(temp.path().join("b"), "newer\n").unwrap();
		git(temp.path(), &["rm", "-q", "c"]);
		git(temp.path(), &["commit", "-qam", "newer a and b, no c"]);
		chmod(&temp.path().join("a"), 0o444);
		// Group and other may write, the owner may not.
		chmod(&temp.path().join("b"), 0o464);
		// `c` collides with the file the target tracks there.
		for name in ["c", "cache", "kept"] {
			let dir = temp.path().join(name);
			fs::create_dir(&dir).unwrap();
			fs::write(dir.join("data"), "generated\n").unwrap();
			chmod(&dir.join("data"), 0o444);
			chmod(&dir, 0o555);
		}

		let destination = tempfile::tempdir().unwrap();
		let linked = destination.path().join("linked");
		let result = repo
			.worktree_add(&linked, "target", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})
			.unwrap();

		assert_eq!(result.clone_error, None);
		assert!(result.cloned_with.is_some());
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "one\n");
		assert_ne!(fs::metadata(linked.join("a")).unwrap().permissions().mode() & 0o200, 0);
		assert_eq!(fs::read_to_string(linked.join("b")).unwrap(), "two\n");
		assert_eq!(fs::read_to_string(linked.join("c")).unwrap(), "three\n");
		assert!(!linked.join("cache").exists());
		assert_eq!(fs::read_to_string(linked.join("kept/data")).unwrap(), "generated\n");
		let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
		assert_eq!(mode(&linked.join("kept")), 0o555);
		// Only the clone is unlocked; the source keeps its permissions.
		assert_eq!(mode(&temp.path().join("a")), 0o444);
		assert_eq!(mode(&temp.path().join("b")), 0o464);
		assert_eq!(mode(&temp.path().join("cache")), 0o555);

		chmod(&temp.path().join("c"), 0o755);
		chmod(&temp.path().join("cache"), 0o755);
		chmod(&temp.path().join("kept"), 0o755);
		chmod(&linked.join("kept"), 0o755);
	}

	#[cfg(unix)]
	#[test]
	fn clone_first_worktree_leaves_read_only_files_behind_a_symlinked_parent() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		if !clone_works_on(temp.path()) {
			return;
		}
		fs::create_dir(temp.path().join("dir")).unwrap();
		fs::write(temp.path().join("dir/file"), "tracked\n").unwrap();
		git(temp.path(), &["add", "dir"]);
		git(temp.path(), &["commit", "-qm", "add dir"]);
		git(temp.path(), &["branch", "target"]);
		git(temp.path(), &["rm", "-rq", "dir"]);
		git(temp.path(), &["commit", "-qm", "drop dir"]);
		// An untracked symlink where the target tracks a directory; the clone
		// copies it, so `dir/file` resolves outside the clone.
		let outside = tempfile::tempdir().unwrap();
		let outside_file = outside.path().join("file");
		fs::write(&outside_file, "outside\n").unwrap();
		fs::set_permissions(&outside_file, fs::Permissions::from_mode(0o444)).unwrap();
		std::os::unix::fs::symlink(outside.path(), temp.path().join("dir")).unwrap();

		let destination = tempfile::tempdir().unwrap();
		let linked = destination.path().join("linked");
		let result = repo
			.worktree_add(&linked, "target", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})
			.unwrap();

		assert_eq!(result.clone_error, None);
		assert!(result.cloned_with.is_some());
		assert_eq!(fs::read_to_string(&outside_file).unwrap(), "outside\n");
		assert!(fs::symlink_metadata(linked.join("dir")).unwrap().is_dir());
		assert_eq!(fs::read_to_string(linked.join("dir/file")).unwrap(), "tracked\n");
	}

	#[cfg(unix)]
	#[test]
	fn clone_first_worktree_never_deletes_through_a_symlinked_parent() {
		let (temp, repo) = fixture();
		if !clone_works_on(temp.path()) {
			return;
		}
		git(temp.path(), &["branch", "target"]);
		fs::create_dir(temp.path().join("dir")).unwrap();
		fs::write(temp.path().join("dir/file"), "tracked\n").unwrap();
		git(temp.path(), &["add", "dir"]);
		git(temp.path(), &["commit", "-qm", "add dir"]);
		// The tracked directory replaced by a symlink: the clone copies it, so
		// `dir/file`, which the target drops, resolves outside the clone.
		let outside = tempfile::tempdir().unwrap();
		let outside_file = outside.path().join("file");
		fs::write(&outside_file, "outside\n").unwrap();
		fs::remove_dir_all(temp.path().join("dir")).unwrap();
		std::os::unix::fs::symlink(outside.path(), temp.path().join("dir")).unwrap();

		let destination = tempfile::tempdir().unwrap();
		let linked = destination.path().join("linked");
		let result = repo
			.worktree_add(&linked, "target", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})
			.unwrap();

		assert_eq!(result.clone_error, None);
		assert!(result.cloned_with.is_some());
		assert_eq!(fs::read_to_string(&outside_file).unwrap(), "outside\n");
		assert!(fs::symlink_metadata(linked.join("dir")).is_err());
	}

	#[cfg(unix)]
	#[test]
	fn failed_clone_cleanup_leaves_no_read_only_tree_for_the_fallback() {
		use std::os::unix::fs::PermissionsExt;
		let temp = tempfile::tempdir().unwrap();
		let linked = temp.path().join("linked");
		let nested = linked.join("cache/nested");
		fs::create_dir_all(&nested).unwrap();
		fs::write(nested.join("data"), "generated\n").unwrap();
		for dir in [&nested, &linked.join("cache")] {
			fs::set_permissions(dir, fs::Permissions::from_mode(0o555)).unwrap();
		}

		cleanup_worktree_add(&linked, &temp.path().join("common"));

		assert!(!linked.exists());
	}

	/// Whether any host-available clone backend can actually clone a tree
	/// on `dir`'s filesystem. `omp_iso::clone_candidates` is a host-level
	/// probe only: Linux reports reflink support even when the temp dir
	/// sits on ext4, where `FICLONE` fails with `EOPNOTSUPP`.
	fn clone_works_on(dir: &Path) -> bool {
		let source = dir.join("clone-probe-src");
		let target = dir.join("clone-probe-dst");
		fs::create_dir_all(&source).unwrap();
		fs::write(source.join("file"), b"probe\n").unwrap();
		let works = omp_iso::clone_candidates(None).into_iter().any(|kind| {
			let _ = fs::remove_dir_all(&target);
			omp_iso::backend(kind)
				.clone_tree(&source, &target, &[])
				.is_ok()
		});
		let _ = fs::remove_dir_all(&source);
		let _ = fs::remove_dir_all(&target);
		works
	}

	#[test]
	fn clone_first_worktree_inside_the_source_skips_itself_other_worktrees_and_dotenv() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitignore"), ".worktrees/\n.env\nbuild/\n").unwrap();
		fs::write(temp.path().join(".env.example"), "KEY=\n").unwrap();
		git(temp.path(), &["add", ".gitignore", ".env.example"]);
		git(temp.path(), &["commit", "-qm", "ignores"]);
		fs::write(temp.path().join(".env"), "KEY=secret\n").unwrap();
		fs::create_dir_all(temp.path().join("build")).unwrap();
		fs::write(temp.path().join("build/out.txt"), "ignored\n").unwrap();
		fs::create_dir_all(temp.path().join(".worktrees")).unwrap();
		fs::write(temp.path().join(".worktrees/notes"), "kept\n").unwrap();
		git(temp.path(), &["worktree", "add", "-q", "-b", "other", ".worktrees/other"]);
		git(temp.path(), &["branch", "new"]);
		let clone_works = clone_works_on(temp.path());

		let linked = temp.path().join(".worktrees/new");
		let result = repo
			.worktree_add(&linked, "new", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})
			.unwrap();

		assert_eq!(result.cloned_with.is_some(), clone_works, "{:?}", result.clone_error);
		assert!(!linked.join(".worktrees/new").exists());
		assert!(!linked.join(".worktrees/other").exists());
		assert!(!linked.join(".env").exists());
		assert_eq!(fs::read_to_string(linked.join(".env.example")).unwrap(), "KEY=\n");
		if clone_works {
			assert_eq!(fs::read_to_string(linked.join(".worktrees/notes")).unwrap(), "kept\n");
			assert_eq!(fs::read_to_string(linked.join("build/out.txt")).unwrap(), "ignored\n");
		}
		let listed = git(temp.path(), &["worktree", "list", "--porcelain"]);
		assert!(listed.contains(".worktrees/new"), "{listed}");
	}

	#[test]
	fn clone_first_worktree_at_source_head_needs_no_checkout() {
		let (temp, repo) = fixture();
		git(temp.path(), &["branch", "same-as-head"]);
		let linked = temp.path().join("../linked-clone-noop");
		let _ = fs::remove_dir_all(&linked);
		let clone_works = clone_works_on(temp.path());
		let result = repo
			.worktree_add(&linked, "same-as-head", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})
			.unwrap();
		if clone_works {
			assert!(
				result.cloned_with.is_some(),
				"an identical tree must not fail the clone path: {:?}",
				result.clone_error
			);
		} else {
			assert!(result.cloned_with.is_none());
			assert!(result.clone_error.is_none(), "{:?}", result.clone_error);
		}
		assert_eq!(git(&linked, &["rev-parse", "HEAD"]), git(temp.path(), &["rev-parse", "HEAD"]));
		assert_eq!(git(&linked, &["status", "--porcelain"]), "");
		let _ = repo.worktree_remove(&linked, true);
	}

	#[test]
	fn automatic_worktree_clone_reports_sparse_checkout_failure() {
		if omp_iso::clone_candidates(None).is_empty() {
			return;
		}
		let (temp, repo) = fixture();
		git(temp.path(), &["config", "core.sparseCheckout", "true"]);
		let linked = temp.path().join("linked");
		let result = repo
			.worktree_add(&linked, "HEAD", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})
			.unwrap();

		assert!(result.cloned_with.is_none());
		assert!(
			result
				.clone_error
				.is_some_and(|reason| reason.contains("core.sparseCheckout"))
		);
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "one\n");
	}

	#[test]
	fn preferred_worktree_clone_reports_unsupported_filesystem() {
		let Some(kind) = omp_iso::clone_candidates(None).into_iter().next() else {
			return;
		};
		let (temp, repo) = fixture();
		if clone_works_on(temp.path()) {
			return;
		}
		let linked = temp.path().join("linked");
		let result = repo
			.worktree_add(&linked, "HEAD", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Prefer(kind),
				keep_changes: false,
			})
			.unwrap();

		assert!(result.cloned_with.is_none());
		assert!(result.clone_error.is_some());
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "one\n");
	}

	// `git -C <bare> worktree add` must use the bare repository even when it is
	// nested in a checkout, and the bare `HEAD` checks out nothing (git's rule).
	#[test]
	fn worktree_add_from_a_bare_repository_nested_in_a_checkout() {
		let (temp, _) = fixture();
		let bare = temp.path().join("mirrors").join("bare.git");
		git(temp.path(), &["clone", "-q", "--bare", ".", &bare.to_string_lossy()]);
		git(&bare, &["config", "core.autocrlf", "false"]);

		let enclosing = GitRepo::discover(&bare).unwrap().unwrap();
		assert_eq!(enclosing.root(), temp.path(), "plain discovery climbs to the checkout");
		let repo = GitRepo::discover_with_git_dirs(&bare.join("refs"))
			.unwrap()
			.unwrap();
		assert_eq!(repo.root(), bare);
		assert!(!repo.has_worktree());

		let out = tempfile::tempdir().unwrap();
		let linked = out.path().join("wt");
		let result = repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})
			.unwrap();
		assert_eq!(result.cloned_with, None);
		assert_eq!(git(&linked, &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "one\n");
		assert!(git(&bare, &["worktree", "list"]).contains("[main]"));
	}

	#[test]
	fn worktree_add_keep_changes_carries_dirty_state_on_both_paths() {
		for clone in [WorktreeClone::Auto, WorktreeClone::Off] {
			let (temp, repo) = fixture();
			fs::write(temp.path().join(".gitignore"), "build/\n").unwrap();
			git(temp.path(), &["add", ".gitignore"]);
			git(temp.path(), &["commit", "-qm", "ignore build"]);
			fs::write(temp.path().join("a"), "staged\n").unwrap();
			git(temp.path(), &["add", "a"]);
			fs::write(temp.path().join("a"), "staged then edited\n").unwrap();
			fs::remove_file(temp.path().join("b")).unwrap();
			fs::create_dir_all(temp.path().join("new/dir")).unwrap();
			fs::write(temp.path().join("new/dir/untracked"), "untracked\n").unwrap();
			fs::create_dir_all(temp.path().join("build")).unwrap();
			fs::write(temp.path().join("build/out.txt"), "ignored\n").unwrap();
			git(temp.path(), &["branch", "kept"]);

			let linked = temp.path().join(format!("../linked-keep-{clone:?}"));
			let _ = fs::remove_dir_all(&linked);
			let result = repo
				.worktree_add(&linked, "kept", WorktreeAddOptions {
					detach: false,
					clone,
					keep_changes: true,
				})
				.unwrap();
			if clone == WorktreeClone::Off {
				assert!(result.cloned_with.is_none());
			}

			assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "staged then edited\n");
			assert!(!linked.join("b").exists());
			assert_eq!(fs::read_to_string(linked.join("new/dir/untracked")).unwrap(), "untracked\n");
			assert_eq!(
				linked.join("build/out.txt").exists(),
				result.cloned_with.is_some(),
				"ignored files ride along only with a clone"
			);
			assert_eq!(
				git(&linked, &["status", "--porcelain"]),
				git(temp.path(), &["status", "--porcelain"]),
				"linked worktree must report the same staged/unstaged/untracked set"
			);
			assert_eq!(git(&linked, &["rev-parse", "HEAD"]), git(temp.path(), &["rev-parse", "HEAD"]));
			assert_eq!(git(&linked, &["symbolic-ref", "HEAD"]), "refs/heads/kept");
			// The source keeps its own dirty state untouched.
			assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "staged then edited\n");

			let rejected = repo.worktree_add(
				&temp.path().join("../linked-keep-rejected"),
				"HEAD~1",
				WorktreeAddOptions { detach: true, clone, keep_changes: true },
			);
			assert!(rejected.is_err(), "keep_changes must require the source HEAD as target");
			let _ = repo.worktree_remove(&linked, true);
		}
	}

	#[test]
	fn worktree_add_keep_changes_carries_staged_only_state_without_phantom_edits() {
		for clone in [WorktreeClone::Auto, WorktreeClone::Off] {
			let (temp, repo) = fixture();
			fs::write(temp.path().join("c"), "three\n").unwrap();
			git(temp.path(), &["add", "c"]);
			git(temp.path(), &["commit", "-qm", "add c"]);
			// The source keeps its LF files; a plain checkout under autocrlf
			// writes CRLF, so clean files land at a different size.
			git(temp.path(), &["config", "core.autocrlf", "true"]);
			fs::write(temp.path().join("a"), "staged only\n").unwrap();
			git(temp.path(), &["add", "a"]);
			git(temp.path(), &["rm", "-q", "b"]);
			fs::write(temp.path().join("added"), "staged add\n").unwrap();
			git(temp.path(), &["add", "added"]);
			let source_status = git(temp.path(), &["status", "--porcelain"]);
			assert_eq!(source_status, "M  a\nA  added\nD  b");
			git(temp.path(), &["branch", "kept-staged"]);

			let linked = temp.path().join(format!("../linked-keep-staged-{clone:?}"));
			let _ = fs::remove_dir_all(&linked);
			let result = repo
				.worktree_add(&linked, "kept-staged", WorktreeAddOptions {
					detach: false,
					clone,
					keep_changes: true,
				})
				.unwrap();
			if clone == WorktreeClone::Off {
				assert!(result.cloned_with.is_none());
			}

			assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "staged only\n");
			assert_eq!(fs::read_to_string(linked.join("added")).unwrap(), "staged add\n");
			assert!(!linked.join("b").exists());
			assert_eq!(
				git(&linked, &["status", "--porcelain"]),
				source_status,
				"clean and staged-only files must not read as unstaged edits"
			);
			let _ = repo.worktree_remove(&linked, true);
		}
	}

	#[test]
	fn mutate_worktree_and_detach() {
		let (temp, repo) = fixture();
		let linked = temp.path().join("../linked-mut");
		let _ = fs::remove_dir_all(&linked);
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
			})
			.unwrap();
		assert!(
			git(temp.path(), &["worktree", "list", "--porcelain"])
				.contains(git_metadata_path(&linked).as_ref())
		);
		assert!(repo.worktree_remove(&linked, true).unwrap());

		let linked = temp.path().join("../linked-detach");
		let _ = fs::remove_dir_all(&linked);
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
			})
			.unwrap();
		let common = fs::canonicalize(repo.info().common_dir.clone()).unwrap();
		let source_head = git(temp.path(), &["rev-parse", "HEAD"]);
		assert_eq!(detach_git_dir(&linked, &common).unwrap(), DetachGitDirResult::Detached);
		let alternates = fs::read_to_string(linked.join(".git/objects/info/alternates")).unwrap();
		assert!(alternates.contains(common.join("objects").to_string_lossy().as_ref()));
		assert_eq!(git(&linked, &["rev-parse", "HEAD"]), git(temp.path(), &["rev-parse", "HEAD"]));
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), source_head);
		assert!(
			!git(temp.path(), &["worktree", "list", "--porcelain"])
				.contains(git_metadata_path(&linked).as_ref())
		);
		assert!(repo.worktree_prune().is_ok());
		let _ = fs::remove_dir_all(linked);
	}

	#[test]
	fn private_commit_index_keeps_sparse_checkout_paths_out_of_hook_diff() {
		for sparse_index in [false, true] {
			let (temp, repo) = fixture();
			for path in
				["kept/inside", "away-kept/inside", "awayfile", "away/outside", "away/deep/outside"]
			{
				let file = temp.path().join(path);
				fs::create_dir_all(file.parent().unwrap()).unwrap();
				fs::write(file, "content\n").unwrap();
			}
			git(temp.path(), &["add", "."]);
			git(temp.path(), &["commit", "-qm", "sparse paths"]);
			git(temp.path(), &[
				"sparse-checkout",
				"init",
				"--cone",
				if sparse_index {
					"--sparse-index"
				} else {
					"--no-sparse-index"
				},
			]);
			git(temp.path(), &["sparse-checkout", "set", "kept", "away-kept"]);
			assert!(!temp.path().join("away").exists());

			let shared = temp.path().join(".git/index");
			let private = temp.path().join(".git/private.index");
			repo.read_tree_keeping_sparse("HEAD", &private).unwrap();
			let git_on = |index: &Path, args: &[&str]| {
				let output = Command::new("git")
					.arg("-C")
					.arg(temp.path())
					.env("GIT_INDEX_FILE", index)
					.args(args)
					.output()
					.unwrap();
				assert!(
					output.status.success(),
					"git {args:?}: {}",
					String::from_utf8_lossy(&output.stderr)
				);
				String::from_utf8(output.stdout).unwrap()
			};
			assert_eq!(git_on(&private, &["diff", "--name-only"]), "", "sparse index: {sparse_index}");
			assert_eq!(
				git_on(&private, &["ls-files", "-t"]),
				git_on(&shared, &["ls-files", "-t"]),
				"sparse index: {sparse_index}; excluded paths must stay skipped without excluding \
				 prefix neighbors"
			);
		}
	}

	/// A `commit-msg` hook (contained code under the sandbox) that swaps its
	/// message file for a symlink or a hard link to a host file fails the
	/// commit instead of committing that file, where `git log` would hand it
	/// back to the contained code.
	#[cfg(unix)]
	#[test]
	fn commit_msg_hook_cannot_link_the_message_to_a_host_file() {
		for link in ["ln -s", "ln"] {
			let (temp, repo) = fixture();
			let outside = tempfile::tempdir().unwrap();
			let secret = outside.path().join("secret");
			fs::write(&secret, "host-secret-content\n").unwrap();
			write_hook(
				&temp.path().join(".git/hooks/commit-msg"),
				&format!("rm \"$1\" && {link} '{}' \"$1\"", secret.display()),
				true,
			);
			fs::write(temp.path().join("a"), "changed\n").unwrap();
			repo.stage_files(&["a".into()]).unwrap();
			let before = git(temp.path(), &["rev-parse", "HEAD"]);

			let error = repo
				.commit_create("original", &CommitOptions::default())
				.unwrap_err()
				.to_string();

			assert!(error.contains("hook-edited message"), "{link}: {error}");
			assert!(!error.contains("host-secret-content"), "{link}: {error}");
			assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), before, "{link}");
			let messages = git(temp.path(), &["log", "--all", "--format=%B"]);
			assert!(!messages.contains("host-secret-content"), "{link}: {messages}");
			assert_eq!(fs::read_to_string(&secret).unwrap(), "host-secret-content\n", "{link}");
		}
	}

	/// A `commit-msg` hook that replaces its message file with a new regular
	/// file (`sed -i`, an editor's save-by-rename) still rewrites the message.
	#[cfg(unix)]
	#[test]
	fn commit_msg_hook_may_replace_the_message_file() {
		let (temp, repo) = fixture();
		write_hook(
			&temp.path().join(".git/hooks/commit-msg"),
			"printf 'replaced subject\\n' > \"$1.new\" && mv \"$1.new\" \"$1\"",
			true,
		);
		fs::write(temp.path().join("a"), "changed\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		repo
			.commit_create("original", &CommitOptions::default())
			.unwrap();
		assert_eq!(git(temp.path(), &["log", "-1", "--pretty=%B"]), "replaced subject");
	}

	/// `COMMIT_EDITMSG` planted as a symlink or hard link to a host file is
	/// replaced by the message, never written through.
	#[cfg(unix)]
	#[test]
	fn commit_replaces_a_planted_commit_editmsg_link() {
		for symbolic in [true, false] {
			let (temp, repo) = fixture();
			let outside = tempfile::tempdir().unwrap();
			let victim = outside.path().join("victim");
			fs::write(&victim, "keep me\n").unwrap();
			let editmsg = temp.path().join(".git/COMMIT_EDITMSG");
			// The fixture's own `git commit` left one behind.
			fs::remove_file(&editmsg).unwrap();
			if symbolic {
				std::os::unix::fs::symlink(&victim, &editmsg).unwrap();
			} else {
				fs::hard_link(&victim, &editmsg).unwrap();
			}
			fs::write(temp.path().join("a"), "changed\n").unwrap();
			repo.stage_files(&["a".into()]).unwrap();

			repo
				.commit_create("subject line", &CommitOptions::default())
				.unwrap();

			assert_eq!(fs::read_to_string(&victim).unwrap(), "keep me\n", "symbolic: {symbolic}");
			assert!(fs::symlink_metadata(&editmsg).unwrap().is_file(), "symbolic: {symbolic}");
			assert_eq!(fs::read_to_string(&editmsg).unwrap(), "subject line", "symbolic: {symbolic}");
			let leftovers: Vec<_> = fs::read_dir(temp.path().join(".git"))
				.unwrap()
				.map(|entry| entry.unwrap().file_name())
				.filter(|name| name.to_string_lossy().starts_with(".omp-"))
				.collect();
			assert!(leftovers.is_empty(), "symbolic: {symbolic}: {leftovers:?}");
		}
	}

	/// `HEAD` planted as a link to a host file is replaced when a checkout
	/// moves it, never written through.
	#[cfg(unix)]
	#[test]
	fn checkout_replaces_a_planted_head_link() {
		for symbolic in [true, false] {
			let (temp, repo) = fixture();
			let outside = tempfile::tempdir().unwrap();
			let victim = outside.path().join("victim");
			fs::write(&victim, "ref: refs/heads/main\n").unwrap();
			let head = temp.path().join(".git/HEAD");
			fs::remove_file(&head).unwrap();
			if symbolic {
				std::os::unix::fs::symlink(&victim, &head).unwrap();
			} else {
				fs::hard_link(&victim, &head).unwrap();
			}

			repo.checkout_new_branch("feature").unwrap();

			assert_eq!(
				fs::read_to_string(&victim).unwrap(),
				"ref: refs/heads/main\n",
				"symbolic: {symbolic}"
			);
			assert!(fs::symlink_metadata(&head).unwrap().is_file(), "symbolic: {symbolic}");
			assert_eq!(
				fs::read_to_string(&head).unwrap(),
				"ref: refs/heads/feature\n",
				"symbolic: {symbolic}"
			);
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

	/// `HEAD` planted as a link to a host file is replaced when `checkout`
	/// moves it to another branch, never written through.
	#[cfg(unix)]
	#[test]
	fn checkout_branch_replaces_a_planted_head_link() {
		let (temp, repo) = fixture();
		repo.create_branch("other", "HEAD", false).unwrap();
		let outside = tempfile::tempdir().unwrap();
		let victim = outside.path().join("victim");
		fs::write(&victim, "ref: refs/heads/main\n").unwrap();
		let head = temp.path().join(".git/HEAD");
		fs::remove_file(&head).unwrap();
		std::os::unix::fs::symlink(&victim, &head).unwrap();

		repo.checkout("other").unwrap();

		assert_eq!(fs::read_to_string(&victim).unwrap(), "ref: refs/heads/main\n");
		assert!(fs::symlink_metadata(&head).unwrap().is_file());
		assert_eq!(fs::read_to_string(&head).unwrap(), "ref: refs/heads/other\n");
	}

	/// A `HEAD` planted as a link fails `reset` before it moves the index or
	/// the worktree, so no half-done reset is left behind.
	#[cfg(unix)]
	#[test]
	fn reset_refuses_a_planted_head_link_before_touching_anything() {
		for mode in [ResetMode::Hard, ResetMode::Mixed, ResetMode::Soft] {
			let (temp, repo) = fixture();
			let base = git(temp.path(), &["rev-parse", "HEAD"]);
			fs::write(temp.path().join("a"), "second\n").unwrap();
			git(temp.path(), &["commit", "-qam", "second"]);
			let second = git(temp.path(), &["rev-parse", "HEAD"]);
			let outside = tempfile::tempdir().unwrap();
			let victim = outside.path().join("victim");
			fs::write(&victim, "ref: refs/heads/main\n").unwrap();
			let head = temp.path().join(".git/HEAD");
			fs::remove_file(&head).unwrap();
			std::os::unix::fs::symlink(&victim, &head).unwrap();
			let index = fs::read(temp.path().join(".git/index")).unwrap();

			let error = repo.reset(mode, Some(&base)).unwrap_err().to_string();

			assert!(error.contains("read HEAD"), "{mode:?}: {error}");
			assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "second\n", "{mode:?}");
			assert_eq!(fs::read(temp.path().join(".git/index")).unwrap(), index, "{mode:?}");
			assert_eq!(fs::read_to_string(&victim).unwrap(), "ref: refs/heads/main\n", "{mode:?}");
			assert!(fs::symlink_metadata(&head).unwrap().is_symlink(), "{mode:?}");
			// `git` itself refuses a `HEAD` linked out of the repository.
			let main = fs::read_to_string(temp.path().join(".git/refs/heads/main")).unwrap();
			assert_eq!(main.trim(), second, "{mode:?}");
		}
	}

	/// The admin `index` or `HEAD` of a linked worktree, planted as a link to
	/// a host file, fails the detach: the file never lands in the new `.git`,
	/// where contained code could read it, and the source stays as it was.
	#[cfg(unix)]
	#[test]
	fn detach_git_dir_refuses_linked_admin_files() {
		for name in ["index", "HEAD"] {
			let (temp, repo) = fixture();
			let linked_dir = tempfile::tempdir().unwrap();
			let linked = linked_dir.path().join("linked");
			repo
				.worktree_add(&linked, "main", WorktreeAddOptions {
					detach:       true,
					clone:        WorktreeClone::Off,
					keep_changes: false,
				})
				.unwrap();
			let common = fs::canonicalize(&repo.info().common_dir).unwrap();
			let admin = registered_admin(&linked.join(".git")).unwrap().unwrap();
			// A valid detached `HEAD`, so only the link itself can fail it.
			let secret = if name == "HEAD" {
				format!("{}\n", git(temp.path(), &["rev-parse", "HEAD"]))
			} else {
				"host-secret\n".to_owned()
			};
			let outside = tempfile::tempdir().unwrap();
			let victim = outside.path().join("victim");
			fs::write(&victim, &secret).unwrap();
			fs::remove_file(admin.join(name)).unwrap();
			std::os::unix::fs::symlink(&victim, admin.join(name)).unwrap();
			let pointer = fs::read(linked.join(".git")).unwrap();
			let source_head = git(temp.path(), &["rev-parse", "HEAD"]);

			assert!(detach_git_dir(&linked, &common).is_err(), "{name}");

			assert!(fs::symlink_metadata(linked.join(".git")).unwrap().is_file(), "{name}");
			assert_eq!(fs::read(linked.join(".git")).unwrap(), pointer, "{name}");
			assert_eq!(fs::read_to_string(&victim).unwrap(), secret, "{name}");
			assert!(fs::symlink_metadata(admin.join(name)).unwrap().is_symlink(), "{name}");
			assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), source_head, "{name}");
		}
	}

	/// A source `index` planted as a link fails the clone path, which would
	/// otherwise copy the link's target into the new worktree's admin dir;
	/// the plain checkout takes over.
	#[cfg(unix)]
	#[test]
	fn clone_first_worktree_refuses_a_linked_source_index() {
		let (temp, repo) = fixture();
		if !clone_works_on(temp.path()) {
			return;
		}
		let outside = tempfile::tempdir().unwrap();
		let victim = outside.path().join("index");
		let index = temp.path().join(".git/index");
		fs::copy(&index, &victim).unwrap();
		let victim_bytes = fs::read(&victim).unwrap();
		fs::remove_file(&index).unwrap();
		std::os::unix::fs::symlink(&victim, &index).unwrap();
		let linked_dir = tempfile::tempdir().unwrap();
		let linked = linked_dir.path().join("linked");

		let result = repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})
			.unwrap();

		assert!(result.cloned_with.is_none(), "{result:?}");
		assert!(result.clone_error.is_some(), "{result:?}");
		let admin = registered_admin(&linked.join(".git")).unwrap().unwrap();
		assert!(fs::symlink_metadata(admin.join("index")).unwrap().is_file());
		assert_eq!(fs::read(&victim).unwrap(), victim_bytes);
		assert_eq!(git(&linked, &["status", "--porcelain"]), "");
	}

	/// `.git/worktrees` planted as a link to a directory outside the
	/// repository fails `worktree_add` before any admin file is written there.
	#[cfg(unix)]
	#[test]
	fn worktree_add_refuses_a_planted_worktrees_link() {
		for clone in [WorktreeClone::Off, WorktreeClone::Auto] {
			let (temp, repo) = fixture();
			let outside = tempfile::tempdir().unwrap();
			std::os::unix::fs::symlink(outside.path(), temp.path().join(".git/worktrees")).unwrap();
			let linked_dir = tempfile::tempdir().unwrap();
			let linked = linked_dir.path().join("linked");

			let result = repo.worktree_add(&linked, "main", WorktreeAddOptions {
				detach: true,
				clone,
				keep_changes: false,
			});

			let error = result.unwrap_err().to_string();
			assert!(error.contains("is not a directory"), "{clone:?}: {error}");
			let written: Vec<_> = fs::read_dir(outside.path()).unwrap().collect();
			assert!(written.is_empty(), "{clone:?}: {written:?}");
		}
	}

	/// The admin dir must resolve inside the repository: a `worktrees` that
	/// is a link (swapped in after the type check) fails, a real one passes.
	#[cfg(unix)]
	#[test]
	fn create_admin_dir_refuses_one_resolving_outside_the_repository() {
		let common = tempfile::tempdir().unwrap();
		let outside = tempfile::tempdir().unwrap();
		let worktrees = common.path().join("worktrees");
		std::os::unix::fs::symlink(outside.path(), &worktrees).unwrap();
		assert!(create_admin_dir(common.path(), &worktrees, "x").is_err());

		fs::remove_file(&worktrees).unwrap();
		fs::create_dir(&worktrees).unwrap();
		let admin = create_admin_dir(common.path(), &worktrees, "x").unwrap();
		assert_eq!(admin, worktrees.join("x"));
		assert!(fs::symlink_metadata(&admin).unwrap().is_dir());
	}

	/// An admin name taken by a dangling link is skipped, not created through
	/// the link.
	#[cfg(unix)]
	#[test]
	fn worktree_add_skips_an_admin_name_taken_by_a_dangling_link() {
		let (temp, repo) = fixture();
		let outside = tempfile::tempdir().unwrap();
		let missing = outside.path().join("missing");
		fs::create_dir(temp.path().join(".git/worktrees")).unwrap();
		std::os::unix::fs::symlink(&missing, temp.path().join(".git/worktrees/linked")).unwrap();
		let linked_dir = tempfile::tempdir().unwrap();
		let linked = linked_dir.path().join("linked");

		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
			})
			.unwrap();

		let admin = registered_admin(&linked.join(".git")).unwrap().unwrap();
		assert_eq!(admin.file_name().unwrap(), "linked1");
		assert!(fs::symlink_metadata(&missing).is_err());
	}

	/// A worktree `HEAD` that is a link or a FIFO checks out nothing, without
	/// blocking; a regular one does.
	#[cfg(unix)]
	#[test]
	fn branch_is_checked_out_ignores_planted_heads() {
		let (temp, repo) = fixture();
		let repo = std::sync::Arc::new(repo);
		let common = temp.path().join(".git");
		let outside = tempfile::tempdir().unwrap();
		let victim = outside.path().join("victim");
		fs::write(&victim, "ref: refs/heads/linked\n").unwrap();
		let admin = common.join("worktrees/x");
		fs::create_dir_all(&admin).unwrap();
		let checked_out = |name: &'static str| {
			let repo = std::sync::Arc::clone(&repo);
			without_blocking(move || repo.branch_is_checked_out(name).unwrap())
		};

		assert!(checked_out("refs/heads/main"));
		fs::write(admin.join("HEAD"), "ref: refs/heads/linked\n").unwrap();
		assert!(checked_out("refs/heads/linked"));

		fs::remove_file(admin.join("HEAD")).unwrap();
		std::os::unix::fs::symlink(&victim, admin.join("HEAD")).unwrap();
		assert!(!checked_out("refs/heads/linked"), "symlink followed");

		fs::remove_file(admin.join("HEAD")).unwrap();
		mkfifo(&admin.join("HEAD"));
		assert!(!checked_out("refs/heads/linked"), "fifo");
	}

	/// `worktree_prune` drops an entry whose `gitdir` names a vanished
	/// worktree and keeps one whose `gitdir` is a link or a FIFO, without
	/// blocking on it.
	#[cfg(unix)]
	#[test]
	fn worktree_prune_skips_planted_gitdir_entries() {
		let (temp, repo) = fixture();
		let worktrees = temp.path().join(".git/worktrees");
		let outside = tempfile::tempdir().unwrap();
		let gone = format!("{}\n", outside.path().join("gone/.git").display());
		let victim = outside.path().join("victim");
		fs::write(&victim, &gone).unwrap();
		for name in ["stale", "linked", "fifo"] {
			fs::create_dir_all(worktrees.join(name)).unwrap();
		}
		fs::write(worktrees.join("stale/gitdir"), &gone).unwrap();
		std::os::unix::fs::symlink(&victim, worktrees.join("linked/gitdir")).unwrap();
		mkfifo(&worktrees.join("fifo/gitdir"));

		let repo = std::sync::Arc::new(repo);
		let pruning = std::sync::Arc::clone(&repo);
		without_blocking(move || pruning.worktree_prune().unwrap());

		assert!(!worktrees.join("stale").exists());
		assert!(worktrees.join("linked").exists());
		assert!(worktrees.join("fifo").exists());
	}

	/// `.git/worktrees` planted as a link to a host directory prunes nothing
	/// there; the subdirectory and its file survive.
	#[cfg(unix)]
	#[test]
	fn worktree_prune_ignores_a_planted_worktrees_link() {
		let (temp, repo) = fixture();
		let outside = tempfile::tempdir().unwrap();
		fs::create_dir(outside.path().join("project")).unwrap();
		fs::write(outside.path().join("project/file"), "host\n").unwrap();
		std::os::unix::fs::symlink(outside.path(), temp.path().join(".git/worktrees")).unwrap();

		repo.worktree_prune().unwrap();

		assert_eq!(fs::read_to_string(outside.path().join("project/file")).unwrap(), "host\n");
	}

	/// Inside a real `.git/worktrees`, `worktree_prune` removes a link entry
	/// itself without entering it and leaves a plain file alone.
	#[cfg(unix)]
	#[test]
	fn worktree_prune_unlinks_link_entries_and_skips_files() {
		let (temp, repo) = fixture();
		let worktrees = temp.path().join(".git/worktrees");
		fs::create_dir(&worktrees).unwrap();
		let outside = tempfile::tempdir().unwrap();
		fs::create_dir(outside.path().join("sub")).unwrap();
		fs::write(outside.path().join("sub/file"), "host\n").unwrap();
		std::os::unix::fs::symlink(outside.path(), worktrees.join("link")).unwrap();
		fs::write(worktrees.join("file"), "x\n").unwrap();

		repo.worktree_prune().unwrap();

		assert!(fs::symlink_metadata(worktrees.join("link")).is_err());
		assert_eq!(fs::read_to_string(outside.path().join("sub/file")).unwrap(), "host\n");
		assert_eq!(fs::read_to_string(worktrees.join("file")).unwrap(), "x\n");
	}

	/// Add a detached linked worktree at `linked`, then move `.git/worktrees`
	/// under `outside` and plant a link to it in its place, as contained code
	/// could. Returns the moved admin dir, which also holds `keep/file`.
	#[cfg(unix)]
	fn admin_behind_a_planted_worktrees_link(
		temp: &Path,
		repo: &GitRepo,
		linked: &Path,
		outside: &Path,
	) -> PathBuf {
		repo
			.worktree_add(linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
			})
			.unwrap();
		let name = registered_admin(&linked.join(".git")).unwrap().unwrap();
		let common = temp.join(".git");
		let moved = outside.join("worktrees");
		fs::rename(common.join("worktrees"), &moved).unwrap();
		std::os::unix::fs::symlink(&moved, common.join("worktrees")).unwrap();
		let admin = moved.join(name.file_name().unwrap());
		fs::write(admin.join("commondir"), format!("{}\n", common.display())).unwrap();
		fs::create_dir(admin.join("keep")).unwrap();
		fs::write(admin.join("keep/file"), "host\n").unwrap();
		admin
	}

	/// `worktree_remove` fails on an admin dir reached through a planted
	/// `.git/worktrees` link, before deleting anything.
	#[cfg(unix)]
	#[test]
	fn worktree_remove_refuses_an_admin_dir_behind_a_planted_worktrees_link() {
		let (temp, repo) = fixture();
		let outside = tempfile::tempdir().unwrap();
		let linked_dir = tempfile::tempdir().unwrap();
		let linked = linked_dir.path().join("linked");
		let admin =
			admin_behind_a_planted_worktrees_link(temp.path(), &repo, &linked, outside.path());

		assert!(repo.worktree_remove(&linked, true).is_err());

		assert_eq!(fs::read_to_string(admin.join("keep/file")).unwrap(), "host\n");
		assert!(linked.join(".git").is_file());
	}

	/// `detach_git_dir` fails on an admin dir reached through a planted
	/// `.git/worktrees` link, before touching the worktree's `.git`.
	#[cfg(unix)]
	#[test]
	fn detach_git_dir_refuses_an_admin_dir_behind_a_planted_worktrees_link() {
		let (temp, repo) = fixture();
		let outside = tempfile::tempdir().unwrap();
		let linked_dir = tempfile::tempdir().unwrap();
		let linked = linked_dir.path().join("linked");
		let admin =
			admin_behind_a_planted_worktrees_link(temp.path(), &repo, &linked, outside.path());
		let pointer = fs::read(linked.join(".git")).unwrap();
		let common = fs::canonicalize(temp.path().join(".git")).unwrap();

		assert!(detach_git_dir(&linked, &common).is_err());

		assert_eq!(fs::read_to_string(admin.join("keep/file")).unwrap(), "host\n");
		assert_eq!(fs::read(linked.join(".git")).unwrap(), pointer);
	}

	/// The failed-add cleanup removes the worktree but not an admin dir
	/// reached through a planted `.git/worktrees` link.
	#[cfg(unix)]
	#[test]
	fn cleanup_worktree_add_keeps_an_admin_dir_behind_a_planted_worktrees_link() {
		let temp = tempfile::tempdir().unwrap();
		let outside = tempfile::tempdir().unwrap();
		let common = temp.path().join("common");
		fs::create_dir(&common).unwrap();
		std::os::unix::fs::symlink(outside.path(), common.join("worktrees")).unwrap();
		let linked = temp.path().join("linked");
		fs::create_dir(&linked).unwrap();
		let admin = outside.path().join("linked");
		fs::create_dir_all(admin.join("keep")).unwrap();
		fs::write(admin.join("keep/file"), "host\n").unwrap();
		fs::write(admin.join("gitdir"), format!("{}\n", linked.join(".git").display())).unwrap();
		let pointer = format!("gitdir: {}\n", common.join("worktrees/linked").display());
		fs::write(linked.join(".git"), pointer).unwrap();

		cleanup_worktree_add(&linked, &common);

		assert!(!linked.exists());
		assert_eq!(fs::read_to_string(admin.join("keep/file")).unwrap(), "host\n");
	}

	/// `admin_dir` accepts a real directory under a real `worktrees` and
	/// refuses a link entry, a path whose parent resolves elsewhere (even when
	/// `worktrees` holds an entry of the same name), `..`, and a `worktrees`
	/// that is a link.
	#[cfg(unix)]
	#[test]
	fn admin_dir_accepts_only_a_real_directory_under_a_real_worktrees() {
		let common = tempfile::tempdir().unwrap();
		let outside = tempfile::tempdir().unwrap();
		let worktrees = common.path().join("worktrees");
		fs::create_dir_all(worktrees.join("real")).unwrap();
		fs::create_dir(worktrees.join("x")).unwrap();
		fs::create_dir(outside.path().join("x")).unwrap();
		std::os::unix::fs::symlink(outside.path().join("x"), worktrees.join("link")).unwrap();
		std::os::unix::fs::symlink(outside.path(), common.path().join("elsewhere")).unwrap();

		let admin = admin_dir(common.path(), &worktrees.join("real"), "test").unwrap();
		assert_eq!(admin, worktrees.join("real"));
		assert!(admin_dir(common.path(), &worktrees.join("link"), "test").is_err());
		assert!(admin_dir(common.path(), &common.path().join("elsewhere/x"), "test").is_err());
		assert!(admin_dir(common.path(), &worktrees.join(".."), "test").is_err());

		fs::remove_dir_all(&worktrees).unwrap();
		std::os::unix::fs::symlink(outside.path(), &worktrees).unwrap();
		assert!(admin_dir(common.path(), &worktrees.join("x"), "test").is_err());
	}

	/// `config_set` keeps a private repository config private, and updates a
	/// symlinked one through the link, as `git config` does.
	#[cfg(unix)]
	#[test]
	fn config_set_keeps_the_config_mode_and_link() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		let config = temp.path().join(".git/config");
		fs::set_permissions(&config, fs::Permissions::from_mode(0o600)).unwrap();
		repo.config_set("omp.first", "one").unwrap();
		assert_eq!(fs::metadata(&config).unwrap().permissions().mode() & 0o7777, 0o600);
		assert_eq!(git(temp.path(), &["config", "omp.first"]), "one");

		let elsewhere = tempfile::tempdir().unwrap();
		let target = elsewhere.path().join("config");
		fs::rename(&config, &target).unwrap();
		std::os::unix::fs::symlink(&target, &config).unwrap();
		repo.config_set("omp.second", "two").unwrap();
		assert!(fs::symlink_metadata(&config).unwrap().is_symlink());
		assert!(
			fs::read_to_string(&target)
				.unwrap()
				.contains("second = two")
		);
		assert_eq!(git(temp.path(), &["config", "omp.second"]), "two");
	}
}
