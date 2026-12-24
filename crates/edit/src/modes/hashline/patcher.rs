//! Section staging: prepare/commit split (`packages/hashline/src/patcher.ts` +
//! `coding-agent/src/edit/hashline/execute.ts`).

use std::{
	borrow::Cow,
	collections::{BTreeSet, HashMap},
	sync::Arc,
};

use super::{
	apply::{ApplyOptions, EmptyPaste, apply_edits},
	block::{Unresolved, has_block_edit, resolve_block_edits},
	clipboard::validate_clipboard_sequence,
	input::{Parsed, Patch, PatchSection},
	messages::{
		HEADTAIL_DRIFT_WARNING, anchored_context_lines, format_context_rows, in_range_lines,
		path_recovered_from_tag_message, stale_unseen_lines_message, unseen_lines_message,
		unverified_wide_lines_message, wide_unseen_lines_message,
	},
	mismatch::{
		MismatchDetails, compact_mismatch_message, format_header_only_message,
		format_mismatch_message, mismatch_context_lines, mismatch_rejection,
		tag_from_other_file_error, tag_path_missing_error,
	},
	parser::ParseFailure,
	recovery::{RecoveryArgs, Relocation, current_line_map, relocate_lines, try_recover},
	types::{ApplyResult, BlockOpKind, BlockResolution, Edit, FileOp},
};
use crate::{
	diff_string::{BlockContextSource, generate_diff_string},
	engine::{FileOp as EngineFileOp, HeaderKind, Location, Resolved, StagedFile},
	error::{EditError, Rejection},
	files::FileSource,
	store::{Clipboard, EditStore, Snapshot, file_hash, payload_hash},
};

const SEEN_LINE_REVEAL_CAP: usize = 40;
/// Most rows an unseen-lines reply prints with their context; past it the reply
/// shows the unseen lines alone.
const SEEN_LINE_REVEAL_ROW_CAP: usize = 2 * SEEN_LINE_REVEAL_CAP;
const SEEN_LINE_REVEAL_MAX_COLUMNS: usize = 512;

#[allow(
	clippy::suspicious_operation_groupings,
	reason = "span start is compared to the authored start line"
)]
fn parse_with_range_diagnostics(
	section: &PatchSection,
	files: &mut dyn FileSource,
) -> Result<Parsed, EditError> {
	match section.parse_body(false) {
		Ok(parsed) => Ok(parsed),
		Err(ParseFailure::InvalidAbsoluteRange(error)) => {
			let enriched = files.read(&section.path).ok().and_then(|read| {
				super::block::native_block_resolver(&section.path, &read.text, error.start_line)
					.filter(|span| span.start == error.start_line && span.end > span.start)
					.map(|span| error.with_block(span))
			});
			Err(ParseFailure::InvalidAbsoluteRange(enriched.unwrap_or(error)).into())
		},
		Err(error) => Err(error.into()),
	}
}

/// Diagnostic for a clean, byte-identical hashline apply.
pub fn no_change_diagnostic(path: &str) -> String {
	format!(
		"Edits to {path} parsed and applied cleanly, but produced no change: your body row(s) are \
		 byte-identical to the file at the targeted lines. The bug is somewhere else — re-read the \
		 file before issuing another edit. Do NOT widen the payload or add lines; verify the anchor \
		 first."
	)
}

/// Escalated diagnostic for a repeated identical no-op payload.
pub fn no_change_loop_diagnostic(path: &str, count: u32) -> String {
	format!(
		"STOP. Edits to {path} have been a byte-identical no-op {count} times in a row — the patch \
		 body matches the file at the targeted lines and the soft hint did not break the cycle. \
		 Cease re-issuing this payload. Either the intended change is already on disk (move on), or \
		 your anchor is wrong (re-read the file with `read` to observe the current line numbers and \
		 tag, then author a different edit). This exact payload will keep being rejected until it \
		 changes."
	)
}

fn has_anchor_scoped_edit(edits: &[Edit]) -> bool {
	edits.iter().any(|edit| match edit {
		Edit::Delete { .. } | Edit::Block { .. } | Edit::Cut { .. } => true,
		Edit::Paste { at, .. } => match at {
			super::types::PasteTarget::Span { .. } => true,
			super::types::PasteTarget::Gap { cursor } => matches!(
				cursor,
				super::types::Cursor::BeforeAnchor(_) | super::types::Cursor::AfterAnchor(_)
			),
		},
		Edit::Insert { cursor, .. } => matches!(
			cursor,
			super::types::Cursor::BeforeAnchor(_) | super::types::Cursor::AfterAnchor(_)
		),
	})
}

/// A tag reply for `section`: its header names `expected`, which is not the
/// tag of `normalized`. Nothing is recorded until the reply settles.
pub(crate) fn mismatch(
	section: &PatchSection,
	canonical: &Location,
	normalized: &str,
	expected: &str,
	store: &EditStore,
) -> TagReply {
	let actual = file_hash(normalized);
	let file_lines: Vec<String> = normalized.split('\n').map(str::to_owned).collect();
	let authored_anchors = section.collect_anchor_lines().unwrap_or_default();
	let previous = store.by_hash(canonical, expected);
	// Anchors marked `*` in the reply: where the anchored lines sit now.
	let mut anchor_lines = Vec::new();
	let mut moved_anchors = Vec::new();
	let mut changed_anchors = Vec::new();
	let mut removed_anchors = Vec::new();
	// Authored numbers whose line now sits elsewhere: under the current tag
	// they name a different row, so a resend reusing them would edit it.
	let mut withheld = BTreeSet::new();
	match &previous {
		// A stale tag this session issued names the content the anchors were
		// numbered against, so show the rows where those lines sit now, not the
		// rows that now hold the old numbers.
		Some(previous) => {
			let relocated = relocate_lines(&previous.text, normalized, &authored_anchors);
			for (&old, relocation) in authored_anchors.iter().zip(relocated) {
				match relocation {
					Relocation::Exact(new) => {
						anchor_lines.push(new);
						if new != old {
							moved_anchors.push((old, new));
							withheld.insert(old);
						}
					},
					// Rewritten: the rows nearest to where the line was are
					// shown. When that is the old number itself (a rewrite in
					// place), the reply prints the rewrite in full, so it counts
					// as seen like any printed row.
					Relocation::Changed(near) => {
						changed_anchors.push((old, near));
						if near != old {
							withheld.insert(old);
						}
					},
					// Removed: even when a neighbour slid into the old number,
					// that row is an unrelated line.
					Relocation::Removed(near) => {
						removed_anchors.push((old, near));
						withheld.insert(old);
					},
				}
			}
			anchor_lines.sort_unstable();
			anchor_lines.dedup();
			for line in &anchor_lines {
				withheld.remove(line);
			}
		},
		None => anchor_lines = authored_anchors,
	}
	// When the tag isn't from this exact path, list the other paths in this
	// session that *did* issue the same tag — so the rejection can name the
	// file the tag was actually for and the model doesn't follow a wrong-tree
	// suggestion.
	let tag_origin_paths = tag_origin_paths(store, canonical, expected);
	// Whether the session already displayed the rows this edit changes: then
	// the reply's short wording is all a joined reply needs.
	let compact = edited_lines_seen(store, canonical, normalized, section);
	// A tag this path issued but no longer retains gets the stale-tag reply
	// only when no other read file holds it. Otherwise the tag may have been
	// pasted from that file, and the other-file reply names it. Both checks run
	// before the reply records the current version: issuing its tag can evict
	// the oldest tag the path remembers, which may be the one this edit names.
	let hash_recognized =
		previous.is_some() || (tag_origin_paths.is_empty() && store.issued_hash(canonical, expected));
	// The reply hands back the current tag. Its full wording prints the rows
	// around each anchor, minus the withheld authored numbers: a shift of one
	// or two keeps them inside the printed window. Its short wording prints
	// the anchors alone. Rows count as seen only once printed, so the reply
	// records the file when its wording is final, with exactly those.
	let surrounding_rows = mismatch_context_lines(
		&anchor_lines,
		changed_anchors.iter().chain(&removed_anchors),
		file_lines.len(),
	)
	.difference(&withheld)
	.copied()
	.collect::<Vec<u32>>();
	let anchors = in_range_lines(&anchor_lines, file_lines.len())
		.into_iter()
		.collect::<Vec<u32>>();
	let details = MismatchDetails {
		path: Some(section.path.clone()),
		expected_file_hash: expected.to_owned(),
		actual_file_hash: actual,
		file_lines,
		anchor_lines,
		moved_anchors,
		changed_anchors,
		removed_anchors,
		hash_recognized,
		anchors_relocated: previous.is_some(),
		tag_origin_paths,
	};
	let compact = compact
		.then(|| compact_mismatch_message(&details))
		.flatten();
	TagReply { path: canonical.clone(), compact, anchors, surrounding_rows, details }
}

/// A tag reply, built during the walk over the sections and settled once
/// that walk is over.
pub(crate) struct TagReply {
	/// The file the reply answers.
	path:             Location,
	/// The rows the edit changes, in range: what the short wording prints.
	anchors:          Vec<u32>,
	/// Those rows and the rows around them: what the full wording prints.
	surrounding_rows: Vec<u32>,
	/// The short wording, when the session already displayed the edited rows.
	compact:          Option<String>,
	details:          MismatchDetails,
}

impl TagReply {
	/// The reply as its caller gets it. Alone, it keeps the rows around the
	/// edited ones; `joined` with other replies, only the rows the edit changes
	/// when the session already displayed them. The file is recorded with
	/// exactly the rows the wording printed, so that a resend under the tag it
	/// hands back passes the seen-line guard for those rows and no others.
	pub(crate) fn settle(self, store: &EditStore, joined: bool) -> EditError {
		let short = joined && self.compact.is_some();
		let printed = if short {
			self.anchors
		} else {
			self.surrounding_rows
		};
		record_reply_provenance(store, &self.path, &self.details.file_lines.join("\n"), || printed);
		let message = match self.compact {
			Some(compact) if short => compact,
			_ => format_mismatch_message(&self.details),
		};
		EditError::rejected(mismatch_rejection(&self.details), message)
	}
}

/// Why a section did not stage.
pub(crate) enum Unstaged {
	/// A tag reply. It hands back the file's current tag, which no caller held
	/// when it wrote the call, so a later section under that tag did not paste
	/// it from this file: the store hears of the tag only once the walk is
	/// over, or that section would be refused as another file's.
	Tag(Box<TagReply>),
	/// A failure as raised, with the file whose current tag its reply hands
	/// back, recorded once the walk is over for the same reason.
	Error { error: EditError, provenance: Option<PendingProvenance> },
	/// A second section for a file an earlier section claimed.
	Duplicate(EditError),
}

impl From<EditError> for Unstaged {
	fn from(error: EditError) -> Self {
		Self::Error { error, provenance: None }
	}
}

impl From<TagReply> for Unstaged {
	fn from(reply: TagReply) -> Self {
		Self::Tag(Box::new(reply))
	}
}

impl Unstaged {
	/// The failure as the caller gets it, its reply having recorded the file
	/// whose current tag that reply hands back.
	pub(crate) fn settle(self, store: &EditStore, joined: bool) -> EditError {
		match self {
			Self::Tag(reply) => reply.settle(store, joined),
			Self::Error { error, provenance } => {
				if let Some(provenance) = provenance {
					provenance.record(store);
				}
				error
			},
			Self::Duplicate(error) => error,
		}
	}
}

/// Whether the session already displayed every line `section` edits in
/// `text`, the file's current content. Those lines are what the seen-line
/// guard checks for a resend, so the tag alone lets it through: a reply joined
/// with other files' need not print them again.
///
/// Only a snapshot that records displayed rows can say so. One with an empty
/// set is content the session wrote, which it knows whole. One with no set
/// says nothing: `grep` keeps one for a file whose rows it dropped.
///
/// The authored anchors are exactly the guarded lines unless a deferred block
/// op (`PUT N*:`) replaces a span only the file's text determines; such a
/// section keeps its full reply.
fn edited_lines_seen(
	store: &EditStore,
	canonical: &Location,
	text: &str,
	section: &PatchSection,
) -> bool {
	let Ok(edits) = section.edits() else {
		return false;
	};
	if has_block_edit(edits) {
		return false;
	}
	let Ok(anchors) = section.collect_anchor_lines() else {
		return false;
	};
	!anchors.is_empty()
		&& store.by_content(canonical, text).is_some_and(|snapshot| {
			snapshot
				.seen_lines
				.as_ref()
				.is_some_and(|seen| seen.is_empty() || anchors.iter().all(|line| seen.contains(line)))
		})
}

/// Paths other than `canonical` this session issued `tag` for, sorted and
/// deduplicated (the store lists one entry per retained version).
fn tag_origin_paths(store: &EditStore, canonical: &Location, tag: &str) -> Vec<String> {
	let mut paths: Vec<String> = store
		.paths_with_hash(tag)
		.into_iter()
		.filter(|path| path != canonical)
		.map(|path| path.display().into_owned())
		.collect();
	paths.sort();
	paths.dedup();
	paths
}

/// Answer input that is only a section header (no ops) with the file's
/// current tag, as an unknown tag would get.
pub fn header_only_error(path: &str, files: &mut dyn FileSource) -> EditError {
	let resolved = match files.resolve(path, false) {
		Ok(resolved) => resolved,
		Err(err) => return err,
	};
	match files.try_read(&resolved) {
		Ok(Some(read)) => EditError::rejected(
			Rejection::HeaderOnly,
			format_header_only_message(path, &file_hash(&read.text)),
		),
		Ok(None) => EditError::rejected(
			Rejection::FileNotFound,
			format!("File not found: {path}. Use the write tool to create new files."),
		),
		Err(err) => err,
	}
}

/// Minimum trimmed length, in chars, for a current-content line to count as
/// targeting evidence. Short closers (`}`, `});`) repeat everywhere; accepting
/// on those would let stale anchors through.
const SHIFT_RESCUE_EVIDENCE_MIN_CHARS: usize = 8;

/// One replacement op's anchors plus its payload body lines.
struct ReplaceGroup {
	anchors: Vec<u32>,
	body:    Vec<String>,
}

/// Group a section's replacement ops. The parser lowers `PUT a.=b:` to a run
/// of replacement inserts immediately followed by the consumed lines' deletes,
/// so each insert-run/delete-run pair is one op. Pure insertions and cuts
/// carry no replaced content to evidence against, so they form no group.
fn replace_groups(section: &PatchSection) -> Result<Vec<ReplaceGroup>, EditError> {
	let edits = section.edits()?;
	let mut groups = Vec::new();
	let mut cursor = 0;
	while cursor < edits.len() {
		let mut body = Vec::new();
		while let Some(Edit::Insert { text, replacement: true, .. }) = edits.get(cursor) {
			body.push(text.clone());
			cursor += 1;
		}
		let mut anchors = Vec::new();
		while let Some(Edit::Delete { anchor, .. }) = edits.get(cursor) {
			anchors.push(anchor.line);
			cursor += 1;
		}
		if !body.is_empty() && !anchors.is_empty() {
			anchors.sort_unstable();
			groups.push(ReplaceGroup { anchors, body });
		} else if body.is_empty() && anchors.is_empty() {
			cursor += 1;
		}
	}
	Ok(groups)
}

