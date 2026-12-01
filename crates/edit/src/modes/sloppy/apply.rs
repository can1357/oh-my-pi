//! Sloppy matching and application: pattern parsing, candidate location,
//! rewrite planning, overlap reconciliation and sequencing, echo recovery, and
//! the per-operation apply.
//!
//! Port of `packages/coding-agent/src/edit/sloppy.ts` lines 1651–4258.

use std::{
	borrow::Cow,
	cell::OnceCell,
	collections::{BTreeMap, BTreeSet, HashMap, HashSet},
	iter,
	path::Path,
};

use omp_ast::{SupportLang, block::standalone_block_at};

use super::{
	parse::{
		ParsedSection, decode_literal_markers, find_opener, has_marker_lines, missing_unmarked_lines,
		operation_payload, parse_section,
	},
	types::{
		BlockGap, Candidate, CandidateResult, EdgeGaps, LiteralFallback, MAX_CANDIDATES,
		MAX_COMBINATIONS, NormalizedText, Occurrence, Operation, OperationRewrite,
		PARSE_FAILURE_NOTICE, ParsedPattern, PatternToken, Placement, PlannedEdit, SelectionPair,
		markers::{GAP, SELECT_CLOSE, SELECT_DIVIDER, SELECT_OPEN},
	},
};
use crate::{
	engine::Location,
	error::{EditError, Rejection},
	fuzzy::{PatternDistance, levenshtein_within},
	store::{EditStore, payload_hash},
	text::normalize_unicode,
};

/// What an apply is for, which decides how much work its failures get and
/// whether it may write session state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApplyPass {
	/// The real apply: records no-op repeats in the store, and re-locates the
	/// rejected operations in the final text for their reports.
	Stage,
	/// The final preview of complete arguments: reads the store, never
	/// writes it, and reports only whether the text changed.
	Preview,
	/// A preview of arguments still streaming: like [`Self::Preview`], plus a
	/// trailing `*** Find` without its `*** Replace` is dropped instead of
	/// run through the recovery ladder, and failures are not explained (no
	/// closest-match search, no file excerpts), since every one is
	/// discarded.
	Streaming,
}

impl ApplyPass {
	pub const fn streaming(self) -> bool {
		matches!(self, Self::Streaming)
	}
}

/// State shared by every operation in one file section.
pub struct ApplyContext<'a> {
	pub path:      &'a str,
	pub notes:     &'a mut Vec<String>,
	pub store:     &'a EditStore,
	pub canonical: &'a Location,
	pub pass:      ApplyPass,
}

/// One text operations are located in, normalized at most once however many
/// operations (and recovery attempts) search it.
pub(crate) struct Haystack<'a> {
	pub content: &'a str,
	normalized:  OnceCell<NormalizedText>,
	/// Failures need only be told apart, not explained: skip the
	/// closest-match search and the file excerpts.
	pub quick:   bool,
}

impl<'a> Haystack<'a> {
	pub(crate) const fn new(content: &'a str, quick: bool) -> Self {
		Self { content, normalized: OnceCell::new(), quick }
	}

	pub(crate) fn normalized(&self) -> &NormalizedText {
		self.normalized.get_or_init(|| normalize_text(self.content))
	}
}

/// Normalize matching text while retaining source byte boundaries.
pub fn normalize_text(source: &str) -> NormalizedText {
	let mut text = String::with_capacity(source.len());
	let mut starts = Vec::with_capacity(source.len());
	let mut ends = Vec::with_capacity(source.len());
	for (start, character) in source.char_indices() {
		let end = start + character.len_utf8();
		if character.is_ascii_whitespace() {
			continue;
		}
		let normalized = if character.is_ascii() {
			character.to_string()
		} else {
			normalize_unicode(&character.to_string())
		};
		text.push_str(&normalized);
		starts.extend(iter::repeat_n(start, normalized.len()));
		ends.extend(iter::repeat_n(end, normalized.len()));
	}
	NormalizedText { text, starts, ends }
}

/// Leading whitespace width of `line`.
fn indent_width(line: &str) -> usize {
	line.len() - line.trim_start_matches([' ', '\t']).len()
}

/// Authored indentation around the `…` line at `line_start..line_end` of
/// `pattern`; `None` when no line precedes or follows it.
fn block_gap(pattern: &str, line_start: usize, line_end: usize) -> Option<BlockGap> {
	let opener = pattern[..line_start]
		.lines()
		.rev()
		.find(|line| !line.trim().is_empty())?;
	let closer = pattern[line_end..]
		.lines()
		.find(|line| !line.trim().is_empty())?;
	Some(BlockGap { opener_indent: indent_width(opener), closer_indent: indent_width(closer) })
}

fn visible_identifier(text: &str) -> bool {
	text
		.chars()
		.any(|character| character.is_alphanumeric() || matches!(character, '_' | '$'))
}

fn literal_pattern(text: &str, number: usize) -> Result<ParsedPattern, EditError> {
	let normalized = normalize_text(text).text;
	if normalized.is_empty() {
		return Err(EditError::matched(format!("Operation {number} has no visible current text.")));
	}
	Ok(ParsedPattern {
		tokens:                   vec![PatternToken::Literal { text: text.to_owned(), normalized }],
		edge_gaps:                EdgeGaps::default(),
		selection_start:          0,
		selection_end:            1,
		insertion:                false,
		line_insertion:           false,
		selected_capture_indices: Vec::new(),
		selection_ranges:         Vec::new(),
		selection_pairs:          Vec::new(),
		literal_fallback:         None,
	})
}

pub(crate) fn parse_pattern(
	pattern: &str,
	operation_number: usize,
) -> Result<ParsedPattern, EditError> {
	if pattern.trim().is_empty() {
		return Err(EditError::matched(format!(
			"Operation {operation_number} has an empty pattern."
		)));
	}
	let open_count = pattern.matches(SELECT_OPEN).count();
	let close_count = pattern.matches(SELECT_CLOSE).count();
	if open_count > close_count {
		return Err(EditError::matched(format!(
			"Operation {operation_number} has an unclosed selection marker {SELECT_OPEN}; add \
			 closing {SELECT_CLOSE}."
		)));
	}
	if close_count > open_count {
		return Err(EditError::matched(format!(
			"Operation {operation_number} has an unmatched closing selection marker {SELECT_CLOSE}; \
			 add opening {SELECT_OPEN}."
		)));
	}
	let has_gap = pattern.contains(GAP);
	let has_selection = pattern.contains(SELECT_OPEN);
	if !has_gap && !has_selection {
		return literal_pattern(pattern, operation_number);
	}

	let mut tokens = Vec::new();
	let mut literal = String::new();
	let mut capture_count = 0;
	let mut selection_boundaries = Vec::new();
	let mut selection_line_starts = Vec::new();
	let mut selection_raw_offsets = Vec::new();
	let flush = |tokens: &mut Vec<PatternToken>, literal: &mut String| {
		if literal.is_empty() {
			return;
		}
		let normalized = normalize_text(literal).text;
		if normalized.is_empty() {
			literal.clear();
		} else {
			tokens.push(PatternToken::Literal { text: std::mem::take(literal), normalized });
		}
	};
	let mut index = 0;
	while index < pattern.len() {
		let rest = &pattern[index..];
		if rest.starts_with(GAP) {
			flush(&mut tokens, &mut literal);
			if matches!(tokens.last(), Some(PatternToken::Gap { .. })) {
				return Err(EditError::matched(format!(
					"Operation {operation_number} has adjacent {GAP}; use one ellipsis."
				)));
			}
			let line_start = pattern[..index].rfind('\n').map_or(0, |at| at + 1);
			let line_end = pattern[index + GAP.len()..]
				.find('\n')
				.map_or(pattern.len(), |at| index + GAP.len() + at);
			let before = pattern[line_start..index]
				.replace(SELECT_OPEN, "")
				.replace(SELECT_CLOSE, "");
			let after = pattern[index + GAP.len()..line_end]
				.replace(SELECT_OPEN, "")
				.replace(SELECT_CLOSE, "");
			tokens.push(PatternToken::Gap {
				capture_index: capture_count,
				line_bounded:  !before.trim().is_empty() && !after.trim().is_empty(),
				block:         (before.trim().is_empty() && after.trim().is_empty())
					.then(|| block_gap(pattern, line_start, line_end))
					.flatten(),
			});
			capture_count += 1;
			index += GAP.len();
			continue;
		}
		if rest.starts_with(SELECT_OPEN) || rest.starts_with(SELECT_CLOSE) {
			let opening = rest.starts_with(SELECT_OPEN);
			flush(&mut tokens, &mut literal);
			selection_boundaries.push(tokens.len());
			selection_raw_offsets.push(index);
			let line_start = pattern[..index].rfind('\n').map_or(0, |at| at + 1);
			selection_line_starts.push(opening && pattern[line_start..index].trim().is_empty());
			index += if opening {
				SELECT_OPEN.len()
			} else {
				SELECT_CLOSE.len()
			};
			continue;
		}
		let character = rest.chars().next().expect("non-empty suffix");
		literal.push(character);
		index += character.len_utf8();
	}
	flush(&mut tokens, &mut literal);

	let mut stripped_leading = 0;
	while matches!(tokens.first(), Some(PatternToken::Gap { .. })) {
		tokens.remove(0);
		stripped_leading += 1;
	}
	let mut stripped_trailing = 0;
	while matches!(tokens.last(), Some(PatternToken::Gap { .. })) {
		tokens.pop();
		stripped_trailing += 1;
	}
	let edge_gaps = EdgeGaps { leading: stripped_leading > 0, trailing: stripped_trailing > 0 };
	// An edge gap spans nothing inside the match: the newline joining a
	// whole-line `…` to its neighbour belongs to the gap, not the anchor, and
	// the surviving captures renumber from zero.
	if edge_gaps.leading
		&& let Some(PatternToken::Literal { text, .. }) = tokens.first_mut()
		&& let Some(rest) = text.strip_prefix('\n')
	{
		*text = rest.strip_prefix('\r').unwrap_or(rest).to_owned();
	}
	if edge_gaps.trailing
		&& let Some(PatternToken::Literal { text, .. }) = tokens.last_mut()
		&& let Some(rest) = text.strip_suffix('\n')
	{
		*text = rest.strip_suffix('\r').unwrap_or(rest).to_owned();
	}
	for token in &mut tokens {
		if let PatternToken::Gap { capture_index, .. } = token {
			*capture_index -= stripped_leading;
		}
	}
	for boundary in &mut selection_boundaries {
		*boundary = boundary.saturating_sub(stripped_leading).min(tokens.len());
	}
	let literals = tokens
		.iter()
		.filter_map(|token| match token {
			PatternToken::Literal { normalized, .. } => Some(normalized),
			PatternToken::Gap { .. } => None,
		})
		.collect::<Vec<_>>();
	if literals.is_empty() {
		return Err(EditError::matched(format!(
			"Operation {operation_number} needs visible current text."
		)));
	}
	if !literals.iter().any(|literal| visible_identifier(literal)) {
		return Err(EditError::matched(format!(
			"Operation {operation_number} pattern is too generic; include a distinctive name or \
			 statement."
		)));
	}
	let empty_double =
		selection_boundaries.len() == 2 && selection_boundaries[0] == selection_boundaries[1];
	let insertion = selection_boundaries.len() == 1 || empty_double;
	let explicit_single = selection_boundaries.len() == 2 && !empty_double;
	let selection_start = if insertion || explicit_single {
		selection_boundaries[0]
	} else {
		0
	};
	let selection_end = if insertion {
		selection_start
	} else if explicit_single {
		selection_boundaries[1]
	} else {
		tokens.len()
	};
	let mut selection_pairs = Vec::new();
	if !selection_boundaries.is_empty() && selection_boundaries.len().is_multiple_of(2) {
		for pair_index in 0..selection_boundaries.len() / 2 {
			let start = selection_boundaries[pair_index * 2];
			let end = selection_boundaries[pair_index * 2 + 1];
			let capture_indices = tokens[start..end]
				.iter()
				.filter_map(|token| match token {
					PatternToken::Gap { capture_index, .. } => Some(*capture_index),
					PatternToken::Literal { .. } => None,
				})
				.collect();
			selection_pairs.push(SelectionPair {
				start,
				end,
				capture_indices,
				line_insertion: start == end
					&& selection_line_starts
						.get(pair_index * 2)
						.copied()
						.unwrap_or(false),
				gap_only: start < end
					&& tokens[start..end]
						.iter()
						.all(|token| matches!(token, PatternToken::Gap { .. })),
			});
		}
	}
	let selection_ranges = if selection_pairs.len() > 1 {
		selection_pairs
			.iter()
			.map(|pair| (pair.start, pair.end))
			.collect()
	} else {
		Vec::new()
	};
	let selected_capture_indices = tokens[selection_start..selection_end]
		.iter()
		.filter_map(|token| match token {
			PatternToken::Gap { capture_index, .. } => Some(*capture_index),
			PatternToken::Literal { .. } => None,
		})
		.collect();
	let literal_fallback = if selection_ranges.is_empty() && pattern.contains(GAP) {
		let fallback = pattern.replace(SELECT_OPEN, "").replace(SELECT_CLOSE, "");
		let normalized = normalize_text(&fallback).text;
		let normalized_offset = |raw: usize| {
			normalize_text(
				&pattern[..raw]
					.replace(SELECT_OPEN, "")
					.replace(SELECT_CLOSE, ""),
			)
			.text
			.len()
		};
		Some(LiteralFallback {
			selection_start: if insertion || explicit_single {
				normalized_offset(selection_raw_offsets[0])
			} else {
				0
			},
			selection_end: if insertion {
				normalized_offset(selection_raw_offsets[0])
			} else if explicit_single {
				normalized_offset(selection_raw_offsets[1])
			} else {
				normalized.len()
			},
			insertion,
			normalized,
		})
	} else {
		None
	};
	Ok(ParsedPattern {
		tokens,
		edge_gaps,
		selection_start,
		selection_end,
		insertion,
		line_insertion: insertion && selection_line_starts.first().copied().unwrap_or(false),
		selected_capture_indices,
		selection_ranges,
		selection_pairs,
		literal_fallback,
	})
}

fn exact_occurrences(content: &str, pattern: &str) -> Vec<Occurrence> {
	if pattern.is_empty() {
		return Vec::new();
	}
	let mut result = Vec::new();
	let mut from = 0;
	while from <= content.len().saturating_sub(pattern.len()) {
		let Some(relative) = content[from..].find(pattern) else {
			break;
		};
		let start = from + relative;
		result.push(Occurrence {
			start,
			end: start + pattern.len(),
			distance: 0,
			punctuation_edits: 0,
		});
		from = start + content[start..].chars().next().map_or(1, char::len_utf8);
	}
	result
}

fn operator_signature(text: &str) -> String {
	text
		.chars()
		.filter(|character| !(character.is_alphanumeric() || matches!(character, '_' | '$')))
		.collect()
}

