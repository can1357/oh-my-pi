//! Patch application, hunk staging, stash, and cherry-pick for
//! [`GitRepo`](super::GitRepo).
//!
//! Patch joins deliberately preserve binary-patch terminators (issue #8899).
//! Cherry-picks are fail-clean: unlike `git cherry-pick`, conflicts do not put
//! markers or unmerged entries in the checkout, and only the picked paths are
//! rewritten — the pick is refused when one of them carries local changes,
//! while unrelated dirty paths stay as they are. Stash pop is likewise
//! preflighted so a rejected restore leaves no trace (issue #4175).

use std::{
	collections::{BTreeMap, BTreeSet},
	fs,
	ops::Bound,
	path::{Component, Path, PathBuf},
};

use gix::{
	bstr::{BStr, BString, ByteSlice},
	index::entry::{Flags, Mode, Stage, Stat},
	merge::{
		blob::{BuiltinDriver, Platform, Resolution, ResourceKind, pipeline::Mode as PipelineMode},
		tree::TreatAsUnresolved,
	},
	objs::tree::EntryKind,
	refs::transaction::PreviousValue,
	worktree::stack::state::attributes::Source,
};

use super::{
	GitRepo,
	diff::push_sparse_dir,
	filter::WorktreeFilter,
	mutate::update_reference,
	open::{load_index_at, load_index_or_head, lock_index, status_with_index, write_index_to_lock},
};
use crate::{
	error::{Error, Result},
	types::{ApplyOptions, DiffOptions, HunkSelection, HunkSelectionError, HunkSpec},
};

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileEntry {
	id:            gix::ObjectId,
	mode:          Mode,
	/// Index entry carries git's intent-to-add flag (`git add -N`): the path
	/// is promised but has no staged content yet.
	intent_to_add: bool,
}
impl FileEntry {
	const fn new(id: gix::ObjectId, mode: Mode) -> Self {
		Self { id, mode, intent_to_add: false }
	}
}

#[derive(Clone, Debug)]
struct FilePatch {
	old_path: Option<String>,
	new_path: Option<String>,
	old_mode: Option<Mode>,
	new_mode: Option<Mode>,
	old_oid:  Option<String>,
	new_oid:  Option<String>,
	hunks:    Vec<Hunk>,
	binary:   Vec<BinaryBlock>,
	raw:      String,
}

#[derive(Clone, Debug)]
struct Hunk {
	old_start: usize,
	old_count: usize,
	new_start: usize,
	new_count: usize,
	lines:     Vec<HunkLine>,
	raw:       String,
}

#[derive(Clone, Debug)]
struct HunkLine {
	kind:       u8,
	data:       Vec<u8>,
	no_newline: bool,
}

#[derive(Clone, Debug)]
struct BinaryBlock {
	kind:    BinaryKind,
	size:    usize,
	encoded: Vec<String>,
}

#[derive(Clone, Copy, Debug)]
enum BinaryKind {
	Literal,
	Delta,
}

#[derive(Debug)]
enum ApplyFailure {
	Context(String),
	Invalid(String),
}

impl ApplyFailure {
	fn into_error(self) -> Error {
		let message = match self {
			Self::Context(message) | Self::Invalid(message) => message,
		};
		Error::PatchFailed { message }
	}
}

impl GitRepo {
	/// Apply a git-format patch to the worktree or index.
	pub fn apply_patch(&self, patch_text: &str, options: &ApplyOptions) -> Result<()> {
		if patch_text.trim().is_empty() {
			return Ok(());
		}
		let patches = parse_patch(patch_text).map_err(ApplyFailure::into_error)?;
		let repo = self.gix_objects()?;
		if options.cached {
			// Locked before the read: another git process writing the index in
			// between would otherwise have its entries overwritten by this map.
			let lock = lock_index(&repo, options.index_path.as_deref())?;
			let mut state = index_map_at(&repo, options.index_path.as_deref())?;
			apply_patches_to_map(&repo, &mut state, &patches, options)?;
			reject_file_directory_conflicts(&state, &patches, options.reverse)?;
			return write_index_map_at(&repo, &state, options.index_path.as_deref(), lock);
		}
		let mut filter = apply_filter(&repo, &patches, options.reverse)?;
		let mut state = patch_worktree_map(self, &repo, &mut filter, &patches, options.reverse)?;
		apply_patches_to_map(&repo, &mut state, &patches, options)?;
		write_patch_worktree(self, &repo, &mut filter, &patches, options.reverse, &state)
	}

	/// Check whether a patch applies without changing the index or worktree.
	pub fn can_apply_patch(&self, patch_text: &str, options: &ApplyOptions) -> Result<bool> {
		if patch_text.trim().is_empty() {
			return Ok(true);
		}
		let Ok(patches) = parse_patch(patch_text) else {
			return Ok(false);
		};
		let repo = self.gix_objects()?.with_object_memory();
		let mut state = if options.cached {
			index_map_at(&repo, options.index_path.as_deref())?
		} else {
			let mut filter = apply_filter(&repo, &patches, options.reverse)?;
			patch_worktree_map(self, &repo, &mut filter, &patches, options.reverse)?
		};
		let applied = apply_patches_to_map(&repo, &mut state, &patches, options).and_then(|()| {
			if options.cached {
				reject_file_directory_conflicts(&state, &patches, options.reverse)
			} else {
				Ok(())
			}
		});
		match applied {
			Ok(()) => Ok(true),
			Err(Error::PatchFailed { .. } | Error::Conflict { .. }) => Ok(false),
			Err(err) => Err(err),
		}
	}

	/// Prepare the shared index before publishing a selective commit. The
	/// caller holds the returned lock across the HEAD compare-and-swap; there is
	/// none when the index stays as it is.
	/// Each path is settled by itself, by merging what the commit does to it
	/// into its staged entry; `selected_tree` is the commit before its hooks.
	pub(super) fn prepare_commit_index(
		repo: &gix::Repository,
		parent_tree: gix::ObjectId,
		selected_tree: gix::ObjectId,
		committed_tree: gix::ObjectId,
	) -> Result<(Option<gix::lock::File>, Vec<String>)> {
		if parent_tree == committed_tree && selected_tree == committed_tree {
			return Ok((None, Vec::new()));
		}
		let lock = lock_index(repo, None).map_err(|err| {
			Error::backend("git commit: could not lock the shared index; commit not published", err)
		})?;
		let mut index = load_index_or_head(repo, "git commit read shared index")?;
		super::mutate::reject_unmerged_index(&index, "git commit")?;
		let parent = tree_index(repo, parent_tree)?;
		let committed = tree_index(repo, committed_tree)?;
		let before_hooks = (selected_tree != committed_tree)
			.then(|| tree_index(repo, selected_tree))
			.transpose()?;
		let (parent, committed) = (index_files(&parent), index_files(&committed));
		let before_hooks = before_hooks.as_deref().map(index_files);
		let selection = before_hooks.as_ref().unwrap_or(&committed);
		let changed: BTreeSet<&BStr> = parent
			.keys()
			.chain(selection.keys())
			.chain(committed.keys())
			.copied()
			.filter(|path| {
				let entry = committed.get(path);
				parent.get(path) != entry || selection.get(path) != entry
			})
			.collect();
		let expanded = expand_sparse_dirs(repo, &mut index, parent_tree, &changed)?;
		let mut state = index_files(&index);
		// The files of the directories that stay collapsed are staged as they
		// are in the parent.
		for entry in index
			.entries()
			.iter()
			.filter(|entry| entry.mode.is_sparse())
		{
			let dir = entry.path(&index);
			state.remove(dir);
			let files = parent
				.range(dir..)
				.take_while(|(path, _)| path.starts_with(dir));
			state.extend(files.map(|(path, entry)| (*path, entry.clone())));
		}
		// Fails the commit only if a file has to be merged.
		let cache = &mut merge_cache(repo, &index);
		let mut settled = BTreeMap::new();
		let mut notes = BTreeMap::new();
		for path in changed {
			// `git add -N` only promises a path: nothing is staged there.
			let staged = state.get(path).filter(|entry| !entry.intent_to_add);
			let (base, selected, committed_entry) =
				(parent.get(path), selection.get(path), committed.get(path));
			if staged == committed_entry {
				continue;
			}
			let result = if let Some(entry) = staged
					&& staged != base
					// The selection or a hook made the move.
					&& [selection, &committed]
						.into_iter()
						.any(|tree| is_same_move(path, entry, &state, &parent, tree))
			{
				committed_entry.cloned()
			} else {
				// A file the selection only moved here has no change that could
				// conflict with other work on it.
				let moved = staged.is_some()
					&& base.is_none()
					&& parent
						.iter()
						.any(|(source, old)| Some(old) == selected && !selection.contains_key(source));
				let base = if moved { selected } else { base };
				let merged =
					merge_entry(repo, cache, path, base, staged, selected).and_then(|merged| {
						match merge_entry(repo, cache, path, selected, merged.as_ref(), committed_entry) {
							Err(Error::Conflict { .. }) if committed_entry.is_some() => Ok(merged),
							result => result,
						}
					});
				match merged {
					// Not even the hooks' changes: they may need the selection.
					Err(Error::Conflict { .. }) => staged.cloned(),
					merged => merged?,
				}
			};
			if result.as_ref() != committed_entry {
				notes.insert(
					path,
					format!(
						"{path}: the shared index still holds someone else's staged changes to it; \
						 inspect `git diff --cached` before committing it."
					),
				);
			}
			if result.as_ref() != staged {
				// A file outside the sparse checkout would look deleted there
				// without this flag.
				let skipped = expanded.iter().any(|dir| path.starts_with(dir))
					|| index
						.entry_by_path(path)
						.is_some_and(|entry| entry.flags.contains(Flags::SKIP_WORKTREE));
				let flags = if skipped {
					Flags::EXTENDED | Flags::SKIP_WORKTREE
				} else {
					Flags::empty()
				};
				settled.insert(path, result.map(|entry| (entry, flags)));
			}
		}
		if settled.is_empty() {
			return Ok((None, notes.into_values().collect()));
		}
		index.remove_entries(|_, path, _| settled.contains_key(path));
		// The index written here is newer, so racy stats are dropped, as in
		// `prepare_index_map`. Nothing else changes in the entries that stay.
		let racy_from = index.timestamp();
		for entry in index.entries_mut() {
			if entry.stat.is_racy(racy_from, Default::default()) {
				entry.stat = Stat::default();
			}
		}
		settled.retain(|path, entry| {
			let mut parents = path.find_iter("/").map(|at| path[..at].as_bstr());
			let blocked = entry.is_some()
				&& (index.path_is_directory(path)
					|| parents.any(|dir| index.entry_by_path(dir).is_some()));
			if blocked {
				notes.insert(
					path,
					format!(
						"{path}: committed, but missing from the shared index because someone else's \
						 staged changes are in its way; the next `git commit` deletes it unless you \
						 stage it again."
					),
				);
			}
			!blocked
		});
		for (path, entry) in settled {
			if let Some((FileEntry { id, mode, .. }, flags)) = entry {
				index.dangerously_push_entry(Stat::default(), id, flags, mode, path);
			}
		}
		index.sort_entries();
		index.remove_tree();
		let lock = write_index_to_lock(&index, lock, Default::default(), "git write index")?;
		Ok((Some(lock), notes.into_values().collect()))
	}

	/// Stage selected hunks from a supplied or freshly generated worktree diff.
	pub fn stage_hunks(&self, selections: &[HunkSelection], raw_diff: Option<&str>) -> Result<()> {
		if selections.is_empty() {
			return Ok(());
		}
		let owned;
		let raw_diff = if let Some(raw_diff) = raw_diff {
			raw_diff
		} else {
			owned = self.diff_text(&DiffOptions::default())?;
			&owned
		};
		let files = parse_patch(raw_diff).map_err(ApplyFailure::into_error)?;
		let mut by_path = BTreeMap::new();
		for file in &files {
			if let Some(path) = file.new_path.as_ref().or(file.old_path.as_ref()) {
				by_path.insert(path.as_str(), file);
			}
		}
		let mut parts = Vec::with_capacity(selections.len());
		for selection in selections {
			let Some(file) = by_path.get(selection.path.as_str()) else {
				return Err(Error::PatchFailed {
					message: format!("No diff found for {}", selection.path),
				});
			};
			if !file.binary.is_empty() {
				if !matches!(selection.hunks, HunkSpec::All) {
					return Err(Error::PatchFailed {
						message: format!("Cannot select hunks for binary file {}", selection.path),
					});
				}
				parts.push(file.raw.clone());
				continue;
			}
			if matches!(selection.hunks, HunkSpec::All) {
				parts.push(file.raw.clone());
				continue;
			}
			let selected = select_hunks(file, &selection.hunks);
			if selected.is_empty() {
				return Err(Error::PatchFailed {
					message: format!("No hunks selected for {}", selection.path),
				});
			}
			let header = extract_file_header(&file.raw);
			let mut part = header.to_owned();
			for hunk in selected {
				if !part.ends_with('\n') {
					part.push('\n');
				}
				part.push_str(&hunk.raw);
			}
			parts.push(part);
		}
		let patch = join_patches(&parts);
		self.apply_patch(&patch, &ApplyOptions {
			cached:     true,
			index_path: None,
			reverse:    false,
			three_way:  false,
		})
	}

	/// Cherry-pick one commit with a fail-clean three-way tree merge.
	pub fn cherry_pick(&self, rev: &str) -> Result<()> {
		let repo = self.gix()?;
		let picked_id = repo
			.rev_parse_single(rev)
			.map_err(|err| Error::backend("git cherry-pick resolve", err))?
			.detach();
		let picked = repo
			.find_commit(picked_id)
			.map_err(|err| Error::backend("git cherry-pick commit", err))?;
		let parent_id = picked.parent_ids().next().map(|id| id.detach());
		let head = repo
			.head_commit()
			.map_err(|err| Error::backend("git cherry-pick HEAD", err))?;
		let head_id = head.id().detach();
		let head_tree = head
			.tree_id()
			.map_err(|err| Error::backend("git cherry-pick HEAD tree", err))?;
		let parent_tree = if let Some(parent_id) = parent_id {
			repo
				.find_commit(parent_id)
				.map_err(|err| Error::backend("git cherry-pick parent", err))?
				.tree_id()
				.map_err(|err| Error::backend("git cherry-pick parent tree", err))?
				.detach()
		} else {
			repo.empty_tree().id().detach()
		};
		let picked_tree = picked
			.tree_id()
			.map_err(|err| Error::backend("git cherry-pick picked tree", err))?;
		let options = repo
			.tree_merge_options()
			.map_err(|err| Error::backend("git cherry-pick options", err))?;
		let labels = gix::merge::blob::builtin_driver::text::Labels {
			ancestor: Some("base".into()),
			current:  Some("HEAD".into()),
			other:    Some(rev.into()),
		};
		let mut outcome = repo
			.merge_trees(parent_tree, head_tree, picked_tree, labels, options)
			.map_err(|err| Error::backend("git cherry-pick merge", err))?;
		if outcome.has_unresolved_conflicts(TreatAsUnresolved::default()) {
			return Err(Error::Conflict { paths: Vec::new() });
		}
		let merged_tree = outcome
			.tree
			.write()
			.map_err(|err| Error::backend("git cherry-pick write tree", err))?
			.detach();
		if merged_tree == head_tree.detach() {
			return Err(Error::EmptyCherryPick { sha: picked_id.to_string() });
		}
		let head_map = tree_map(&repo, head_tree.detach())?;
		let merged = tree_map(&repo, merged_tree)?;
		let changed: BTreeSet<String> = head_map
			.keys()
			.chain(merged.keys())
			.filter(|path| head_map.get(*path) != merged.get(*path))
			.cloned()
			.collect();
		let unstaged = unstaged_changed_paths(&repo, &head_map, &changed)?;
		let mut filter = WorktreeFilter::staging(&repo, "git cherry-pick")?;
		// Picked paths with unstaged edits get `HEAD + edits + pick` in the
		// worktree, merged the same fail-clean way as the pick itself.
		let local_map;
		let worktree = if unstaged.is_empty() {
			&merged
		} else {
			let mut editor = repo
				.find_tree(head_tree)
				.map_err(|err| Error::backend("git cherry-pick HEAD tree", err))?
				.edit()
				.map_err(|err| Error::backend("git cherry-pick edit tree", err))?;
			for path in &unstaged {
				let mode = head_map.get(path).map_or(Mode::FILE, |entry| entry.mode);
				match read_worktree_entry(self, &mut filter, path, mode)? {
					Some((bytes, mode)) => {
						let id = repo
							.write_blob(bytes)
							.map_err(|err| Error::backend("git hash worktree blob", err))?
							.detach();
						editor
							.upsert(path.as_str(), entry_kind(mode), id)
							.map_err(|err| Error::backend("git cherry-pick edit tree", err))?;
					},
					None => {
						editor
							.remove(path.as_str())
							.map_err(|err| Error::backend("git cherry-pick edit tree", err))?;
					},
				}
			}
			let local_tree = editor
				.write()
				.map_err(|err| Error::backend("git cherry-pick write tree", err))?
				.detach();
			let labels = gix::merge::blob::builtin_driver::text::Labels {
				ancestor: Some("HEAD".into()),
				current:  Some("local changes".into()),
				other:    Some(rev.into()),
			};
			let options = repo
				.tree_merge_options()
				.map_err(|err| Error::backend("git cherry-pick options", err))?;
			let mut local = repo
				.merge_trees(head_tree, local_tree, merged_tree, labels, options)
				.map_err(|err| Error::backend("git cherry-pick merge", err))?;
			if local.has_unresolved_conflicts(TreatAsUnresolved::default()) {
				return Err(overwrite_error(&unstaged));
			}
			let tree = local
				.tree
				.write()
				.map_err(|err| Error::backend("git cherry-pick write tree", err))?
				.detach();
			local_map = tree_map(&repo, tree)?;
			&local_map
		};
		let author = picked
			.author()
			.map_err(|err| Error::backend("git cherry-pick author", err))?;
		let committer = repo
			.committer()
			.ok_or_else(|| Error::backend("git cherry-pick", "committer identity is not configured"))?
			.map_err(|err| Error::backend("git cherry-pick committer", err))?;
		let message = picked
			.message_raw()
			.map_err(|err| Error::backend("git cherry-pick message", err))?
			.to_str_lossy();
		repo
			.commit_as(committer, author, "HEAD", message.as_ref(), merged_tree, [head_id])
			.map_err(|err| Error::backend("git cherry-pick commit", err))?;
		checkout_changed_paths(self, &repo, &mut filter, &merged, worktree, &changed, &unstaged)
	}

	/// Clear cherry-pick state; fail-clean single-commit picks create none.
	pub const fn cherry_pick_abort(&self) -> Result<()> {
		Ok(())
	}

	/// Skip cherry-pick state; single-commit picks have no sequencer.
	pub const fn cherry_pick_skip(&self) -> Result<()> {
		Ok(())
	}

