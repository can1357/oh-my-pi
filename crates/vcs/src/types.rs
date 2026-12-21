//! Data types shared across the git and jj backends and their NAPI surface.
//!
//! These mirror the live surface of the TypeScript wrappers they replace
//! (`utils/git.ts`, `utils/jj.ts`): shapes consumed by the coding agent's
//! commit pipeline, status line, review flow, and worktree isolation machinery.

use std::{path::PathBuf, time::Duration};

/// Which VCS backs a working directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VcsKind {
	/// A git repository (possibly a linked worktree).
	Git,
	/// A Jujutsu workspace (possibly colocated with git).
	Jj,
}

/// Status counts shown by status displays.
///
/// Jujutsu has no index, so its `staged` is always zero.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StatusSummary {
	/// Files with staged (index) changes.
	pub staged:    u32,
	/// Files with unstaged worktree modifications.
	pub unstaged:  u32,
	/// Untracked files (gitignore-filtered).
	pub untracked: u32,
}

/// Resolved git repository metadata, discovered by walking the filesystem —
/// never a subprocess. Mirrors the TS `GitRepository` shape.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitRepoInfo {
	/// Checkout root: the directory containing the `.git` entry.
	pub repo_root:      PathBuf,
	/// The `.git` entry itself (directory, or pointer file for linked
	/// worktrees).
	pub git_entry_path: PathBuf,
	/// Resolved git directory (worktree-private for linked worktrees).
	pub git_dir:        PathBuf,
	/// Shared common directory (equals `git_dir` for primary checkouts).
	pub common_dir:     PathBuf,
	/// Path of the `HEAD` file inside `git_dir`.
	pub head_path:      PathBuf,
	/// Whether refs are stored in the reftable format (`extensions.refStorage`).
	/// Reftable repos route ref reads through the git CLI: neither gitoxide nor
	/// libgit2 can read reftable yet.
	pub is_reftable:    bool,
}

/// HEAD resolution: on a ref (born or unborn) or detached at a commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeadState {
	/// HEAD is a symbolic ref.
	Ref {
		/// Full ref name (`refs/heads/main`).
		ref_name: String,
		/// Short branch name when the ref lives under `refs/heads/`.
		branch:   Option<String>,
		/// Commit the ref points at; `None` for an unborn branch.
		commit:   Option<String>,
	},
	/// HEAD points directly at a commit.
	Detached {
		/// The commit SHA; `None` when HEAD is unreadable/empty.
		commit: Option<String>,
	},
}

impl HeadState {
	/// Commit SHA HEAD ultimately resolves to, when born.
	pub fn commit(&self) -> Option<&str> {
		match self {
			Self::Ref { commit, .. } | Self::Detached { commit } => commit.as_deref(),
		}
	}

	/// Short branch name when HEAD is on a local branch.
	pub fn branch(&self) -> Option<&str> {
		match self {
			Self::Ref { branch, .. } => branch.as_deref(),
			Self::Detached { .. } => None,
		}
	}
}

/// Linked-worktree metadata for a checkout that is not the primary one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkedWorktree {
	/// The worktree's own checkout root.
	pub root:         PathBuf,
	/// The shared primary checkout root that names the project.
	pub primary_root: PathBuf,
}

/// One row of `worktree list`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeEntry {
	/// Checkout root of the worktree.
	pub path:     PathBuf,
	/// HEAD commit, when known.
	pub head:     Option<String>,
	/// Checked-out branch ref, when not detached.
	pub branch:   Option<String>,
	/// Whether the worktree is on a detached HEAD.
	pub detached: bool,
}

/// Clone strategy for linked-worktree creation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorktreeClone {
	/// Materialize the target tree from the object database.
	Off,
	/// Try every available copy-on-write tree-cloning backend.
	Auto,
	/// Try this backend first, then other available cloning backends.
	Prefer(omp_iso::BackendKind),
}

