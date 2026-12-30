//! N-API wrappers and streaming support for jsdiff-compatible diff primitives.
//!
//! The Myers, line, word, and structured-patch implementation lives in
//! `stencil-diff`. This module preserves JavaScript's UTF-16 code units at the
//! N-API boundary and owns the incremental [`DiffStream`] state.
//!
//! # Example
//! ```ignore
//! // JS: native.diffLines("a\nb\n", "a\nc\n")
//! //   -> [{ value: "a\n", count: 1, added: false, removed: false },
//! //       { value: "b\n", count: 1, added: false, removed: true },
//! //       { value: "c\n", count: 1, added: true, removed: false }]
//! ```

use std::{fs::File, io::Read, path::PathBuf, sync::Arc};

use gix_imara_diff::{Algorithm, Diff, InternedInput};
use napi::{JsString, bindgen_prelude::*};
use napi_derive::napi;
use parking_lot::Mutex;
use stencil_diff::{Change, HunkLine, Run, diff_line_tokens, line_tokens_utf16};
use xutf::{DecodeError, Incomplete, REPLACEMENT_CHARACTER};

use crate::{js, task};

/// UTF-16 code unit for `\n`.
const LF: u16 = 0x000a;

/// One jsdiff change object: a run of added, removed, or common tokens.
#[napi(object)]
pub struct DiffChange {
	/// Joined token text for this run (lines keep their `\n` terminators).
	pub value:   Utf16String,
	/// Number of tokens in this run.
	pub count:   u32,
	/// True when this run exists only in the new text.
	pub added:   bool,
	/// True when this run exists only in the old text.
	pub removed: bool,
}

/// A change run without its token text, for callers that only need counts.
#[napi(object)]
pub struct DiffRun {
	/// Number of tokens in this run.
	pub count:   u32,
	/// True when this run exists only in the new text.
	pub added:   bool,
	/// True when this run exists only in the old text.
	pub removed: bool,
}

/// One hunk of a unified diff, matching jsdiff `structuredPatch` hunks.
#[napi(object)]
pub struct PatchHunk {
	/// 1-based first line of the hunk in the old text.
	pub old_start: u32,
	/// Number of old-text lines covered by the hunk.
	pub old_lines: u32,
	/// 1-based first line of the hunk in the new text.
	pub new_start: u32,
	/// Number of new-text lines covered by the hunk.
	pub new_lines: u32,
	/// Hunk body: `+`/`-`/` `-prefixed lines without trailing newlines, plus
	/// `\ No newline at end of file` markers where applicable.
	pub lines:     Vec<Utf16String>,
}

/// One side of a streamed line diff.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum DiffSide {
	/// Original/base text.
	Old,
	/// Updated/target text.
	New,
}

/// Observable ingestion state for [`DiffStream`].
#[napi(object)]
pub struct DiffStreamProgress {
	/// Complete old-side lines available for rendering.
	pub old_lines:           u32,
	/// Complete new-side lines available for rendering.
	pub new_lines:           u32,
	/// Leading complete lines proven equal on both sides.
	pub stable_common_lines: u32,
	/// Whether old-side ingestion has finished.
	pub old_done:            bool,
	/// Whether new-side ingestion has finished.
	pub new_done:            bool,
	/// Whether either side contains a NUL byte/code unit.
	pub binary:              bool,
	/// Whether either native file exceeded its caller-provided size limit.
	pub too_large:           bool,
}

/// Line-diff output produced when a [`DiffStream`] finishes.
#[napi(object)]
pub struct DiffStreamResult {
	/// Line-token Myers runs used to align the complete files.
	pub runs:             Vec<DiffRun>,
	/// Unified hunks for the requested context.
	pub hunks:            Vec<PatchHunk>,
	/// Whether the old text ends in a newline.
	pub old_ends_newline: bool,
	/// Whether the new text ends in a newline.
	pub new_ends_newline: bool,
}

// ═══════════════════════════════════════════════════════════════════════════
// Line diff
// ═══════════════════════════════════════════════════════════════════════════

/// Line diff with jsdiff `diffLines(oldText, newText)` semantics (default
/// options). Change values keep line terminators, and common runs are joined
/// from the new text.
#[napi]
pub fn diff_lines(old_text: JsString, new_text: JsString) -> Result<Vec<DiffChange>> {
	let old_text = js::utf16(old_text)?;
	let new_text = js::utf16(new_text)?;
	Ok(diff_lines_impl(&old_text, &new_text))
}