fn differs_by_one_punctuation_insertion(left: &str, right: &str) -> bool {
	let left = left.chars().collect::<Vec<_>>();
	let right = right.chars().collect::<Vec<_>>();
	if left.len().abs_diff(right.len()) != 1 {
		return false;
	}
	let (shorter, longer) = if left.len() < right.len() {
		(&left, &right)
	} else {
		(&right, &left)
	};
	let mut short_index = 0;
	let mut inserted = None;
	for character in longer {
		if shorter.get(short_index) == Some(character) {
			short_index += 1;
			continue;
		}
		if inserted.is_some() {
			return false;
		}
		inserted = Some(*character);
	}
	inserted.is_some_and(|character| !matches!(character, '{' | '}' | '(' | ')' | '[' | ']'))
}

fn fuzzy_occurrences(content: &str, pattern: &str, allow_punctuation: bool) -> Vec<Occurrence> {
	// These are only work limits. JS measured UTF-16 units; byte lengths are
	// intentionally acceptable here.
	if content.is_empty() || content.len() > 50_000 {
		return Vec::new();
	}
	if pattern.len() < 6 {
		return exact_occurrences(content, pattern);
	}
	let limit = 3.min(1.max(((pattern.len() as f64) * 0.12).floor() as usize));
	let seed_length = 5.min(3.max(pattern.len().saturating_sub(limit)));
	let offsets = [0, (pattern.len() - seed_length) / 2, pattern.len() - seed_length];
	let structural = operator_signature(pattern);
	let mut starts = BTreeSet::new();
	for offset in offsets {
		if !pattern.is_char_boundary(offset) || !pattern.is_char_boundary(offset + seed_length) {
			continue;
		}
		let seed = &pattern[offset..offset + seed_length];
		let mut from = 0;
		while from <= content.len().saturating_sub(seed.len()) {
			let Some(relative) = content[from..].find(seed) else {
				break;
			};
			let found = from + relative;
			for delta in -(limit as isize)..=limit as isize {
				let start = found as isize - offset as isize + delta;
				if start >= 0
					&& (start as usize) < content.len()
					&& content.is_char_boundary(start as usize)
				{
					starts.insert(start as usize);
				}
			}
			from = found + seed.chars().next().map_or(1, char::len_utf8);
		}
	}
	// Same work-limit exception as the TypeScript implementation.
	if starts.is_empty() && content.len() <= 10_000 {
		starts.extend(content.char_indices().map(|(index, _)| index));
	}
	let pattern_chars: Vec<char> = pattern.chars().collect();
	let mut candidate_chars = Vec::new();
	let mut raw = Vec::new();
	for start in starts {
		let mut best: Option<Occurrence> = None;
		for length in pattern.len().saturating_sub(limit).max(1)..=pattern.len() + limit {
			// Only a distance within `limit` that beats the best so far counts.
			let max = match best {
				Some(current) if current.distance == 0 => break,
				Some(current) => limit.min(current.distance - 1),
				None => limit,
			};
			let end = start + length;
			if end > content.len() || !content.is_char_boundary(end) {
				continue;
			}
			let candidate = &content[start..end];
			let signature = operator_signature(candidate);
			let punctuation_edits = usize::from(signature != structural);
			if punctuation_edits != 0
				&& (!allow_punctuation
					|| !differs_by_one_punctuation_insertion(&structural, &signature))
			{
				continue;
			}
			candidate_chars.clear();
			candidate_chars.extend(candidate.chars());
			let Some(distance) = levenshtein_within(&pattern_chars, &candidate_chars, max) else {
				continue;
			};
			best = Some(Occurrence { start, end, distance, punctuation_edits });
		}
		if let Some(best) = best {
			raw.push(best);
		}
	}
	raw.sort_by_key(|entry| (entry.distance, entry.start));
	let mut distinct: Vec<Occurrence> = Vec::new();
	for candidate in raw {
		if distinct
			.iter()
			.any(|kept| candidate.start < kept.end && candidate.end > kept.start)
		{
			continue;
		}
		distinct.push(candidate);
	}
	distinct.sort_by_key(|entry| entry.start);
	distinct
}

fn source_start(normalized: &NormalizedText, offset: usize, fallback: usize) -> usize {
	normalized.starts.get(offset).copied().unwrap_or(fallback)
}
fn source_end(normalized: &NormalizedText, offset: usize, fallback: usize) -> usize {
	if offset == 0 {
		0
	} else {
		normalized.ends.get(offset - 1).copied().unwrap_or(fallback)
	}
}

/// Whether a candidate's selection spans can be applied without corrupting the
/// rewrite.
///
/// Consumers ([`rewrite_selection_spans`], the ambiguity-outcome projector, and
/// [`rewrite_proves_whole_span`]) assume the spans are ordered,
/// non-overlapping, distinct-start sub-ranges of `[start, end]`. Garbled `⟪…⟫`
/// marker glyphs can resolve pairs that overlap or fall outside that range;
/// splicing such a pair would index `content` (or the mutated
/// `content[start..end]` buffer) on an out-of-range or mid-char edge and panic
/// the worker instead of reporting a miss. Rejecting the candidate lets the
/// miss surface as an [`EditError`].
fn selection_spans_usable(spans: &[(usize, usize)], start: usize, end: usize) -> bool {
	let mut ordered: Vec<(usize, usize)> = spans.to_vec();
	ordered.sort_unstable();
	let mut cursor = start;
	let mut previous_start: Option<usize> = None;
	for (span_start, span_end) in ordered {
		if span_start < cursor
			|| span_start > span_end
			|| span_end > end
			|| previous_start == Some(span_start)
		{
			return false;
		}
		previous_start = Some(span_start);
		cursor = span_end;
	}
	true
}
fn preceding_literal(tokens: &[PatternToken], boundary: usize) -> Option<usize> {
	(0..boundary)
		.rev()
		.find(|index| matches!(tokens[*index], PatternToken::Literal { .. }))
}
fn following_literal(tokens: &[PatternToken], boundary: usize) -> Option<usize> {
	(boundary..tokens.len()).find(|index| matches!(tokens[*index], PatternToken::Literal { .. }))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MatchMode {
	Raw,
	Normalized,
	Fuzzy,
}

fn resolve_boundary(
	boundary: usize,
	kind: u8,
	pattern: &ParsedPattern,
	matches: &HashMap<usize, Occurrence>,
	normalized: &NormalizedText,
	mode: MatchMode,
	content: Option<&str>,
) -> usize {
	let previous_index = preceding_literal(&pattern.tokens, boundary);
	let next_index = following_literal(&pattern.tokens, boundary);
	let previous = previous_index.and_then(|index| matches.get(&index));
	let next = next_index.and_then(|index| matches.get(&index));
	let immediate_previous =
		boundary > 0 && matches!(pattern.tokens[boundary - 1], PatternToken::Literal { .. });
	let immediate_next = boundary < pattern.tokens.len()
		&& matches!(pattern.tokens[boundary], PatternToken::Literal { .. });
	let raw = mode == MatchMode::Raw;
	let start_at = |offset| {
		if raw {
			offset
		} else {
			source_start(normalized, offset, content.map_or(normalized.text.len(), str::len))
		}
	};
	let end_at = |offset| {
		if raw {
			offset
		} else {
			source_end(normalized, offset, content.map_or(normalized.text.len(), str::len))
		}
	};
	if kind == 2 {
		if let Some(next) = next {
			return start_at(next.start);
		}
		if let Some(previous) = previous {
			let offset = end_at(previous.end);
			if let Some(content) = content
				&& offset > 0
				&& content.as_bytes().get(offset - 1) != Some(&b'\n')
				&& let Some(newline) = content[offset..].find('\n')
			{
				return offset + newline + 1;
			}
			return offset;
		}
	}
	if kind == 0 {
		if immediate_next && let Some(next) = next {
			return start_at(next.start);
		}
		if let Some(previous) = previous {
			return end_at(previous.end);
		}
		if let Some(next) = next {
			return start_at(next.start);
		}
	}
	if immediate_previous && let Some(previous) = previous {
		return end_at(previous.end);
	}
	if let Some(next) = next {
		return start_at(next.start);
	}
	previous.map_or(0, |entry| end_at(entry.end))
}

/// A comment continuation must not consume stars from a line-leading opener.
fn starts_in_comment_opener(content: &str, offset: usize) -> bool {
	let tail = &content[offset..];
	if !tail.starts_with(['*', '/']) {
		return false;
	}
	let before = content[..offset]
		.rsplit('\n')
		.next()
		.unwrap_or("")
		.trim_ascii_start();
	if before.is_empty() {
		return tail.starts_with("/*");
	}
	tail.starts_with('*')
		&& before
			.strip_prefix('/')
			.is_some_and(|prefix| prefix.bytes().all(|byte| byte == b'*'))
}

/// Every way `pattern` matches `content` in `mode`. With `strict_blocks`, the
/// line closing a block range must satisfy `Search::closes_block`.
fn collect_candidates(
	content: &str,
	normalized: &NormalizedText,
	pattern: &ParsedPattern,
	mode: MatchMode,
	allow_punctuation: bool,
	strict_blocks: bool,
) -> CandidateResult {
	let literal_indices = pattern
		.tokens
		.iter()
		.enumerate()
		.filter_map(|(index, token)| matches!(token, PatternToken::Literal { .. }).then_some(index))
		.collect::<Vec<_>>();
	let mut occurrences = HashMap::new();
	for index in &literal_indices {
		let PatternToken::Literal { text, normalized: needle } = &pattern.tokens[*index] else {
			unreachable!()
		};
		let mut values = match mode {
			MatchMode::Raw => exact_occurrences(content, text),
			MatchMode::Normalized => exact_occurrences(&normalized.text, needle),
			MatchMode::Fuzzy => fuzzy_occurrences(&normalized.text, needle, allow_punctuation),
		};
		if mode != MatchMode::Raw
			&& text
				.trim_ascii_start()
				.strip_prefix('*')
				.is_some_and(|rest| rest.starts_with([' ', '\t']))
		{
			values.retain(|occurrence| {
				!starts_in_comment_opener(
					content,
					source_start(normalized, occurrence.start, content.len()),
				)
			});
		}
		if values.is_empty() {
			return CandidateResult { candidates: Vec::new(), overflow: false };
		}
		occurrences.insert(*index, values);
	}
	struct Search<'a> {
		content:           &'a str,
		normalized:        &'a NormalizedText,
		pattern:           &'a ParsedPattern,
		mode:              MatchMode,
		literal_indices:   &'a [usize],
		occurrences:       &'a HashMap<usize, Vec<Occurrence>>,
		allow_punctuation: bool,
		/// Hold the line after a block-range `…` to [`Search::closes_block`].
		strict_blocks:     bool,
		chosen:            HashMap<usize, Occurrence>,
		candidates:        Vec<Candidate>,
		combinations:      usize,
		overflow:          bool,
	}
	impl Search<'_> {
		/// Source range of an occurrence's text without surrounding whitespace.
		fn visible_span(&self, occurrence: Occurrence) -> (usize, usize) {
			if self.mode == MatchMode::Raw {
				let text = &self.content[occurrence.start..occurrence.end];
				let start = occurrence.end - text.trim_start().len();
				return (start, occurrence.start + text.trim_end().len());
			}
			(self.source_start(occurrence.start), self.source_end(occurrence.end))
		}

		/// Whether `closer` is the closing line a block range (first line, `…`,
		/// last line) asks for, given the occurrence chosen for its `opener`.
		///
		/// The closing line starts its file line, ends it when it is the whole
		/// last line of the Find, and sits against the opening line as authored:
		/// same indentation when both were typed alike, otherwise deeper or
		/// shallower in the same direction, or at exactly the typed width. That
		/// skips nested closers and continued ones such as `} else {`, which the
		/// shortest match would stop at.
		fn closes_block(
			&self,
			token_index: usize,
			block: BlockGap,
			opener: Occurrence,
			closer: Occurrence,
		) -> bool {
			let content = self.content;
			let line_start = |offset: usize| content[..offset].rfind('\n').map_or(0, |at| at + 1);
			let (closer_start, closer_end) = self.visible_span(closer);
			let closer_line = line_start(closer_start);
			if content[closer_line..closer_start]
				.contains(|character| !matches!(character, ' ' | '\t'))
			{
				return false;
			}
			let PatternToken::Literal { text, .. } = &self.pattern.tokens[token_index] else {
				return true;
			};
			let ends_find =
				token_index + 1 == self.pattern.tokens.len() && !self.pattern.edge_gaps.trailing;
			if ends_find && !text.trim().contains('\n') {
				let line_end = content[closer_end..]
					.find('\n')
					.map_or(content.len(), |at| closer_end + at);
				if !content[closer_end..line_end].trim().is_empty() {
					return false;
				}
			}
			let (_, opener_end) = self.visible_span(opener);
			let opener_indent = indent_width(&content[line_start(opener_end)..]);
			let closer_indent = closer_start - closer_line;
			let authored = block.closer_indent.cmp(&block.opener_indent);
			authored == closer_indent.cmp(&opener_indent)
				|| (block.closer_indent > 0 && block.closer_indent == closer_indent)
		}

		fn source_start(&self, offset: usize) -> usize {
			if self.mode == MatchMode::Raw {
				offset
			} else {
				source_start(self.normalized, offset, self.content.len())
			}
		}

		fn source_end(&self, offset: usize) -> usize {
			if self.mode == MatchMode::Raw {
				offset
			} else {
				source_end(self.normalized, offset, self.content.len())
			}
		}

		fn visit(&mut self, position: usize) {
			if self.overflow {
				return;
			}
			if self.candidates.len() >= MAX_CANDIDATES || self.combinations >= MAX_COMBINATIONS {
				self.overflow = true;
				return;
			}
			if position == self.literal_indices.len() {
				if self.allow_punctuation
					&& self
						.literal_indices
						.iter()
						.map(|index| self.chosen[index].punctuation_edits)
						.sum::<usize>()
						> 1
				{
					return;
				}
				self.combinations += 1;
				let content = self.pattern.line_insertion.then_some(self.content);
				let start = resolve_boundary(
					self.pattern.selection_start,
					if self.pattern.insertion { 2 } else { 0 },
					self.pattern,
					&self.chosen,
					self.normalized,
					self.mode,
					content,
				);
				let end = resolve_boundary(
					self.pattern.selection_end,
					if self.pattern.insertion { 2 } else { 1 },
					self.pattern,
					&self.chosen,
					self.normalized,
					self.mode,
					content,
				);
				let first = self.chosen[&self.literal_indices[0]];
				let last = self.chosen[&self.literal_indices[self.literal_indices.len() - 1]];
				if start > end {
					return;
				}
				let capture_count = self
					.pattern
					.tokens
					.iter()
					.filter(|token| matches!(token, PatternToken::Gap { .. }))
					.count();
				let mut captures = vec![String::new(); capture_count];
				for (token_index, token) in self.pattern.tokens.iter().enumerate() {
					let PatternToken::Gap { capture_index, .. } = token else {
						continue;
					};
					let (Some(before_index), Some(after_index)) = (
						preceding_literal(&self.pattern.tokens, token_index),
						following_literal(&self.pattern.tokens, token_index + 1),
					) else {
						return;
					};
					let capture_start = self.source_end(self.chosen[&before_index].end);
					let capture_end = self.source_start(self.chosen[&after_index].start);
					self.content[capture_start..capture_end].clone_into(&mut captures[*capture_index]);
				}
				let selection_spans = self
					.pattern
					.selection_pairs
					.iter()
					.map(|pair| {
						let insertion = pair.start == pair.end;
						let content = pair.line_insertion.then_some(self.content);
						(
							resolve_boundary(
								pair.start,
								if insertion { 2 } else { 0 },
								self.pattern,
								&self.chosen,
								self.normalized,
								self.mode,
								content,
							),
							resolve_boundary(
								pair.end,
								if insertion { 2 } else { 1 },
								self.pattern,
								&self.chosen,
								self.normalized,
								self.mode,
								content,
							),
						)
					})
					.collect::<Vec<_>>();
				// Every selection span must be an ordered, non-overlapping,
				// char-boundary sub-range of the candidate's own [start, end].
				// Garbled marker glyphs can otherwise resolve overlapping or
				// out-of-range pairs that later slice `content` (or the
				// `content[start..end]` rewrite buffer) on a mid-char or
				// out-of-range edge and panic the worker instead of reporting a
				// miss.
				if !selection_spans_usable(&selection_spans, start, end) {
					return;
				}
				let candidate = Candidate {
					start,
					end,
					match_start: self.source_start(first.start),
					match_end: self.source_end(last.end),
					captures,
					selection_spans,
					tuple: self
						.literal_indices
						.iter()
						.map(|index| self.chosen[index].start)
						.collect(),
					literal_gaps: false,
				};
				if let Some(existing) = self.candidates.iter_mut().find(|existing| {
					existing.start == candidate.start
						&& existing.end == candidate.end
						&& self
							.pattern
							.selected_capture_indices
							.iter()
							.all(|index| existing.captures[*index] == candidate.captures[*index])
				}) {
					if candidate.match_end - candidate.match_start
						< existing.match_end - existing.match_start
					{
						*existing = candidate;
					}
				} else {
					self.candidates.push(candidate);
				}
				return;
			}
			let token_index = self.literal_indices[position];
			let previous_index = position.checked_sub(1).map(|at| self.literal_indices[at]);
			let previous = previous_index.and_then(|index| self.chosen.get(&index).copied());
			let gap_tokens =
				previous_index.map_or(&[][..], |index| &self.pattern.tokens[index + 1..token_index]);
			let has_gap = gap_tokens
				.iter()
				.any(|token| matches!(token, PatternToken::Gap { .. }));
			for occurrence in self.occurrences[&token_index].iter().copied() {
				if let Some(previous) = previous
					&& (if has_gap {
						occurrence.start < previous.end
					} else {
						occurrence.start != previous.end
					}) {
					continue;
				}
				if let Some(previous) = previous
					&& gap_tokens
						.iter()
						.any(|token| matches!(token, PatternToken::Gap { line_bounded: true, .. }))
					&& self.content[self.source_end(previous.end)..self.source_start(occurrence.start)]
						.contains('\n')
				{
					continue;
				}
				if self.strict_blocks
					&& let Some(previous) = previous
					&& let Some(block) = gap_tokens.iter().find_map(|token| match token {
						PatternToken::Gap { block, .. } => *block,
						PatternToken::Literal { .. } => None,
					})
					&& !self.closes_block(token_index, block, previous, occurrence)
				{
					continue;
				}
				self.chosen.insert(token_index, occurrence);
				self.visit(position + 1);
				self.chosen.remove(&token_index);
			}
		}
	}
	let mut search = Search {
		content,
		normalized,
		pattern,
		mode,
		literal_indices: &literal_indices,
		occurrences: &occurrences,
		allow_punctuation,
		strict_blocks,
		chosen: HashMap::new(),
		candidates: Vec::new(),
		combinations: 0,
		overflow: false,
	};
	search.visit(0);
	let all = search.candidates.clone();
	search.candidates.retain(|candidate| {
		!all.iter().any(|other| {
			other.match_start == candidate.match_start && other.match_end < candidate.match_end
		})
	});
	search.candidates.sort_by(|left, right| {
		(left.start, left.match_start, left.match_end, &left.tuple).cmp(&(
			right.start,
			right.match_start,
			right.match_end,
			&right.tuple,
		))
	});
	CandidateResult { candidates: search.candidates, overflow: search.overflow }
}