/// Options for linked-worktree creation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorktreeAddOptions {
	pub detach:       bool,
	pub clone:        WorktreeClone,
	/// Carry the source checkout's staged, unstaged, and untracked changes
	/// into the new worktree instead of starting from a clean tree. Requires
	/// the target ref to resolve to the source `HEAD` commit.
	pub keep_changes: bool,
}

/// Outcome of linked-worktree creation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeAddResult {
	pub cloned_with: Option<omp_iso::BackendKind>,
	pub clone_error: Option<String>,
}

/// Commit authorship for commit creation and replay flows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitAuthor {
	/// Author name.
	pub name:  String,
	/// Author email.
	pub email: String,
	/// Author date (RFC 3339 / git date format), when overriding "now".
	pub date:  Option<String>,
}

/// Commit metadata for replay/rewrite flows (mirror of `git show -s`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitDetails {
	/// Full commit SHA.
	pub sha:     String,
	/// Parent SHAs; empty for a root commit.
	pub parents: Vec<String>,
	/// Author identity and date.
	pub author:  CommitAuthor,
	/// Full commit message (subject + body, no trailing newline).
	pub message: String,
}

/// Options for commit log queries ([`crate::git::GitRepo::log_commits`]).
#[derive(Debug, Clone, Default)]
pub struct LogOptions {
	/// Starting revision (`HEAD` when `None`).
	pub rev:   Option<String>,
	/// Exclusive base revision (`base..rev`).
	pub base:  Option<String>,
	/// Optional repository-relative file or directory path filter.
	pub path:  Option<String>,
	/// Optional case-insensitive substring filter over the commit message.
	pub grep:  Option<String>,
	/// Maximum number of commits to return.
	pub limit: usize,
}

/// One commit summary row from [`crate::git::GitRepo::log_commits`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogEntry {
	/// Full commit SHA.
	pub sha:         String,
	/// Abbreviated commit SHA.
	pub short_sha:   String,
	/// Author display name.
	pub author_name: String,
	/// Author date in ISO 8601 format.
	pub date:        String,
	/// Commit subject line.
	pub subject:     String,
}

/// One blob or symlink of a tree listing ([`crate::git::GitRepo::ls_tree`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeEntry {
	/// Repository-relative path.
	pub path: String,
	/// Git file mode: `0o100644`, `0o100755`, or `0o120000`.
	pub mode: u32,
}

/// Entry kind inside a git tree object.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TreeNodeKind {
	Blob,
	Tree,
	Symlink,
	Submodule,
}

/// Metadata for a single entry inside a git tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TreeEntryInfo {
	pub kind: TreeNodeKind,
	/// Blob or symlink byte size (`0` for trees and submodules).
	pub size: u64,
}

/// One immediate child entry of a git tree directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeDirEntry {
	pub name: String,
	pub kind: TreeNodeKind,
}

/// Per-file added/removed line counts (`diff --numstat`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NumstatEntry {
	/// Worktree-relative path (new path for renames).
	pub path:    String,
	/// Added lines; `None` for binary or skipped files.
	pub added:   Option<u32>,
	/// Removed lines; `None` for binary or skipped files.
	pub removed: Option<u32>,
	/// Not counted because its input blobs exceeded
	/// [`DiffOptions::max_input_bytes`] with [`DiffOptions::skip_large_files`].
	pub skipped: bool,
}

/// One same-path change between blobs already stored in the object database.
/// A missing id and mode denotes an absent side (creation or deletion).
#[derive(Debug, Clone)]
pub struct BlobChange {
	pub path:     String,
	pub old_id:   Option<String>,
	pub new_id:   Option<String>,
	pub old_mode: Option<String>,
	pub new_mode: Option<String>,
}