/// Map every current-numbered line back through `old_text → new_text`: the
/// old line it images when it lands inside an unchanged run (`None` for added
/// lines and lines inside rewritten spans). One Myers walk serves every
/// anchor, instead of one full-file diff per line.
fn shifted_images(old_text: &str, new_text: &str) -> Vec<Option<u32>> {
	let old_lines: Vec<&str> = old_text.split('\n').collect();
	let new_lines: Vec<&str> = new_text.split('\n').collect();
	let (old_ids, new_ids) = omp_diff::intern(&old_lines, &new_lines);
	let mut image = vec![None; new_lines.len()];
	let (mut old_line, mut current) = (1_u32, 1_u32);
	for run in omp_diff::myers_diff(&old_ids, &new_ids) {
		if run.added {
			current += run.count;
			continue;
		}
		if run.removed {
			old_line += run.count;
			continue;
		}
		let (mut new_line, mut old) = (current, old_line);
		for _ in 0..run.count {
			if let Some(slot) = image.get_mut(new_line as usize - 1) {
				*slot = Some(old);
			}
			new_line += 1;
			old += 1;
		}
		old_line = old;
		current = new_line;
	}
	image
}

/// One retained version's seen set plus its lines' images in the current
/// text, computed once per rescue instead of once per anchor.
struct VersionMap {
	seen:      Arc<BTreeSet<u32>>,
	same_text: bool,
	image:     Vec<Option<u32>>,
}

/// Snapshot histories newest-first into reusable shift mappings, skipping
/// versions that displayed nothing.
fn version_maps(versions: &[Snapshot], current_text: &str) -> Vec<VersionMap> {
	versions
		.iter()
		.filter_map(|version| {
			let seen = version.seen_lines.clone()?;
			if seen.is_empty() {
				return None;
			}
			if &*version.text == current_text {
				Some(VersionMap { seen, same_text: true, image: Vec::new() })
			} else {
				Some(VersionMap {
					seen,
					same_text: false,
					image: shifted_images(&version.text, current_text),
				})
			}
		})
		.collect()
}

/// True when `line` (current numbering) images a line some retained version
/// displayed: the model saw exactly this content, only at another number.
fn images_seen(maps: &[VersionMap], line: u32) -> bool {
	maps.iter().any(|map| {
		if map.same_text {
			map.seen.contains(&line)
		} else {
			usize::try_from(line)
				.ok()
				.and_then(|n| n.checked_sub(1))
				.and_then(|n| map.image.get(n).copied().flatten())
				.is_some_and(|source| map.seen.contains(&source))
		}
	})
}

/// Trimmed content of current line `line` when it is long enough to serve as
/// evidence and occurs exactly once in the file. Repeated content cannot name
/// which copy an anchor meant: a stale number could image a twin line.
fn unique_evidence<'a>(current_lines: &[&'a str], line: u32) -> Option<&'a str> {
	let content = usize::try_from(line)
		.ok()
		.and_then(|n| n.checked_sub(1))
		.and_then(|n| current_lines.get(n))?
		.trim();
	if content.chars().count() < SHIFT_RESCUE_EVIDENCE_MIN_CHARS {
		return None;
	}
	let occurrences = current_lines
		.iter()
		.filter(|other| other.trim() == content)
		.count();
	(occurrences == 1).then_some(content)
}

fn is_ident_char(c: char) -> bool {
	c.is_alphanumeric() || c == '_'
}

/// True when `body_line` carries `evidence` as a token-bounded span: the line
/// verbatim, or with edits around it (an appended comment, a wrapping call),
/// but never as the prefix of a longer identifier or number (`foo(bar)` is
/// not carried by `foo(bar_baz)`, `= 18` not by `= 180`).
fn line_carries(body_line: &str, evidence: &str) -> bool {
	let starts_ident = evidence.starts_with(is_ident_char);
	let ends_ident = evidence.ends_with(is_ident_char);
	let glued =
		|edge_ident: bool, neighbor: Option<char>| edge_ident && neighbor.is_some_and(is_ident_char);
	body_line.match_indices(evidence).any(|(at, _)| {
		let before = body_line[..at].chars().next_back();
		let after = body_line[at + evidence.len()..].chars().next();
		!glued(starts_ident, before) && !glued(ends_ident, after)
	})
}

/// Body evidence that an op targets `first..=last` as currently numbered: the
/// payload carries the first anchor's current content and, for ranges, the
/// last anchor's current content at or after it. Checking both ends is what
/// rejects stale numbers whichever way lines moved: after lines shift down,
/// a stale range's first line holds content from above the intended range;
/// after lines shift up, its last line holds content from below it. Either
/// way that end's content is absent from the payload. A payload that also
/// carries the line just below the full authored replacement (not the unseen
/// span, which may end before already-seen rows) defeats this when the head is
/// an echoed context row (lines shifted down, body restates the line above), so
/// such payloads never count as evidence.
fn body_targets(
	body: &[String],
	current_lines: &[&str],
	first: u32,
	last: u32,
	replaced_through: u32,
) -> bool {
	let Some(head) = unique_evidence(current_lines, first) else {
		return false;
	};
	let Some(head_at) = body.iter().position(|line| line_carries(line, head)) else {
		return false;
	};
	if replaced_through
		.checked_add(1)
		.and_then(|line| unique_evidence(current_lines, line))
		.is_some_and(|next| body.iter().any(|line| line_carries(line, next)))
	{
		return false;
	}
	if first == last {
		return true;
	}
	let Some(tail) = unique_evidence(current_lines, last) else {
		return false;
	};
	body
		.iter()
		.rposition(|line| line_carries(line, tail))
		.is_some_and(|tail_at| tail_at >= head_at)
}

/// Anchors the guard would reject that a shift-aware reading accepts: every
/// unseen anchor of a replacement op images a displayed line of a retained
/// version (same content, older number), and the payload carries the current
/// content of both ends of the unseen span ([`body_targets`]). Stale-numbered
/// anchors fail the payload check and stay rejected, as do anchors no retained
/// version displayed, ends too short or repeated to identify a line, and pure
/// inserts/cuts (no payload to evidence against).
fn rescue_shifted_anchors(
	section: &PatchSection,
	store: &EditStore,
	canonical: &Location,
	current_text: &str,
	unseen: &[u32],
) -> Result<Vec<u32>, EditError> {
	let pending: BTreeSet<u32> = unseen.iter().copied().collect();
	let current_lines: Vec<&str> = current_text.split('\n').collect();
	let maps = version_maps(&store.versions(canonical), current_text);
	let mut rescued = Vec::new();
	for group in replace_groups(section)? {
		let group_unseen: Vec<u32> = group
			.anchors
			.iter()
			.copied()
			.filter(|line| pending.contains(line))
			.collect();
		let (Some(&first), Some(&last), Some(&end)) =
			(group_unseen.first(), group_unseen.last(), group.anchors.last())
		else {
			continue;
		};
		if body_targets(&group.body, &current_lines, first, last, end)
			&& group_unseen.iter().all(|line| images_seen(&maps, *line))
		{
			rescued.extend(group_unseen);
		}
	}
	Ok(rescued)
}

/// Lines the seen-line guard checks: the section's authored anchors plus every
/// line a resolved `PUT N*:`/`CUT N*` replaces or removes. Block inserts and
/// pastes after a block leave its lines intact, so they keep only their anchor.
fn guarded_lines(
	section: &PatchSection,
	blocks: &[BlockResolution],
) -> Result<Vec<u32>, EditError> {
	let mut lines: BTreeSet<u32> = section.collect_anchor_lines()?.into_iter().collect();
	for block in blocks {
		if matches!(block.op, BlockOpKind::Replace | BlockOpKind::Cut) {
			lines.extend(block.start..=block.end);
		}
	}
	Ok(lines.into_iter().collect())
}

/// Guarded lines longer than `max_columns` bytes, which some display path
/// may have cut, so the model may never have seen them whole.
fn possibly_cut_anchors(
	section: &PatchSection,
	blocks: &[BlockResolution],
	text: &str,
	max_columns: usize,
) -> Result<Vec<u32>, EditError> {
	if max_columns == 0 {
		return Ok(Vec::new());
	}
	let mut anchors = guarded_lines(section, blocks)?.into_iter().peekable();
	let mut wide = Vec::new();
	for (number, line) in (1u32..).zip(text.split('\n')) {
		while anchors.next_if(|&anchor| anchor < number).is_some() {}
		if anchors.peek().is_none() {
			break;
		}
		if anchors.next_if_eq(&number).is_some() && line.len() > max_columns {
			wide.push(number);
		}
	}
	Ok(wide)
}

/// `text` is the content `expected` names.
///
/// When that tag is stale, `current` is the live file: a reply that asks for a
/// read then names the lines' current numbers and tag, because a read at the
/// tag's numbers shows other rows.
fn assert_seen_lines(
	section: &PatchSection,
	blocks: &[BlockResolution],
	expected: &str,
	canonical: &Location,
	store: &EditStore,
	text: &str,
	current: Option<&str>,
	max_columns: usize,
) -> Result<(), Unstaged> {
	let Some(snapshot) = store.by_content(canonical, text) else {
		// No retained read (restart, store eviction): the tag still matches the
		// file, but which rows were displayed whole is unknown. Lines within
		// every display cap were shown whole wherever they were shown; a longer
		// one may have been cut, and replacing it from a cut view drops its tail.
		let wide = possibly_cut_anchors(section, blocks, text, max_columns)?;
		if wide.is_empty() {
			return Ok(());
		}
		return Err(
			EditError::rejected(
				Rejection::UnseenLines,
				unverified_wide_lines_message(section.path.as_str(), &wide),
			)
			.into(),
		);
	};
	let Some(seen) = snapshot.seen_lines else {
		return Ok(());
	};
	if seen.is_empty() {
		return Ok(());
	}
	let guarded = guarded_lines(section, blocks)?;
	let mut unseen = guarded
		.iter()
		.copied()
		.filter(|line| !seen.contains(line))
		.collect::<Vec<_>>();
	drop(seen);
	if unseen.is_empty() {
		return Ok(());
	}
	// A follow-up edit below an earlier shifting edit anchors moved lines at
	// their new numbers. When the payload carries the anchored content, the
	// model targeted the lines as numbered — accept them instead of forcing a
	// wasted reveal round-trip.
	let rescued = rescue_shifted_anchors(section, store, canonical, text, &unseen)?;
	if !rescued.is_empty() {
		let rescued: BTreeSet<u32> = rescued.into_iter().collect();
		unseen.retain(|line| !rescued.contains(line));
		if unseen.is_empty() {
			return Ok(());
		}
	}
	let source = snapshot.text.split('\n').collect::<Vec<_>>();
	let line_text = |line: u32| {
		usize::try_from(line)
			.ok()
			.and_then(|n| n.checked_sub(1))
			.and_then(|n| source.get(n))
			.copied()
	};
	// Some display cut a line the reply cannot reveal whole: a plain re-read
	// cuts it again, so the reply asks for `:raw`.
	let mut cut = false;
	let mut truncated = unseen.len() > SEEN_LINE_REVEAL_CAP;
	for &line in &unseen {
		let Some(value) = line_text(line) else {
			truncated = true;
			continue;
		};
		cut |= max_columns != 0 && value.len() > max_columns;
		if value.chars().count() > SEEN_LINE_REVEAL_MAX_COLUMNS {
			if let Some(current) = current {
				return Err(stale_unseen_rejection(
					section, &unseen, &guarded, expected, canonical, store, text, current, true,
				));
			}
			return Err(
				EditError::rejected(
					Rejection::UnseenLines,
					wide_unseen_lines_message(section.path.as_str(), &unseen),
				)
				.into(),
			);
		}
	}
	if truncated && let Some(current) = current {
		return Err(stale_unseen_rejection(
			section, &unseen, &guarded, expected, canonical, store, text, current, cut,
		));
	}
	let marked = &unseen[..unseen.len().min(SEEN_LINE_REVEAL_CAP)];
	let displayed = if truncated {
		marked
			.iter()
			.copied()
			.filter(|&line| line_text(line).is_some())
			.collect()
	} else {
		// Context only surrounds physical rows, but a valid range can end on
		// the empty row after a trailing newline. Always keep its unseen anchors.
		let line_count = source.len() - usize::from(snapshot.text.ends_with('\n'));
		let mut displayed = anchored_context_lines(&unseen, line_count);
		displayed.retain(|&line| {
			line_text(line).is_some_and(|value| value.chars().count() <= SEEN_LINE_REVEAL_MAX_COLUMNS)
		});
		displayed.extend(&unseen);
		if displayed.len() > SEEN_LINE_REVEAL_ROW_CAP {
			displayed.retain(|line| unseen.binary_search(line).is_ok());
		}
		displayed
	};
	let rows = format_context_rows(&displayed, marked, &source);
	let truncated_after = truncated.then_some(displayed.len());
	if !truncated {
		store.record_seen_lines_for_content(canonical, &snapshot.text, displayed);
	}
	Err(
		EditError::rejected(
			Rejection::UnseenLines,
			unseen_lines_message(
				section.path.as_str(),
				&unseen,
				expected,
				&rows,
				truncated_after,
				cut,
			),
		)
		.into(),
	)
}

/// The guard's read-first reply under a stale tag.
///
/// `expected` names the content `text`; the reply gives the unseen lines'
/// numbers in `current` and its tag. Every guarded line is a recovered anchor,
/// so each maps; if one does not, the mismatch reply hands back the current
/// tag and rows instead.
///
/// The reply asks for `unseen` only, so the live snapshot carries the other
/// `guarded` anchors: the earlier read displayed them, and a line the map
/// carries over holds the same text. Without them the edit reissued after the
/// requested read meets the guard again on an anchor nobody can read away.
/// The live snapshot waits for the end of the walk, like a tag reply's.
fn stale_unseen_rejection(
	section: &PatchSection,
	unseen: &[u32],
	guarded: &[u32],
	expected: &str,
	canonical: &Location,
	store: &EditStore,
	text: &str,
	current: &str,
	raw: bool,
) -> Unstaged {
	let map = current_line_map(text, current);
	let Some(live) = unseen
		.iter()
		.map(|line| map.get(line).copied())
		.collect::<Option<Vec<u32>>>()
	else {
		return mismatch(section, canonical, current, expected, store).into();
	};
	let unseen_set: BTreeSet<u32> = unseen.iter().copied().collect();
	let live_tag = file_hash(current);
	Unstaged::Error {
		error:      EditError::rejected(
			Rejection::UnseenLines,
			stale_unseen_lines_message(section.path.as_str(), unseen, expected, &live, &live_tag, raw),
		),
		provenance: Some(PendingProvenance {
			path: canonical.clone(),
			text: current.to_owned(),
			rows: guarded
				.iter()
				.filter(|line| !unseen_set.contains(line))
				.filter_map(|line| map.get(line).copied())
				.collect(),
		}),
	}
}

