//! N-API bindings for in-process Git and Jujutsu operations.

use std::{
	path::{Path, PathBuf},
	sync::Arc,
	time::Duration,
};

use napi::{Env, Result, bindgen_prelude::*};
use napi_derive::napi;
use omp_vcs::types as core;
use tokio_util::sync::CancellationToken;

use crate::{
	iso::{IsoBackendKind, from_napi_kind, to_napi_kind},
	task,
};

/// Build the JS `VcsError` on the JS thread and hand it to napi as the
/// rejection/throw value. napi retains a reference to the constructed object,
/// so JS receives exactly this error: a real `Error` with `name: "VcsError"`,
/// a machine-readable `code` (the [`omp_vcs::Error::kind`] discriminant), and
/// the CLI result fields (`exitCode`/`stdout`/`stderr`; non-CLI failures
/// mirror the message into `stderr` and synthesize `exitCode: 1`).
fn rich_error(env: Env, err: omp_vcs::Error) -> napi::Error {
	let message = err.to_string();
	let kind = err.kind();
	let (exit_code, stdout, stderr) = match err {
		omp_vcs::Error::Cli { exit_code, stdout, stderr, .. } => (exit_code, stdout, stderr),
		_ => (1, String::new(), message.clone()),
	};
	let built: Result<napi::Error> = (|| {
		let mut object = env.create_error(napi::Error::from_reason(message.clone()))?;
		object.set_named_property("name", "VcsError")?;
		object.set_named_property("code", kind)?;
		object.set_named_property("exitCode", exit_code)?;
		object.set_named_property("stdout", stdout.as_str())?;
		object.set_named_property("stderr", stderr.as_str())?;
		Ok(napi::Error::from(object.to_unknown()))
	})();
	built.unwrap_or_else(|_| napi::Error::from_reason(message))
}

fn canceled_error(env: Env, _reason: task::AbortReason) -> napi::Error {
	rich_error(env, omp_vcs::Error::Canceled)
}
/// Run a tokio-backed VCS future, rejecting with the rich `VcsError` built on
/// the JS thread. A deferred promise is used because napi future rejections
/// can only carry a message string; the deferred resolver runs with `Env` and
/// can hand back a real error object.
fn vcs_future<'env, T: ToNapiValue + Send + 'static>(
	env: &'env Env,
	tag: &'static str,
	work: impl Future<Output = omp_vcs::Result<T>> + Send + 'static,
) -> Result<Object<'env>> {
	let (deferred, promise) = env.create_deferred()?;
	spawn(async move {
		let _guard = crate::prof::profile_region(tag);
		let outcome = work.await;
		deferred.resolve(move |env| outcome.map_err(|err| rich_error(env, err)));
	});
	Ok(promise)
}

/// Promise produced by VCS blocking tasks: [`task::MappedPromise`] carrying
/// [`omp_vcs::Error`] for the JS-thread rich-error conversion. Named
/// `Promise` so the napi macro emits a plain `Promise<T>` TS return type.
type Promise<T> = task::MappedPromise<T, omp_vcs::Error>;

fn path_string(path: impl AsRef<Path>) -> String {
	path.as_ref().to_string_lossy().into_owned()
}
fn cancellation_token(signal: Option<Unknown>) -> Option<CancellationToken> {
	signal.and_then(|value| {
		let token = CancellationToken::new();
		if task::signal_aborted(&value) {
			token.cancel();
			return Some(token);
		}
		let signal = AbortSignal::from_unknown(value).ok()?;
		let abort = token.clone();
		signal.on_abort(move || abort.cancel());
		Some(token)
	})
}

/// Discovered Git repository paths.
#[napi(object)]
pub struct VcsGitRepoInfo {
	pub repo_root:      String,
	pub git_entry_path: String,
	pub git_dir:        String,
	pub common_dir:     String,
	pub head_path:      String,
	pub is_reftable:    bool,
}
/// Git status counts.
#[napi(object)]
pub struct VcsStatusSummary {
	pub staged:    u32,
	pub unstaged:  u32,
	pub untracked: u32,
}
/// Resolved HEAD state.
#[napi(object)]
pub struct VcsHeadState {
	pub kind:     String,
	pub ref_name: Option<String>,
	pub branch:   Option<String>,
	pub commit:   Option<String>,
}
/// Linked worktree metadata.
#[napi(object)]
pub struct VcsLinkedWorktree {
	pub root:         String,
	pub primary_root: String,
}
/// One worktree listing row.
#[napi(object)]
pub struct VcsWorktreeEntry {
	pub path:     String,
	pub head:     Option<String>,
	pub branch:   Option<String>,
	pub detached: bool,
}
/// Worktree creation options.
#[napi(object)]
pub struct VcsWorktreeAddOptions {
	pub detach:       bool,
	pub clone:        bool,
	pub backend:      Option<IsoBackendKind>,
	/// Carry the source checkout's uncommitted changes into the new worktree
	/// (target must be the source `HEAD`).
	pub keep_changes: Option<bool>,
}
/// Worktree creation outcome.
#[napi(object)]
pub struct VcsWorktreeAddResult {
	pub cloned_with: Option<IsoBackendKind>,
	pub clone_error: Option<String>,
}
/// Commit author identity.
#[napi(object)]
pub struct VcsCommitAuthor {
	pub name:  String,
	pub email: String,
	pub date:  Option<String>,
}
/// Commit metadata.
#[napi(object)]
pub struct VcsCommitDetails {
	pub sha:     String,
	pub parents: Vec<String>,
	pub author:  VcsCommitAuthor,
	pub message: String,
}
/// Commit log query options.
#[napi(object)]
#[derive(Default)]
pub struct VcsLogOptions {
	pub rev:   Option<String>,
	pub base:  Option<String>,
	pub path:  Option<String>,
	pub grep:  Option<String>,
	pub limit: Option<u32>,
}
/// Commit log entry.
#[napi(object)]
pub struct VcsLogEntry {
	pub sha:         String,
	pub short_sha:   String,
	pub author_name: String,
	pub date:        String,
	pub subject:     String,
}
/// Per-file line counts.
#[napi(object)]
pub struct VcsNumstatEntry {
	pub path:    String,
	/// `undefined` for binary or skipped files.
	pub added:   Option<u32>,
	/// `undefined` for binary or skipped files.
	pub removed: Option<u32>,
	/// Not counted because its input exceeded `maxInputBytes` with
	/// `skipLargeFiles`.
	pub skipped: bool,
}
/// One blob or symlink of a tree listing.
#[napi(object)]
pub struct VcsTreeEntry {
	pub path: String,
	/// Octal git mode as `git ls-tree` prints it: `100644`, `100755`, or
	/// `120000`.
	pub mode: String,
}
/// Bounded object contents.
#[napi(object)]
pub struct VcsShowResult {
	pub data:      Buffer,
	pub truncated: bool,
}
/// Entry kind inside a git tree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum VcsTreeNodeKind {
	#[napi(value = "blob")]
	Blob,
	#[napi(value = "tree")]
	Tree,
	#[napi(value = "symlink")]
	Symlink,
	#[napi(value = "submodule")]
	Submodule,
}
/// Metadata for a single entry inside a git tree.
#[napi(object)]
pub struct VcsTreeEntryInfo {
	pub kind: VcsTreeNodeKind,
	pub size: f64,
}
/// Immediate child entry of a git tree directory.
#[napi(object)]
pub struct VcsTreeDirEntry {
	pub name: String,
	pub kind: VcsTreeNodeKind,
}
/// One stage (1 base, 2 ours, 3 theirs) of an unmerged index entry.
#[napi(object)]
pub struct VcsUnmergedStage {
	pub id:   String,
	/// Octal git mode (`100644`).
	pub mode: String,
}
/// One path the index holds above stage 0.
#[napi(object)]
pub struct VcsUnmergedEntry {
	pub path:   String,
	/// `content`, `add-add`, `deleted-by-us`, `deleted-by-them`,
	/// `both-deleted`, `added-by-us`, or `added-by-them`.
	pub kind:   String,
	pub stages: Vec<Option<VcsUnmergedStage>>,
}
/// Index-backed view of the operation in progress.
#[napi(object)]
pub struct VcsMergeState {
	/// Operation kind, or `unmerged-index` for conflicts without state files.
	pub operation:      Option<String>,
	pub ours:           Option<String>,
	pub theirs:         Option<String>,
	pub applied:        Option<u32>,
	pub total:          Option<u32>,
	pub entries:        Vec<VcsUnmergedEntry>,
	/// Unresolved paths whose names are not valid UTF-8: never in `entries`,
	/// and not addressable by name; resolve them with git.
	pub non_utf8_paths: u32,
}
/// A stage's content, bounded.
#[napi(object)]
pub struct VcsMergeStageContent {
	pub bytes:     Buffer,
	pub truncated: bool,
	pub binary:    bool,
}
/// One path to resolve.
#[napi(object)]
pub struct VcsResolveRequest {
	pub path:   String,
	/// `ours`, `theirs`, `delete`, or `worktree`.
	pub choice: String,
}
/// Result of one path's resolution.
#[napi(object)]
pub struct VcsResolveOutcome {
	pub path:   String,
	/// `resolved`, `not-unmerged`, or `refused`.
	pub status: String,
	pub reason: Option<String>,
}
/// Result of a resolution batch.
#[napi(object)]
pub struct VcsResolveReport {
	pub outcomes:  Vec<VcsResolveOutcome>,
	pub remaining: u32,
}
/// Conflicts a merge would produce, without running it.
#[napi(object)]
pub struct VcsMergePreview {
	pub clean:   bool,
	pub entries: Vec<VcsUnmergedEntry>,
	pub notes:   Vec<String>,
	/// Tree `git merge-tree` wrote into a deleted quarantine; names the
	/// would-be tree, which is not stored in the repository.
	pub tree:    Option<String>,
}
/// How a rebase preview ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum VcsRebasePreviewOutcome {
	#[napi(value = "clean")]
	Clean,
	#[napi(value = "stop")]
	Stop,
	#[napi(value = "unsupported-merge")]
	UnsupportedMerge,
	#[napi(value = "nothing-to-replay")]
	NothingToReplay,
	#[napi(value = "unborn-head")]
	UnbornHead,
}
/// What replaying HEAD's commits onto a revision would do, without touching
/// the checkout or the repository's object store.
#[napi(object)]
pub struct VcsRebasePreview {
	pub outcome:      VcsRebasePreviewOutcome,
	pub onto:         String,
	pub base:         Option<String>,
	pub total:        u32,
	pub stop_index:   Option<u32>,
	pub stop_commit:  Option<String>,
	pub stop_subject: Option<String>,
	pub entries:      Vec<VcsUnmergedEntry>,
	pub notes:        Vec<String>,
}
/// A staged file that still holds conflict markers.
#[napi(object)]
pub struct VcsMarkerHit {
	pub path:   String,
	pub blocks: u32,
}
/// One same-path change between blobs already stored in the object database.
#[napi(object)]
pub struct VcsBlobChange {
	pub path:     String,
	pub old_id:   Option<String>,
	pub new_id:   Option<String>,
	pub old_mode: Option<String>,
	pub new_mode: Option<String>,
}
/// Worktree content of one repo-relative path, for
/// [`VcsGitRepo::worktree_to_git`].
#[napi(object)]
pub struct VcsWorktreeContent {
	pub path: String,
	pub data: Uint8Array,
}
/// Diff generation options.
#[napi(object)]
#[derive(Default)]
pub struct VcsDiffOptions {
	pub cached:           Option<bool>,
	pub base:             Option<String>,
	pub head:             Option<String>,
	pub files:            Option<Vec<String>>,
	pub context:          Option<u32>,
	pub binary:           Option<bool>,
	/// Fail with an `OutputTooLarge` `VcsError` once the rendered patch exceeds
	/// this many bytes, instead of buffering an arbitrarily large string.
	/// Carried as a double so a budget past 2^32 reaches the renderer intact
	/// (a `u32` field would wrap it); values beyond `usize` saturate.
	pub max_bytes:        Option<f64>,
	/// Pre-render input blob memory guard in bytes on the in-process `gix`
	/// renderer (`rendered_so_far + old_blob + new_blob` when `skipLargeFiles`
	/// is false; per-file `old_blob + new_blob` when `skipLargeFiles` is true).
	/// Ignored on reftable repos, where `git diff` runs in a subprocess and
	/// `maxBytes` caps captured stdout.
	pub max_input_bytes:  Option<f64>,
	/// When `true`, individual files whose input blobs exceed `maxInputBytes`
	/// emit a skip notice instead of failing the diff (in-process `gix`
	/// renderer only).
	pub skip_large_files: Option<bool>,
}
/// Status query options.
#[napi(object)]
#[derive(Default)]
pub struct VcsStatusOptions {
	pub untracked:      Option<String>,
	pub pathspecs:      Option<Vec<String>>,
	pub nul_terminated: Option<bool>,
}
/// Commit creation options.
#[napi(object)]
#[derive(Default)]
pub struct VcsCommitOptions {
	pub author:        Option<VcsCommitAuthor>,
	pub allow_empty:   Option<bool>,
	pub amend:         Option<bool>,
	pub files:         Option<Vec<String>>,
	/// Build the commit from this index file instead of the repository's.
	pub index_path:    Option<String>,
	/// Fail with `HeadMoved` unless HEAD resolves to this revision.
	pub expected_head: Option<String>,
	/// Skip the `pre-commit` and `commit-msg` hooks (`git commit --no-verify`);
	/// with `hookSession`, `prepare-commit-msg` still runs, as under Git.
	pub no_verify:     Option<bool>,
	/// Session identity exported only to the commit hooks. Also makes the
	/// commit behave as `git commit -m` for hooks: `prepare-commit-msg` runs,
	/// hooks get `GIT_EDITOR=:` and the agent markers, the stored message ends
	/// with a newline, and a message left blank by the hooks is refused.
	pub hook_session:  Option<VcsCommitHookSession>,
}

