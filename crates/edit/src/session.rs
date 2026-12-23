//! One edit session per tool call: accumulates streamed arguments, computes
//! previews, and finally stages + applies the edit through a host writer.
//!
//! Threading and callbacks live in the napi layer; this type is single
//! threaded and pure apart from file reads and the writer trait.

use std::path::{Path, PathBuf};

use async_trait::async_trait;

use crate::{
	diff_string::{
		BlockContextSource, CompactDiffOptions, build_compact_diff_preview, generate_diff_string,
	},
	engine::{
		EditMode, FileOp, FileOpIntent, HeaderKind, Location, ModeEngine, NamedTarget, PreviewFile,
		Resolved, StagedFile,
	},
	error::{EditError, EditResult},
	files::{FileCache, FileSource},
	modes::hashline::syntax::{MAX_PARSED_SOURCE_BYTES, has_syntax_oracle},
	notebook,
	path_policy::{PathPolicy, UrlAnswer, removal_destination, write_destination},
	store::{EditStore, file_hash, seen_lines_from_body},
	stream_json::ArgStream,
	text::{normalize_to_lf, strip_bom, utf16_len},
};

/// Everything the host configures per tool call.
#[derive(Debug, Clone)]
pub struct SessionConfig {
	pub mode:               EditMode,
	pub policy:             PathPolicy,
	pub allow_fuzzy:        bool,
	pub fuzzy_threshold:    f64,
	pub enforce_seen_lines: bool,
	/// Narrowest per-line display cap any tool applies, in UTF-8 bytes (0: no
	/// tool cuts lines). Without recorded read provenance, hashline anchors on
	/// longer lines are rejected because their display may have been cut.
	pub max_columns:        usize,
	/// The payload is not JSON (custom-format tool): the buffer is `input`.
	pub raw_input:          bool,
}

/// One streamed preview pass. Empty `files` means "nothing to show yet";
/// consumers keep the previous batch.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PreviewBatch {
	/// Monotonically increasing per session.
	pub generation: u32,
	/// False for the final untrimmed pass after `finish()`.
	pub streaming:  bool,
	pub files:      Vec<PreviewFile>,
}

/// Host write request. Rust never touches disk for writes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteRequest {
	pub absolute:     PathBuf,
	pub display:      String,
	pub op:           FileOp,
	/// Absolute destination for a rename; the host writes `content` there
	/// and deletes `absolute`.
	pub move_to:      Option<PathBuf>,
	/// Final bytes as text; `None` for deletes.
	pub content:      Option<String>,
	/// Last write of this call && the LSP batch requested a flush.
	pub flush_lsp:    bool,
	pub lsp_batch_id: Option<String>,
}

/// Host write response.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WriteResponse {
	/// Text actually persisted (a bridge may reformat); empty for deletes.
	pub written:          String,
	/// Diagnostics payload serialized by the host; opaque here.
	pub diagnostics_json: Option<String>,
}

/// Host-side byte owner.
#[async_trait]
pub trait EditWriter: Send + Sync {
	async fn write(&self, request: WriteRequest) -> EditResult<WriteResponse>;
}

/// Apply-time knobs.
#[derive(Debug, Clone, Default)]
pub struct ApplyRequest {
	pub lsp_batch_id: Option<String>,
	pub lsp_flush:    bool,
}

/// Per-file apply outcome.
#[derive(Debug, Clone)]
pub struct FileOutcome {
	pub absolute:           PathBuf,
	pub display:            String,
	pub op:                 FileOp,
	pub move_to:            Option<PathBuf>,
	pub diff:               String,
	pub first_changed_line: Option<u32>,
	pub old_text:           Option<String>,
	pub new_text:           Option<String>,
	/// `old_text`/`new_text` were dropped because their combined size
	/// exceeded [`MAX_EDIT_SNAPSHOT_TEXT_CHARS`].
	pub snapshots_pruned:   bool,
	pub diagnostics_json:   Option<String>,
	/// Engine warnings (also rendered in the `Warnings:` block).
	pub warnings:           Vec<String>,
	/// Rendered model-facing text for this file.
	pub text:               String,
	/// `before` parsed and `after` does not (`omp_ast` summary).
	pub parse_regressed:    bool,
	/// Operations rejected while the payload's others applied.
	pub rejection:          Option<String>,
}

