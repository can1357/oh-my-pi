//! Unmerged-index support: the inventory of an in-progress merge, rebase,
//! cherry-pick, revert or `am`, its stages, path resolution, pre-merge
//! previews, and leftover-marker scans.
//!
//! Everything here is backed by the index (stages 1-3) plus the operation's
//! state files; a preview is the one place that runs git, because only git's
//! own `ort` strategy predicts what `git merge` would do (rename detection,
//! directory/file conflicts).

use std::{
	collections::{BTreeMap, BTreeSet},
	path::{Path, PathBuf},
};

use gix::{
	attrs::StateRef,
	bstr::{BStr, ByteSlice},
	index::entry::Stage,
};

use super::{GitRepo, open::load_index_or_empty};
use crate::{
	error::{Error, Result},
	types::{
		DiffOptions, MERGE_STAGE_BYTES, MarkerHit, MergePreview, MergeResolveReport,
		MergeStageContent, MergeState, RebasePreview, RebasePreviewOutcome, ResolveChoice,
		ResolveOutcome, ResolveRequest, ResolveStatus, UnmergedEntry, UnmergedKind, UnmergedStage,
	},
};

/// Maximum staged blob size scanned for markers.
const MARKER_SCAN_BYTES: usize = 16 * 1024 * 1024;
/// Bytes inspected when deciding whether a blob is binary.
const BINARY_SNIFF_BYTES: usize = 8000;
/// Cap on preview notes.
const PREVIEW_NOTE_LIMIT: usize = 200;
/// Width of git's conflict markers unless `conflict-marker-size` says
/// otherwise.
const DEFAULT_MARKER_SIZE: usize = 7;

/// The empty tree: a root commit's patch is its diff against this.
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// A temporary object directory previews write into instead of the
/// repository's own store, so a read leaves no unreachable objects behind.
/// `GIT_OBJECT_DIRECTORY` points here and the repository's real store is the
/// alternate, so reads fall through to packed and loose objects as usual.
/// The directory is removed on drop.
struct ObjectQuarantine {
	/// The temporary directory holding `objects/`.
	dir:      PathBuf,
	/// `<dir>/objects`, the object directory git writes new objects into.
	objects:  PathBuf,
	/// The repository's real object directory, read through the alternate.
	alternate: PathBuf,
}

impl ObjectQuarantine {
	fn new(common_dir: &Path) -> Result<Self> {
		use std::sync::atomic::{AtomicU64, Ordering};
		static NEXT: AtomicU64 = AtomicU64::new(0);
		let serial = NEXT.fetch_add(1, Ordering::Relaxed);
		let dir = std::env::temp_dir().join(format!("omp-merge-preview-{}-{serial}", std::process::id()));
		let objects = dir.join("objects");
		std::fs::create_dir_all(objects.join("pack"))
			.and_then(|()| std::fs::create_dir_all(objects.join("info")))
			.map_err(|err| Error::backend("git merge-tree", err))?;
		Ok(Self { dir, objects, alternate: common_dir.join("objects") })
	}
}

impl Drop for ObjectQuarantine {
	fn drop(&mut self) {
		let _ = std::fs::remove_dir_all(&self.dir);
	}
}

/// What the index holds above stage 0.
#[derive(Default)]
struct UnmergedIndex {
	/// Paths with valid UTF-8 names, sorted, with their stages.
	entries:  Vec<UnmergedEntry>,
	/// Paths whose names are not valid UTF-8 (see
	/// [`MergeState::non_utf8_paths`]).
	non_utf8: usize,
}

impl GitRepo {
	/// The unresolved paths of the operation in progress, with the operation,
	/// both side labels, and sequenced progress.
	pub fn merge_state(&self) -> Result<MergeState> {
		let operation = self.operation_kind()?;
		let (ours, theirs) = self.merge_labels(operation);
		let (applied, total) = self.merge_progress();
		let unmerged = self.unmerged_index()?;
		Ok(MergeState {
			operation,
			ours,
			theirs,
			applied,
			total,
			entries: unmerged.entries,
			non_utf8_paths: unmerged.non_utf8,
		})
	}

	/// One stage's content for `path` (`stage` 1 base, 2 ours, 3 theirs).
	pub fn merge_stage_content(&self, path: &str, stage: u8) -> Result<MergeStageContent> {
		let slot = stage
			.checked_sub(1)
			.filter(|slot| *slot <= 2)
			.ok_or_else(|| Error::backend("git show", format!("stage {stage} is not 1-3")))?;
		let entry = self
			.unmerged_entries()?
			.into_iter()
			.find(|entry| entry.path == path)
			.ok_or_else(|| {
				Error::backend("git show", format!("stage {stage} of {path} is not in the index"))
			})?;
		let stage_entry = entry.stages[usize::from(slot)].clone().ok_or_else(|| {
			Error::backend("git show", format!("stage {stage} of {path} is not in the index"))
		})?;
		let repo = self.gix_objects()?;
		let id = gix::ObjectId::from_hex(stage_entry.id.as_bytes())
			.map_err(|err| Error::backend("git show", err))?;
		let object = repo
			.find_object(id)
			.map_err(|err| Error::backend("git show", err))?;
		let Ok(mut blob) = object.try_into_blob() else {
			// A directory or submodule stage has no text to show.
			return Ok(MergeStageContent { bytes: Vec::new(), truncated: false, binary: true });
		};
		let data = blob.take_data();
		let truncated = data.len() > MERGE_STAGE_BYTES;
		let bytes = data[..data.len().min(MERGE_STAGE_BYTES)].to_vec();
		let binary = is_binary(&bytes);
		Ok(MergeStageContent { bytes, truncated, binary })
	}

	/// Resolve unmerged paths: write the chosen side (or the worktree content,
	/// or nothing) and stage each applied path. Requests for the same path keep
	/// the last one. A request names an unmerged path by its exact name; it is
	/// refused when another index path, whose name is not valid UTF-8, displays
	/// the same, because staging matches names by their display form.
	pub fn merge_resolve(&self, requests: &[ResolveRequest]) -> Result<MergeResolveReport> {
		let state = self.merge_state()?;
		let entries: BTreeMap<&str, &UnmergedEntry> = state
			.entries
			.iter()
			.map(|entry| (entry.path.as_str(), entry))
			.collect();
		let mut plan: BTreeMap<&str, ResolveChoice> = BTreeMap::new();
		for request in requests {
			plan.insert(request.path.as_str(), request.choice);
		}
		// Object and index work only: reftable repositories open here too.
		let repo = self.gix_objects()?;
		let index = load_index_or_empty(&repo, "git checkout")?;
		let aliased = non_utf8_names(&index);
		let root = self.root();
		let mut filter = None;
		// Marker widths are only read for the worktree choice, which checks them.
		let mut marker_sizes = plan
			.values()
			.any(|choice| *choice == ResolveChoice::Worktree)
			.then(|| MarkerSizes::new(&repo, &index))
			.transpose()?;
		let mut outcomes = Vec::with_capacity(plan.len());
		let mut applied = Vec::new();
		for (path, choice) in plan {
			let Some(entry) = entries.get(path) else {
				outcomes.push(ResolveOutcome {
					path:   path.to_owned(),
					status: ResolveStatus::NotUnmerged,
					reason: None,
				});
				continue;
			};
			if aliased.contains_key(path) {
				outcomes.push(ResolveOutcome {
					path:   path.to_owned(),
					status: ResolveStatus::Refused,
					reason: Some(
						"another index path has a name that is not valid UTF-8 and displays like this \
						 one — resolve it with git"
							.to_owned(),
					),
				});
				continue;
			}
			let marker_size = match (&mut marker_sizes, choice) {
				(Some(sizes), ResolveChoice::Worktree) => sizes.of(path.as_bytes().as_bstr()),
				_ => DEFAULT_MARKER_SIZE,
			};
			if let Some(reason) = refusal(entry, choice, root, marker_size)? {
				outcomes.push(ResolveOutcome {
					path:   path.to_owned(),
					status: ResolveStatus::Refused,
					reason: Some(reason),
				});
				continue;
			}
			let full = root.join(path);
			match choice {
				choice @ (ResolveChoice::Ours | ResolveChoice::Theirs | ResolveChoice::Base) => {
					let slot = choice.stage().expect("stage-taking choice");
					let Ok(id) = gix::ObjectId::from_hex(
						entry.stages[slot]
							.as_ref()
							.expect("checked by refusal")
							.id
							.as_bytes(),
					) else {
						outcomes.push(ResolveOutcome {
							path:   path.to_owned(),
							status: ResolveStatus::Refused,
							reason: Some("the chosen stage id is unreadable".to_owned()),
						});
						continue;
					};
					let object = repo
						.find_object(id)
						.map_err(|err| Error::backend("git checkout", err))?;
					let mut blob = object
						.try_into_blob()
						.map_err(|err| Error::backend("git checkout", err))?;
					let op = match choice {
						ResolveChoice::Ours => "git checkout --ours",
						ResolveChoice::Theirs => "git checkout --theirs",
						_ => "git checkout --merge",
					};
					let pipeline = match filter.as_mut() {
						Some(pipeline) => pipeline,
						None => filter.insert(super::filter::WorktreeFilter::staging(&repo, op)?),
					};
					let bytes = pipeline.git_to_worktree(path, blob.take_data())?;
					// The index keeps the stage's mode; the worktree must carry it
					// too, because stage_files reads it back from disk.
					write_worktree_file(root, &full, bytes, executable(entry.stages[slot].as_ref()))?;
				},
				ResolveChoice::Rerere => {
					// Recorded resolutions are applied by the merge:// handler,
					// which has the rr-cache mapping; nothing to check out here.
					outcomes.push(ResolveOutcome {
						path:   path.to_owned(),
						status: ResolveStatus::Refused,
						reason: Some("use merge:// for @rerere".to_owned()),
					});
					continue;
				},
				ResolveChoice::Delete => match std::fs::symlink_metadata(&full) {
					Ok(_) => remove_worktree_entry(root, &full)?,
					Err(err) if err.kind() == std::io::ErrorKind::NotFound => {},
					Err(err) => return Err(err.into()),
				},
				ResolveChoice::Worktree => {},
			}
			applied.push(path.to_owned());
			outcomes.push(ResolveOutcome {
				path:   path.to_owned(),
				status: ResolveStatus::Resolved,
				reason: None,
			});
		}
		if !applied.is_empty() {
			// A staging failure (a lock held elsewhere, a filter error) leaves the
			// worktree files written but the index untouched: name every applied
			// path as refused with that reason instead of returning one bare
			// error.
			if let Err(err) = self.stage_files(&applied) {
				let reason = format!("worktree updated but staging failed: {err}");
				for path in &applied {
					outcomes.retain(|outcome| outcome.path != *path);
					outcomes.push(ResolveOutcome {
						path:   path.clone(),
						status: ResolveStatus::Refused,
						reason: Some(reason.clone()),
					});
				}
			}
		}
		let left = self.unmerged_index()?;
		Ok(MergeResolveReport { remaining: left.entries.len() + left.non_utf8, outcomes })
	}