/// The session environment shared with shell tool calls.
#[napi(object)]
pub struct VcsCommitHookSession {
	#[napi(js_name = "PI_SESSION_ID")]
	pub session_id:   String,
	#[napi(js_name = "PI_SESSION_FILE")]
	pub session_file: String,
	#[napi(js_name = "PI_TOOL_CALL_ID")]
	pub tool_call_id: String,
}

/// Published private-index commit and any shared-index entries left staged.
#[napi(object)]
pub struct VcsReconciledCommit {
	/// Published commit's object ID.
	pub sha:         String,
	/// Staged changes left in the shared index or publication warnings.
	pub index_notes: Vec<String>,
}
/// Patch application options.
#[napi(object)]
#[derive(Default)]
pub struct VcsApplyOptions {
	pub cached:     Option<bool>,
	pub index_path: Option<String>,
	pub reverse:    Option<bool>,
	pub three_way:  Option<bool>,
}
/// Restore options.
#[napi(object)]
#[derive(Default)]
pub struct VcsRestoreOptions {
	pub source:   Option<String>,
	pub staged:   Option<bool>,
	pub worktree: Option<bool>,
	pub files:    Option<Vec<String>>,
}
/// Clean options.
#[napi(object)]
#[derive(Default)]
pub struct VcsCleanOptions {
	pub ignored_only:    Option<bool>,
	pub include_ignored: Option<bool>,
	pub paths:           Option<Vec<String>>,
}
/// Push options.
#[napi(object)]
#[derive(Default)]
pub struct VcsPushOptions {
	pub remote:           Option<String>,
	pub refspec:          Option<String>,
	pub force_with_lease: Option<bool>,
}
/// Clone options.
#[napi(object)]
#[derive(Default)]
pub struct VcsCloneOptions {
	pub ref_name:   Option<String>,
	pub sha:        Option<String>,
	pub timeout_ms: Option<u32>,
}
/// Selected hunks or line range for a path.
#[napi(object)]
pub struct VcsHunkSelection {
	pub path:    String,
	pub kind:    String,
	pub indices: Option<Vec<u32>>,
	pub start:   Option<u32>,
	pub end:     Option<u32>,
}
/// Invalid hunk selection.
#[napi(object)]
pub struct VcsHunkSelectionError {
	pub path:    String,
	pub message: String,
}