fn line_number_at(content: &str, offset: usize) -> usize {
	content[..offset.min(content.len())]
		.bytes()
		.filter(|byte| *byte == b'\n')
		.count()
		+ 1
}

fn numbered_preview(content: &str, offset: usize) -> String {
	let lines = content.split('\n').collect::<Vec<_>>();
	let anchor = line_number_at(content, offset.min(content.len())) - 1;
	let mut start = anchor.saturating_sub(4);
	if lines.len().saturating_sub(start) < 10 {
		start = lines.len().saturating_sub(10);
	}
	lines
		.iter()
		.skip(start)
		.take(10)
		.enumerate()
		.map(|(index, line)| format!("{}: {line}", start + index + 1))
		.collect::<Vec<_>>()
		.join("\n")
}

fn display_fragment(text: &str) -> String {
	if text.contains('\n') && text.split('\n').count() <= 8 {
		return format!("\n{text}");
	}
	let compact = text.split_whitespace().collect::<Vec<_>>().join(" ");
	let compact = if compact.chars().count() > 80 {
		format!("{}…", compact.chars().take(77).collect::<String>())
	} else {
		compact
	};
	serde_json::to_string(&compact).expect("string serializes")
}

fn no_match_error(
	haystack: &Haystack<'_>,
	pattern: &ParsedPattern,
	operation: &Operation,
	operation_number: usize,
	path: &str,
) -> EditError {
	let content = haystack.content;
	let normalized = haystack.normalized();
	let mut literals = pattern
		.tokens
		.iter()
		.filter_map(|token| match token {
			PatternToken::Literal { text, normalized } => Some((text.as_str(), normalized.as_str())),
			PatternToken::Gap { .. } => None,
		})
		.collect::<Vec<_>>();
	if literals.is_empty() {
		literals.push((&operation.pattern_text, &operation.pattern_text));
	}
	// A fragment keeps the newline joining it to a `…`; never show it.
	let shown = |text: &str| display_fragment(text.trim_matches(['\n', '\r']));
	let found = literals
		.iter()
		.map(|(_, needle)| exact_occurrences(&normalized.text, needle))
		.collect::<Vec<_>>();
	// Name the fragment that fails: the first one the file lacks, else the
	// first one that never follows the fragment before it, else the last one,
	// which the matcher would not take as the span's end.
	let (index, failed) = if let Some(missing) = found.iter().position(Vec::is_empty) {
		(missing, "has 0 occurrences".to_owned())
	} else {
		let mut floor = 0;
		let stuck = found.iter().position(|occurrences| {
			let next = occurrences
				.iter()
				.find(|occurrence| occurrence.start >= floor);
			if let Some(next) = next {
				floor = next.end;
			}
			next.is_none()
		});
		let last = literals.len() - 1;
		match stuck {
			Some(index) => (index, format!("never follows {}", shown(literals[index - 1].0))),
			None if literals.len() == 1 => (0, "could not align".to_owned()),
			None
				if pattern
					.tokens
					.iter()
					.any(|token| matches!(token, PatternToken::Gap { block: Some(_), .. })) =>
			{
				let repeats = match found[last].len() {
					1 => String::new(),
					count => format!(", and its {count} occurrences leave the range's end open"),
				};
				(
					last,
					format!(
						"could not align: after {}, it is never the whole line closing the block that \
						 line opens{repeats}",
						shown(literals[0].0)
					),
				)
			},
			None => (
				last,
				"could not align: every fragment occurs in order, but not as one span this Find \
				 describes (a … inside a line never crosses lines)"
					.to_owned(),
			),
		}
	};
	let (literal, needle) = literals[index];
	let occurrences = if found[index].is_empty() {
		&found[index]
	} else {
		&found[0]
	};
	let reason = format!("Failed fragment: {} {failed}.", shown(literal));
	let first = if operation.all {
		format!("Operation {operation_number} (all) found 0 matches in {path}. {reason}")
	} else {
		format!("Operation {operation_number} did not match {path}. {reason}")
	};
	if haystack.quick {
		return EditError::matched(first);
	}
	// Scores every line of the file: only for failures someone reads.
	let closest = closest_fragment(content, needle);
	let offset = occurrences
		.first()
		.map_or(closest.1, |occurrence| source_start(normalized, occurrence.start, 0));
	let missing = if has_marker_lines(&operation.source_pattern_text) {
		let lines = missing_unmarked_lines(content, &operation.source_pattern_text);
		if lines.is_empty() {
			String::new()
		} else {
			let listed = lines
				.iter()
				.take(3)
				.map(|line| display_fragment(line))
				.collect::<Vec<_>>()
				.join(", ");
			let more = if lines.len() > 3 { ", …" } else { "" };
			let verb = if lines.len() == 1 { "does" } else { "do" };
			format!(
				"\nUnmarked MATCH lines must already exist in the file; {listed}{more} {verb} not. \
				 Copy real lines from the file, and mark new lines to insert with ＋."
			)
		}
	} else {
		String::new()
	};
	let correction = if occurrences.is_empty() && closest.2 < 0.35 && !closest.0.is_empty() {
		let corrected = operation.pattern_text.replacen(literal, &closest.0, 1);
		format!(
			"Copy-ready corrected operation:\n{}",
			operation_payload(operation, path, operation.all, Some(&corrected))
		)
	} else {
		"No copy-ready correction — the closest current text is only a fuzzy match. Re-read the \
		 region above and rebuild *** Find from the exact current text."
			.to_owned()
	};
	EditError::matched(format!(
		"{first}{missing}\nCurrent file content near the closest match (no re-read \
		 needed):\n{}\n{correction}",
		numbered_preview(content, offset)
	))
}

fn closest_fragment(content: &str, pattern: &str) -> (String, usize, f64) {
	let pattern_chars: Vec<char> = pattern.chars().collect();
	let pattern_distance = PatternDistance::new(&pattern_chars);
	let mut candidate_chars = Vec::new();
	let mut ranked = Vec::new();
	let mut offset = 0;
	for line in content.split('\n') {
		let normalized = normalize_text(line);
		if !normalized.text.is_empty() {
			let denominator = pattern.len().max(normalized.text.len()).max(1);
			candidate_chars.clear();
			candidate_chars.extend(normalized.text.chars());
			let score = pattern_distance.distance(&candidate_chars) as f64 / denominator as f64;
			ranked.push((line, offset, normalized, score));
			ranked.sort_by(|left, right| left.3.total_cmp(&right.3));
			ranked.truncate(3);
		}
		offset += line.len() + 1;
	}
	let Some(first) = ranked.first() else {
		return (pattern.to_owned(), 0, 1.0);
	};
	let mut best = (first.0.to_owned(), first.1, first.3);
	if pattern.len() <= 160 {
		for (line, line_offset, normalized, _) in ranked {
			let width = pattern.len().min(normalized.text.len());
			// The tail window only adds coverage when `len - width` lands on a
			// char boundary (e.g. width 0 appends `len`); `char_indices` already
			// yields every other boundary, and an unaligned fallback slices
			// inside multibyte chars (e.g. CJK) and panics.
			let tail = normalized.text.len().saturating_sub(width);
			let tail = normalized.text.is_char_boundary(tail).then_some(tail);
			for start in normalized
				.text
				.char_indices()
				.map(|(index, _)| index)
				.chain(tail)
			{
				let end = start + width;
				if end > normalized.text.len() || !normalized.text.is_char_boundary(end) {
					continue;
				}
				let candidate = &normalized.text[start..end];
				let denominator = pattern.len().max(candidate.len()).max(1);
				candidate_chars.clear();
				candidate_chars.extend(candidate.chars());
				let score = pattern_distance.distance(&candidate_chars) as f64 / denominator as f64;
				if score >= best.2 {
					continue;
				}
				let raw_start = source_start(&normalized, start, 0);
				let raw_end = source_end(&normalized, end, line.len());
				best = (line[raw_start..raw_end].to_owned(), line_offset + raw_start, score);
			}
		}
	}
	best
}

fn same_rewrite_for_all(
	pattern: &ParsedPattern,
	operation: &Operation,
	candidates: &[Candidate],
) -> bool {
	match &operation.rewrite {
		OperationRewrite::Insert { .. } | OperationRewrite::Cut | OperationRewrite::Paste { .. } => {
			true
		},
		OperationRewrite::Explicit { text } => {
			let gaps = text.matches(GAP).count();
			pattern
				.selected_capture_indices
				.iter()
				.take(gaps)
				.all(|index| {
					candidates
						.iter()
						.all(|candidate| candidate.captures[*index] == candidates[0].captures[*index])
				})
		},
		OperationRewrite::Inline { replacements } => {
			replacements
				.iter()
				.enumerate()
				.all(|(replacement_index, replacement)| {
					pattern
						.selection_pairs
						.get(replacement_index)
						.is_some_and(|pair| {
							pair
								.capture_indices
								.iter()
								.take(replacement.matches(GAP).count())
								.all(|index| {
									candidates.iter().all(|candidate| {
										candidate.captures[*index] == candidates[0].captures[*index]
									})
								})
						})
				})
		},
	}
}

/// For an `all` operation whose Find is one bare identifier, drop the matches
/// inside a longer identifier (`id` in `width`), even if those were the only
/// hits.
fn retain_whole_words(content: &str, find: &str, candidates: &mut Vec<Candidate>) {
	let word = |character: char| character.is_alphanumeric() || matches!(character, '_' | '$');
	let mut chars = find.trim().chars();
	if !chars
		.next()
		.is_some_and(|ch| ch.is_alphabetic() || matches!(ch, '_' | '$'))
		|| !chars.all(word)
	{
		return;
	}
	candidates.retain(|candidate| {
		let matched = &content[candidate.match_start..candidate.match_end];
		let start = candidate.match_end - matched.trim_start().len();
		let end = candidate.match_start + matched.trim_end().len();
		!content[..start].chars().next_back().is_some_and(word)
			&& !content[end..].chars().next().is_some_and(word)
	});
}

/// Removing either range leaves identical bytes iff the ranges have the same
/// length and the intervening text shifts onto itself.
fn same_deletion(content: &str, (a, b): (usize, usize), (c, d): (usize, usize)) -> bool {
	b - a == d - c && content[a.min(c)..a.max(c)] == content[b.min(d)..b.max(d)]
}