/// Whole-call apply outcome.
#[derive(Debug, Clone, Default)]
pub struct ApplyOutcome {
	/// Per-file texts joined with `\n\n`.
	pub text:  String,
	pub files: Vec<FileOutcome>,
}

/// Combined `old_text + new_text` length (UTF-16 units) above which result
/// snapshots are pruned (`MAX_EDIT_SNAPSHOT_TEXT_CHARS`).
pub const MAX_EDIT_SNAPSHOT_TEXT_CHARS: usize = 32_768;

/// Separates completed edit sections in model-visible tool output.
pub const EDIT_RESULT_SEPARATOR: &str = "\n\n";

/// Written rows kept on each side of a collapsed run in an edit response. The
/// response is where the next edit takes its numbers, and only displayed rows
/// count as seen, so a run of up to `2 * N + 1` rows renders whole.
const RESPONSE_ADDED_RUN_CONTEXT_LINES: usize = 20;

/// A path an edit names and the file it edits for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditTarget {
	pub authored: String,
	/// `None` for a missing path with no single file to recover it to.
	pub file:     Option<TargetFile>,
}

/// The file of an [`EditTarget`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetFile {
	pub resolved:  Resolved,
	/// The entry the edit changes, when it was looked up: where the location
	/// led, symlinks followed, or for a removed file the entry removed, which
	/// may be a link itself.
	pub canonical: Location,
	/// Where the location led then, every symlink followed.
	pub followed:  Location,
}

/// The `canonical` and `followed` of a [`TargetFile`] at `path` now; `None`
/// where that cannot be told.
fn destinations(path: &Path, removed: bool) -> (Option<Location>, Option<Location>) {
	let followed = write_destination(path).map(Location::Disk);
	let changed = if removed {
		removal_destination(path).map(Location::Disk)
	} else {
		followed.clone()
	};
	(changed, followed)
}

/// Per-call edit session.
pub struct Session {
	config:          SessionConfig,
	engine:          Box<dyn ModeEngine>,
	args:            ArgStream,
	files:           FileCache,
	store:           EditStore,
	generation:      u32,
	/// Generation the last preview was computed for.
	previewed:       u32,
	final_pass_done: bool,
	/// Apply began: URL answers provided from here on belong to apply.
	applying:        bool,
	/// See [`Self::settle_targets`].
	settled:         Option<Vec<EditTarget>>,
}

impl Session {
	pub fn new(config: SessionConfig, store: EditStore) -> Self {
		let engine = crate::modes::engine_for(
			config.mode,
			config.allow_fuzzy,
			config.fuzzy_threshold,
			config.enforce_seen_lines,
			config.max_columns,
		);
		let files = FileCache::new(config.policy.clone());
		Self {
			args: ArgStream::new(config.raw_input),
			config,
			engine,
			files,
			store,
			generation: 0,
			previewed: 0,
			final_pass_done: false,
			applying: false,
			settled: None,
		}
	}

	pub const fn store(&self) -> &EditStore {
		&self.store
	}

	pub const fn config(&self) -> &SessionConfig {
		&self.config
	}

	pub fn engine(&self) -> &dyn ModeEngine {
		self.engine.as_ref()
	}

	/// Append a raw argument fragment.
	pub fn push(&mut self, delta: &str) {
		self.args.push(delta);
		self.generation += 1;
	}

	/// Replace the buffer with the complete argument JSON (no-delta path).
	pub fn set_args_json(&mut self, json: &str) {
		self.args.replace(json);
		self.generation += 1;
	}

	/// Arguments are complete; the next preview is the final untrimmed pass.
	pub const fn finish(&mut self) {
		self.args.finish();
		self.generation += 1;
	}

	pub const fn is_finished(&self) -> bool {
		self.args.is_finished()
	}

	/// Whether a preview pass would produce something newer than the last.
	pub const fn preview_pending(&self) -> bool {
		self.generation != self.previewed || (self.args.is_finished() && !self.final_pass_done)
	}

	/// Drain internal URLs that missed the resolution table since the last
	/// call (deduped, first-seen order). Streaming passes record misses too:
	/// the host answers half-streamed URLs like any other (locating has no
	/// side effects), so previews never wait for the arguments to finish.
	pub fn take_unresolved(&mut self) -> Vec<String> {
		self.files.take_unresolved()
	}