	/// The conflicts merging `theirs` into `ours` (default `HEAD`) would
	/// produce, without touching the checkout or the object store. An explicit
	/// `merge_base` replays one commit's patch instead of merging whole
	/// histories (a rebase step is `merge-base = commit^`).
	///
	/// A preview is a read, so it runs none of the repository's custom merge
	/// drivers (`merge.<name>.driver` is a shell command): each is replaced by
	/// a command that reports a conflict. A path such a driver would merge
	/// therefore previews as conflicting when both sides changed it, and a
	/// note says so. `git merge-tree --write-tree` writes its result tree
	/// somewhere: into a quarantined temporary object directory (the
	/// repository's store as alternate) that is deleted on return, so the
	/// preview leaves no unreachable objects behind.
	pub fn merge_preview(
		&self,
		ours: Option<&str>,
		theirs: &str,
		merge_base: Option<&str>,
	) -> Result<MergePreview> {
		let quarantine = ObjectQuarantine::new(&self.info().common_dir)?;
		self.merge_preview_quarantined(ours.unwrap_or("HEAD"), theirs, merge_base, &quarantine)
	}

	/// One `git merge-tree --write-tree` against `quarantine`: new objects
	/// land there, reads fall through to the repository's store.
	fn merge_preview_quarantined(
		&self,
		ours: &str,
		theirs: &str,
		merge_base: Option<&str>,
		quarantine: &ObjectQuarantine,
	) -> Result<MergePreview> {
		let drivers = self.custom_merge_drivers()?;
		let mut args: Vec<String> = Vec::new();
		for name in &drivers {
			args.push("-c".to_owned());
			args.push(format!("merge.{name}.driver=exit 1"));
		}
		args.extend(
			["merge-tree", "--write-tree", "-z", "--messages"]
				.iter()
				.map(|arg| (*arg).to_owned()),
		);
		if let Some(base) = merge_base {
			args.push(format!("--merge-base={base}"));
		}
		args.push(ours.to_owned());
		args.push(theirs.to_owned());
		let env: [(&str, &std::ffi::OsStr); 2] = [
			("GIT_OBJECT_DIRECTORY", quarantine.objects.as_os_str()),
			("GIT_ALTERNATE_OBJECT_DIRECTORIES", quarantine.alternate.as_os_str()),
		];
		let output = super::cli::run_sync_write(
			self.root(),
			&args,
			super::cli::COMMAND_TIMEOUT,
			&super::cli::SyncWrite { stdin: &[], env: &env },
		)?;
		let mut preview = match output.exit_code {
			0 => MergePreview { clean: true, tree: first_tree(&output.stdout), ..Default::default() },
			1 => parse_merge_tree(&output.stdout)?,
			_ => {
				return Err(Error::Cli {
					command:   format!("git {}", args.join(" ")),
					exit_code: output.exit_code,
					stdout:    output.stdout,
					stderr:    output.stderr,
				});
			},
		};
		if !drivers.is_empty() && !preview.clean {
			preview.notes.push(format!(
				"custom merge driver(s) {} are configured but were not run: a path one of them merges \
				 previews as a conflict when both sides changed it",
				drivers.join(", ")
			));
		}
		Ok(preview)
	}

	/// What replaying HEAD's commits onto `onto` would do, step by step,
	/// without creating objects in the repository: every step merges against
	/// one shared quarantine, carrying the previous step's tree forward as
	/// the next step's ours (merge-tree accepts a tree there). A root
	/// commit's patch is diffed against the empty tree; a merge commit in
	/// the range stops the preview
	/// ([`RebasePreviewOutcome::UnsupportedMerge`]) because a plain rebase
	/// drops merges rather than replaying them.
	pub fn merge_preview_rebase(&self, onto: &str) -> Result<RebasePreview> {
		let blank = RebasePreview {
			outcome: RebasePreviewOutcome::Clean,
			onto: onto.to_owned(),
			base: None,
			total: 0,
			stop_index: None,
			stop_commit: None,
			stop_subject: None,
			entries: Vec::new(),
			notes: Vec::new(),
		};
		if self.head_sha()?.is_none() {
			return Ok(RebasePreview { outcome: RebasePreviewOutcome::UnbornHead, ..blank });
		}
		let base = self.merge_base(onto, "HEAD")?;
		let commits = self.rev_list_range(onto, "HEAD")?;
		if commits.is_empty() {
			return Ok(RebasePreview { outcome: RebasePreviewOutcome::NothingToReplay, base, ..blank });
		}
		let total = commits.len();
		let quarantine = ObjectQuarantine::new(&self.info().common_dir)?;
		let mut current = onto.to_owned();
		for (index, commit) in commits.iter().enumerate() {
			let details = self.commit_details(commit)?;
			let subject = details.message.lines().next().unwrap_or_default().to_owned();
			let stop = |outcome| RebasePreview {
				outcome,
				base: base.clone(),
				total,
				stop_index: Some(index),
				stop_commit: Some(commit.clone()),
				stop_subject: Some(subject),
				..blank.clone()
			};
			if details.parents.len() > 1 {
				return Ok(stop(RebasePreviewOutcome::UnsupportedMerge));
			}
			// A rebase step is one commit's patch: its parent is the merge
			// base (the empty tree for a root commit, which has none).
			let step_base = details.parents.first().map_or(EMPTY_TREE, String::as_str);
			let preview = self.merge_preview_quarantined(&current, commit, Some(step_base), &quarantine)?;
			if !preview.clean {
				let mut stopped = stop(RebasePreviewOutcome::Stop);
				stopped.entries = preview.entries;
				stopped.notes = preview.notes;
				return Ok(stopped);
			}
			current = preview.tree.ok_or_else(|| {
				Error::backend("git merge-tree", "clean preview reported no result tree")
			})?;
		}
		Ok(RebasePreview { outcome: RebasePreviewOutcome::Clean, base, total, ..blank })
	}

	/// Names of the custom merge drivers (`merge.<name>.*`) git's configuration
	/// defines, read the way the `git merge-tree` of a preview reads it.
	fn custom_merge_drivers(&self) -> Result<Vec<String>> {
		let args = ["config", "--null", "--get-regexp", r"^merge\."]
			.iter()
			.map(|arg| (*arg).to_owned())
			.collect::<Vec<_>>();
		let output = super::cli::run_sync(self.root(), &args, super::cli::COMMAND_TIMEOUT)?;
		match output.exit_code {
			0 => {},
			// No `merge.*` key is set at all.
			1 => return Ok(Vec::new()),
			_ => return output.into_checked(&args).map(|_| Vec::new()),
		}
		let mut names = BTreeSet::new();
		for record in output.stdout.split('\0') {
			let key = record.split('\n').next().unwrap_or_default();
			// `merge.<name>.<variable>`: `merge.tool` and its kin name no driver.
			let Some((name, _)) = key
				.strip_prefix("merge.")
				.and_then(|rest| rest.rsplit_once('.'))
			else {
				continue;
			};
			if name.is_empty() {
				continue;
			}
			// `-c <key>=<value>` splits at the first `=`: a name holding one
			// cannot be overridden, and an unrun driver must not be guessed at.
			if name.contains('=') {
				return Err(Error::backend(
					"git merge-tree",
					format!("custom merge driver '{name}' cannot be disabled for a preview"),
				));
			}
			names.insert(name.to_owned());
		}
		Ok(names.into_iter().collect())
	}