/// Options for diff generation.
///
/// The output contract is git patch format — the TS layer parses it with the
/// same parsers it applies to `git diff` output today (`parseFileDiffs`,
/// `parseFileHunks`), so header lines, `index`/mode lines, `GIT binary patch`
/// blocks, and rename headers must match the CLI dialect.
#[derive(Debug, Clone, Default)]
pub struct DiffOptions {
	/// Diff the index against HEAD instead of the worktree against the index.
	pub cached:           bool,
	/// Base revision; with `head` produces a two-rev diff.
	pub base:             Option<String>,
	/// Head revision (requires `base`).
	pub head:             Option<String>,
	/// Restrict to these worktree-relative paths.
	pub files:            Vec<String>,
	/// Unified context lines (default 3).
	pub context:          Option<u32>,
	/// Include binary patch blocks (`GIT binary patch`) instead of the
	/// "Binary files differ" placeholder, and carry text that is not UTF-8 in
	/// such a block too: a text hunk of it would not survive the `String`
	/// patch, so only the block applies byte-exact.
	pub binary:           bool,
	/// Refuse with [`crate::Error::OutputTooLarge`] once the rendered patch
	/// output exceeds this many bytes. Rendering stops at the first change
	/// that crosses the cap. Only patch-text operations honor it; numstat
	/// ignores it. For pre-render input blob memory guarding, see
	/// [`Self::max_input_bytes`].
	pub max_bytes:        Option<usize>,
	/// Pre-render input blob memory guard in bytes on the in-process `gix`
	/// renderer before reading blob content.
	///
	/// When [`Self::skip_large_files`] is `false` (strict memory budget, e.g.
	/// isolation baseline capture), refuses with
	/// [`crate::Error::OutputTooLarge`] if `rendered_so_far + old_blob +
	/// new_blob > max_input_bytes`. When `true`, skips any individual file
	/// whose `old_blob + new_blob > max_input_bytes` and continues rendering.
	/// Ignored on reftable repos (where `git diff` runs in a subprocess and
	/// [`Self::max_bytes`] caps captured stdout).
	pub max_input_bytes:  Option<usize>,
	/// When `false`, exceeding [`Self::max_input_bytes`] returns
	/// [`crate::Error::OutputTooLarge`]; when `true`, individual files whose
	/// input blobs exceed [`Self::max_input_bytes`] emit a skip notice and
	/// rendering continues.
	pub skip_large_files: bool,
}

/// Untracked-file reporting mode for status queries.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum UntrackedMode {
	/// Do not report untracked files.
	No,
	/// Report untracked directories as single entries (git default).
	#[default]
	Normal,
	/// Report every untracked file individually.
	All,
}

/// Options for porcelain status queries.
#[derive(Debug, Clone, Default)]
pub struct StatusOptions {
	/// Untracked reporting mode.
	pub untracked:      UntrackedMode,
	/// Restrict to these pathspecs.
	pub pathspecs:      Vec<String>,
	/// Terminate entries with NUL and disable path quoting (`-z`).
	pub nul_terminated: bool,
}

/// Options for commit creation.
#[derive(Debug, Clone, Default)]
pub struct CommitOptions {
	/// Author override; committer stays the repo identity.
	pub author:        Option<CommitAuthor>,
	/// Permit an empty commit.
	pub allow_empty:   bool,
	/// Amend HEAD instead of appending.
	pub amend:         bool,
	/// Commit only these paths (pathspec commit).
	pub files:         Vec<String>,
	/// Build the commit from this index file instead of the repository's
	/// index. The file must exist; the repository's index is neither read nor
	/// written, and hooks run with `GIT_INDEX_FILE` pointing here.
	pub index_path:    Option<PathBuf>,
	/// Compare-and-swap guard: fail with [`crate::Error::HeadMoved`]
	/// unless HEAD (the commit being amended, for `amend`) resolves to this
	/// revision.
	pub expected_head: Option<String>,
	/// Skip the `pre-commit` and `commit-msg` hooks (`git commit --no-verify`);
	/// with `hook_session`, `prepare-commit-msg` still runs, as under Git.
	pub no_verify:     bool,
	/// Session identity exported only to the commit hooks. Also makes the
	/// commit behave as `git commit -m` for hooks: `prepare-commit-msg` runs,
	/// hooks get `GIT_EDITOR=:` and the agent markers, the stored message ends
	/// with a newline, and a message left blank by the hooks is refused.
	/// Without it none of that happens.
	pub hook_session:  Option<CommitHookSession>,
}