/// Records `text`, whose tag a rejection hands back, with the rows that reply
/// `displayed` in full.
///
/// Content no snapshot holds starts from those rows (recording it with no seen
/// set would let the guard accept every line), and a read's seen set gains
/// them. Line 0, never an anchor, keeps the set restrictive when the reply
/// printed no rows, as `store.ts` does for a read whose every row was cut.
/// Content already unrestricted (no seen set, or an empty one as a `write`
/// records) stays so.
fn record_reply_provenance(
	store: &EditStore,
	canonical: &Location,
	text: &str,
	displayed: impl FnOnce() -> Vec<u32>,
) {
	let restricted = store
		.by_content(canonical, text)
		.is_none_or(|snapshot| snapshot.seen_lines.is_some_and(|seen| !seen.is_empty()));
	if !restricted {
		store.record(canonical, text, None);
		return;
	}
	let mut lines = displayed();
	lines.push(0);
	store.record(canonical, text, Some(&lines));
}

/// The file a read-first reply hands back the current tag of, with the rows
/// to record for it once the walk is over.
pub(crate) struct PendingProvenance {
	path: Location,
	text: String,
	rows: Vec<u32>,
}

impl PendingProvenance {
	fn record(self, store: &EditStore) {
		record_reply_provenance(store, &self.path, &self.text, || self.rows);
	}
}

/// `seen_line_guard` enables the displayed-line guard with its column cap
/// (see [`crate::session::SessionConfig::max_columns`]); `None` disables it.
pub(crate) fn apply_with_recovery(
	section: &PatchSection,
	canonical: &Location,
	normalized: &str,
	edits: &[Edit],
	clipboard: &mut Clipboard,
	store: &EditStore,
	seen_line_guard: Option<usize>,
) -> Result<ApplyResult, Unstaged> {
	let expected = section.file_hash.as_deref().unwrap_or_default();
	let live_matches = file_hash(normalized).eq_ignore_ascii_case(expected);
	// Tags hash content only, so a file identical to one this session read (a
	// sibling checkout, a copied fixture) matches a tag it never held. When the
	// tag was issued for other paths and never for this one, the header most
	// likely resolved to the wrong file (a relative path under another cwd).
	if live_matches && !store.has_hash(canonical, expected) {
		let origins = tag_origin_paths(store, canonical, expected);
		if !origins.is_empty() {
			return Err(
				tag_from_other_file_error(&section.path, &canonical.display(), expected, &origins)
					.into(),
			);
		}
	}
	let stored = store.by_hash(canonical, expected);
	let mut block_resolutions = Vec::new();
	let mut resolve_warnings = Vec::new();
	let resolved = if has_block_edit(edits) {
		let base = if live_matches {
			normalized
		} else if let Some(snapshot) = &stored {
			&snapshot.text
		} else {
			return Err(mismatch(section, canonical, normalized, expected, store).into());
		};
		resolve_block_edits(
			edits,
			base,
			&section.path,
			Unresolved::Throw,
			&mut |item| block_resolutions.push(item),
			&mut |warning| resolve_warnings.push(warning),
		)?
	} else {
		Cow::Borrowed(edits)
	};
	validate_clipboard_sequence(&resolved, clipboard)?;
	if live_matches {
		if let Some(max_columns) = seen_line_guard {
			assert_seen_lines(
				section,
				&block_resolutions,
				expected,
				canonical,
				store,
				normalized,
				None,
				max_columns,
			)?;
		}
		let mut result = apply_edits(normalized, &resolved, ApplyOptions {
			clipboard:      Some(clipboard),
			path:           Some(canonical.display().as_ref()),
			on_empty_paste: EmptyPaste::Throw,
		})?;
		result.block_resolutions = block_resolutions;
		resolve_warnings.extend(result.warnings);
		result.warnings = resolve_warnings;
		return Ok(result);
	}
	// A bare `MV`/`REM` has no content edit to stand on; the tag is its only
	// evidence the caller saw this file.
	if resolved.is_empty() {
		return Err(mismatch(section, canonical, normalized, expected, store).into());
	}
	if !has_anchor_scoped_edit(&resolved) {
		// A head/tail edit applies past drift, but only under a tag this session
		// issued for this file: one it never issued (made up, or copied from
		// text the model read) is no evidence the caller ever saw the file.
		if stored.is_none() {
			return Err(mismatch(section, canonical, normalized, expected, store).into());
		}
		let mut result = apply_edits(normalized, &resolved, ApplyOptions {
			clipboard:      Some(clipboard),
			path:           Some(canonical.display().as_ref()),
			on_empty_paste: EmptyPaste::Throw,
		})?;
		resolve_warnings.push(HEADTAIL_DRIFT_WARNING.to_owned());
		resolve_warnings.extend(result.warnings);
		result.warnings = resolve_warnings;
		return Ok(result);
	}
	if let Some(recovered) = try_recover(store, RecoveryArgs {
		path:         canonical,
		current_text: normalized,
		file_hash:    expected,
		edits:        &resolved,
		clipboard:    Some(clipboard),
	})? {
		// A stale tag still names what its read displayed: an anchor outside
		// that version's seen lines gets the reveal a live tag would get. The
		// check waits for recovery to succeed, so a tag that cannot be
		// recovered keeps its mismatch reply instead of a reveal of old content.
		if let (Some(max_columns), Some(snapshot)) = (seen_line_guard, &stored) {
			assert_seen_lines(
				section,
				&block_resolutions,
				expected,
				canonical,
				store,
				&snapshot.text,
				Some(normalized),
				max_columns,
			)?;
		}
		resolve_warnings.extend(recovered.warnings);
		return Ok(ApplyResult {
			text:               recovered.text,
			first_changed_line: recovered.first_changed_line,
			warnings:           resolve_warnings,
			block_resolutions:  Vec::new(),
		});
	}
	Err(mismatch(section, canonical, normalized, expected, store).into())
}

fn format_block_resolution(resolution: &BlockResolution) -> String {
	let (template, suffix) = match resolution.op {
		BlockOpKind::Replace => ("PUT N*:", ""),
		BlockOpKind::InsertAfter => ("PUT >N*:", "; body lands after line "),
		BlockOpKind::Cut => ("CUT N*", ""),
		BlockOpKind::PasteAfter => ("PUT >N*", "; clipboard lands after line "),
	};
	let op = template.replace('N', &resolution.anchor_line.to_string());
	let lines = resolution.end - resolution.start + 1;
	let span = if resolution.start == resolution.end {
		format!("line {}", resolution.start)
	} else {
		format!("lines {}-{}", resolution.start, resolution.end)
	};
	let suffix = if suffix.is_empty() {
		String::new()
	} else {
		format!("{suffix}{}", resolution.end)
	};
	format!("{op} → resolved {span} ({lines} line{}){suffix}", if lines == 1 { "" } else { "s" })
}

/// Rebind a missing disk path to the unique local snapshot with its tag and
/// name when the replacement is inside the session's sandbox. Otherwise,
/// report the other path without rebinding.
pub(crate) fn recover_target(
	section: &PatchSection,
	initial: &Resolved,
	files: &mut dyn FileSource,
	store: &EditStore,
) -> Result<Option<(PatchSection, Resolved)>, EditError> {
	let Location::Disk(initial_path) = &initial.location;
	if files.exists(&initial.location) {
		return Ok(None);
	}
	let Some(tag) = section.file_hash.as_deref() else {
		return Ok(None);
	};
	let authored_name = initial_path.file_name();
	let mut candidates = store
		.paths_with_hash(tag)
		.into_iter()
		.map(|Location::Disk(path)| path)
		.filter(|path| path.file_name() == authored_name && path != initial_path)
		.collect::<Vec<_>>();
	candidates.sort();
	candidates.dedup();
	let [path] = candidates.as_slice() else {
		return Ok(None);
	};
	let display = path.to_string_lossy().into_owned();
	if !files.policy().allow_tag_path_recovery(&section.path, path) {
		return Err(tag_path_missing_error(&section.path, &display, tag));
	}
	Ok(Some((section.with_path(&display), Resolved {
		location: Location::Disk(path.clone()),
		display,
	})))
}
/// Stage a whole-file delete for a target whose bytes cannot be decoded:
/// existence is proven, but there is no content to diff or snapshot.
#[allow(
	clippy::too_many_arguments,
	reason = "delete staging threads section, resolution, dedup, and clipboard state"
)]
fn undecodable_delete_staged(
	section: &PatchSection,
	resolved: &Resolved,
	original_path: &str,
	tag: &str,
	mut warnings: Vec<String>,
	canonical_paths: &mut HashMap<Location, String>,
	clipboard: &Clipboard,
) -> Result<StagedFile, Unstaged> {
	if section.path != original_path {
		warnings.push(path_recovered_from_tag_message(original_path, &section.path, tag));
	}
	if let Some(previous) =
		canonical_paths.insert(resolved.location.canonical_key(), original_path.to_owned())
	{
		return Err(Unstaged::Duplicate(EditError::apply(format!(
			"Multiple hashline sections resolve to the same file ({previous} and {original_path}). \
			 Merge their ops under one header before applying."
		))));
	}
	let mut item =
		StagedFile::new(section.path.clone(), resolved.location.clone(), EngineFileOp::Delete);
	item.header = HeaderKind::HashlineTag;
	item.warnings = warnings;
	item.record_snapshot = true;
	item.clipboard_after = Some(clipboard.fork());
	Ok(item)
}

/// Rejections whose reply names its file, so one reply can carry one for
/// every file of a multi-file call. Each hands back that file's current tag,
/// except the one for a header that resolved to another file.
const TAG_REJECTIONS: &[Rejection] =
	&[Rejection::StaleTag, Rejection::UnknownTag, Rejection::OtherFileTag, Rejection::MissingTag];
/// Stage every parsed hashline section atomically.
///
/// A seen-line or tag rejection does not end the walk: later sections are
/// still checked, so one reply reveals the unseen lines of every file and
/// answers every file whose header tag is missing, stale, unknown or issued
/// for another file.
/// When that reply joins other replies, a tag reply keeps only the rows its
/// edit changes when the session already displayed them; alone, it keeps the
/// rows around them.
/// The store hears of the tags these replies hand back only once the walk is
/// over: no caller held one when it wrote the call, so a later section under
/// it is not refused as another file's. A second section for a file an
/// earlier one claimed is named in the reply as well.
/// A reply that revealed lines keeps the `unseen_lines` kind, since it may
/// have recorded provenance too; otherwise the reply takes the kind of the
/// first rejection. It also carries any other rejection a later section gets.
/// Other failures after it are left for the resend to report: a paste fails
/// when its cut sits in a rejected section, which never reached the clipboard.
pub fn stage_patch(
	patch: &Patch,
	raw_input: &str,
	enforce_seen_lines: bool,
	max_columns: usize,
	files: &mut dyn FileSource,
	store: &EditStore,
) -> Result<Vec<StagedFile>, EditError> {
	let seen_line_guard = enforce_seen_lines.then_some(max_columns);
	let mut clipboard = store.start_clipboard_batch();
	let mut staged = Vec::with_capacity(patch.sections.len());
	let mut canonical_paths = HashMap::<Location, String>::new();
	let mut replies: Vec<Unstaged> = Vec::new();
	let mut rejection_kinds = Vec::new();
	for original in &patch.sections {
		match stage_section(
			original,
			seen_line_guard,
			files,
			store,
			&mut clipboard,
			&mut canonical_paths,
		) {
			Ok(item) => staged.push(item),
			Err(Unstaged::Tag(reply)) => {
				rejection_kinds.push(mismatch_rejection(&reply.details));
				replies.push(Unstaged::Tag(reply));
			},
			Err(Unstaged::Duplicate(error)) if replies.is_empty() => return Err(error),
			// A second section for a file an earlier section claimed is named
			// beside the other replies: left for the resend to report, it would
			// cost the round trip this reply exists to save.
			Err(duplicate @ Unstaged::Duplicate(_)) => replies.push(duplicate),
			Err(Unstaged::Error { error: err @ EditError::Rejected { reason, .. }, provenance })
				if TAG_REJECTIONS.contains(&reason) || reason == Rejection::UnseenLines =>
			{
				replies.push(Unstaged::Error { error: err, provenance });
				rejection_kinds.push(reason);
			},
			Err(Unstaged::Error { error, .. }) if replies.is_empty() => return Err(error),
			// Unseen-line and tag replies name their file; `InFile` would
			// repeat its atomicity trailer once per file.
			Err(Unstaged::Error { error: err @ EditError::Rejected { .. }, .. }) => {
				replies.push(Unstaged::Error {
					error:      EditError::apply(format!("[{}]: {err}", original.path)),
					provenance: None,
				});
			},
			Err(Unstaged::Error { .. }) => {},
		}
	}
	if !replies.is_empty() {
		let kind = if rejection_kinds.contains(&Rejection::UnseenLines) {
			Rejection::UnseenLines
		} else {
			rejection_kinds[0]
		};
		// Alone, a reply keeps the rows around the rows its edit changes, so
		// they count as seen. Joined with other replies, a tag reply keeps only
		// the edited rows when the session already displayed them.
		let joined = replies.len() > 1;
		let message = replies
			.into_iter()
			.map(|reply| reply.settle(store, joined).to_string())
			.collect::<Vec<_>>()
			.join("\n\n");
		return Err(EditError::rejected(kind, message));
	}
	if let Some(item) = staged.iter_mut().find(|item| item.op == EngineFileOp::Noop) {
		let canonical = item.location.canonical_key();
		let (count, escalate) = store.record_noop(&canonical, payload_hash(raw_input));
		let [only] = patch.sections.as_slice() else {
			return Err(EditError::rejected(
				Rejection::NoChange,
				if escalate {
					no_change_loop_diagnostic(&item.display, count)
				} else {
					no_change_diagnostic(&item.display)
				},
			));
		};
		if escalate {
			return Err(EditError::rejected(
				Rejection::NoChange,
				no_change_loop_diagnostic(&only.path, count),
			));
		}
		item.text_override = Some(no_change_diagnostic(&only.path));
	}
	Ok(staged)
}