	/// Files staged in an in-progress operation whose content still holds
	/// conflict markers, with the block count of each. Markers are as wide as
	/// the path's `conflict-marker-size` attribute makes them (7 by default).
	/// A staged name that is not valid UTF-8 is reported by its display form.
	pub fn merge_marker_hits(&self) -> Result<Vec<MarkerHit>> {
		let Some(operation) = self.operation_kind()? else {
			return Ok(Vec::new());
		};
		if !matches!(operation, "merge" | "rebase" | "cherry-pick" | "revert" | "am") {
			return Ok(Vec::new());
		}
		let paths = self.changed_files(&DiffOptions { cached: true, ..DiffOptions::default() })?;
		let repo = self.gix_objects()?;
		let index = load_index_or_empty(&repo, "git ls-files")?;
		let mut marker_sizes = MarkerSizes::new(&repo, &index)?;
		let unnamed = non_utf8_names(&index);
		let mut hits = Vec::new();
		for path in paths {
			// The exact name first, then the names that merely display like it.
			let aliases = unnamed.get(&path).map_or(&[][..], Vec::as_slice);
			for name in std::iter::once(path.as_bytes().as_bstr()).chain(aliases.iter().copied()) {
				let Some(entry) = index.entry_by_path(name) else {
					continue;
				};
				if entry.stage() != Stage::Unconflicted || entry.mode == gix::index::entry::Mode::COMMIT
				{
					continue;
				}
				let Ok(object) = repo.find_object(entry.id) else {
					continue;
				};
				let Ok(blob) = object.try_into_blob() else {
					continue;
				};
				let data = blob.data.as_slice();
				if data.len() > MARKER_SCAN_BYTES || is_binary(data) {
					continue;
				}
				let blocks = count_conflict_markers(data, marker_sizes.of(name));
				if blocks > 0 {
					hits.push(MarkerHit { path: path.clone(), blocks });
				}
			}
		}
		Ok(hits)
	}

	/// Every path with a valid UTF-8 name the index holds above stage 0,
	/// sorted by path. Paths whose names are not valid UTF-8 are not here (see
	/// [`MergeState::non_utf8_paths`]).
	pub fn unmerged_entries(&self) -> Result<Vec<UnmergedEntry>> {
		Ok(self.unmerged_index()?.entries)
	}

	/// The unmerged paths of the index, by their exact names: entries group by
	/// the raw bytes of the path, so a name that is not valid UTF-8 can never
	/// share an entry (or the stages) of a path whose lossy display form is
	/// the same.
	fn unmerged_index(&self) -> Result<UnmergedIndex> {
		if self.is_reftable() {
			let args = ["ls-files", "--stage", "-z"].map(str::to_owned).to_vec();
			let output = super::cli::run_sync(self.root(), &args, super::cli::COMMAND_TIMEOUT)?
				.into_checked(&args)?;
			return Ok(unmerged_from_ls_files(&output.stdout));
		}
		let repo = self.gix_objects()?;
		let index = load_index_or_empty(&repo, "git ls-files --unmerged")?;
		let mut found = UnmergedIndex::default();
		// The raw name of the last path that is not valid UTF-8: its stages
		// are consecutive and count as one path.
		let mut last_unnamed: Option<&BStr> = None;
		for entry in index.entries() {
			let stage = entry.stage();
			if stage == Stage::Unconflicted {
				continue;
			}
			let raw = entry.path(&index);
			let Ok(path) = raw.to_str() else {
				if last_unnamed != Some(raw) {
					found.non_utf8 += 1;
					last_unnamed = Some(raw);
				}
				continue;
			};
			let slot = match stage {
				Stage::Base => 0,
				Stage::Ours => 1,
				Stage::Theirs => 2,
				Stage::Unconflicted => unreachable!("filtered above"),
			};
			let stage_entry = UnmergedStage {
				id:   entry.id.to_hex().to_string(),
				mode: format!("{:o}", entry.mode.bits()),
			};
			match found.entries.last_mut() {
				Some(last) if last.path == path => last.stages[slot] = Some(stage_entry),
				_ => {
					let mut stages = [None, None, None];
					stages[slot] = Some(stage_entry);
					found.entries.push(UnmergedEntry {
						path: path.to_owned(),
						kind: UnmergedKind::Content,
						stages,
					});
				},
			}
		}
		for entry in &mut found.entries {
			entry.kind = kind_of(&entry.stages);
		}
		Ok(found)
	}

	/// Labels of the checked-out side and the side being applied, best-effort.
	fn merge_labels(&self, operation: Option<&str>) -> (Option<String>, Option<String>) {
		let git_dir = &self.info().git_dir;
		let head_short = |this: &Self| this.head_sha().ok().flatten().map(|sha| short(&sha));
		// During a rebase stage 2 is the so-far rebased series (the `onto`
		// side), and stage 3 is the commit being replayed: git reports `ours`
		// as the upstream side and `theirs` as the working branch. `head-name`
		// names the branch being rebased, the `theirs` side.
		let replayed = read_trimmed(&git_dir.join("rebase-merge/head-name"))
			.map(|name| name.strip_prefix("refs/heads/").unwrap_or(&name).to_owned());
		match operation {
			Some("rebase") => (
				short_file(git_dir, "rebase-merge/onto").or_else(|| head_short(self)),
				read_first_line(&git_dir.join("rebase-merge/message"))
					.or(replayed)
					.or_else(|| read_first_line(&git_dir.join("rebase-apply/msg-clean"))),
			),
			operation => {
				let ours = self
					.current_branch()
					.ok()
					.flatten()
					.or_else(|| head_short(self));
				let theirs = match operation {
					Some("merge") => read_first_line(&git_dir.join("MERGE_MSG"))
						.or_else(|| short_file(git_dir, "MERGE_HEAD")),
					Some("am") => read_first_line(&git_dir.join("rebase-apply/msg-clean")),
					Some("cherry-pick") => self
						.commit_details("CHERRY_PICK_HEAD")
						.ok()
						.and_then(|details| first_line(&details.message)),
					Some("revert") => self
						.commit_details("REVERT_HEAD")
						.ok()
						.and_then(|details| first_line(&details.message)),
					_ => None,
				};
				(ours, theirs)
			},
		}
	}

	/// `(applied, total)` of a sequenced operation, when both are readable.
	fn merge_progress(&self) -> (Option<usize>, Option<usize>) {
		let git_dir = &self.info().git_dir;
		for (applied, total) in
			[("rebase-merge/msgnum", "rebase-merge/end"), ("rebase-apply/next", "rebase-apply/last")]
		{
			if let (Some(applied), Some(total)) =
				(read_usize(&git_dir.join(applied)), read_usize(&git_dir.join(total)))
			{
				return (Some(applied), Some(total));
			}
		}
		(None, None)
	}
}

/// Whether a stage entry's mode marks it executable.
fn executable(stage: Option<&UnmergedStage>) -> bool {
	stage.is_some_and(|stage| stage.mode == "100755")
}

/// Write `bytes` at `full`, creating missing directories but never writing
/// through a symlink: a path that is (or whose parent is) a symlink pointing
/// outside the checkout would otherwise overwrite an unrelated file. An
/// existing symlink at the destination is replaced, as `git checkout` does.
fn write_worktree_file(root: &Path, full: &Path, bytes: Vec<u8>, executable: bool) -> Result<()> {
	if !inside_worktree(root, full)? {
		return Err(Error::backend(
			"git checkout",
			format!("{} escapes the checkout through a symlink", full.display()),
		));
	}
	if let Some(parent) = full.parent() {
		std::fs::create_dir_all(parent)?;
	}
	if std::fs::symlink_metadata(full).is_ok_and(|meta| meta.file_type().is_symlink()) {
		std::fs::remove_file(full)?;
	}
	std::fs::write(full, bytes)?;
	set_executable(full, executable)?;
	Ok(())
}

/// Remove one worktree entry (file or symlink), never a directory.
fn remove_worktree_entry(root: &Path, full: &Path) -> Result<()> {
	if !inside_worktree(root, full)? {
		return Err(Error::backend(
			"git checkout",
			format!("{} escapes the checkout through a symlink", full.display()),
		));
	}
	std::fs::remove_file(full)?;
	Ok(())
}

/// Whether `path` resolves inside `root`: no existing ancestor (or the path
/// itself) is a symlink, and a symlink at the destination points inside.
fn inside_worktree(root: &Path, path: &Path) -> Result<bool> {
	if !path.starts_with(root) {
		return Ok(false);
	}
	let mut current = path
		.parent()
		.map_or_else(PathBuf::default, Path::to_path_buf);
	loop {
		match std::fs::symlink_metadata(&current) {
			Ok(meta) if meta.file_type().is_symlink() => return Ok(false),
			Ok(_) => {},
			Err(err) if err.kind() == std::io::ErrorKind::NotFound => {},
			Err(err) => return Err(err.into()),
		}
		if current == root {
			break;
		}
		let Some(parent) = current.parent() else {
			return Ok(false);
		};
		current = parent.to_path_buf();
	}
	match std::fs::symlink_metadata(path) {
		Ok(meta) if meta.file_type().is_symlink() => {
			// Replacing a symlink is fine when its target stays in the checkout.
			let target = std::fs::canonicalize(path)?;
			Ok(target.starts_with(&std::fs::canonicalize(root)?))
		},
		_ => Ok(true),
	}
}