impl From<core::GitRepoInfo> for VcsGitRepoInfo {
	fn from(v: core::GitRepoInfo) -> Self {
		Self {
			repo_root:      path_string(v.repo_root),
			git_entry_path: path_string(v.git_entry_path),
			git_dir:        path_string(v.git_dir),
			common_dir:     path_string(v.common_dir),
			head_path:      path_string(v.head_path),
			is_reftable:    v.is_reftable,
		}
	}
}
impl From<core::StatusSummary> for VcsStatusSummary {
	fn from(v: core::StatusSummary) -> Self {
		Self { staged: v.staged, unstaged: v.unstaged, untracked: v.untracked }
	}
}
impl From<core::HeadState> for VcsHeadState {
	fn from(v: core::HeadState) -> Self {
		match v {
			core::HeadState::Ref { ref_name, branch, commit } => {
				Self { kind: "ref".into(), ref_name: Some(ref_name), branch, commit }
			},
			core::HeadState::Detached { commit } => {
				Self { kind: "detached".into(), ref_name: None, branch: None, commit }
			},
		}
	}
}
impl From<core::LinkedWorktree> for VcsLinkedWorktree {
	fn from(v: core::LinkedWorktree) -> Self {
		Self { root: path_string(v.root), primary_root: path_string(v.primary_root) }
	}
}
impl From<core::WorktreeEntry> for VcsWorktreeEntry {
	fn from(v: core::WorktreeEntry) -> Self {
		Self {
			path:     path_string(v.path),
			head:     v.head,
			branch:   v.branch,
			detached: v.detached,
		}
	}
}
impl From<core::CommitAuthor> for VcsCommitAuthor {
	fn from(v: core::CommitAuthor) -> Self {
		Self { name: v.name, email: v.email, date: v.date }
	}
}
impl From<VcsCommitAuthor> for core::CommitAuthor {
	fn from(v: VcsCommitAuthor) -> Self {
		Self { name: v.name, email: v.email, date: v.date }
	}
}
impl From<core::CommitDetails> for VcsCommitDetails {
	fn from(v: core::CommitDetails) -> Self {
		Self { sha: v.sha, parents: v.parents, author: v.author.into(), message: v.message }
	}
}
impl From<core::LogEntry> for VcsLogEntry {
	fn from(v: core::LogEntry) -> Self {
		Self {
			sha:         v.sha,
			short_sha:   v.short_sha,
			author_name: v.author_name,
			date:        v.date,
			subject:     v.subject,
		}
	}
}
impl From<VcsLogOptions> for core::LogOptions {
	fn from(v: VcsLogOptions) -> Self {
		Self {
			rev:   v.rev,
			base:  v.base,
			path:  v.path,
			grep:  v.grep,
			limit: v.limit.map_or(30, |n| n as usize),
		}
	}
}
impl From<core::TreeEntry> for VcsTreeEntry {
	fn from(v: core::TreeEntry) -> Self {
		Self { path: v.path, mode: format!("{:06o}", v.mode) }
	}
}
impl From<core::TreeNodeKind> for VcsTreeNodeKind {
	fn from(v: core::TreeNodeKind) -> Self {
		match v {
			core::TreeNodeKind::Blob => Self::Blob,
			core::TreeNodeKind::Tree => Self::Tree,
			core::TreeNodeKind::Symlink => Self::Symlink,
			core::TreeNodeKind::Submodule => Self::Submodule,
		}
	}
}
impl From<core::TreeEntryInfo> for VcsTreeEntryInfo {
	fn from(v: core::TreeEntryInfo) -> Self {
		Self { kind: v.kind.into(), size: v.size as f64 }
	}
}
impl From<core::TreeDirEntry> for VcsTreeDirEntry {
	fn from(v: core::TreeDirEntry) -> Self {
		Self { name: v.name, kind: v.kind.into() }
	}
}
impl From<core::NumstatEntry> for VcsNumstatEntry {
	fn from(v: core::NumstatEntry) -> Self {
		Self { path: v.path, added: v.added, removed: v.removed, skipped: v.skipped }
	}
}
impl From<core::ShowResult> for VcsShowResult {
	fn from(v: core::ShowResult) -> Self {
		Self { data: v.bytes.into(), truncated: v.truncated }
	}
}
impl From<core::UnmergedStage> for VcsUnmergedStage {
	fn from(v: core::UnmergedStage) -> Self {
		Self { id: v.id, mode: v.mode }
	}
}
impl From<core::UnmergedEntry> for VcsUnmergedEntry {
	fn from(v: core::UnmergedEntry) -> Self {
		Self {
			path:   v.path,
			kind:   v.kind.name().to_owned(),
			stages: v
				.stages
				.into_iter()
				.map(|stage| stage.map(Into::into))
				.collect(),
		}
	}
}
impl From<core::MergeState> for VcsMergeState {
	fn from(v: core::MergeState) -> Self {
		Self {
			operation:      v.operation.map(str::to_owned),
			ours:           v.ours,
			theirs:         v.theirs,
			applied:        v.applied.map(|count| count as u32),
			total:          v.total.map(|count| count as u32),
			entries:        v.entries.into_iter().map(Into::into).collect(),
			non_utf8_paths: v.non_utf8_paths as u32,
		}
	}
}
impl From<core::MergeStageContent> for VcsMergeStageContent {
	fn from(v: core::MergeStageContent) -> Self {
		Self { bytes: v.bytes.into(), truncated: v.truncated, binary: v.binary }
	}
}
impl From<core::ResolveOutcome> for VcsResolveOutcome {
	fn from(v: core::ResolveOutcome) -> Self {
		Self { path: v.path, status: v.status.name().to_owned(), reason: v.reason }
	}
}
impl From<core::MergeResolveReport> for VcsResolveReport {
	fn from(v: core::MergeResolveReport) -> Self {
		Self {
			outcomes:  v.outcomes.into_iter().map(Into::into).collect(),
			remaining: v.remaining as u32,
		}
	}
}
impl From<core::MergePreview> for VcsMergePreview {
	fn from(v: core::MergePreview) -> Self {
		Self {
			clean:   v.clean,
			entries: v.entries.into_iter().map(Into::into).collect(),
			notes:   v.notes,
			tree:    v.tree,
		}
	}
}
impl From<core::RebasePreview> for VcsRebasePreview {
	fn from(v: core::RebasePreview) -> Self {
		Self {
			outcome:      match v.outcome {
				core::RebasePreviewOutcome::Clean => VcsRebasePreviewOutcome::Clean,
				core::RebasePreviewOutcome::Stop => VcsRebasePreviewOutcome::Stop,
				core::RebasePreviewOutcome::UnsupportedMerge => VcsRebasePreviewOutcome::UnsupportedMerge,
				core::RebasePreviewOutcome::NothingToReplay => VcsRebasePreviewOutcome::NothingToReplay,
				core::RebasePreviewOutcome::UnbornHead => VcsRebasePreviewOutcome::UnbornHead,
			},
			onto:         v.onto,
			base:         v.base,
			total:        v.total as u32,
			stop_index:   v.stop_index.map(|index| index as u32),
			stop_commit:  v.stop_commit,
			stop_subject: v.stop_subject,
			entries:      v.entries.into_iter().map(Into::into).collect(),
			notes:        v.notes,
		}
	}
}
impl From<core::MarkerHit> for VcsMarkerHit {
	fn from(v: core::MarkerHit) -> Self {
		Self { path: v.path, blocks: v.blocks as u32 }
	}
}
impl From<VcsBlobChange> for core::BlobChange {
	fn from(v: VcsBlobChange) -> Self {
		Self {
			path:     v.path,
			old_id:   v.old_id,
			new_id:   v.new_id,
			old_mode: v.old_mode,
			new_mode: v.new_mode,
		}
	}
}
impl From<VcsDiffOptions> for core::DiffOptions {
	fn from(v: VcsDiffOptions) -> Self {
		Self {
			cached:           v.cached.unwrap_or(false),
			base:             v.base,
			head:             v.head,
			files:            v.files.unwrap_or_default(),
			context:          v.context,
			binary:           v.binary.unwrap_or(false),
			max_bytes:        v.max_bytes.map(|v| v as usize),
			max_input_bytes:  v.max_input_bytes.map(|v| v as usize),
			skip_large_files: v.skip_large_files.unwrap_or(false),
		}
	}
}
impl TryFrom<VcsStatusOptions> for core::StatusOptions {
	type Error = napi::Error;

	fn try_from(v: VcsStatusOptions) -> Result<Self> {
		let untracked = match v.untracked.as_deref().unwrap_or("normal") {
			"no" => core::UntrackedMode::No,
			"normal" => core::UntrackedMode::Normal,
			"all" => core::UntrackedMode::All,
			x => return Err(napi::Error::from_reason(format!("invalid untracked mode: {x}"))),
		};
		Ok(Self {
			untracked,
			pathspecs: v.pathspecs.unwrap_or_default(),
			nul_terminated: v.nul_terminated.unwrap_or(false),
		})
	}
}
impl From<VcsCommitOptions> for core::CommitOptions {
	fn from(v: VcsCommitOptions) -> Self {
		Self {
			author:        v.author.map(Into::into),
			allow_empty:   v.allow_empty.unwrap_or(false),
			amend:         v.amend.unwrap_or(false),
			files:         v.files.unwrap_or_default(),
			index_path:    v.index_path.map(PathBuf::from),
			expected_head: v.expected_head,
			no_verify:     v.no_verify.unwrap_or(false),
			hook_session:  v.hook_session.map(|session| core::CommitHookSession {
				session_id:   session.session_id,
				session_file: session.session_file,
				tool_call_id: session.tool_call_id,
			}),
		}
	}
}
impl From<VcsApplyOptions> for core::ApplyOptions {
	fn from(v: VcsApplyOptions) -> Self {
		Self {
			cached:     v.cached.unwrap_or(false),
			index_path: v.index_path.map(PathBuf::from),
			reverse:    v.reverse.unwrap_or(false),
			three_way:  v.three_way.unwrap_or(false),
		}
	}
}
impl From<VcsRestoreOptions> for core::RestoreOptions {
	fn from(v: VcsRestoreOptions) -> Self {
		Self {
			source:   v.source,
			staged:   v.staged.unwrap_or(false),
			worktree: v.worktree.unwrap_or(false),
			files:    v.files.unwrap_or_default(),
		}
	}
}
impl From<VcsCleanOptions> for core::CleanOptions {
	fn from(v: VcsCleanOptions) -> Self {
		Self {
			ignored_only:    v.ignored_only.unwrap_or(false),
			include_ignored: v.include_ignored.unwrap_or(false),
			paths:           v.paths.unwrap_or_default(),
		}
	}
}
impl From<VcsPushOptions> for core::PushOptions {
	fn from(v: VcsPushOptions) -> Self {
		Self {
			remote:           v.remote,
			refspec:          v.refspec,
			force_with_lease: v.force_with_lease.unwrap_or(false),
		}
	}
}
impl From<VcsCloneOptions> for core::CloneOptions {
	fn from(v: VcsCloneOptions) -> Self {
		Self {
			ref_name: v.ref_name,
			sha:      v.sha,
			timeout:  v.timeout_ms.map(|v| Duration::from_millis(u64::from(v))),
		}
	}
}
impl TryFrom<VcsHunkSelection> for core::HunkSelection {
	type Error = napi::Error;

	fn try_from(v: VcsHunkSelection) -> Result<Self> {
		let hunks = match v.kind.as_str() {
			"all" => core::HunkSpec::All,
			"indices" => core::HunkSpec::Indices(v.indices.unwrap_or_default()),
			"lines" => core::HunkSpec::Lines {
				start: v
					.start
					.ok_or_else(|| napi::Error::from_reason("lines selection requires start"))?,
				end:   v
					.end
					.ok_or_else(|| napi::Error::from_reason("lines selection requires end"))?,
			},
			x => return Err(napi::Error::from_reason(format!("invalid hunk selection kind: {x}"))),
		};
		Ok(Self { path: v.path, hunks })
	}
}