	/// Record the host answer for `url`; clears cached reads/resolutions for
	/// it and makes [`Self::preview_pending`] true. Answers provided before
	/// the apply phase serve previews only.
	pub fn provide(&mut self, url: String, resolution: UrlAnswer) {
		self.files.provide(url, resolution);
		self.generation += 1;
	}

	/// Drain authored paths that were missing on disk, with no recovery
	/// answer yet, since the last call (deduped, first-seen order). Passes
	/// treat them as not recovered; the host searches the working tree for a
	/// unique suffix match, [`Self::provide_recovery`]s each answer, and
	/// reruns the pass.
	pub fn take_recovery_misses(&mut self) -> Vec<String> {
		self.files.take_recovery_misses()
	}

	/// Record the host's recovery answer for the missing `authored` path
	/// (`None`: no unique match) and make [`Self::preview_pending`] true.
	/// Answers provided before the apply phase serve previews only.
	pub fn provide_recovery(&mut self, authored: String, answer: Option<Resolved>) {
		self.files.provide_recovery(authored, answer);
		self.generation += 1;
	}

	/// Keep [`Self::apply`] to `targets`, the [`Self::targets`] of the same
	/// arguments looked up earlier: missing paths take their answers from them,
	/// never from a new search, and an edit of any other file fails before the
	/// first write.
	pub fn settle_targets(&mut self, targets: Vec<EditTarget>) {
		self.settled = Some(targets);
	}

	/// Enter the apply phase (idempotent), stage the finished arguments in
	/// memory without writing, and list the authored paths that were missing
	/// on disk with no recovery answer, so the host can answer them before
	/// [`Self::apply`] writes anything. Staging failures are left for
	/// [`Self::apply`] to raise. Empty while the arguments are incomplete, and
	/// with settled targets, which answer every miss.
	pub fn apply_recovery_misses(&mut self) -> Vec<String> {
		self.begin_apply();
		loop {
			self.files.clear();
			let snapshot = self.args.snapshot();
			if !snapshot.complete {
				return Vec::new();
			}
			// A probe: staging into the live store would record what a rejection
			// reveals (unseen lines become seen, so the real apply passes the
			// guard) and move clipboard registers.
			let _ = self
				.engine
				.stage(&snapshot, &mut self.files, &self.store.fork());
			let misses = self.files.take_recovery_misses();
			let Some(settled) = &self.settled else {
				return misses;
			};
			if misses.is_empty() {
				return misses;
			}
			for authored in misses {
				let file = settled
					.iter()
					.find(|target| target.authored == authored)
					.and_then(|target| target.file.as_ref())
					.map(|file| file.resolved.clone());
				self.files.provide_recovery(authored, file);
			}
		}
	}

	/// The file the arguments edit for each path they name, move destinations
	/// included, resolved as staging resolves it. Stages and reads nothing.
	/// An internal URL is reported with the local file behind it, and left out
	/// when it edits none (a remote file) or has no host answer, which
	/// [`Self::take_unresolved`] then lists; paths missing without a recovery
	/// answer are left for [`Self::take_recovery_misses`].
	pub fn targets(&mut self) -> Vec<EditTarget> {
		self.files.clear();
		let snapshot = self.args.snapshot();
		self
			.engine
			.resolve_targets(&snapshot, &mut self.files, &self.store)
			.into_iter()
			.filter(|target| !self.files.is_mirror(&target.resolved.display))
			.map(|NamedTarget { authored, resolved: mut file, removed }| {
				let file = (!self.files.is_unrecovered(&authored)).then(|| {
					let policy = &self.config.policy;
					let Location::Disk(path) = &file.location;
					if policy.url_key(&file.display).is_some() {
						let shown = path.strip_prefix(&policy.cwd).unwrap_or(path);
						file.display = shown.to_string_lossy().into_owned();
					}
					let (canonical, followed) = destinations(path, removed);
					TargetFile {
						canonical: canonical.unwrap_or_else(|| file.location.clone()),
						followed:  followed.unwrap_or_else(|| file.location.clone()),
						resolved:  file,
					}
				});
				EditTarget { authored, file }
			})
			.collect()
	}