#[cfg(unix)]
fn set_executable(path: &Path, executable: bool) -> Result<()> {
	use std::os::unix::fs::PermissionsExt as _;
	let mut permissions = std::fs::metadata(path)?.permissions();
	let mode = permissions.mode();
	let wanted = if executable {
		mode | 0o111
	} else {
		mode & !0o111
	};
	if wanted != mode {
		permissions.set_mode(wanted);
		std::fs::set_permissions(path, permissions)?;
	}
	Ok(())
}

#[cfg(not(unix))]
#[expect(clippy::unnecessary_wraps, reason = "matches the fallible unix implementation")]
const fn set_executable(_path: &Path, _executable: bool) -> Result<()> {
	Ok(())
}

/// The conflict kind the stages that exist describe.
fn kind_of(stages: &[Option<UnmergedStage>; 3]) -> UnmergedKind {
	let present = |slot: usize| stages[slot].is_some();
	match (present(0), present(1), present(2)) {
		(false, true, true) => UnmergedKind::AddAdd,
		(true, true, false) => UnmergedKind::DeletedByThem,
		(true, false, true) => UnmergedKind::DeletedByUs,
		(true, false, false) => UnmergedKind::BothDeleted,
		(false, true, false) => UnmergedKind::AddedByUs,
		(false, false, true) => UnmergedKind::AddedByThem,
		// Every stage present, or a shape the index cannot produce.
		_ => UnmergedKind::Content,
	}
}

/// Why `choice` does not apply to `entry`, if it does not. `marker_size` is
/// the width of the conflict markers `entry`'s worktree file would carry.
fn refusal(
	entry: &UnmergedEntry,
	choice: ResolveChoice,
	root: &std::path::Path,
	marker_size: usize,
) -> Result<Option<String>> {
	match choice {
		choice @ (ResolveChoice::Ours | ResolveChoice::Theirs | ResolveChoice::Base) => {
			let slot = choice.stage().expect("stage-taking choice");
			let Some(stage) = &entry.stages[slot] else {
				let side = match choice {
					ResolveChoice::Ours => "our",
					ResolveChoice::Theirs => "their",
					_ => "base",
				};
				return Ok(Some(format!(
					"no {side} version: not in the index for {} — use another side or @delete",
					entry.path
				)));
			};
			let mode = u32::from_str_radix(&stage.mode, 8).unwrap_or(0);
			if mode & 0o170000 != 0o100000 {
				return Ok(Some(format!(
					"unsupported entry mode {} — resolve this path manually",
					stage.mode
				)));
			}
			Ok(None)
		},
		ResolveChoice::Rerere => {
			Ok(Some("@rerere is resolved by merge:// from git's recorded resolutions".to_owned()))
		},
		ResolveChoice::Worktree => {
			let full = root.join(&entry.path);
			match std::fs::metadata(&full) {
				Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Some(format!(
					"{} is missing from the worktree — use @ours, @theirs or @delete",
					entry.path
				))),
				Err(err) => Err(err.into()),
				Ok(metadata) if !metadata.is_file() => {
					Ok(Some(format!("{} is not a regular file in the worktree", entry.path)))
				},
				Ok(_) => {
					let blocks = count_conflict_markers(&std::fs::read(&full)?, marker_size);
					Ok((blocks > 0).then(|| {
						let width = if marker_size == DEFAULT_MARKER_SIZE {
							String::new()
						} else {
							format!(" ({marker_size}-character markers: conflict-marker-size)")
						};
						format!(
							"{blocks} conflict block(s) remain in {}{width} — resolve them first",
							entry.path
						)
					}))
				},
			}
		},
		ResolveChoice::Delete => Ok(root
			.join(&entry.path)
			.is_dir()
			.then(|| format!("a directory occupies {}", entry.path))),
	}
}

/// Parse `git merge-tree --write-tree -z --messages` output into conflicts.
///
/// Truncated or reformatted output is an error, never a partial preview: a
/// silently incomplete conflict list would read as a mostly-clean merge.
fn parse_merge_tree(stdout: &str) -> Result<MergePreview> {
	let tokens: Vec<&str> = stdout.split('\0').collect();
	let tree = tokens.first().copied().unwrap_or_default();
	if super::cli::is_truncated(stdout)
		|| tree.len() != 40
		|| !tree.bytes().all(|byte| byte.is_ascii_hexdigit())
	{
		let head: String = stdout.chars().take(200).collect();
		return Err(Error::backend("git merge-tree", format!("unexpected output: {head}")));
	}
	let mut stages: BTreeMap<String, [Option<UnmergedStage>; 3]> = BTreeMap::new();
	let mut notes = Vec::new();
	let mut seen_notes = std::collections::BTreeSet::new();
	// Names git printed with a replacement character: the lossy decode may
	// have made them equal, so they are counted, never listed or merged.
	let mut unnamed: BTreeSet<&str> = BTreeSet::new();
	let mut idx = 1; // token 0 is the tree id
	while idx < tokens.len() {
		let info = tokens[idx];
		// The stage list ends at the first empty token (`git merge-tree -z`
		// leaves no empty token behind when every path merged cleanly).
		if info.is_empty() {
			idx += 1;
			break;
		}
		idx += 1;
		let Some((info, path)) = info.split_once('\t') else {
			continue;
		};
		let mut parts = info.split(' ');
		let (Some(mode), Some(id), Some(stage)) = (parts.next(), parts.next(), parts.next()) else {
			continue;
		};
		let Ok(stage) = stage.parse::<usize>() else {
			continue;
		};
		if !(1..=3).contains(&stage) {
			continue;
		}
		if path.contains(char::REPLACEMENT_CHARACTER) {
			unnamed.insert(path);
			continue;
		}
		stages.entry(path.to_owned()).or_insert([None, None, None])[stage - 1] =
			Some(UnmergedStage { id: id.to_owned(), mode: mode.to_owned() });
	}
	// Messages: "<n>", n path tokens, the merge machine's type, then its text.
	// Only the conflicts the stage list does NOT describe become notes
	// (rename/delete, file/directory, submodule): content and add/add are
	// already in `entries`, and auto-merging lines are not conflicts. git
	// spells the content type "(contents)" in its type token.
	while idx < tokens.len() {
		let Some(count) = tokens[idx].trim().parse::<usize>().ok() else {
			idx += 1;
			continue;
		};
		idx += 1 + count;
		let (Some(kind), Some(message)) = (tokens.get(idx), tokens.get(idx + 1)) else {
			break;
		};
		idx += 2;
		let described =
			kind.ends_with("(content)") || kind.ends_with("(contents)") || kind.ends_with("(add/add)");
		if !kind.starts_with("CONFLICT") || described {
			continue;
		}
		let note = format!("{kind}: {message}");
		if seen_notes.insert(note.clone()) && notes.len() < PREVIEW_NOTE_LIMIT {
			notes.push(note);
		}
	}
	if !unnamed.is_empty() {
		notes.push(format!(
			"{} conflicting path(s) have names that are not valid UTF-8 and are not listed",
			unnamed.len()
		));
	}
	let entries = stages
		.into_iter()
		.map(|(path, stages)| UnmergedEntry { path, kind: kind_of(&stages), stages })
		.collect();
	Ok(MergePreview { clean: false, entries, notes, tree: Some(tree.to_owned()) })
}

/// The tree id at the head of `git merge-tree` output, when it looks like one.
fn first_tree(stdout: &str) -> Option<String> {
	let tree = stdout.split('\0').next().unwrap_or_default().trim();
	(tree.len() == 40 && tree.bytes().all(|byte| byte.is_ascii_hexdigit())).then(|| tree.to_owned())
}

/// Unmerged entries from `git ls-files --stage -z` output. The output was
/// decoded lossily, so a replacement character may stand for bytes that are
/// not UTF-8: such a name cannot be told from a valid one, and is counted,
/// not listed.
fn unmerged_from_ls_files(stdout: &str) -> UnmergedIndex {
	let mut found = UnmergedIndex::default();
	let mut last_unnamed: Option<&str> = None;
	for record in stdout.split('\0').filter(|record| !record.is_empty()) {
		// "<mode> <id> <stage>\t<path>"
		let Some((info, path)) = record.split_once('\t') else {
			continue;
		};
		let mut parts = info.split(' ');
		let (Some(mode), Some(id), Some(stage)) = (parts.next(), parts.next(), parts.next()) else {
			continue;
		};
		let Ok(stage) = stage.parse::<usize>() else {
			continue;
		};
		if !(1..=3).contains(&stage) {
			continue;
		}
		if path.contains(char::REPLACEMENT_CHARACTER) {
			if last_unnamed != Some(path) {
				found.non_utf8 += 1;
				last_unnamed = Some(path);
			}
			continue;
		}
		let stage_entry = UnmergedStage { id: id.to_owned(), mode: mode.to_owned() };
		match found.entries.last_mut() {
			Some(last) if last.path == path => last.stages[stage - 1] = Some(stage_entry),
			_ => {
				let mut stages = [None, None, None];
				stages[stage - 1] = Some(stage_entry);
				found.entries.push(UnmergedEntry {
					path: path.to_owned(),
					kind: UnmergedKind::Content,
					stages,
				});
			},
		}
	}
	for entry in &mut found.entries {
		entry.kind = kind_of(&entry.stages);
	}
	found
}