/// Convert a panic escaping a VCS operation into a typed [`omp_vcs::Error`].
///
/// gitoxide `.expect(...)`s on fallible OS work in places — e.g. worker-thread
/// spawn inside its parallel status walk fails under memory pressure (Windows
/// `ERROR_COMMITMENT_LIMIT`, os error 1455) and the panic resumes on the
/// joining thread. The task-level guard in [`task`] keeps the process alive
/// either way, but its rejection bypasses [`rich_error`]; catching here
/// preserves the structured `VcsError` contract (name/code/stderr) for every
/// failure mode.
fn catch_panic<T>(tag: &'static str, f: impl FnOnce() -> omp_vcs::Result<T>) -> omp_vcs::Result<T> {
	// AssertUnwindSafe: the captured repo handles are read-mostly caches; an
	// abandoned operation cannot leave them logically corrupt.
	match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
		Ok(result) => result,
		Err(payload) => {
			// Extract the message BEFORE disposal: disposal is the one
			// remaining step that can panic again.
			let message = crate::crash_handler::panic_payload(&*payload);
			task::dispose_panic_payload(payload);
			Err(omp_vcs::Error::backend(tag, format!("native panic: {message}")))
		},
	}
}

fn blocking<T: Send + 'static + ToNapiValue + TypeName>(
	tag: &'static str,
	repo: Arc<omp_vcs::git::GitRepo>,
	signal: Option<Unknown>,
	f: impl FnOnce(&omp_vcs::git::GitRepo) -> omp_vcs::Result<T> + Send + 'static,
) -> Promise<T> {
	let ct = task::CancelToken::new(None, signal);
	task::blocking_mapped(tag, ct, rich_error, canceled_error, move |ct| {
		if ct.heartbeat().is_err() {
			return Err(omp_vcs::Error::Canceled);
		}
		catch_panic(tag, || f(&repo))
	})
}
fn repo_blocking<T: Send + 'static + ToNapiValue + TypeName>(
	tag: &'static str,
	repo: omp_vcs::Repo,
	signal: Option<Unknown>,
	f: impl FnOnce(&omp_vcs::Repo) -> omp_vcs::Result<T> + Send + 'static,
) -> Promise<T> {
	let ct = task::CancelToken::new(None, signal);
	task::blocking_mapped(tag, ct, rich_error, canceled_error, move |ct| {
		if ct.heartbeat().is_err() {
			return Err(omp_vcs::Error::Canceled);
		}
		catch_panic(tag, || f(&repo))
	})
}

/// Backend-agnostic repository handle for portable VCS reads.
#[napi]
pub struct VcsRepo {
	inner: omp_vcs::Repo,
}

/// Discover the repository owning a directory.
#[napi]
pub fn vcs_discover(env: Env, dir: String) -> Result<Option<VcsRepo>> {
	omp_vcs::detect(Path::new(&dir))
		.map(|repo| repo.map(|inner| VcsRepo { inner }))
		.map_err(|err| rich_error(env, err))
}

/// Discover the repository presenting a directory: equal-root jj+git ties
/// prefer Jujutsu. Git-safe automation must keep using [`vcs_discover`].
#[napi]
pub fn vcs_discover_for_display(env: Env, dir: String) -> Result<Option<VcsRepo>> {
	omp_vcs::detect_for_display(Path::new(&dir))
		.map(|repo| repo.map(|inner| VcsRepo { inner }))
		.map_err(|err| rich_error(env, err))
}

#[napi]
impl VcsRepo {
	/// Backend kind (`"git"` or `"jj"`).
	#[napi]
	pub fn kind(&self) -> String {
		match self.inner.kind() {
			core::VcsKind::Git => "git",
			core::VcsKind::Jj => "jj",
		}
		.to_owned()
	}

	/// Checkout or workspace root.
	#[napi]
	pub fn root(&self) -> String {
		path_string(self.inner.root())
	}

	/// Primary checkout or default workspace root.
	#[napi]
	pub fn primary_root(&self) -> String {
		path_string(self.inner.primary_root())
	}

	/// Worktree-relative prefix of a directory.
	#[napi]
	pub fn prefix_of(&self, dir: String) -> Option<String> {
		self.inner.prefix_of(Path::new(&dir))
	}

	/// Filesystem target to watch for repository-head changes.
	#[napi]
	pub fn watch_target(&self) -> String {
		path_string(self.inner.watch_target())
	}

	/// Whether this backend implements a portable feature.
	#[napi]
	pub fn supports(&self, env: Env, feature: String) -> Result<bool> {
		let parsed = omp_vcs::Feature::parse(&feature).ok_or_else(|| {
			rich_error(
				env,
				omp_vcs::Error::backend(
					"vcs supports",
					format!("unknown feature `{feature}`; valid: stagedDiff, revDiff"),
				),
			)
		})?;
		Ok(self.inner.supports(parsed))
	}

	/// Git-specific handle when this repository is backed by Git.
	#[napi]
	pub fn as_git(&self) -> Option<VcsGitRepo> {
		self
			.inner
			.as_git()
			.map(|inner| VcsGitRepo { inner: inner.clone() })
	}

	/// Jujutsu-specific handle when this repository is backed by Jujutsu.
	#[napi]
	pub fn as_jj(&self) -> Option<VcsJjWorkspace> {
		self
			.inner
			.as_jj()
			.map(|inner| VcsJjWorkspace { inner: inner.clone() })
	}

	/// Human label for the working copy.
	#[napi]
	pub fn label(&self, signal: Option<Unknown>) -> Promise<Option<String>> {
		repo_blocking("vcs.label", self.inner.clone(), signal, |repo| repo.label())
	}

	/// Working-copy commit id.
	#[napi]
	pub fn head_id(&self, signal: Option<Unknown>) -> Promise<Option<String>> {
		repo_blocking("vcs.headId", self.inner.clone(), signal, |repo| repo.head_id())
	}

	/// Status counts.
	#[napi]
	pub fn status_summary(&self, signal: Option<Unknown>) -> Promise<VcsStatusSummary> {
		repo_blocking("vcs.statusSummary", self.inner.clone(), signal, |repo| {
			repo.status_summary().map(Into::into)
		})
	}

	/// Porcelain status.
	#[napi]
	pub fn status_porcelain(
		&self,
		options: VcsStatusOptions,
		signal: Option<Unknown>,
	) -> Promise<String> {
		let options = core::StatusOptions::try_from(options);
		repo_blocking("vcs.statusPorcelain", self.inner.clone(), signal, move |repo| {
			repo.status_porcelain(&options.map_err(|error| omp_vcs::Error::Backend {
				context: "vcs status options",
				message: error.to_string(),
			})?)
		})
	}

	/// Render a patch.
	#[napi]
	pub fn diff_text(&self, options: VcsDiffOptions, signal: Option<Unknown>) -> Promise<String> {
		let options = options.into();
		repo_blocking("vcs.diffText", self.inner.clone(), signal, move |repo| {
			repo.diff_text(&options)
		})
	}

	/// Changed paths.
	#[napi]
	pub fn changed_files(
		&self,
		options: VcsDiffOptions,
		signal: Option<Unknown>,
	) -> Promise<Vec<String>> {
		let options = options.into();
		repo_blocking("vcs.changedFiles", self.inner.clone(), signal, move |repo| {
			repo.changed_files(&options)
		})
	}

	/// Per-file line counts.
	#[napi]
	pub fn numstat(
		&self,
		options: VcsDiffOptions,
		signal: Option<Unknown>,
	) -> Promise<Vec<VcsNumstatEntry>> {
		let options = options.into();
		repo_blocking("vcs.numstat", self.inner.clone(), signal, move |repo| {
			repo
				.numstat(&options)
				.map(|entries| entries.into_iter().map(Into::into).collect())
		})
	}

	/// Every working-copy change since the last commit.
	#[napi]
	pub fn uncommitted_diff(&self, files: Vec<String>, signal: Option<Unknown>) -> Promise<String> {
		repo_blocking("vcs.uncommittedDiff", self.inner.clone(), signal, move |repo| {
			repo.uncommitted_diff(&files)
		})
	}

	/// Recent subjects.
	#[napi]
	pub fn log_subjects(&self, count: u32, signal: Option<Unknown>) -> Promise<Vec<String>> {
		repo_blocking("vcs.logSubjects", self.inner.clone(), signal, move |repo| {
			repo.log_subjects(count as usize)
		})
	}

	/// Recent one-line commits.
	#[napi]
	pub fn log_onelines(&self, count: u32, signal: Option<Unknown>) -> Promise<Vec<String>> {
		repo_blocking("vcs.logOnelines", self.inner.clone(), signal, move |repo| {
			repo.log_onelines(count as usize)
		})
	}

	/// Commit details.
	#[napi]
	pub fn commit_details(&self, rev: String, signal: Option<Unknown>) -> Promise<VcsCommitDetails> {
		repo_blocking("vcs.commitDetails", self.inner.clone(), signal, move |repo| {
			repo.commit_details(&rev).map(Into::into)
		})
	}

	/// List tracked or untracked paths.
	#[napi]
	pub fn ls_files(
		&self,
		others: bool,
		exclude_standard: bool,
		signal: Option<Unknown>,
	) -> Promise<Vec<String>> {
		repo_blocking("vcs.lsFiles", self.inner.clone(), signal, move |repo| {
			repo.ls_files(others, exclude_standard)
		})
	}
}

/// In-process Git repository handle.
#[napi]
pub struct VcsGitRepo {
	inner: Arc<omp_vcs::git::GitRepo>,
}