/// Stage one section of [`stage_patch`].
fn stage_section(
	original: &PatchSection,
	seen_line_guard: Option<usize>,
	files: &mut dyn FileSource,
	store: &EditStore,
	clipboard: &mut Clipboard,
	canonical_paths: &mut HashMap<Location, String>,
) -> Result<StagedFile, Unstaged> {
	let parsed = parse_with_range_diagnostics(original, files)?;
	let tag = original.file_hash.as_deref();
	let initial = files.resolve(&original.path, false)?;
	let recovered = recover_target(original, &initial, files, store)?;
	let (section, resolved) = recovered
		.as_ref()
		.map_or((original, &initial), |(section, resolved)| (section, resolved));
	// Whole-file delete needs existence, not text, so an undecodable file
	// stages without its content; anything else still rejects.
	let undecodable_delete = tag.filter(|_| matches!(parsed.file_op, Some(FileOp::Rem)));
	let read = match files.try_read(resolved) {
		Ok(read) => read,
		Err(err) if err.is_invalid_utf8() && undecodable_delete.is_some() => None,
		Err(err) => return Err(err.into()),
	};
	let Some(read) = read else {
		if let Some(tag) = undecodable_delete
			&& files.exists(&resolved.location)
		{
			return undecodable_delete_staged(
				section,
				resolved,
				&original.path,
				tag,
				parsed.warnings.clone(),
				canonical_paths,
				&clipboard.fork(),
			);
		}
		return Err(
			EditError::rejected(
				Rejection::FileNotFound,
				format!("File not found: {}. Use the write tool to create new files.", section.path),
			)
			.into(),
		);
	};
	// The file is claimed before its tag is checked: two sections that spell
	// one file differently cannot apply beside each other whatever their tags
	// say, and a reply that answered both would suggest two resends, the
	// second of which is refused here.
	if let Some(previous) = canonical_paths.insert(read.canonical.clone(), original.path.clone()) {
		return Err(Unstaged::Duplicate(EditError::apply(format!(
			"Multiple hashline sections resolve to the same file ({previous} and {}). Merge their \
			 ops under one header before applying.",
			original.path
		))));
	}
	// A section with no tag (missing, or a placeholder like `#AUTO`) never
	// applies; like an unknown tag, it gets the current tag and context.
	let Some(tag) = tag else {
		return Err(mismatch(section, &read.canonical, &read.text, "", store).into());
	};
	if let Some(FileOp::Move { dest }) = &parsed.file_op {
		let destination = files.resolve(dest, false)?;
		if destination.location.canonical_key() == read.canonical {
			return Err(
				EditError::apply(format!("MV destination is the same as {}.", section.path)).into(),
			);
		}
	}
	let edits = parsed.edits.as_slice();
	let mut apply = apply_with_recovery(
		section,
		&read.canonical,
		&read.text,
		edits,
		clipboard,
		store,
		seen_line_guard,
	)?;
	// A REM section's cuts only fill registers; the file is deleted whole.
	if matches!(parsed.file_op, Some(FileOp::Rem)) {
		apply.text.clone_from(&read.text);
		apply.first_changed_line = None;
	}
	let mut warnings = parsed.warnings.clone();
	if section.path != original.path {
		warnings.push(path_recovered_from_tag_message(&original.path, &section.path, tag));
	}
	warnings.extend(apply.warnings.clone());
	let engine_op = match parsed.file_op {
		Some(FileOp::Rem) => EngineFileOp::Delete,
		_ if apply.text == read.text && parsed.file_op.is_none() => EngineFileOp::Noop,
		_ => EngineFileOp::Update,
	};
	let diff = generate_diff_string(&read.text, &apply.text, None, &BlockContextSource {
		path:      Some(&section.path),
		lang:      None,
		streaming: false,
	});
	let move_to = if let Some(FileOp::Move { dest }) = &parsed.file_op {
		Some(files.resolve(dest, false)?)
	} else {
		None
	};
	let persisted = if matches!(engine_op, EngineFileOp::Delete | EngineFileOp::Noop) {
		None
	} else {
		Some(read.persist(&apply.text)?)
	};
	let mut item = StagedFile::new(section.path.clone(), read.resolved.location.clone(), engine_op);
	item.move_to = move_to;
	item.before_raw = Some(read.raw.clone());
	item.before.clone_from(&read.text);
	item.after = apply.text;
	item.persisted = persisted;
	item.diff = diff.diff;
	item.first_changed_line = apply.first_changed_line.or(diff.first_changed_line);
	item.header = HeaderKind::HashlineTag;
	item.before_preview = apply
		.block_resolutions
		.iter()
		.map(format_block_resolution)
		.collect();
	item.warnings = warnings;
	item.record_snapshot = true;
	item.clipboard_after = Some(clipboard.fork());
	Ok(item)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn shifted_images_maps_through_insertions() {
		let image = shifted_images("a\nb\nc\nd", "a\nX\nY\nb\nc\nd");
		assert_eq!(image.as_slice(), &[Some(1), None, None, Some(2), Some(3), Some(4)]);
	}

	#[test]
	fn shifted_images_maps_through_replacements() {
		let image = shifted_images("a\nb\nc", "a\nB1\nB2\nc");
		assert_eq!(image.as_slice(), &[Some(1), None, None, Some(3)]);
	}

	fn body(lines: &[&str]) -> Vec<String> {
		lines.iter().map(|line| (*line).to_owned()).collect()
	}

	#[test]
	fn body_targets_single_anchor_needs_substantial_unique_token_bounded_content() {
		let file = ["let v0060 = 60;", "}", "foo(bar);", "dup_line();", "dup_line();"];
		// Edited line carrying the current content plus an appended comment.
		assert!(body_targets(&body(&["let v0060 = 60; // replay edit"]), &file, 1, 1, 1));
		// Stale anchor: the body carries another line's content.
		assert!(!body_targets(&body(&["let v0058 = 58; // edit"]), &file, 1, 1, 1));
		// Prefix of a longer number / identifier is not the same line.
		assert!(!body_targets(&body(&["let v0060 = 600;"]), &["let v0060 = 60"], 1, 1, 1));
		assert!(!body_targets(&body(&["process(items);"]), &["process(item"], 1, 1, 1));
		assert!(body_targets(&body(&["process(item); // edit"]), &["process(item"], 1, 1, 1));
		// Short closers repeat everywhere and prove nothing.
		assert!(!body_targets(&body(&["}", "x();"]), &file, 2, 2, 2));
		// Repeated content cannot name which copy is meant.
		assert!(!body_targets(&body(&["dup_line(); // edit"]), &file, 4, 4, 4));
	}

	#[test]
	fn body_targets_range_needs_both_ends_in_order() {
		let file = ["let v0001 = 1;", "let v0002 = 2;", "let v0003 = 3;", "let v0004 = 4;"];
		let faithful = body(&["let v0001 = 1;", "let v0002 = 20;", "let v0004 = 4; // edit"]);
		assert!(body_targets(&faithful, &file, 1, 4, 4));
		// Lines shifted up: a stale range ends one line past what the body
		// carries.
		let stale = body(&["let v0001 = 1;", "let v0002 = 2;", "let v0003 = 30;"]);
		assert!(!body_targets(&stale, &file, 1, 4, 4));
		// Tail carried only before the head is not this range.
		let reversed = body(&["let v0004 = 4;", "let v0001 = 1;"]);
		assert!(!body_targets(&reversed, &file, 1, 4, 4));
		// Lines shifted down with an echoed row above: the stale range's head
		// is the echo and the intended last line sits just below the range.
		let echoed = body(&["let v0001 = 1;", "let v0002 = 2; // e", "let v0003 = 3; // e"]);
		assert!(!body_targets(&echoed, &file, 1, 2, 2));
		assert!(!body_targets(&body(&["let v0001 = 1;", "let v0002 = 2; // e"]), &file, 1, 1, 1));
	}
}

#[cfg(test)]
mod lifecycle {
	use std::{fmt::Write as _, path::PathBuf};

	use async_trait::async_trait;
	use tempfile::TempDir;

	use crate::{
		EditMode, EditResult, EditWriter, Location, WriteRequest, WriteResponse,
		path_policy::{PathPolicy, canonical_key},
		session::{ApplyRequest, Session, SessionConfig},
		store::EditStore,
	};

	/// The host's default: grep's 512-byte cap, under read's 768 columns.
	const MAX_COLUMNS: usize = 512;

	struct DiskWriter;

	#[async_trait]
	impl EditWriter for DiskWriter {
		async fn write(&self, request: WriteRequest) -> EditResult<WriteResponse> {
			match request.content {
				Some(content) => {
					if let Some(parent) = request.absolute.parent() {
						std::fs::create_dir_all(parent).unwrap();
					}
					std::fs::write(&request.absolute, &content).unwrap();
					Ok(WriteResponse { written: content, diagnostics_json: None })
				},
				None => Ok(WriteResponse::default()),
			}
		}
	}

	struct Lifecycle {
		dir:    TempDir,
		policy: PathPolicy,
		store:  EditStore,
	}

	impl Lifecycle {
		fn new(file: &str, lines: usize) -> Self {
			let dir = TempDir::new().unwrap();
			let mut text = String::new();
			for i in 1..=lines {
				use std::fmt::Write as _;
				writeln!(text, "let v{i:04} = {i};").unwrap();
			}
			std::fs::write(dir.path().join(file), &text).unwrap();
			let policy = PathPolicy {
				cwd:                  dir.path().to_owned(),
				home_dir:             dir.path().to_owned(),
				url_schemes:          Vec::new(),
				url_alias_schemes:    Vec::new(),
				plan_writable_roots:  Vec::new(),
				plan_active:          false,
				block_auto_generated: false,
			};
			Self { dir, policy, store: EditStore::new() }
		}

		fn canonical(&self, file: &str) -> PathBuf {
			canonical_key(&self.dir.path().join(file))
		}

		fn text(&self, file: &str) -> String {
			std::fs::read_to_string(self.dir.path().join(file)).unwrap()
		}

		fn write_text(&self, file: &str, text: &str) {
			std::fs::write(self.dir.path().join(file), text).unwrap();
		}

		fn read(&self, file: &str, seen: &[u32]) -> String {
			self
				.store
				.record(&Location::Disk(self.canonical(file)), &self.text(file), Some(seen))
		}

		fn head_tag(&self, file: &str) -> String {
			self
				.store
				.head(&Location::Disk(self.canonical(file)))
				.unwrap()
				.hash
		}

		/// A resumed process: the on-disk tag still matches, read provenance is
		/// gone.
		fn forget_reads(&mut self) {
			self.store = EditStore::new();
		}

		async fn edit(&self, patch: &str) -> Result<(), String> {
			self.edit_err(patch).await.map_err(|err| err.to_string())
		}

		fn session(&self, patch: &str) -> Session {
			let mut session = Session::new(
				SessionConfig {
					mode:               EditMode::Hashline,
					policy:             self.policy.clone(),
					allow_fuzzy:        false,
					fuzzy_threshold:    0.0,
					enforce_seen_lines: true,
					max_columns:        MAX_COLUMNS,
					raw_input:          true,
				},
				self.store.clone(),
			);
			session.push(patch);
			session
		}

		/// The rejection itself, for a test that checks its kind.
		async fn edit_err(&self, patch: &str) -> EditResult<()> {
			let mut session = self.session(patch);
			session.finish();
			session
				.apply(ApplyRequest::default(), &DiskWriter)
				.await
				.map(|_| ())
		}

		/// The rejection after a finished preview, which the tool computes on
		/// the same session before the apply once the arguments streamed.
		async fn previewed_edit_err(&self, patch: &str) -> EditResult<()> {
			let mut session = self.session(patch);
			session.finish();
			session.preview();
			session
				.apply(ApplyRequest::default(), &DiskWriter)
				.await
				.map(|_| ())
		}
	}

	fn all_seen(lines: usize) -> Vec<u32> {
		(1..=lines as u32).collect()
	}

	/// Full read, two inserted lines above, then a replace at the shifted
	/// number carrying the line's content: the vardorvis shape. Applies.
	#[tokio::test]
	async fn faithful_shifted_replace_applies() {
		let ctx = Lifecycle::new("case-a.ts", 30);
		let tag0 = ctx.read("case-a.ts", &all_seen(30));
		ctx.edit(&format!("[case-a.ts#{tag0}]\nPUT >5:\n+// ins a\n+// ins b\n"))
			.await
			.unwrap();
		let tag1 = ctx.head_tag("case-a.ts");
		ctx.edit(&format!("[case-a.ts#{tag1}]\nPUT 20.=20:\n+let v0018 = 18; // edited\n"))
			.await
			.unwrap();
		let text = ctx.text("case-a.ts");
		assert_eq!(text.lines().count(), 32);
		assert!(text.lines().nth(19).unwrap().contains("// edited"));
	}

	#[tokio::test]
	async fn shifted_range_with_a_seen_tail_checks_the_neighbor_below_the_whole_range() {
		for (tail, faithful) in [("let v0019 = 19;", true), ("let v0020 = 20;", false)] {
			let file = "sparse.ts";
			let ctx = Lifecycle::new(file, 30);
			ctx.read(file, &[18]);
			let shifted = format!("// inserted\n{}", ctx.text(file));
			ctx.write_text(file, &shifted);
			// Current line 19 was seen only at its old number; line 20 is seen
			// now.
			let tag = ctx.read(file, &[20]);
			let result = ctx
				.edit(&format!("[{file}#{tag}]\nPUT 19.=20:\n+let v0018 = 18; // edited\n+{tail}\n"))
				.await;
			if faithful {
				result.unwrap();
				assert_eq!(
					ctx.text(file),
					shifted.replace("let v0018 = 18;", "let v0018 = 18; // edited")
				);
			} else {
				let err = result.unwrap_err();
				assert!(err.contains("never displayed"), "{err}");
				assert_eq!(ctx.text(file), shifted);
			}
		}
	}