	/// Stash index, tracked worktree changes, and untracked files.
	pub fn stash_push(&self, message: Option<&str>) -> Result<bool> {
		let repo = self.gix()?;
		let head = repo
			.head_commit()
			.map_err(|err| Error::backend("git stash HEAD", err))?;
		let head_id = head.id().detach();
		let head_tree = head
			.tree_id()
			.map_err(|err| Error::backend("git stash HEAD tree", err))?
			.detach();
		let head_map = tree_map(&repo, head_tree)?;
		let index = index_map(&repo)?;
		let mut filter = WorktreeFilter::staging(&repo, "git stash")?;
		let tracked_worktree = tracked_worktree_map(self, &repo, &mut filter, &index)?;
		let untracked = untracked_worktree_map(self, &repo, &mut filter, &index)?;
		if index == head_map && tracked_worktree == index && untracked.is_empty() {
			return Ok(false);
		}
		let index_tree = write_tree_map(&repo, &index)?;
		let worktree_tree = write_tree_map(&repo, &tracked_worktree)?;
		let untracked_tree = write_tree_map(&repo, &untracked)?;
		let label = message.unwrap_or("WIP");
		let index_commit = repo
			.new_commit(format!("index on HEAD: {label}"), index_tree, [head_id])
			.map_err(|err| Error::backend("git stash index commit", err))?;
		let untracked_commit = repo
			.new_commit("untracked files on HEAD", untracked_tree, std::iter::empty::<gix::ObjectId>())
			.map_err(|err| Error::backend("git stash untracked commit", err))?;
		let stash_commit = repo
			.new_commit(label, worktree_tree, [
				head_id,
				index_commit.id().detach(),
				untracked_commit.id().detach(),
			])
			.map_err(|err| Error::backend("git stash commit", err))?;
		update_stash_ref(
			&repo,
			stash_commit.id().detach(),
			PreviousValue::Any,
			format!("On HEAD: {label}"),
			true,
		)?;
		write_worktree_map(self, &repo, &mut filter, &tracked_worktree, &head_map)?;
		write_index_map(&repo, &head_map)?;
		for path in untracked.keys() {
			remove_worktree_path(self, path)?;
		}
		Ok(true)
	}

	/// Try to pop the top stash without leaving partial conflict state.
	pub fn stash_try_pop(&self, reinstate_index: bool) -> Result<bool> {
		let repo = self.gix()?;
		let Some(stash_ref) = repo
			.try_find_reference("refs/stash")
			.map_err(|err| Error::backend("git stash resolve", err))?
		else {
			return Ok(false);
		};
		let stash_id = stash_ref.id().detach();
		let stash_log = fs::read(self.info().common_dir.join("logs/refs/stash")).ok();
		let stash = repo
			.find_commit(stash_id)
			.map_err(|err| Error::backend("git stash commit", err))?;
		let parents: Vec<_> = stash.parent_ids().map(|id| id.detach()).collect();
		if parents.len() < 2 {
			return Err(Error::backend("git stash pop", "stash commit has fewer than two parents"));
		}
		let base = repo
			.find_commit(parents[0])
			.map_err(|err| Error::backend("git stash base", err))?;
		let base_tree = base
			.tree_id()
			.map_err(|err| Error::backend("git stash base tree", err))?
			.detach();
		let stash_tree = stash
			.tree_id()
			.map_err(|err| Error::backend("git stash tree", err))?
			.detach();
		let current_index = index_map(&repo)?;
		let mut filter = WorktreeFilter::staging(&repo, "git stash")?;
		let current_worktree = tracked_worktree_map(self, &repo, &mut filter, &current_index)?;
		let current_tree = write_tree_map(&repo, &current_worktree)?;
		let Some(merged_worktree) = merge_tree_maps(&repo, base_tree, current_tree, stash_tree)?
		else {
			return Ok(false);
		};
		let merged_index = if reinstate_index {
			let stash_index = repo
				.find_commit(parents[1])
				.map_err(|err| Error::backend("git stash index", err))?;
			let stash_index_tree = stash_index
				.tree_id()
				.map_err(|err| Error::backend("git stash index tree", err))?
				.detach();
			let current_index_tree = write_tree_map(&repo, &current_index)?;
			let Some(merged) =
				merge_tree_maps(&repo, base_tree, current_index_tree, stash_index_tree)?
			else {
				return Ok(false);
			};
			Some(merged)
		} else {
			None
		};
		let untracked = if let Some(parent) = parents.get(2) {
			let untracked_commit = repo
				.find_commit(*parent)
				.map_err(|err| Error::backend("git stash untracked", err))?;
			let tree = untracked_commit
				.tree_id()
				.map_err(|err| Error::backend("git stash untracked tree", err))?;
			tree_map(&repo, tree.detach())?
		} else {
			BTreeMap::new()
		};
		for path in untracked.keys() {
			if self.root().join(path).symlink_metadata().is_ok() {
				return Ok(false);
			}
		}
		write_worktree_map(self, &repo, &mut filter, &current_worktree, &merged_worktree)?;
		for (path, entry) in &untracked {
			write_worktree_entry(self, &repo, &mut filter, path, entry)?;
		}
		if let Some(merged_index) = merged_index {
			write_index_map(&repo, &merged_index)?;
		}
		drop_stash(self, &repo, &stash_ref, stash_id, stash_log.as_deref())?;
		Ok(true)
	}
}

/// Join patch parts verbatim, adding one final newline only when absent.
pub fn join_patches(parts: &[String]) -> String {
	let capacity = parts
		.iter()
		.map(|part| part.len() + usize::from(!part.ends_with('\n')))
		.sum();
	let mut joined = String::with_capacity(capacity);
	for part in parts {
		joined.push_str(part);
		if !part.ends_with('\n') {
			joined.push('\n');
		}
	}
	joined
}

/// Validate hunk selections against a raw git diff.
pub fn validate_hunk_selections(
	raw_diff: &str,
	selections: &[HunkSelection],
) -> Vec<HunkSelectionError> {
	let Ok(files) = parse_patch(raw_diff) else {
		return Vec::new();
	};
	let mut by_path = BTreeMap::new();
	for file in &files {
		if let Some(path) = file.new_path.as_ref().or(file.old_path.as_ref()) {
			by_path.insert(path.as_str(), file);
		}
	}
	let mut errors = Vec::new();
	for selection in selections {
		let Some(file) = by_path.get(selection.path.as_str()) else {
			continue;
		};
		if matches!(selection.hunks, HunkSpec::All) {
			continue;
		}
		if !file.binary.is_empty() {
			errors.push(HunkSelectionError {
				path:    selection.path.clone(),
				message: format!("Cannot select hunks for binary file {}", selection.path),
			});
		} else if select_hunks(file, &selection.hunks).is_empty() {
			errors.push(HunkSelectionError {
				path:    selection.path.clone(),
				message: format!("No hunks selected for {}", selection.path),
			});
		}
	}
	errors
}

fn parse_patch(text: &str) -> std::result::Result<Vec<FilePatch>, ApplyFailure> {
	let starts: Vec<_> = text
		.match_indices("diff --git ")
		.filter(|(idx, _)| *idx == 0 || text.as_bytes()[idx - 1] == b'\n')
		.map(|(idx, _)| idx)
		.collect();
	if starts.is_empty() {
		return Err(ApplyFailure::Invalid("patch has no diff --git header".into()));
	}
	let mut files = Vec::with_capacity(starts.len());
	for (position, start) in starts.iter().copied().enumerate() {
		let end = starts.get(position + 1).copied().unwrap_or(text.len());
		files.push(parse_file_patch(&text[start..end])?);
	}
	Ok(files)
}

fn parse_file_patch(raw: &str) -> std::result::Result<FilePatch, ApplyFailure> {
	let lines: Vec<&str> = if raw.len() < 64 {
		raw.split_inclusive('\n').collect()
	} else {
		xutf::lines_str(raw, xutf::LineEnds::Lf)
			.map(|line| line.with_end())
			.collect()
	};
	let first = lines
		.first()
		.map_or_default(|line| line.trim_end_matches('\n'));
	let paths = first
		.strip_prefix("diff --git ")
		.ok_or_else(|| ApplyFailure::Invalid("invalid diff header".into()))?;
	let (old_path, new_path, ambiguous_header) = split_diff_paths(paths)?;
	let mut patch = FilePatch {
		old_path: Some(old_path),
		new_path: Some(new_path),
		old_mode: None,
		new_mode: None,
		old_oid:  None,
		new_oid:  None,
		hunks:    Vec::new(),
		binary:   Vec::new(),
		raw:      raw.to_owned(),
	};
	// Paths guessed from an ambiguous header stay untrusted until a record
	// that carries a whole path (`---`/`+++`, `rename from`/`rename to`)
	// confirms them; binary and mode-only patches have no such records.
	let mut paths_confirmed = !ambiguous_header;
	let mut index = 1;
	while index < lines.len() {
		let line = lines[index].trim_end_matches('\n');
		if let Some(value) = line.strip_prefix("old mode ") {
			patch.old_mode = parse_mode(value);
		} else if let Some(value) = line.strip_prefix("new mode ") {
			patch.new_mode = parse_mode(value);
		} else if let Some(value) = line.strip_prefix("new file mode ") {
			patch.old_path = None;
			patch.new_mode = parse_mode(value);
		} else if let Some(value) = line.strip_prefix("deleted file mode ") {
			patch.new_path = None;
			patch.old_mode = parse_mode(value);
		} else if let Some(value) = line.strip_prefix("rename from ") {
			patch.old_path = Some(decode_path(value)?);
			paths_confirmed = true;
		} else if let Some(value) = line.strip_prefix("rename to ") {
			patch.new_path = Some(decode_path(value)?);
			paths_confirmed = true;
		} else if let Some(value) = line.strip_prefix("index ") {
			let ids = value.split_whitespace().next().unwrap_or_default();
			if let Some((old, new)) = ids.split_once("..") {
				patch.old_oid = Some(old.to_owned());
				patch.new_oid = Some(new.to_owned());
			}
			if let Some(mode) = value.split_whitespace().nth(1).and_then(parse_mode) {
				patch.old_mode.get_or_insert(mode);
				patch.new_mode.get_or_insert(mode);
			}
		} else if let Some(value) = line.strip_prefix("--- ") {
			patch.old_path = parse_marker_path(value, 'a')?;
			paths_confirmed = true;
		} else if let Some(value) = line.strip_prefix("+++ ") {
			patch.new_path = parse_marker_path(value, 'b')?;
			paths_confirmed = true;
		} else if line.starts_with("@@") {
			let (hunk, next) = parse_hunk(&lines, index)?;
			patch.hunks.push(hunk);
			index = next;
			continue;
		} else if line == "GIT binary patch" {
			index += 1;
			while index < lines.len() {
				let header = lines[index].trim_end_matches('\n');
				let Some((kind, size)) = parse_binary_header(header) else {
					break;
				};
				index += 1;
				let mut encoded = Vec::new();
				while index < lines.len() {
					let data = lines[index].trim_end_matches('\n');
					if data.is_empty() {
						index += 1;
						break;
					}
					if parse_binary_header(data).is_some() {
						break;
					}
					encoded.push(data.to_owned());
					index += 1;
				}
				patch.binary.push(BinaryBlock { kind, size, encoded });
			}
			continue;
		}
		index += 1;
	}
	if !paths_confirmed {
		return Err(ApplyFailure::Invalid(
			"diff --git header paths are ambiguous and no ---/+++/rename record confirms them".into(),
		));
	}
	if patch.hunks.is_empty()
		&& patch.binary.is_empty()
		&& patch.old_path == patch.new_path
		&& patch.old_mode == patch.new_mode
	{
		return Err(ApplyFailure::Invalid("patch contains no change".into()));
	}
	Ok(patch)
}

/// Split the paths of a `diff --git a/<old> b/<new>` header into their
/// side-stripped forms.
///
/// Unquoted paths are written verbatim, spaces included, so the header cannot
/// always be split at one space. Quoted paths decode their C escapes; the
/// third value flags a first-space guess that records carrying whole paths
/// (`---`/`+++`, `rename from`/`rename to`) must confirm before applying.
fn split_diff_paths(paths: &str) -> std::result::Result<(String, String, bool), ApplyFailure> {
	if let Some(quoted) = paths.strip_prefix('"') {
		// A quoted first name ends at its closing quote, so the remainder is
		// the second name and the split cannot be ambiguous.
		let (old, rest) = parse_quoted_path(quoted)?;
		let rest = rest.trim_start_matches(' ');
		let new = if let Some(quoted) = rest.strip_prefix('"') {
			let (new, tail) = parse_quoted_path(quoted)?;
			if !tail.is_empty() {
				return Err(ApplyFailure::Invalid("trailing bytes after quoted path".into()));
			}
			new
		} else if rest.is_empty() {
			return Err(ApplyFailure::Invalid("diff header lacks the second path".into()));
		} else {
			rest.to_owned()
		};
		return Ok((strip_side_path(&old, 'a'), strip_side_path(&new, 'b'), false));
	}
	if let Some(quote) = paths.find('"') {
		// The first name is unquoted, so a quote can only open the second one.
		let separator = quote
			.checked_sub(1)
			.filter(|separator| paths.as_bytes()[*separator] == b' ')
			.ok_or_else(|| ApplyFailure::Invalid("quoted path lacks a separator".into()))?;
		let (new, tail) = parse_quoted_path(&paths[quote + 1..])?;
		if !tail.is_empty() {
			return Err(ApplyFailure::Invalid("trailing bytes after quoted path".into()));
		}
		return Ok((strip_side_path(&paths[..separator], 'a'), strip_side_path(&new, 'b'), false));
	}
	if let Some((old, new)) = split_unquoted_paths(paths) {
		return Ok((old, new, false));
	}
	let (old_token, new_token) = paths
		.split_once(' ')
		.ok_or_else(|| ApplyFailure::Invalid("invalid diff paths".into()))?;
	Ok((
		strip_side_path(old_token, 'a'),
		strip_side_path(new_token, 'b'),
		// The first token ends at the first space, so only the remainder can
		// still be ambiguous.
		new_token.contains(' '),
	))
}

/// Split an unquoted `a/<old> b/<new>` payload at its separator space:
/// prefer the split whose sides name the same path, then a lone ` b/`
/// boundary. `None` when no split can be identified.
pub(super) fn split_unquoted_paths(paths: &str) -> Option<(String, String)> {
	let mut same_path = None;
	let mut only = None;
	let mut candidates = 0;
	for (space, _) in paths.match_indices(' ') {
		let (old_token, new_token) = (&paths[..space], &paths[space + 1..]);
		if new_token.len() <= "b/".len() || !new_token.starts_with("b/") {
			continue;
		}
		candidates += 1;
		only = Some((old_token, new_token));
		if same_path.is_none()
			&& let (Some(old), Some(new)) =
				(old_token.strip_prefix("a/"), new_token.strip_prefix("b/"))
			&& old == new
		{
			same_path = Some((old.to_owned(), new.to_owned()));
		}
	}
	if let Some(split) = same_path {
		return Some(split);
	}
	if candidates == 1 {
		let (old_token, new_token) = only?;
		return Some((strip_side_path(old_token, 'a'), strip_side_path(new_token, 'b')));
	}
	None
}

/// Decode a quoted path (opening quote already consumed) and return it with
/// the remainder after the closing quote. Non-UTF-8 octal escapes decode
/// lossily, matching how the renderer treats filesystem paths.
fn parse_quoted_path(quoted: &str) -> std::result::Result<(String, &str), ApplyFailure> {
	let bytes = quoted.as_bytes();
	let mut decoded = Vec::new();
	let mut index = 0;
	while index < bytes.len() {
		match bytes[index] {
			b'"' => {
				let path = String::from_utf8_lossy(&decoded).into_owned();
				return Ok((path, &quoted[index + 1..]));
			},
			b'\\' => {
				index += 1;
				let Some(escape) = bytes.get(index).copied() else {
					return Err(ApplyFailure::Invalid("unterminated escape in quoted path".into()));
				};
				index += 1;
				// Git's unquote_c_style accepts only a first octal digit 0-3
				// followed by exactly two more octal digits.
				let byte = match escape {
					b'a' => 0x07,
					b'b' => 0x08,
					b'f' => 0x0c,
					b'n' => b'\n',
					b'r' => b'\r',
					b't' => b'\t',
					b'v' => 0x0b,
					b'"' => b'"',
					b'\\' => b'\\',
					octet @ b'0'..=b'7' => {
						if octet > b'3' {
							return Err(ApplyFailure::Invalid(
								"invalid octal escape in quoted path".into(),
							));
						}
						let mut value = u32::from(octet - b'0');
						for _ in 0..2 {
							let Some(next) = bytes
								.get(index)
								.copied()
								.filter(|next| matches!(next, b'0'..=b'7'))
							else {
								return Err(ApplyFailure::Invalid(
									"invalid octal escape in quoted path".into(),
								));
							};
							value = (value << 3) | u32::from(next - b'0');
							index += 1;
						}
						value as u8
					},
					_ => {
						return Err(ApplyFailure::Invalid(format!(
							"invalid escape \\{} in quoted path",
							escape as char
						)));
					},
				};
				decoded.push(byte);
			},
			byte => {
				decoded.push(byte);
				index += 1;
			},
		}
	}
	Err(ApplyFailure::Invalid("unterminated quoted path".into()))
}

/// Decode a single-path record value (`rename from/to`, `---`/`+++`): quoted
/// tokens decode their escapes, anything else stays verbatim.
fn decode_path(value: &str) -> std::result::Result<String, ApplyFailure> {
	value
		.strip_prefix('"')
		.map_or_else(|| Ok(value.to_owned()), |quoted| Ok(parse_quoted_path(quoted)?.0))
}

/// Whether a path must be C-quoted in a diff record to survive parsing: a
/// quote, a backslash, or a control byte would otherwise corrupt the record.
pub(super) fn path_needs_quoting(path: &str) -> bool {
	path
		.bytes()
		.any(|byte| matches!(byte, b'"' | b'\\') || byte < 0x20 || byte == 0x7f)
}

/// Write `path` as a C-quoted diff token with `prefix` inside the quotes,
/// escaping bytes the way git does.
pub(super) fn write_quoted_path(out: &mut String, prefix: &str, path: &str) {
	out.push('"');
	out.push_str(prefix);
	for character in path.chars() {
		match character {
			'"' => out.push_str("\\\""),
			'\\' => out.push_str("\\\\"),
			'\u{7}' => out.push_str("\\a"),
			'\u{8}' => out.push_str("\\b"),
			'\u{c}' => out.push_str("\\f"),
			'\n' => out.push_str("\\n"),
			'\r' => out.push_str("\\r"),
			'\t' => out.push_str("\\t"),
			'\u{b}' => out.push_str("\\v"),
			character if (character as u32) < 0x20 || character as u32 == 0x7f => {
				let byte = character as u8;
				out.push('\\');
				out.push((b'0' + (byte >> 6)) as char);
				out.push((b'0' + ((byte >> 3) & 7)) as char);
				out.push((b'0' + (byte & 7)) as char);
			},
			character => out.push(character),
		}
	}
	out.push('"');
}

fn strip_side_path(path: &str, side: char) -> String {
	let prefix = format!("{side}/");
	path.strip_prefix(&prefix).unwrap_or(path).to_owned()
}

fn parse_marker_path(value: &str, side: char) -> std::result::Result<Option<String>, ApplyFailure> {
	let path = if value.starts_with('"') {
		decode_path(value)?
	} else {
		value.split('\t').next().unwrap_or(value).to_owned()
	};
	if path == "/dev/null" {
		Ok(None)
	} else {
		Ok(Some(strip_side_path(&path, side)))
	}
}

fn parse_mode(value: &str) -> Option<Mode> {
	let bits = u32::from_str_radix(value.trim(), 8).ok()?;
	Mode::from_bits(bits)
}