fn diff_lines_impl(old_text: &[u16], new_text: &[u16]) -> Vec<DiffChange> {
	let old = line_tokens_utf16(old_text);
	let new = line_tokens_utf16(new_text);
	let runs = diff_line_tokens(&old, &new);
	stencil_diff::build_changes(&runs, &old, &new, |tokens| tokens.concat())
		.into_iter()
		.map(diff_change)
		.collect()
}

fn diff_change(change: Change<Vec<u16>>) -> DiffChange {
	DiffChange {
		value:   change.value.into(),
		count:   change.count,
		added:   change.added,
		removed: change.removed,
	}
}

/// Diff `oldText.split("\n")` against `newText.split("\n")` with jsdiff
/// `diffArrays` semantics (exact code-unit equality, empty lines preserved),
/// returning only run lengths.
///
/// Callers that map line numbers — like hashline recovery — need the counts,
/// not another copy of the text.
#[napi]
pub fn diff_line_runs(old_text: JsString, new_text: JsString) -> Result<Vec<DiffRun>> {
	let old_text = js::utf16(old_text)?;
	let new_text = js::utf16(new_text)?;
	let old = split_lines(&old_text);
	let new = split_lines(&new_text);
	Ok(diff_runs(diff_line_tokens(&old, &new)))
}

/// [`diff_line_runs`] bounded to `max_edits` added or removed lines.
///
/// Returns `null` once the edit script needs more. An exact diff of a
/// wholesale rewrite takes time quadratic in its size; this one stops after
/// `O((N + M) · max_edits)`, for callers that can treat such a rewrite as one
/// replaced block.
#[napi]
pub fn diff_line_runs_within(
	old_text: JsString,
	new_text: JsString,
	max_edits: u32,
) -> Result<Option<Vec<DiffRun>>> {
	let old_text = js::utf16(old_text)?;
	let new_text = js::utf16(new_text)?;
	let old = split_lines(&old_text);
	let new = split_lines(&new_text);
	Ok(stencil_diff::diff_line_tokens_bounded(&old, &new, max_edits as usize).map(diff_runs))
}

/// Unlike `diffLines`, `text.split("\n")` always includes the final field.
fn split_lines(text: &[u16]) -> Vec<&[u16]> {
	text.split(|&unit| unit == LF).collect()
}

fn diff_runs(runs: Vec<Run>) -> Vec<DiffRun> {
	runs
		.into_iter()
		.map(|run| DiffRun { count: run.count, added: run.added, removed: run.removed })
		.collect()
}

// ═══════════════════════════════════════════════════════════════════════════
// Streaming line diff
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Default)]
struct StreamSide {
	text:      Vec<u16>,
	line_ends: Vec<usize>,
	/// A UTF-8 character the last chunk cut off, for the next to complete.
	held_utf8: Option<Incomplete>,
	started:   bool,
	reading:   bool,
	done:      bool,
	binary:    bool,
	too_large: bool,
}

impl StreamSide {
	fn append_units(&mut self, units: &[u16]) {
		let start = self.text.len();
		self.text.extend_from_slice(units);
		self.binary |= units.contains(&0);
		for (offset, unit) in units.iter().enumerate() {
			if *unit == LF {
				self.line_ends.push(start + offset + 1);
			}
		}
	}

	fn append_text(&mut self, chunk: JsString<'_>) -> Result<()> {
		self.ensure_pushable()?;
		let span = js::utf16_append(chunk, &mut self.text)?;
		self.binary |= self.text[span.clone()].contains(&0);
		for offset in span {
			if self.text[offset] == LF {
				self.line_ends.push(offset + 1);
			}
		}
		Ok(())
	}

	fn append_bytes(&mut self, chunk: &[u8]) -> Result<()> {
		self.ensure_pushable()?;
		self.append_utf8(chunk);
		Ok(())
	}

	fn ensure_pushable(&mut self) -> Result<()> {
		if self.done {
			return Err(Error::from_reason("Cannot push to a finished diff side"));
		}
		if self.reading {
			return Err(Error::from_reason("Cannot push while a native file read is active"));
		}
		self.started = true;
		Ok(())
	}