/// Git discovery options.
#[napi(object)]
pub struct VcsGitDiscoverOptions {
	/// Stop at a git directory (a bare repository, or a `.git` directory) the
	/// walk reaches, as git does, instead of climbing to an enclosing checkout.
	/// The repository found that way has no work tree: use it only for
	/// operations that need none, such as `worktreeAdd`.
	pub git_dirs: Option<bool>,
}

/// Discover the Git checkout containing a directory.
#[napi]
pub fn vcs_git_discover(
	env: Env,
	dir: String,
	options: Option<VcsGitDiscoverOptions>,
) -> Result<Option<VcsGitRepo>> {
	let dir = Path::new(&dir);
	let discovered = if options.and_then(|options| options.git_dirs) == Some(true) {
		omp_vcs::git::GitRepo::discover_with_git_dirs(dir)
	} else {
		omp_vcs::git::GitRepo::discover(dir)
	};
	discovered
		.map(|v| v.map(|inner| VcsGitRepo { inner: Arc::new(inner) }))
		.map_err(|err| rich_error(env, err))
}
/// Discover Git metadata without opening the repository.
#[napi]
pub fn vcs_git_repo_info(env: Env, dir: String) -> Result<Option<VcsGitRepoInfo>> {
	omp_vcs::git::discover_info(Path::new(&dir))
		.map(|v| v.map(Into::into))
		.map_err(|err| rich_error(env, err))
}

#[napi]
impl VcsGitRepo {
	/// Repository metadata.
	#[napi]
	pub fn info(&self) -> VcsGitRepoInfo {
		self.inner.info().clone().into()
	}

	/// Primary checkout root.
	#[napi]
	pub fn primary_root(&self) -> String {
		path_string(self.inner.primary_root())
	}

	/// Linked-worktree metadata.
	#[napi]
	pub fn linked_worktree(&self) -> Option<VcsLinkedWorktree> {
		self.inner.linked_worktree().map(Into::into)
	}

	/// Resolve HEAD synchronously.
	#[napi]
	pub fn head_sync(&self, env: Env) -> Result<VcsHeadState> {
		self
			.inner
			.head()
			.map(Into::into)
			.map_err(|err| rich_error(env, err))
	}

	/// Worktree-relative prefix of a directory.
	#[napi]
	pub fn prefix_of(&self, dir: String) -> Option<String> {
		self.inner.prefix_of(Path::new(&dir))
	}

	/// Resolve HEAD.
	#[napi]
	pub fn head(&self, signal: Option<Unknown>) -> Promise<VcsHeadState> {
		blocking("vcs.head", self.inner.clone(), signal, |r| r.head().map(Into::into))
	}

	/// Resolve HEAD SHA.
	#[napi]
	pub fn head_sha(&self, signal: Option<Unknown>) -> Promise<Option<String>> {
		blocking("vcs.headSha", self.inner.clone(), signal, |r| r.head_sha())
	}

	/// Current branch.
	#[napi]
	pub fn current_branch(&self, signal: Option<Unknown>) -> Promise<Option<String>> {
		blocking("vcs.currentBranch", self.inner.clone(), signal, |r| r.current_branch())
	}

	/// Default remote branch.
	#[napi]
	pub fn default_branch(&self, signal: Option<Unknown>) -> Promise<Option<String>> {
		blocking("vcs.defaultBranch", self.inner.clone(), signal, |r| r.default_branch())
	}

	/// Resolve a revision.
	#[napi]
	pub fn resolve_ref(&self, name: String, signal: Option<Unknown>) -> Promise<Option<String>> {
		blocking("vcs.resolveRef", self.inner.clone(), signal, move |r| r.resolve_ref(&name))
	}

	/// Test revision existence.
	#[napi]
	pub fn ref_exists(&self, name: String, signal: Option<Unknown>) -> Promise<bool> {
		blocking("vcs.refExists", self.inner.clone(), signal, move |r| r.ref_exists(&name))
	}

	/// Tags pointing at a revision.
	#[napi]
	pub fn tags_at(&self, rev: String, signal: Option<Unknown>) -> Promise<Vec<String>> {
		blocking("vcs.tagsAt", self.inner.clone(), signal, move |r| r.tags_at(&rev))
	}

	/// List branches.
	#[napi]
	pub fn list_branches(&self, all: bool, signal: Option<Unknown>) -> Promise<Vec<String>> {
		blocking("vcs.listBranches", self.inner.clone(), signal, move |r| r.list_branches(all))
	}

	/// Whether default porcelain status reports a staged, unstaged, or untracked
	/// change.
	#[napi]
	pub fn is_dirty(&self, signal: Option<Unknown>) -> Promise<bool> {
		blocking("vcs.isDirty", self.inner.clone(), signal, |repo| repo.is_dirty())
	}