fn parse_hunk(lines: &[&str], start: usize) -> std::result::Result<(Hunk, usize), ApplyFailure> {
	let header = lines[start].trim_end_matches('\n');
	let (old_start, old_count, new_start, new_count) = parse_hunk_header(header)?;
	let mut body: Vec<HunkLine> = Vec::new();
	let mut raw = String::from(lines[start]);
	let mut index = start + 1;
	while index < lines.len() {
		let line = lines[index];
		let bare = line.trim_end_matches('\n');
		if bare.starts_with("@@") || bare.starts_with("diff --git ") || bare == "GIT binary patch" {
			break;
		}
		let Some(kind @ (b' ' | b'+' | b'-')) = bare.as_bytes().first().copied() else {
			if bare == "\\ No newline at end of file" {
				let Some(previous) = body.last_mut() else {
					return Err(ApplyFailure::Invalid("orphan no-newline marker".into()));
				};
				previous.no_newline = true;
				raw.push_str(line);
				index += 1;
				continue;
			}
			break;
		};
		body.push(HunkLine { kind, data: bare.as_bytes()[1..].to_vec(), no_newline: false });
		raw.push_str(line);
		index += 1;
	}
	let actual_old = body.iter().filter(|line| line.kind != b'+').count();
	let actual_new = body.iter().filter(|line| line.kind != b'-').count();
	if actual_old != old_count || actual_new != new_count {
		return Err(ApplyFailure::Invalid(format!("hunk count mismatch in {header}")));
	}
	Ok((Hunk { old_start, old_count, new_start, new_count, lines: body, raw }, index))
}

fn parse_hunk_header(
	header: &str,
) -> std::result::Result<(usize, usize, usize, usize), ApplyFailure> {
	let body = header
		.strip_prefix("@@ -")
		.and_then(|value| value.split_once(" @@").map(|pair| pair.0))
		.ok_or_else(|| ApplyFailure::Invalid(format!("invalid hunk header: {header}")))?;
	let (old, new) = body
		.split_once(" +")
		.ok_or_else(|| ApplyFailure::Invalid(format!("invalid hunk header: {header}")))?;
	let parse_range = |value: &str| -> Option<(usize, usize)> {
		let (start, count) = value.split_once(',').unwrap_or((value, "1"));
		Some((start.parse().ok()?, count.parse().ok()?))
	};
	let (old_start, old_count) = parse_range(old)
		.ok_or_else(|| ApplyFailure::Invalid(format!("invalid hunk range: {header}")))?;
	let (new_start, new_count) = parse_range(new)
		.ok_or_else(|| ApplyFailure::Invalid(format!("invalid hunk range: {header}")))?;
	Ok((old_start, old_count, new_start, new_count))
}

fn parse_binary_header(line: &str) -> Option<(BinaryKind, usize)> {
	let (kind, size) = line.split_once(' ')?;
	let kind = match kind {
		"literal" => BinaryKind::Literal,
		"delta" => BinaryKind::Delta,
		_ => return None,
	};
	Some((kind, size.parse().ok()?))
}

fn select_hunks<'a>(file: &'a FilePatch, spec: &HunkSpec) -> Vec<&'a Hunk> {
	match spec {
		HunkSpec::All => file.hunks.iter().collect(),
		HunkSpec::Indices(indices) => {
			let wanted: BTreeSet<_> = indices
				.iter()
				.map(|index| (*index).max(1) as usize)
				.collect();
			file
				.hunks
				.iter()
				.enumerate()
				.filter(|(index, _)| wanted.contains(&(index + 1)))
				.map(|(_, hunk)| hunk)
				.collect()
		},
		HunkSpec::Lines { start, end } => file
			.hunks
			.iter()
			.filter(|hunk| {
				let first = hunk.new_start as u32;
				let last = first
					.saturating_add(hunk.new_count as u32)
					.saturating_sub(1);
				first <= *end && last >= *start
			})
			.collect(),
	}
}

fn extract_file_header(raw: &str) -> &str {
	raw.find("\n@@").map_or(raw, |position| &raw[..=position])
}

fn apply_patches_to_map(
	repo: &gix::Repository,
	state: &mut BTreeMap<String, FileEntry>,
	patches: &[FilePatch],
	options: &ApplyOptions,
) -> Result<()> {
	for patch in patches {
		let (source_path, target_path, source_mode, target_mode) =
			patch_sides(patch, options.reverse);
		// A create patch may land on an intent-to-add entry: git treats the
		// promised path as absent and stages the real content over it.
		if source_path.is_none()
			&& target_path
				.and_then(|path| state.get(path))
				.is_some_and(|entry| !entry.intent_to_add)
		{
			return Err(Error::PatchFailed {
				message: format!("{} already exists", target_path.unwrap_or_default()),
			});
		}
		let source = source_path.and_then(|path| state.get(path).cloned());
		if source_path.is_some() && source.is_none() {
			return Err(Error::PatchFailed {
				message: format!("{} does not exist", source_path.unwrap_or_default()),
			});
		}
		if source_mode.is_some_and(|mode| source.as_ref().is_some_and(|entry| entry.mode != mode)) {
			return Err(Error::PatchFailed {
				message: format!("mode does not match for {}", source_path.unwrap_or_default()),
			});
		}
		if source
			.as_ref()
			.is_some_and(|entry| entry.mode == Mode::COMMIT)
			|| target_mode == Some(Mode::COMMIT)
		{
			let (preimage, postimage) = if options.reverse {
				(b'+', b'-')
			} else {
				(b'-', b'+')
			};
			// `git apply` reads a gitlink preimage only from the index; worktree
			// application drops gitlink hunks, so any directory stands for the old
			// commit. A pure rename has no hunk and keeps the source commit.
			let changed = !patch.hunks.is_empty();
			if options.cached
				&& changed
				&& let Some(entry) = &source
				&& entry.id != gitlink_id(patch, preimage)?
			{
				return Err(Error::PatchFailed {
					message: format!("gitlink does not match for {}", source_path.unwrap_or_default()),
				});
			}
			if let Some(path) = target_path {
				validate_repo_path(path).map_err(ApplyFailure::into_error)?;
				let id = match &source {
					Some(entry) if !changed => entry.id,
					_ => gitlink_id(patch, postimage)?,
				};
				state.insert(path.to_owned(), FileEntry::new(id, Mode::COMMIT));
			}
			if let Some(path) = source_path
				&& target_path != Some(path)
			{
				state.remove(path);
			}
			continue;
		}
		// A literal binary block does not look at the bytes it replaces. Direct
		// applies refuse it unless those bytes are the blob the patch was built
		// from, so a newer commit or staged copy is not overwritten. Three-way is
		// left alone: a delta that fails to apply still merges from the recorded
		// blob.
		if !options.three_way {
			ensure_binary_preimage(
				repo,
				patch,
				source.as_ref().map(|entry| entry.id),
				options.reverse,
			)
			.map_err(ApplyFailure::into_error)?;
		}
		let source_bytes = match source.as_ref() {
			Some(entry) => blob_bytes(repo, entry.id)?,
			None => Vec::new(),
		};
		let direct = apply_file_bytes(patch, &source_bytes, options.reverse);
		let bytes = match direct {
			Ok(bytes) => bytes,
			Err(ApplyFailure::Context(_)) if options.three_way => {
				merge_patch_bytes(repo, patch, source.as_ref(), options.reverse)?
			},
			Err(err) => return Err(err.into_error()),
		};
		if let Some(path) = target_path {
			validate_repo_path(path).map_err(ApplyFailure::into_error)?;
			let id = repo
				.write_blob(&bytes)
				.map_err(|err| Error::backend("git apply write blob", err))?
				.detach();
			let mode = target_mode
				.or_else(|| source.as_ref().map(|entry| entry.mode))
				.or(source_mode)
				.unwrap_or(Mode::FILE);
			state.insert(path.to_owned(), FileEntry::new(id, mode));
		}
		if let Some(path) = source_path
			&& target_path != Some(path)
		{
			state.remove(path);
		}
	}
	Ok(())
}

/// Refuse an index in which a path the patches wrote is both a file and a
/// directory, as `git apply --cached` does: a tree written from it would hold
/// duplicate entries that `git fsck` and remotes reject (issue #23214). Runs
/// once all patches are applied, so a deletion later in the patch set may
/// clear the way for an earlier addition.
fn reject_file_directory_conflicts(
	state: &BTreeMap<String, FileEntry>,
	patches: &[FilePatch],
	reverse: bool,
) -> Result<()> {
	for patch in patches {
		let Some(path) = patch_sides(patch, reverse).1 else {
			continue;
		};
		if !state.contains_key(path) {
			continue;
		}
		let conflict = path
			.match_indices('/')
			.map(|(at, _)| &path[..at])
			.find(|dir| state.contains_key(*dir))
			.or_else(|| {
				let prefix = format!("{path}/");
				state
					.range::<str, _>((Bound::Included(prefix.as_str()), Bound::Unbounded))
					.next()
					.is_some_and(|(child, _)| child.starts_with(&prefix))
					.then_some(path)
			});
		if let Some(conflict) = conflict {
			return Err(Error::PatchFailed {
				message: format!("'{conflict}' appears as both a file and as a directory"),
			});
		}
	}
	Ok(())
}

fn gitlink_id(patch: &FilePatch, kind: u8) -> Result<gix::ObjectId> {
	let id = patch
		.hunks
		.iter()
		.flat_map(|hunk| &hunk.lines)
		.find(|line| line.kind == kind)
		.and_then(|line| line.data.strip_prefix(b"Subproject commit "))
		.ok_or_else(|| Error::PatchFailed { message: "gitlink patch lacks a commit id".into() })?;
	gix::ObjectId::from_hex(id)
		.map_err(|_| Error::PatchFailed { message: "gitlink patch has an invalid commit id".into() })
}

fn patch_sides(
	patch: &FilePatch,
	reverse: bool,
) -> (Option<&str>, Option<&str>, Option<Mode>, Option<Mode>) {
	if reverse {
		(patch.new_path.as_deref(), patch.old_path.as_deref(), patch.new_mode, patch.old_mode)
	} else {
		(patch.old_path.as_deref(), patch.new_path.as_deref(), patch.old_mode, patch.new_mode)
	}
}

/// `git apply` refuses a binary patch whose `index` line is not a pair of full
/// object ids, and refuses it when the preimage id is not the blob currently
/// applied to. Checked before the block is decoded: the forward block of a
/// literal patch does not depend on those bytes, so a mismatch would otherwise
/// succeed and replace them.
fn ensure_binary_preimage(
	repo: &gix::Repository,
	patch: &FilePatch,
	source: Option<gix::ObjectId>,
	reverse: bool,
) -> std::result::Result<(), ApplyFailure> {
	if patch.binary.is_empty() {
		return Ok(());
	}
	let hex_len = repo.object_hash().len_in_hex();
	let (preimage, postimage) = if reverse {
		(patch.new_oid.as_deref(), patch.old_oid.as_deref())
	} else {
		(patch.old_oid.as_deref(), patch.new_oid.as_deref())
	};
	let full = |oid: &str| oid.len() == hex_len && oid.bytes().all(|byte| byte.is_ascii_hexdigit());
	let (Some(preimage), Some(postimage)) = (preimage, postimage) else {
		return Err(ApplyFailure::Invalid(
			"cannot apply binary patch without full index line".into(),
		));
	};
	if !full(preimage) || !full(postimage) {
		return Err(ApplyFailure::Invalid(
			"cannot apply binary patch without full index line".into(),
		));
	}
	let path = if reverse {
		patch.new_path.as_deref()
	} else {
		patch.old_path.as_deref()
	}
	.or(patch.new_path.as_deref())
	.unwrap_or("file");
	// An all-zero id is a creation: the preimage is absent, not the empty blob.
	if preimage.bytes().all(|byte| byte == b'0') {
		if source.is_none() {
			return Ok(());
		}
		return Err(ApplyFailure::Context(format!(
			"binary patch creates '{path}' but it already exists"
		)));
	}
	let expected = gix::ObjectId::from_hex(preimage.as_bytes()).map_err(|_| {
		ApplyFailure::Invalid("binary patch index line has an invalid object id".into())
	})?;
	if source.as_ref() == Some(&expected) {
		return Ok(());
	}
	let actual = source.map_or_else(|| "absent".to_owned(), |id| id.to_hex().to_string());
	Err(ApplyFailure::Context(format!(
		"binary patch for '{path}' expects {preimage}, which does not match the current contents \
		 ({actual})"
	)))
}

fn apply_file_bytes(
	patch: &FilePatch,
	source: &[u8],
	reverse: bool,
) -> std::result::Result<Vec<u8>, ApplyFailure> {
	if !patch.binary.is_empty() {
		let block = if reverse {
			patch.binary.get(1).or_else(|| patch.binary.first())
		} else {
			patch.binary.first()
		}
		.ok_or_else(|| ApplyFailure::Invalid("binary patch has no data block".into()))?;
		return decode_binary_block(block, source);
	}
	if patch.hunks.is_empty() {
		return Ok(source.to_vec());
	}
	let source_lines = split_lines(source);
	// The image each hunk applies to is always `head` (rewritten so far)
	// followed by the untouched `source_lines[tail..]`. Ascending hunks land in
	// the tail and copy forward; one reaching back into rewritten lines
	// (overlapping hunks) materializes the image and splices into it.
	let mut head: Vec<Line<'_>> = Vec::with_capacity(source_lines.len());
	let mut tail = 0;
	let mut offset: isize = 0;
	for hunk in &patch.hunks {
		let (start, count, replacement, expected) = hunk_sides(hunk, reverse);
		let position = if count == 0 {
			start as isize
		} else {
			start.saturating_sub(1) as isize
		} + offset;
		if position < 0 {
			return Err(ApplyFailure::Context("hunk position precedes file".into()));
		}
		let position = position as usize;
		let applies = if position >= head.len() {
			let from = tail + (position - head.len());
			let end = from.saturating_add(expected.len());
			let applies = source_lines.get(from..end) == Some(&expected[..]);
			if applies {
				head.extend_from_slice(&source_lines[tail..from]);
				head.extend_from_slice(&replacement);
				tail = end;
			}
			applies
		} else {
			head.extend_from_slice(&source_lines[tail..]);
			tail = source_lines.len();
			let range = position..position + expected.len();
			let applies = head.get(range.clone()) == Some(&expected[..]);
			if applies {
				head.splice(range, replacement.iter().copied());
			}
			applies
		};
		if !applies {
			return Err(ApplyFailure::Context(format!("hunk at line {start} does not apply")));
		}
		offset += replacement.len() as isize - expected.len() as isize;
	}
	head.extend_from_slice(&source_lines[tail..]);
	let mut out = Vec::with_capacity(source.len());
	for line in head {
		out.extend_from_slice(line.data);
		if line.newline {
			out.push(b'\n');
		}
	}
	Ok(out)
}

/// One source or hunk line, borrowed: its bytes without the terminator and
/// whether a `\n` follows.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Line<'a> {
	data:    &'a [u8],
	newline: bool,
}

fn hunk_sides(hunk: &Hunk, reverse: bool) -> (usize, usize, Vec<Line<'_>>, Vec<Line<'_>>) {
	let mut old = Vec::new();
	let mut new = Vec::new();
	for line in &hunk.lines {
		let content = Line { data: &line.data, newline: !line.no_newline };
		if line.kind != b'+' {
			old.push(content);
		}
		if line.kind != b'-' {
			new.push(content);
		}
	}
	if reverse {
		(hunk.new_start, hunk.new_count, old, new)
	} else {
		(hunk.old_start, hunk.old_count, new, old)
	}
}

fn split_lines(bytes: &[u8]) -> Vec<Line<'_>> {
	let mut lines = Vec::new();
	let mut rest = bytes;
	while !rest.is_empty() {
		if let Some(end) = rest.iter().position(|&byte| byte == b'\n') {
			lines.push(Line { data: &rest[..end], newline: true });
			rest = &rest[end + 1..];
		} else {
			lines.push(Line { data: rest, newline: false });
			break;
		}
	}
	lines
}

fn decode_binary_block(
	block: &BinaryBlock,
	base: &[u8],
) -> std::result::Result<Vec<u8>, ApplyFailure> {
	let mut compressed = Vec::new();
	for line in &block.encoded {
		let bytes = line.as_bytes();
		let Some(prefix) = bytes.first().copied() else {
			return Err(ApplyFailure::Invalid("empty binary data line".into()));
		};
		let decoded_len = match prefix {
			b'A'..=b'Z' => usize::from(prefix - b'A' + 1),
			b'a'..=b'z' => usize::from(prefix - b'a' + 27),
			_ => return Err(ApplyFailure::Invalid("invalid binary line length".into())),
		};
		let mut decoded = Vec::with_capacity((bytes.len().saturating_sub(1) / 5) * 4);
		for chunk in bytes[1..].chunks(5) {
			if chunk.len() != 5 {
				return Err(ApplyFailure::Invalid("truncated base85 group".into()));
			}
			let mut value = 0_u32;
			for byte in chunk {
				let digit = u32::from(decode_base85(*byte)?);
				value = value
					.checked_mul(85)
					.and_then(|value| value.checked_add(digit))
					.ok_or_else(|| ApplyFailure::Invalid("base85 overflow".into()))?;
			}
			decoded.extend_from_slice(&value.to_be_bytes());
		}
		if decoded_len > decoded.len() {
			return Err(ApplyFailure::Invalid("binary line length exceeds payload".into()));
		}
		compressed.extend_from_slice(&decoded[..decoded_len]);
	}
	let inflate_size = block.size;
	let mut inflated = vec![0; inflate_size];
	let mut decoder = gix::zlib::Inflate::default();
	let (status, consumed, written) = decoder
		.once(&compressed, &mut inflated)
		.map_err(|err| ApplyFailure::Invalid(format!("invalid zlib stream: {err}")))?;
	if status != gix::zlib::Status::StreamEnd || consumed != compressed.len() {
		return Err(ApplyFailure::Invalid("incomplete zlib stream".into()));
	}
	inflated.truncate(written);
	if inflated.len() != block.size {
		return Err(ApplyFailure::Invalid(format!(
			"binary payload size {} != {}",
			inflated.len(),
			block.size
		)));
	}
	match block.kind {
		BinaryKind::Literal => Ok(inflated),
		BinaryKind::Delta => apply_git_delta(base, &inflated),
	}
}

fn decode_base85(byte: u8) -> std::result::Result<u8, ApplyFailure> {
	const ALPHABET: &[u8; 85] =
		b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";
	ALPHABET
		.iter()
		.position(|candidate| *candidate == byte)
		.map(|position| position as u8)
		.ok_or_else(|| ApplyFailure::Invalid(format!("invalid base85 byte {byte}")))
}

fn apply_git_delta(base: &[u8], delta: &[u8]) -> std::result::Result<Vec<u8>, ApplyFailure> {
	let mut cursor = 0;
	let base_size = read_delta_varint(delta, &mut cursor)?;
	let result_size = read_delta_varint(delta, &mut cursor)?;
	if base_size != base.len() {
		return Err(ApplyFailure::Context("binary delta base size mismatch".into()));
	}
	let mut result = Vec::with_capacity(result_size);
	while cursor < delta.len() {
		let command = delta[cursor];
		cursor += 1;
		if command & 0x80 != 0 {
			let mut offset = 0_usize;
			let mut size = 0_usize;
			for bit in 0..4 {
				if command & (1 << bit) != 0 {
					offset |= usize::from(
						*delta
							.get(cursor)
							.ok_or_else(|| ApplyFailure::Invalid("truncated delta copy offset".into()))?,
					) << (8 * bit);
					cursor += 1;
				}
			}
			for bit in 0..3 {
				if command & (1 << (4 + bit)) != 0 {
					size |= usize::from(
						*delta
							.get(cursor)
							.ok_or_else(|| ApplyFailure::Invalid("truncated delta copy size".into()))?,
					) << (8 * bit);
					cursor += 1;
				}
			}
			if size == 0 {
				size = 0x1_0000;
			}
			let end = offset
				.checked_add(size)
				.ok_or_else(|| ApplyFailure::Invalid("delta copy overflow".into()))?;
			let slice = base
				.get(offset..end)
				.ok_or_else(|| ApplyFailure::Invalid("delta copy exceeds base".into()))?;
			result.extend_from_slice(slice);
		} else if command != 0 {
			let count = usize::from(command);
			let end = cursor
				.checked_add(count)
				.ok_or_else(|| ApplyFailure::Invalid("delta insert overflow".into()))?;
			result.extend_from_slice(
				delta
					.get(cursor..end)
					.ok_or_else(|| ApplyFailure::Invalid("truncated delta insert".into()))?,
			);
			cursor = end;
		} else {
			return Err(ApplyFailure::Invalid("invalid zero delta opcode".into()));
		}
	}
	if result.len() != result_size {
		return Err(ApplyFailure::Invalid("delta result length mismatch".into()));
	}
	Ok(result)
}