pub(crate) fn locate(
	haystack: &Haystack<'_>,
	pattern: &ParsedPattern,
	operation: &Operation,
	operation_number: usize,
	path: &str,
	exclusions: &[(usize, usize)],
) -> Result<Vec<Candidate>, EditError> {
	let content = haystack.content;
	let normalized = haystack.normalized();
	let too_broad = || {
		EditError::matched(format!(
			"Operation {operation_number} pattern is too broad; add another distinctive {GAP} \
			 fragment."
		))
	};
	let marker_op = has_marker_lines(&operation.source_pattern_text);
	let has_block = pattern
		.tokens
		.iter()
		.any(|token| matches!(token, PatternToken::Gap { block: Some(_), .. }));
	let mut result = CandidateResult { candidates: Vec::new(), overflow: false };
	// A three-line range names its closing line. Never turn it back into
	// an unrestricted gap after the closing-line checks reject every match,
	// unless that line is distinctive text the file holds once: then no nested
	// or continued closer can stand in for it, wherever in its line the Find
	// quoted it. A bare `}` never qualifies, even when `} else {` is its only
	// occurrence.
	let short_block = has_block
		&& !marker_op
		&& pattern.selection_pairs.is_empty()
		&& matches!(
			pattern.tokens.as_slice(),
			[PatternToken::Literal { text: first, .. }, PatternToken::Gap { .. }, PatternToken::Literal { text: last, .. }]
				if !pattern.edge_gaps.leading && !pattern.edge_gaps.trailing
					&& !first.trim().contains('\n') && !last.trim().contains('\n')
		);
	let unique_closer = short_block
		&& matches!(
			pattern.tokens.last(),
			Some(PatternToken::Literal { normalized: closer, .. })
				if closer.len() >= 8
					&& visible_identifier(closer)
					&& exact_occurrences(&normalized.text, closer).len() == 1
		);
	for strict_blocks in [true, false] {
		if strict_blocks && !has_block {
			continue;
		}
		let collect = |mode, allow_punctuation| {
			collect_candidates(content, normalized, pattern, mode, allow_punctuation, strict_blocks)
		};
		let raw = collect(MatchMode::Raw, false);
		if raw.overflow {
			return Err(too_broad());
		}
		if raw.candidates.is_empty()
			&& !short_block
			&& let Some(fallback) = &pattern.literal_fallback
		{
			let exact = exact_occurrences(&normalized.text, &fallback.normalized);
			if !exact.is_empty() && (operation.all || exact.len() == 1) {
				let candidates = exact
					.into_iter()
					.map(|occurrence| {
						let match_start = source_start(normalized, occurrence.start, 0);
						let match_end = source_end(normalized, occurrence.end, content.len());
						let fallback_start = occurrence.start + fallback.selection_start;
						let fallback_end = occurrence.start + fallback.selection_end;
						let start = if fallback.selection_start == fallback.normalized.len() {
							match_end
						} else {
							source_start(normalized, fallback_start, match_end)
						};
						let end = if fallback.selection_end == fallback.normalized.len() {
							match_end
						} else if fallback.insertion {
							source_start(normalized, fallback_end, match_end)
						} else {
							source_end(normalized, fallback_end, match_end)
						};
						Candidate {
							start,
							end,
							match_start,
							match_end,
							captures: Vec::new(),
							selection_spans: (pattern.selection_pairs.len() == 1)
								.then_some(vec![(start, end)])
								.unwrap_or_default(),
							tuple: vec![occurrence.start],
							literal_gaps: true,
						}
					})
					.collect::<Vec<_>>();
				return Ok(if operation.all {
					candidates
				} else {
					vec![candidates[0].clone()]
				});
			}
		}
		result = if raw.candidates.is_empty() {
			collect(MatchMode::Normalized, false)
		} else {
			raw
		};
		if result.candidates.is_empty() && !result.overflow && !marker_op {
			result = collect(MatchMode::Fuzzy, false);
			if result.candidates.is_empty() && !result.overflow && !operation.all {
				let punctuation = collect(MatchMode::Fuzzy, true);
				if !punctuation.overflow && punctuation.candidates.len() == 1 {
					result = punctuation;
				}
			}
		}
		if result.overflow {
			return Err(too_broad());
		}
		if (short_block && !unique_closer) || !result.candidates.is_empty() {
			break;
		}
	}
	let mut candidates = result.candidates;
	if !exclusions.is_empty() && candidates.len() > 1 {
		let free = candidates
			.iter()
			.filter(|candidate| {
				!exclusions
					.iter()
					.any(|(start, end)| candidate.match_start < *end && *start < candidate.match_end)
			})
			.cloned()
			.collect::<Vec<_>>();
		if !free.is_empty() {
			candidates = free;
		}
	}
	if operation.all {
		// The legacy desired-state detector enumerates overlapping spans
		// internally. Only an authored rename requests identifier boundaries.
		if !operation.desired_state {
			retain_whole_words(content, &operation.pattern_text, &mut candidates);
		}
		if !candidates.is_empty() {
			return Ok(candidates);
		}
	}
	if candidates.len() == 1 {
		return Ok(candidates);
	}
	if candidates.is_empty() {
		return Err(no_match_error(haystack, pattern, operation, operation_number, path));
	}
	let deletion = match &operation.rewrite {
		OperationRewrite::Explicit { text } => text.trim().is_empty() && !pattern.insertion,
		OperationRewrite::Inline { replacements } => replacements.iter().all(String::is_empty),
		_ => false,
	};
	if deletion && candidates.len() <= 4 && !operation.desired_state {
		// Compare the actual removal, including blank-line cleanup, not a
		// whitespace-normalized projection of the literal match.
		if pattern.selection_pairs.len() <= 1
			&& !pattern
				.selection_pairs
				.iter()
				.any(|pair| pair.gap_only || pair.line_insertion)
		{
			let span =
				|candidate: &Candidate| full_line_deletion(content, candidate.start, candidate.end);
			let first = span(&candidates[0]);
			if candidates[1..]
				.iter()
				.all(|other| same_deletion(content, first, span(other)))
			{
				candidates.truncate(1);
				return Ok(candidates);
			}
		}
	} else if candidates.len() <= 4
		&& !operation.desired_state
		&& matches!(
			operation.rewrite,
			OperationRewrite::Explicit { .. } | OperationRewrite::Inline { .. }
		) {
		let outcomes = candidates
			.iter()
			.filter_map(|candidate| {
				Some(match &operation.rewrite {
					OperationRewrite::Insert { .. }
					| OperationRewrite::Cut
					| OperationRewrite::Paste { .. } => return None,
					OperationRewrite::Explicit { text } => {
						format!("{}{}{}", &content[..candidate.start], text, &content[candidate.end..])
					},
					OperationRewrite::Inline { replacements } => {
						let mut result = content.to_owned();
						let mut spans = candidate
							.selection_spans
							.iter()
							.copied()
							.zip(replacements)
							.collect::<Vec<_>>();
						spans.sort_by_key(|((start, _), _)| std::cmp::Reverse(*start));
						for ((start, end), replacement) in spans {
							result.replace_range(start..end, replacement);
						}
						result
					},
				})
			})
			.map(|outcome| normalize_text(&outcome).text)
			.collect::<HashSet<_>>();
		if outcomes.len() == 1 {
			return Ok(vec![candidates[0].clone()]);
		}
	}
	let retries = candidates
		.iter()
		.take(2)
		.map(|candidate| {
			format!(
				"Near line {}:\n{}",
				line_number_at(content, candidate.start),
				operation_payload(operation, path, false, None)
			)
		})
		.collect::<Vec<_>>()
		.join("\n\n");
	let all_retry = if same_rewrite_for_all(pattern, operation, &candidates) {
		format!(
			"\n\nAll candidates receive the same rewrite; retry every match:\n{}",
			operation_payload(operation, path, true, None)
		)
	} else {
		String::new()
	};
	Err(EditError::matched(format!(
		"Operation {operation_number} is ambiguous: {} ordered tuples match.\n\nAdd context that \
		 only the intended match has — one of these:\n\n{retries}{all_retry}",
		candidates.len()
	)))
}

pub(crate) fn closest_desired_block(content: &str, stated_text: &str) -> Option<String> {
	let stated = normalize_text(stated_text).text;
	if !(12..=1000).contains(&stated.len()) {
		return None;
	}
	let count = stated_text.split('\n').count();
	let lines = content.split('\n').collect::<Vec<_>>();
	if lines.len() < count {
		return None;
	}
	// normalize_text drops the joining newlines, so a window's normalized text
	// is its lines' normalized texts back to back: normalize every line once
	// and slice windows out of the result.
	let mut normalized = String::with_capacity(content.len());
	let mut line_starts = Vec::with_capacity(lines.len() + 1);
	for line in &lines {
		line_starts.push(normalized.len());
		normalized.push_str(&normalize_text(line).text);
	}
	line_starts.push(normalized.len());
	let stated_distance = PatternDistance::new(&stated.chars().collect::<Vec<_>>());
	let mut current_chars = Vec::new();
	let mut scores = Vec::new();
	for index in 0..=lines.len() - count {
		let current = &normalized[line_starts[index]..line_starts[index + count]];
		let max = stated.len().max(current.len()).max(1);
		let affix = stated.starts_with(current)
			|| current.starts_with(&stated)
			|| stated.ends_with(current)
			|| current.ends_with(&stated);
		let score = if current.is_empty()
			|| affix
			|| current.len().abs_diff(stated.len()) as f64 / max as f64 > 0.35
		{
			1.0
		} else {
			current_chars.clear();
			current_chars.extend(current.chars());
			stated_distance.distance(&current_chars) as f64 / max as f64
		};
		scores.push((index, score));
	}
	let best = scores
		.iter()
		.min_by(|left, right| left.1.total_cmp(&right.1))?;
	if best.1 == 0.0 || best.1 > 0.35 {
		return None;
	}
	if scores
		.iter()
		.any(|other| other.0.abs_diff(best.0) >= count && other.1 - best.1 < 0.1)
	{
		return None;
	}
	Some(lines[best.0..best.0 + count].join("\n"))
}

pub(crate) fn is_diff_shaped(pattern_text: &str) -> bool {
	if pattern_text.contains(SELECT_OPEN)
		|| pattern_text
			.lines()
			.any(|line| line.trim_start().starts_with(['＋', '－']))
	{
		return false;
	}
	let minus = pattern_text
		.lines()
		.any(|line| line.starts_with('-') && !line.starts_with("---"));
	minus
		&& pattern_text.lines().any(|line| {
			(line.starts_with('+') && !line.starts_with("+++"))
				|| line.trim().starts_with("@@")
				|| line.starts_with(' ')
					&& line
						.chars()
						.nth(1)
						.is_some_and(|character| !character.is_whitespace())
		})
}

pub(crate) fn diff_shaped_candidates(pattern_text: &str) -> Vec<String> {
	if !is_diff_shaped(pattern_text) {
		return Vec::new();
	}
	let lines = pattern_text.lines().collect::<Vec<_>>();
	let build = |strip_space: bool| {
		let mut out = Vec::new();
		let mut index = 0;
		while index < lines.len() {
			let line = lines[index];
			if line.starts_with("---") || line.starts_with("+++") {
				index += 1;
				continue;
			}
			if line.trim().starts_with("@@") {
				out.push(GAP.to_owned());
				index += 1;
				continue;
			}
			if line.starts_with('-') {
				let mut removed = Vec::new();
				while index < lines.len()
					&& lines[index].starts_with('-')
					&& !lines[index].starts_with("---")
				{
					removed.push(&lines[index][1..]);
					index += 1;
				}
				let mut added = Vec::new();
				while index < lines.len()
					&& lines[index].starts_with('+')
					&& !lines[index].starts_with("+++")
				{
					added.push(&lines[index][1..]);
					index += 1;
				}
				out.push(format!(
					"{SELECT_OPEN}{}{SELECT_DIVIDER}{}{SELECT_CLOSE}",
					removed.join("\n"),
					added.join("\n")
				));
				continue;
			}
			if line.starts_with('+') {
				let mut added = Vec::new();
				while index < lines.len()
					&& lines[index].starts_with('+')
					&& !lines[index].starts_with("+++")
				{
					added.push(&lines[index][1..]);
					index += 1;
				}
				if let Some(previous) = out.last_mut()
					&& previous.as_str() != GAP
					&& !previous.contains(SELECT_OPEN)
					&& !previous.trim().is_empty()
				{
					let old = previous.clone();
					*previous = format!(
						"{SELECT_OPEN}{old}{SELECT_DIVIDER}{}{SELECT_CLOSE}",
						std::iter::once(old.as_str())
							.chain(added.iter().copied())
							.collect::<Vec<_>>()
							.join("\n")
					);
				} else {
					out.extend(added.into_iter().map(|entry| format!("＋{entry}")));
				}
				continue;
			}
			out.push(if strip_space {
				line.strip_prefix(' ').unwrap_or(line).to_owned()
			} else {
				line.to_owned()
			});
			index += 1;
		}
		out.join("\n")
	};
	let spaced = build(true);
	let plain = build(false);
	if spaced == plain {
		vec![spaced]
	} else {
		vec![spaced, plain]
	}
}

/// Drop the `*** Replace` ellipses that re-emit `*** Find`'s open edges. An
/// edge gap captured nothing, so re-emitting it writes nothing; a whole-line
/// edge `…` takes the newline joining it to the rest of the rewrite with it.
/// The leading edge is positional; the trailing one is only claimed by an
/// ellipsis left over after the inner captures, since `…` re-emits captures
/// in order.
fn strip_edge_gaps(rewrite: &str, edges: EdgeGaps, inner: usize) -> Cow<'_, str> {
	// A rewrite that is nothing but edge ellipses is context elision, not a
	// deletion; leave it for `render_rewrite` to reject.
	let keep = |stripped: String, current: &str| {
		if stripped.trim().is_empty() {
			current.to_owned()
		} else {
			stripped
		}
	};
	let mut text = Cow::Borrowed(rewrite);
	if edges.leading {
		let at = text.len() - text.trim_start().len();
		if text[at..].starts_with(GAP) {
			let after = at + GAP.len();
			let line_end = text[after..]
				.find('\n')
				.map_or(text.len(), |offset| after + offset);
			let stripped = if text[after..line_end].trim().is_empty() {
				let line_start = text[..at].rfind('\n').map_or(0, |offset| offset + 1);
				format!("{}{}", &text[..line_start], &text[(line_end + 1).min(text.len())..])
			} else {
				format!("{}{}", &text[..at], &text[after..])
			};
			text = Cow::Owned(keep(stripped, &text));
		}
	}
	if edges.trailing && text.matches(GAP).count() > inner {
		let end = text.trim_end().len();
		if text[..end].ends_with(GAP) {
			let at = end - GAP.len();
			let line_start = text[..at].rfind('\n').map_or(0, |offset| offset + 1);
			let cut = if text[line_start..at].trim().is_empty() {
				text[..line_start]
					.strip_suffix('\n')
					.map_or(line_start, |rest| rest.strip_suffix('\r').map_or(rest.len(), str::len))
			} else {
				at
			};
			let stripped = text[..cut].to_owned();
			text = Cow::Owned(keep(stripped, &text));
		}
	}
	text
}

/// Edges of `*** Find` that an inline selection borders; its replacement may
/// re-emit them.
fn selection_edges(
	pattern: &ParsedPattern,
	candidate: &Candidate,
	pair: &SelectionPair,
) -> EdgeGaps {
	if candidate.literal_gaps {
		return EdgeGaps::default();
	}
	EdgeGaps {
		leading:  pattern.edge_gaps.leading && pair.start == 0,
		trailing: pattern.edge_gaps.trailing && pair.end == pattern.tokens.len(),
	}
}