	/// Same setup, but the follow-up reuses the stale pre-shift number.
	/// The body belongs to another line, so the guard still rejects and
	/// the file is untouched.
	#[tokio::test]
	async fn stale_shifted_replace_stays_rejected() {
		let ctx = Lifecycle::new("case-b.ts", 30);
		let tag0 = ctx.read("case-b.ts", &all_seen(30));
		ctx.edit(&format!("[case-b.ts#{tag0}]\nPUT >5:\n+// ins a\n+// ins b\n"))
			.await
			.unwrap();
		let before = ctx.text("case-b.ts");
		let tag1 = ctx.head_tag("case-b.ts");
		let err = ctx
			.edit(&format!("[case-b.ts#{tag1}]\nPUT 18.=18:\n+let v0018 = 18; // edited\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert_eq!(ctx.text("case-b.ts"), before);
	}

	/// Another writer inserts lines above the anchor and changes the anchored
	/// line. The stale rejection names the line as changed and shows, unmarked,
	/// the row it became; under the live tag a resend at the old number (now an
	/// unrelated line) is refused, and one at the shown row applies.
	#[tokio::test]
	async fn stale_conflict_shows_the_moved_line_not_the_old_number() {
		let ctx = Lifecycle::new("case-m.ts", 30);
		let tag0 = ctx.read("case-m.ts", &all_seen(30));
		let shifted = ctx
			.text("case-m.ts")
			.replacen("let v0001 = 1;\n", "let v0001 = 1;\n// a\n// b\n// c\n// d\n// e\n", 1)
			.replace("let v0020 = 20;", "let v0020 = 2020;");
		ctx.write_text("case-m.ts", &shifted);
		let err = ctx
			.edit(&format!("[case-m.ts#{tag0}]\nPUT 20.=20:\n+let v0020 = 21;\n"))
			.await
			.unwrap_err();
		assert!(err.contains("file changed between read and edit"), "unexpected error: {err}");
		assert!(err.contains("\n 25:let v0020 = 2020;"), "nearest row not shown unmarked: {err}");
		assert!(err.contains("Changed since #"), "change not named: {err}");
		assert!(err.contains(": line 20 (nearest current row 25)."), "changed line not named: {err}");
		assert!(!err.contains("20:let v0015 = 15;"), "old-number row shown: {err}");

		let live = crate::store::file_hash(&shifted);
		let err = ctx
			.edit(&format!("[case-m.ts#{live}]\nPUT 20.=20:\n+let v0020 = 21;\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert_eq!(ctx.text("case-m.ts"), shifted);

		ctx.edit(&format!("[case-m.ts#{live}]\nPUT 25.=25:\n+let v0020 = 21;\n"))
			.await
			.unwrap();
		assert_eq!(ctx.text("case-m.ts"), shifted.replace("let v0020 = 2020;", "let v0020 = 21;"));
	}

	/// Another writer rewrites the anchored line in place. The stale rejection
	/// prints that row's current text, so a resend under the live tag at the
	/// same number applies without another round trip.
	#[tokio::test]
	async fn stale_conflict_on_a_line_rewritten_in_place_accepts_the_same_number() {
		let ctx = Lifecycle::new("case-r.ts", 30);
		let tag0 = ctx.read("case-r.ts", &all_seen(30));
		let rewritten = ctx
			.text("case-r.ts")
			.replace("let v0020 = 20;", "let v0020 = 2020;");
		ctx.write_text("case-r.ts", &rewritten);
		let err = ctx
			.edit(&format!("[case-r.ts#{tag0}]\nPUT 20.=20:\n+let v0020 = 21;\n"))
			.await
			.unwrap_err();
		assert!(err.contains(": line 20 (nearest current row 20)."), "change not named: {err}");
		assert!(err.contains("\n 20:let v0020 = 2020;"), "rewritten row not shown: {err}");

		let live = crate::store::file_hash(&rewritten);
		ctx.edit(&format!("[case-r.ts#{live}]\nPUT 20.=20:\n+let v0020 = 21;\n"))
			.await
			.unwrap();
		assert_eq!(ctx.text("case-r.ts"), rewritten.replace("let v0020 = 2020;", "let v0020 = 21;"));
	}

	/// Another writer deletes the anchored line, so the line below slides into
	/// its number. The stale rejection names the line as removed; under the
	/// live tag a resend at that number (now the unrelated line below) is
	/// refused and the file is left alone.
	#[tokio::test]
	async fn stale_conflict_on_a_removed_line_refuses_the_number_its_neighbour_took() {
		let ctx = Lifecycle::new("case-d.ts", 30);
		let tag0 = ctx.read("case-d.ts", &all_seen(30));
		let removed = ctx.text("case-d.ts").replace("let v0020 = 20;\n", "");
		ctx.write_text("case-d.ts", &removed);
		let err = ctx
			.edit(&format!("[case-d.ts#{tag0}]\nPUT 20.=20:\n+let v0020 = 21;\n"))
			.await
			.unwrap_err();
		assert!(err.contains("Removed since #"), "removal not named: {err}");
		assert!(err.contains(": line 20 (nearest current row 20)."), "removal not located: {err}");
		assert!(err.contains("\n 20:let v0021 = 21;"), "bracketing row not shown unmarked: {err}");

		let live = crate::store::file_hash(&removed);
		let err = ctx
			.edit(&format!("[case-d.ts#{live}]\nPUT 20.=20:\n+let v0020 = 21;\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert_eq!(ctx.text("case-d.ts"), removed);
	}

	/// Another writer deletes the file's last line. The final newline opens no
	/// row in its place, so the stale rejection reports it removed next to the
	/// new last line (not changed, at a row past the end), and a resend at the
	/// old number under the live tag is refused.
	#[tokio::test]
	async fn stale_conflict_on_a_removed_last_line_refuses_its_old_number() {
		let ctx = Lifecycle::new("case-e.ts", 30);
		let tag0 = ctx.read("case-e.ts", &all_seen(30));
		let removed = ctx.text("case-e.ts").replace("let v0030 = 30;\n", "");
		ctx.write_text("case-e.ts", &removed);
		let err = ctx
			.edit(&format!("[case-e.ts#{tag0}]\nPUT 30.=30:\n+let v0030 = 31;\n"))
			.await
			.unwrap_err();
		assert!(err.contains("Removed since #"), "removal not named: {err}");
		assert!(err.contains(": line 30 (nearest current row 29)."), "removal not located: {err}");

		let live = crate::store::file_hash(&removed);
		let result = ctx
			.edit(&format!("[case-e.ts#{live}]\nPUT 30.=30:\n+let v0030 = 31;\n"))
			.await;
		assert!(result.is_err(), "stale edit applied at the old number");
		assert_eq!(ctx.text("case-e.ts"), removed);
	}

	/// The anchored lines survive untouched but shift by `shift`, and their
	/// neighbours change, so recovery refuses. The rejection marks the lines at
	/// their new numbers; for a shift of one or two the old numbers fall inside
	/// the printed window, yet a resend at them under the live tag is refused
	/// (it would overwrite the line above) while one at the new numbers
	/// applies. With two anchors and a shift of one, the second anchor's old
	/// number is the first anchor's new one and stays editable.
	async fn untouched_shifted_anchors_reject_old_numbers(shift: u32, first: u32, last: u32) {
		let file = format!("case-s{shift}-{first}-{last}.ts");
		let ctx = Lifecycle::new(&file, 30);
		let tag0 = ctx.read(&file, &all_seen(30));
		let mut inserted = String::new();
		for i in 0..shift {
			writeln!(inserted, "// ins {i}").unwrap();
		}
		let before = first - 1;
		let after = last + 1;
		let shifted = ctx
			.text(&file)
			.replacen("let v0001 = 1;\n", &format!("let v0001 = 1;\n{inserted}"), 1)
			.replace(&format!("let v{before:04} = {before};"), &format!("let v{before:04} = 0;"))
			.replace(&format!("let v{after:04} = {after};"), &format!("let v{after:04} = 0;"));
		ctx.write_text(&file, &shifted);
		let mut body = String::new();
		for n in first..=last {
			writeln!(body, "+let v{n:04} = -{n};").unwrap();
		}
		let err = ctx
			.edit(&format!("[{file}#{tag0}]\nPUT {first}.={last}:\n{body}"))
			.await
			.unwrap_err();
		assert!(err.contains("file changed between read and edit"), "unexpected error: {err}");
		let (new_first, new_last) = (first + shift, last + shift);
		let moves = if first == last {
			format!("{first}→{new_first}")
		} else {
			format!("{first}-{last}→{new_first}-{new_last}")
		};
		assert!(err.contains(&moves), "move not named: {err}");
		assert!(
			err.contains(&format!("*{new_first}:let v{first:04} = {first};")),
			"moved line not marked: {err}"
		);

		let live = crate::store::file_hash(&shifted);
		let err = ctx
			.edit(&format!("[{file}#{live}]\nPUT {first}.={last}:\n{body}"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert_eq!(ctx.text(&file), shifted);

		ctx.edit(&format!("[{file}#{live}]\nPUT {new_first}.={new_last}:\n{body}"))
			.await
			.unwrap();
		let mut expected = shifted.clone();
		for n in first..=last {
			expected =
				expected.replace(&format!("let v{n:04} = {n};"), &format!("let v{n:04} = -{n};"));
		}
		assert_eq!(ctx.text(&file), expected);
	}

	#[tokio::test]
	async fn stale_conflict_withholds_an_old_number_one_row_off() {
		untouched_shifted_anchors_reject_old_numbers(1, 20, 20).await;
	}

	#[tokio::test]
	async fn stale_conflict_withholds_an_old_number_two_rows_off() {
		untouched_shifted_anchors_reject_old_numbers(2, 20, 20).await;
	}

	#[tokio::test]
	async fn stale_conflict_withholds_old_numbers_overlapping_moved_anchors() {
		untouched_shifted_anchors_reject_old_numbers(1, 20, 21).await;
	}

	/// Pure insertions carry no replaced content to evidence the boundary
	/// against, so an insert after a shifted line stays rejected.
	#[tokio::test]
	async fn insert_after_shifted_line_stays_rejected() {
		let ctx = Lifecycle::new("case-c.ts", 30);
		let tag0 = ctx.read("case-c.ts", &all_seen(30));
		ctx.edit(&format!("[case-c.ts#{tag0}]\nPUT >5:\n+// ins a\n+// ins b\n"))
			.await
			.unwrap();
		let tag1 = ctx.head_tag("case-c.ts");
		let err = ctx
			.edit(&format!("[case-c.ts#{tag1}]\nPUT >18:\n+// later insert\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
	}

	/// Cuts capture no payload body, so a cut on a shifted line stays
	/// rejected.
	#[tokio::test]
	async fn cut_on_shifted_line_stays_rejected() {
		let ctx = Lifecycle::new("case-d.ts", 30);
		let tag0 = ctx.read("case-d.ts", &all_seen(30));
		ctx.edit(&format!("[case-d.ts#{tag0}]\nPUT >5:\n+// ins a\n+// ins b\n"))
			.await
			.unwrap();
		let tag1 = ctx.head_tag("case-d.ts");
		let err = ctx
			.edit(&format!("[case-d.ts#{tag1}]\nCUT 20.=20\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
	}

	/// Full read, two lines inserted after 5, then the top two lines cut: rows
	/// from the old line 6 on are back at the numbers the read showed, but a
	/// model that tracked only the insert numbers them two higher. Inserts and
	/// cuts carry no payload to tell the two readings apart, so each op on a
	/// restored row stays rejected and leaves the file unchanged. Each op gets
	/// a fresh history because a rejection reveals the line.
	#[tokio::test]
	async fn ops_on_restored_row_stay_rejected() {
		for op in ["CUT 22", "PUT <22:\n+// before", "PUT >22:\n+// after"] {
			let ctx = Lifecycle::new("case-r1.ts", 30);
			let tag0 = ctx.read("case-r1.ts", &all_seen(30));
			ctx.edit(&format!("[case-r1.ts#{tag0}]\nPUT >5:\n+// ins a\n+// ins b\n"))
				.await
				.unwrap();
			let tag1 = ctx.head_tag("case-r1.ts");
			ctx.edit(&format!("[case-r1.ts#{tag1}]\nCUT 1.=2\n"))
				.await
				.unwrap();
			let tag = ctx.head_tag("case-r1.ts");
			let before = ctx.text("case-r1.ts");
			let err = ctx
				.edit(&format!("[case-r1.ts#{tag}]\n{op}\n"))
				.await
				.expect_err(op);
			assert!(err.contains("never displayed"), "{op}: unexpected error: {err}");
			assert_eq!(ctx.text("case-r1.ts"), before, "{op} changed the file");
		}
	}

	/// Body evidence alone is not enough: with no shifting edit in the
	/// file's history, an unseen anchor stays rejected even when the
	/// payload guesses its content exactly.
	#[tokio::test]
	async fn unseen_anchor_without_shift_history_stays_rejected() {
		let ctx = Lifecycle::new("case-e.ts", 30);
		let seen: Vec<u32> = (1..=10).collect();
		let tag0 = ctx.read("case-e.ts", &seen);
		let err = ctx
			.edit(&format!("[case-e.ts#{tag0}]\nPUT 25.=25:\n+let v0025 = 25; // edited\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
	}

	/// One section, two ops: the faithful op is rescued while the stale
	/// op is still rejected — and the rejection names only the stale
	/// lines.
	#[tokio::test]
	async fn mixed_section_rejects_only_the_stale_op() {
		let ctx = Lifecycle::new("case-f.ts", 30);
		let tag0 = ctx.read("case-f.ts", &all_seen(30));
		ctx.edit(&format!("[case-f.ts#{tag0}]\nPUT >5:\n+// ins a\n+// ins b\n"))
			.await
			.unwrap();
		let tag1 = ctx.head_tag("case-f.ts");
		let err = ctx
			.edit(&format!(
				"[case-f.ts#{tag1}]\nPUT 20.=20:\n+let v0018 = 18; // edited\nPUT 18.=18:\n+let v0018 \
				 = 18; // edited\n"
			))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert!(
			!err.lines().any(|line| line.starts_with("*20:")),
			"faithful line leaked into reveal: {err}"
		);
		assert!(err.contains("*18:let v0016 = 16;"), "stale line missing from reveal: {err}");
	}
	/// A file whose old lines 16 and 18 carry identical content, for the
	/// repeated-content ambiguity probes below.
	fn duplicate_fixture(ctx: &Lifecycle, file: &str) {
		use std::fmt::Write as _;
		let mut text = String::new();
		for i in 1..=30 {
			if i == 16 || i == 18 {
				text.push_str("    return unchanged;\n");
			} else {
				writeln!(text, "let v{i:04} = {i};").unwrap();
			}
		}
		ctx.write_text(file, &text);
	}

	/// Blocking review thread: with duplicated content, a stale anchor images
	/// a *different* line whose identical text also occurs in the payload.
	/// Accepting would silently edit the wrong line, so ambiguity rejects.
	#[tokio::test]
	async fn stale_duplicate_content_stays_rejected() {
		let ctx = Lifecycle::new("case-g.ts", 30);
		duplicate_fixture(&ctx, "case-g.ts");
		let tag0 = ctx.read("case-g.ts", &all_seen(30));
		ctx.edit(&format!("[case-g.ts#{tag0}]\nPUT >5:\n+// ins a\n+// ins b\n"))
			.await
			.unwrap();
		let before = ctx.text("case-g.ts");
		let tag1 = ctx.head_tag("case-g.ts");
		// Stale number for old line 18 (now line 20): line 18 now holds old
		// line 16's identical text, which the payload also carries.
		let err = ctx
			.edit(&format!("[case-g.ts#{tag1}]\nPUT 18.=18:\n+    return unchanged; // edited\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert_eq!(ctx.text("case-g.ts"), before);
	}

	/// Conservative companion: even the correctly shifted anchor on repeated
	/// content rejects, because the evidence cannot name which copy is meant.
	#[tokio::test]
	async fn faithful_duplicate_content_stays_rejected() {
		let ctx = Lifecycle::new("case-h.ts", 30);
		duplicate_fixture(&ctx, "case-h.ts");
		let tag0 = ctx.read("case-h.ts", &all_seen(30));
		ctx.edit(&format!("[case-h.ts#{tag0}]\nPUT >5:\n+// ins a\n+// ins b\n"))
			.await
			.unwrap();
		let tag1 = ctx.head_tag("case-h.ts");
		let err = ctx
			.edit(&format!("[case-h.ts#{tag1}]\nPUT 20.=20:\n+    return unchanged; // edited\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
	}

	/// Lines shift *up* (a cut above), then a range reuses the stale
	/// pre-shift numbers while restating most of the intended lines. The
	/// first anchor's current content (old line 20) is in the payload, but
	/// the last anchor's (old line 23) is not, so the guard rejects instead
	/// of duplicating old 18-19 and dropping old 22-23.
	#[tokio::test]
	async fn stale_range_after_upward_shift_stays_rejected() {
		let ctx = Lifecycle::new("case-i.ts", 30);
		let tag0 = ctx.read("case-i.ts", &all_seen(30));
		ctx.edit(&format!("[case-i.ts#{tag0}]\nCUT 3.=4\n"))
			.await
			.unwrap();
		let before = ctx.text("case-i.ts");
		let tag1 = ctx.head_tag("case-i.ts");
		let err = ctx
			.edit(&format!(
				"[case-i.ts#{tag1}]\nPUT 18.=21:\n+let v0018 = 180;\n+let v0019 = 19;\n+let v0020 = \
				 20;\n+let v0021 = 210;\n"
			))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert_eq!(ctx.text("case-i.ts"), before);
	}

	/// The same edit at the correctly shifted numbers carries both ends'
	/// current content and applies.
	#[tokio::test]
	async fn faithful_range_after_upward_shift_applies() {
		let ctx = Lifecycle::new("case-j.ts", 30);
		let tag0 = ctx.read("case-j.ts", &all_seen(30));
		ctx.edit(&format!("[case-j.ts#{tag0}]\nCUT 3.=4\n"))
			.await
			.unwrap();
		let tag1 = ctx.head_tag("case-j.ts");
		ctx.edit(&format!(
			"[case-j.ts#{tag1}]\nPUT 16.=19:\n+let v0018 = 18; // a\n+let v0019 = 19;\n+let v0020 = \
			 20;\n+let v0021 = 21; // b\n"
		))
		.await
		.unwrap();
		let text = ctx.text("case-j.ts");
		let window: Vec<&str> = text.lines().skip(14).take(6).collect();
		assert_eq!(window, [
			"let v0017 = 17;",
			"let v0018 = 18; // a",
			"let v0019 = 19;",
			"let v0020 = 20;",
			"let v0021 = 21; // b",
			"let v0022 = 22;",
		]);
	}

	/// A wide line the read cut is not promoted by the guard's own column-capped
	/// reveal: every retry names the `:raw` selector until the full line is
	/// seen.
	#[tokio::test]
	async fn wide_unseen_line_requires_full_read() {
		let ctx = Lifecycle::new("wide.txt", 1);
		let wide = format!("note: {} END-OF-LINE-TAIL", "abcdefghij".repeat(80));
		let original = format!("{wide}\nshort\n");
		ctx.write_text("wide.txt", &original);
		let tag = ctx.read("wide.txt", &[2]);
		let patch = format!("[wide.txt#{tag}]\nPUT 1.=1:\n+NOTE: {}\n", &wide[6..768]);
		for _ in 0..2 {
			let err = ctx.edit(&patch).await.unwrap_err();
			assert!(err.contains("wide.txt:1:raw"), "unexpected error: {err}");
			assert_eq!(ctx.text("wide.txt"), original);
		}
		ctx.store
			.record_seen_lines(&Location::Disk(ctx.canonical("wide.txt")), &tag, &[1]);
		let full = original.replace("note:", "NOTE:");
		ctx.edit(&format!("[wide.txt#{tag}]\nPUT 1.=1:\n+{wide}\n").replace("note:", "NOTE:"))
			.await
			.unwrap();
		assert_eq!(ctx.text("wide.txt"), full);
	}

	/// After a restart, a replace of a line wider than the display cap may come
	/// from a cut view: it rejects until a full read records the line.
	#[tokio::test]
	async fn resumed_wide_anchor_requires_full_read() {
		let mut ctx = Lifecycle::new("resumed.txt", 1);
		let wide = format!("note: {} END-OF-LINE-TAIL", "abcdefghij".repeat(80));
		let original = format!("first\n{wide}\n");
		ctx.write_text("resumed.txt", &original);
		let tag = ctx.read("resumed.txt", &[1]);
		ctx.forget_reads();
		let err = ctx
			.edit(&format!("[resumed.txt#{tag}]\nPUT 2.=2:\n+NOTE: {}\n", &wide[6..MAX_COLUMNS]))
			.await
			.unwrap_err();
		assert!(err.contains("resumed.txt:2:raw"), "unexpected error: {err}");
		assert_eq!(ctx.text("resumed.txt"), original);

		ctx.read("resumed.txt", &[2]);
		ctx.edit(&format!(
			"[resumed.txt#{tag}]\nPUT 2.=2:\n+{}\n",
			wide.replacen("note:", "NOTE:", 1)
		))
		.await
		.unwrap();
		assert_eq!(ctx.text("resumed.txt"), original.replacen("note:", "NOTE:", 1));
	}

	/// A resumed block op guards every line it replaces, not just its anchor:
	/// a wide interior line may have been shown cut.
	#[tokio::test]
	async fn resumed_block_over_wide_line_requires_full_read() {
		let mut ctx = Lifecycle::new("block.ts", 1);
		let wide = format!("note: {} END-OF-LINE-TAIL", "abcdefghij".repeat(80));
		let original = format!("function f() {{\n\tconst x = \"{wide}\";\n\treturn x;\n}}\n");
		ctx.write_text("block.ts", &original);
		let tag = ctx.read("block.ts", &[1]);
		ctx.forget_reads();
		let err = ctx
			.edit(&format!("[block.ts#{tag}]\nCUT 1*\n"))
			.await
			.unwrap_err();
		assert!(err.contains("block.ts:2:raw"), "unexpected error: {err}");
		assert_eq!(ctx.text("block.ts"), original);
	}

	/// Lines within the display cap were shown whole wherever they were shown,
	/// so a resumed edit anchored on them applies even beside a wide line.
	#[tokio::test]
	async fn resumed_short_anchor_applies() {
		let mut ctx = Lifecycle::new("short.txt", 1);
		let wide = "x".repeat(MAX_COLUMNS + 1);
		ctx.write_text("short.txt", &format!("first\n{wide}\nlast\n"));
		let tag = ctx.read("short.txt", &[1, 3]);
		ctx.forget_reads();
		ctx.edit(&format!("[short.txt#{tag}]\nPUT 3.=3:\n+LAST\nPUT <1:\n+head\n"))
			.await
			.unwrap();
		assert_eq!(ctx.text("short.txt"), format!("head\nfirst\n{wide}\nLAST\n"));
	}

	/// A stale tag still names what its read displayed. After another edit
	/// changes the file, an anchor on a line that read never showed gets the
	/// reveal and the file is untouched; the identical retry then recovers.
	/// An anchor the read showed recovers at once.
	#[tokio::test]
	async fn stale_tag_anchor_outside_its_read_gets_the_reveal() {
		let ctx = Lifecycle::new("stale.ts", 30);
		let tag0 = ctx.read("stale.ts", &(18..=22).collect::<Vec<_>>());
		ctx.edit(&format!("[stale.ts#{tag0}]\nPUT 20.=20:\n+let v0020 = 200;\n"))
			.await
			.unwrap();
		let before = ctx.text("stale.ts");
		let unseen = format!("[stale.ts#{tag0}]\nPUT 3.=3:\n+let v0003 = 300;\n");
		let err = ctx.edit(&unseen).await.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert!(err.contains("3:let v0003 = 3;"), "unexpected reveal: {err}");
		assert_eq!(ctx.text("stale.ts"), before);
		ctx.edit(&unseen).await.unwrap();
		assert_eq!(ctx.text("stale.ts").lines().nth(2), Some("let v0003 = 300;"));
		ctx.edit(&format!("[stale.ts#{tag0}]\nPUT 21.=21:\n+let v0021 = 210;\n"))
			.await
			.unwrap();
		let text = ctx.text("stale.ts");
		assert_eq!(text.lines().nth(19), Some("let v0020 = 200;"));
		assert_eq!(text.lines().nth(20), Some("let v0021 = 210;"));
	}

	/// A multi-file patch whose files each anchor an unseen line gets one
	/// rejection that reveals both, and nothing is written; the identical
	/// resend then applies. An anchor on `two.ts:26`, which neither the reads
	/// nor that reply displayed, is still rejected.
	#[tokio::test]
	async fn multi_file_reveal_lets_the_identical_resend_apply() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let seen: Vec<u32> = (1..=10).collect();
		let one = ctx.read("one.ts", &seen);
		let two = ctx.read("two.ts", &seen);
		let before = (ctx.text("one.ts"), ctx.text("two.ts"));
		let patch = format!(
			"[one.ts#{one}]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#{two}]\nPUT 25.=25:\n+var v0025 \
			 = 250;\n"
		);
		let err = ctx.edit(&patch).await.unwrap_err();
		assert!(err.contains("*20:let v0020 = 20;"), "one.ts not revealed: {err}");
		assert!(err.contains("*25:var v0025 = 25;"), "two.ts not revealed: {err}");
		assert_eq!((ctx.text("one.ts"), ctx.text("two.ts")), before);

		let err = ctx
			.edit(&format!("[two.ts#{two}]\nPUT 28.=28:\n+var v0028 = 280;\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert_eq!(ctx.text("two.ts"), before.1);

		ctx.edit(&patch).await.unwrap();
		assert_eq!(ctx.text("one.ts").lines().nth(19), Some("let v0020 = 200;"));
		assert_eq!(ctx.text("two.ts").lines().nth(24), Some("var v0025 = 250;"));
	}

	/// After a seen-line rejection, a later file's tag rejection joins the same
	/// reply with the current tag for that file, and nothing is written.
	#[tokio::test]
	async fn multi_file_reveal_carries_a_later_tag_rejection() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &(1..=10).collect::<Vec<_>>());
		let before = (ctx.text("one.ts"), ctx.text("two.ts"));
		let err = ctx
			.edit(&format!(
				"[one.ts#{one}]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#BAD0]\nPUT 5.=5:\n+var v0005 \
				 = 50;\n"
			))
			.await
			.unwrap_err();
		assert!(err.contains("*20:let v0020 = 20;"), "one.ts not revealed: {err}");
		assert!(
			err.contains("Edit rejected for two.ts: hash #BAD0 is not from this session."),
			"two.ts rejection missing: {err}"
		);
		assert_eq!((ctx.text("one.ts"), ctx.text("two.ts")), before);
	}

	/// A paste whose cut sits in a section the guard rejected fails only because
	/// that cut never ran. The reply reveals the cut lines without an
	/// empty-paste error about the valid paste, and the identical resend moves
	/// the line.
	#[tokio::test]
	async fn multi_file_reveal_omits_a_paste_of_a_rejected_cut() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let seen: Vec<u32> = (1..=10).collect();
		let one = ctx.read("one.ts", &seen);
		let two = ctx.read("two.ts", &seen);
		let patch = format!("[one.ts#{one}]\nCUT 20.=20\n[two.ts#{two}]\nPUT <1\n");
		let err = ctx.edit(&patch).await.unwrap_err();
		assert!(err.contains("*20:let v0020 = 20;"), "one.ts not revealed: {err}");
		assert!(!err.contains(super::super::messages::EMPTY_PASTE), "bogus paste error: {err}");

		ctx.edit(&patch).await.unwrap();
		assert_eq!(ctx.text("one.ts").lines().nth(19), Some("let v0021 = 21;"));
		assert_eq!(ctx.text("two.ts").lines().next(), Some("let v0020 = 20;"));
	}

	/// Two files whose headers carry a placeholder get one rejection naming
	/// each file with its current tag. Its kind is the first file's, not
	/// `unseen_lines`, and nothing is written.
	#[tokio::test]
	async fn two_placeholder_sections_reveal_every_current_tag() {
		let ctx = Lifecycle::new("case-a.ts", 30);
		ctx.write_text("case-b.ts", &ctx.text("case-a.ts").replace("let ", "var "));
		let seen: Vec<u32> = (1..=10).collect();
		let tag_a = ctx.read("case-a.ts", &seen);
		let tag_b = ctx.read("case-b.ts", &seen);
		let before = (ctx.text("case-a.ts"), ctx.text("case-b.ts"));
		let patch = "[case-a.ts#?]\nPUT 1.=1:\n+A\n[case-b.ts#?]\nPUT 2.=2:\n+B\n";
		let err = ctx.edit_err(patch).await.unwrap_err();
		assert_eq!(err.kind(), super::Rejection::MissingTag.as_str(), "{err}");
		let reply = err.to_string();
		for (file, tag) in [("case-a.ts", &tag_a), ("case-b.ts", &tag_b)] {
			assert!(
				reply.contains(&format!(
					"Edit rejected for {file}: the header needs this file's current tag, #{tag}."
				)),
				"{file} not answered: {reply}"
			);
		}
		assert_eq!((ctx.text("case-a.ts"), ctx.text("case-b.ts")), before);
	}

	/// A tag one section's reply hands back was never issued when the caller
	/// wrote the call, so a later section under it did not paste that tag from
	/// the file the reply names. `b.ts` gets the unknown-tag reply with a
	/// resend hint in either section order: only once the walk recorded that
	/// tag for `a.ts` would it say the tag was issued for another file.
	#[tokio::test]
	async fn reply_tag_does_not_turn_a_later_section_into_an_other_file_tag() {
		for (first, second) in [("[a.ts#?]", "[b.ts#<t>]"), ("[b.ts#<t>]", "[a.ts#?]")] {
			let ctx = Lifecycle::new("a.ts", 30);
			ctx.write_text("b.ts", &ctx.text("a.ts").replace("let ", "var "));
			// A tag the store never issued: the hash of a.ts as it stands.
			let t = crate::store::file_hash(&ctx.text("a.ts"));
			let b = crate::store::file_hash(&ctx.text("b.ts"));
			let before = (ctx.text("a.ts"), ctx.text("b.ts"));
			let err = ctx
				.edit_err(&format!(
					"{first}\nPUT 1.=1:\n+A\n{}\nPUT 2.=2:\n+B\n",
					second.replace("<t>", &t)
				))
				.await
				.unwrap_err();
			let reply = err.to_string();
			assert!(reply.contains(&format!("resend the edit under #{b}")), "b.ts: {reply}");
			assert!(!reply.contains("was issued in this session for"), "b.ts: {reply}");
			assert_eq!((ctx.text("a.ts"), ctx.text("b.ts")), before);
		}
	}

	/// The tag a read-first reply hands back for a file changed since its read
	/// is not evidence against a later section either: a file with the same
	/// content under that tag is not refused as another file's, in either
	/// section order.
	#[tokio::test]
	async fn stale_unseen_reply_tag_does_not_turn_a_later_section_into_an_other_file_tag() {
		for (first, second) in [
			("[long.ts#<stale>]\nCUT 10.=55\n", "[copy.ts#<live>]\nPUT 1.=1:\n+X\n"),
			("[copy.ts#<live>]\nPUT 1.=1:\n+X\n", "[long.ts#<stale>]\nCUT 10.=55\n"),
		] {
			let ctx = Lifecycle::new("long.ts", 60);
			let stale = ctx.read("long.ts", &(1..=5).collect::<Vec<_>>());
			// Two lines appear above the cut from outside the session, which
			// shifts it; more lines are unseen than one reply reveals, so the
			// read-first reply hands back the live tag, which nothing recorded
			// before.
			ctx.write_text("long.ts", &format!("// ins a\n// ins b\n{}", ctx.text("long.ts")));
			ctx.write_text("copy.ts", &ctx.text("long.ts"));
			let live = crate::store::file_hash(&ctx.text("long.ts"));
			let before = (ctx.text("long.ts"), ctx.text("copy.ts"));
			let patch = format!("{first}{second}")
				.replace("<stale>", &stale)
				.replace("<live>", &live);
			let reply = ctx.edit_err(&patch).await.unwrap_err().to_string();
			assert!(reply.contains("long.ts"), "{reply}");
			assert!(!reply.contains("copy.ts"), "{reply}");
			assert_eq!((ctx.text("long.ts"), ctx.text("copy.ts")), before);
		}
	}

	/// Headers that spell one file differently, as `a.ts` and `./a.ts`, get one
	/// reply for that file: its current tag once and a note to merge both
	/// sections' ops under one header. Two suggested resends could not apply:
	/// the resend of the second is refused as another section for that file,
	/// whether it carried a placeholder or the file's current tag.
	#[tokio::test]
	async fn alias_headers_get_one_reply_for_their_file() {
		for alias in ["[./a.ts#?]", "[./a.ts#<tag>]"] {
			let ctx = Lifecycle::new("a.ts", 30);
			let tag = ctx.read("a.ts", &all_seen(30));
			let before = ctx.text("a.ts");
			let err = ctx
				.edit_err(&format!(
					"[a.ts#?]\nPUT 1.=1:\n+A\n{}\nPUT 2.=2:\n+B\n",
					alias.replace("<tag>", &tag)
				))
				.await
				.unwrap_err();
			let reply = err.to_string();
			assert_eq!(reply.matches("Edit rejected").count(), 1, "{reply}");
			assert!(
				reply.contains(&format!("the header needs this file's current tag, #{tag}.")),
				"{reply}"
			);
			assert!(
				reply.contains(
					"Multiple hashline sections resolve to the same file (a.ts and ./a.ts). Merge \
					 their ops under one header"
				),
				"{reply}"
			);
			assert_eq!(ctx.text("a.ts"), before);
			// What the reply asks for applies.
			ctx.edit(&format!("[a.ts#{tag}]\nPUT 1.=1:\n+A\nPUT 2.=2:\n+B\n"))
				.await
				.unwrap();
			assert_eq!(ctx.text("a.ts").lines().take(2).collect::<Vec<_>>(), ["A", "B"]);
		}
	}

	/// A second section for a file an earlier section claimed is named in the
	/// reply beside another file's refusal: left for the resend to report, it
	/// would cost the round trip this reply exists to save.
	#[tokio::test]
	async fn alias_duplicate_joins_another_files_reply() {
		let ctx = Lifecycle::new("a.ts", 30);
		ctx.write_text("b.ts", &ctx.text("a.ts").replace("let ", "var "));
		let a = ctx.read("a.ts", &all_seen(30));
		let b = ctx.read("b.ts", &all_seen(30));
		let before = (ctx.text("a.ts"), ctx.text("b.ts"));
		let err = ctx
			.edit_err(&format!(
				"[b.ts#?]\nPUT 1.=1:\n+B\n[a.ts#{a}]\nPUT 1.=1:\n+A\n[./a.ts#{a}]\nPUT 2.=2:\n+C\n"
			))
			.await
			.unwrap_err();
		let reply = err.to_string();
		assert!(reply.contains(&format!("Resend under [b.ts#{b}]")), "{reply}");
		assert!(
			reply.contains("Multiple hashline sections resolve to the same file (a.ts and ./a.ts)"),
			"{reply}"
		);
		assert_eq!((ctx.text("a.ts"), ctx.text("b.ts")), before);
		// What the reply asks for applies.
		ctx.edit(&format!("[b.ts#{b}]\nPUT 1.=1:\n+B\n[a.ts#{a}]\nPUT 1.=1:\n+A\nPUT 2.=2:\n+C\n"))
			.await
			.unwrap();
		assert_eq!(ctx.text("b.ts").lines().next(), Some("B"));
		assert_eq!(ctx.text("a.ts").lines().take(2).collect::<Vec<_>>(), ["A", "C"]);
	}

	/// The block a joined reply gives a file whose edited rows the session
	/// already displayed. Tests that join one with another file's full reply
	/// build on it to check what stands beside what.
	fn compact_block(file: &str, tag: &str, rows: &[&str]) -> String {
		let shown = if rows.len() == 1 {
			"this is the row"
		} else {
			"these are the rows"
		};
		format!(
			"Edit rejected for {file}: the header needs this file's current tag, #{tag}.\n{}\nResend \
			 under [{file}#{tag}] if {shown} you meant.",
			rows.join("\n")
		)
	}

	/// A row the session saw without its neighbours, as a search hit shows it,
	/// is enough: the joined reply names the header to resend under and the
	/// edited row alone, without the rows around it, and the resend under that
	/// header applies without another round trip.
	#[tokio::test]
	async fn edited_rows_seen_alone_compact_and_admit_the_resend() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &[20]);
		let two = ctx.read("two.ts", &[5]);
		let err = ctx
			.edit_err(
				"[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n",
			)
			.await
			.unwrap_err();
		let reply = err.to_string();
		for (file, tag, row) in
			[("one.ts", &one, "*20:let v0020 = 20;"), ("two.ts", &two, "*5:var v0005 = 5;")]
		{
			assert!(
				reply.contains(&format!("Resend under [{file}#{tag}]")),
				"{file} names no header to resend under: {reply}"
			);
			assert!(reply.contains(row), "{file} does not show its edited row: {reply}");
		}
		for neighbour in ["let v0019 = 19;", "let v0021 = 21;", "var v0004 = 4;", "var v0006 = 6;"] {
			assert!(!reply.contains(neighbour), "neighbour {neighbour} printed: {reply}");
		}
		ctx.edit(&format!(
			"[one.ts#{one}]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#{two}]\nPUT 5.=5:\n+var v0005 = \
			 50;\n"
		))
		.await
		.unwrap();
		assert_eq!(ctx.text("one.ts").lines().nth(19), Some("let v0020 = 200;"));
		assert_eq!(ctx.text("two.ts").lines().nth(4), Some("var v0005 = 50;"));
	}

	/// A file the session never displayed keeps the rows around its anchors,
	/// byte for byte as if it were refused alone: they are what lets the
	/// resend under the header the reply names apply at once.
	#[tokio::test]
	async fn never_read_file_keeps_its_full_reply_in_a_joined_one() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &all_seen(30));
		let alone = Lifecycle::new("one.ts", 30);
		alone.write_text("two.ts", &alone.text("one.ts").replace("let ", "var "));
		let full = alone
			.edit_err("[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n")
			.await
			.unwrap_err()
			.to_string();
		let err = ctx
			.edit_err(
				"[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n",
			)
			.await
			.unwrap_err();
		assert_eq!(
			err.to_string(),
			format!("{}\n\n{full}", compact_block("one.ts", &one, &["*20:let v0020 = 20;"]))
		);
		let two = crate::store::file_hash(&ctx.text("two.ts"));
		ctx.edit(&format!("[two.ts#{two}]\nPUT 5.=5:\n+var v0005 = 50;\n"))
			.await
			.unwrap();
		assert_eq!(ctx.text("two.ts").lines().nth(4), Some("var v0005 = 50;"));
	}

	/// One refused section in a call whose other sections would apply gets the
	/// reply it gets on its own, rows around its anchors included.
	#[tokio::test]
	async fn lone_refused_section_keeps_the_rows_around_its_anchors() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &all_seen(30));
		let before = (ctx.text("one.ts"), ctx.text("two.ts"));
		let alone = Lifecycle::new("one.ts", 30);
		alone.write_text("two.ts", &alone.text("one.ts").replace("let ", "var "));
		alone.read("two.ts", &all_seen(30));
		let full = alone
			.edit_err("[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n")
			.await
			.unwrap_err()
			.to_string();
		let err = ctx
			.edit_err(&format!(
				"[one.ts#{one}]\nPUT 3.=3:\n+CHANGED\n[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n"
			))
			.await
			.unwrap_err();
		assert_eq!(err.to_string(), full);
		assert_eq!((ctx.text("one.ts"), ctx.text("two.ts")), before);
	}

	/// A replacement of several lines keeps every row it replaces.
	#[tokio::test]
	async fn multi_line_edit_keeps_each_replaced_row() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &all_seen(30));
		let two = ctx.read("two.ts", &all_seen(30));
		let err = ctx
			.edit_err("[one.ts#?]\nPUT 18.=20:\n+A\n+B\n[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n")
			.await
			.unwrap_err();
		assert_eq!(
			err.to_string(),
			format!(
				"{}\n\n{}",
				compact_block("one.ts", &one, &[
					"*18:let v0018 = 18;",
					"*19:let v0019 = 19;",
					"*20:let v0020 = 20;"
				]),
				compact_block("two.ts", &two, &["*5:var v0005 = 5;"])
			)
		);
	}

	/// A tag this session never issued gets the same short block as a
	/// placeholder once the session displayed the row it edits.
	#[tokio::test]
	async fn joined_unknown_tag_reply_keeps_only_the_edited_rows() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &all_seen(30));
		let two = ctx.read("two.ts", &all_seen(30));
		let err = ctx
			.edit_err(
				"[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#BAD0]\nPUT 5.=5:\n+var v0005 = \
				 50;\n",
			)
			.await
			.unwrap_err();
		assert_eq!(
			err.to_string(),
			format!(
				"{}\n\nEdit rejected for two.ts: hash #BAD0 is not from this session.\n*5:var v0005 = \
				 5;\nResend under [two.ts#{two}] if this is the row you meant.",
				compact_block("one.ts", &one, &["*20:let v0020 = 20;"])
			)
		);
	}

	/// A stale reply whose rows sit at renumbered lines says where they moved
	/// to, though the session displayed the rows at their new numbers. Joined
	/// with another file's reply, it keeps that and its rows.
	#[tokio::test]
	async fn stale_reply_with_moved_lines_keeps_its_full_text() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let stale = ctx.read("two.ts", &all_seen(30));
		// Lines above the anchor shift it; its changed neighbours keep the
		// stale edit from being recovered onto the shifted number.
		ctx.write_text(
			"two.ts",
			&ctx
				.text("two.ts")
				.replacen("var v0001 = 1;\n", "var v0001 = 1;\n// ins a\n// ins b\n", 1)
				.replace("var v0004 = 4;", "var v0004 = 0;")
				.replace("var v0006 = 6;", "var v0006 = 0;"),
		);
		ctx.read("two.ts", &all_seen(32));
		let full = ctx
			.edit_err(&format!("[two.ts#{stale}]\nPUT 5.=5:\n+var v0005 = 500;\n"))
			.await
			.unwrap_err()
			.to_string();
		assert!(full.contains("Lines moved since"), "{full}");
		let one = ctx.read("one.ts", &all_seen(30));
		let err = ctx
			.edit_err(&format!(
				"[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#{stale}]\nPUT 5.=5:\n+var v0005 \
				 = 500;\n"
			))
			.await
			.unwrap_err();
		assert_eq!(
			err.to_string(),
			format!("{}\n\n{full}", compact_block("one.ts", &one, &["*20:let v0020 = 20;"]))
		);
	}

	/// A deferred block op replaces a span only the file's text determines, so
	/// its reply keeps the rows around its anchor even when the session
	/// displayed that anchor.
	#[tokio::test]
	async fn deferred_block_op_keeps_its_full_reply() {
		let block = "function f() {\n\tconst x = 1;\n\treturn x;\n}\nlet after = 1;\n";
		let ctx = Lifecycle::new("block.ts", 1);
		ctx.write_text("block.ts", block);
		ctx.write_text("two.ts", "var a = 1;\nvar b = 2;\nvar c = 3;\nvar d = 4;\nvar e = 5;\n");
		ctx.read("block.ts", &all_seen(5));
		let two = ctx.read("two.ts", &all_seen(5));
		let alone = Lifecycle::new("block.ts", 1);
		alone.write_text("block.ts", block);
		alone.read("block.ts", &all_seen(5));
		const PATCH: &str = "[block.ts#?]\nPUT 1*:\n+function g() {}\n";
		let full = alone.edit_err(PATCH).await.unwrap_err().to_string();
		let err = ctx
			.edit_err(&format!("{PATCH}[two.ts#?]\nPUT 3.=3:\n+C\n"))
			.await
			.unwrap_err();
		assert_eq!(
			err.to_string(),
			format!("{full}\n\n{}", compact_block("two.ts", &two, &["*3:var c = 3;"]))
		);
	}

	/// A shortened reply prints the rows its edit changes and no other, so a
	/// resend under the tag it hands back may edit those: the rows around them
	/// were never displayed.
	#[tokio::test]
	async fn shortened_reply_counts_only_the_rows_it_prints() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &[20]);
		ctx.read("two.ts", &[5]);
		ctx.edit_err(
			"[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n",
		)
		.await
		.unwrap_err();
		let before = ctx.text("one.ts");
		let err = ctx
			.edit(&format!("[one.ts#{one}]\nPUT 19.=19:\n+let v0019 = 190;\n"))
			.await
			.unwrap_err();
		assert!(err.contains("never displayed"), "{err}");
		assert_eq!(ctx.text("one.ts"), before);
	}

	/// A reply that stands alone prints the rows around its anchors, so a
	/// resend under the tag it hands back may edit them, though the session
	/// had not displayed them before.
	#[tokio::test]
	async fn lone_reply_counts_the_rows_it_prints() {
		let ctx = Lifecycle::new("one.ts", 30);
		let one = ctx.read("one.ts", &[20]);
		let reply = ctx
			.edit_err("[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n")
			.await
			.unwrap_err()
			.to_string();
		assert!(reply.contains("\n 19:let v0019 = 19;\n"), "{reply}");
		ctx.edit(&format!("[one.ts#{one}]\nPUT 19.=19:\n+let v0019 = 190;\n"))
			.await
			.unwrap();
		assert_eq!(ctx.text("one.ts").lines().nth(18), Some("let v0019 = 190;"));
	}

	/// Content no read restricts, recorded with no set or with the empty set
	/// of a `write`, stays unrestricted by a reply that stands alone: the rows
	/// the reply prints must not become the only lines a resend may edit.
	#[tokio::test]
	async fn lone_reply_leaves_unrestricted_content_unrestricted() {
		for empty in [None, Some(&[][..])] {
			let ctx = Lifecycle::new("one.ts", 30);
			let one =
				ctx.store
					.record(&Location::Disk(ctx.canonical("one.ts")), &ctx.text("one.ts"), empty);
			let reply = ctx
				.edit_err("[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n")
				.await
				.unwrap_err()
				.to_string();
			assert!(reply.contains("\n 19:let v0019 = 19;\n"), "{reply}");
			ctx.edit(&format!("[one.ts#{one}]\nPUT 3.=3:\n+let v0003 = 30;\n"))
				.await
				.unwrap();
			assert_eq!(ctx.text("one.ts").lines().nth(2), Some("let v0003 = 30;"));
		}
	}

	/// A file read only in part keeps the rows around an edit whose line the
	/// session has not seen: the reply is where that row and its neighbours
	/// are first shown, and a resend under the handed-back tag at one of them
	/// applies.
	#[tokio::test]
	async fn unseen_edited_row_keeps_its_full_reply_in_a_joined_one() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &all_seen(30));
		ctx.read("two.ts", &(1..=10).collect::<Vec<_>>());
		let reply = ctx
			.edit_err(
				"[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#?]\nPUT 20.=20:\n+var v0020 = \
				 200;\n",
			)
			.await
			.unwrap_err()
			.to_string();
		assert!(reply.contains(&compact_block("one.ts", &one, &["*20:let v0020 = 20;"])), "{reply}");
		assert!(
			reply.contains("\n 18:var v0018 = 18;\n 19:var v0019 = 19;\n*20:var v0020 = 20;\n"),
			"{reply}"
		);
		// Row 19 is one the reply printed, not one the session had displayed.
		let two = crate::store::file_hash(&ctx.text("two.ts"));
		ctx.edit(&format!("[two.ts#{two}]\nPUT 19.=19:\n+var v0019 = 190;\n"))
			.await
			.unwrap();
		assert_eq!(ctx.text("two.ts").lines().nth(18), Some("var v0019 = 190;"));
	}

	/// Content the session wrote records no restriction on which lines were
	/// displayed, so its reply in a joined one is short.
	#[tokio::test]
	async fn file_the_session_wrote_is_answered_short_in_a_joined_reply() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &all_seen(30));
		let two = ctx.read("two.ts", &[]);
		let err = ctx
			.edit_err(
				"[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n",
			)
			.await
			.unwrap_err();
		assert_eq!(
			err.to_string(),
			format!(
				"{}\n\n{}",
				compact_block("one.ts", &one, &["*20:let v0020 = 20;"]),
				compact_block("two.ts", &two, &["*5:var v0005 = 5;"])
			)
		);
	}

	/// The tool computes a finished preview on the session before the apply
	/// once the arguments streamed. It is a display for the user: it may not
	/// record rows as seen, so a file the session never read keeps the rows
	/// around its edit, as it does without a preview.
	#[tokio::test]
	async fn previewed_edit_answers_a_never_read_file_with_its_full_reply() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let reply = ctx
			.previewed_edit_err(
				"[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n",
			)
			.await
			.unwrap_err()
			.to_string();
		assert!(
			reply.contains("\n 18:let v0018 = 18;\n 19:let v0019 = 19;\n*20:let v0020 = 20;"),
			"{reply}"
		);
		assert!(
			reply.contains("\n 3:var v0003 = 3;\n 4:var v0004 = 4;\n*5:var v0005 = 5;"),
			"{reply}"
		);
	}

	/// A snapshot that records no displayed rows, as `grep` keeps for a file
	/// whose rows it dropped, does not say the session displayed the edited
	/// line: the reply keeps the rows around it. Only content the session
	/// wrote, recorded with an empty set, is answered short.
	#[tokio::test]
	async fn file_recorded_without_displayed_rows_keeps_its_full_reply_in_a_joined_one() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		let one = ctx.read("one.ts", &all_seen(30));
		ctx.store
			.record(&Location::Disk(ctx.canonical("two.ts")), &ctx.text("two.ts"), None);
		let reply = ctx
			.edit_err(
				"[one.ts#?]\nPUT 20.=20:\n+let v0020 = 200;\n[two.ts#?]\nPUT 5.=5:\n+var v0005 = 50;\n",
			)
			.await
			.unwrap_err()
			.to_string();
		assert!(reply.contains(&compact_block("one.ts", &one, &["*20:let v0020 = 20;"])), "{reply}");
		assert!(
			reply.contains("\n 3:var v0003 = 3;\n 4:var v0004 = 4;\n*5:var v0005 = 5;"),
			"{reply}"
		);
	}

	/// A placeholder, a stale tag and an unseen line in one call are all
	/// answered by that one rejection, which keeps the `unseen_lines` kind, and
	/// nothing is written.
	#[tokio::test]
	async fn placeholder_stale_and_unseen_report_together() {
		let ctx = Lifecycle::new("one.ts", 30);
		ctx.write_text("two.ts", &ctx.text("one.ts").replace("let ", "var "));
		ctx.write_text("three.ts", &ctx.text("one.ts").replace("let ", "const "));
		let seen: Vec<u32> = (1..=10).collect();
		let one = ctx.read("one.ts", &seen);
		let stale = ctx.read("two.ts", &seen);
		let three = ctx.read("three.ts", &seen);
		ctx.write_text(
			"two.ts",
			&ctx
				.text("two.ts")
				.replace("var v0005 = 5;", "var v0005 = 50;"),
		);
		let live = crate::store::file_hash(&ctx.text("two.ts"));
		let before = (ctx.text("one.ts"), ctx.text("two.ts"), ctx.text("three.ts"));
		let mut patch = String::from("[one.ts#?]\nPUT 1.=1:\n+ONE\n");
		write!(patch, "[two.ts#{stale}]\nPUT 5.=5:\n+var v0005 = 500;\n").unwrap();
		write!(patch, "[three.ts#{three}]\nPUT 20.=20:\n+const v0020 = 200;\n").unwrap();
		let err = ctx.edit_err(&patch).await.unwrap_err();
		let reply = err.to_string();
		assert_eq!(err.kind(), super::Rejection::UnseenLines.as_str(), "{reply}");
		assert!(
			reply.contains(&format!(
				"Edit rejected for one.ts: the header needs this file's current tag, #{one}."
			)),
			"one.ts not answered: {reply}"
		);
		assert!(
			reply.contains("Edit rejected for two.ts: file changed between read and edit."),
			"two.ts not answered: {reply}"
		);
		assert!(reply.contains(&format!("current file hashes to #{live}")), "two.ts tag: {reply}");
		assert!(reply.contains("*20:const v0020 = 20;"), "three.ts not revealed: {reply}");
		assert_eq!((ctx.text("one.ts"), ctx.text("two.ts"), ctx.text("three.ts")), before);
	}

	/// The column-cut form: the read cut line 1, so it is not seen, and an edit
	/// built from the cut text under a stale tag asks for a `:raw` read instead
	/// of replacing the line and dropping its tail.
	#[tokio::test]
	async fn stale_tag_edit_of_a_cut_line_requires_full_read() {
		let ctx = Lifecycle::new("cut.txt", 1);
		let wide = format!("note: {} END-OF-LINE-TAIL", "abcdefghij".repeat(80));
		ctx.write_text("cut.txt", &format!("{wide}\ntwo\nthree\nfour\nfive\nsix\n"));
		let tag0 = ctx.read("cut.txt", &[0, 2, 3, 4, 5, 6]);
		ctx.edit(&format!("[cut.txt#{tag0}]\nPUT 6.=6:\n+SIX\n"))
			.await
			.unwrap();
		let before = ctx.text("cut.txt");
		let err = ctx
			.edit(&format!("[cut.txt#{tag0}]\nPUT 1.=1:\n+NOTE: {}\n", &wide[6..768]))
			.await
			.unwrap_err();
		assert!(err.contains("cut.txt:1:raw"), "unexpected error: {err}");
		assert_eq!(ctx.text("cut.txt"), before);
	}

	/// The column-cut form after rows were inserted above the cut line: the
	/// stale tag's line 1 is now line 3, so the reply asks for a `:raw` read
	/// of line 3 under the current tag, and the edit re-issued that way
	/// applies to the wide line.
	#[tokio::test]
	async fn shifted_stale_tag_cut_line_reads_its_current_number() {
		let ctx = Lifecycle::new("cut.txt", 1);
		let wide = format!("note: {} END-OF-LINE-TAIL", "abcdefghij".repeat(80));
		ctx.write_text("cut.txt", &format!("{wide}\ntwo\nthree\nfour\nfive\nsix\n"));
		let tag0 = ctx.read("cut.txt", &[0, 2, 3, 4, 5, 6]);
		ctx.edit(&format!("[cut.txt#{tag0}]\nPUT <1:\n+head a\n+head b\n"))
			.await
			.unwrap();
		let before = ctx.text("cut.txt");
		assert_eq!(before.lines().nth(2), Some(wide.as_str()));
		let live_tag = ctx.head_tag("cut.txt");
		let err = ctx
			.edit(&format!("[cut.txt#{tag0}]\nPUT 1.=1:\n+NOTE: {}\n", &wide[6..768]))
			.await
			.unwrap_err();
		assert!(err.contains("cut.txt:3:raw"), "unexpected error: {err}");
		assert!(!err.contains("cut.txt:1:raw"), "unexpected error: {err}");
		assert!(err.contains(&format!("#{live_tag}]")), "unexpected error: {err}");
		assert_eq!(ctx.text("cut.txt"), before);

		assert_eq!(ctx.read("cut.txt", &[3]), live_tag);
		let full = wide.replacen("note:", "NOTE:", 1);
		ctx.edit(&format!("[cut.txt#{live_tag}]\nPUT 3.=3:\n+{full}\n"))
			.await
			.unwrap();
		assert_eq!(ctx.text("cut.txt"), before.replacen("note:", "NOTE:", 1));
	}

	/// More unseen lines than the inline reveal holds, after rows were
	/// inserted above them: the reply names their current numbers and the
	/// current tag, not the stale tag's numbers.
	#[tokio::test]
	async fn shifted_stale_tag_over_reveal_cap_reads_current_numbers() {
		let ctx = Lifecycle::new("long.ts", 60);
		let tag0 = ctx.read("long.ts", &(1..=5).collect::<Vec<_>>());
		ctx.edit(&format!("[long.ts#{tag0}]\nPUT >3:\n+// ins a\n+// ins b\n"))
			.await
			.unwrap();
		let before = ctx.text("long.ts");
		let live_tag = ctx.head_tag("long.ts");
		let err = ctx
			.edit(&format!("[long.ts#{tag0}]\nCUT 10.=55\n"))
			.await
			.unwrap_err();
		assert!(err.contains("`long.ts:12-57`"), "unexpected error: {err}");
		assert!(!err.contains("long.ts:10-55"), "unexpected error: {err}");
		assert!(err.contains(&format!("#{live_tag}]")), "unexpected error: {err}");
		assert_eq!(ctx.text("long.ts"), before);
	}

	/// After an out-of-band write, the live content has no snapshot. The
	/// read-first reply hands back its tag, so it records that content as
	/// shown nowhere: the edit resent under that tag without the read meets
	/// the guard instead of applying blind, and applies after the read.
	#[tokio::test]
	async fn external_change_live_tag_needs_the_requested_read() {
		let ctx = Lifecycle::new("ext.ts", 60);
		let tag0 = ctx.read("ext.ts", &(1..=5).collect::<Vec<_>>());
		let original = ctx.text("ext.ts");
		ctx.write_text("ext.ts", &format!("// ext a\n// ext b\n{original}"));
		let before = ctx.text("ext.ts");
		let err = ctx
			.edit(&format!("[ext.ts#{tag0}]\nCUT 10.=55\n"))
			.await
			.unwrap_err();
		assert!(err.contains("`ext.ts:12-57`"), "unexpected error: {err}");
		// The tag the reply gives the caller, not one the test assumes.
		let live_tag = err
			.rsplit("[ext.ts#")
			.next()
			.and_then(|rest| rest.split(']').next())
			.expect("reply names a tag")
			.to_owned();
		assert_eq!(ctx.text("ext.ts"), before);

		let resend = format!("[ext.ts#{live_tag}]\nCUT 12.=57\n");
		let err = ctx.edit(&resend).await.unwrap_err();
		assert!(err.contains("never displayed"), "unexpected error: {err}");
		assert_eq!(ctx.text("ext.ts"), before);

		assert_eq!(ctx.read("ext.ts", &(12..=57).collect::<Vec<_>>()), live_tag);
		ctx.edit(&resend).await.unwrap();
		assert_eq!(ctx.text("ext.ts").lines().count(), 16);
	}

	/// A cut whose range mixes rows the old read showed with more unseen rows
	/// than the reveal holds. The reply asks for the unseen rows only, so the
	/// live snapshot must carry the shown ones: after that one read, the cut
	/// reissued at the live numbers applies.
	#[tokio::test]
	async fn stale_cut_carries_its_seen_anchors_onto_the_live_tag() {
		let ctx = Lifecycle::new("carry.ts", 60);
		let tag0 = ctx.read("carry.ts", &[54, 55]);
		let original = ctx.text("carry.ts");
		ctx.write_text("carry.ts", &format!("// ext a\n// ext b\n{original}"));
		let before = ctx.text("carry.ts");
		let err = ctx
			.edit(&format!("[carry.ts#{tag0}]\nCUT 10.=55\n"))
			.await
			.unwrap_err();
		assert!(err.contains("`carry.ts:12-55`"), "unexpected error: {err}");
		// The tag the reply gives the caller, not one the test assumes.
		let live_tag = err
			.rsplit("[carry.ts#")
			.next()
			.and_then(|rest| rest.split(']').next())
			.expect("reply names a tag")
			.to_owned();
		assert_eq!(ctx.text("carry.ts"), before);

		// Exactly the read the reply asked for: rows 56 and 57, which the
		// first read displayed at 54 and 55, are not in it.
		assert_eq!(ctx.read("carry.ts", &(12..=55).collect::<Vec<_>>()), live_tag);
		ctx.edit(&format!("[carry.ts#{live_tag}]\nCUT 12.=57\n"))
			.await
			.unwrap();
		assert_eq!(ctx.text("carry.ts").lines().count(), 16);
	}
}