fn read_delta_varint(data: &[u8], cursor: &mut usize) -> std::result::Result<usize, ApplyFailure> {
	let mut value = 0_usize;
	let mut shift = 0;
	loop {
		let byte = *data
			.get(*cursor)
			.ok_or_else(|| ApplyFailure::Invalid("truncated delta header".into()))?;
		*cursor += 1;
		value |= usize::from(byte & 0x7f)
			.checked_shl(shift)
			.ok_or_else(|| ApplyFailure::Invalid("delta varint overflow".into()))?;
		if byte & 0x80 == 0 {
			return Ok(value);
		}
		shift += 7;
		if shift >= usize::BITS {
			return Err(ApplyFailure::Invalid("delta varint overflow".into()));
		}
	}
}

fn merge_patch_bytes(
	repo: &gix::Repository,
	patch: &FilePatch,
	current: Option<&FileEntry>,
	reverse: bool,
) -> Result<Vec<u8>> {
	let old_oid = if reverse {
		patch.new_oid.as_deref()
	} else {
		patch.old_oid.as_deref()
	}
	.ok_or_else(|| Error::PatchFailed {
		message: "3-way patch lacks an index base object".into(),
	})?;
	let base_id = resolve_object(repo, old_oid)?;
	let base = blob_bytes(repo, base_id)?;
	let theirs = apply_file_bytes(patch, &base, reverse).map_err(ApplyFailure::into_error)?;
	let ours = current.map_or_else(|| Ok(Vec::new()), |entry| blob_bytes(repo, entry.id))?;
	if ours == base {
		return Ok(theirs);
	}
	if theirs == base || ours == theirs {
		return Ok(ours);
	}
	let mode = current.map_or(Mode::FILE, |entry| entry.mode);
	let base_blob = repo
		.write_blob(&base)
		.map_err(|err| Error::backend("git apply 3-way base", err))?
		.detach();
	let ours_blob = repo
		.write_blob(&ours)
		.map_err(|err| Error::backend("git apply 3-way ours", err))?
		.detach();
	let theirs_blob = repo
		.write_blob(&theirs)
		.map_err(|err| Error::backend("git apply 3-way theirs", err))?
		.detach();
	let path = patch
		.new_path
		.as_deref()
		.or(patch.old_path.as_deref())
		.unwrap_or("file");
	let base_tree =
		write_tree_map(repo, &BTreeMap::from([(path.to_owned(), FileEntry::new(base_blob, mode))]))?;
	let ours_tree =
		write_tree_map(repo, &BTreeMap::from([(path.to_owned(), FileEntry::new(ours_blob, mode))]))?;
	let theirs_tree = write_tree_map(
		repo,
		&BTreeMap::from([(path.to_owned(), FileEntry::new(theirs_blob, mode))]),
	)?;
	let Some(merged) = merge_tree_maps(repo, base_tree, ours_tree, theirs_tree)? else {
		return Err(Error::Conflict { paths: vec![path.to_owned()] });
	};
	let entry = merged
		.get(path)
		.ok_or_else(|| Error::Conflict { paths: vec![path.to_owned()] })?;
	blob_bytes(repo, entry.id)
}

/// Whether `staged` is an unedited file of the parent that both the index and
/// `tree` moved to the new path `path`. It then holds no work of its own, and
/// the commit's version replaces it (issue #20298). A file whose old path is
/// still in use, or with several possible old or new paths, does not count.
fn is_same_move(
	path: &BStr,
	staged: &FileEntry,
	index: &BTreeMap<&BStr, FileEntry>,
	parent: &BTreeMap<&BStr, FileEntry>,
	tree: &BTreeMap<&BStr, FileEntry>,
) -> bool {
	if parent.contains_key(path) || !tree.contains_key(path) {
		return false;
	}
	let mut sources = parent
		.iter()
		.filter(|(source, entry)| *entry == staged && !index.contains_key(*source))
		.map(|(source, _)| source);
	let (Some(source), None) = (sources.next(), sources.next()) else {
		return false;
	};
	!tree.contains_key(source)
		&& !index.iter().chain(tree).any(|(other, entry)| {
			entry == staged && *other != path && parent.get(other) != Some(entry)
		})
}

/// Merge the change from `base` to `theirs` into `ours`, where `None` is an
/// absent file. Fails with [`Error::Conflict`] when the two do not go together.
fn merge_entry(
	repo: &gix::Repository,
	cache: &mut Result<Platform>,
	path: &BStr,
	base: Option<&FileEntry>,
	ours: Option<&FileEntry>,
	theirs: Option<&FileEntry>,
) -> Result<Option<FileEntry>> {
	if ours == base {
		return Ok(theirs.cloned());
	}
	if ours == theirs || base == theirs {
		return Ok(ours.cloned());
	}
	if let (Some(base), Some(ours), Some(theirs)) = (base, ours, theirs)
		&& [base, ours, theirs]
			.iter()
			.all(|entry| matches!(entry.mode, Mode::FILE | Mode::FILE_EXECUTABLE))
		&& let Some(id) = merge_blobs(repo, cache, path, base.id, ours.id, theirs.id)?
	{
		let mode = if ours.mode == base.mode {
			theirs.mode
		} else {
			ours.mode
		};
		return Ok(Some(FileEntry::new(id, mode)));
	}
	Err(Error::Conflict { paths: vec![path.to_string()] })
}

/// Settings for [`merge_blobs`], with the attributes from `index`.
fn merge_cache(repo: &gix::Repository, index: &gix::index::State) -> Result<Platform> {
	let failed = |err| Error::backend("git read merge settings", err);
	let mut cache = repo
		.merge_resource_cache(Default::default())
		.map_err(failed)?;
	// `merge.renormalize` would run the filters on the staged content, which
	// must keep every line that the commit did not change.
	cache.filter_mode = PipelineMode::ToGit;
	// By default these come from the index on disk, where a collapsed sparse
	// directory hides its `.gitattributes`.
	cache.attr_stack = repo
		.attributes_only(index, Source::IdMapping)
		.map_err(failed)?
		.detach();
	Ok(cache)
}

/// Merge three versions of the file at `path` by lines. `None` when both sides
/// changed the same lines, or a file that is binary or has `-merge` set. Other
/// merge drivers are not used: `union` or a custom one would settle a conflict
/// by mixing the two sides or dropping one.
fn merge_blobs(
	repo: &gix::Repository,
	cache: &mut Result<Platform>,
	path: &BStr,
	base: gix::ObjectId,
	ours: gix::ObjectId,
	theirs: gix::ObjectId,
) -> Result<Option<gix::ObjectId>> {
	if ours == base || ours == theirs {
		return Ok(Some(theirs));
	}
	if theirs == base {
		return Ok(Some(ours));
	}
	let failed = |err| Error::backend("git merge staged changes", err);
	let cache = cache
		.as_mut()
		.map_err(|err| Error::backend("git merge staged changes", err.to_string()))?;
	for (id, kind) in [
		(base, ResourceKind::CommonAncestorOrBase),
		(ours, ResourceKind::CurrentOrOurs),
		(theirs, ResourceKind::OtherOrTheirs),
	] {
		cache
			.set_resource(id, EntryKind::Blob, path, kind, &repo.objects)
			.map_err(failed)?;
	}
	let merge = cache
		.prepare_merge(&repo.objects, repo.blob_merge_options().map_err(failed)?)
		.map_err(failed)?;
	if merge.configured_driver() == Err(BuiltinDriver::Binary) {
		return Ok(None);
	}
	let mut merged = Vec::new();
	let (_, resolution) = merge.builtin_merge(
		BuiltinDriver::Text,
		&mut merged,
		&mut gix::diff::blob::InternedInput::default(),
		Default::default(),
	);
	if resolution != Resolution::Complete {
		return Ok(None);
	}
	repo
		.write_blob(&merged)
		.map(|id| Some(id.detach()))
		.map_err(|err| Error::backend("git write merged blob", err))
}

fn resolve_object(repo: &gix::Repository, spec: &str) -> Result<gix::ObjectId> {
	repo
		.rev_parse_single(spec)
		.map(|id| id.detach())
		.map_err(|err| Error::backend("git apply resolve base", err))
}

fn merge_tree_maps(
	repo: &gix::Repository,
	base: gix::ObjectId,
	ours: gix::ObjectId,
	theirs: gix::ObjectId,
) -> Result<Option<BTreeMap<String, FileEntry>>> {
	let options = repo
		.tree_merge_options()
		.map_err(|err| Error::backend("git merge options", err))?;
	let labels = gix::merge::blob::builtin_driver::text::Labels {
		ancestor: Some("base".into()),
		current:  Some("current".into()),
		other:    Some("stashed".into()),
	};
	let mut outcome = repo
		.merge_trees(base, ours, theirs, labels, options)
		.map_err(|err| Error::backend("git tree merge", err))?;
	if outcome.has_unresolved_conflicts(TreatAsUnresolved::default()) {
		return Ok(None);
	}
	let tree = outcome
		.tree
		.write()
		.map_err(|err| Error::backend("git merge write tree", err))?
		.detach();
	Ok(Some(tree_map(repo, tree)?))
}
fn drop_stash(
	repo: &GitRepo,
	gix_repo: &gix::Repository,
	stash_ref: &gix::Reference<'_>,
	stash_id: gix::ObjectId,
	log: Option<&[u8]>,
) -> Result<()> {
	let Some((previous, prior_log)) = log.and_then(previous_stash_from_log) else {
		return stash_ref
			.delete()
			.map_err(|err| Error::backend("git stash drop", err));
	};
	if previous.is_null() {
		return stash_ref
			.delete()
			.map_err(|err| Error::backend("git stash drop", err));
	}
	update_reference(
		gix_repo,
		"git stash drop",
		"refs/stash",
		previous,
		PreviousValue::MustExistAndMatch(gix::refs::Target::Object(stash_id)),
		"stash: drop",
		false,
	)?;
	let log_path = repo.info().common_dir.join("logs/refs/stash");
	fs::write(log_path, prior_log)?;
	Ok(())
}
fn update_stash_ref(
	repo: &gix::Repository,
	id: gix::ObjectId,
	expected: PreviousValue,
	message: String,
	force_create_reflog: bool,
) -> Result<()> {
	update_reference(
		repo,
		"git stash ref",
		"refs/stash",
		id,
		expected,
		&message,
		force_create_reflog,
	)
}

fn previous_stash_from_log(log: &[u8]) -> Option<(gix::ObjectId, &[u8])> {
	let end = log.iter().rposition(|byte| *byte != b'\n')? + 1;
	let start = log[..end]
		.iter()
		.rposition(|byte| *byte == b'\n')
		.map_or(0, |position| position + 1);
	let old_hex = log.get(start..end)?.split(|byte| *byte == b' ').next()?;
	let previous = gix::ObjectId::from_hex(old_hex).ok()?;
	Some((previous, &log[..start]))
}

fn blob_bytes(repo: &gix::Repository, id: gix::ObjectId) -> Result<Vec<u8>> {
	repo
		.find_blob(id)
		.map(|blob| blob.data.clone())
		.map_err(|err| Error::backend("git read blob", err))
}

fn index_map(repo: &gix::Repository) -> Result<BTreeMap<String, FileEntry>> {
	let index = load_index_or_head(repo, "git read index")?;
	Ok(index_state_map(&index))
}

fn index_map_at(
	repo: &gix::Repository,
	index_path: Option<&Path>,
) -> Result<BTreeMap<String, FileEntry>> {
	Ok(load_index_at(repo, index_path)?.map_or_default(|index| index_state_map(&index)))
}

fn index_state_map(index: &gix::index::State) -> BTreeMap<String, FileEntry> {
	index_files(index)
		.into_iter()
		.map(|(path, entry)| (path.to_str_lossy().into_owned(), entry))
		.collect()
}

/// The entries of `index` by their exact path, which need not be UTF-8.
fn index_files(index: &gix::index::State) -> BTreeMap<&BStr, FileEntry> {
	index
		.entries()
		.iter()
		.filter(|entry| entry.stage() == Stage::Unconflicted)
		.map(|entry| {
			(entry.path(index), FileEntry {
				id:            entry.id,
				mode:          entry.mode,
				intent_to_add: entry.flags.contains(Flags::INTENT_TO_ADD),
			})
		})
		.collect()
}

/// Replace each collapsed directory of a sparse index that holds one of `paths`
/// or staged changes by its files, and return those directories. The others
/// are the same as in `parent_tree` and stay collapsed.
fn expand_sparse_dirs(
	repo: &gix::Repository,
	index: &mut gix::index::State,
	parent_tree: gix::ObjectId,
	paths: &BTreeSet<&BStr>,
) -> Result<Vec<BString>> {
	let (mut dirs, mut trees) = (Vec::new(), Vec::new());
	if !index.is_sparse() {
		return Ok(dirs);
	}
	let op = "git commit expand shared index";
	let parent = repo
		.find_tree(parent_tree)
		.map_err(|err| Error::backend(op, err))?;
	for entry in index
		.entries()
		.iter()
		.filter(|entry| entry.mode.is_sparse())
	{
		let dir = entry.path(index);
		let changed = paths
			.range(dir..)
			.next()
			.is_some_and(|path| path.starts_with(dir));
		if changed
			|| parent
				.lookup_entry(dir.trim_end_with(|c| c == '/').split_str("/"))
				.map_err(|err| Error::backend(op, err))?
				.is_none_or(|old| old.object_id() != entry.id)
		{
			dirs.push(dir.to_owned());
			trees.push(entry.id);
		}
	}
	if dirs.is_empty() {
		return Ok(dirs);
	}
	index.remove_entries(|_, path, _| dirs.binary_search_by(|dir| dir.as_bstr().cmp(path)).is_ok());
	for (dir, tree) in dirs.iter().zip(trees) {
		push_sparse_dir(repo, index, dir.as_ref(), tree, op)?;
	}
	index.sort_entries();
	Ok(dirs)
}

fn tree_index(repo: &gix::Repository, tree: gix::ObjectId) -> Result<gix::index::File> {
	repo
		.index_from_tree(&tree)
		.map_err(|err| Error::backend("git read tree", err))
}

fn tree_map(repo: &gix::Repository, tree: gix::ObjectId) -> Result<BTreeMap<String, FileEntry>> {
	let index = tree_index(repo, tree)?;
	Ok(index_state_map(&index))
}

/// The worktree content, in blob form, of the paths `patches` read: each
/// patch's source, or its target when it creates one. Applying needs nothing
/// else, so the rest of the worktree is never read or hashed. Tracked paths
/// take their index mode (there is no executable bit on Windows), others the
/// mode the patch records. A directory at a source path is a gitlink, as git
/// reads it, whether or not the submodule is initialized.
fn patch_worktree_map(
	repo: &GitRepo,
	gix_repo: &gix::Repository,
	filter: &mut WorktreeFilter<'_>,
	patches: &[FilePatch],
	reverse: bool,
) -> Result<BTreeMap<String, FileEntry>> {
	let index = index_map(gix_repo)?;
	let mut state = BTreeMap::new();
	for patch in patches {
		let (source, target, source_mode, target_mode) = patch_sides(patch, reverse);
		let Some(path) = source.or(target) else {
			continue;
		};
		if state.contains_key(path) {
			continue;
		}
		if source == Some(path)
			&& fs::symlink_metadata(repo.root().join(path)).is_ok_and(|metadata| metadata.is_dir())
		{
			// Worktree application never reads the commit (see
			// `apply_patches_to_map`).
			let id = gix::ObjectId::null(gix_repo.object_hash());
			state.insert(path.to_owned(), FileEntry::new(id, Mode::COMMIT));
			continue;
		}
		let mode = index
			.get(path)
			.map(|entry| entry.mode)
			.or(source_mode)
			.or(target_mode)
			.unwrap_or(Mode::FILE);
		if let Some((bytes, mode)) = read_worktree_entry(repo, filter, path, mode)? {
			let id = gix_repo
				.write_blob(bytes)
				.map_err(|err| Error::backend("git hash patch source", err))?
				.detach();
			state.insert(path.to_owned(), FileEntry::new(id, mode));
		}
	}
	Ok(state)
}

/// `git apply` reads worktree files renormalized, except paths whose patch
/// preimage itself carries CRLF line endings: those are read verbatim
/// (`CONV_EOL_KEEP_CRLF`) so the CRLF context still matches.
fn apply_filter<'repo>(
	repo: &'repo gix::Repository,
	patches: &[FilePatch],
	reverse: bool,
) -> Result<WorktreeFilter<'repo>> {
	let mut filter = WorktreeFilter::renormalizing(repo, "git apply")?;
	filter.keep_verbatim(
		patches
			.iter()
			.filter(|patch| crlf_in_preimage(patch, reverse))
			.filter_map(|patch| patch_sides(patch, reverse).0.map(str::to_owned))
			.collect(),
	);
	Ok(filter)
}

/// Mirrors git's `check_old_for_crlf`: a complete preimage line (context, or
/// removed — added when reversed) ending in CRLF.
fn crlf_in_preimage(patch: &FilePatch, reverse: bool) -> bool {
	let removed = if reverse { b'+' } else { b'-' };
	patch.hunks.iter().flat_map(|hunk| &hunk.lines).any(|line| {
		(line.kind == b' ' || line.kind == removed) && !line.no_newline && line.data.ends_with(b"\r")
	})
}

fn tracked_worktree_map(
	repo: &GitRepo,
	gix_repo: &gix::Repository,
	filter: &mut WorktreeFilter<'_>,
	index: &BTreeMap<String, FileEntry>,
) -> Result<BTreeMap<String, FileEntry>> {
	let mut map = BTreeMap::new();
	for (path, entry) in index {
		if let Some((bytes, mode)) = read_worktree_entry(repo, filter, path, entry.mode)? {
			let id = gix_repo
				.write_blob(bytes)
				.map_err(|err| Error::backend("git hash worktree blob", err))?
				.detach();
			map.insert(path.clone(), FileEntry::new(id, mode));
		}
	}
	Ok(map)
}