fn render_rewrite(
	rewrite: &str,
	indices: &[usize],
	captures: &[String],
	edges: EdgeGaps,
	operation_number: usize,
) -> Result<String, EditError> {
	if rewrite.contains(SELECT_OPEN) || rewrite.contains(SELECT_CLOSE) {
		return Err(EditError::matched(format!(
			"Operation {operation_number} has selection markers in *** Replace; *** Find is current \
			 text, *** Replace is final text."
		)));
	}
	let stripped = strip_edge_gaps(rewrite, edges, indices.len());
	let rewrite = stripped.as_ref();
	let mut rendered = String::new();
	let mut marker = 0;
	let mut index = 0;
	while index < rewrite.len() {
		if rewrite[index..].starts_with(GAP) {
			let line_start = rewrite[..index].rfind('\n').map_or(0, |at| at + 1);
			let line_end = rewrite[index + GAP.len()..]
				.find('\n')
				.map_or(rewrite.len(), |at| index + GAP.len() + at);
			let line = &rewrite[line_start..line_end];
			if marker >= indices.len() {
				if line.trim() == GAP {
					return Err(EditError::matched(format!(
						"Operation {operation_number} *** Replace has a whole-line {GAP} with no *** \
						 Find gap to re-emit. *** Replace is final text written verbatim: type the \
						 elided lines out, or add a matching {GAP} gap to *** Find. To write a literal \
						 {GAP} line, use the write tool."
					)));
				}
				rendered.push_str(GAP);
			} else {
				let capture = captures.get(indices[marker]).map_or("", String::as_str);
				let open_ended =
					line.trim() == GAP || rewrite[index + GAP.len()..line_end].trim().is_empty();
				if capture.contains('\n') && !open_ended {
					rendered.push_str(GAP);
				} else {
					rendered.push_str(capture);
					marker += 1;
				}
			}
			index += GAP.len();
			continue;
		}
		let character = rewrite[index..].chars().next().expect("non-empty suffix");
		rendered.push(character);
		index += character.len_utf8();
	}
	Ok(decode_literal_markers(&rendered))
}

fn align_boundary_echoes(content: &str, candidate: &Candidate, replacement: &str) -> String {
	if replacement.is_empty()
		|| candidate.start == candidate.match_start && candidate.end == candidate.match_end
	{
		return replacement.to_owned();
	}
	let prefix = &content[candidate.match_start..candidate.start];
	let suffix = &content[candidate.end..candidate.match_end];
	let normalized_replacement = normalize_text(replacement);
	let normalized_prefix = normalize_text(prefix).text;
	let normalized_suffix = normalize_text(suffix).text;
	let prefix_echo =
		normalized_prefix.len() >= 3 && normalized_replacement.text.starts_with(&normalized_prefix);
	let suffix_echo = !normalized_suffix.is_empty()
		&& normalized_replacement.text.ends_with(&normalized_suffix)
		&& (normalized_suffix.len() >= 3 || prefix_echo);
	if !prefix_echo && !suffix_echo {
		return replacement.to_owned();
	}
	let mut from = 0;
	let mut to = replacement.len();
	if prefix_echo {
		from = replacement.strip_prefix(prefix).map_or_else(
			|| source_end(&normalized_replacement, normalized_prefix.len(), replacement.len()),
			|rest| replacement.len() - rest.len(),
		);
	}
	if suffix_echo {
		to = replacement.strip_suffix(suffix).map_or_else(
			|| {
				source_start(
					&normalized_replacement,
					normalized_replacement.text.len() - normalized_suffix.len(),
					replacement.len(),
				)
			},
			str::len,
		);
	}
	if from > to {
		return replacement.to_owned();
	}
	let mut aligned = replacement[from..to].to_owned();
	if prefix.chars().last().is_some_and(char::is_whitespace)
		&& aligned.chars().next().is_some_and(char::is_whitespace)
	{
		aligned = aligned.trim_start_matches(char::is_whitespace).to_owned();
	}
	if suffix.chars().next().is_some_and(char::is_whitespace)
		&& aligned.chars().last().is_some_and(char::is_whitespace)
	{
		aligned = aligned.trim_end_matches(char::is_whitespace).to_owned();
	}
	aligned
}

fn full_line_deletion(content: &str, start: usize, end: usize) -> (usize, usize) {
	if start == end {
		return (start, end);
	}
	let line_start = content[..start].rfind('\n').map_or(0, |at| at + 1);
	let newline = content[end..].find('\n').map(|at| end + at);
	let line_end = newline.unwrap_or(content.len());
	if !content[line_start..start]
		.bytes()
		.all(|byte| matches!(byte, b' ' | b'\t'))
		|| !content[end..line_end]
			.bytes()
			.all(|byte| matches!(byte, b' ' | b'\t'))
	{
		return (start, end);
	}
	let mut start = line_start;
	let mut end = newline.map_or(line_end, |at| at + 1);
	if line_start > 0 && end < content.len() {
		let previous_end = line_start - 1;
		let previous_start = content[..previous_end].rfind('\n').map_or(0, |at| at + 1);
		let next_end = content[end..]
			.find('\n')
			.map_or(content.len(), |at| end + at);
		let previous_blank = content[previous_start..previous_end].trim().is_empty();
		let next_blank = content[end..next_end].trim().is_empty();
		let previous_text = &content[previous_start..previous_end];
		if previous_blank && next_blank {
			end = (next_end + 1).min(content.len());
		} else if previous_blank
			&& content[end..next_end]
				.trim_start()
				.starts_with([')', ']', '}'])
		{
			start = previous_start;
		} else if next_blank && previous_text.trim_end().ends_with(['(', '{', '[']) {
			end = (next_end + 1).min(content.len());
		}
	} else if line_start > 0 && end >= content.len() {
		let previous_end = line_start - 1;
		let previous_start = content[..previous_end].rfind('\n').map_or(0, |at| at + 1);
		if content[previous_start..previous_end].trim().is_empty() {
			start = previous_start;
		}
	} else if line_start == 0 && end < content.len() {
		// At the head of the file the blank line that set the lines apart
		// follows them.
		let next_end = content[end..]
			.find('\n')
			.map_or(content.len(), |at| end + at);
		if content[end..next_end].trim().is_empty() {
			end = (next_end + 1).min(content.len());
		}
	}
	(start, end)
}

fn snap_line_insertion_offset(content: &str, offset: usize, hop_blank_lines: bool) -> usize {
	let mut line_start = content[..offset].rfind('\n').map_or(0, |at| at + 1);
	if !content[line_start..offset]
		.bytes()
		.all(|byte| matches!(byte, b' ' | b'\t'))
	{
		return offset;
	}
	while hop_blank_lines && line_start > 0 {
		let previous_end = line_start - 1;
		let previous_start = content[..previous_end].rfind('\n').map_or(0, |at| at + 1);
		if !content[previous_start..previous_end]
			.bytes()
			.all(|byte| matches!(byte, b' ' | b'\t'))
		{
			break;
		}
		line_start = previous_start;
	}
	line_start
}

fn frame_line_insertion(
	content: &str,
	offset: usize,
	desired: &str,
	blank_separated: bool,
) -> String {
	if desired.is_empty() {
		return String::new();
	}
	if offset > 0 && offset == content.len() && content.as_bytes()[offset - 1] != b'\n' {
		return if desired.starts_with('\n') {
			desired.to_owned()
		} else {
			format!("\n{desired}")
		};
	}
	let mut framed = if desired.ends_with('\n') {
		desired.to_owned()
	} else {
		format!("{desired}\n")
	};
	if blank_separated && content.as_bytes().get(offset) != Some(&b'\n') && !framed.ends_with("\n\n")
	{
		framed.push('\n');
	}
	framed
}

fn rewrite_proves_whole_span(content: &str, candidate: &Candidate, rewrite: &str) -> bool {
	let normalized_rewrite = normalize_text(rewrite).text;
	let contexts = candidate
		.selection_spans
		.array_windows()
		.filter_map(|&[(_, end), (start, _)]| {
			let context = normalize_text(&content[end..start]).text;
			(!context.is_empty()).then_some(context)
		})
		.collect::<Vec<_>>();
	if contexts.is_empty() {
		return false;
	}
	let mut from = 0;
	for context in contexts {
		let Some(found) = normalized_rewrite[from..].find(&context) else {
			return false;
		};
		from += found + context.len();
	}
	true
}

fn rewrite_selection_spans(
	content: &str,
	candidate: &Candidate,
	replacements: &[String],
) -> String {
	let mut rewritten = content[candidate.start..candidate.end].to_owned();
	let mut indexed = candidate
		.selection_spans
		.iter()
		.copied()
		.zip(replacements)
		.collect::<Vec<_>>();
	indexed.sort_by_key(|((start, _), _)| std::cmp::Reverse(*start));
	for ((start, end), replacement) in indexed {
		rewritten.replace_range(start - candidate.start..end - candidate.start, replacement);
	}
	rewritten
}

fn positional_rewrite_segments(
	rewrite: &str,
	count: usize,
	pattern_has_gaps: bool,
) -> Option<Vec<String>> {
	let lines = rewrite.split('\n').collect::<Vec<_>>();
	if lines.iter().any(|line| line.trim() == GAP) {
		if pattern_has_gaps {
			return None;
		}
		let mut groups = vec![Vec::new()];
		for line in lines {
			if line.trim() == GAP {
				groups.push(Vec::new());
			} else {
				groups.last_mut().expect("one group").push(line);
			}
		}
		return (groups.len() == count)
			.then(|| groups.into_iter().map(|group| group.join("\n")).collect());
	}
	if lines.len() == count {
		return Some(lines.into_iter().map(str::to_owned).collect());
	}
	if !rewrite.contains('\n') {
		let segments = rewrite.split(GAP).map(str::to_owned).collect::<Vec<_>>();
		if segments.len() == count {
			return Some(segments);
		}
	}
	None
}

fn prepare_inline(
	content: &str,
	located: &Candidate,
	span: (usize, usize),
	selection: &SelectionPair,
	rewrite: &str,
	edges: EdgeGaps,
	operation_number: usize,
	lenient: bool,
) -> Result<(Candidate, String, Option<String>), EditError> {
	let (mut start, mut end) = span;
	if selection.gap_only {
		if let Some(newline) = content[start..].find('\n').map(|at| start + at)
			&& newline < end
		{
			end = newline;
		}
		while start < end && matches!(content.as_bytes()[start], b' ' | b'\t') {
			start += 1;
		}
		while end > start && matches!(content.as_bytes()[end - 1], b' ' | b'\t') {
			end -= 1;
		}
	}
	if selection.line_insertion && start == end && lenient {
		start = snap_line_insertion_offset(content, start, !rewrite.starts_with('\n'));
		end = start;
	}
	let mut candidate = located.clone();
	candidate.start = start;
	candidate.end = end;
	candidate.match_start = start;
	candidate.match_end = end;
	let stripped_blank = start == end
		&& rewrite.starts_with('\n')
		&& content.as_bytes().get(start.wrapping_sub(1)) == Some(&b'\n');
	let desired = if stripped_blank {
		&rewrite[1..]
	} else {
		rewrite
	};
	let blank_separated = stripped_blank && start >= 2 && content.as_bytes()[start - 2] == b'\n';
	let framed = if selection.line_insertion {
		frame_line_insertion(content, start, desired, blank_separated)
	} else {
		desired.to_owned()
	};
	let replacement = render_rewrite(
		&framed,
		&selection.capture_indices,
		&candidate.captures,
		edges,
		operation_number,
	)?;
	if replacement.is_empty() && start != end {
		let deleted = content[start..end].to_owned();
		(candidate.start, candidate.end) =
			full_line_deletion(content, candidate.start, candidate.end);
		return Ok((candidate, replacement, Some(deleted)));
	}
	Ok((candidate, replacement, None))
}

fn drop_selection_echoes(pattern: &str) -> Option<String> {
	let mut result = String::new();
	let mut run_start = 0;
	let mut changed = false;
	let mut index = 0;
	while index < pattern.len() {
		if pattern[index..].starts_with(GAP) {
			result.push_str(&pattern[run_start..index + GAP.len()]);
			index += GAP.len();
			run_start = index;
			continue;
		}
		if !pattern[index..].starts_with(SELECT_OPEN) {
			index += pattern[index..].chars().next().expect("suffix").len_utf8();
			continue;
		}
		let close =
			pattern[index + SELECT_OPEN.len()..].find(SELECT_CLOSE)? + index + SELECT_OPEN.len();
		let selected = &pattern[index + SELECT_OPEN.len()..close];
		let run = &pattern[run_start..index];
		let normalized_run = normalize_text(run);
		let old = normalize_text(selected).text;
		if !old.is_empty() && normalized_run.text.ends_with(&old) {
			let cut = normalized_run.starts[normalized_run.text.len() - old.len()];
			result.push_str(&pattern[run_start..run_start + cut]);
			changed = true;
		} else {
			result.push_str(run);
		}
		result.push_str(&pattern[index..close + SELECT_CLOSE.len()]);
		index = close + SELECT_CLOSE.len();
		run_start = index;
	}
	result.push_str(&pattern[run_start..]);
	changed.then_some(result)
}

fn echo_line_candidates(pattern: &str) -> Vec<String> {
	let lines = pattern.split('\n').collect::<Vec<_>>();
	let mut result = Vec::new();
	for (index, &[previous, line]) in lines.array_windows().enumerate() {
		if !line.contains(SELECT_OPEN)
			|| previous.contains(SELECT_OPEN)
			|| previous.contains(GAP)
			|| previous.trim().is_empty()
		{
			continue;
		}
		let without_markers = line.replace(SELECT_OPEN, "").replace(SELECT_CLOSE, "");
		if normalize_text(&without_markers).text == normalize_text(previous).text {
			let mut candidate = lines.clone();
			candidate.remove(index);
			result.push(candidate.join("\n"));
		}
	}
	result
}

fn trailing_selection_candidate(pattern: &str) -> Option<String> {
	let mut changed = false;
	let lines = pattern
		.split('\n')
		.map(|line| {
			let Some(open) = line.rfind(SELECT_OPEN) else {
				return line.to_owned();
			};
			let Some(close_relative) = line[open + SELECT_OPEN.len()..].find(SELECT_CLOSE) else {
				return line.to_owned();
			};
			let close = open + SELECT_OPEN.len() + close_relative;
			if !line[close + SELECT_CLOSE.len()..].trim().is_empty()
				|| line[..open].trim().is_empty()
				|| line[..open].contains(SELECT_OPEN)
				|| line[..open].contains(GAP)
			{
				return line.to_owned();
			}
			let old = &line[open + SELECT_OPEN.len()..close];
			let normalized = normalize_text(&line[..open]);
			let old_normalized = normalize_text(old).text;
			let Some(found) = normalized.text.find(&old_normalized) else {
				return line.to_owned();
			};
			if normalized.text[found + old_normalized.len()..].contains(&old_normalized) {
				return line.to_owned();
			}
			let raw_start = normalized.starts[found];
			let raw_end = normalized.ends[found + old_normalized.len() - 1];
			changed = true;
			format!(
				"{}{}{}{}{}{}",
				&line[..raw_start],
				SELECT_OPEN,
				&line[raw_start..raw_end],
				SELECT_CLOSE,
				&line[raw_end..open],
				&line[close + SELECT_CLOSE.len()..]
			)
		})
		.collect::<Vec<_>>();
	changed.then(|| lines.join("\n"))
}