	/// Decodes `bytes` onto the text, malformed sequences as U+FFFD, holding a
	/// character they cut off for the next chunk.
	fn append_utf8(&mut self, mut bytes: &[u8]) {
		self.binary |= bytes.contains(&0);
		let mut decoded = Vec::with_capacity(bytes.len() + 1);
		if let Some(mut held) = self.held_utf8.take() {
			let Some((completed, rest)) = held.try_complete(bytes) else {
				self.held_utf8 = Some(held);
				return;
			};
			decoded.extend(completed.unwrap_or(REPLACEMENT_CHARACTER).encode_utf16());
			bytes = rest;
		}
		loop {
			let (valid, rest) = match xutf::decode(bytes) {
				Ok(text) => (text, None),
				Err(DecodeError::Invalid { valid_prefix, remaining_input, .. }) => {
					(valid_prefix, Some(remaining_input))
				},
				Err(DecodeError::Incomplete { valid_prefix, incomplete_suffix }) => {
					self.held_utf8 = Some(incomplete_suffix);
					(valid_prefix, None)
				},
			};
			decoded.extend(valid.encode_utf16());
			let Some(rest) = rest else { break };
			decoded.push(char::REPLACEMENT_CHARACTER as u16);
			bytes = rest;
		}
		self.append_units(&decoded);
	}

	fn finish(&mut self) {
		if self.done {
			return;
		}
		if self.held_utf8.take().is_some() {
			// The stream ends in the middle of a character.
			self.append_units(&[char::REPLACEMENT_CHARACTER as u16]);
		}
		if !self.text.is_empty() && self.text.last() != Some(&LF) {
			self.line_ends.push(self.text.len());
		}
		self.done = true;
		self.reading = false;
	}

	fn line(&self, index: usize) -> &[u16] {
		let start = index
			.checked_sub(1)
			.map_or(0, |previous| self.line_ends[previous]);
		&self.text[start..self.line_ends[index]]
	}

	fn display_line(&self, index: usize) -> Utf16String {
		let line = self.line(index);
		let end = line
			.len()
			.saturating_sub(usize::from(line.last() == Some(&LF)));
		line[..end].to_vec().into()
	}
}

#[derive(Default)]
struct DiffStreamState {
	old:           StreamSide,
	new:           StreamSide,
	stable_common: usize,
}

impl DiffStreamState {
	const fn side(&self, side: DiffSide) -> &StreamSide {
		match side {
			DiffSide::Old => &self.old,
			DiffSide::New => &self.new,
		}
	}

	const fn side_mut(&mut self, side: DiffSide) -> &mut StreamSide {
		match side {
			DiffSide::Old => &mut self.old,
			DiffSide::New => &mut self.new,
		}
	}

	fn update_stable_common(&mut self) {
		let available = self.old.line_ends.len().min(self.new.line_ends.len());
		while self.stable_common < available
			&& self.old.line(self.stable_common) == self.new.line(self.stable_common)
		{
			self.stable_common += 1;
		}
	}

	const fn progress(&self) -> DiffStreamProgress {
		DiffStreamProgress {
			old_lines:           self.old.line_ends.len() as u32,
			new_lines:           self.new.line_ends.len() as u32,
			stable_common_lines: self.stable_common as u32,
			old_done:            self.old.done,
			new_done:            self.new.done,
			binary:              self.old.binary || self.new.binary,
			too_large:           self.old.too_large || self.new.too_large,
		}
	}
}

/// Incrementally ingests old/new text and computes a line diff on a worker
/// thread once both sides finish, with the limits of
/// [`structured_patch_hunks`].
///
/// Complete lines are observable during ingestion. Only equal leading lines
/// are declared stable before EOF; future input can change Myers alignment
/// after the first mismatch.
#[derive(Default)]
#[napi]
pub struct DiffStream {
	state: Arc<Mutex<DiffStreamState>>,
}

#[napi]
impl DiffStream {
	/// Create an empty two-sided stream.
	#[napi(constructor)]
	pub fn new() -> Self {
		Self::default()
	}

	/// Append a JavaScript text chunk to one side.
	#[napi]
	pub fn push(&self, side: DiffSide, chunk: JsString) -> Result<DiffStreamProgress> {
		let mut state = self.state.lock();
		state.side_mut(side).append_text(chunk)?;
		state.update_stable_common();
		Ok(state.progress())
	}

	/// Append a UTF-8 subprocess/file chunk without a JS string conversion.
	#[napi]
	pub fn push_bytes(&self, side: DiffSide, chunk: Uint8Array) -> Result<DiffStreamProgress> {
		let mut state = self.state.lock();
		state.side_mut(side).append_bytes(&chunk)?;
		state.update_stable_common();
		Ok(state.progress())
	}