fn untracked_worktree_map(
	repo: &GitRepo,
	gix_repo: &gix::Repository,
	filter: &mut WorktreeFilter<'_>,
	index: &BTreeMap<String, FileEntry>,
) -> Result<BTreeMap<String, FileEntry>> {
	let mut walk_index = load_index_or_head(gix_repo, "git read index for untracked files")?;
	for entry in walk_index.entries_mut() {
		entry.flags.insert(Flags::UPTODATE);
	}
	let options = gix_repo
		.dirwalk_options()
		.map_err(|err| Error::backend("git untracked options", err))?;
	let walk = gix_repo
		.dirwalk_iter(
			walk_index,
			std::iter::empty::<gix::bstr::BString>(),
			Default::default(),
			options,
		)
		.map_err(|err| Error::backend("git untracked walk", err))?;
	let mut map = BTreeMap::new();
	for item in walk {
		let item = item.map_err(|err| Error::backend("git untracked walk", err))?;
		if item.entry.status != gix::dir::entry::Status::Untracked
			|| !matches!(
				item.entry.disk_kind,
				Some(gix::dir::entry::Kind::File | gix::dir::entry::Kind::Symlink)
			) {
			continue;
		}
		let path = item.entry.rela_path.to_str_lossy().into_owned();
		if index.contains_key(&path) {
			continue;
		}
		if let Some((bytes, mode)) = read_worktree_entry(repo, filter, &path, Mode::FILE)? {
			let id = gix_repo
				.write_blob(bytes)
				.map_err(|err| Error::backend("git hash untracked blob", err))?
				.detach();
			map.insert(path, FileEntry::new(id, mode));
		}
	}
	Ok(map)
}

/// Read the worktree entry at repo-relative `rela_path` in its blob form:
/// symlink targets as-is, regular files through the clean filters.
fn read_worktree_entry(
	repo: &GitRepo,
	filter: &mut WorktreeFilter<'_>,
	rela_path: &str,
	index_mode: Mode,
) -> Result<Option<(Vec<u8>, Mode)>> {
	let path = &repo.root().join(rela_path);
	let metadata = match fs::symlink_metadata(path) {
		Ok(metadata) => metadata,
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
		Err(err) => return Err(err.into()),
	};
	if metadata.file_type().is_symlink() {
		let target = fs::read_link(path)?;
		#[cfg(unix)]
		let bytes = {
			use std::os::unix::ffi::OsStrExt;
			target.as_os_str().as_bytes().to_vec()
		};
		#[cfg(not(unix))]
		let bytes = target.to_string_lossy().as_bytes().to_vec();
		return Ok(Some((bytes, Mode::SYMLINK)));
	}
	if !metadata.is_file() {
		return Ok(None);
	}
	let mode = worktree_file_mode(&metadata, index_mode);
	Ok(Some((filter.worktree_to_git(rela_path, fs::read(path)?)?, mode)))
}

#[cfg(unix)]
fn worktree_file_mode(metadata: &fs::Metadata, _index_mode: Mode) -> Mode {
	use std::os::unix::fs::PermissionsExt;
	if metadata.permissions().mode() & 0o111 != 0 {
		Mode::FILE_EXECUTABLE
	} else {
		Mode::FILE
	}
}

#[cfg(not(unix))]
#[allow(clippy::missing_const_for_fn, reason = "matches non-const unix signature")]
fn worktree_file_mode(_metadata: &fs::Metadata, index_mode: Mode) -> Mode {
	index_mode
}

fn write_index_map(repo: &gix::Repository, map: &BTreeMap<String, FileEntry>) -> Result<()> {
	write_index_map_at(repo, map, None, lock_index(repo, None)?)
}

/// Writes `map` as the index at `index_path` through `lock`, which the
/// caller took before reading the entries the map came from.
fn write_index_map_at(
	repo: &gix::Repository,
	map: &BTreeMap<String, FileEntry>,
	index_path: Option<&Path>,
	lock: gix::lock::File,
) -> Result<()> {
	// Entries the map leaves as they were keep their stat data and flags:
	// zeroed stats make every later status re-hash each tracked file, and
	// sparse checkouts would lose their skip-worktree bits.
	let previous = load_index_at(repo, index_path)?;
	prepare_index_map(repo, map, index_path, previous.as_ref(), lock)?
		.commit()
		.map_err(|err| Error::backend("git write index", err.error))?;
	Ok(())
}

fn prepare_index_map(
	repo: &gix::Repository,
	map: &BTreeMap<String, FileEntry>,
	index_path: Option<&Path>,
	previous: Option<&gix::index::File>,
	lock: gix::lock::File,
) -> Result<gix::lock::File> {
	let mut state = gix::index::State::new(repo.object_hash());
	for (path, entry) in map {
		validate_repo_path(path).map_err(ApplyFailure::into_error)?;
		let rela_path = BStr::new(path.as_bytes());
		let unchanged = previous.and_then(|index| {
			let old = index
				.entry_by_path_and_stage(rela_path, Stage::Unconflicted)
				.filter(|old| {
					old.id == entry.id
						&& old.mode == entry.mode
						&& old.flags.contains(Flags::INTENT_TO_ADD) == entry.intent_to_add
				})?;
			// A stat as new as the old index is racy: only that index's
			// timestamp makes git re-check the file's content, and the index
			// written here is newer, so the stat is dropped to keep the check
			// (git smudges such entries when it writes an index).
			let stat = if old.stat.is_racy(index.timestamp(), Default::default()) {
				Stat::default()
			} else {
				old.stat
			};
			Some((stat, old.flags))
		});
		let (stat, flags) = match unchanged {
			Some(kept) => kept,
			// INTENT_TO_ADD lives in the extended flag word; losing it here
			// would silently stage promised paths as empty files.
			None if entry.intent_to_add => (Stat::default(), Flags::EXTENDED | Flags::INTENT_TO_ADD),
			None => (Stat::default(), Flags::empty()),
		};
		state.dangerously_push_entry(stat, entry.id, flags, entry.mode, rela_path);
	}
	state.sort_entries();
	let mut index = gix::index::File::from_state(
		state,
		index_path.map_or_else(|| repo.index_path(), Path::to_owned),
	);
	index.remove_tree();
	write_index_to_lock(&index, lock, gix::index::write::Options::default(), "git write index")
}

fn write_tree_map(
	repo: &gix::Repository,
	map: &BTreeMap<String, FileEntry>,
) -> Result<gix::ObjectId> {
	let empty = repo.empty_tree();
	let mut editor = empty
		.edit()
		.map_err(|err| Error::backend("git edit tree", err))?;
	for (path, entry) in map {
		validate_repo_path(path).map_err(ApplyFailure::into_error)?;
		editor
			.upsert(path.as_str(), entry_kind(entry.mode), entry.id)
			.map_err(|err| Error::backend("git edit tree", err))?;
	}
	editor
		.write()
		.map(|id| id.detach())
		.map_err(|err| Error::backend("git write tree", err))
}

fn entry_kind(mode: Mode) -> EntryKind {
	if mode == Mode::FILE_EXECUTABLE {
		EntryKind::BlobExecutable
	} else if mode == Mode::SYMLINK {
		EntryKind::Link
	} else if mode == Mode::COMMIT {
		EntryKind::Commit
	} else {
		EntryKind::Blob
	}
}

fn write_patch_worktree(
	repo: &GitRepo,
	gix_repo: &gix::Repository,
	filter: &mut WorktreeFilter<'_>,
	patches: &[FilePatch],
	reverse: bool,
	state: &BTreeMap<String, FileEntry>,
) -> Result<()> {
	for patch in patches {
		let (source, target, ..) = patch_sides(patch, reverse);
		if let Some(source) = source
			&& target != Some(source)
		{
			remove_worktree_path(repo, source)?;
		}
		if let Some(target) = target {
			let entry = state.get(target).ok_or_else(|| Error::PatchFailed {
				message: format!("missing applied path {target}"),
			})?;
			if entry.mode == Mode::COMMIT {
				// Like `git apply`, a gitlink only ensures its directory: an added
				// one is created empty, a checked-out submodule is left
				// untouched.
				validate_repo_path(target).map_err(ApplyFailure::into_error)?;
				fs::create_dir_all(repo.root().join(target))?;
			} else {
				write_worktree_entry(repo, gix_repo, filter, target, entry)?;
			}
		}
	}
	Ok(())
}

fn write_worktree_map(
	repo: &GitRepo,
	gix_repo: &gix::Repository,
	filter: &mut WorktreeFilter<'_>,
	previous: &BTreeMap<String, FileEntry>,
	next: &BTreeMap<String, FileEntry>,
) -> Result<()> {
	for path in previous.keys() {
		if !next.contains_key(path) {
			remove_worktree_path(repo, path)?;
		}
	}
	for (path, entry) in next {
		if previous.get(path) != Some(entry) || !repo.root().join(path).exists() {
			write_worktree_entry(repo, gix_repo, filter, path, entry)?;
		}
	}
	Ok(())
}

fn overwrite_error(paths: &BTreeSet<String>) -> Error {
	let list = paths
		.iter()
		.map(String::as_str)
		.collect::<Vec<_>>()
		.join("\n\t");
	Error::backend(
		"git cherry-pick",
		format!(
			"your local changes to the following files would be overwritten by the \
			 cherry-pick:\n\t{list}\nCommit or discard them, then retry."
		),
	)
}

/// Return the picked (`changed`) paths that carry unstaged edits, which the
/// caller merges with the pick. Refuses the pick when a picked path has staged
/// content differing from HEAD, is an untracked file the pick would create, or
/// the index has unmerged entries. Unrelated dirty paths are never inspected,
/// so the rest of the checkout stays as it is. Worktree checks go through gix
/// status, which honors the index stat cache and clean filters (LFS).
fn unstaged_changed_paths(
	repo: &gix::Repository,
	head: &BTreeMap<String, FileEntry>,
	changed: &BTreeSet<String>,
) -> Result<BTreeSet<String>> {
	let index = load_index_or_head(repo, "git cherry-pick index")?;
	if index
		.entries()
		.iter()
		.any(|entry| entry.stage() != gix::index::entry::Stage::Unconflicted)
	{
		return Err(Error::backend("git cherry-pick", "the index has unmerged entries"));
	}
	let staged = index_state_map(&index);
	let mut blocked: BTreeSet<String> = changed
		.iter()
		.filter(|path| staged.get(*path) != head.get(*path))
		.cloned()
		.collect();
	let mut unstaged = BTreeSet::new();
	let patterns: Vec<gix::bstr::BString> = changed
		.iter()
		.filter(|path| !blocked.contains(*path))
		.map(|path| format!(":(literal){path}").into())
		.collect();
	if !patterns.is_empty() {
		let iter = status_with_index(repo, "git cherry-pick status", index)?
			.untracked_files(gix::status::UntrackedFiles::Files)
			.into_iter(patterns)
			.map_err(|err| Error::backend("git cherry-pick status", err))?;
		for item in iter {
			let item = item.map_err(|err| Error::backend("git cherry-pick status", err))?;
			let gix::status::Item::IndexWorktree(change) = item else {
				continue;
			};
			use gix::status::index_worktree;
			let (path, edited) = match change {
				index_worktree::Item::Modification { rela_path, status, .. }
					if !matches!(
						status,
						gix::status::plumbing::index_as_worktree::EntryStatus::NeedsUpdate(_)
					) =>
				{
					(rela_path, true)
				},
				index_worktree::Item::DirectoryContents { entry, .. }
					if entry.status == gix::dir::entry::Status::Untracked =>
				{
					(entry.rela_path, false)
				},
				index_worktree::Item::Rewrite { dirwalk_entry, .. } => (dirwalk_entry.rela_path, false),
				_ => continue,
			};
			let path = path.to_str_lossy().into_owned();
			if !changed.contains(&path) {
				continue;
			}
			if edited {
				unstaged.insert(path);
			} else {
				blocked.insert(path);
			}
		}
	}
	if blocked.is_empty() {
		Ok(unstaged)
	} else {
		Err(overwrite_error(&blocked))
	}
}

/// Materialize `changed` paths into the worktree (from `worktree`) and index
/// (from the committed `merged` tree), keeping every other index entry and its
/// stat cache untouched. `unstaged` paths keep a zeroed stat so their local
/// edits still read as modified.
fn checkout_changed_paths(
	repo: &GitRepo,
	gix_repo: &gix::Repository,
	filter: &mut WorktreeFilter<'_>,
	merged: &BTreeMap<String, FileEntry>,
	worktree: &BTreeMap<String, FileEntry>,
	changed: &BTreeSet<String>,
	unstaged: &BTreeSet<String>,
) -> Result<()> {
	for path in changed {
		// A gitlink changes the index, not the initialized submodule directory.
		match worktree.get(path) {
			Some(entry) if entry.mode == Mode::COMMIT => {},
			Some(entry) => write_worktree_entry(repo, gix_repo, filter, path, entry)?,
			None => remove_worktree_path(repo, path)?,
		}
	}
	let mut index = load_index_or_head(gix_repo, "git cherry-pick index")?;
	index.remove_entries(|_, path, _| changed.contains(path.to_str_lossy().as_ref()));
	for path in changed {
		let Some(entry) = merged.get(path) else {
			continue;
		};
		let stat = if entry.mode == Mode::COMMIT || unstaged.contains(path) {
			Stat::default()
		} else {
			let metadata = gix::index::fs::Metadata::from_path_no_follow(&repo.root().join(path))?;
			Stat::from_fs(&metadata).map_err(|err| Error::backend("git cherry-pick index", err))?
		};
		index.dangerously_push_entry(
			stat,
			entry.id,
			Flags::empty(),
			entry.mode,
			BStr::new(path.as_bytes()),
		);
	}
	index.sort_entries();
	index.remove_tree();
	index
		.write(gix::index::write::Options::default())
		.map_err(|err| Error::backend("git write index", err))
}

/// Materialize `entry` at repo-relative `path`, regular files through the
/// smudge filters as a checkout would.
fn write_worktree_entry(
	repo: &GitRepo,
	gix_repo: &gix::Repository,
	filter: &mut WorktreeFilter<'_>,
	path: &str,
	entry: &FileEntry,
) -> Result<()> {
	validate_repo_path(path).map_err(ApplyFailure::into_error)?;
	let bytes = blob_bytes(gix_repo, entry.id)?;
	write_worktree_blob(repo.root(), filter, path, entry.mode, bytes)
}

/// Write blob `bytes` of `mode` at repo-relative `path` under `root`. A symlink
/// at the leaf or any parent is replaced rather than followed, so the write
/// stays inside the worktree; symlink targets bypass the smudge filters.
pub(super) fn write_worktree_blob(
	root: &Path,
	filter: &mut WorktreeFilter<'_>,
	path: &str,
	mode: Mode,
	bytes: Vec<u8>,
) -> Result<()> {
	let mut absolute = root.to_path_buf();
	let mut components = Path::new(path).components().peekable();
	while let Some(component) = components.next() {
		absolute.push(component);
		let exists = match fs::symlink_metadata(&absolute) {
			Ok(metadata) if metadata.file_type().is_symlink() => {
				// Windows directory symlinks are removed as directories.
				#[cfg(windows)]
				let is_dir_link =
					std::os::windows::fs::FileTypeExt::is_symlink_dir(&metadata.file_type());
				#[cfg(not(windows))]
				let is_dir_link = false;
				if is_dir_link {
					fs::remove_dir(&absolute)?;
				} else {
					fs::remove_file(&absolute)?;
				}
				false
			},
			Ok(_) => true,
			Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
			Err(err) => return Err(err.into()),
		};
		if !exists && components.peek().is_some() {
			fs::create_dir(&absolute)?;
		}
	}
	if mode == Mode::SYMLINK {
		#[cfg(unix)]
		{
			use std::os::unix::{ffi::OsStrExt, fs::symlink};
			// A regular file at the leaf (a file -> symlink typechange) would make
			// symlink() fail.
			match fs::remove_file(&absolute) {
				Ok(()) => {},
				Err(err) if err.kind() == std::io::ErrorKind::NotFound => {},
				Err(err) => return Err(err.into()),
			}
			symlink(std::ffi::OsStr::from_bytes(&bytes), &absolute)?;
		}
		#[cfg(not(unix))]
		fs::write(&absolute, bytes)?;
		return Ok(());
	}
	fs::write(&absolute, filter.git_to_worktree(path, bytes)?)?;
	#[cfg(unix)]
	{
		use std::os::unix::fs::PermissionsExt;
		let permissions = fs::Permissions::from_mode(if mode == Mode::FILE_EXECUTABLE {
			0o755
		} else {
			0o644
		});
		fs::set_permissions(&absolute, permissions)?;
	}
	Ok(())
}

/// Remove `path` and the parent directories it leaves empty. A directory at
/// `path` is a gitlink: like git, only an empty (uninitialized) one is
/// removed, a checked-out submodule stays.
fn remove_worktree_path(repo: &GitRepo, path: &str) -> Result<()> {
	validate_repo_path(path).map_err(ApplyFailure::into_error)?;
	let Some(absolute) = worktree_leaf(repo.root(), path)? else {
		return Ok(());
	};
	if fs::symlink_metadata(&absolute).is_ok_and(|metadata| metadata.is_dir()) {
		if fs::remove_dir(&absolute).is_err() {
			return Ok(());
		}
	} else {
		match fs::remove_file(&absolute) {
			Ok(()) => {},
			Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
			Err(err) => return Err(err.into()),
		}
	}
	let mut directory = absolute.parent();
	while let Some(current) = directory {
		if current == repo.root() {
			break;
		}
		match fs::remove_dir(current) {
			Ok(()) => directory = current.parent(),
			Err(_) => break,
		}
	}
	Ok(())
}

/// `root.join(path)` when every parent of `path` is a real directory; `None`
/// when one is missing or not a directory (e.g. a symlink), so nothing inside
/// the worktree exists there to remove.
pub(super) fn worktree_leaf(root: &Path, path: &str) -> Result<Option<PathBuf>> {
	let absolute = root.join(path);
	let mut parent = root.to_path_buf();
	let mut components = Path::new(path).components();
	components.next_back();
	for component in components {
		parent.push(component);
		match fs::symlink_metadata(&parent) {
			Ok(metadata) if metadata.is_dir() => {},
			Ok(_) => return Ok(None),
			Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
			Err(err) => return Err(err.into()),
		}
	}
	Ok(Some(absolute))
}

fn validate_repo_path(path: &str) -> std::result::Result<(), ApplyFailure> {
	let candidate = PathBuf::from(path);
	if candidate.is_absolute()
		|| candidate.components().any(|component| {
			matches!(component, Component::ParentDir | Component::RootDir | Component::Prefix(_))
		})
		|| path.is_empty()
	{
		return Err(ApplyFailure::Invalid(format!("unsafe patch path: {path}")));
	}
	Ok(())
}
#[cfg(test)]
mod tests {
	use std::{process::Command, time::Duration};

	use tempfile::TempDir;

	use super::*;

	// Diff oracles pass `--no-ext-diff`: a developer's `diff.external` (e.g.
	// difftastic) would otherwise replace git's patch with its own output.
	fn git(cwd: &Path, args: &[&str]) -> String {
		let output = Command::new("git")
			.current_dir(cwd)
			.args(args)
			.output()
			.expect("run git");
		assert!(
			output.status.success(),
			"git {} failed: {}",
			args.join(" "),
			String::from_utf8_lossy(&output.stderr)
		);
		String::from_utf8(output.stdout).expect("git output is UTF-8")
	}
	fn git_with_index(cwd: &Path, index: &Path, args: &[&str]) -> String {
		let output = Command::new("git")
			.current_dir(cwd)
			.env("GIT_INDEX_FILE", index)
			.args(args)
			.output()
			.expect("run git with alternate index");
		assert!(
			output.status.success(),
			"git {} failed: {}",
			args.join(" "),
			String::from_utf8_lossy(&output.stderr)
		);
		String::from_utf8(output.stdout).expect("git output is UTF-8")
	}