/// OMP metadata passed to commit hooks without changing the host environment.
#[derive(Debug, Clone)]
pub struct CommitHookSession {
	pub session_id:   String,
	pub session_file: String,
	pub tool_call_id: String,
}

/// Which hunks of a file a selection covers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HunkSpec {
	/// The whole file diff.
	All,
	/// 1-based hunk indices within the file's diff.
	Indices(Vec<u32>),
	/// Hunks overlapping this 1-based new-file line range.
	Lines {
		/// First line (inclusive).
		start: u32,
		/// Last line (inclusive).
		end:   u32,
	},
}

/// Selection of hunks to stage for one file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HunkSelection {
	/// Worktree-relative path as it appears in the diff.
	pub path:  String,
	/// Which hunks to take.
	pub hunks: HunkSpec,
}

/// A rejected hunk selection: the selection names hunks the diff does not
/// have, or selects hunks of a binary file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HunkSelectionError {
	/// Path of the offending selection.
	pub path:    String,
	/// Human-readable reason.
	pub message: String,
}

/// Options for patch application (`git apply` semantics).
#[derive(Debug, Clone, Default)]
pub struct ApplyOptions {
	/// Apply to the index instead of the worktree.
	pub cached:     bool,
	/// Alternate index file for cached application (`GIT_INDEX_FILE`
	/// equivalent); ignored for worktree application.
	pub index_path: Option<PathBuf>,
	/// Apply in reverse.
	pub reverse:    bool,
	/// Fall back to 3-way merge using the patch's recorded blob bases.
	pub three_way:  bool,
}

/// Reset mode for tree-wide resets.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ResetMode {
	/// Move HEAD only.
	Soft,
	/// Move HEAD and reset the index (git default).
	#[default]
	Mixed,
	/// Move HEAD, reset index and worktree. Destructive.
	Hard,
}

/// Options for `restore`.
#[derive(Debug, Clone, Default)]
pub struct RestoreOptions {
	/// Source revision (defaults to HEAD for staged, index for worktree).
	pub source:   Option<String>,
	/// Restore the index.
	pub staged:   bool,
	/// Restore the worktree.
	pub worktree: bool,
	/// Restrict to these paths.
	pub files:    Vec<String>,
}

/// Options for `clean` (untracked file removal). Always recursive (`-d`).
#[derive(Debug, Clone, Default)]
pub struct CleanOptions {
	/// Remove only ignored files (`-X`).
	pub ignored_only:    bool,
	/// Remove ignored files too (`-x`).
	pub include_ignored: bool,
	/// Restrict to these literal paths (no glob expansion).
	pub paths:           Vec<String>,
}

/// Options for the CLI-backed `push`.
#[derive(Debug, Clone, Default)]
pub struct PushOptions {
	/// Remote name; git's configured default when absent.
	pub remote:           Option<String>,
	/// Refspec to push; the current branch when absent.
	pub refspec:          Option<String>,
	/// Use `--force-with-lease`.
	pub force_with_lease: bool,
}

/// Options for the CLI-backed `clone`.
#[derive(Debug, Clone, Default)]
pub struct CloneOptions {
	/// Branch or tag to clone (`--branch`).
	pub ref_name: Option<String>,
	/// Pin to a specific commit; forces a full (non-shallow) clone.
	pub sha:      Option<String>,
	/// Network deadline override.
	pub timeout:  Option<Duration>,
}

/// Outcome of severing a copied working tree from shared git metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DetachGitDirResult {
	/// The tree had no `.git`; nothing to detach.
	NoGit,
	/// `.git` already resolves to an independent object DB — left untouched.
	Independent,
	/// Detached into a standalone repo borrowing the source's objects.
	Detached,
}

/// Bounded object read (`git show` equivalent).
#[derive(Debug, Clone)]
pub struct ShowResult {
	/// Object bytes, capped at the requested maximum.
	pub bytes:     Vec<u8>,
	/// True when the object was larger than the cap and `bytes` is incomplete.
	pub truncated: bool,
}