	/// Mark one side complete; an unfinished final line then becomes visible.
	#[napi]
	pub fn finish_side(&self, side: DiffSide) -> Result<DiffStreamProgress> {
		let mut state = self.state.lock();
		if state.side(side).reading {
			return Err(Error::from_reason(
				"Cannot finish a side while its native file read is active",
			));
		}
		state.side_mut(side).finish();
		state.update_stable_common();
		Ok(state.progress())
	}

	/// Mark one side too large and complete without further ingestion.
	#[napi]
	pub fn mark_too_large(&self, side: DiffSide) -> DiffStreamProgress {
		let mut state = self.state.lock();
		let stream = state.side_mut(side);
		stream.too_large = true;
		stream.finish();
		state.update_stable_common();
		state.progress()
	}

	/// Current ingestion state.
	#[napi]
	pub fn progress(&self) -> DiffStreamProgress {
		self.state.lock().progress()
	}

	/// Complete display lines from `from`, excluding newline terminators.
	#[napi]
	pub fn lines(&self, side: DiffSide, from: u32, limit: Option<u32>) -> Vec<Utf16String> {
		let state = self.state.lock();
		let stream = state.side(side);
		let start = (from as usize).min(stream.line_ends.len());
		let end = start
			.saturating_add(limit.map_or(usize::MAX, |value| value as usize))
			.min(stream.line_ends.len());
		(start..end)
			.map(|index| stream.display_line(index))
			.collect()
	}

	/// Snapshot all ingested text for one side.
	#[napi]
	pub fn text(&self, side: DiffSide) -> Utf16String {
		self.state.lock().side(side).text.clone().into()
	}

	/// Read a filesystem path directly into one side on the native worker pool.
	///
	/// JavaScript can poll [`DiffStream::progress`] and [`DiffStream::lines`]
	/// while this promise is pending; file bytes never need to cross into JS
	/// and back into the differ.
	#[napi]
	pub fn open_file(
		&self,
		side: DiffSide,
		path: JsString,
		max_bytes: Option<u32>,
		signal: Option<Unknown>,
	) -> Result<task::Promise<DiffStreamProgress>> {
		let path = PathBuf::from(js::utf8(path)?.to_string());
		{
			let mut state = self.state.lock();
			let stream = state.side_mut(side);
			if stream.started || stream.done {
				return Err(Error::from_reason("Diff side has already started"));
			}
			stream.started = true;
			stream.reading = true;
		}
		let state = Arc::clone(&self.state);
		let cancel = task::CancelToken::new(None, signal);
		Ok(task::blocking("diff.open_file", cancel, move |ct| {
			let result = read_file_into_stream(&state, side, &path, max_bytes.map(u64::from), &ct);
			let mut locked = state.lock();
			locked.side_mut(side).reading = false;
			if result.is_err() {
				locked.side_mut(side).done = true;
			}
			locked.update_stable_common();
			let progress = locked.progress();
			drop(locked);
			result?;
			Ok(progress)
		}))
	}

	/// Compute line runs and unified hunks off the JavaScript thread.
	#[napi]
	pub fn finish(&self, context: Option<u32>) -> Result<task::Promise<DiffStreamResult>> {
		let state = self.state.lock();
		if !state.old.done || !state.new.done {
			return Err(Error::from_reason("Both diff sides must finish before computing the result"));
		}
		let old = state.old.text.clone();
		let new = state.new.text.clone();
		drop(state);
		Ok(task::blocking("diff.finish", (), move |_| Ok(stream_result(&old, &new, context))))
	}
}

fn read_file_into_stream(
	state: &Arc<Mutex<DiffStreamState>>,
	side: DiffSide,
	path: &PathBuf,
	max_bytes: Option<u64>,
	cancel: &task::CancelToken,
) -> Result<()> {
	let mut file = File::open(path).map_err(|error| {
		Error::from_reason(format!("Failed to open streamed file {}: {error}", path.display()))
	})?;
	let size = file
		.metadata()
		.map_err(|error| {
			Error::from_reason(format!("Failed to inspect streamed file {}: {error}", path.display()))
		})?
		.len();
	if max_bytes.is_some_and(|limit| size > limit) {
		let mut locked = state.lock();
		let stream = locked.side_mut(side);
		stream.too_large = true;
		stream.finish();
		locked.update_stable_common();
		return Ok(());
	}

	let mut buffer = vec![0u8; 64 * 1024];
	loop {
		cancel.heartbeat()?;
		let read = file.read(&mut buffer).map_err(|error| {
			Error::from_reason(format!("Failed to read streamed file {}: {error}", path.display()))
		})?;
		if read == 0 {
			break;
		}
		let mut locked = state.lock();
		locked.side_mut(side).append_utf8(&buffer[..read]);
		locked.update_stable_common();
		if locked.side(side).binary {
			break;
		}
	}
	let mut locked = state.lock();
	locked.side_mut(side).finish();
	locked.update_stable_common();
	Ok(())
}

