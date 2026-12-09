//! Snapshot-tag mismatch diagnostics.

use std::collections::BTreeSet;

use super::{
	format::{
		HL_CUT_KEYWORD, HL_FILE_HASH_EXAMPLES, HL_GAP_AFTER, HL_GAP_BEFORE, HL_HEADER_COLON,
		HL_PAYLOAD_REPLACE, HL_PUT_KEYWORD,
	},
	messages::{anchored_context_lines, format_context_rows, in_range_lines, json_quote},
};
use crate::{
	error::{EditError, Rejection},
	scan,
};

/// Context needed to explain a stale or unrecognized snapshot tag.
pub struct MismatchDetails {
	pub path:               Option<String>,
	pub expected_file_hash: String,
	pub actual_file_hash:   String,
	pub file_lines:         Vec<String>,
	pub anchor_lines:       Vec<u32>,
	/// `(authored, current)` numbers of anchors an intervening change moved
	/// untouched; `anchor_lines` already holds the current numbers.
	pub moved_anchors:      Vec<(u32, u32)>,
	/// `(authored, nearest current row)` for anchors an intervening change
	/// rewrote. Their rows are shown for context but not marked: the nearest
	/// row holds the rewrite, not the anchored line.
	pub changed_anchors:    Vec<(u32, u32)>,
	/// `(authored, bracketing current row)` for anchors an intervening change
	/// removed. The row is an untouched neighbour, shown but not marked.
	pub removed_anchors:    Vec<(u32, u32)>,
	pub hash_recognized:    bool,
	/// Whether `anchor_lines` were mapped from the tagged version's text to the
	/// current file. False when the store holds no text for the tag (never
	/// issued, or evicted), so the rows sit at the numbers the edit wrote.
	pub anchors_relocated:  bool,
	/// Absolute paths this session has already issued `expected_file_hash` for.
	/// Non-empty when `hash_recognized` is false and the tag belongs to a
	/// different file in the same session — e.g. a worktree lane that pasted a
	/// parent-checkout tag into its own (correctly) relative header.
	pub tag_origin_paths:   Vec<String>,
}

/// Format the required shape of a tagged line anchor.
pub fn format_full_anchor_requirement(raw: Option<&str>) -> String {
	let received = raw.map_or_default(|value| format!(" Received {}.", json_quote(value)));
	format!(
		"a bare line number from read/search output plus the section header content-hash tag (for \
		 example [src/foo.ts#{}] and line \"160\"){received}",
		HL_FILE_HASH_EXAMPLES[0]
	)
}

/// Parse a decorated bare line number such as `>> 16: context`.
fn parse_line_ref(reference: &str) -> Option<u32> {
	let reference = reference
		.trim_start()
		.trim_start_matches(['>', '+', '-', '*']);
	let (number, rest) = scan::digits(reference.trim_start())?;
	let rest = rest.trim_end();
	if let Some(context) = rest.strip_prefix(':') {
		if context.contains('\n') {
			return None;
		}
	} else if !rest.is_empty() {
		return None;
	}
	number.parse().ok()
}

/// Parse a decorated bare line-number reference.
pub fn parse_tag(reference: &str) -> Result<u32, EditError> {
	let Some(line) = parse_line_ref(reference) else {
		return Err(EditError::parse(format!(
			"Invalid line reference. Expected {}.",
			format_full_anchor_requirement(Some(reference))
		)));
	};
	if line < 1 {
		return Err(EditError::parse(format!(
			"Line number must be >= 1, got {line} in \"{reference}\"."
		)));
	}
	Ok(line)
}

/// Validate that a line reference exists in the target.
pub fn validate_line_ref(line: u32, file_lines: &[String]) -> Result<(), EditError> {
	if line < 1 || usize::try_from(line).map_or(true, |line| line > file_lines.len()) {
		return Err(EditError::matched(format!(
			"Line {line} does not exist (file has {} lines)",
			file_lines.len()
		)));
	}
	Ok(())
}