	/// Operation underway, including unresolved index conflicts without state
	/// files.
	#[napi(ts_return_type = "Promise<\"merge\" | \"cherry-pick\" | \"revert\" | \"rebase\" | \
	                         \"am\" | \"unmerged-index\" | null>")]
	pub fn operation_kind(&self, signal: Option<Unknown>) -> Promise<Option<String>> {
		blocking("vcs.operationKind", self.inner.clone(), signal, |repo| {
			repo.operation_kind().map(|kind| kind.map(str::to_owned))
		})
	}

	/// Porcelain status.
	#[napi]
	pub fn status_porcelain(
		&self,
		options: VcsStatusOptions,
		signal: Option<Unknown>,
	) -> Promise<String> {
		let options = core::StatusOptions::try_from(options);
		blocking("vcs.statusPorcelain", self.inner.clone(), signal, move |r| {
			r.status_porcelain(&options.map_err(|error| omp_vcs::Error::Backend {
				context: "git status options",
				message: error.to_string(),
			})?)
		})
	}

	/// Status counts.
	#[napi]
	pub fn status_summary(&self, signal: Option<Unknown>) -> Promise<VcsStatusSummary> {
		blocking("vcs.statusSummary", self.inner.clone(), signal, |r| {
			r.status_summary().map(Into::into)
		})
	}

	/// Read config.
	#[napi]
	pub fn config_get(&self, key: String, signal: Option<Unknown>) -> Promise<Option<String>> {
		blocking("vcs.configGet", self.inner.clone(), signal, move |r| r.config_get(&key))
	}

	/// Set config.
	#[napi]
	pub fn config_set(&self, key: String, value: String, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.configSet", self.inner.clone(), signal, move |r| r.config_set(&key, &value))
	}

	/// List remotes.
	#[napi]
	pub fn remote_list(&self, signal: Option<Unknown>) -> Promise<Vec<String>> {
		blocking("vcs.remoteList", self.inner.clone(), signal, |r| r.remote_list())
	}

	/// Remote URL.
	#[napi]
	pub fn remote_url(&self, name: String, signal: Option<Unknown>) -> Promise<Option<String>> {
		blocking("vcs.remoteUrl", self.inner.clone(), signal, move |r| r.remote_url(&name))
	}

	/// Add remote.
	#[napi]
	pub fn remote_add(&self, name: String, url: String, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.remoteAdd", self.inner.clone(), signal, move |r| r.remote_add(&name, &url))
	}

	/// List worktrees.
	#[napi]
	pub fn worktrees(&self, signal: Option<Unknown>) -> Promise<Vec<VcsWorktreeEntry>> {
		blocking("vcs.worktrees", self.inner.clone(), signal, |r| {
			r.worktrees()
				.map(|v| v.into_iter().map(Into::into).collect())
		})
	}

	/// Add worktree.
	#[napi]
	pub fn worktree_add(
		&self,
		path: String,
		ref_name: String,
		options: VcsWorktreeAddOptions,
		signal: Option<Unknown>,
	) -> Promise<VcsWorktreeAddResult> {
		blocking("vcs.worktreeAdd", self.inner.clone(), signal, move |r| {
			let clone = if !options.clone {
				core::WorktreeClone::Off
			} else if let Some(kind) = options.backend {
				core::WorktreeClone::Prefer(from_napi_kind(kind))
			} else {
				core::WorktreeClone::Auto
			};
			r.worktree_add(Path::new(&path), &ref_name, core::WorktreeAddOptions {
				detach: options.detach,
				clone,
				keep_changes: options.keep_changes.unwrap_or(false),
			})
			.map(|result| VcsWorktreeAddResult {
				cloned_with: result.cloned_with.map(to_napi_kind),
				clone_error: result.clone_error,
			})
		})
	}

	/// Remove worktree.
	#[napi]
	pub fn worktree_remove(
		&self,
		path: String,
		force: bool,
		signal: Option<Unknown>,
	) -> Promise<bool> {
		blocking("vcs.worktreeRemove", self.inner.clone(), signal, move |r| {
			r.worktree_remove(Path::new(&path), force)
		})
	}

	/// Prune worktrees.
	#[napi]
	pub fn worktree_prune(&self, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.worktreePrune", self.inner.clone(), signal, |r| r.worktree_prune())
	}

	/// Recent subjects.
	#[napi]
	pub fn log_subjects(&self, count: u32, signal: Option<Unknown>) -> Promise<Vec<String>> {
		blocking("vcs.logSubjects", self.inner.clone(), signal, move |r| {
			r.log_subjects(count as usize)
		})
	}

	/// Recent one-line commits.
	#[napi]
	pub fn log_onelines(&self, count: u32, signal: Option<Unknown>) -> Promise<Vec<String>> {
		blocking("vcs.logOnelines", self.inner.clone(), signal, move |r| {
			r.log_onelines(count as usize)
		})
	}

	/// Structured commit log with optional range, path, and grep filters.
	#[napi]
	pub fn log_commits(
		&self,
		options: VcsLogOptions,
		signal: Option<Unknown>,
	) -> Promise<Vec<VcsLogEntry>> {
		const TAG: &str = "vcs.logCommits";
		let options = options.into();
		// Same deadline the reftable CLI fallback applies to `git log`.
		let timeout_ms = u32::try_from(omp_vcs::git::COMMAND_TIMEOUT.as_millis()).unwrap_or(u32::MAX);
		let repo = self.inner.clone();
		let ct = task::CancelToken::new(Some(timeout_ms), signal);
		task::blocking_mapped(TAG, ct, rich_error, canceled_error, move |ct| {
			if ct.heartbeat().is_err() {
				return Err(omp_vcs::Error::Canceled);
			}
			let stop = ct.cancellation();
			catch_panic(TAG, || repo.log_commits(&options, stop.token()))
				.map(|v| v.into_iter().map(Into::into).collect())
		})
	}

	/// Commits in a range.
	#[napi]
	pub fn rev_list_range(
		&self,
		base: String,
		head: String,
		signal: Option<Unknown>,
	) -> Promise<Vec<String>> {
		blocking("vcs.revListRange", self.inner.clone(), signal, move |r| {
			r.rev_list_range(&base, &head)
		})
	}

	/// Best common ancestor of two revisions.
	#[napi]
	pub fn merge_base(
		&self,
		a: String,
		b: String,
		signal: Option<Unknown>,
	) -> Promise<Option<String>> {
		blocking("vcs.mergeBase", self.inner.clone(), signal, move |r| r.merge_base(&a, &b))
	}

	/// Commits touching a file.
	#[napi]
	pub fn rev_list_touching(
		&self,
		rev: String,
		file: String,
		limit: u32,
		signal: Option<Unknown>,
	) -> Promise<Vec<String>> {
		blocking("vcs.revListTouching", self.inner.clone(), signal, move |r| {
			r.rev_list_touching(&rev, &file, limit as usize)
		})
	}

	/// Commit details.
	#[napi]
	pub fn commit_details(&self, rev: String, signal: Option<Unknown>) -> Promise<VcsCommitDetails> {
		blocking("vcs.commitDetails", self.inner.clone(), signal, move |r| {
			r.commit_details(&rev).map(Into::into)
		})
	}

	/// List index or untracked paths.
	#[napi]
	pub fn ls_files(
		&self,
		others: bool,
		exclude_standard: bool,
		signal: Option<Unknown>,
	) -> Promise<Vec<String>> {
		blocking("vcs.lsFiles", self.inner.clone(), signal, move |r| {
			r.ls_files(others, exclude_standard)
		})
	}

	/// List a tree's blobs and symlinks recursively with their modes.
	#[napi]
	pub fn ls_tree(
		&self,
		rev: String,
		paths: Vec<String>,
		signal: Option<Unknown>,
	) -> Promise<Vec<VcsTreeEntry>> {
		blocking("vcs.lsTree", self.inner.clone(), signal, move |r| {
			r.ls_tree(&rev, &paths)
				.map(|v| v.into_iter().map(Into::into).collect())
		})
	}

	/// List submodule paths.
	#[napi]
	pub fn submodule_paths(&self, signal: Option<Unknown>) -> Promise<Vec<String>> {
		blocking("vcs.submodulePaths", self.inner.clone(), signal, |r| r.submodule_paths())
	}

	/// Read blob bytes.
	#[napi]
	pub fn show_blob(
		&self,
		spec: String,
		max_bytes: Option<u32>,
		signal: Option<Unknown>,
	) -> Promise<VcsShowResult> {
		blocking("vcs.showBlob", self.inner.clone(), signal, move |r| {
			r.show_blob(&spec, max_bytes.map(|v| v as usize))
				.map(Into::into)
		})
	}

	/// Inspect a single entry in the tree at `rev` without reading blob bytes.
	#[napi]
	pub fn tree_entry_info(
		&self,
		rev: String,
		path: String,
		signal: Option<Unknown>,
	) -> Promise<Option<VcsTreeEntryInfo>> {
		blocking("vcs.treeEntryInfo", self.inner.clone(), signal, move |r| {
			Ok(r.tree_entry_info(&rev, &path)?.map(Into::into))
		})
	}

	/// List immediate children of a directory inside the tree at `rev`, sorted
	/// by name.
	#[napi]
	pub fn read_tree_dir(
		&self,
		rev: String,
		dir_path: String,
		signal: Option<Unknown>,
	) -> Promise<Vec<VcsTreeDirEntry>> {
		blocking("vcs.readTreeDir", self.inner.clone(), signal, move |r| {
			r.read_tree_dir(&rev, &dir_path)
				.map(|v| v.into_iter().map(Into::into).collect())
		})
	}

	/// Read a blob or symlink target inside the tree at `rev`, optionally capped
	/// at `maxBytes`.
	#[napi]
	pub fn read_tree_blob(
		&self,
		rev: String,
		path: String,
		max_bytes: Option<f64>,
		signal: Option<Unknown>,
	) -> Promise<VcsShowResult> {
		blocking("vcs.readTreeBlob", self.inner.clone(), signal, move |r| {
			r.read_tree_blob(&rev, &path, max_bytes.map(|v| v as usize))
				.map(Into::into)
		})
	}

	/// Write bytes as a blob and return its full object id.
	#[napi]
	pub fn write_blob(&self, data: Uint8Array, signal: Option<Unknown>) -> Promise<String> {
		// Copied on this thread: the worker must not read the caller's buffer.
		let data = data.to_vec();
		blocking("vcs.writeBlob", self.inner.clone(), signal, move |r| r.write_blob(&data))
	}

	/// Convert worktree content to the blob `git add` would store per path
	/// (EOL/`text` attributes, `core.autocrlf`, `ident`, clean filters such as
	/// Git LFS), in input order.
	#[napi]
	pub fn worktree_to_git(
		&self,
		entries: Vec<VcsWorktreeContent>,
		signal: Option<Unknown>,
	) -> Promise<Vec<Buffer>> {
		let entries: Vec<(String, Vec<u8>)> = entries
			.into_iter()
			.map(|entry| (entry.path, entry.data.to_vec()))
			.collect();
		blocking("vcs.worktreeToGit", self.inner.clone(), signal, move |r| {
			r.worktree_to_git(entries)
				.map(|blobs| blobs.into_iter().map(Buffer::from).collect())
		})
	}

	/// Read commit and patch bytes.
	#[napi]
	pub fn show_commit(
		&self,
		rev: String,
		max_bytes: Option<u32>,
		signal: Option<Unknown>,
	) -> Promise<VcsShowResult> {
		blocking("vcs.showCommit", self.inner.clone(), signal, move |r| {
			r.show_commit(&rev, max_bytes.map(|v| v as usize))
				.map(Into::into)
		})
	}

	/// Local LFS media directory.
	#[napi]
	pub fn lfs_media_dir(&self, signal: Option<Unknown>) -> Promise<Option<String>> {
		blocking("vcs.lfsMediaDir", self.inner.clone(), signal, |r| {
			r.lfs_media_dir().map(|v| v.map(path_string))
		})
	}

	/// Render a patch.
	#[napi]
	pub fn diff_text(&self, options: VcsDiffOptions, signal: Option<Unknown>) -> Promise<String> {
		let options = options.into();
		blocking("vcs.diffText", self.inner.clone(), signal, move |r| r.diff_text(&options))
	}

	/// Render a no-index patch between two filesystem paths.
	#[napi]
	pub fn diff_no_index(
		&self,
		left: String,
		right: String,
		binary: bool,
		signal: Option<Unknown>,
	) -> Promise<String> {
		blocking("vcs.diffNoIndex", self.inner.clone(), signal, move |repo| {
			repo.diff_no_index(Path::new(&left), Path::new(&right), binary)
		})
	}

	/// Render a same-path patch between blobs already stored in the object
	/// database.
	#[napi]
	pub fn diff_blobs(
		&self,
		change: VcsBlobChange,
		binary: bool,
		signal: Option<Unknown>,
	) -> Promise<String> {
		let change = change.into();
		blocking("vcs.diffBlobs", self.inner.clone(), signal, move |repo| {
			repo.diff_blobs(&change, binary)
		})
	}

	/// Changed paths.
	#[napi]
	pub fn changed_files(
		&self,
		options: VcsDiffOptions,
		signal: Option<Unknown>,
	) -> Promise<Vec<String>> {
		let options = options.into();
		blocking("vcs.changedFiles", self.inner.clone(), signal, move |r| r.changed_files(&options))
	}

	/// Per-file line counts.
	#[napi]
	pub fn numstat(
		&self,
		options: VcsDiffOptions,
		signal: Option<Unknown>,
	) -> Promise<Vec<VcsNumstatEntry>> {
		let options = options.into();
		blocking("vcs.numstat", self.inner.clone(), signal, move |r| {
			r.numstat(&options)
				.map(|v| v.into_iter().map(Into::into).collect())
		})
	}

	/// Test for a diff.
	#[napi]
	pub fn has_diff(&self, options: VcsDiffOptions, signal: Option<Unknown>) -> Promise<bool> {
		let options = options.into();
		blocking("vcs.hasDiff", self.inner.clone(), signal, move |r| r.has_diff(&options))
	}

	/// Diff two trees.
	#[napi]
	pub fn diff_tree(
		&self,
		base: String,
		head: String,
		binary: bool,
		signal: Option<Unknown>,
	) -> Promise<String> {
		blocking("vcs.diffTree", self.inner.clone(), signal, move |r| {
			r.diff_tree(&base, &head, binary)
		})
	}

	/// Stage paths.
	#[napi]
	pub fn stage_files(&self, files: Vec<String>, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.stageFiles", self.inner.clone(), signal, move |r| r.stage_files(&files))
	}

	/// Unstage paths.
	#[napi]
	pub fn unstage(&self, files: Vec<String>, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.unstage", self.inner.clone(), signal, move |r| r.unstage(&files))
	}

	/// Stage selected hunks.
	#[napi]
	pub fn stage_hunks(
		&self,
		selections: Vec<VcsHunkSelection>,
		raw_diff: Option<String>,
		signal: Option<Unknown>,
	) -> Promise<()> {
		let selections: Result<Vec<_>> = selections.into_iter().map(TryInto::try_into).collect();
		blocking("vcs.stageHunks", self.inner.clone(), signal, move |r| {
			r.stage_hunks(
				&selections.map_err(|error| omp_vcs::Error::Backend {
					context: "git hunk selection",
					message: error.to_string(),
				})?,
				raw_diff.as_deref(),
			)
		})
	}

	/// Create commit.
	#[napi]
	pub fn commit_create(
		&self,
		message: String,
		options: VcsCommitOptions,
		signal: Option<Unknown>,
	) -> Promise<String> {
		let options = options.into();
		blocking("vcs.commitCreate", self.inner.clone(), signal, move |r| {
			r.commit_create(&message, &options)
		})
	}

	/// Publish a private-index commit after preparing the shared index.
	#[napi]
	pub fn commit_reconciled(
		&self,
		message: String,
		options: VcsCommitOptions,
		selection: String,
		signal: Option<Unknown>,
	) -> Promise<VcsReconciledCommit> {
		let options = options.into();
		blocking("vcs.commitReconciled", self.inner.clone(), signal, move |r| {
			let (sha, index_notes) = r.commit_reconciled(&message, &options, &selection)?;
			Ok(VcsReconciledCommit { sha, index_notes })
		})
	}

	/// Write a commit object for `tree` on `parents` without moving any ref or
	/// touching the index/worktree (`git commit-tree`).
	#[napi]
	pub fn commit_tree(
		&self,
		tree: String,
		parents: Vec<String>,
		message: String,
		author: Option<VcsCommitAuthor>,
		signal: Option<Unknown>,
	) -> Promise<String> {
		let author: Option<core::CommitAuthor> = author.map(Into::into);
		blocking("vcs.commitTree", self.inner.clone(), signal, move |r| {
			r.commit_tree(&tree, &parents, &message, author.as_ref())
		})
	}

	/// Checkout revision.
	#[napi]
	pub fn checkout(&self, rev: String, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.checkout", self.inner.clone(), signal, move |r| r.checkout(&rev))
	}

	/// Create branch.
	#[napi]
	pub fn create_branch(
		&self,
		name: String,
		start: String,
		force: bool,
		signal: Option<Unknown>,
	) -> Promise<()> {
		blocking("vcs.createBranch", self.inner.clone(), signal, move |r| {
			r.create_branch(&name, &start, force)
		})
	}

	/// Delete branch.
	#[napi]
	pub fn delete_branch(
		&self,
		name: String,
		force: bool,
		signal: Option<Unknown>,
	) -> Promise<bool> {
		blocking("vcs.deleteBranch", self.inner.clone(), signal, move |r| {
			r.delete_branch(&name, force)
		})
	}

	/// Create and checkout branch.
	#[napi]
	pub fn checkout_new_branch(&self, name: String, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.checkoutNewBranch", self.inner.clone(), signal, move |r| {
			r.checkout_new_branch(&name)
		})
	}

	/// Restore paths.
	#[napi]
	pub fn restore(&self, options: VcsRestoreOptions, signal: Option<Unknown>) -> Promise<()> {
		let options = options.into();
		blocking("vcs.restore", self.inner.clone(), signal, move |r| r.restore(&options))
	}

	/// Reset repository state.
	#[napi]
	pub fn reset(
		&self,
		mode: String,
		target: Option<String>,
		signal: Option<Unknown>,
	) -> Promise<()> {
		let mode = match mode.as_str() {
			"soft" => Ok(core::ResetMode::Soft),
			"mixed" => Ok(core::ResetMode::Mixed),
			"hard" => Ok(core::ResetMode::Hard),
			x => Err(napi::Error::from_reason(format!("invalid reset mode: {x}"))),
		};
		blocking("vcs.reset", self.inner.clone(), signal, move |r| {
			r.reset(
				mode.map_err(|error| omp_vcs::Error::Backend {
					context: "git reset mode",
					message: error.to_string(),
				})?,
				target.as_deref(),
			)
		})
	}

	/// Clean untracked paths.
	#[napi]
	pub fn clean(&self, options: VcsCleanOptions, signal: Option<Unknown>) -> Promise<()> {
		let options = options.into();
		blocking("vcs.clean", self.inner.clone(), signal, move |r| r.clean(&options))
	}

	/// Read tree into index.
	#[napi]
	pub fn read_tree(
		&self,
		treeish: String,
		index_path: Option<String>,
		signal: Option<Unknown>,
	) -> Promise<()> {
		blocking("vcs.readTree", self.inner.clone(), signal, move |r| {
			r.read_tree(&treeish, index_path.as_deref().map(Path::new))
		})
	}

	/// Read a tree into a private index while preserving sparse-checkout
	/// exclusions.
	#[napi]
	pub fn read_tree_keeping_sparse(
		&self,
		treeish: String,
		index_path: String,
		signal: Option<Unknown>,
	) -> Promise<()> {
		blocking("vcs.readTreeKeepingSparse", self.inner.clone(), signal, move |r| {
			r.read_tree_keeping_sparse(&treeish, Path::new(&index_path))
		})
	}

	/// Write index tree.
	#[napi]
	pub fn write_tree(
		&self,
		index_path: Option<String>,
		signal: Option<Unknown>,
	) -> Promise<String> {
		blocking("vcs.writeTree", self.inner.clone(), signal, move |r| {
			r.write_tree(index_path.as_deref().map(Path::new))
		})
	}

	/// Apply patch.
	#[napi]
	pub fn apply_patch(
		&self,
		patch: String,
		options: VcsApplyOptions,
		signal: Option<Unknown>,
	) -> Promise<()> {
		let options = options.into();
		blocking("vcs.applyPatch", self.inner.clone(), signal, move |r| {
			r.apply_patch(&patch, &options)
		})
	}

	/// Check patch applicability.
	#[napi]
	pub fn can_apply_patch(
		&self,
		patch: String,
		options: VcsApplyOptions,
		signal: Option<Unknown>,
	) -> Promise<bool> {
		let options = options.into();
		blocking("vcs.canApplyPatch", self.inner.clone(), signal, move |r| {
			r.can_apply_patch(&patch, &options)
		})
	}

	/// Cherry-pick commit.
	#[napi]
	pub fn cherry_pick(&self, rev: String, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.cherryPick", self.inner.clone(), signal, move |r| r.cherry_pick(&rev))
	}

	/// Abort cherry-pick.
	#[napi]
	pub fn cherry_pick_abort(&self, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.cherryPickAbort", self.inner.clone(), signal, |r| r.cherry_pick_abort())
	}

	/// Skip cherry-pick.
	#[napi]
	pub fn cherry_pick_skip(&self, signal: Option<Unknown>) -> Promise<()> {
		blocking("vcs.cherryPickSkip", self.inner.clone(), signal, |r| r.cherry_pick_skip())
	}

	/// The unresolved paths of the operation in progress, with its kind, both
	/// side labels, and sequenced progress.
	#[napi]
	pub fn merge_state(&self, signal: Option<Unknown>) -> Promise<VcsMergeState> {
		blocking("vcs.mergeState", self.inner.clone(), signal, |r| r.merge_state().map(Into::into))
	}

	/// One stage's content for `path` (`stage` 1 base, 2 ours, 3 theirs).
	#[napi]
	pub fn merge_stage_content(
		&self,
		path: String,
		stage: u8,
		signal: Option<Unknown>,
	) -> Promise<VcsMergeStageContent> {
		blocking("vcs.mergeStageContent", self.inner.clone(), signal, move |r| {
			if !(1..=3).contains(&stage) {
				return Err(omp_vcs::Error::backend(
					"git merge resolve",
					format!("stage {stage} must be 1 (base), 2 (ours), or 3 (theirs)"),
				));
			}
			r.merge_stage_content(&path, stage).map(Into::into)
		})
	}

	/// Resolve unmerged paths and stage the results.
	#[napi]
	pub fn merge_resolve(
		&self,
		requests: Vec<VcsResolveRequest>,
		signal: Option<Unknown>,
	) -> Promise<VcsResolveReport> {
		blocking("vcs.mergeResolve", self.inner.clone(), signal, move |r| {
			let mut parsed = Vec::with_capacity(requests.len());
			for request in &requests {
				let choice = core::ResolveChoice::parse(&request.choice).ok_or_else(|| {
					omp_vcs::Error::backend(
						"git merge resolve",
						format!(
							"unknown choice '{}' — use ours, theirs, base, rerere, delete, or worktree",
							request.choice
						),
					)
				})?;
				parsed.push(core::ResolveRequest { path: request.path.clone(), choice });
			}
			r.merge_resolve(&parsed).map(Into::into)
		})
	}

	/// The conflicts merging `theirs` into `ours` (default `HEAD`) would
	/// produce, without touching the checkout. `mergeBase` replays one
	/// commit's patch instead of merging whole histories.
	#[napi]
	pub fn merge_preview(
		&self,
		theirs: String,
		ours: Option<String>,
		merge_base: Option<String>,
		signal: Option<Unknown>,
	) -> Promise<VcsMergePreview> {
		blocking("vcs.mergePreview", self.inner.clone(), signal, move |r| {
			r.merge_preview(ours.as_deref(), &theirs, merge_base.as_deref())
				.map(Into::into)
		})
	}

	/// What replaying HEAD's commits onto `onto` would do, without touching
	/// the checkout or the repository's object store.
	#[napi]
	pub fn merge_preview_rebase(
		&self,
		onto: String,
		signal: Option<Unknown>,
	) -> Promise<VcsRebasePreview> {
		blocking("vcs.mergePreviewRebase", self.inner.clone(), signal, move |r| {
			r.merge_preview_rebase(&onto).map(Into::into)
		})
	}

	/// Files staged in an in-progress operation whose content still holds
	/// conflict markers, with the block count of each.
	#[napi]
	pub fn merge_marker_hits(&self, signal: Option<Unknown>) -> Promise<Vec<VcsMarkerHit>> {
		blocking("vcs.mergeMarkerHits", self.inner.clone(), signal, |r| {
			r.merge_marker_hits()
				.map(|hits| hits.into_iter().map(Into::into).collect())
		})
	}

	/// Push stash.
	#[napi]
	pub fn stash_push(&self, message: Option<String>, signal: Option<Unknown>) -> Promise<bool> {
		blocking("vcs.stashPush", self.inner.clone(), signal, move |r| {
			r.stash_push(message.as_deref())
		})
	}

	/// Pop stash if cleanly applicable.
	#[napi]
	pub fn stash_try_pop(&self, reinstate_index: bool, signal: Option<Unknown>) -> Promise<bool> {
		blocking("vcs.stashTryPop", self.inner.clone(), signal, move |r| {
			r.stash_try_pop(reinstate_index)
		})
	}

	/// Push via Git CLI.
	#[napi(ts_return_type = "Promise<void>")]
	pub fn push<'e>(
		&self,
		options: VcsPushOptions,
		signal: Option<Unknown>,
		env: &'e Env,
	) -> Result<Object<'e>> {
		let repo = self.inner.clone();
		let options = options.into();
		let cancel = cancellation_token(signal);
		vcs_future(env, "vcs.push", async move { repo.push(&options, cancel).await })
	}

	/// Fetch a refspec via Git CLI.
	#[napi(ts_return_type = "Promise<void>")]
	pub fn fetch<'e>(
		&self,
		remote: String,
		source: String,
		target: String,
		timeout_ms: Option<u32>,
		signal: Option<Unknown>,
		env: &'e Env,
	) -> Result<Object<'e>> {
		let repo = self.inner.clone();
		let cancel = cancellation_token(signal);
		vcs_future(env, "vcs.fetch", async move {
			repo
				.fetch(
					&remote,
					&source,
					&target,
					timeout_ms.map(|v| Duration::from_millis(u64::from(v))),
					cancel,
				)
				.await
		})
	}
}