fn stream_result(old_text: &[u16], new_text: &[u16], context: Option<u32>) -> DiffStreamResult {
	let (hunks, runs) = hunks_and_runs(old_text, new_text, context);
	DiffStreamResult {
		runs: diff_runs(runs),
		hunks,
		old_ends_newline: old_text.last() == Some(&LF),
		new_ends_newline: new_text.last() == Some(&LF),
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Structured patch
// ═══════════════════════════════════════════════════════════════════════════

/// Unified-diff hunks with jsdiff
/// `structuredPatch(_, _, oldText, newText, _, _, { context }).hunks`
/// semantics. `context` defaults to 4 like jsdiff.
///
/// Past 5,120 added plus removed lines, the hunks still turn the old text into
/// the new one, but they can differ from jsdiff's. Files with moved or repeated
/// blocks can then show noticeably more changed lines, and distant edits in
/// them can end up in one hunk.
#[napi]
pub fn structured_patch_hunks(
	old_text: JsString,
	new_text: JsString,
	context: Option<u32>,
) -> Result<Vec<PatchHunk>> {
	let old_text = js::utf16(old_text)?;
	let new_text = js::utf16(new_text)?;
	Ok(hunks_and_runs(&old_text, &new_text, context).0)
}

/// Most added plus removed lines [`line_runs`] diffs exactly.
const MAX_EXACT_EDITS: usize = 5_120;

/// Line runs matching jsdiff up to [`MAX_EXACT_EDITS`]. The exact diff takes
/// time quadratic in the edits, so larger ones use a Myers diff with cost
/// limits like git's.
fn line_runs(old: &[&[u16]], new: &[&[u16]]) -> Vec<Run> {
	let mut input = InternedInput::default();
	input.update_before(old.iter().copied());
	input.update_after(new.iter().copied());
	// Most large rewrites are known to be past the limit without the exact diff.
	if min_edits(&input) <= MAX_EXACT_EDITS
		&& let Some(runs) =
			stencil_diff::diff_line_tokens_bounded(&input.before, &input.after, MAX_EXACT_EDITS)
	{
		return runs;
	}
	cost_limited_runs(&input)
}

/// A lower bound on the added plus removed lines of any diff: how often each
/// line occurs more on one side than on the other.
fn min_edits(input: &InternedInput<&[u16]>) -> usize {
	let mut surplus = vec![0_i32; input.interner.num_tokens() as usize];
	for token in &input.before {
		surplus[token.0 as usize] += 1;
	}
	for token in &input.after {
		surplus[token.0 as usize] -= 1;
	}
	surplus
		.iter()
		.map(|count| count.unsigned_abs() as usize)
		.sum()
}

fn cost_limited_runs(input: &InternedInput<&[u16]>) -> Vec<Run> {
	let mut runs = Vec::new();
	let mut push = |count: u32, added, removed| {
		if count > 0 {
			runs.push(Run { count, added, removed });
		}
	};
	let mut old_pos = 0;
	for hunk in Diff::compute(Algorithm::Myers, input).hunks() {
		push(hunk.before.start - old_pos, false, false);
		push(hunk.before.end - hunk.before.start, false, true);
		push(hunk.after.end - hunk.after.start, true, false);
		old_pos = hunk.before.end;
	}
	push(input.before.len() as u32 - old_pos, false, false);
	runs
}

fn hunks_and_runs(
	old_text: &[u16],
	new_text: &[u16],
	context: Option<u32>,
) -> (Vec<PatchHunk>, Vec<Run>) {
	let old = line_tokens_utf16(old_text);
	let new = line_tokens_utf16(new_text);
	let runs = line_runs(&old, &new);
	let hunks = stencil_diff::structured_patch_hunk_rows(context, &old, &new, &runs)
		.into_iter()
		.map(|hunk| PatchHunk {
			old_start: hunk.old_start,
			old_lines: hunk.old_lines,
			new_start: hunk.new_start,
			new_lines: hunk.new_lines,
			lines:     hunk.lines.into_iter().map(patch_line).collect(),
		})
		.collect();
	(hunks, runs)
}

fn patch_line(line: HunkLine<'_, [u16]>) -> Utf16String {
	let (prefix, text) = match line {
		HunkLine::Context(text) => (b' ', text),
		HunkLine::Removed(text) => (b'-', text),
		HunkLine::Added(text) => (b'+', text),
		HunkLine::NoNewlineAtEof => {
			return "\\ No newline at end of file"
				.encode_utf16()
				.collect::<Vec<_>>()
				.into();
		},
	};
	let mut out = Vec::with_capacity(1 + text.len());
	out.push(u16::from(prefix));
	out.extend_from_slice(text);
	out.into()
}

// ═══════════════════════════════════════════════════════════════════════════
// Word diff
// ═══════════════════════════════════════════════════════════════════════════

/// Word diff with jsdiff `diffWords(oldText, newText)` semantics (default
/// options).
///
/// Tokens carry surrounding whitespace, equality ignores it, and the
/// post-pass dedupes whitespace across change boundaries.
#[napi]
pub fn diff_words(old_text: JsString, new_text: JsString) -> Result<Vec<DiffChange>> {
	let old_text = js::utf16(old_text)?;
	let new_text = js::utf16(new_text)?;
	Ok(diff_words_impl(&old_text, &new_text))
}

fn diff_words_impl(old_text: &[u16], new_text: &[u16]) -> Vec<DiffChange> {
	stencil_diff::word_changes_utf16(old_text, new_text, is_word_char)
		.into_iter()
		.map(diff_change)
		.collect()
}

/// Extend jsdiff's Latin class to keep words in other spaced scripts intact.
fn is_word_char(ch: char) -> bool {
	let cp = u32::from(ch);
	stencil_diff::is_word_char(ch)
		|| (!is_unspaced_script(cp) && (ch.is_alphanumeric() || is_word_mark(cp)))
}

/// Scripts written without spaces between words: Thai, Lao, Myanmar, Khmer,
/// the Tai scripts, CJK ideographs and symbols, kana, Bopomofo, and Yi.
const fn is_unspaced_script(cp: u32) -> bool {
	matches!(cp,
		0x0E00..=0x0EFF // Thai, Lao
		| 0x1000..=0x109F // Myanmar
		| 0x1780..=0x17FF // Khmer
		| 0x1950..=0x19FF // Tai Le, New Tai Lue, Khmer Symbols
		| 0x1A20..=0x1AAF // Tai Tham
		| 0x2E80..=0x2FDF // CJK and Kangxi radicals
		| 0x3000..=0x31FF // CJK symbols, kana, Bopomofo, kanbun
		| 0x3400..=0x4DBF // CJK Extension A
		| 0x4E00..=0x9FFF // CJK Unified Ideographs
		| 0xA000..=0xA4CF // Yi
		| 0xA9E0..=0xA9FF // Myanmar Extended-B
		| 0xAA60..=0xAADF // Myanmar Extended-A, Tai Viet
		| 0xF900..=0xFAFF // CJK Compatibility Ideographs
		| 0xFF66..=0xFF9F // halfwidth katakana
		| 0x16FE0..=0x16FFF // ideographic symbols
		| 0x1AFF0..=0x1B16F // kana supplements
		| 0x20000..=0x3FFFF) // CJK Extensions B and later
}

/// Combining marks and joiners that sit inside words but are not `Alphabetic`
/// (the std predicate behind [`char::is_alphanumeric`]): generic combining
/// diacritics, Cyrillic titlo marks, ZWNJ/ZWJ, the nukta and virama of the
/// Brahmic blocks U+0900–U+0D7F, and the Sinhala virama.
const fn is_word_mark(cp: u32) -> bool {
	matches!(cp,
		0x0300..=0x036F
		| 0x0483..=0x0489
		| 0x1AB0..=0x1AFF
		| 0x1DC0..=0x1DFF
		| 0x200C..=0x200D
		| 0x20D0..=0x20FF
		| 0xFE20..=0xFE2F
		| 0x0DCA) // Sinhala virama
		|| (matches!(cp, 0x0900..=0x0D7F) && matches!(cp & 0x7F, 0x3C | 0x4D))
}

#[cfg(test)]
mod tests {
	use super::*;

	fn u16s(text: &str) -> Vec<u16> {
		text.encode_utf16().collect()
	}

	#[test]
	fn line_tokens_keep_terminators_and_unpaired_surrogates() {
		let mut text = vec![b'a' as u16; 64];
		text.extend([0xd800, b'\r' as u16, LF, LF, b'z' as u16]);
		assert_eq!(
			line_tokens_utf16(&text),
			text.split_inclusive(|&unit| unit == LF).collect::<Vec<_>>()
		);
		let text = format!("{}\r\n\nz", "a".repeat(64));
		assert_eq!(stencil_diff::line_tokens(&text), text.split_inclusive('\n').collect::<Vec<_>>());
		assert!(line_tokens_utf16(&[]).is_empty());
		assert!(stencil_diff::line_tokens("").is_empty());
	}

	#[test]
	fn line_runs_are_exact_up_to_the_edit_limit() {
		let limited = |old: &[&[u16]], new: &[&[u16]]| {
			let mut input = InternedInput::default();
			input.update_before(old.iter().copied());
			input.update_after(new.iter().copied());
			cost_limited_runs(&input)
		};
		let lines: Vec<Vec<u16>> = (0..9_000).map(|i| u16s(&format!("line {i}\n"))).collect();
		// The two diffs align reordered lines differently.
		let old: Vec<&[u16]> = lines[..400].iter().map(Vec::as_slice).collect();
		let mut new: Vec<&[u16]> = (0..400).map(|i| old[i * 171 % 400]).collect();
		let reordered: u32 = diff_line_tokens(&old, &new)
			.iter()
			.filter(|run| run.added || run.removed)
			.map(|run| run.count)
			.sum();
		// Every line only the new side has costs exactly one more edit.
		let added = MAX_EXACT_EDITS - reordered as usize;
		new.extend(lines[400..400 + added].iter().map(Vec::as_slice));
		let exact = diff_line_tokens(&old, &new);
		assert_ne!(exact, limited(&old, &new));
		assert_eq!(line_runs(&old, &new), exact);

		new.push(&lines[400 + added]);
		assert_ne!(diff_line_tokens(&old, &new), limited(&old, &new));
		assert_eq!(line_runs(&old, &new), limited(&old, &new));
	}

	#[test]
	fn word_diff_dedupes_boundary_whitespace() {
		let words = |old: &str, new: &str| -> Vec<(String, bool, bool)> {
			diff_words_impl(&u16s(old), &u16s(new))
				.into_iter()
				.map(|change| {
					(String::from_utf16(&change.value).unwrap(), change.added, change.removed)
				})
				.collect()
		};
		assert_eq!(words("foo bar baz", "foo qux baz"), vec![
			("foo ".into(), false, false),
			("bar".into(), false, true),
			("qux".into(), true, false),
			(" baz".into(), false, false),
		]);
		// Asymmetric whitespace around replacement
		assert_eq!(words("foo  bar\tbaz", "foo   qux\t\tbaz"), vec![
			("foo  ".into(), false, false),
			("bar".into(), false, true),
			(" qux\t".into(), true, false),
			("\tbaz".into(), false, false),
		]);
		// Pure insertion between keeps
		assert_eq!(words("foo baz", "foo bar baz"), vec![
			("foo ".into(), false, false),
			("bar ".into(), true, false),
			("baz".into(), false, false),
		]);
		// Pure deletion between keeps, at start, and at end
		assert_eq!(words("foo bar baz", "foo baz"), vec![
			("foo ".into(), false, false),
			("bar ".into(), false, true),
			("baz".into(), false, false),
		]);
		assert_eq!(words("foo bar", "bar"), vec![
			("foo ".into(), false, true),
			("bar".into(), false, false),
		]);
		assert_eq!(words("foo bar", "foo"), vec![
			("foo".into(), false, false),
			(" bar".into(), false, true),
		]);
	}

	#[test]
	fn word_diff_keeps_non_latin_words_whole() {
		let changed = |old: &str, new: &str| -> Vec<(String, bool)> {
			diff_words_impl(&u16s(old), &u16s(new))
				.into_iter()
				.filter(|change| change.added || change.removed)
				.map(|change| (String::from_utf16(&change.value).unwrap(), change.added))
				.collect()
		};
		// Cyrillic, Greek, and Devanagari with a virama (not `Alphabetic`) inside
		// the word.
		assert_eq!(
			changed("Первый кот сидит у окна.", "Первый кит сидит у окна."),
			vec![("кот".into(), false), ("кит".into(), true),]
		);
		assert_eq!(changed("μια μικρή γάτα", "μια μεγάλη γάτα"), vec![
			("μικρή".into(), false),
			("μεγάλη".into(), true),
		]);
		assert_eq!(
			changed("नमस्ते दुनिया", "नमस्कार दुनिया"),
			vec![("नमस्ते".into(), false), ("नमस्कार".into(), true),]
		);
		// A decomposed accent stays in its word.
		assert_eq!(changed("le cafe\u{301}", "le cafe"), vec![
			("cafe\u{301}".into(), false),
			("cafe".into(), true),
		]);
		// Unspaced scripts stay one token per character.
		assert_eq!(changed("我喜欢猫", "我喜欢狗"), vec![
			("猫".into(), false),
			("狗".into(), true)
		]);
	}

	#[test]
	fn unpaired_surrogates_diff_as_distinct_content() {
		let old = [0x61, 0xd800, LF];
		let new = [0x61, 0xd801, LF];
		let shaped: Vec<(Vec<u16>, bool, bool)> = diff_lines_impl(&old, &new)
			.into_iter()
			.map(|change| (change.value.to_vec(), change.added, change.removed))
			.collect();
		assert_eq!(shaped, vec![(old.to_vec(), false, true), (new.to_vec(), true, false)]);
	}

	#[test]
	fn word_scan_keeps_lone_surrogate_before_astral_pair_separate() {
		let old: Vec<u16> = [0xd800, 0xd83d, 0xde80].to_vec();
		let new: Vec<u16> = [0xd800, 0x78].to_vec();
		let shaped: Vec<(Vec<u16>, bool, bool)> = diff_words_impl(&old, &new)
			.into_iter()
			.map(|change| (change.value.to_vec(), change.added, change.removed))
			.collect();
		assert_eq!(shaped, vec![
			(vec![0xd800], false, false),
			(vec![0xd83d, 0xde80], false, true),
			(vec![0x78], true, false),
		]);
	}

	#[test]
	fn stream_progress_exposes_only_stable_complete_prefix() {
		let mut state = DiffStreamState::default();
		state.old.append_units(&u16s("same\nold"));
		state.new.append_units(&u16s("same\nnew"));
		state.update_stable_common();
		assert_eq!(state.progress().stable_common_lines, 1);
		assert_eq!(state.progress().old_lines, 1);
		assert_eq!(state.progress().new_lines, 1);

		state.old.finish();
		state.new.finish();
		state.update_stable_common();
		assert_eq!(state.progress().stable_common_lines, 1);
		assert_eq!(state.progress().old_lines, 2);
		assert_eq!(state.progress().new_lines, 2);
	}

	#[test]
	fn stream_utf8_decoder_preserves_code_points_split_across_chunks() {
		let mut side = StreamSide::default();
		let bytes = "a🚀b\n".as_bytes();
		side.append_utf8(&bytes[..3]);
		side.append_utf8(&bytes[3..5]);
		side.append_utf8(&bytes[5..]);
		side.finish();
		assert_eq!(String::from_utf16(&side.text).unwrap(), "a🚀b\n");
		assert_eq!(side.line_ends.len(), 1);
	}

	#[test]
	fn streamed_result_matches_exact_hunk_builder() {
		let old = u16s("a\nb\nc\n");
		let new = u16s("a\nx\nc\n");
		let result = stream_result(&old, &new, Some(3));
		assert_eq!(result.hunks.len(), 1);
		assert_eq!(result.runs.iter().map(|run| run.count).sum::<u32>(), 4);
		let streamed_lines: Vec<Vec<u16>> = result.hunks[0]
			.lines
			.iter()
			.map(|line| line.to_vec())
			.collect();
		assert_eq!(streamed_lines, [u16s(" a"), u16s("-b"), u16s("+x"), u16s(" c")]);
	}

	#[test]
	fn native_file_stream_reads_without_js_text_round_trip() {
		let path = std::env::temp_dir().join(format!(
			"pi-native-diff-stream-{}-{}.txt",
			std::process::id(),
			std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.unwrap()
				.as_nanos()
		));
		std::fs::write(&path, "first\nsecond\n").unwrap();
		let state = Arc::new(Mutex::new(DiffStreamState::default()));
		read_file_into_stream(
			&state,
			DiffSide::New,
			&path,
			Some(1024),
			&task::CancelToken::default(),
		)
		.unwrap();
		let locked = state.lock();
		assert_eq!(String::from_utf16(&locked.new.text).unwrap(), "first\nsecond\n");
		assert_eq!(locked.new.line_ends.len(), 2);
		drop(locked);
		std::fs::remove_file(path).unwrap();
	}
}