/// Format the complete model-facing snapshot mismatch diagnostic.
pub fn format_mismatch_message(details: &MismatchDetails) -> String {
	let display_lines = mismatch_context_lines(
		&details.anchor_lines,
		details
			.changed_anchors
			.iter()
			.chain(&details.removed_anchors),
		details.file_lines.len(),
	);
	let context = format_context_rows(&display_lines, &details.anchor_lines, &details.file_lines);
	// A tag this session also issued for another file (often the same rows in
	// a sibling checkout) must not be resent here: that is the wrong-tree
	// write the unknown-tag reply's origin lines guard against.
	let offer_resend = !context.is_empty() && details.tag_origin_paths.is_empty();
	let mut lines = if details.hash_recognized {
		let mut lines = vec![
			rejection_lead(details),
			if details.anchors_relocated {
				format!(
					"Section is bound to #{}, but the current file hashes to #{}. If a prior edit in \
					 this session modified this file, copy the [path#newhash] header from that edit's \
					 response; otherwise re-read the file with `read` to refresh the tag before \
					 retrying.",
					details.expected_file_hash, details.actual_file_hash
				)
			} else {
				// Unrelocated rows may not be the ones the edit meant, so the
				// advice is the unknown-tag reply's: check them before resending.
				current_tag_advice(&details.actual_file_hash, offer_resend)
			},
		];
		if !details.moved_anchors.is_empty() {
			lines.push(format!(
				"Lines moved since #{}: {}. The rows below use the current numbers; anchors at the \
				 old numbers now name other lines.",
				details.expected_file_hash,
				format_moves(&details.moved_anchors)
			));
		}
		for (label, anchors) in
			[("Changed", &details.changed_anchors), ("Removed", &details.removed_anchors)]
		{
			if !anchors.is_empty() {
				lines.push(format_estimates(label, &details.expected_file_hash, anchors));
			}
		}
		lines
	} else {
		let mut lines = vec![rejection_lead(details)];
		// Name the absolute paths this session has already issued the tag for,
		// so a lane that pasted a tag from a sibling file (typically the parent
		// checkout) doesn't follow the suggestion into a wrong-tree write.
		// One path is the common case; show all so the model can pick the
		// right one when more than one file shares the tag.
		for origin in &details.tag_origin_paths {
			lines.push(format!(
				"Hash #{} was issued in this session for {origin}.",
				details.expected_file_hash
			));
		}
		lines.push(current_tag_advice(&details.actual_file_hash, offer_resend));
		lines
	};
	if !context.is_empty() {
		lines.push(String::new());
		lines.extend(context);
	}
	lines.join("\n")
}

/// `Edit rejected for a.ts: …`: the first line of every tag reply.
fn rejection_lead(details: &MismatchDetails) -> String {
	let path = details
		.path
		.as_ref()
		.map_or_default(|path| format!(" for {path}"));
	if details.hash_recognized {
		format!("Edit rejected{path}: file changed between read and edit.")
	} else if details.expected_file_hash.is_empty() {
		format!(
			"Edit rejected{path}: the header needs this file's current tag, #{}.",
			details.actual_file_hash
		)
	} else {
		format!("Edit rejected{path}: hash #{} is not from this session.", details.expected_file_hash)
	}
}

/// A tag reply's wording for a reply that joins other files' replies.
///
/// The rows the edit anchors on, and the header to resend under; the rows
/// around them are left to the caller's check that the session already
/// displayed them.
///
/// `None` when the reply says more than rows around anchors — lines a change
/// moved, or a tag another file holds — or would show no row.
pub fn compact_mismatch_message(details: &MismatchDetails) -> Option<String> {
	if details.anchors_relocated || !details.tag_origin_paths.is_empty() {
		return None;
	}
	let anchors = in_range_lines(&details.anchor_lines, details.file_lines.len());
	let rows = format_context_rows(&anchors, &details.anchor_lines, &details.file_lines);
	if rows.is_empty() {
		return None;
	}
	let path = details.path.as_deref()?;
	let shown = if rows.len() == 1 {
		"this is the row"
	} else {
		"these are the rows"
	};
	Some(format!(
		"{}\n{}\nResend under [{path}#{}] if {shown} you meant.",
		rejection_lead(details),
		rows.join("\n"),
		details.actual_file_hash
	))
}

/// Rows a stale-tag reply prints: [`MISMATCH_CONTEXT`] around each current
/// anchor and around each `(authored, nearest row)` estimate of a changed or
/// removed anchor.
///
/// [`MISMATCH_CONTEXT`]: super::messages::MISMATCH_CONTEXT
pub fn mismatch_context_lines<'a>(
	anchor_lines: &[u32],
	estimates: impl IntoIterator<Item = &'a (u32, u32)>,
	line_count: usize,
) -> BTreeSet<u32> {
	let mut centers = anchor_lines.to_vec();
	centers.extend(estimates.into_iter().map(|&(_, near)| near));
	anchored_context_lines(&centers, line_count)
}

/// `Changed since #T: line 20 (nearest current row 25). …` for one kind of
/// `(authored, nearest row)` estimate.
fn format_estimates(label: &str, expected_file_hash: &str, anchors: &[(u32, u32)]) -> String {
	let mut authored: Vec<u32> = anchors.iter().map(|&(old, _)| old).collect();
	authored.sort_unstable();
	authored.dedup();
	let mut nearest: Vec<u32> = anchors.iter().map(|&(_, near)| near).collect();
	nearest.sort_unstable();
	nearest.dedup();
	format!(
		"{label} since #{expected_file_hash}: line {} (nearest current {} {}). Check what now \
		 stands there before anchoring an edit on it.",
		format_line_runs(&authored),
		if nearest.len() == 1 { "row" } else { "rows" },
		format_line_runs(&nearest)
	)
}