	/// Refuse files the edit was not settled on, among them one a symlink or an
	/// internal URL leads to only since. Remote files always pass: only their
	/// local copy has a location, and the host fetches it anew for each call.
	fn check_settled(&self, staged: &[StagedFile]) -> EditResult<()> {
		let Some(settled) = &self.settled else {
			return Ok(());
		};
		let is_settled = |location: &Location, removed: bool| {
			let Location::Disk(path) = location;
			let (canonical, followed) = destinations(path, removed);
			settled
				.iter()
				.filter_map(|target| target.file.as_ref())
				.any(|known| {
					known.resolved.location == *location
						&& canonical.as_ref() == Some(&known.canonical)
						&& followed.as_ref() == Some(&known.followed)
				})
		};
		let changed = staged
			.iter()
			.flat_map(|file| {
				let moved = file.move_to.as_ref();
				let removed = file.op == FileOp::Delete || moved.is_some();
				std::iter::once((&file.display, &file.location, removed))
					.chain(moved.map(|to| (&to.display, &to.location, false)))
			})
			.find(|(display, location, removed)| {
				!self.files.is_mirror(display) && !is_settled(location, *removed)
			});
		let Some((display, ..)) = changed else {
			return Ok(());
		};
		Err(EditError::apply(format!(
			"This edit would change {display}, which was not checked: the edit or the files on disk \
			 changed after the check. Nothing was written; re-read the file and send the edit again."
		)))
	}

	/// Enter the apply phase (idempotent) and list the internal URL targets
	/// the finished arguments name — section paths and move destinations,
	/// deduped in payload order — so the host can answer them all in one
	/// pass before [`Self::apply`] instead of one staging retry per URL.
	/// Entering the phase drops every preview-time answer: those were
	/// resolved before approval and without the call's abort signal. Empty
	/// while the arguments are incomplete.
	pub fn begin_apply_url_targets(&mut self) -> Vec<String> {
		self.begin_apply();
		let snapshot = self.args.snapshot();
		if !snapshot.complete {
			return Vec::new();
		}
		let inspection = self.engine.inspect(&snapshot);
		let moves = inspection.file_ops.iter().filter_map(|op| match op {
			FileOpIntent::Move { to, .. } => Some(to),
			FileOpIntent::Delete { .. } => None,
		});
		let policy = &self.config.policy;
		let mut targets: Vec<String> = Vec::new();
		for authored in inspection.paths.iter().chain(moves) {
			if let Some(url) = policy.url_target(authored)
				&& !targets.iter().any(|known| *known == url)
			{
				targets.push(url.into_owned());
			}
		}
		targets
	}

	/// Switch to the apply phase once, forgetting preview-time URL answers.
	fn begin_apply(&mut self) {
		if !self.applying {
			self.applying = true;
			self.files.forget_answers();
		}
	}

	/// Compute the preview for the current buffer. While streaming, trailing
	/// removal-only tails are trimmed so additions never visibly "catch up".
	pub fn preview(&mut self) -> PreviewBatch {
		let generation = self.generation;
		let streaming = !self.args.is_finished();
		let snapshot = self.args.snapshot();
		let mut files = self
			.engine
			.preview(&snapshot, streaming, &mut self.files, &self.store);
		if streaming {
			for file in &mut files {
				if let Some(diff) = file.diff.take() {
					file.diff = Some(strip_trailing_unbalanced_removal(&diff).into_owned());
				}
			}
		} else {
			self.final_pass_done = true;
		}
		self.previewed = generation;
		PreviewBatch { generation, streaming, files }
	}