/// Clone a Git repository.
#[napi(ts_return_type = "Promise<void>")]
pub fn vcs_git_clone<'e>(
	env: &'e Env,
	url: String,
	target: String,
	options: VcsCloneOptions,
	signal: Option<Unknown>,
) -> Result<Object<'e>> {
	let options = options.into();
	let cancel = cancellation_token(signal);
	vcs_future(env, "vcs.clone", async move {
		omp_vcs::git::clone(&url, Path::new(&target), &options, cancel).await
	})
}
/// Detach copied Git metadata.
#[napi]
pub fn vcs_detach_git_dir(
	worktree_root: String,
	source_common_dir: String,
	signal: Option<Unknown>,
) -> Promise<String> {
	let ct = task::CancelToken::new(None, signal);
	task::blocking_mapped("vcs.detachGitDir", ct, rich_error, canceled_error, move |ct| {
		if ct.heartbeat().is_err() {
			return Err(omp_vcs::Error::Canceled);
		}
		omp_vcs::git::detach_git_dir(Path::new(&worktree_root), Path::new(&source_common_dir)).map(
			|v| {
				match v {
					core::DetachGitDirResult::NoGit => "no-git",
					core::DetachGitDirResult::Independent => "independent",
					core::DetachGitDirResult::Detached => "detached",
				}
				.into()
			},
		)
	})
}
/// Join patch fragments.
#[napi]
pub fn vcs_join_patches(parts: Vec<String>) -> String {
	omp_vcs::git::join_patches(&parts)
}
/// Validate hunk selections.
#[napi]
pub fn vcs_validate_hunk_selections(
	raw_diff: String,
	selections: Vec<VcsHunkSelection>,
) -> Vec<VcsHunkSelectionError> {
	let selections: Vec<_> = selections
		.into_iter()
		.filter_map(|v| v.try_into().ok())
		.collect();
	omp_vcs::git::validate_hunk_selections(&raw_diff, &selections)
		.into_iter()
		.map(|v| VcsHunkSelectionError { path: v.path, message: v.message })
		.collect()
}
/// Test whether a directory is a pure jj workspace.
#[napi]
pub fn vcs_is_pure_jj(env: Env, dir: String) -> Result<bool> {
	omp_vcs::is_pure_jj(Path::new(&dir)).map_err(|err| rich_error(env, err))
}