/// Count strict conflict-marker blocks: a column-0 opener, an optional base
/// section, a separator, and a closer, each `size` characters wide (git's
/// `conflict-marker-size`; see [`MarkerSizes`]). Mirrors the TypeScript scanner
/// in `packages/coding-agent/src/tools/conflict-detect.ts`, which only knows
/// the default width.
pub fn count_conflict_markers(bytes: &[u8], size: usize) -> usize {
	let size = size.max(1);
	// `size` repeats of `symbol`, then the end of the line or a space and a
	// label.
	let marker = |line: &[u8], symbol: u8| {
		line.len() >= size
			&& line[..size].iter().all(|byte| *byte == symbol)
			&& (line.len() == size || line[size] == b' ')
	};
	#[derive(Clone, Copy, PartialEq)]
	enum Phase {
		Idle,
		Ours,
		Base,
		Theirs,
	}
	let mut phase = Phase::Idle;
	let mut separator = false;
	let mut blocks = 0;
	for raw in bytes.split(|byte| *byte == b'\n') {
		let line = raw.strip_suffix(b"\r").unwrap_or(raw);
		if marker(line, b'<') {
			phase = Phase::Ours;
			separator = false;
			continue;
		}
		if phase == Phase::Idle {
			continue;
		}
		if marker(line, b'|') {
			phase = if phase == Phase::Ours {
				Phase::Base
			} else {
				Phase::Idle
			};
			continue;
		}
		if line.len() == size && line.iter().all(|byte| *byte == b'=') {
			if phase == Phase::Ours || phase == Phase::Base {
				phase = Phase::Theirs;
				separator = true;
			} else {
				phase = Phase::Idle;
			}
			continue;
		}
		if marker(line, b'>') {
			if phase == Phase::Theirs && separator {
				blocks += 1;
			}
			phase = Phase::Idle;
			separator = false;
		}
	}
	blocks
}

/// The width of conflict markers per path: the `conflict-marker-size`
/// attribute of the repository's `.gitattributes` files (the worktree's, else
/// the index's) and the other attribute files git reads, as git writes them.
struct MarkerSizes<'repo> {
	stack:    gix::AttributeStack<'repo>,
	selected: gix::attrs::search::Outcome,
}

impl<'repo> MarkerSizes<'repo> {
	fn new(repo: &'repo gix::Repository, index: &gix::index::State) -> Result<Self> {
		let source = gix::worktree::stack::state::attributes::Source::WorktreeThenIdMapping;
		let stack = repo
			.attributes_only(index, source)
			.map_err(|err| Error::backend("git check-attr", err))?;
		let selected = stack.selected_attribute_matches(["conflict-marker-size"]);
		Ok(Self { stack, selected })
	}

	/// The marker width git uses for `path`: the attribute's value when it is a
	/// positive integer, [`DEFAULT_MARKER_SIZE`] otherwise.
	fn of(&mut self, path: &BStr) -> usize {
		let Ok(platform) = self.stack.at_entry(path, None) else {
			return DEFAULT_MARKER_SIZE;
		};
		platform.matching_attributes(&mut self.selected);
		self
			.selected
			.iter_selected()
			.find_map(|found| match found.assignment.state {
				StateRef::Value(value) => positive_int(value.as_bstr()),
				_ => None,
			})
			.unwrap_or(DEFAULT_MARKER_SIZE)
	}
}

/// A positive integer the way git reads `conflict-marker-size` (`atoi`):
/// leading blanks, an optional sign, digits. Zero, a negative number and text
/// are no value.
fn positive_int(text: &[u8]) -> Option<usize> {
	let text = text.trim_start();
	let digits = text.strip_prefix(b"+").unwrap_or(text);
	let end = digits
		.iter()
		.position(|byte| !byte.is_ascii_digit())
		.unwrap_or(digits.len());
	digits[..end]
		.iter()
		.try_fold(0usize, |value, digit| {
			value
				.checked_mul(10)?
				.checked_add(usize::from(digit - b'0'))
		})
		.filter(|value| *value > 0)
}

/// The index paths whose names are not valid UTF-8, by the lossy display form
/// the rest of this crate names paths with. A request for a path that
/// displays the same would reach them too.
fn non_utf8_names(index: &gix::index::State) -> BTreeMap<String, Vec<&BStr>> {
	let mut names: BTreeMap<String, Vec<&BStr>> = BTreeMap::new();
	for entry in index.entries() {
		let raw = entry.path(index);
		if raw.to_str().is_err() {
			let same = names.entry(raw.to_str_lossy().into_owned()).or_default();
			if !same.contains(&raw) {
				same.push(raw);
			}
		}
	}
	names
}

/// Whether `bytes` look binary: a NUL in the first [`BINARY_SNIFF_BYTES`].
fn is_binary(bytes: &[u8]) -> bool {
	bytes[..bytes.len().min(BINARY_SNIFF_BYTES)].contains(&0)
}

fn short(id: &str) -> String {
	id[..7.min(id.len())].to_owned()
}

fn first_line(text: &str) -> Option<String> {
	text
		.lines()
		.map(str::trim)
		.find(|line| !line.is_empty())
		.map(str::to_owned)
}

fn read_trimmed(path: &std::path::Path) -> Option<String> {
	let text = std::fs::read_to_string(path).ok()?;
	let text = text.trim();
	(!text.is_empty()).then(|| text.to_owned())
}

fn read_first_line(path: &std::path::Path) -> Option<String> {
	first_line(&std::fs::read_to_string(path).ok()?)
}

fn read_usize(path: &std::path::Path) -> Option<usize> {
	read_trimmed(path)?.parse().ok()
}

fn short_file(git_dir: &std::path::Path, marker: &str) -> Option<String> {
	read_first_line(&git_dir.join(marker)).map(|id| short(&id))
}

#[cfg(test)]
mod tests {
	use std::{
		io::Write as _,
		path::Path,
		process::{Command, Stdio},
	};

	use tempfile::TempDir;

	use super::*;

	/// Run git, returning stdout; a failing command panics with its stderr.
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

	/// Run git expected to fail (a conflicted merge), returning its exit code.
	fn git_fails(dir: &Path, args: &[&str]) -> i32 {
		let output = Command::new("git")
			.arg("-C")
			.arg(dir)
			.args(args)
			.output()
			.unwrap();
		assert!(!output.status.success(), "git {args:?} unexpectedly succeeded");
		output.status.code().unwrap_or(-1)
	}