fn recover_pattern_candidates(pattern: &str, inline: bool) -> Vec<String> {
	let mut result = Vec::new();
	let mut push = |candidate: Option<String>| {
		if let Some(candidate) = candidate
			&& candidate != pattern
			&& !result.contains(&candidate)
		{
			result.push(candidate);
		}
	};
	push(drop_selection_echoes(pattern));
	for candidate in echo_line_candidates(pattern) {
		push(Some(candidate));
	}
	let trailing = trailing_selection_candidate(pattern);
	push(trailing.clone());
	if !pattern.contains(GAP) {
		let lines = pattern
			.lines()
			.filter(|line| !line.trim().is_empty())
			.collect::<Vec<_>>();
		if lines.len() >= 2 && (inline && lines.iter().any(|line| line.contains(SELECT_OPEN))) {
			push(Some(lines.join(&format!("\n{GAP}\n"))));
		}
	}
	if let Some(trailing) = trailing
		&& !trailing.contains(GAP)
	{
		let lines = trailing
			.lines()
			.filter(|line| !line.trim().is_empty())
			.collect::<Vec<_>>();
		if lines.len() >= 2 && inline && lines.iter().any(|line| line.contains(SELECT_OPEN)) {
			push(Some(lines.join(&format!("\n{GAP}\n"))));
		}
	}
	result
}

fn punctuation_pair_variants(operation: &Operation) -> Vec<Operation> {
	let OperationRewrite::Inline { replacements } = &operation.rewrite else {
		return Vec::new();
	};
	let mut variants = Vec::new();
	let mut from = 0;
	let mut selection_index = 0;
	while let Some(open_relative) = operation.pattern_text[from..].find(SELECT_OPEN) {
		let open = from + open_relative;
		let selected_start = open + SELECT_OPEN.len();
		let Some(close_relative) = operation.pattern_text[selected_start..].find(SELECT_CLOSE) else {
			break;
		};
		let close = selected_start + close_relative;
		let old = &operation.pattern_text[selected_start..close];
		let next = replacements.get(selection_index).map_or("", String::as_str);
		let punctuation = |text: &str| {
			!text.is_empty()
				&& text.chars().all(|character| {
					!(character.is_alphanumeric()
						|| character.is_whitespace()
						|| matches!(character, '_' | '$'))
				})
		};
		if punctuation(old) && punctuation(next) {
			let mut characters = old.chars().chain(next.chars()).collect::<Vec<_>>();
			characters.sort_unstable();
			characters.dedup();
			if characters.len() == 2 {
				for length in [2, 1, 3] {
					for (left, right) in [(characters[0], characters[1]), (characters[1], characters[0])]
					{
						let old_run = left.to_string().repeat(length);
						let next_run = right.to_string().repeat(length);
						if old_run == old && next_run == next {
							continue;
						}
						let mut pattern_text = operation.pattern_text.clone();
						pattern_text.replace_range(selected_start..close, &old_run);
						let mut next_replacements = replacements.clone();
						next_replacements[selection_index] = next_run;
						let mut variant = operation.clone();
						variant.pattern_text = pattern_text;
						variant.rewrite = OperationRewrite::Inline { replacements: next_replacements };
						variants.push(variant);
					}
				}
			}
		}
		selection_index += 1;
		from = close + SELECT_CLOSE.len();
	}
	variants
}

/// `operation` with a final `*** Replace` line `all` read as the every-match
/// flag, which models put under the replacement.
///
/// Only an ambiguous operation is reread this way, so the reading replaces an
/// error and never another applied edit.
fn trailing_all_flag(operation: &Operation, number: usize) -> Option<Operation> {
	let OperationRewrite::Explicit { text } = &operation.rewrite else {
		return None;
	};
	let (replacement, flag) = text.trim_end().rsplit_once('\n')?;
	if operation.all || !flag.trim().eq_ignore_ascii_case("all") {
		return None;
	}
	let mut every = operation.clone();
	every.all = true;
	every.rewrite = OperationRewrite::Explicit { text: replacement.to_owned() };
	every.recovery_note = Some(format!(
		"Note: operation {number}'s *** Replace ended with a line `all`; it was read as the \
		 every-match flag, not text. Write *** Find all."
	));
	Some(every)
}

/// Rows of `content` a block `selector` opens on: its first line prefixes
/// the row's text, and each line after it is the trimmed text of the next
/// row in turn (the last one may be a prefix).
pub(crate) fn opener_rows(content: &str, selector: &str) -> Vec<usize> {
	let mut wanted = selector.lines().map(str::trim);
	let prefix = wanted.next().unwrap_or_default();
	let continued = wanted.collect::<Vec<_>>();
	let lines = content.lines().collect::<Vec<_>>();
	(0..lines.len())
		.filter(|&row| {
			lines[row].trim_start().starts_with(prefix)
				&& continued.iter().enumerate().all(|(offset, wanted)| {
					lines.get(row + 1 + offset).is_some_and(|line| {
						let line = line.trim();
						line == *wanted || offset + 1 == continued.len() && line.starts_with(wanted)
					})
				})
		})
		.collect()
}

/// A Block opener is literal, case-sensitive and line-local. It never takes
/// the whitespace/fuzzy Find ladder: a near miss could move an entire member.
fn locate_block(
	content: &str,
	path: &str,
	operation: &Operation,
	number: usize,
) -> Result<Candidate, EditError> {
	if SupportLang::from_path(Path::new(path)).is_none() {
		return Err(EditError::matched(format!(
			"Operation {number}: block operations need a syntax grammar, and {path} has none. Use \
			 *** Find with the block's first line, …, and its last line."
		)));
	}
	let prefix = operation.pattern_text.trim();
	let mut matches = opener_rows(content, &operation.pattern_text).into_iter();
	let missing = || {
		EditError::matched(format!(
			"Operation {number}: no line starts with {prefix:?} in {path}. Use *** Find for a text \
			 range."
		))
	};
	let span_at = |row: usize| {
		let line = u32::try_from(row + 1).map_err(|_| missing())?;
		standalone_block_at(content, path, line)
			.map_err(|err| EditError::matched(format!("{path}:{line}: {err}")))?
			.ok_or_else(|| {
				EditError::matched(format!(
					"Operation {number}: {path}:{line} does not open a standalone multiline syntax \
					 block. Use *** Find with its first line, …, and its last line."
				))
			})
	};
	let first = matches.next().ok_or_else(missing)?;
	let span = span_at(first)?;
	let delete =
		matches!(&operation.rewrite, OperationRewrite::Explicit { text } if text.is_empty());
	let (start, end) = if let Some(next) = matches.next() {
		let ambiguous = || {
			EditError::matched(format!(
				"Operation {number}: more than one line in {path} starts with {prefix:?}. Use a \
				 longer opener or *** Find with distinctive context."
			))
		};
		if !delete || matches.next().is_some() {
			return Err(ambiguous());
		}
		let other = span_at(next)?;
		if other.start < span.end
			|| !content[span.end..other.start].trim().is_empty()
			|| content[span.clone()] != content[other.clone()]
		{
			return Err(ambiguous());
		}
		// A + separator + A → A. Take the separator along with the
		// second copy. Both choices leave byte-identical surroundings,
		// even when the blank lines outside the pair differ.
		(span.end, other.end)
	} else if delete {
		full_line_deletion(content, span.start, span.end)
	} else {
		(span.start, span.end)
	};
	Ok(Candidate {
		start,
		end,
		match_start: span.start,
		match_end: span.end,
		captures: Vec::new(),
		selection_spans: Vec::new(),
		tuple: Vec::new(),
		literal_gaps: false,
	})
}

fn locate_with_recovery(
	haystack: &Haystack<'_>,
	operation: &Operation,
	number: usize,
	path: &str,
	exclusions: &[(usize, usize)],
) -> Result<(Operation, ParsedPattern, Vec<Candidate>), EditError> {
	let content = haystack.content;
	if operation.block {
		let candidate = locate_block(content, path, operation, number)?;
		return Ok((operation.clone(), literal_pattern(&operation.pattern_text, number)?, vec![
			candidate,
		]));
	}
	let pattern = parse_pattern(&operation.pattern_text, number)?;
	match locate(haystack, &pattern, operation, number, path, exclusions) {
		Ok(candidates) => {
			let mut resolved = operation.clone();
			if has_marker_lines(&operation.source_pattern_text) {
				let normalized = haystack.normalized();
				let raw =
					collect_candidates(content, normalized, &pattern, MatchMode::Raw, false, false);
				let lenient = raw.candidates.is_empty()
					&& !collect_candidates(
						content,
						normalized,
						&pattern,
						MatchMode::Normalized,
						false,
						false,
					)
					.candidates
					.is_empty();
				resolved.whitespace_matched = lenient;
			}
			Ok((resolved, pattern, candidates))
		},
		Err(original) => {
			if original.to_string().contains(" is ambiguous: ")
				&& let Some(every) = trailing_all_flag(operation, number)
				&& let Ok(candidates) = locate(haystack, &pattern, &every, number, path, exclusions)
			{
				return Ok((every, pattern, candidates));
			}
			for candidate in recover_pattern_candidates(
				&operation.pattern_text,
				matches!(operation.rewrite, OperationRewrite::Inline { .. }),
			) {
				let Ok(pattern) = parse_pattern(&candidate, number) else {
					continue;
				};
				let mut recovered = operation.clone();
				recovered.pattern_text = candidate;
				if let Ok(candidates) = locate(haystack, &pattern, &recovered, number, path, exclusions)
				{
					return Ok((recovered, pattern, candidates));
				}
			}
			for mut variant in punctuation_pair_variants(operation) {
				let Ok(pattern) = parse_pattern(&variant.pattern_text, number) else {
					continue;
				};
				if let Ok(candidates) = locate(haystack, &pattern, &variant, number, path, exclusions) {
					let partial_run = candidates.iter().any(|candidate| {
						candidate.selection_spans.iter().any(|(start, end)| {
							if start >= end {
								return false;
							}
							let character = content[*start..]
								.chars()
								.next()
								.expect("selected character");
							content[..*start].ends_with(character)
								|| content[*end..].starts_with(character)
						})
					});
					if partial_run {
						continue;
					}
					variant.recovery_note = Some(format!(
						"Note: operation {number}'s punctuation selection was garbled by its own marker \
						 glyphs and was resolved against the file. Include a neighboring character next \
						 time (e.g. i{SELECT_OPEN}++){SELECT_DIVIDER}--){SELECT_CLOSE})."
					));
					return Ok((variant, pattern, candidates));
				}
			}
			Err(original)
		},
	}
}

fn normalized_index_at(normalized: &NormalizedText, raw_offset: usize) -> usize {
	normalized
		.starts
		.partition_point(|offset| *offset < raw_offset)
}

fn duplicate_collapse_span(
	haystack: &Haystack<'_>,
	candidate: &Candidate,
	replacement: &str,
) -> Option<(usize, usize)> {
	const MIN_OVERLAP: usize = 8;
	let rewrite = normalize_text(replacement).text;
	if rewrite.len() < MIN_OVERLAP || rewrite.len() > 5000 {
		return None;
	}
	let content = haystack.content;
	let normalized = haystack.normalized();
	let match_start = normalized_index_at(normalized, candidate.start);
	let match_end = normalized_index_at(normalized, candidate.end);
	for overlap in (MIN_OVERLAP..=rewrite.len().min(match_start)).rev() {
		if !normalized
			.text
			.get(match_start - overlap..match_start)
			.is_some_and(|prefix| rewrite.starts_with(prefix))
		{
			continue;
		}
		let mut start = normalized
			.starts
			.get(match_start - overlap)
			.copied()
			.unwrap_or(candidate.start);
		let line_start = content[..start].rfind('\n').map_or(0, |at| at + 1);
		if content[line_start..start]
			.bytes()
			.all(|byte| matches!(byte, b' ' | b'\t'))
		{
			start = line_start;
		}
		return Some((start, candidate.end));
	}
	for overlap in (MIN_OVERLAP
		..=rewrite
			.len()
			.min(normalized.text.len().saturating_sub(match_end)))
		.rev()
	{
		if !normalized
			.text
			.get(match_end..match_end + overlap)
			.is_some_and(|suffix| rewrite.ends_with(suffix))
		{
			continue;
		}
		let mut end = normalized
			.ends
			.get(match_end + overlap - 1)
			.copied()
			.unwrap_or(candidate.end);
		let line_end = content[end..]
			.find('\n')
			.map_or(content.len(), |at| end + at);
		if content[end..line_end]
			.bytes()
			.all(|byte| matches!(byte, b' ' | b'\t'))
		{
			end = line_end;
		}
		return Some((candidate.start, end));
	}
	None
}

fn resolve_references(rewrite: &str, removed: &[Option<String>]) -> Result<String, EditError> {
	let mut lines = Vec::new();
	for line in rewrite.split('\n') {
		let trimmed = line.trim();
		if let Some(number) = trimmed
			.strip_prefix('»')
			.and_then(|value| value.parse::<usize>().ok())
		{
			let Some(Some(value)) = removed.get(number.saturating_sub(1)) else {
				return Err(EditError::matched(format!(
					"»{number} must reference an earlier deletion operation."
				)));
			};
			lines.push(value.clone());
		} else {
			lines.push(line.to_owned());
		}
	}
	Ok(lines.join("\n"))
}

/// Records one apply's no-op in the store at most once, however many of its
/// operations are rejected as no-ops, so a payload never counts as a repeat
/// of itself. A preview only reads the count a real apply would record: the
/// streaming and final previews of a payload must not count as its repeats.
struct NoopTally<'a> {
	store:     &'a EditStore,
	canonical: &'a Location,
	payload:   u64,
	pass:      ApplyPass,
	recorded:  OnceCell<(u32, bool)>,
}

impl<'a> NoopTally<'a> {
	const fn new(
		store: &'a EditStore,
		canonical: &'a Location,
		payload: u64,
		pass: ApplyPass,
	) -> Self {
		Self { store, canonical, payload, pass, recorded: OnceCell::new() }
	}

	/// How often this payload has been a no-op in a row, and whether that
	/// reached the escalation limit.
	fn record(&self) -> (u32, bool) {
		*self.recorded.get_or_init(|| {
			if self.pass == ApplyPass::Stage {
				self.store.record_noop(self.canonical, self.payload)
			} else {
				self.store.peek_noop(self.canonical, self.payload)
			}
		})
	}
}