/// In-process Jujutsu workspace handle.
#[napi]
pub struct VcsJjWorkspace {
	inner: Arc<omp_vcs::jj::JjWorkspace>,
}
/// Discover a Jujutsu workspace.
#[napi]
pub fn vcs_jj_discover(env: Env, dir: String) -> Result<Option<VcsJjWorkspace>> {
	omp_vcs::jj::JjWorkspace::discover(Path::new(&dir))
		.map(|v| v.map(|inner| VcsJjWorkspace { inner: Arc::new(inner) }))
		.map_err(|err| rich_error(env, err))
}
fn jj_blocking<T: Send + 'static + ToNapiValue + TypeName>(
	tag: &'static str,
	ws: Arc<omp_vcs::jj::JjWorkspace>,
	signal: Option<Unknown>,
	f: impl FnOnce(&omp_vcs::jj::JjWorkspace) -> omp_vcs::Result<T> + Send + 'static,
) -> Promise<T> {
	let ct = task::CancelToken::new(None, signal);
	task::blocking_mapped(tag, ct, rich_error, canceled_error, move |ct| {
		if ct.heartbeat().is_err() {
			return Err(omp_vcs::Error::Canceled);
		}
		catch_panic(tag, || f(&ws))
	})
}
#[napi]
impl VcsJjWorkspace {
	/// Workspace root.
	#[napi]
	pub fn root(&self) -> String {
		path_string(self.inner.root())
	}

	/// Shared store directory.
	#[napi]
	pub fn store_dir(&self) -> String {
		path_string(self.inner.store_dir())
	}

	/// Working-copy label.
	#[napi]
	pub fn working_copy_label(&self, signal: Option<Unknown>) -> Promise<Option<String>> {
		jj_blocking("vcs.jjWorkingCopyLabel", self.inner.clone(), signal, |w| w.working_copy_label())
	}

	/// Status counts.
	#[napi]
	pub fn status_summary(&self, signal: Option<Unknown>) -> Promise<VcsStatusSummary> {
		jj_blocking("vcs.jjStatusSummary", self.inner.clone(), signal, |w| {
			w.status_summary().map(Into::into)
		})
	}

	/// Render working-copy patch.
	#[napi]
	pub fn diff_text(
		&self,
		files: Vec<String>,
		snapshot: bool,
		signal: Option<Unknown>,
	) -> Promise<String> {
		jj_blocking("vcs.jjDiffText", self.inner.clone(), signal, move |w| {
			w.diff_text(&files, snapshot)
		})
	}

	/// List changed paths.
	#[napi]
	pub fn changed_files(
		&self,
		files: Vec<String>,
		snapshot: bool,
		signal: Option<Unknown>,
	) -> Promise<Vec<String>> {
		jj_blocking("vcs.jjChangedFiles", self.inner.clone(), signal, move |w| {
			w.changed_files(&files, snapshot)
		})
	}
}
#[cfg(test)]
mod tests {
	use super::catch_panic;

	/// A gix-style panic (e.g. worker-thread spawn `.expect(...)` hitting
	/// `ERROR_COMMITMENT_LIMIT`) must surface as a typed backend error carrying
	/// the operation tag and panic message — never as an unwind.
	#[test]
	fn catch_panic_converts_native_panics_into_backend_errors() {
		let err = catch_panic("vcs.test", || -> omp_vcs::Result<()> {
			panic!("valid name: Os {{ code: 1455 }}")
		})
		.unwrap_err();
		match err {
			omp_vcs::Error::Backend { context, message } => {
				assert_eq!(context, "vcs.test");
				assert!(message.contains("1455"), "panic message lost: {message}");
			},
			other => panic!("unexpected error variant: {other}"),
		}
		// Non-panicking work passes through untouched.
		assert_eq!(catch_panic("vcs.test", || Ok(7)).unwrap(), 7);
	}
}