	fn fixture() -> (TempDir, GitRepo) {
		let temp = tempfile::tempdir().unwrap();
		git(temp.path(), &["init", "-q", "-b", "main"]);
		git(temp.path(), &["config", "user.name", "Test"]);
		git(temp.path(), &["config", "user.email", "test@example.com"]);
		git(temp.path(), &["config", "core.hooksPath", ".git/hooks"]);
		git(temp.path(), &["config", "core.autocrlf", "false"]);
		std::fs::write(temp.path().join("base.txt"), "one\ntwo\nthree\n").unwrap();
		git(temp.path(), &["add", "."]);
		git(temp.path(), &["commit", "-qm", "base"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		(temp, repo)
	}

	/// `topic` edits `file` to `theirs`, `main` edits it to `ours`, and a merge
	/// conflicts.
	fn conflicted_merge(temp: &TempDir, file: &str, ours: &str, theirs: &str) {
		let dir = temp.path();
		git(dir, &["checkout", "-q", "-b", "topic"]);
		std::fs::write(dir.join(file), theirs).unwrap();
		git(dir, &["commit", "-qam", "topic"]);
		git(dir, &["checkout", "-q", "main"]);
		std::fs::write(dir.join(file), ours).unwrap();
		git(dir, &["commit", "-qam", "main"]);
		git_fails(dir, &["merge", "topic"]);
	}

	#[test]
	fn state_names_operation_sides_and_kinds() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		// The merge base needs the modify/delete files to exist in it.
		for name in ["we-modified.txt", "they-delete.txt"] {
			std::fs::write(dir.join(name), "base\n").unwrap();
		}
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "extra base files"]);
		git(dir, &["checkout", "-q", "-b", "topic"]);
		std::fs::write(dir.join("base.txt"), "topic\n").unwrap();
		std::fs::write(dir.join("both.txt"), "topic\n").unwrap();
		std::fs::write(dir.join("we-modified.txt"), "topic\n").unwrap();
		std::fs::remove_file(dir.join("they-delete.txt")).unwrap();
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "topic"]);
		git(dir, &["checkout", "-q", "main"]);
		std::fs::write(dir.join("base.txt"), "main\n").unwrap();
		std::fs::write(dir.join("both.txt"), "main\n").unwrap();
		std::fs::remove_file(dir.join("we-modified.txt")).unwrap();
		std::fs::write(dir.join("they-delete.txt"), "main\n").unwrap();
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "main"]);
		git_fails(dir, &["merge", "topic"]);

		let state = repo.merge_state().unwrap();
		assert_eq!(state.operation, Some("merge"));
		assert_eq!(state.ours.as_deref(), Some("main"));
		assert!(
			state
				.theirs
				.as_deref()
				.is_some_and(|theirs| theirs.contains("topic")),
			"{state:?}"
		);
		let kinds: BTreeMap<&str, UnmergedKind> = state
			.entries
			.iter()
			.map(|entry| (entry.path.as_str(), entry.kind))
			.collect();
		assert_eq!(kinds.get("base.txt"), Some(&UnmergedKind::Content));
		assert_eq!(kinds.get("both.txt"), Some(&UnmergedKind::AddAdd));
		// We deleted it, they modified it.
		assert_eq!(kinds.get("we-modified.txt"), Some(&UnmergedKind::DeletedByUs));
		// They deleted it, we modified it.
		assert_eq!(kinds.get("they-delete.txt"), Some(&UnmergedKind::DeletedByThem));
		let paths: Vec<&str> = state
			.entries
			.iter()
			.map(|entry| entry.path.as_str())
			.collect();
		let mut sorted = paths.clone();
		sorted.sort_unstable();
		assert_eq!(paths, sorted);
	}

	#[test]
	fn rebase_state_reports_progress() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		git(dir, &["checkout", "-q", "-b", "topic"]);
		std::fs::write(dir.join("base.txt"), "topic one\n").unwrap();
		git(dir, &["commit", "-qam", "topic one"]);
		std::fs::write(dir.join("base.txt"), "topic two\n").unwrap();
		git(dir, &["commit", "-qam", "topic two"]);
		git(dir, &["checkout", "-q", "main"]);
		std::fs::write(dir.join("base.txt"), "main\n").unwrap();
		git(dir, &["commit", "-qam", "main"]);
		git(dir, &["checkout", "-q", "topic"]);
		git_fails(dir, &["rebase", "main"]);

		let state = repo.merge_state().unwrap();
		assert_eq!(state.operation, Some("rebase"));
		// git reports the upstream side as ours and the replayed branch as
		// theirs.
		assert!(state.ours.as_deref().is_some_and(|ours| ours.len() == 7), "{state:?}");
		assert!(
			state
				.theirs
				.as_deref()
				.is_some_and(|theirs| theirs.contains("topic")),
			"{state:?}"
		);
		assert_eq!(state.applied, Some(1));
		assert_eq!(state.total, Some(2));
		assert_eq!(state.entries.len(), 1);
	}

	#[test]
	fn stage_content_reads_each_side() {
		let (temp, repo) = fixture();
		conflicted_merge(&temp, "base.txt", "one\nmain\nthree\n", "one\ntopic\nthree\n");
		let base = repo.merge_stage_content("base.txt", 1).unwrap();
		assert_eq!(base.bytes, b"one\ntwo\nthree\n");
		assert!(!base.binary && !base.truncated);
		assert_eq!(repo.merge_stage_content("base.txt", 2).unwrap().bytes, b"one\nmain\nthree\n");
		assert_eq!(repo.merge_stage_content("base.txt", 3).unwrap().bytes, b"one\ntopic\nthree\n");
		for stage in [0, 4] {
			assert!(repo.merge_stage_content("base.txt", stage).is_err());
		}
		let err = repo.merge_stage_content("other.txt", 2).unwrap_err();
		assert!(err.to_string().contains("not in the index"), "{err}");
	}

	#[test]
	fn resolve_writes_and_stages_every_choice() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		git(dir, &["checkout", "-q", "-b", "topic"]);
		for name in ["keep.txt", "drop.txt", "gone.txt"] {
			std::fs::write(dir.join(name), "topic\n").unwrap();
		}
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "topic"]);
		git(dir, &["checkout", "-q", "main"]);
		for name in ["keep.txt", "drop.txt", "gone.txt"] {
			std::fs::write(dir.join(name), "main\n").unwrap();
		}
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "main"]);
		git_fails(dir, &["merge", "topic"]);
		// The worktree choice takes the worktree as it is: resolve it first.
		std::fs::write(dir.join("gone.txt"), "resolved\n").unwrap();

		let report = repo
			.merge_resolve(&[
				ResolveRequest { path: "keep.txt".into(), choice: ResolveChoice::Theirs },
				ResolveRequest { path: "keep.txt".into(), choice: ResolveChoice::Ours },
				ResolveRequest { path: "drop.txt".into(), choice: ResolveChoice::Delete },
				ResolveRequest { path: "gone.txt".into(), choice: ResolveChoice::Worktree },
				ResolveRequest { path: "absent.txt".into(), choice: ResolveChoice::Ours },
			])
			.unwrap();
		let status: BTreeMap<&str, ResolveStatus> = report
			.outcomes
			.iter()
			.map(|outcome| (outcome.path.as_str(), outcome.status))
			.collect();
		assert_eq!(status.get("keep.txt"), Some(&ResolveStatus::Resolved));
		assert_eq!(status.get("drop.txt"), Some(&ResolveStatus::Resolved));
		assert_eq!(status.get("gone.txt"), Some(&ResolveStatus::Resolved));
		assert_eq!(status.get("absent.txt"), Some(&ResolveStatus::NotUnmerged));
		// The last request for a path wins.
		assert_eq!(std::fs::read_to_string(dir.join("keep.txt")).unwrap(), "main\n");
		assert!(!dir.join("drop.txt").exists());
		assert_eq!(report.remaining, 0);
		assert_eq!(git(dir, &["diff", "--name-only", "--diff-filter=U"]), "");
	}

	#[test]
	fn resolve_refuses_marked_worktree_and_missing_side() {
		let (temp, repo) = fixture();
		conflicted_merge(&temp, "base.txt", "one\nmain\nthree\n", "one\ntopic\nthree\n");
		let report = repo
			.merge_resolve(&[ResolveRequest {
				path:   "base.txt".into(),
				choice: ResolveChoice::Worktree,
			}])
			.unwrap();
		assert_eq!(report.outcomes[0].status, ResolveStatus::Refused);
		assert!(
			report.outcomes[0]
				.reason
				.as_deref()
				.unwrap()
				.contains("conflict block(s) remain")
		);
		assert_eq!(report.remaining, 1);

		// We deleted base.txt on `del`; merging `topic` (which modified it) is a
		// deleted-by-us conflict: no ours stage, so @ours refuses and @theirs
		// works.
		let dir = temp.path();
		git(dir, &["merge", "--abort"]);
		git(dir, &["checkout", "-q", "-b", "del", "main"]);
		git(dir, &["rm", "-q", "base.txt"]);
		git(dir, &["commit", "-qm", "delete base"]);
		git_fails(dir, &["merge", "topic"]);
		let report = repo
			.merge_resolve(&[ResolveRequest {
				path:   "base.txt".into(),
				choice: ResolveChoice::Ours,
			}])
			.unwrap();
		assert_eq!(report.outcomes[0].status, ResolveStatus::Refused);
		assert!(
			report.outcomes[0]
				.reason
				.as_deref()
				.unwrap()
				.contains("no our version: not in the index"),
		);
		assert_eq!(report.remaining, 1);
		let report = repo
			.merge_resolve(&[ResolveRequest {
				path:   "base.txt".into(),
				choice: ResolveChoice::Theirs,
			}])
			.unwrap();
		assert_eq!(report.outcomes[0].status, ResolveStatus::Resolved);
		assert_eq!(report.remaining, 0);
	}

	#[test]
	fn resolve_applies_the_line_ending_filter() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		git(dir, &["config", "core.autocrlf", "true"]);
		std::fs::write(dir.join("eol.txt"), "one\ntwo\n").unwrap();
		git(dir, &["add", "eol.txt"]);
		git(dir, &["commit", "-qm", "eol"]);
		git(dir, &["checkout", "-q", "-b", "topic"]);
		std::fs::write(dir.join("eol.txt"), "one\ntopic\n").unwrap();
		git(dir, &["commit", "-qam", "topic"]);
		git(dir, &["checkout", "-q", "main"]);
		std::fs::write(dir.join("eol.txt"), "one\nmain\n").unwrap();
		git(dir, &["commit", "-qam", "main"]);
		git_fails(dir, &["merge", "topic"]);

		let report = repo
			.merge_resolve(&[ResolveRequest {
				path:   "eol.txt".into(),
				choice: ResolveChoice::Theirs,
			}])
			.unwrap();
		assert_eq!(report.outcomes[0].status, ResolveStatus::Resolved);
		// The checkout is CRLF (autocrlf), the index keeps the LF blob.
		assert_eq!(std::fs::read(dir.join("eol.txt")).unwrap(), b"one\r\ntopic\r\n");
		assert_eq!(git(dir, &["show", ":0:eol.txt"]), "one\ntopic");
	}

	#[test]
	fn preview_reports_conflicts_cleanly() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		git(dir, &["checkout", "-q", "-b", "topic"]);
		std::fs::write(dir.join("base.txt"), "one\ntopic\nthree\n").unwrap();
		git(dir, &["commit", "-qam", "topic"]);
		git(dir, &["checkout", "-q", "main"]);
		std::fs::write(dir.join("base.txt"), "one\nmain\nthree\n").unwrap();
		git(dir, &["commit", "-qam", "main"]);

		let preview = repo.merge_preview(None, "topic", None).unwrap();
		assert!(!preview.clean);
		assert_eq!(preview.entries.len(), 1);
		assert_eq!(preview.entries[0].path, "base.txt");
		assert_eq!(preview.entries[0].kind, UnmergedKind::Content);
		// A content conflict is described by its stages, so it is no note.
		assert!(preview.notes.is_empty(), "{:?}", preview.notes);
		assert_eq!(
			repo
				.merge_preview(Some("main"), "topic", None)
				.unwrap()
				.entries,
			preview.entries
		);

		// A rename/delete conflict has no stage list to describe it: it must
		// surface as a note, not as silently misclassified entries.
		git(dir, &["checkout", "-q", "-b", "renamed", "main"]);
		git(dir, &["mv", "base.txt", "moved.txt"]);
		git(dir, &["commit", "-qm", "rename base"]);
		git(dir, &["checkout", "-q", "main"]);
		git(dir, &["rm", "-q", "base.txt"]);
		git(dir, &["commit", "-qm", "delete base"]);
		let renamed = repo.merge_preview(Some("main"), "renamed", None).unwrap();
		assert!(renamed.notes.iter().any(|note| note.contains("CONFLICT")), "{:?}", renamed.notes);
		git(dir, &["checkout", "-q", "-b", "clean", "main"]);
		std::fs::write(dir.join("other.txt"), "other\n").unwrap();
		git(dir, &["add", "other.txt"]);
		git(dir, &["commit", "-qm", "clean"]);
		assert!(
			repo
				.merge_preview(Some("main"), "clean", None)
				.unwrap()
				.clean
		);
	}

	/// Loose objects in the repository's own store (`git count-objects` count).
	fn loose_objects(dir: &Path) -> usize {
		let out = git(dir, &["count-objects", "-v"]);
		out.lines()
			.find_map(|line| line.strip_prefix("count: "))
			.and_then(|count| count.trim().parse().ok())
			.expect("count-objects reports a count")
	}

	#[test]
	fn preview_writes_no_objects_into_the_repository() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		git(dir, &["checkout", "-q", "-b", "topic"]);
		std::fs::write(dir.join("base.txt"), "one\ntopic\nthree\n").unwrap();
		git(dir, &["commit", "-qam", "topic"]);
		std::fs::write(dir.join("second.txt"), "topic\n").unwrap();
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "topic second"]);
		git(dir, &["checkout", "-q", "main"]);
		std::fs::write(dir.join("base.txt"), "one\nmain\nthree\n").unwrap();
		git(dir, &["commit", "-qam", "main"]);
		git(dir, &["checkout", "-q", "topic"]);

		let before = loose_objects(dir);
		let preview = repo.merge_preview(None, "main", None).unwrap();
		assert!(!preview.clean);
		let rebase = repo.merge_preview_rebase("main").unwrap();
		assert_eq!(rebase.outcome, RebasePreviewOutcome::Stop);
		assert_eq!(loose_objects(dir), before);
	}

	#[test]
	fn rebase_preview_handles_root_and_merge_commits() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		// Unrelated histories: replaying onto main starts at side's root.
		git(dir, &["checkout", "-q", "--orphan", "side"]);
		git(dir, &["rm", "-q", "-rf", "."]);
		std::fs::write(dir.join("base.txt"), "one\nside\nthree\n").unwrap();
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "side root"]);
		std::fs::write(dir.join("second.txt"), "side\n").unwrap();
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "side second"]);

		let preview = repo.merge_preview_rebase("main").unwrap();
		assert_eq!(preview.outcome, RebasePreviewOutcome::Stop);
		assert_eq!(preview.total, 2);
		assert_eq!(preview.stop_index, Some(0));
		assert_eq!(preview.stop_subject.as_deref(), Some("side root"));
		assert_eq!(preview.base, None);

		// A merge commit in the range stops the preview as unsupported, even
		// when every earlier step replays cleanly.
		let (temp, repo) = fixture();
		let dir = temp.path();
		git(dir, &["checkout", "-q", "-b", "topic"]);
		std::fs::write(dir.join("topic.txt"), "topic\n").unwrap();
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "topic work"]);
		git(dir, &["checkout", "-q", "-b", "side", "HEAD~1"]);
		std::fs::write(dir.join("side.txt"), "side\n").unwrap();
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "side work"]);
		git(dir, &["checkout", "-q", "topic"]);
		git(dir, &["merge", "-q", "--no-ff", "-m", "merge main side", "side"]);
		git(dir, &["checkout", "-q", "main"]);
		std::fs::write(dir.join("main.txt"), "main\n").unwrap();
		git(dir, &["add", "-A"]);
		git(dir, &["commit", "-qm", "main work"]);
		git(dir, &["checkout", "-q", "topic"]);
		let preview = repo.merge_preview_rebase("main").unwrap();
		assert_eq!(preview.outcome, RebasePreviewOutcome::UnsupportedMerge);
		assert_eq!(preview.stop_subject.as_deref(), Some("merge main side"));
	}

	#[test]
	fn marker_hits_need_a_staged_file_inside_an_operation() {
		let (temp, repo) = fixture();
		assert!(repo.merge_marker_hits().unwrap().is_empty());
		conflicted_merge(&temp, "base.txt", "one\nmain\nthree\n", "one\ntopic\nthree\n");
		// Unmerged entry: not a stage-0 file yet.
		assert!(repo.merge_marker_hits().unwrap().is_empty());
		std::fs::write(
			temp.path().join("base.txt"),
			"<<<<<<< HEAD\nmain\n=======\ntopic\n>>>>>>> topic\n",
		)
		.unwrap();
		git(temp.path(), &["add", "base.txt"]);
		let hits = repo.merge_marker_hits().unwrap();
		assert_eq!(hits.len(), 1);
		assert_eq!(hits[0].path, "base.txt");
		assert_eq!(hits[0].blocks, 1);
	}

	#[test]
	fn marker_counter_is_strict() {
		let count = |text: &[u8]| count_conflict_markers(text, DEFAULT_MARKER_SIZE);
		assert_eq!(count(b"a\n"), 0);
		assert_eq!(count(b"<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n"), 1);
		assert_eq!(count(b"<<<<<<< a\nx\n||||||| base\nz\n=======\ny\n>>>>>>> b\n"), 1);
		assert_eq!(count(b"<<<<<<< a\nx\n=======\ny\n>>>>>> b\n"), 0);
		assert_eq!(count(b" <<<<<<< a\nx\n=======\ny\n>>>>>>> b\n"), 0);
		assert_eq!(count(b"<<<<<<< a\r\nx\r\n=======\r\ny\r\n>>>>>>> b\r\n"), 1);
		assert_eq!(
			count(b"<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n<<<<<<< c\nz\n=======\nw\n>>>>>>> d\n"),
			2
		);
	}

	/// A block of `size`-wide markers, as git writes it for a path whose
	/// `conflict-marker-size` is `size`.
	fn block_of(size: usize) -> Vec<u8> {
		format!("{} a\nx\n{}\ny\n{} b\n", "<".repeat(size), "=".repeat(size), ">".repeat(size))
			.into_bytes()
	}

	#[test]
	fn marker_counter_reads_the_configured_width() {
		assert_eq!(count_conflict_markers(&block_of(10), 10), 1);
		assert_eq!(count_conflict_markers(&block_of(3), 3), 1);
		// Only the configured width marks a block: a wider opener is no marker of
		// the default width, and a default block is ordinary text at width 10.
		assert_eq!(count_conflict_markers(&block_of(10), DEFAULT_MARKER_SIZE), 0);
		assert_eq!(count_conflict_markers(&block_of(DEFAULT_MARKER_SIZE), 10), 0);
		assert_eq!(count_conflict_markers(&block_of(3), DEFAULT_MARKER_SIZE), 0);
	}

	#[test]
	fn marker_size_values_read_like_git() {
		for (text, expected) in [
			("10", Some(10)),
			("+4", Some(4)),
			("  12abc", Some(12)),
			("0", None),
			("-3", None),
			("wide", None),
			("", None),
		] {
			assert_eq!(positive_int(text.as_bytes()), expected, "{text:?}");
		}
	}

	#[test]
	fn worktree_resolution_honors_conflict_marker_size() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		// git writes 10-wide markers into this path, which a default-width scan
		// would not see.
		std::fs::write(dir.join(".gitattributes"), "wide.txt conflict-marker-size=10\n").unwrap();
		std::fs::write(dir.join("wide.txt"), "one\ntwo\nthree\n").unwrap();
		git(dir, &["add", "."]);
		git(dir, &["commit", "-qm", "wide"]);
		conflicted_merge(&temp, "wide.txt", "one\nmain\nthree\n", "one\ntopic\nthree\n");
		let marked = std::fs::read_to_string(dir.join("wide.txt")).unwrap();
		assert!(marked.contains(&"<".repeat(10)), "git ignored the attribute: {marked}");

		let request = [ResolveRequest { path: "wide.txt".into(), choice: ResolveChoice::Worktree }];
		let report = repo.merge_resolve(&request).unwrap();
		assert_eq!(report.outcomes[0].status, ResolveStatus::Refused);
		let reason = report.outcomes[0].reason.as_deref().unwrap();
		assert!(
			reason.contains("1 conflict block(s) remain") && reason.contains("10-character"),
			"{reason}"
		);
		assert_eq!(report.remaining, 1);

		std::fs::write(dir.join("wide.txt"), "one\nboth\nthree\n").unwrap();
		let report = repo.merge_resolve(&request).unwrap();
		assert_eq!(report.outcomes[0].status, ResolveStatus::Resolved);
		assert_eq!(report.remaining, 0);
	}

	#[test]
	fn staged_marker_scan_honors_conflict_marker_size() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		std::fs::write(dir.join(".gitattributes"), "wide.txt conflict-marker-size=10\n").unwrap();
		std::fs::write(dir.join("wide.txt"), "one\ntwo\nthree\n").unwrap();
		git(dir, &["add", "."]);
		git(dir, &["commit", "-qm", "wide"]);
		conflicted_merge(&temp, "base.txt", "one\nmain\nthree\n", "one\ntopic\nthree\n");
		let narrow = block_of(DEFAULT_MARKER_SIZE);

		std::fs::write(dir.join("wide.txt"), block_of(10)).unwrap();
		std::fs::write(dir.join("plain.txt"), &narrow).unwrap();
		git(dir, &["add", "wide.txt", "plain.txt"]);
		let hits: Vec<(String, usize)> = repo
			.merge_marker_hits()
			.unwrap()
			.into_iter()
			.map(|hit| (hit.path, hit.blocks))
			.collect();
		assert_eq!(hits, [("plain.txt".to_owned(), 1), ("wide.txt".to_owned(), 1)]);

		// A default-width block under a wider attribute is ordinary text.
		std::fs::write(dir.join("wide.txt"), &narrow).unwrap();
		git(dir, &["add", "wide.txt"]);
		let hits: Vec<String> = repo
			.merge_marker_hits()
			.unwrap()
			.into_iter()
			.map(|hit| hit.path)
			.collect();
		assert_eq!(hits, ["plain.txt"]);
	}

	/// Store `content` as a blob and return its id.
	fn blob(dir: &Path, content: &str) -> String {
		let mut child = Command::new("git")
			.arg("-C")
			.arg(dir)
			.args(["hash-object", "-w", "--stdin"])
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.spawn()
			.unwrap();
		child
			.stdin
			.take()
			.unwrap()
			.write_all(content.as_bytes())
			.unwrap();
		let output = child.wait_with_output().unwrap();
		assert!(output.status.success());
		String::from_utf8(output.stdout).unwrap().trim().to_owned()
	}

	/// Make `name` (raw bytes, valid UTF-8 or not) an unmerged index path with
	/// one blob per stage, without touching the worktree.
	fn unmerge(dir: &Path, name: &[u8], blobs: &[String; 3]) {
		let mut input = Vec::new();
		for (stage, id) in blobs.iter().enumerate() {
			input.extend_from_slice(format!("100644 {id} {}\t", stage + 1).as_bytes());
			input.extend_from_slice(name);
			input.push(b'\n');
		}
		let mut child = Command::new("git")
			.arg("-C")
			.arg(dir)
			.args(["update-index", "--index-info"])
			.stdin(Stdio::piped())
			.spawn()
			.unwrap();
		child.stdin.take().unwrap().write_all(&input).unwrap();
		assert!(child.wait().unwrap().success());
	}

	#[test]
	fn names_that_are_not_utf8_never_share_or_reach_another_paths_stages() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		// `a\u{FFFD}` is valid UTF-8; `a\xFF` is not, and displays the same.
		let twin = "a\u{FFFD}";
		let stages = |label: &str| {
			["base", "ours", "theirs"].map(|side| blob(dir, &format!("{label} {side}\n")))
		};
		let (twin_blobs, raw_blobs, ok_blobs) = (stages("twin"), stages("raw"), stages("ok"));
		unmerge(dir, twin.as_bytes(), &twin_blobs);
		unmerge(dir, b"a\xFF", &raw_blobs);
		unmerge(dir, b"ok.txt", &ok_blobs);

		let state = repo.merge_state().unwrap();
		assert_eq!(state.non_utf8_paths, 1);
		let listed: Vec<&str> = state
			.entries
			.iter()
			.map(|entry| entry.path.as_str())
			.collect();
		assert_eq!(listed, [twin, "ok.txt"]);
		// Each listed path carries its own stages, not the lookalike's.
		let ids = |entry: &UnmergedEntry| entry.stages.clone().map(|stage| stage.unwrap().id);
		assert_eq!(ids(&state.entries[0]), twin_blobs);
		assert_eq!(ids(&state.entries[1]), ok_blobs);

		let report = repo
			.merge_resolve(&[
				ResolveRequest { path: twin.into(), choice: ResolveChoice::Ours },
				ResolveRequest { path: "ok.txt".into(), choice: ResolveChoice::Theirs },
			])
			.unwrap();
		let outcome = |path: &str| {
			report
				.outcomes
				.iter()
				.find(|outcome| outcome.path == path)
				.unwrap()
		};
		assert_eq!(outcome(twin).status, ResolveStatus::Refused);
		assert!(
			outcome(twin)
				.reason
				.as_deref()
				.unwrap()
				.contains("not valid UTF-8")
		);
		assert_eq!(outcome("ok.txt").status, ResolveStatus::Resolved);
		// The lookalike and the raw name are both still unresolved, and the raw
		// name's stages were not touched.
		assert_eq!(report.remaining, 2);
		let unmerged = Command::new("git")
			.arg("-C")
			.arg(dir)
			.args(["ls-files", "-u", "-z"])
			.output()
			.unwrap()
			.stdout;
		let raw_ids: Vec<&[u8]> = unmerged
			.split(|byte| *byte == 0)
			.filter(|record| record.ends_with(b"\ta\xFF"))
			.collect();
		assert_eq!(raw_ids.len(), 3);
		for (record, id) in raw_ids.iter().zip(&raw_blobs) {
			assert!(
				record
					.windows(id.len())
					.any(|window| window == id.as_bytes())
			);
		}
	}

	#[test]
	fn preview_never_runs_a_custom_merge_driver() {
		let (temp, repo) = fixture();
		let dir = temp.path();
		std::fs::write(dir.join(".gitattributes"), "*.txt merge=custom\n").unwrap();
		git(dir, &["add", "."]);
		git(dir, &["commit", "-qm", "attributes"]);
		git(dir, &["config", "merge.custom.driver", "touch driver-ran.flag; exit 0"]);
		git(dir, &["checkout", "-q", "-b", "topic"]);
		std::fs::write(dir.join("base.txt"), "one\ntopic\nthree\n").unwrap();
		git(dir, &["commit", "-qam", "topic"]);
		git(dir, &["checkout", "-q", "main"]);
		std::fs::write(dir.join("base.txt"), "one\nmain\nthree\n").unwrap();
		git(dir, &["commit", "-qam", "main"]);

		// git itself would run the driver: the premise of the guard below.
		git(dir, &["merge-tree", "--write-tree", "HEAD", "topic"]);
		assert!(dir.join("driver-ran.flag").exists());
		std::fs::remove_file(dir.join("driver-ran.flag")).unwrap();

		let preview = repo.merge_preview(None, "topic", None).unwrap();
		assert!(!dir.join("driver-ran.flag").exists(), "the preview ran the merge driver");
		assert!(!preview.clean);
		assert_eq!(preview.entries.len(), 1);
		assert_eq!(preview.entries[0].path, "base.txt");
		assert!(
			preview
				.notes
				.iter()
				.any(|note| note
					.contains("custom merge driver(s) custom are configured but were not run")),
			"{:?}",
			preview.notes
		);
	}

	#[test]
	fn preview_lists_only_names_it_can_tell_apart() {
		let id = "0123456789012345678901234567890123456789";
		let stages = |path: &str| {
			(1..=3)
				.map(|stage| format!("100644 {id} {stage}\t{path}\0"))
				.collect::<Vec<_>>()
				.concat()
		};
		let stdout =
			format!("{id}\0{}{}{}\0", stages("ok.txt"), stages("a\u{FFFD}"), stages("b\u{FFFD}"));
		let preview = parse_merge_tree(&stdout).unwrap();
		let listed: Vec<&str> = preview
			.entries
			.iter()
			.map(|entry| entry.path.as_str())
			.collect();
		assert_eq!(listed, ["ok.txt"]);
		assert_eq!(preview.notes, [
			"2 conflicting path(s) have names that are not valid UTF-8 and are not listed"
		]);
	}

	#[test]
	fn ls_files_fallback_never_lists_a_lossy_name() {
		let id = "0123456789012345678901234567890123456789";
		let record = |stage: usize, path: &str| format!("100644 {id} {stage}\t{path}\0");
		let stdout = [
			record(0, "clean.txt"),
			record(1, "ok.txt"),
			record(2, "ok.txt"),
			record(3, "ok.txt"),
			record(1, "a\u{FFFD}"),
			record(3, "a\u{FFFD}"),
		]
		.concat();
		let found = unmerged_from_ls_files(&stdout);
		let listed: Vec<&str> = found
			.entries
			.iter()
			.map(|entry| entry.path.as_str())
			.collect();
		assert_eq!(listed, ["ok.txt"]);
		assert_eq!(found.non_utf8, 1);
	}
}