/// Why the index holds a path above stage 0, from which stages exist (1 base,
/// 2 ours, 3 theirs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnmergedKind {
	/// All three stages: both sides changed the file.
	Content,
	/// Ours and theirs only: both sides added the file.
	AddAdd,
	/// Base and theirs: we deleted the file, they changed it.
	DeletedByUs,
	/// Base and ours: they deleted the file, we changed it.
	DeletedByThem,
	/// Base only: both sides deleted the file.
	BothDeleted,
	/// Ours only: we added the file.
	AddedByUs,
	/// Theirs only: they added the file.
	AddedByThem,
}

impl UnmergedKind {
	/// Wire name used across the N-API boundary.
	pub const fn name(self) -> &'static str {
		match self {
			Self::Content => "content",
			Self::AddAdd => "add-add",
			Self::DeletedByUs => "deleted-by-us",
			Self::DeletedByThem => "deleted-by-them",
			Self::BothDeleted => "both-deleted",
			Self::AddedByUs => "added-by-us",
			Self::AddedByThem => "added-by-them",
		}
	}
}

/// One stage of an unmerged index entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnmergedStage {
	/// Full hex object id.
	pub id:   String,
	/// Octal git mode (`100644`).
	pub mode: String,
}

/// One path the index holds above stage 0.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnmergedEntry {
	/// Worktree-relative path.
	pub path:   String,
	/// Which stages exist, and what that means.
	pub kind:   UnmergedKind,
	/// Base, ours, theirs.
	pub stages: [Option<UnmergedStage>; 3],
}

/// Index-backed view of the operation in progress.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MergeState {
	/// Operation underway, in [`crate::git::GitRepo::operation_kind`]'s
	/// vocabulary.
	pub operation:      Option<&'static str>,
	/// Label of the side checked out (branch name, or a short id).
	pub ours:           Option<String>,
	/// Label of the side being applied.
	pub theirs:         Option<String>,
	/// Rebase / cherry-pick / am progress.
	pub applied:        Option<usize>,
	/// Total commits of a sequenced operation.
	pub total:          Option<usize>,
	/// Unmerged paths, sorted by path.
	pub entries:        Vec<UnmergedEntry>,
	/// Unresolved paths whose names are not valid UTF-8. A name cannot be
	/// carried faithfully as a string, so these are never in `entries` (no
	/// request can address them, and none can reach another path's stages);
	/// resolve them with git.
	pub non_utf8_paths: usize,
}

/// Retention cap for one stage's content read.
pub const MERGE_STAGE_BYTES: usize = 8 * 1024 * 1024;

/// A stage's content, bounded.
#[derive(Debug, Clone)]
pub struct MergeStageContent {
	/// Bytes of the stage blob (or empty for a directory / submodule stage).
	pub bytes:     Vec<u8>,
	/// True when the blob was larger than [`MERGE_STAGE_BYTES`].
	pub truncated: bool,
	/// True when the content is binary (a NUL in its first 8000 bytes).
	pub binary:    bool,
}

/// How to resolve one unmerged path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolveChoice {
	/// Take stage 2.
	Ours,
	/// Take stage 3.
	Theirs,
	/// Take stage 1: abandon both sides' changes.
	Base,
	/// Take the content git rerere recorded for this conflict, if any.
	Rerere,
	/// Remove the path.
	Delete,
	/// Take the worktree content as it is.
	Worktree,
}

impl ResolveChoice {
	/// Parse the wire name (`ours`, `theirs`, `base`, `rerere`, `delete`,
	/// `worktree`).
	pub fn parse(name: &str) -> Option<Self> {
		match name {
			"ours" => Some(Self::Ours),
			"theirs" => Some(Self::Theirs),
			"base" => Some(Self::Base),
			"rerere" => Some(Self::Rerere),
			"delete" => Some(Self::Delete),
			"worktree" => Some(Self::Worktree),
			_ => None,
		}
	}