fn no_op_error(
	path: &str,
	noop: &NoopTally<'_>,
	operation: Option<usize>,
	preview: Option<(&str, usize)>,
	match_count: Option<usize>,
	hint: Option<&str>,
) -> EditError {
	let (count, escalated) = noop.record();
	let base = if escalated {
		format!(
			"STOP: identical no-op repeated {count} times for {path}. Re-read current code and send \
			 a changed payload, or move on."
		)
	} else if let Some(operation) = operation {
		if let Some(matches) = match_count {
			format!(
				"Operation {operation} (all) matched {matches} occurrences but all make no change to \
				 {path}."
			)
		} else {
			format!("Operation {operation} makes no change to {path}.")
		}
	} else {
		format!("Edits to {path} made no change.")
	};
	let grounding =
		preview
			.filter(|_| !noop.pass.streaming())
			.map_or_default(|(content, offset)| {
				format!(
					"\nYour rewrite normalized to text identical to these lines. Indentation-only \
					 changes are applied verbatim; adjust the authored *** Replace if another \
					 whitespace change was intended.\nCurrent file content near the closest match (no \
					 re-read needed):\n{}",
					numbered_preview(content, offset)
				)
			});
	let hint = hint.map_or_default(|hint| format!("\n{hint}"));
	EditError::rejected(Rejection::NoChange, format!("{base}{grounding}{hint}"))
}

/// One edit standing for two overlapping ones, when they are compatible:
/// they project to the same text, or (with `absorb`) one is a deletion and
/// the other an edit inside it, which then replaces the deleted span.
fn reconcile_overlap(
	content: &str,
	left: &PlannedEdit,
	right: &PlannedEdit,
	absorb: bool,
) -> Option<PlannedEdit> {
	let start = left.start.min(right.start);
	let end = left.end.max(right.end);
	let container = |outer: &PlannedEdit, inner: &PlannedEdit| {
		(outer.replacement.is_empty()
			&& !inner.replacement.is_empty()
			&& inner.start >= outer.start
			&& inner.end <= outer.end)
			.then(|| PlannedEdit {
				start:            outer.start,
				end:              outer.end,
				replacement:      if content.as_bytes().get(outer.end.wrapping_sub(1)) == Some(&b'\n')
					&& !inner.replacement.ends_with('\n')
				{
					format!("{}\n", inner.replacement)
				} else {
					inner.replacement.clone()
				},
				operation_number: inner.operation_number,
			})
	};
	if absorb && let Some(result) = container(left, right).or_else(|| container(right, left)) {
		return Some(result);
	}
	let project = |edit: &PlannedEdit| {
		format!("{}{}{}", &content[start..edit.start], edit.replacement, &content[edit.end..end])
	};
	(project(left) == project(right)).then(|| PlannedEdit {
		start,
		end,
		replacement: project(left),
		operation_number: left.operation_number,
	})
}

/// Where lines land beside `candidate`'s match: at the start of its first
/// line, or at the end of its last line, ahead of that line's newline so the
/// file keeps its EOF convention.
fn insertion_offset(content: &str, candidate: &Candidate, at: Placement) -> usize {
	match at {
		Placement::Before => content[..candidate.match_start]
			.rfind('\n')
			.map_or(0, |at| at + 1),
		Placement::After => {
			let end = candidate.match_end;
			if end > 0 && content.as_bytes()[end - 1] == b'\n' {
				end - 1
			} else {
				content[end..]
					.find('\n')
					.map_or(content.len(), |at| end + at)
			}
		},
	}
}

/// Text that puts the `moved` lines at `offset` (see [`insertion_offset`]).
///
/// A `paragraph` (a block that stood between blank lines) keeps a blank line
/// towards each neighbour that is code, as [`full_line_deletion`]
/// keeps them where the block left: none against a blank line, the file's
/// edge, or the bracket that encloses it.
fn frame_paste(
	content: &str,
	offset: usize,
	moved: &str,
	at: Placement,
	paragraph: bool,
) -> String {
	let (above, below) = match at {
		Placement::Before => {
			(content[..offset].lines().next_back(), content[offset..].lines().next())
		},
		Placement::After => (content[..offset].lines().next_back(), content[offset..].lines().nth(1)),
	};
	let apart_above = paragraph
		&& above.is_some_and(|line| {
			!line.trim().is_empty() && !line.trim_end().ends_with(['(', '[', '{'])
		});
	let apart_below = paragraph
		&& below.is_some_and(|line| {
			!line.trim().is_empty() && !line.trim_start().starts_with([')', ']', '}'])
		});
	let gap = |apart: bool| if apart { "\n" } else { "" };
	match at {
		Placement::Before => format!("{}{moved}\n{}", gap(apart_above), gap(apart_below)),
		Placement::After => format!("\n{}{moved}{}", gap(apart_above), gap(apart_below)),
	}
}

/// Edits and advisories from locating operations against one base text.
#[derive(Default)]
struct Plan {
	edits:      Vec<PlannedEdit>,
	/// Advisories tagged with the operation number that raised them.
	notes:      Vec<(usize, String)>,
	/// Deletion advisories keyed by operation number.
	deletions:  BTreeMap<usize, String>,
	/// Match start of the last located candidate, for no-op previews.
	last_match: usize,
	/// Failures of the operations that did not plan, by operation number.
	rejected:   Vec<(usize, EditError)>,
	/// Operations the file already shows applied, with the line saying so.
	applied:    Vec<(usize, String)>,
}

/// Why the file already shows `operation`'s edit: its Find is gone and its
/// Replace occurs once, the way a re-sent edit that landed before leaves it.
/// `None` when the Replace is too short or generic to tell, or merely part of
/// a stale Find.
fn already_applied(
	haystack: &Haystack<'_>,
	operation: &Operation,
	number: usize,
	path: &str,
) -> Option<String> {
	let OperationRewrite::Explicit { text } = &operation.rewrite else {
		return None;
	};
	if operation.block
		|| operation.all
		|| operation.desired_state
		|| has_marker_lines(&operation.source_pattern_text)
		|| [GAP, SELECT_OPEN, SELECT_DIVIDER, SELECT_CLOSE]
			.iter()
			.any(|marker| text.contains(marker) || operation.pattern_text.contains(marker))
	{
		return None;
	}
	let normalized = haystack.normalized();
	let replacement = normalize_text(text).text;
	let find = normalize_text(&operation.pattern_text).text;
	if replacement.len() < 12
		|| !visible_identifier(&replacement)
		|| find.contains(&replacement)
		|| !exact_occurrences(&normalized.text, &find).is_empty()
	{
		return None;
	}
	let [only] = exact_occurrences(&normalized.text, &replacement)[..] else {
		return None;
	};
	let line = line_number_at(haystack.content, source_start(normalized, only.start, 0));
	Some(format!(
		"Operation {number} is already applied: its *** Find text is not in {path}, and its *** \
		 Replace text is, at line {line}. Nothing changed for it."
	))
}

/// Locate the operations at `indices` against `content` and plan their edits.
///
/// An ambiguous operation is retried once after the others, excluding the
/// spans they already claimed. An operation that fails to locate, render, or
/// change `content` is rejected alone: its edits and advisories are dropped
/// and planning continues with the next.
fn plan_operations(
	content: &str,
	operations: &[Operation],
	indices: &[usize],
	removed: &mut [Option<String>],
	path: &str,
	noop: &NoopTally<'_>,
) -> Plan {
	// Every operation of the pass locates in the same text: normalize it once.
	let haystack = Haystack::new(content, noop.pass.streaming());
	let mut plan = Plan::default();
	let mut queue = indices.to_vec();
	let mut retried = HashSet::new();
	let mut cursor = 0;
	while cursor < queue.len() {
		let index = queue[cursor];
		cursor += 1;
		let number = index + 1;
		// Paste resolves its source and destination against the same file
		// version. A cut alone never schedules a removal.
		if matches!(operations[index].rewrite, OperationRewrite::Cut) {
			continue;
		}
		let exclusions = if retried.contains(&index) {
			plan
				.edits
				.iter()
				.map(|edit: &PlannedEdit| (edit.start, edit.end))
				.collect::<Vec<_>>()
		} else {
			Vec::new()
		};
		let (operation, pattern, candidates) =
			match locate_with_recovery(&haystack, &operations[index], number, path, &exclusions) {
				Ok(value) => value,
				Err(error)
					if !retried.contains(&index) && error.to_string().contains(" is ambiguous: ") =>
				{
					retried.insert(index);
					queue.push(index);
					continue;
				},
				Err(error) => {
					match already_applied(&haystack, &operations[index], number, path) {
						Some(message) => plan.applied.push((number, message)),
						None => plan.rejected.push((number, error)),
					}
					continue;
				},
			};
		let (edits, notes, last_match) = (plan.edits.len(), plan.notes.len(), plan.last_match);
		if let Some(note) = &operation.recovery_note {
			plan.notes.push((number, note.clone()));
		}
		let planned = plan_operation(
			&haystack, operations, index, &operation, &pattern, candidates, removed, path, noop,
			&mut plan,
		);
		if let Err(error) = planned {
			plan.edits.truncate(edits);
			plan.notes.truncate(notes);
			plan.last_match = last_match;
			plan.deletions.remove(&number);
			removed[index] = None;
			plan.rejected.push((number, error));
		}
	}
	plan
}

/// Plan the edits of the located operation at `index` into `plan`.
///
/// # Errors
/// The operation fails to render or leaves `content` unchanged; `plan` may
/// then hold part of its edits, which the caller drops.
#[allow(
	clippy::suspicious_operation_groupings,
	reason = "operation and pattern flags are distinct conditions"
)]
fn plan_operation(
	haystack: &Haystack<'_>,
	operations: &[Operation],
	index: usize,
	operation: &Operation,
	pattern: &ParsedPattern,
	mut candidates: Vec<Candidate>,
	removed: &mut [Option<String>],
	path: &str,
	noop: &NoopTally<'_>,
	plan: &mut Plan,
) -> Result<(), EditError> {
	let content = haystack.content;
	let number = index + 1;
	if operation.whitespace_matched {
		plan.notes.push((
			number,
			format!(
				"Note: operation {number}'s *** Find differed from the file in whitespace only and \
				 was matched leniently. Inserted lines are written exactly as authored — verify their \
				 indentation."
			),
		));
	}
	if operation.all {
		candidates.sort_by_key(|candidate| std::cmp::Reverse(candidate.start));
	}
	match &operation.rewrite {
		// The paste that follows plans the whole move, so a paste that fails
		// leaves the block where it is.
		OperationRewrite::Cut => plan.last_match = candidates[0].match_start,
		OperationRewrite::Paste { cut, at } => {
			let anchor = &candidates[0];
			let source = &operations[*cut - 1];
			let (_, _, located) = locate_with_recovery(haystack, source, *cut, path, &[])?;
			// A cut takes whole lines, however much of them its Find quoted.
			let lines_start = insertion_offset(content, &located[0], Placement::Before);
			let lines_end = insertion_offset(content, &located[0], Placement::After);
			let moved = &content[lines_start..lines_end];
			let (start, end) = full_line_deletion(content, lines_start, lines_end);
			// The deletion also took a blank line: the block stood apart, and
			// stays apart where it lands.
			let paragraph = start < lines_start || end > (lines_end + 1).min(content.len());
			let offset = insertion_offset(content, anchor, *at);
			if (anchor.match_start < lines_end && lines_start < anchor.match_end)
				|| (offset > start && offset < end)
			{
				return Err(EditError::matched(format!(
					"Operation {number}: the {} anchor lies inside the block operation {cut} cuts. \
					 Anchor on a line outside that block.",
					at.paste_header()
				)));
			}
			plan.edits.push(PlannedEdit {
				start,
				end,
				replacement: String::new(),
				operation_number: number,
			});
			plan.edits.push(PlannedEdit {
				start:            offset,
				end:              offset,
				replacement:      frame_paste(content, offset, moved, *at, paragraph),
				operation_number: number,
			});
			plan.last_match = anchor.match_start;
		},
		OperationRewrite::Insert { text, at } => {
			let body = text.strip_suffix('\n').unwrap_or(text);
			for candidate in &candidates {
				let offset = insertion_offset(content, candidate, *at);
				let replacement = match at {
					Placement::Before => format!("{body}\n"),
					Placement::After => format!("\n{body}"),
				};
				plan.edits.push(PlannedEdit {
					start: offset,
					end: offset,
					replacement,
					operation_number: number,
				});
				plan.last_match = candidate.match_start;
			}
		},
		OperationRewrite::Inline { replacements } => {
			let replacements = replacements
				.iter()
				.map(|rewrite| resolve_references(rewrite, removed))
				.collect::<Result<Vec<_>, _>>()?;
			if pattern.selection_pairs.len() != replacements.len() {
				return Err(EditError::matched(format!(
					"Operation {number} inline replacements do not align with its selections."
				)));
			}
			let mut changes = 0;
			for candidate in &candidates {
				let mut selections = candidate
					.selection_spans
					.iter()
					.copied()
					.enumerate()
					.collect::<Vec<_>>();
				selections.sort_by_key(|(_, (start, _))| std::cmp::Reverse(*start));
				for (selection_index, span) in selections {
					let pair = &pattern.selection_pairs[selection_index];
					let (prepared, replacement, deleted) = prepare_inline(
						content,
						candidate,
						span,
						pair,
						&replacements[selection_index],
						selection_edges(pattern, candidate, pair),
						number,
						operation.whitespace_matched,
					)?;
					if content[prepared.start..prepared.end] == replacement {
						continue;
					}
					if candidates.len() == 1
						&& pattern.selection_pairs.len() == 1
						&& let Some(deleted) = deleted
					{
						removed[index] = Some(deleted);
					}
					plan.edits.push(PlannedEdit {
						start: prepared.start,
						end: prepared.end,
						replacement,
						operation_number: number,
					});
					changes += 1;
				}
				plan.last_match = candidate.match_start;
			}
			if changes == 0 {
				return Err(no_op_error(
					path,
					noop,
					Some(number),
					Some((content, candidates[0].match_start)),
					operation.all.then_some(candidates.len()),
					Some(
						"The stated text equals the current text and never changes the file. Restate \
						 the edit with the actual change; do not drop the operation.",
					),
				));
			}
		},
		OperationRewrite::Explicit { text } if operation.block => {
			let candidate = &candidates[0];
			let (start, end) = (candidate.start, candidate.end);
			if &content[start..end] == text {
				return Err(no_op_error(path, noop, Some(number), Some((content, start)), None, None));
			}
			plan.edits.push(PlannedEdit {
				start,
				end,
				replacement: text.clone(),
				operation_number: number,
			});
			plan.last_match = start;
		},
		OperationRewrite::Explicit { text } => {
			let resolved = resolve_references(text, removed)?;
			let base = if resolved.trim().is_empty() {
				if pattern.insertion {
					"\n".to_owned()
				} else {
					String::new()
				}
			} else {
				resolved
			};
			if pattern.selection_ranges.len() > 1
				&& let Some(segments) = positional_rewrite_segments(
					&base,
					pattern.selection_ranges.len(),
					pattern
						.tokens
						.iter()
						.any(|token| matches!(token, PatternToken::Gap { .. })),
				) {
				let mut changes = 0;
				for candidate in &candidates {
					for ((start, end), replacement) in candidate
						.selection_spans
						.iter()
						.copied()
						.zip(&segments)
						.rev()
					{
						if content[start..end] == *replacement {
							continue;
						}
						plan.edits.push(PlannedEdit {
							start,
							end,
							replacement: replacement.clone(),
							operation_number: number,
						});
						changes += 1;
					}
					plan.last_match = candidate.match_start;
				}
				if changes == 0 {
					return Err(no_op_error(
						path,
						noop,
						Some(number),
						Some((content, candidates[0].match_start)),
						operation.all.then_some(candidates.len()),
						None,
					));
				}
				return Ok(());
			}
			if pattern.selection_ranges.len() > 1
				&& !candidates
					.iter()
					.all(|candidate| rewrite_proves_whole_span(content, candidate, &base))
			{
				let one_line = base.split_whitespace().collect::<Vec<_>>().join(" ");
				let repeated = vec![one_line; pattern.selection_ranges.len()];
				let header = find_opener(path, operation.all);
				let candidate = &candidates[0];
				return Err(EditError::matched(
					[
						format!(
							"Operation {number} has {} selections, but *** Replace proves neither \
							 positional substitution nor whole-span replacement.",
							pattern.selection_ranges.len()
						),
						"Copy-ready per-selection interpretation:".to_owned(),
						format!(
							"{header}\n{}\n*** Replace\n{}",
							operation.pattern_text,
							repeated.join("\n")
						),
						"Copy-ready whole-span interpretation:".to_owned(),
						format!(
							"{header}\n{}\n*** Replace\n{}",
							operation.pattern_text,
							rewrite_selection_spans(content, candidate, &repeated)
						),
					]
					.join("\n"),
				));
			}
			let mut changes = 0;
			for located in &candidates {
				let mut candidate = located.clone();
				if operation.whitespace_matched
					&& pattern.line_insertion
					&& candidate.start == candidate.end
				{
					let snapped =
						snap_line_insertion_offset(content, candidate.start, !base.starts_with('\n'));
					candidate.start = snapped;
					candidate.end = snapped;
				}
				let rewrite = if pattern.line_insertion {
					frame_line_insertion(content, candidate.start, &base, false)
				} else {
					base.clone()
				};
				// A Find quoted from its line's first visible character carries
				// no indentation, so an indented Replace states that line's whole
				// indentation: without this the file's own would precede it.
				if candidate.start == candidate.match_start
					&& rewrite.starts_with([' ', '\t'])
					&& !operation.pattern_text.starts_with([' ', '\t'])
					&& !pattern.edge_gaps.leading
					&& pattern.selection_pairs.is_empty()
				{
					let line_start = content[..candidate.start]
						.rfind('\n')
						.map_or(0, |at| at + 1);
					if content[line_start..candidate.start]
						.bytes()
						.all(|byte| matches!(byte, b' ' | b'\t'))
					{
						candidate.start = line_start;
						candidate.match_start = line_start;
					}
				}
				let rendered = render_rewrite(
					&rewrite,
					if candidate.captures.is_empty() {
						&[]
					} else {
						&pattern.selected_capture_indices
					},
					&candidate.captures,
					if candidate.literal_gaps {
						EdgeGaps::default()
					} else {
						pattern.edge_gaps
					},
					number,
				)?;
				let replacement = align_boundary_echoes(content, &candidate, &rendered);
				let deleted = replacement
					.is_empty()
					.then(|| content[candidate.start..candidate.end].to_owned());
				if deleted.is_some() {
					(candidate.start, candidate.end) =
						full_line_deletion(content, candidate.start, candidate.end);
				}
				if candidates.len() == 1
					&& let Some(deleted) = &deleted
				{
					removed[index] = Some(deleted.clone());
				}
				if let Some(deleted) = deleted {
					let lines = deleted
						.lines()
						.filter(|line| !line.trim().is_empty())
						.count();
					plan.deletions.insert(
						number,
						if operation.assumed_deletion {
							format!(
								"Note: operation {number} had no *** Replace and was applied as a move \
								 deletion (a later operation re-emits its block)."
							)
						} else {
							format!(
								"Note: operation {number} deleted {lines} line(s); an empty *** Replace \
								 means deletion — resend with the final text if you meant to replace."
							)
						},
					);
				}
				plan.last_match = candidate.match_start;
				let same = content[candidate.start..candidate.end] == replacement
					|| operation.desired_state
						&& normalize_text(&replacement).text
							== normalize_text(&content[candidate.start..candidate.end]).text;
				if same {
					if operation.all {
						continue;
					}
					if let Some((start, end)) =
						duplicate_collapse_span(haystack, &candidate, &replacement)
					{
						plan.edits.push(PlannedEdit {
							start,
							end,
							replacement,
							operation_number: number,
						});
						changes += 1;
						continue;
					}
					if operation.desired_state {
						plan.notes.push((
							number,
							format!(
								"Note: operation {number} already matches the file; no change was needed \
								 there."
							),
						));
						changes += 1;
						continue;
					}
					return Err(no_op_error(
						path,
						noop,
						Some(number),
						Some((content, candidate.match_start)),
						None,
						None,
					));
				}
				plan.edits.push(PlannedEdit {
					start: candidate.start,
					end: candidate.end,
					replacement,
					operation_number: number,
				});
				changes += 1;
			}
			if operation.all && changes == 0 {
				return Err(no_op_error(
					path,
					noop,
					Some(number),
					Some((content, candidates[0].match_start)),
					Some(candidates.len()),
					None,
				));
			}
		},
	}
	Ok(())
}