/// `3, 7-9`: ascending, deduplicated line numbers grouped into runs.
fn format_line_runs(lines: &[u32]) -> String {
	lines
		.chunk_by(|&a, &b| b == a + 1)
		.map(|run| {
			let (first, last) = (run[0], run[run.len() - 1]);
			if first == last {
				first.to_string()
			} else {
				format!("{first}-{last}")
			}
		})
		.collect::<Vec<_>>()
		.join(", ")
}

/// `11→17, 20-22→26-28`: moves grouped into runs that shift together.
fn format_moves(moves: &[(u32, u32)]) -> String {
	let mut sorted = moves.to_vec();
	sorted.sort_unstable();
	sorted
		.chunk_by(|&(old_a, new_a), &(old_b, new_b)| old_b == old_a + 1 && new_b == new_a + 1)
		.map(|run| {
			let (first_old, first_new) = run[0];
			let (last_old, last_new) = run[run.len() - 1];
			if run.len() == 1 {
				format!("{first_old}→{first_new}")
			} else {
				format!("{first_old}-{last_old}→{first_new}-{last_new}")
			}
		})
		.collect::<Vec<_>>()
		.join(", ")
}

/// What to do with an unknown tag. It may be real (a restart or store
/// eviction forgets issued tags), so when the rows are shown the advice
/// offers the current tag for them instead of sending the model back to
/// output it already copied from.
fn current_tag_advice(actual_file_hash: &str, offer_resend: bool) -> String {
	if offer_resend {
		format!(
			"The current file hashes to #{actual_file_hash}. If the rows below are the ones you \
			 mean, resend the edit under #{actual_file_hash}; otherwise re-read the file with `read` \
			 and copy its [path#tag] header verbatim."
		)
	} else {
		format!(
			"The current file hashes to #{actual_file_hash}. Re-read the file with `read` and copy \
			 its [path#tag] header verbatim."
		)
	}
}

/// Diagnostic for input whose only content is a section header.
///
/// With no ops to apply, it names the file's current tag to put them under and
/// the op forms that go there. No rows are shown, so ops on rows the model has
/// not seen still hit the seen-line guard.
pub fn format_header_only_message(path: &str, actual_file_hash: &str) -> String {
	let put = HL_PUT_KEYWORD;
	let cut = HL_CUT_KEYWORD;
	let colon = HL_HEADER_COLON;
	let (before, after) = (HL_GAP_BEFORE, HL_GAP_AFTER);
	let payload = HL_PAYLOAD_REPLACE;
	format!(
		"Edit rejected for {path}: no ops follow the header; put them under this file's current \
		 tag, #{actual_file_hash}. Each op goes on its own line below the header: `{put} \
		 N.=M{colon}` replaces lines N-M and `{put} {before}N{colon}` or `{put} {after}N{colon}` \
		 inserts before or after line N, each followed by `{payload}`-prefixed body rows; `{cut} \
		 N.=M` deletes lines N-M."
	)
}

/// Rejection for a missing header path whose name and tag match one read file.
///
/// The edit never rebinds onto that file; the reply names it so the model
/// re-issues under its path.
pub fn tag_path_missing_error(authored: &str, issued_for: &str, tag: &str) -> EditError {
	EditError::rejected(
		Rejection::FileNotFound,
		format!(
			"File not found: {authored}. Hash #{tag} was issued in this session for {issued_for}; if \
			 that is the file you mean, re-issue the edit under [{issued_for}#{tag}]. Nothing was \
			 applied."
		),
	)
}

/// Rejection for a file matching the tag that never held it in this session.
///
/// Other paths did: identical files (a sibling checkout, a copied fixture)
/// share a tag, so the header resolved to a file other than the one read.
pub fn tag_from_other_file_error(
	authored: &str,
	resolved: &str,
	tag: &str,
	origins: &[String],
) -> EditError {
	EditError::rejected(
		Rejection::OtherFileTag,
		format!(
			"Edit rejected for {authored}: the header resolves to {resolved}, but hash #{tag} was \
			 issued in this session for {} (identical content shares a tag). Nothing was applied. To \
			 edit the file you read, put its full path in the header; to edit {resolved}, read it \
			 first.",
			origins.join(", ")
		),
	)
}

/// Construct a tag rejection from mismatch details.
pub fn mismatch_error(details: &MismatchDetails) -> EditError {
	let reason = if details.hash_recognized {
		Rejection::StaleTag
	} else if details.expected_file_hash.is_empty() {
		Rejection::MissingTag
	} else if details.tag_origin_paths.is_empty() {
		Rejection::UnknownTag
	} else {
		Rejection::OtherFileTag
	};
	EditError::rejected(reason, format_mismatch_message(details))
}