	/// Stage and apply the finished arguments through `writer`.
	///
	/// Order: reread every target fresh, stage all files in memory (any
	/// failure aborts before the first write), enforce the plan-mode guard
	/// for every file, then write in payload order. A writer failure aborts
	/// the loop; files already written stay written and the error is
	/// returned verbatim. URL targets never reuse preview-time answers (see
	/// [`Self::begin_apply_url_targets`]).
	///
	/// # Errors
	/// Staging and plan-mode failures, all raised before the first write —
	/// including [`EditError::UnresolvedUrl`], after which the host may
	/// [`Self::provide`] the URL and retry — or the writer's error.
	pub async fn apply(
		&mut self,
		request: ApplyRequest,
		writer: &dyn EditWriter,
	) -> EditResult<ApplyOutcome> {
		self.begin_apply();
		self.files.clear();
		let snapshot = self.args.snapshot();
		if !snapshot.complete {
			return Err(EditError::parse("Edit arguments were incomplete"));
		}
		let staged = self.engine.stage(&snapshot, &mut self.files, &self.store)?;
		self.check_settled(&staged)?;
		for file in &staged {
			self.files.enforce_write(
				&file.display,
				file.op,
				file.move_to.as_ref().map(|m| m.display.as_str()),
			)?;
		}

		let last_write = staged.iter().rposition(|file| file.op != FileOp::Noop);
		let mut files = Vec::with_capacity(staged.len());
		for (index, mut file) in staged.into_iter().enumerate() {
			let canonical = file.location.canonical_key();
			let response = if file.op == FileOp::Noop {
				WriteResponse::default()
			} else {
				writer
					.write(WriteRequest {
						absolute:     file.location.writer_path(),
						display:      file.display.clone(),
						op:           file.op,
						move_to:      file.move_to.as_ref().map(|m| m.location.writer_path()),
						content:      file.persisted.clone(),
						flush_lsp:    request.lsp_flush && last_write == Some(index),
						lsp_batch_id: request.lsp_batch_id.clone(),
					})
					.await?
			};

			let mut tag: Option<String> = None;
			// Updated files register their response rows against the minted tag
			// (the store carries still-valid prior provenance): the store key.
			let mut provenance: Option<Location> = None;
			match file.op {
				FileOp::Delete => self.store.invalidate(&canonical),
				FileOp::Noop => {
					if file.record_snapshot {
						tag = Some(self.store.record(&canonical, &file.after, None));
					}
				},
				FileOp::Create | FileOp::Update => {
					let dest_canonical = file.move_to.as_ref().map(|m| m.location.canonical_key());
					let track_provenance = file.record_snapshot
						&& file.op == FileOp::Update
						&& file.header == HeaderKind::HashlineTag;
					if let Some(dest) = &dest_canonical {
						self.store.relocate(&canonical, dest);
					}
					if file.record_snapshot {
						let recorded = recorded_view(&file, &response.written);
						if recorded != file.after {
							// The host reformatted the write (LSP format-on-write,
							// editor format-on-save): render the result from what
							// landed so the rows match the tag minted below.
							if dest_canonical.is_none() {
								file.warnings.push(write_drift_warning(&file.display));
							}
							let diff =
								generate_diff_string(&file.before, &recorded, None, &BlockContextSource {
									path:      Some(&file.display),
									lang:      None,
									streaming: false,
								});
							file.diff = diff.diff;
							file.preview_diff = None;
							file.first_changed_line = diff.first_changed_line;
							file.after = recorded;
						}
						let key = dest_canonical.unwrap_or_else(|| canonical.clone());
						tag = Some(if track_provenance {
							self.store.record_edit(&key, &file.before, &file.after)
						} else {
							self.store.record(&key, &file.after, None)
						});
						if track_provenance {
							provenance = Some(key);
						}
					}
					self.store.reset_noop(&canonical);
				},
			}
			if let Some(clipboard) = file.clipboard_after.take() {
				self.store.commit_clipboard(&clipboard);
			}

			let header_path = file
				.move_to
				.as_ref()
				.map_or(file.display.as_str(), |m| m.display.as_str());
			let response_tag = match file.header {
				HeaderKind::HashlineTag => Some(tag.unwrap_or_else(|| file_hash(&file.after))),
				HeaderKind::Path => None,
			};
			let header = response_tag
				.as_ref()
				.map_or_else(|| format!("[{header_path}]"), |tag| format!("[{header_path}#{tag}]"));
			let text = format_file_text(&file, &header);
			if let Some(key) = provenance {
				let seen_lines = seen_lines_from_body(&text);
				if !seen_lines.is_empty() {
					self
						.store
						.record_seen_lines_for_content(&key, &file.after, seen_lines);
				}
			}
			let parse_regressed = file.op != FileOp::Delete
				&& file.op != FileOp::Noop
				&& file.existed
				&& source_parses(&file.before, &file.display)
				&& !source_parses(&file.after, &file.display);

			let old_text = if file.op == FileOp::Create {
				None
			} else {
				file.before_raw.clone()
			};
			let new_text = match file.op {
				FileOp::Delete => None,
				FileOp::Noop => file.before_raw.clone(),
				_ => Some(response.written.clone()),
			};
			let (old_text, new_text, snapshots_pruned) = prune_snapshots(old_text, new_text);

			files.push(FileOutcome {
				absolute: file.location.writer_path(),
				display: file.display.clone(),
				op: file.op,
				move_to: file.move_to.as_ref().map(|m| m.location.writer_path()),
				diff: file.diff.clone(),
				first_changed_line: file.first_changed_line,
				old_text,
				new_text,
				snapshots_pruned,
				diagnostics_json: response.diagnostics_json,
				warnings: file.warnings.clone(),
				text,
				parse_regressed,
				rejection: file.rejection.clone(),
			});
		}

		let text = files
			.iter()
			.map(|file| file.text.as_str())
			.filter(|text| !text.is_empty())
			.collect::<Vec<_>>()
			.join(EDIT_RESULT_SEPARATOR);
		Ok(ApplyOutcome { text, files })
	}
}