	/// Wire name used across the N-API boundary.
	pub const fn name(self) -> &'static str {
		match self {
			Self::Ours => "ours",
			Self::Theirs => "theirs",
			Self::Base => "base",
			Self::Rerere => "rerere",
			Self::Delete => "delete",
			Self::Worktree => "worktree",
		}
	}

	/// The stage this choice checks out, if it takes a stage at all.
	pub const fn stage(self) -> Option<usize> {
		match self {
			Self::Ours => Some(1),
			Self::Theirs => Some(2),
			Self::Base => Some(0),
			Self::Rerere | Self::Delete | Self::Worktree => None,
		}
	}
}

/// One path to resolve.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolveRequest {
	/// Worktree-relative path.
	pub path:   String,
	/// How to resolve it.
	pub choice: ResolveChoice,
}

/// What happened to one requested path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolveStatus {
	/// Applied and staged.
	Resolved,
	/// The path was not unmerged; nothing done.
	NotUnmerged,
	/// Unmerged, but the choice does not apply; see the reason.
	Refused,
}

impl ResolveStatus {
	/// Wire name used across the N-API boundary.
	pub const fn name(self) -> &'static str {
		match self {
			Self::Resolved => "resolved",
			Self::NotUnmerged => "not-unmerged",
			Self::Refused => "refused",
		}
	}
}

/// Result of one path's resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolveOutcome {
	pub path:   String,
	pub status: ResolveStatus,
	pub reason: Option<String>,
}

/// Result of a resolution batch.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MergeResolveReport {
	pub outcomes:  Vec<ResolveOutcome>,
	/// Unmerged paths left afterwards.
	pub remaining: usize,
}

/// Conflicts a merge would produce, without running it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MergePreview {
	/// True when the merge would apply cleanly.
	pub clean:   bool,
	/// Conflicting paths, sorted by path.
	pub entries: Vec<UnmergedEntry>,
	/// git's informational messages for conflicts the index stages do not
	/// describe (rename/delete, modify/delete, file/directory).
	pub notes:   Vec<String>,
	/// The tree `git merge-tree` wrote: the merge result when clean, the
	/// partially merged tree when conflicted. Previews run against a
	/// quarantined temporary object directory that is deleted before this
	/// returns, so the id names the would-be tree but no object lands in the
	/// repository; chain steps through
	/// [`crate::git::GitRepo::merge_preview_rebase`], not this field.
	pub tree:    Option<String>,
}

/// How a rebase preview ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RebasePreviewOutcome {
	/// Every replayed commit applied cleanly.
	Clean,
	/// A replayed commit conflicted; `entries`/`notes` describe it.
	Stop,
	/// The range contains a merge commit, which a plain rebase drops rather
	/// than replays; the preview stops before it instead of guessing.
	UnsupportedMerge,
	/// HEAD already contains `onto`; nothing would be replayed.
	NothingToReplay,
	/// HEAD is unborn, so there is nothing to replay.
	UnbornHead,
}

/// What replaying HEAD's commits onto another revision would do, without
/// touching the checkout or the repository's object store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RebasePreview {
	/// How the replay ended.
	pub outcome:       RebasePreviewOutcome,
	/// The revision HEAD would be rebased onto, as passed in.
	pub onto:          String,
	/// The merge base of `onto` and HEAD, when they share history.
	pub base:          Option<String>,
	/// Commits a rebase would replay, oldest first.
	pub total:         usize,
	/// Index (0-based) of the commit the replay stopped at, when it did.
	pub stop_index:    Option<usize>,
	/// Full id of the commit the replay stopped at, when it did.
	pub stop_commit:   Option<String>,
	/// Subject of the commit the replay stopped at, when it did.
	pub stop_subject:  Option<String>,
	/// Conflicting paths when the outcome is [`RebasePreviewOutcome::Stop`].
	pub entries:       Vec<UnmergedEntry>,
	/// git's informational messages for the stop, when it conflicted.
	pub notes:         Vec<String>,
}

/// A staged file that still holds conflict markers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkerHit {
	pub path:   String,
	pub blocks: usize,
}