/// Merge position-sorted `edits` into disjoint splices, skipping operations
/// in `deferred`.
///
/// Overlapping edits merge when [`reconcile_overlap`] proves them compatible;
/// of one operation's own overlapping edits, the first wins.
///
/// # Errors
/// The `(earlier, later)` operation numbers of the first overlap that does not
/// merge.
fn merge_edits<'a>(
	content: &str,
	edits: &'a [PlannedEdit],
	deferred: &BTreeMap<usize, usize>,
) -> Result<Vec<Cow<'a, PlannedEdit>>, (usize, usize)> {
	let mut planned = HashMap::<usize, usize>::new();
	for edit in edits {
		*planned.entry(edit.operation_number).or_default() += 1;
	}
	// An operation with several edits (every match, or a move) is not one
	// replacement a deletion can absorb: it waits and applies to the result.
	let lone = |edit: &PlannedEdit| planned[&edit.operation_number] == 1;
	let mut merged: Vec<Cow<'a, PlannedEdit>> = Vec::new();
	for current in edits
		.iter()
		.filter(|edit| !deferred.contains_key(&edit.operation_number))
	{
		let Some(previous) = merged.last_mut() else {
			merged.push(Cow::Borrowed(current));
			continue;
		};
		let overlaps = current.start < previous.end
			|| current.start == previous.start
				&& current.end == current.start
				&& previous.end == previous.start;
		if !overlaps {
			merged.push(Cow::Borrowed(current));
			continue;
		}
		let absorb = lone(previous) && lone(current);
		if let Some(reconciled) = reconcile_overlap(content, previous, current, absorb) {
			*previous = Cow::Owned(reconciled);
		} else if previous.operation_number != current.operation_number {
			let (left, right) = (previous.operation_number, current.operation_number);
			return Err((left.min(right), left.max(right)));
		}
	}
	Ok(merged)
}

/// Rewrite `error`'s message, keeping its rejection reason; every other
/// variant becomes a match failure.
pub(super) fn remessage(error: EditError, rewrite: impl FnOnce(String) -> String) -> EditError {
	let reason = match &error {
		EditError::Rejected { reason, .. } => Some(*reason),
		_ => None,
	};
	let message = rewrite(error.to_string());
	match reason {
		Some(reason) => EditError::rejected(reason, message),
		None => EditError::matched(message),
	}
}

/// Join `failures` with blank lines, dropping repeats and keeping the first's
/// class; `None` when there are none.
pub(super) fn join_failures(failures: impl IntoIterator<Item = EditError>) -> Option<EditError> {
	let mut failures = failures.into_iter();
	let first = failures.next()?;
	let mut messages = vec![first.to_string()];
	for failure in failures {
		let message = failure.to_string();
		if !messages.contains(&message) {
			messages.push(message);
		}
	}
	Some(remessage(first, |_| messages.join("\n\n")))
}

const RESTATED_FIND: &str = "Its *** Replace repeats its *** Find exactly, so it was not located. \
                             To add lines next to that text, use *** Insert After or *** Insert \
                             Before with only the new lines; otherwise drop the operation.";

/// Whether `operation` replaces its Find with the very same text: a plain
/// literal pair with nothing a recovery or marker could make differ.
fn restates_find(operation: &Operation) -> bool {
	let OperationRewrite::Explicit { text } = &operation.rewrite else {
		return false;
	};
	!operation.block
		&& !operation.desired_state
		&& !operation.assumed_deletion
		&& operation.recovery_note.is_none()
		&& !text.trim().is_empty()
		&& *text == operation.pattern_text
		&& operation.pattern_text == operation.source_pattern_text
		&& !has_marker_lines(&operation.source_pattern_text)
		&& ![GAP, SELECT_OPEN, SELECT_DIVIDER, SELECT_CLOSE]
			.iter()
			.any(|marker| text.contains(marker))
}

/// One section's outcome once every operation that locates has applied.
#[derive(Debug)]
pub enum Applied {
	/// The text changed; `rejected` reports the operations that did not apply.
	Changed { text: String, rejected: Option<EditError> },
	/// Nothing changed: every operation was rejected, or the applied ones left
	/// the text as it was.
	Unchanged(EditError),
}

/// Locate every operation against `content` and splice the edits of those
/// that apply.
///
/// An operation whose edits overlap an earlier operation's without
/// reconciling is withheld and located again in that pass's result, so
/// overlapping operations apply consecutively in operation order. A failing
/// operation is rejected alone; once others changed the text, it is located
/// again in the final text so its failure quotes the file as written.
///
/// # Errors
/// The section does not parse.
fn apply_operations(
	content: &str,
	input: &str,
	context: &mut ApplyContext<'_>,
) -> Result<Applied, EditError> {
	let ParsedSection { operations, rejected: unparsed, notes: parse_notes } =
		parse_section(input, content, context.path, context.pass.streaming())?;
	let noop = NoopTally::new(context.store, context.canonical, payload_hash(input), context.pass);
	let overlap_note = |later: usize, earlier: usize| {
		format!(
			"Note: operation {later} overlaps operation {earlier}, so it was located in the file as \
			 operation {earlier} left it."
		)
	};
	let mut removed = vec![None; operations.len()];
	let mut text = content.to_owned();
	let mut notes = Vec::new();
	let mut deletions = BTreeMap::new();
	let mut rejected = unparsed.into_iter().collect::<BTreeMap<_, _>>();
	// Operations the file already shows applied: notes beside other edits,
	// the failure when nothing else changes.
	let mut already = BTreeMap::new();
	// A Replace that restates its Find byte for byte changes nothing wherever
	// it lands: reject it before locating anything.
	for (index, operation) in operations.iter().enumerate() {
		if !rejected.contains_key(&(index + 1)) && restates_find(operation) {
			// A plain substring search grounds the report without the matcher.
			let at = content
				.find(&operation.pattern_text)
				.map(|offset| (content, offset));
			rejected.insert(
				index + 1,
				no_op_error(context.path, &noop, Some(index + 1), at, None, Some(RESTATED_FIND)),
			);
		}
	}
	// Operations rejected before planning: never located, here or below.
	let settled = rejected.keys().copied().collect::<BTreeSet<_>>();
	let mut last_match = None;
	let mut pending = (0..operations.len())
		.filter(|index| !settled.contains(&(index + 1)))
		.collect::<Vec<_>>();
	// Operation number withheld from the previous pass → the earlier
	// operation it overlapped.
	let mut overlapped = BTreeMap::<usize, usize>::new();
	while !pending.is_empty() {
		let mut plan =
			plan_operations(&text, &operations, &pending, &mut removed, context.path, &noop);
		for (number, error) in plan.rejected.drain(..) {
			let error = match overlapped.get(&number) {
				Some(&earlier) => {
					remessage(error, |message| format!("{}\n{message}", overlap_note(number, earlier)))
				},
				None => error,
			};
			rejected.insert(number, error);
		}
		already.extend(plan.applied.drain(..));
		last_match.get_or_insert(plan.last_match);
		plan.edits.sort_by_key(|edit| (edit.start, edit.end));
		let mut deferred = BTreeMap::new();
		let merged = loop {
			match merge_edits(&text, &plan.edits, &deferred) {
				Ok(merged) => break merged,
				Err((earlier, later)) => {
					deferred.insert(later, earlier);
				},
			}
		};
		for edit in merged.iter().rev() {
			text.replace_range(edit.start..edit.end, &edit.replacement);
		}
		let applied = |number: &usize| !deferred.contains_key(number);
		notes.extend(plan.notes.into_iter().filter(|(number, _)| applied(number)));
		deletions.extend(
			plan
				.deletions
				.into_iter()
				.filter(|(number, _)| applied(number)),
		);
		notes.extend(
			overlapped
				.iter()
				.filter(|(later, _)| applied(later))
				.map(|(&later, &earlier)| (later, overlap_note(later, earlier))),
		);
		pending = deferred.keys().map(|number| number - 1).collect();
		overlapped = deferred;
	}
	if text == content {
		for (number, message) in already {
			rejected.insert(number, EditError::rejected(Rejection::NoChange, message));
		}
		let error = join_failures(rejected.into_values()).unwrap_or_else(|| {
			no_op_error(
				context.path,
				&noop,
				None,
				Some((content, last_match.unwrap_or_default())),
				None,
				None,
			)
		});
		return Ok(Applied::Unchanged(error));
	}
	if context.pass != ApplyPass::Stage {
		// Previews show the changed text only; the rejections are never read.
		return Ok(Applied::Changed { text, rejected: None });
	}
	// Re-locate each failure in the final text so its report quotes the file
	// as written; a rejected operation that would now apply keeps the failure
	// it hit.
	let rejected = join_failures(rejected.into_iter().map(|(number, error)| {
		if settled.contains(&number) {
			return error;
		}
		plan_operations(&text, &operations, &[number - 1], &mut removed.clone(), context.path, &noop)
			.rejected
			.pop()
			.map_or(error, |(_, error)| error)
	}));
	context.store.reset_noop(context.canonical);
	context.notes.extend(parse_notes);
	context
		.notes
		.extend(notes.into_iter().map(|(_, note)| note));
	context.notes.extend(deletions.into_values());
	context.notes.extend(
		already
			.into_values()
			.map(|message| format!("Note: {}", message.replacen("Operation", "operation", 1))),
	);
	Ok(Applied::Changed { text, rejected })
}

/// Parse one sloppy section and apply every operation that locates; a
/// failing operation is rejected alone.
///
/// # Errors
/// The section does not parse, so none of its operations may apply.
pub fn apply_sloppy(
	content: &str,
	input: &str,
	mut context: ApplyContext<'_>,
) -> Result<Applied, EditError> {
	apply_operations(content, input, &mut context)
		.map_err(|error| remessage(error, |message| format!("{PARSE_FAILURE_NOTICE}\n{message}")))
}

/// [`apply_sloppy`] for one file of a multi-file payload: a section that does
/// not parse is rejected like a file whose every operation failed, so the
/// payload's other files still apply.
pub(super) fn apply_section(content: &str, input: &str, mut context: ApplyContext<'_>) -> Applied {
	apply_operations(content, input, &mut context).unwrap_or_else(Applied::Unchanged)
}