/// The editable (view-space) text that actually landed on disk: `after`
/// when the host persisted exactly what was sent, otherwise re-derived from
/// the reported bytes (notebook JSON decoded back to cell text; a broken
/// notebook falls back to `after`).
fn recorded_view(file: &StagedFile, written: &str) -> String {
	if file.persisted.as_deref() == Some(written) {
		return file.after.clone();
	}
	if file.location.is_notebook() {
		return notebook::notebook_to_editable_text(written, &file.display)
			.map_or_else(|_| file.after.clone(), |text| normalize_to_lf(&text).into_owned());
	}
	normalize_to_lf(strip_bom(written).1).into_owned()
}

/// Model-facing text for one file (`formatEditResultText`).
fn format_file_text(file: &StagedFile, header: &str) -> String {
	if let Some(text) = &file.text_override {
		return text.clone();
	}
	let body = if file.op == FileOp::Delete {
		format!("Deleted {}", file.display)
	} else {
		let preview_source = file.preview_diff.as_deref().unwrap_or(&file.diff);
		let preview = build_compact_diff_preview(preview_source, &CompactDiffOptions {
			max_added_run_context: Some(RESPONSE_ADDED_RUN_CONTEXT_LINES),
			..CompactDiffOptions::default()
		})
		.preview;
		let mut lines: Vec<&str> = vec![header];
		lines.extend(file.before_preview.iter().map(String::as_str));
		let moved = file.move_to.as_ref().map(|m| {
			// DEST resolves from cwd, not from the source's directory: name a
			// move out of that directory absolutely so it cannot be misread.
			let Location::Disk(source) = &file.location;
			let Location::Disk(destination) = &m.location;
			if source.parent() == destination.parent() {
				format!("Moved to {}", m.display)
			} else {
				format!("Moved to {}", m.location.display())
			}
		});
		if let Some(moved) = &moved {
			lines.push(moved);
		}
		if !preview.is_empty() {
			lines.push(&preview);
		}
		lines.extend(file.after_preview.iter().map(String::as_str));
		lines
			.into_iter()
			.filter(|line| !line.is_empty())
			.collect::<Vec<_>>()
			.join("\n")
	};
	let warnings: Vec<&str> = file
		.warnings
		.iter()
		.map(String::as_str)
		.filter(|w| !w.is_empty())
		.collect();
	if warnings.is_empty() {
		body
	} else {
		format!("{body}\n\nWarnings:\n{}", warnings.join("\n"))
	}
}

/// `pruneOversizedEditSnapshots` for a single file.
fn prune_snapshots(
	old: Option<String>,
	new: Option<String>,
) -> (Option<String>, Option<String>, bool) {
	let size = old.as_deref().map_or(0, utf16_len) + new.as_deref().map_or(0, utf16_len);
	if size <= MAX_EDIT_SNAPSHOT_TEXT_CHARS {
		(old, new, false)
	} else {
		(None, None, true)
	}
}

/// True when tree-sitter parses `code` (language from `path`) without
/// errors. Unknown languages, and sources over [`MAX_PARSED_SOURCE_BYTES`],
/// never "parse", so they never regress.
pub fn source_parses(code: &str, path: &str) -> bool {
	if code.len() > MAX_PARSED_SOURCE_BYTES || !has_syntax_oracle(path) {
		return false;
	}
	let code = if code.is_empty() { "\n" } else { code };
	omp_ast::summary::parse_code_status(code, None, Some(path))
		.is_ok_and(|language| language.is_some())
}