	fn init(files: &[(&str, &[u8])]) -> TempDir {
		let temp = tempfile::tempdir().expect("tempdir");
		git(temp.path(), &["init", "-q"]);
		git(temp.path(), &["config", "user.name", "Patch Test"]);
		git(temp.path(), &["config", "user.email", "patch@example.com"]);
		// Assertions compare exact worktree bytes and stat-sensitive status;
		// Git for Windows' system `core.autocrlf=true` would rewrite them as
		// CRLF. `patch_apply_under_autocrlf_matches_git` covers conversion.
		git(temp.path(), &["config", "core.autocrlf", "false"]);
		for (path, bytes) in files {
			let absolute = temp.path().join(path);
			if let Some(parent) = absolute.parent() {
				fs::create_dir_all(parent).expect("create parent");
			}
			fs::write(absolute, bytes).expect("write fixture");
		}
		git(temp.path(), &["add", "-A"]);
		git(temp.path(), &["commit", "-qm", "base"]);
		temp
	}

	fn repo(path: &Path) -> GitRepo {
		GitRepo::require(path).expect("discover repo")
	}

	fn reset(path: &Path) {
		git(path, &["reset", "--hard", "-q", "HEAD"]);
		git(path, &["clean", "-fdq"]);
	}

	#[test]
	fn selective_commit_only_adopts_an_unambiguous_staged_rename() {
		let add = "diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ \
		           b/new.txt\n@@ -0,0 +1 @@\n+committed\n";
		let delete_old = "diff --git a/old.txt b/old.txt\ndeleted file mode 100644\n--- \
		                  a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-original\n";
		let delete_other = "diff --git a/other.txt b/other.txt\ndeleted file mode 100644\n--- \
		                    a/other.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-original\n";
		let rename = "diff --git a/old.txt b/moved.txt\nsimilarity index 100%\nrename from \
		              old.txt\nrename to moved.txt\n";
		for (label, source_patch, second_source, second_destination) in [
			("unique move", delete_old.to_owned(), false, false),
			("rename elsewhere", rename.to_owned(), false, false),
			("two sources", format!("{delete_old}{delete_other}"), true, false),
			("two destinations", delete_old.to_owned(), false, true),
		] {
			let mut files = vec![("old.txt", b"original\n".as_slice())];
			if second_source {
				files.push(("other.txt", b"original\n"));
			}
			let temp = init(&files);
			let root = temp.path();
			git(root, &["mv", "old.txt", "new.txt"]);
			if second_source {
				git(root, &["rm", "other.txt"]);
			}
			if second_destination {
				fs::write(root.join("moved.txt"), b"original\n").expect("write second destination");
				git(root, &["add", "moved.txt"]);
			}
			let repository = repo(root);
			let index = root.join(".git").join("selection.index");
			let selection = format!("{source_patch}{add}");
			let expected_head = git(root, &["rev-parse", "HEAD"]).trim().to_owned();
			repository
				.read_tree("HEAD", Some(&index))
				.expect("seed private index");
			repository
				.apply_patch(&selection, &ApplyOptions {
					cached: true,
					index_path: Some(index.clone()),
					..Default::default()
				})
				.expect("apply selection");
			let (_, notes) = repository
				.commit_reconciled("selective commit", &crate::CommitOptions {
					index_path: Some(index),
					expected_head: Some(expected_head),
					no_verify: true,
					..Default::default()
				})
				.unwrap_or_else(|error| panic!("{label}: {error}"));
			assert_eq!(git(root, &["show", "HEAD:new.txt"]), "committed\n", "{label}");
			if label == "unique move" {
				assert!(notes.is_empty(), "{label}: {notes:?}");
				assert_eq!(git(root, &["show", ":new.txt"]), "committed\n", "{label}");
			} else {
				assert!(notes.iter().any(|note| note.starts_with("new.txt:")), "{label}: {notes:?}");
				assert_eq!(git(root, &["show", ":new.txt"]), "original\n", "{label}");
			}
		}
	}

	#[test]
	fn selective_commit_publishes_on_a_reftable_repository() {
		let temp = tempfile::tempdir().expect("tempdir");
		let root = temp.path();
		let init = Command::new("git")
			.args(["init", "-q", "-b", "main", "--ref-format=reftable"])
			.current_dir(root)
			.output()
			.expect("run git init");
		if !init.status.success() {
			eprintln!("skipping reftable coverage: git does not support --ref-format");
			return;
		}
		git(root, &["config", "user.name", "Patch Test"]);
		git(root, &["config", "user.email", "patch@example.com"]);
		git(root, &["config", "core.autocrlf", "false"]);
		fs::write(root.join("a.txt"), "one\n").expect("write");
		git(root, &["add", "a.txt"]);
		git(root, &["commit", "-qm", "base"]);
		fs::write(root.join("a.txt"), "one\ntwo\n").expect("edit");
		let head = git(root, &["rev-parse", "HEAD"]).trim().to_owned();
		let repository = GitRepo::require(root).expect("discover reftable");
		assert!(repository.is_reftable());

		// What a draft reads and captures.
		let blob = repository.write_blob(b"one\ntwo\n").expect("write blob");
		assert_eq!(git(root, &["cat-file", "-p", &blob]), "one\ntwo\n");
		let staged = crate::DiffOptions { cached: true, ..Default::default() };
		assert!(
			repository
				.changed_files(&staged)
				.expect("staged paths")
				.is_empty()
		);

		// What publishing it does.
		let index = root.join(".git").join("selection.index");
		let selection =
			"diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n one\n+two\n";
		let apply =
			ApplyOptions { cached: true, index_path: Some(index.clone()), ..Default::default() };
		repository
			.read_tree_keeping_sparse(&head, &index)
			.expect("seed private index");
		assert!(
			repository
				.can_apply_patch(selection, &apply)
				.expect("check selection")
		);
		repository
			.apply_patch(selection, &apply)
			.expect("apply selection");
		let options = crate::CommitOptions {
			index_path: Some(index),
			expected_head: Some(head.clone()),
			no_verify: true,
			..Default::default()
		};
		let (sha, notes) = repository
			.commit_reconciled("selective commit", &options)
			.expect("commit on reftable");
		assert!(notes.is_empty(), "{notes:?}");
		assert_eq!(git(root, &["rev-parse", "HEAD"]).trim(), sha);
		assert_eq!(git(root, &["rev-parse", "HEAD^"]).trim(), head);
		assert_eq!(git(root, &["show", "HEAD:a.txt"]), "one\ntwo\n");
		assert_eq!(git(root, &["diff", "--cached", "--name-only"]), "");

		// The draft's HEAD is gone now: publishing it again must refuse.
		let stale = repository.commit_reconciled("again", &options);
		assert!(matches!(stale, Err(Error::HeadMoved { .. })), "{stale:?}");

		// Drafts capture worktree bytes in their git form: the clean conversion
		// runs here too.
		git(root, &["config", "core.autocrlf", "true"]);
		let repository = GitRepo::require(root).expect("reopen with new config");
		let cleaned = repository
			.worktree_to_git(vec![("b.txt".to_owned(), b"crlf\r\n".to_vec())])
			.expect("clean conversion");
		assert_eq!(cleaned, vec![b"crlf\n".to_vec()]);
	}

	#[test]
	fn first_commit_stages_and_publishes_on_an_unborn_reftable_repository() {
		let temp = tempfile::tempdir().expect("tempdir");
		let root = temp.path();
		let init = Command::new("git")
			.args(["init", "-q", "-b", "main", "--ref-format=reftable"])
			.current_dir(root)
			.output()
			.expect("run git init");
		if !init.status.success() {
			eprintln!("skipping reftable coverage: git does not support --ref-format");
			return;
		}
		git(root, &["config", "user.name", "Patch Test"]);
		git(root, &["config", "user.email", "patch@example.com"]);
		let repository = GitRepo::require(root).expect("discover reftable");

		// No index file yet: staging starts from the unborn HEAD's empty tree.
		let add = "diff --git a/a.txt b/a.txt\nnew file mode 100644\n--- /dev/null\n+++ b/a.txt\n@@ \
		           -0,0 +1 @@\n+one\n";
		repository
			.apply_patch(add, &ApplyOptions { cached: true, ..Default::default() })
			.expect("stage on unborn HEAD");
		let sha = repository
			.commit_create("first", &crate::CommitOptions { no_verify: true, ..Default::default() })
			.expect("first commit");
		assert_eq!(git(root, &["rev-parse", "HEAD"]).trim(), sha);
		assert_eq!(git(root, &["show", "HEAD:a.txt"]), "one\n");
	}

	#[test]
	fn patch_stage_hunks_stages_intent_to_add_and_preserves_unrelated_promise() {
		let temp = init(&[("base.txt", b"one\ntwo\n")]);
		fs::write(temp.path().join("picked.txt"), b"picked\n").expect("write picked");
		fs::write(temp.path().join("promised.txt"), b"promised\n").expect("write promised");
		git(temp.path(), &["add", "-N", "picked.txt", "promised.txt"]);
		fs::write(temp.path().join("base.txt"), b"one changed\ntwo\n").expect("edit base");
		let repo = repo(temp.path());
		let raw = repo.diff_text(&DiffOptions::default()).expect("diff");
		repo
			.stage_hunks(
				&[
					HunkSelection { path: "picked.txt".into(), hunks: HunkSpec::Indices(vec![1]) },
					HunkSelection { path: "base.txt".into(), hunks: HunkSpec::All },
				],
				Some(&raw),
			)
			.expect("stage hunks over intent-to-add");
		// git is the oracle: the create patch lands on the promised entry and
		// the unrelated intent-to-add flag survives the index rewrite.
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(status.contains("A  picked.txt"), "picked.txt staged: {status}");
		assert!(status.contains("M  base.txt"), "base.txt staged: {status}");
		assert!(status.contains(" A promised.txt"), "promised.txt keeps intent-to-add: {status}");
	}

	/// The index stat entry for `path`, as git last recorded it.
	fn index_stat(path: &Path, rela: &str) -> gix::index::entry::Stat {
		let index = gix::open(path).expect("open").open_index().expect("index");
		index
			.entry_by_path(rela.into())
			.unwrap_or_else(|| panic!("{rela} is in the index"))
			.stat
	}

	/// Back-date `path`'s modification time to `when`.
	fn set_mtime(path: &Path, when: std::time::SystemTime) {
		fs::OpenOptions::new()
			.write(true)
			.open(path)
			.and_then(|file| file.set_modified(when))
			.expect("set mtime");
	}