/// The persisted bytes differ from what was sent (LSP format-on-write or an
/// editor's format-on-save); the result rows and tag reflect the real file.
pub fn write_drift_warning(path: &str) -> String {
	format!(
		"{path}: the file on disk after this write differs from what was sent — it was reformatted \
		 on write (LSP format-on-write, or the client editor's format-on-save). The lines and tag \
		 above reflect the file as written; anchor further edits on them."
	)
}

/// Drop trailing removal / hunk-header rows that precede their matching
/// `+` rows in a streaming diff, so previews grow at the bottom instead of
/// showing removals first.
pub fn strip_trailing_unbalanced_removal(diff: &str) -> std::borrow::Cow<'_, str> {
	if diff.is_empty() {
		return std::borrow::Cow::Borrowed(diff);
	}
	let lines: Vec<&str> = diff.split('\n').collect();
	let last_add = lines.iter().rposition(|line| line.starts_with('+'));
	let tail_start = last_add.map_or(0, |i| i + 1);
	let unbalanced = lines[tail_start..]
		.iter()
		.any(|line| line.starts_with('-') || line.starts_with("@@"));
	if !unbalanced {
		return std::borrow::Cow::Borrowed(diff);
	}
	match last_add {
		None => std::borrow::Cow::Borrowed(""),
		Some(i) => std::borrow::Cow::Owned(lines[..=i].join("\n")),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn trailing_removal_is_trimmed_while_streaming() {
		assert_eq!(strip_trailing_unbalanced_removal("+1|a\n-2|b\n-3|c"), "+1|a");
		assert_eq!(strip_trailing_unbalanced_removal("-2|b"), "");
		assert_eq!(strip_trailing_unbalanced_removal("-1|a\n+1|b\n 2|c"), "-1|a\n+1|b\n 2|c");
	}

	fn patch_session(root: &std::path::Path, input: &str) -> Session {
		session_for(root, EditMode::ApplyPatch, &serde_json::json!({ "input": input }))
	}

	fn session_for(root: &std::path::Path, mode: EditMode, args: &serde_json::Value) -> Session {
		let config = SessionConfig {
			mode,
			policy: PathPolicy {
				cwd:                  root.to_owned(),
				home_dir:             root.to_owned(),
				url_schemes:          vec!["local".to_owned()],
				url_alias_schemes:    Vec::new(),
				plan_writable_roots:  Vec::new(),
				plan_active:          false,
				block_auto_generated: false,
			},
			allow_fuzzy: true,
			fuzzy_threshold: 0.95,
			enforce_seen_lines: false,
			max_columns: 0,
			raw_input: false,
		};
		let mut session = Session::new(config, EditStore::new());
		session.set_args_json(&args.to_string());
		session.finish();
		session
	}

	#[test]
	fn recovery_answer_feeds_the_rerun_preview() {
		let tmp = tempfile::tempdir().unwrap();
		std::fs::create_dir_all(tmp.path().join("deep/src")).unwrap();
		std::fs::write(tmp.path().join("deep/src/a.ts"), "old\n").unwrap();
		let mut session = patch_session(
			tmp.path(),
			"*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch\n",
		);

		let missed = session.preview();
		assert!(missed.files[0].error.is_some(), "{missed:?}");
		assert_eq!(session.take_recovery_misses(), ["src/a.ts"]);

		session.provide_recovery(
			"src/a.ts".to_owned(),
			Some(Resolved {
				location: tmp.path().join("deep/src/a.ts").into(),
				display:  "deep/src/a.ts".to_owned(),
			}),
		);
		assert!(session.preview_pending());
		let recovered = session.preview();
		assert_eq!(recovered.files[0].display, "deep/src/a.ts");
		assert!(recovered.files[0].error.is_none(), "{recovered:?}");
		assert!(session.take_recovery_misses().is_empty());
	}

	#[test]
	fn apply_phase_lists_recovery_misses_and_forgets_preview_answers() {
		let tmp = tempfile::tempdir().unwrap();
		std::fs::create_dir_all(tmp.path().join("deep/src")).unwrap();
		std::fs::write(tmp.path().join("deep/src/a.ts"), "old\n").unwrap();
		let mut session = patch_session(
			tmp.path(),
			"*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch\n",
		);
		let answer = Resolved {
			location: tmp.path().join("deep/src/a.ts").into(),
			display:  "deep/src/a.ts".to_owned(),
		};
		session.provide_recovery("src/a.ts".to_owned(), Some(answer.clone()));

		assert_eq!(session.apply_recovery_misses(), ["src/a.ts"]);
		session.provide_recovery("src/a.ts".to_owned(), Some(answer));
		assert!(session.apply_recovery_misses().is_empty());
	}

	/// The missing paths, then the paths edited as another file once every miss
	/// is answered with `deep/<path>`.
	fn targets_of(mode: EditMode, args: &serde_json::Value) -> (Vec<String>, Vec<(String, String)>) {
		let tmp = tempfile::tempdir().unwrap();
		std::fs::write(tmp.path().join("here.ts"), "old\n").unwrap();
		let mut session = session_for(tmp.path(), mode, args);
		session.targets();
		let missed = session.take_recovery_misses();
		for authored in &missed {
			let display = format!("deep/{authored}");
			let location = tmp.path().join(&display).into();
			session.provide_recovery(authored.clone(), Some(Resolved { location, display }));
		}
		let targets = session.targets();
		assert!(session.take_recovery_misses().is_empty());
		let recovered = targets
			.into_iter()
			.map(|target| (target.authored, target.file.unwrap().resolved.display))
			.filter(|(authored, file)| authored != file)
			.collect();
		(missed, recovered)
	}

	#[test]
	fn only_paths_an_edit_needs_to_exist_are_recovered_targets() {
		use serde_json::json;
		let recovered = (vec!["a.ts".to_owned()], vec![("a.ts".to_owned(), "deep/a.ts".to_owned())]);
		let literal = (Vec::new(), Vec::new());
		let update = json!({ "op": "update", "diff": "@@\n-old\n+new" });
		let create = json!({ "op": "create", "diff": "new" });
		for (mode, args, expected) in [
			(EditMode::Patch, json!({ "path": "a.ts", "edits": [update] }), &recovered),
			(EditMode::Patch, json!({ "path": "here.ts", "edits": [update] }), &literal),
			(EditMode::Patch, json!({ "path": "a.ts", "edits": [create, update] }), &literal),
			(
				EditMode::Replace,
				json!({ "path": "a.ts", "old_string": "old", "new_string": "new" }),
				&recovered,
			),
			(
				EditMode::Sloppy,
				json!({ "input": "@@:open a.ts\n@@:find\nold\n@@:rep\nnew" }),
				&recovered,
			),
			(
				EditMode::Sloppy,
				json!({ "input": "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch" }),
				&literal,
			),
			(EditMode::Hashline, json!({ "input": "[a.ts#ABCD]\nPUT 1.=1:\n+new" }), &literal),
		] {
			assert_eq!(&targets_of(mode, &args), expected, "{mode:?} {args}");
		}
	}

	#[test]
	fn apply_patch_recovers_no_path_the_patch_itself_added_or_removed() {
		let patch = |sections: &str| serde_json::json!({ "input": format!("*** Begin Patch\n{sections}\n*** End Patch") });
		let update = |path: &str| format!("*** Update File: {path}\n@@\n-old\n+new");
		for sections in [
			format!("*** Add File: a.ts\n+old\n{}", update("a.ts")),
			format!("*** Delete File: here.ts\n{}", update("here.ts")),
			format!("*** Update File: here.ts\n*** Move to: a.ts\n{}", update("a.ts")),
			format!("*** Update File: local://notes.md\n*** Move to: a.ts\n{}", update("a.ts")),
		] {
			assert_eq!(
				targets_of(EditMode::ApplyPatch, &patch(&sections)),
				(vec![], vec![]),
				"{sections}"
			);
		}
		let mixed = format!("{}\n{}\n*** Delete File: b.ts", update("here.ts"), update("a.ts"));
		let (missed, targets) = targets_of(EditMode::ApplyPatch, &patch(&mixed));
		assert_eq!(missed, ["a.ts", "b.ts"]);
		assert_eq!(targets, [
			("a.ts".to_owned(), "deep/a.ts".to_owned()),
			("b.ts".to_owned(), "deep/b.ts".to_owned()),
		]);
	}

	#[test]
	fn snapshot_pruning_uses_combined_budget() {
		let big = "x".repeat(MAX_EDIT_SNAPSHOT_TEXT_CHARS);
		assert_eq!(prune_snapshots(Some(big.clone()), None), (Some(big.clone()), None, false));
		assert_eq!(prune_snapshots(Some(big), Some("y".into())), (None, None, true));
	}
}