	/// Staging hunks rewrites the index; entries the patch does not touch must
	/// keep their stat cache, or every later `git status` re-hashes them, and
	/// their flags, or a sparse checkout's skipped files read as deleted.
	#[test]
	fn stage_hunks_keeps_stat_cache_and_flags_of_untouched_entries() {
		let temp = init(&[
			("edited.txt", b"one\n"),
			("untouched.txt", b"same\n"),
			("sparse.txt", b"elsewhere\n"),
		]);
		// A stat from the second the index was written is racy and is not
		// kept; give `untouched.txt` an older one, as settled files have.
		let then = std::time::SystemTime::now() - std::time::Duration::from_secs(30);
		set_mtime(&temp.path().join("untouched.txt"), then);
		git(temp.path(), &["update-index", "--refresh"]);
		git(temp.path(), &["update-index", "--skip-worktree", "sparse.txt"]);
		fs::remove_file(temp.path().join("sparse.txt")).expect("drop skipped file");
		let before = index_stat(temp.path(), "untouched.txt");
		assert_ne!(before, Stat::default(), "git records a stat cache");
		fs::write(temp.path().join("edited.txt"), b"two\n").expect("edit");
		let repo = repo(temp.path());
		repo
			.stage_hunks(&[HunkSelection { path: "edited.txt".into(), hunks: HunkSpec::All }], None)
			.expect("stage hunks");
		assert_eq!(index_stat(temp.path(), "untouched.txt"), before);
		assert_eq!(git(temp.path(), &["ls-files", "-v", "sparse.txt"]), "S sparse.txt\n");
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "M  edited.txt\n");
	}

	/// An entry whose stat is as new as the index is racy: git compares its
	/// content, because a same-second, same-size edit leaves the stat alone.
	/// A newer index written later must keep that check, or the edit vanishes
	/// from `git status`.
	#[test]
	fn stage_hunks_keeps_racy_entries_checked_by_content() {
		let temp = init(&[("edited.txt", b"one\n"), ("racy.txt", b"base\n")]);
		git(temp.path(), &["config", "core.trustctime", "false"]);
		let then = std::time::SystemTime::now() - std::time::Duration::from_secs(30);
		// Stage a change, then change the file again within what the index
		// sees as the second it was written, keeping the size.
		fs::write(temp.path().join("racy.txt"), b"one!\n").expect("write");
		set_mtime(&temp.path().join("racy.txt"), then);
		git(temp.path(), &["add", "racy.txt"]);
		fs::write(temp.path().join("racy.txt"), b"two!\n").expect("rewrite");
		set_mtime(&temp.path().join("racy.txt"), then);
		set_mtime(&temp.path().join(".git/index"), then);
		let status = || git(temp.path(), &["--no-optional-locks", "status", "--porcelain"]);
		assert_eq!(status(), "MM racy.txt\n", "git sees the racy edit");

		fs::write(temp.path().join("edited.txt"), b"two\n").expect("edit");
		repo(temp.path())
			.stage_hunks(&[HunkSelection { path: "edited.txt".into(), hunks: HunkSpec::All }], None)
			.expect("stage hunks");
		assert_eq!(status(), "M  edited.txt\nMM racy.txt\n");
	}

	/// Applying to the worktree reads only the files the patch touches: an
	/// unreadable unrelated file must not fail it.
	#[cfg(unix)]
	#[test]
	fn worktree_apply_reads_only_patched_paths() {
		use std::os::unix::fs::PermissionsExt;

		let temp = init(&[("edited.txt", b"one\n"), ("locked.txt", b"secret\n")]);
		fs::write(temp.path().join("edited.txt"), b"two\n").expect("edit");
		let patch = git(temp.path(), &["diff", "--no-ext-diff", "--full-index"]);
		reset(temp.path());
		let locked = temp.path().join("locked.txt");
		fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).expect("lock");
		let repo = repo(temp.path());
		let applied = repo.apply_patch(&patch, &ApplyOptions::default());
		fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).expect("unlock");
		applied.expect("apply ignores unrelated files");
		assert_eq!(fs::read(temp.path().join("edited.txt")).expect("read"), b"two\n");
	}

	#[test]
	fn stage_hunks_commit_split_survives_unadvanced_index_mtime() {
		// Regression for #10130 (the issue-966 split-commit repro): two
		// back-to-back stage_hunks -> commit_create pairs on one reused handle
		// read a stale in-memory index snapshot when every mutation landed in a
		// single mtime tick, so the first commit errored "nothing to commit".
		let temp = init(&[("tracked.txt", b"original\n")]);
		fs::write(temp.path().join("tracked.txt"), b"updated\n").expect("edit tracked");
		fs::write(temp.path().join("new-file.txt"), b"new\n").expect("write new");
		git(temp.path(), &["add", "-N", "new-file.txt"]);
		let repo = repo(temp.path());
		let raw = repo.diff_text(&DiffOptions::default()).expect("diff");

		// Freeze the index mtime so every read collides with the preceding write
		// on the same tick — the exact race the fix removes.
		crate::git::pin_index_mtime(&repo);

		repo
			.stage_hunks(
				&[HunkSelection { path: "new-file.txt".into(), hunks: HunkSpec::All }],
				Some(&raw),
			)
			.expect("stage new file");
		crate::git::pin_index_mtime(&repo);
		repo
			.commit_create("feat: add new file", &crate::types::CommitOptions::default())
			.expect("commit new file");
		crate::git::pin_index_mtime(&repo);
		repo
			.stage_hunks(
				&[HunkSelection { path: "tracked.txt".into(), hunks: HunkSpec::All }],
				Some(&raw),
			)
			.expect("stage tracked file");
		crate::git::pin_index_mtime(&repo);
		repo
			.commit_create("fix: update tracked file", &crate::types::CommitOptions::default())
			.expect("commit tracked file");

		assert_eq!(
			git(temp.path(), &["log", "--format=%s", "-2"]).trim(),
			"fix: update tracked file\nfeat: add new file"
		);
		assert_eq!(git(temp.path(), &["show", "HEAD:tracked.txt"]), "updated\n");
		assert_eq!(git(temp.path(), &["show", "HEAD~1:new-file.txt"]), "new\n");
	}

	#[test]
	fn patch_lines_keep_crlf_and_unterminated_hunk_data() {
		let raw = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\r\n+new\r\n\\ No newline \
		           at end of file";
		let file = parse_file_patch(raw).expect("parse patch");
		assert_eq!(file.raw, raw);
		assert_eq!(file.hunks.len(), 1);
		assert_eq!(file.hunks[0].lines[0].data, b"old\r");
		assert_eq!(file.hunks[0].lines[1].data, b"new\r");
		assert!(file.hunks[0].lines[1].no_newline);
	}

	#[test]
	fn patch_join_and_validation_preserve_binary_terminators() {
		assert_eq!(join_patches(&["one\n\n".into(), "two".into(), String::new()]), "one\n\ntwo\n\n");
		let binary = "diff --git a/a.bin b/a.bin\nindex 1111111..2222222 100644\nGIT binary \
		              patch\nliteral 1\nIc${O300000\n\n";
		let errors = validate_hunk_selections(binary, &[
			HunkSelection { path: "missing".into(), hunks: HunkSpec::Indices(vec![1]) },
			HunkSelection { path: "a.bin".into(), hunks: HunkSpec::Indices(vec![1]) },
		]);
		assert_eq!(errors.len(), 1);
		assert_eq!(errors[0].path, "a.bin");
	}

	#[test]
	fn patch_apply_second_hunk_rewrites_lines_of_the_first() {
		// The second hunk targets `ONE`, a line only the first hunk produced, so
		// it lands behind the forward cursor and takes the materialize-and-splice
		// path instead of the ascending copy-forward one.
		let temp = init(&[("a.txt", b"one\ntwo\nthree\nfour\n")]);
		let patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 \
		             @@\n-one\n+ONE\n two\n@@ -1 +1 @@\n-ONE\n+uno\n";
		let options =
			ApplyOptions { cached: false, index_path: None, reverse: false, three_way: false };
		let repository = repo(temp.path());
		assert!(
			repository
				.can_apply_patch(patch, &options)
				.expect("check overlapping patch")
		);
		repository
			.apply_patch(patch, &options)
			.expect("apply overlapping patch");
		assert_eq!(
			fs::read(temp.path().join("a.txt")).expect("read patched"),
			b"uno\ntwo\nthree\nfour\n"
		);
	}

	#[test]
	fn patch_apply_matches_git_for_text_binary_mode_rename_and_no_eof() {
		let binary: Vec<u8> = (0_u8..=255).cycle().take(4096).collect();
		let files: Vec<(&str, &[u8])> = vec![
			("text.txt", b"alpha\nbeta\ngamma\n"),
			("old.txt", b"rename body\nsecond\n"),
			("noeof.txt", b"before"),
			("script.sh", b"#!/bin/sh\necho hi\n"),
			("data.bin", &binary),
			("deleted.txt", b"delete this unique file\n"),
		];
		let ours = init(&files);
		let oracle = init(&files);
		fs::write(ours.path().join("text.txt"), b"alpha\nBETA\ngamma\n").expect("edit text");
		fs::rename(ours.path().join("old.txt"), ours.path().join("new.txt")).expect("rename");
		fs::write(ours.path().join("new.txt"), b"rename body\nchanged\n").expect("edit rename");
		git(ours.path(), &["add", "-N", "new.txt"]);
		fs::remove_file(ours.path().join("deleted.txt")).expect("delete file");
		fs::write(ours.path().join("created.txt"), b"new unique file\n").expect("create file");
		git(ours.path(), &["add", "-N", "created.txt"]);
		fs::write(ours.path().join("noeof.txt"), b"after").expect("edit no-eof");
		let mut changed_binary = binary;
		changed_binary[7] ^= 0xff;
		changed_binary.extend_from_slice(b"\0tail");
		fs::write(ours.path().join("data.bin"), &changed_binary).expect("edit binary");
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt;
			fs::set_permissions(ours.path().join("script.sh"), fs::Permissions::from_mode(0o755))
				.expect("chmod");
		}
		let patch = git(ours.path(), &["diff", "--no-ext-diff", "--binary", "--find-renames"]);
		reset(ours.path());
		assert!(
			repo(ours.path())
				.can_apply_patch(&patch, &ApplyOptions::default())
				.expect("check patch")
		);
		repo(ours.path())
			.apply_patch(&patch, &ApplyOptions::default())
			.expect("apply worktree");
		let patch_file = oracle.path().join("change.patch");
		fs::write(&patch_file, &patch).expect("write patch");
		git(oracle.path(), &["apply", "--binary", "change.patch"]);
		fs::remove_file(patch_file).expect("remove patch");
		assert_eq!(
			git(ours.path(), &["status", "--porcelain"]),
			git(oracle.path(), &["status", "--porcelain"])
		);
		for path in ["text.txt", "new.txt", "noeof.txt", "script.sh", "data.bin", "created.txt"] {
			assert_eq!(
				fs::read(ours.path().join(path))
					.unwrap_or_else(|err| panic!("read ours {path}: {err}")),
				fs::read(oracle.path().join(path)).expect("read oracle"),
				"{path}"
			);
		}
		assert!(!ours.path().join("deleted.txt").exists());
		assert!(!oracle.path().join("deleted.txt").exists());
		repo(ours.path())
			.apply_patch(&patch, &ApplyOptions {
				cached:     false,
				index_path: None,
				reverse:    true,
				three_way:  false,
			})
			.expect("reverse worktree patch");
		let patch_file = oracle.path().join("change.patch");
		fs::write(&patch_file, &patch).expect("write reverse patch");
		git(oracle.path(), &["apply", "--reverse", "--binary", "change.patch"]);
		fs::remove_file(patch_file).expect("remove reverse patch");
		assert_eq!(
			git(ours.path(), &["status", "--porcelain"]),
			git(oracle.path(), &["status", "--porcelain"])
		);

		reset(ours.path());
		reset(oracle.path());
		repo(ours.path())
			.apply_patch(&patch, &ApplyOptions {
				cached:     true,
				index_path: None,
				reverse:    false,
				three_way:  false,
			})
			.expect("apply cached");
		let patch_file = oracle.path().join("change.patch");
		fs::write(&patch_file, &patch).expect("write patch");
		git(oracle.path(), &["apply", "--cached", "--binary", "change.patch"]);
		fs::remove_file(patch_file).expect("remove patch");
		assert_eq!(git(ours.path(), &["write-tree"]), git(oracle.path(), &["write-tree"]));
		assert_eq!(
			git(ours.path(), &["status", "--porcelain"]),
			git(oracle.path(), &["status", "--porcelain"])
		);
	}

	/// Repo whose blobs are committed verbatim, then checked out again under
	/// `core.autocrlf=true` so LF blobs land as CRLF worktree files.
	fn init_autocrlf(files: &[(&str, &[u8])]) -> TempDir {
		let temp = tempfile::tempdir().expect("tempdir");
		git(temp.path(), &["init", "-q"]);
		git(temp.path(), &["config", "user.name", "Patch Test"]);
		git(temp.path(), &["config", "user.email", "patch@example.com"]);
		git(temp.path(), &["config", "core.autocrlf", "false"]);
		for (path, bytes) in files {
			fs::write(temp.path().join(path), bytes).expect("write fixture");
		}
		git(temp.path(), &["add", "-A"]);
		git(temp.path(), &["commit", "-qm", "base"]);
		git(temp.path(), &["config", "core.autocrlf", "true"]);
		for (path, _) in files {
			fs::remove_file(temp.path().join(path)).expect("remove fixture");
		}
		git(temp.path(), &["checkout", "--", "."]);
		temp
	}

	#[test]
	fn patch_apply_under_autocrlf_matches_git() {
		// Regression: worktree files were patched as raw bytes, so an LF patch
		// never matched a CRLF checkout under `core.autocrlf=true` (the Git for
		// Windows default) and clean CRLF files read as stashable edits.
		// `crlf.txt` keeps CRLF in its blob, so its patch carries CRLF context
		// that git matches against the unconverted file.
		let files: Vec<(&str, &[u8])> =
			vec![("text.txt", b"alpha\nbeta\ngamma\n"), ("crlf.txt", b"one\r\ntwo\r\n")];
		let ours = init_autocrlf(&files);
		let oracle = init_autocrlf(&files);
		assert_eq!(
			fs::read(ours.path().join("text.txt")).expect("read checkout"),
			b"alpha\r\nbeta\r\ngamma\r\n"
		);
		assert!(
			!repo(ours.path())
				.stash_push(None)
				.expect("stash clean checkout")
		);

		fs::write(ours.path().join("text.txt"), b"alpha\r\nBETA\r\ngamma\r\n").expect("edit text");
		fs::write(ours.path().join("crlf.txt"), b"one\r\nTWO\r\n").expect("edit crlf");
		let patch = git(ours.path(), &["diff", "--no-ext-diff"]);
		assert!(patch.contains("+BETA\n"), "{patch}");
		assert!(patch.contains("+TWO\r\n"), "{patch}");
		reset(ours.path());

		for reverse in [false, true] {
			let options = ApplyOptions { reverse, ..ApplyOptions::default() };
			assert!(
				repo(ours.path())
					.can_apply_patch(&patch, &options)
					.expect("check patch"),
				"reverse={reverse}"
			);
			repo(ours.path())
				.apply_patch(&patch, &options)
				.expect("apply worktree");
			let patch_file = oracle.path().join("change.patch");
			fs::write(&patch_file, &patch).expect("write patch");
			let args: &[&str] = if reverse {
				&["apply", "--reverse", "change.patch"]
			} else {
				&["apply", "change.patch"]
			};
			git(oracle.path(), args);
			fs::remove_file(patch_file).expect("remove patch");
			for (path, _) in &files {
				assert_eq!(
					fs::read(ours.path().join(path)).expect("read ours"),
					fs::read(oracle.path().join(path)).expect("read oracle"),
					"{path} reverse={reverse}"
				);
			}
			assert_eq!(
				git(ours.path(), &["status", "--porcelain"]),
				git(oracle.path(), &["status", "--porcelain"])
			);
		}
	}

	#[test]
	fn patch_stage_hunks_selects_indices_and_lines() {
		let original = (1..=20).fold(String::new(), |mut out, line| {
			use std::fmt::Write as _;
			let _ = writeln!(out, "line {line}");
			out
		});
		let temp = init(&[("file.txt", original.as_bytes())]);
		let changed = original
			.replace("line 2\n", "LINE TWO\n")
			.replace("line 18\n", "LINE EIGHTEEN\n");
		fs::write(temp.path().join("file.txt"), changed).expect("edit");
		let diff = git(temp.path(), &["diff", "--no-ext-diff", "--unified=1"]);
		let repository = repo(temp.path());
		repository
			.stage_hunks(
				&[HunkSelection { path: "file.txt".into(), hunks: HunkSpec::Indices(vec![1]) }],
				Some(&diff),
			)
			.expect("stage first hunk");
		let staged = git(temp.path(), &["show", ":file.txt"]);
		assert!(staged.contains("LINE TWO"));
		assert!(staged.contains("line 18"));
		assert!(!staged.contains("LINE EIGHTEEN"));
	}
	#[test]
	fn patch_cached_mixed_creation_uses_dev_null_with_alternate_index() {
		let temp = init(&[("tracked.txt", b"base\n")]);
		fs::create_dir_all(temp.path().join("src")).expect("create src");
		fs::write(temp.path().join("src/new.py"), b"WIP header\nunchanged\n")
			.expect("write WIP file");
		let repository = repo(temp.path());
		let created = repository
			.diff_no_index(Path::new("/dev/null"), Path::new("src/new.py"), true)
			.expect("creation patch");
		assert!(created.contains("--- /dev/null"));

		git(temp.path(), &["add", "src/new.py"]);
		fs::write(temp.path().join("tracked.txt"), b"changed\n").expect("edit tracked");
		fs::write(temp.path().join("src/new.py"), b"WIP header\nagent-edit\n")
			.expect("edit WIP file");
		let modified = repository
			.diff_text(&DiffOptions { binary: true, ..DiffOptions::default() })
			.expect("mixed tracked patch");
		assert!(modified.contains("--- a/src/new.py"));

		let ours_index = temp.path().join("ours-mixed.index");
		let oracle_index = temp.path().join("oracle-mixed.index");
		repository
			.read_tree("HEAD", Some(&ours_index))
			.expect("seed ours index");
		git_with_index(temp.path(), &oracle_index, &["read-tree", "HEAD"]);
		let options = ApplyOptions {
			cached:     true,
			index_path: Some(ours_index.clone()),
			reverse:    false,
			three_way:  false,
		};
		repository
			.apply_patch(&created, &options)
			.expect("apply creation patch");
		repository
			.apply_patch(&modified, &options)
			.expect("apply following modification patch");

		let creation_file = temp.path().join("creation.patch");
		let modified_file = temp.path().join("modified.patch");
		fs::write(&creation_file, &created).expect("write creation patch");
		fs::write(&modified_file, &modified).expect("write modified patch");
		git_with_index(temp.path(), &oracle_index, &[
			"apply",
			"--cached",
			"--binary",
			"creation.patch",
		]);
		git_with_index(temp.path(), &oracle_index, &[
			"apply",
			"--cached",
			"--binary",
			"modified.patch",
		]);
		let ours_tree = repository
			.write_tree(Some(&ours_index))
			.expect("write ours mixed tree");
		let oracle_tree = git_with_index(temp.path(), &oracle_index, &["write-tree"]);
		assert_eq!(ours_tree, oracle_tree.trim());
	}

	#[test]
	fn patch_cached_refuses_a_path_that_is_both_file_and_directory() {
		let temp = init(&[("a/X/f", b"hi\n")]);
		let repository = repo(temp.path());
		let cached = ApplyOptions { cached: true, ..Default::default() };
		let link = "diff --git a/a/X b/a/X\nnew file mode 120000\n--- /dev/null\n+++ b/a/X\n@@ -0,0 \
		            +1 @@\n+target\n\\ No newline at end of file\n";
		let delete = "diff --git a/a/X/f b/a/X/f\ndeleted file mode 100644\n--- a/a/X/f\n+++ \
		              /dev/null\n@@ -1 +0,0 @@\n-hi\n";

		// The link alone would leave `a/X` beside `a/X/f`: git refuses that
		// index.
		assert!(
			!repository
				.can_apply_patch(link, &cached)
				.expect("check link")
		);
		let err = repository
			.apply_patch(link, &cached)
			.expect_err("link over a tracked directory");
		assert!(
			err.to_string()
				.contains("'a/X' appears as both a file and as a directory"),
			"{err}"
		);
		assert_eq!(git(temp.path(), &["ls-files", "-s"]).lines().count(), 1);

		// With the directory's file deleted later in the same patch set, it
		// applies.
		let both = format!("{link}{delete}");
		repository
			.apply_patch(&both, &cached)
			.expect("link replacing the directory");
		let staged = git(temp.path(), &["ls-files", "-s"]);
		assert!(
			staged.starts_with("120000 ")
				&& staged.ends_with("\ta/X\n")
				&& staged.lines().count() == 1,
			"{staged}"
		);
	}

	#[test]
	fn patch_cached_alternate_index_matches_git_and_preserves_real_index() {
		let temp = init(&[("file.txt", b"base\n")]);
		fs::write(temp.path().join("file.txt"), b"patched\n").expect("edit");
		let patch = git(temp.path(), &["diff", "--no-ext-diff", "--full-index"]);
		reset(temp.path());
		let repository = repo(temp.path());
		let ours_index = temp.path().join("ours.index");
		let oracle_index = temp.path().join("oracle.index");
		repository
			.read_tree("HEAD", Some(&ours_index))
			.expect("seed ours index");
		git_with_index(temp.path(), &oracle_index, &["read-tree", "HEAD"]);
		let real_index_before = fs::read(temp.path().join(".git/index")).expect("real index");
		let options = ApplyOptions {
			cached:     true,
			index_path: Some(ours_index.clone()),
			reverse:    false,
			three_way:  false,
		};
		let ours_before_check = fs::read(&ours_index).expect("ours index before check");
		assert!(
			repository
				.can_apply_patch(&patch, &options)
				.expect("alternate index check")
		);
		assert_eq!(fs::read(&ours_index).expect("ours index after check"), ours_before_check);
		repository
			.apply_patch(&patch, &options)
			.expect("apply alternate index");
		let patch_file = temp.path().join("alternate.patch");
		fs::write(&patch_file, &patch).expect("write patch");
		git_with_index(temp.path(), &oracle_index, &[
			"apply",
			"--cached",
			"--binary",
			"alternate.patch",
		]);
		fs::remove_file(patch_file).expect("remove patch");
		let ours_tree = repository
			.write_tree(Some(&ours_index))
			.expect("write ours tree");
		let oracle_tree = git_with_index(temp.path(), &oracle_index, &["write-tree"]);
		assert_eq!(ours_tree, oracle_tree.trim());
		assert_eq!(
			fs::read(temp.path().join(".git/index")).expect("real index after"),
			real_index_before
		);
	}

	#[test]
	fn patch_three_way_check_merges_drift_and_rejects_conflict() {
		// Drift and patch stay one unchanged line apart: like `git merge-file`,
		// gix conflicts on adjacent edits.
		let temp = init(&[("file.txt", b"one\ntwo\nthree\nfour\nfive\n")]);
		fs::write(temp.path().join("file.txt"), b"one\ntwo\nthree\nFOUR\nfive\n")
			.expect("patch edit");
		let patch = git(temp.path(), &["diff", "--no-ext-diff", "--full-index"]);
		reset(temp.path());
		fs::write(temp.path().join("file.txt"), b"ONE\ntwo\nthree\nfour\nfive\n").expect("drift");
		let repository = repo(temp.path());
		assert!(
			!repository
				.can_apply_patch(&patch, &ApplyOptions::default())
				.expect("direct check")
		);
		let three_way =
			ApplyOptions { cached: false, index_path: None, reverse: false, three_way: true };
		assert!(
			repository
				.can_apply_patch(&patch, &three_way)
				.expect("three-way check")
		);
		repository
			.apply_patch(&patch, &three_way)
			.expect("three-way apply");
		assert_eq!(
			fs::read(temp.path().join("file.txt")).expect("merged file"),
			b"ONE\ntwo\nthree\nFOUR\nfive\n"
		);

		reset(temp.path());
		fs::write(temp.path().join("file.txt"), b"one\ntwo\nthree\nOTHER\nfive\n").expect("conflict");
		assert!(
			!repository
				.can_apply_patch(&patch, &three_way)
				.expect("conflict check")
		);
	}

	#[test]
	fn patch_cherry_pick_and_stash_are_fail_clean() {
		let temp = init(&[("file.txt", b"base\n"), (".gitignore", b"ignored.txt\n")]);
		let base_branch = git(temp.path(), &["branch", "--show-current"])
			.trim()
			.to_owned();
		let base_sha = git(temp.path(), &["rev-parse", "HEAD"]).trim().to_owned();
		git(temp.path(), &["checkout", "-qb", "topic"]);
		fs::write(temp.path().join("file.txt"), b"base\ntopic\n").expect("topic edit");
		git(temp.path(), &["commit", "-qam", "topic change"]);
		let topic = git(temp.path(), &["rev-parse", "HEAD"]).trim().to_owned();
		fs::write(temp.path().join("remaining.txt"), b"remaining\n").expect("remaining edit");
		git(temp.path(), &["add", "remaining.txt"]);
		git(temp.path(), &["commit", "-qm", "remaining change"]);
		let topic_tip = git(temp.path(), &["rev-parse", "HEAD"]).trim().to_owned();
		git(temp.path(), &["checkout", "-q", &base_branch]);
		let repository = repo(temp.path());
		repository.cherry_pick(&topic).expect("clean cherry-pick");
		assert_eq!(fs::read(temp.path().join("file.txt")).expect("read"), b"base\ntopic\n");
		assert!(matches!(repository.cherry_pick(&topic), Err(Error::EmptyCherryPick { .. })));
		for commit in repository
			.rev_list_range(&base_sha, &topic_tip)
			.expect("topic range")
		{
			match repository.cherry_pick(&commit) {
				Ok(()) | Err(Error::EmptyCherryPick { .. }) => {},
				Err(error) => panic!("range cherry-pick failed: {error}"),
			}
		}
		assert_eq!(
			fs::read(temp.path().join("remaining.txt")).expect("remaining landed"),
			b"remaining\n"
		);
		let conflict = init(&[("file.txt", b"base\n")]);
		let conflict_base = git(conflict.path(), &["branch", "--show-current"])
			.trim()
			.to_owned();
		git(conflict.path(), &["checkout", "-qb", "other"]);
		fs::write(conflict.path().join("file.txt"), b"other\n").expect("other edit");
		git(conflict.path(), &["commit", "-qam", "other"]);
		let other = git(conflict.path(), &["rev-parse", "HEAD"])
			.trim()
			.to_owned();
		git(conflict.path(), &["checkout", "-q", &conflict_base]);
		fs::write(conflict.path().join("file.txt"), b"current\n").expect("current edit");
		git(conflict.path(), &["commit", "-qam", "current"]);
		let before_head = git(conflict.path(), &["rev-parse", "HEAD"]);
		let before_index = fs::read(conflict.path().join(".git/index")).expect("conflict index");
		assert!(matches!(repo(conflict.path()).cherry_pick(&other), Err(Error::Conflict { .. })));
		assert_eq!(git(conflict.path(), &["rev-parse", "HEAD"]), before_head);
		assert_eq!(
			fs::read(conflict.path().join(".git/index")).expect("conflict index after"),
			before_index
		);
		assert_eq!(fs::read(conflict.path().join("file.txt")).expect("conflict file"), b"current\n");

		fs::write(temp.path().join("file.txt"), b"base\ntopic\nstaged\n").expect("staged edit");
		git(temp.path(), &["add", "file.txt"]);
		fs::write(temp.path().join("file.txt"), b"base\ntopic\nstaged\nworktree\n")
			.expect("worktree edit");
		fs::write(temp.path().join("untracked.txt"), b"untracked\n").expect("untracked");
		fs::write(temp.path().join("ignored.txt"), b"ignored\n").expect("ignored");
		assert!(
			repository
				.stash_push(Some("roundtrip"))
				.expect("stash push")
		);
		assert!(!temp.path().join("untracked.txt").exists());
		assert!(temp.path().join("ignored.txt").exists());
		assert!(repository.stash_try_pop(true).expect("stash pop"));
		assert_eq!(
			fs::read(temp.path().join("file.txt")).expect("restored"),
			b"base\ntopic\nstaged\nworktree\n"
		);
		assert_eq!(
			fs::read(temp.path().join("untracked.txt")).expect("restored untracked"),
			b"untracked\n"
		);
		assert_eq!(fs::read(temp.path().join("ignored.txt")).expect("ignored remains"), b"ignored\n");

		reset(temp.path());
		fs::write(temp.path().join("file.txt"), b"stashed\n").expect("stash conflict edit");
		assert!(repository.stash_push(None).expect("stash conflict"));
		fs::write(temp.path().join("file.txt"), b"current\n").expect("current conflict edit");
		let before_file = fs::read(temp.path().join("file.txt")).expect("before file");
		let before_index = fs::read(temp.path().join(".git/index")).expect("before index");
		let before_stash = git(temp.path(), &["rev-parse", "refs/stash"]);
		assert!(!repository.stash_try_pop(false).expect("conflicting pop"));
		assert_eq!(fs::read(temp.path().join("file.txt")).expect("after file"), before_file);
		assert_eq!(fs::read(temp.path().join(".git/index")).expect("after index"), before_index);
		assert_eq!(git(temp.path(), &["rev-parse", "refs/stash"]), before_stash);
	}
	#[test]
	fn patch_stash_pop_preserves_older_stack_entry() {
		let temp = init(&[("file.txt", b"base\n")]);
		let repository = repo(temp.path());
		fs::write(temp.path().join("file.txt"), b"first\n").expect("first stash");
		assert!(repository.stash_push(Some("first")).expect("push first"));
		let first = git(temp.path(), &["rev-parse", "refs/stash"]);
		fs::write(temp.path().join("file.txt"), b"second\n").expect("second stash");
		assert!(repository.stash_push(Some("second")).expect("push second"));
		assert_ne!(git(temp.path(), &["rev-parse", "refs/stash"]), first);
		assert!(repository.stash_try_pop(false).expect("pop second"));
		assert_eq!(git(temp.path(), &["rev-parse", "refs/stash"]), first);
		assert_eq!(fs::read(temp.path().join("file.txt")).expect("second restored"), b"second\n");
	}

	/// Superproject tracking gitlink `module` at the first of two module
	/// commits: checked out there when `initialized`, an empty directory
	/// otherwise. Module commits carry fixed dates and no signature (a user's
	/// `commit.gpgsign` stamps the signing time into the id), so every fixture
	/// shares the same `(old, new)` commit ids.
	fn gitlink_fixture(initialized: bool) -> (TempDir, String, String) {
		let temp = init(&[("file.txt", b"base\n")]);
		let module = temp.path().join("module");
		fs::create_dir(&module).expect("create module");
		git(&module, &["init", "-q"]);
		let commit = |content: &[u8]| {
			fs::write(module.join("f.txt"), content).expect("write module file");
			git(&module, &["add", "f.txt"]);
			let status = Command::new("git")
				.current_dir(&module)
				.env("GIT_AUTHOR_DATE", "2000-01-01T00:00:00Z")
				.env("GIT_COMMITTER_DATE", "2000-01-01T00:00:00Z")
				.args([
					"-c",
					"user.name=Patch Test",
					"-c",
					"user.email=patch@example.com",
					"-c",
					"commit.gpgsign=false",
					"commit",
					"-qm",
					"module",
				])
				.status()
				.expect("run git commit");
			assert!(status.success(), "module commit failed");
			git(&module, &["rev-parse", "HEAD"]).trim().to_owned()
		};
		let old = commit(b"one\n");
		let new = commit(b"two\n");
		git(&module, &["checkout", "-q", &old]);
		git(temp.path(), &["update-index", "--add", "--cacheinfo", &format!("160000,{old},module")]);
		git(temp.path(), &["commit", "-qm", "add gitlink"]);
		if !initialized {
			fs::remove_dir_all(&module).expect("remove module checkout");
			fs::create_dir(&module).expect("create empty module");
		}
		(temp, old, new)
	}

	/// Index, status, and the `module` and `moved` directory listings (`None`
	/// when absent).
	fn gitlink_snapshot(path: &Path) -> (String, String, Vec<Option<Vec<String>>>) {
		let listings = ["module", "moved"]
			.iter()
			.map(|dir| {
				fs::read_dir(path.join(dir)).ok().map(|entries| {
					let mut names: Vec<String> = entries
						.map(|entry| {
							entry
								.expect("gitlink dir entry")
								.file_name()
								.to_string_lossy()
								.into_owned()
						})
						.collect();
					names.sort();
					names
				})
			})
			.collect();
		(git(path, &["ls-files", "--stage"]), git(path, &["status", "--porcelain"]), listings)
	}

	/// Apply `patch` to `ours` and `git apply` it to `oracle`, then assert both
	/// agree on success, `can_apply_patch`, and the resulting gitlink state.
	fn assert_gitlink_apply_matches_git(
		ours: &Path,
		oracle: &Path,
		patch: &str,
		options: &ApplyOptions,
		case: &str,
	) {
		let repository = repo(ours);
		let checked = repository
			.can_apply_patch(patch, options)
			.expect("check patch");
		let applied = repository.apply_patch(patch, options);
		fs::write(oracle.join(".git/change.patch"), patch).expect("write patch");
		let mut args = vec!["apply"];
		if options.cached {
			args.push("--cached");
		}
		if options.reverse {
			args.push("--reverse");
		}
		args.push(".git/change.patch");
		let expected = Command::new("git")
			.current_dir(oracle)
			.args(args)
			.output()
			.expect("run git apply");
		assert_eq!(
			applied.is_ok(),
			expected.status.success(),
			"{case}: ours {applied:?}, git {}",
			String::from_utf8_lossy(&expected.stderr)
		);
		assert_eq!(checked, expected.status.success(), "{case}");
		assert_eq!(gitlink_snapshot(ours), gitlink_snapshot(oracle), "{case}");
	}

	#[test]
	fn cached_apply_waits_for_another_process_to_release_the_index_lock() {
		// Regression: the index write gave up at once on a held `index.lock`
		// (a prompt's `git status`), leaving the entry at its old blob.
		let temp = init(&[("file.txt", b"one\n")]);
		fs::write(temp.path().join("file.txt"), b"two\n").expect("edit");
		let patch = repo(temp.path())
			.diff_text(&DiffOptions::default())
			.expect("patch");
		let lock = temp.path().join(".git/index.lock");
		fs::write(&lock, b"").expect("hold the lock");
		std::thread::scope(|scope| {
			scope.spawn(|| {
				std::thread::sleep(Duration::from_millis(150));
				fs::remove_file(&lock).expect("release the lock");
			});
			repo(temp.path())
				.apply_patch(&patch, &ApplyOptions {
					cached:     true,
					index_path: None,
					reverse:    false,
					three_way:  false,
				})
				.expect("apply once the lock is free");
		});
		assert_eq!(git(temp.path(), &["diff", "--cached", "--name-only"]).trim(), "file.txt");
		assert_eq!(git(temp.path(), &["diff", "--name-only"]).trim(), "");
	}

	#[test]
	fn worktree_apply_of_gitlink_patches_matches_git() {
		// Regression: worktree application found no source for a submodule
		// directory ("does not exist") and materialized added gitlinks as blobs.
		for initialized in [true, false] {
			for (kind, reverse) in [("update", false), ("delete", false), ("delete", true)] {
				let (ours, old, new) = gitlink_fixture(initialized);
				let (oracle, ..) = gitlink_fixture(initialized);
				if kind == "update" {
					git(ours.path(), &["update-index", "--cacheinfo", &format!("160000,{new},module")]);
				} else {
					git(ours.path(), &["update-index", "--force-remove", "module"]);
				}
				let patch = repo(ours.path())
					.diff_text(&DiffOptions { cached: true, ..DiffOptions::default() })
					.expect("gitlink patch");
				git(ours.path(), &[
					"update-index",
					"--add",
					"--cacheinfo",
					&format!("160000,{old},module"),
				]);
				assert_gitlink_apply_matches_git(
					ours.path(),
					oracle.path(),
					&patch,
					&ApplyOptions { reverse, ..ApplyOptions::default() },
					&format!("{kind} reverse={reverse} initialized={initialized}"),
				);
			}
		}
	}

	#[test]
	fn gitlink_pure_rename_applies_like_git() {
		// Regression: a header-only gitlink rename has no `Subproject commit`
		// line, so apply failed instead of keeping the source commit.
		for initialized in [true, false] {
			for cached in [true, false] {
				let (ours, old, _) = gitlink_fixture(initialized);
				let (oracle, ..) = gitlink_fixture(initialized);
				git(ours.path(), &["update-index", "--force-remove", "module"]);
				git(ours.path(), &[
					"update-index",
					"--add",
					"--cacheinfo",
					&format!("160000,{old},moved"),
				]);
				let patch = repo(ours.path())
					.diff_text(&DiffOptions { cached: true, ..DiffOptions::default() })
					.expect("gitlink rename patch");
				assert!(patch.contains("rename to moved") && !patch.contains("@@"), "{patch}");
				git(ours.path(), &["reset", "-q"]);
				for reverse in [false, true] {
					assert_gitlink_apply_matches_git(
						ours.path(),
						oracle.path(),
						&patch,
						&ApplyOptions { cached, reverse, ..ApplyOptions::default() },
						&format!("cached={cached} reverse={reverse} initialized={initialized}"),
					);
				}
			}
		}
	}

	/// Apply `patches` to `ours` and to `oracle` through the git CLI, then
	/// assert both indexes describe the same tree.
	fn assert_cached_apply_matches_git(temp: &TempDir, repository: &GitRepo, patches: &[&str]) {
		let ours_index = temp.path().join("ours-space.index");
		let oracle_index = temp.path().join("oracle-space.index");
		repository
			.read_tree("HEAD", Some(&ours_index))
			.expect("seed ours index");
		git_with_index(temp.path(), &oracle_index, &["read-tree", "HEAD"]);
		let options = ApplyOptions {
			cached:     true,
			index_path: Some(ours_index.clone()),
			reverse:    false,
			three_way:  false,
		};
		for (position, patch) in patches.iter().enumerate() {
			repository
				.apply_patch(patch, &options)
				.unwrap_or_else(|err| panic!("apply patch {position}: {err}"));
			let file = temp.path().join(format!("space-{position}.patch"));
			fs::write(&file, patch).expect("write patch");
			git_with_index(temp.path(), &oracle_index, &[
				"apply",
				"--cached",
				"--binary",
				&format!("space-{position}.patch"),
			]);
		}
		let ours_tree = repository
			.write_tree(Some(&ours_index))
			.expect("write ours tree");
		let oracle_tree = git_with_index(temp.path(), &oracle_index, &["write-tree"]);
		assert_eq!(ours_tree, oracle_tree.trim());
	}

	#[test]
	fn patch_round_trips_binary_changes_with_space_paths() {
		let temp = init(&[("assets/old logo.png", b"\0PNG old\0")]);
		fs::write(temp.path().join("assets/old logo.png"), b"\0PNG new\0").expect("edit binary");
		let repository = repo(temp.path());
		let modified = repository
			.diff_text(&DiffOptions { binary: true, ..DiffOptions::default() })
			.expect("render binary modify patch");
		assert!(
			modified.contains("diff --git a/assets/old logo.png b/assets/old logo.png"),
			"{modified}"
		);
		fs::write(temp.path().join("assets/new logo.png"), b"\0PNG fresh\0")
			.expect("write untracked");
		let created = repository
			.diff_no_index(Path::new("/dev/null"), Path::new("assets/new logo.png"), true)
			.expect("render binary create patch");
		assert!(created.contains("GIT binary patch"), "{created}");
		assert_cached_apply_matches_git(&temp, &repository, &[&modified, &created]);
	}

	#[test]
	fn patch_applies_rename_and_mode_changes_with_space_paths() {
		let temp = init(&[("old name.txt", b"one\ntwo\n"), ("mode file.txt", b"content\n")]);
		git(temp.path(), &["mv", "old name.txt", "new name.txt"]);
		git(temp.path(), &["update-index", "--chmod=+x", "mode file.txt"]);
		let repository = repo(temp.path());
		let patch = repository
			.diff_text(&DiffOptions { cached: true, ..DiffOptions::default() })
			.expect("render staged rename and mode change");
		assert!(patch.contains("rename from old name.txt"), "{patch}");
		assert!(patch.contains("rename to new name.txt"), "{patch}");
		assert!(patch.contains("old mode 100644"), "{patch}");
		assert_cached_apply_matches_git(&temp, &repository, &[&patch]);
	}

	#[test]
	fn patch_parses_quoted_paths_on_all_platforms() {
		let raw = concat!(
			"diff --git \"a/weird \\\"name\\\".bin\" \"b/weird \\\"name\\\".bin\"\n",
			"old mode 100644\n",
			"new mode 100755\n",
		);
		let patch = parse_file_patch(raw).expect("parse quoted header");
		assert_eq!(patch.old_path.as_deref(), Some("weird \"name\".bin"));
		assert_eq!(patch.new_path.as_deref(), Some("weird \"name\".bin"));
	}

	#[test]
	fn patch_rejects_octal_escapes_git_rejects() {
		for escape in ["\\7", "\\12", "\\777", "\\400"] {
			let raw = format!(
				"diff --git \"a/{escape}.txt\" \"b/{escape}.txt\"\nold mode 100644\nnew mode 100755\n"
			);
			let message = match parse_file_patch(&raw) {
				Err(ApplyFailure::Invalid(message)) => message,
				other => panic!("{escape}: {other:?}"),
			};
			assert!(message.contains("invalid octal escape"), "{escape}: {message}");
		}
		let raw =
			"diff --git \"a/\\040name.txt\" \"b/\\040name.txt\"\nold mode 100644\nnew mode 100755\n";
		let patch = parse_file_patch(raw).expect("three-digit octal space");
		assert_eq!(patch.old_path.as_deref(), Some(" name.txt"));
		assert_eq!(patch.new_path.as_deref(), Some(" name.txt"));
	}

	#[cfg(not(windows))]
	#[test]
	fn patch_quotes_paths_that_cannot_be_written_verbatim() {
		let temp = init(&[("tracked.txt", b"base\n")]);
		let weird = "weird \"name\".bin";
		fs::write(temp.path().join(weird), b"\0binary\0").expect("write quoted-name binary");
		let repository = repo(temp.path());
		let created = repository
			.diff_no_index(Path::new("/dev/null"), Path::new(weird), true)
			.expect("render quoted create patch");
		assert!(
			created
				.starts_with("diff --git \"a/weird \\\"name\\\".bin\" \"b/weird \\\"name\\\".bin\"\n"),
			"{created}"
		);
		assert_cached_apply_matches_git(&temp, &repository, &[&created]);
		let ours_index = temp.path().join("ours-space.index");
		assert!(git_with_index(temp.path(), &ours_index, &["ls-files", "-z"]).contains(weird));
	}

	/// A binary patch records the blob it replaces. Applying it onto a different
	/// blob, forward or reverse, must fail and leave that blob in the index:
	/// a literal block would otherwise overwrite it.
	#[test]
	fn binary_patch_refuses_a_different_preimage() {
		let original = b"\0draft-base\0";
		let drafted = b"\0drafted\0";
		let later = b"\0later-commit\0";
		let temp = init(&[("data.bin", original)]);
		let preimage = git(temp.path(), &["rev-parse", "HEAD:data.bin"]);
		fs::write(temp.path().join("data.bin"), drafted).expect("write drafted bytes");
		let repository = repo(temp.path());
		let patch = repository
			.diff_text(&DiffOptions { binary: true, ..DiffOptions::default() })
			.expect("render binary patch");
		assert!(patch.contains("GIT binary patch"), "{patch}");
		assert!(patch.contains(preimage.trim()), "patch must name the preimage blob: {patch}");
		reset(temp.path());

		let cached =
			ApplyOptions { cached: true, index_path: None, reverse: false, three_way: false };
		let reversed =
			ApplyOptions { cached: true, index_path: None, reverse: true, three_way: false };
		assert!(
			repository
				.can_apply_patch(&patch, &cached)
				.expect("check matching preimage")
		);
		repository
			.apply_patch(&patch, &cached)
			.expect("apply onto the recorded preimage");
		let drafted_id = git(temp.path(), &["rev-parse", ":data.bin"]);
		assert_ne!(drafted_id.trim(), preimage.trim());
		// The index now holds the postimage, so only the reverse direction
		// applies.
		assert!(
			!repository
				.can_apply_patch(&patch, &cached)
				.expect("forward onto postimage")
		);
		assert!(
			repository
				.can_apply_patch(&patch, &reversed)
				.expect("reverse onto postimage")
		);

		reset(temp.path());
		fs::write(temp.path().join("data.bin"), later).expect("write later bytes");
		git(temp.path(), &["add", "data.bin"]);
		let kept = git(temp.path(), &["rev-parse", ":data.bin"]);
		assert_ne!(kept.trim(), preimage.trim());
		assert_ne!(kept.trim(), drafted_id.trim());
		assert!(
			!repository
				.can_apply_patch(&patch, &cached)
				.expect("forward onto other blob")
		);
		assert!(
			!repository
				.can_apply_patch(&patch, &reversed)
				.expect("reverse onto other blob")
		);
		let err = repository
			.apply_patch(&patch, &cached)
			.expect_err("refuse to overwrite a different blob");
		assert!(err.to_string().contains("does not match"), "{err}");
		assert_eq!(git(temp.path(), &["rev-parse", ":data.bin"]), kept);
	}

	/// A mode-only change of a binary file still names the unchanged blob. The
	/// mode applies when that blob is current, and is refused when it is not.
	#[cfg(unix)]
	#[test]
	fn binary_mode_change_refuses_a_different_blob() {
		use std::os::unix::fs::PermissionsExt;
		let bytes = b"\0same-bytes\0";
		let temp = init(&[("data.bin", bytes)]);
		let preimage = git(temp.path(), &["rev-parse", "HEAD:data.bin"]);
		let path = temp.path().join("data.bin");
		let mut perms = fs::metadata(&path).expect("stat").permissions();
		perms.set_mode(0o755);
		fs::set_permissions(&path, perms).expect("chmod");
		let repository = repo(temp.path());
		let worktree_patch = repository
			.diff_text(&DiffOptions { binary: true, ..DiffOptions::default() })
			.expect("render mode patch");
		assert!(worktree_patch.contains("old mode 100644\nnew mode 100755\n"), "{worktree_patch}");
		assert!(
			worktree_patch.contains(preimage.trim()),
			"mode patch must name the unchanged blob: {worktree_patch}"
		);
		let new_id = repository
			.write_blob(bytes)
			.expect("freeze mode-change bytes");
		let patch = repository
			.diff_blobs(
				&crate::types::BlobChange {
					path:     "data.bin".to_owned(),
					old_id:   Some(preimage.trim().to_owned()),
					new_id:   Some(new_id),
					old_mode: Some("100644".to_owned()),
					new_mode: Some("100755".to_owned()),
				},
				true,
			)
			.expect("render frozen mode patch");
		assert_eq!(patch, worktree_patch);
		reset(temp.path());

		let cached =
			ApplyOptions { cached: true, index_path: None, reverse: false, three_way: false };
		repository
			.apply_patch(&patch, &cached)
			.expect("apply mode onto the same bytes");
		let staged = git(temp.path(), &["ls-files", "-s", "data.bin"]);
		assert!(staged.starts_with("100755"), "{staged}");
		assert_eq!(git(temp.path(), &["rev-parse", ":data.bin"]).trim(), preimage.trim());

		reset(temp.path());
		fs::write(&path, b"\0other-bytes\0").expect("diverge");
		git(temp.path(), &["add", "data.bin"]);
		let kept = git(temp.path(), &["rev-parse", ":data.bin"]);
		let err = repository
			.apply_patch(&patch, &cached)
			.expect_err("refuse mode change onto a different blob");
		assert!(err.to_string().contains("does not match"), "{err}");
		assert_eq!(git(temp.path(), &["rev-parse", ":data.bin"]), kept);
	}
}
