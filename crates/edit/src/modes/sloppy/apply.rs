//! Sloppy matching and application: pattern parsing, candidate location,
//! replacement planning and overlap reconciliation.

use std::{
	borrow::Cow,
	cell::OnceCell,
	collections::{BTreeMap, BTreeSet, HashMap},
	iter,
	ops::Range,
};

use super::{
	parse::{defuse_row_start_headers, operation_payload, parse_section},
	types::{
		BlockGap, Candidate, CandidateResult, EdgeGaps, MAX_CANDIDATES, MAX_COMBINATIONS,
		NormalizedText, Occurrence, Operation, OperationRewrite, PARSE_FAILURE_NOTICE, ParsedPattern,
		PatternToken, Placement, PlannedEdit, markers::GAP,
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
	/// Preview incomplete streaming arguments without detailed diagnostics.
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
struct Haystack<'a> {
	pub content: &'a str,
	normalized:  OnceCell<NormalizedText>,
	/// Failures need only be told apart, not explained: skip the
	/// closest-match search and the file excerpts.
	pub quick:   bool,
	/// Spans of `content` that earlier operations of this call wrote. Every
	/// operation matches the original file, so none of them may match there.
	written:     &'a [Range<usize>],
}

impl<'a> Haystack<'a> {
	pub(crate) const fn new(content: &'a str, quick: bool, written: &'a [Range<usize>]) -> Self {
		Self { content, normalized: OnceCell::new(), quick, written }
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
		if character.is_ascii() {
			text.push(character);
			starts.push(start);
			ends.push(end);
			continue;
		}
		let normalized = normalize_unicode(character.encode_utf8(&mut [0; 4]));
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

/// `pattern` as one literal run, every `…` in it included.
fn literal_pattern(pattern: &str) -> ParsedPattern {
	ParsedPattern {
		tokens:           vec![PatternToken::Literal {
			text:       pattern.to_owned(),
			normalized: normalize_text(pattern).text,
		}],
		edge_gaps:        EdgeGaps::default(),
		literal_fallback: None,
	}
}

fn parse_pattern(pattern: &str, operation_number: usize) -> Result<ParsedPattern, EditError> {
	if !pattern.contains(GAP) {
		return Ok(literal_pattern(pattern));
	}

	let mut tokens = Vec::new();
	let mut literal = String::new();
	let mut capture_count = 0;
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
					"Operation {operation_number} has adjacent {GAP}: as an omission it takes one \
					 ellipsis, and as literal text (such as a `{GAP}{GAP}`) it is not in the file as \
					 typed."
				)));
			}
			let line_start = pattern[..index].rfind('\n').map_or(0, |at| at + 1);
			let line_end = pattern[index + GAP.len()..]
				.find('\n')
				.map_or(pattern.len(), |at| index + GAP.len() + at);
			let before = &pattern[line_start..index];
			let after = &pattern[index + GAP.len()..line_end];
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
	Ok(ParsedPattern { tokens, edge_gaps, literal_fallback: Some(normalize_text(pattern).text) })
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

/// The identifier characters of `text`, in order: the part a fuzzy match must
/// keep, so it only forgives punctuation.
fn word_signature(text: &str) -> String {
	text
		.chars()
		.filter(|character| character.is_alphanumeric() || matches!(character, '_' | '$'))
		.collect()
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

/// Fuzzy occurrences of the normalized `pattern` in `normalized`. A span
/// whose `source` text crosses more line breaks than `max_breaks` (those the
/// authored text has) is no match: its edits would take characters from a
/// neighbouring line, joining it to the replacement.
fn fuzzy_occurrences(
	normalized: &NormalizedText,
	source: &str,
	pattern: &str,
	max_breaks: usize,
	allow_punctuation: bool,
) -> Vec<Occurrence> {
	let content = normalized.text.as_str();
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
	let words = word_signature(pattern);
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
			let span = source_start(normalized, start, source.len())
				..source_end(normalized, end, source.len());
			if source[span].bytes().filter(|byte| *byte == b'\n').count() > max_breaks {
				continue;
			}
			let candidate = &content[start..end];
			if word_signature(candidate) != words {
				continue;
			}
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
			MatchMode::Fuzzy => fuzzy_occurrences(
				normalized,
				content,
				needle,
				text.matches('\n').count(),
				allow_punctuation,
			),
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
				let first = self.chosen[&self.literal_indices[0]];
				let last = self.chosen[&self.literal_indices[self.literal_indices.len() - 1]];
				let start = self.source_start(first.start);
				let end = self.source_end(last.end);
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
				let candidate = Candidate {
					start,
					end,
					captures,
					tuple: self
						.literal_indices
						.iter()
						.map(|index| self.chosen[index].start)
						.collect(),
					literal_gaps: false,
					fuzzy: self
						.literal_indices
						.iter()
						.any(|index| self.chosen[index].distance > 0),
				};
				if !self.candidates.iter().any(|existing| {
					existing.start == candidate.start
						&& existing.end == candidate.end
						&& existing.captures == candidate.captures
				}) {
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
	search.candidates.sort_by(|left, right| {
		(left.start, left.end, &left.tuple).cmp(&(right.start, right.end, &right.tuple))
	});
	// For each opening, retain the nearest closing span and all distinct
	// captures at that span.
	let mut nearest = None;
	search.candidates.retain(|candidate| match nearest {
		Some((start, end)) if candidate.start == start => candidate.end == end,
		_ => {
			nearest = Some((candidate.start, candidate.end));
			true
		},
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
		return format!("\n{}", defuse_row_start_headers(text));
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
				"could not align: every fragment occurs in order, but not as one span the old side \
				 describes (a … inside a line never crosses lines)"
					.to_owned(),
			),
		}
	};
	let literal = literals[index].0;
	let occurrences = if found[index].is_empty() {
		&found[index]
	} else {
		&found[0]
	};
	let reason = format!("Failed fragment: {} {failed}.", shown(literal));
	let first = if operation.all {
		format!("Operation {operation_number} (@@:repn) found 0 matches in {path}. {reason}")
	} else {
		format!("Operation {operation_number} did not match {path}. {reason}")
	};
	if haystack.quick {
		return EditError::matched(first);
	}
	// Scores every line of the file: only for failures someone reads.
	// The newline joining a fragment to a `…` stays out of the comparison.
	let core = literal.trim_matches('\n');
	let closest = if core.contains('\n') {
		closest_lines(content, core)
	} else {
		closest_fragment(content, &normalize_text(core).text)
	};
	let offset = occurrences
		.first()
		.map_or(closest.1, |occurrence| source_start(normalized, occurrence.start, 0));
	let correction = if occurrences.is_empty() && closest.2 < 0.35 && !closest.0.is_empty() {
		let corrected = operation.pattern_text.replacen(core, &closest.0, 1);
		format!(
			"Copy-ready corrected operation:\n{}",
			operation_payload(operation, path, operation.all, Some(&corrected))
		)
	} else {
		"No copy-ready correction — the closest current text is only a fuzzy match. Re-read the \
		 region above and rebuild the old side from the exact current text."
			.to_owned()
	};
	EditError::matched(format!(
		"{first}\nCurrent file content near the closest match (no re-read needed):\n{}\n{correction}",
		numbered_preview(content, offset)
	))
}

fn closest_fragment(content: &str, pattern: &str) -> (String, usize, f64) {
	let pattern_chars: Vec<char> = pattern.chars().collect();
	let pattern_distance = PatternDistance::new(&pattern_chars);
	let mut candidate_chars = Vec::new();
	let mut score_candidate = |candidate: &str| {
		candidate_chars.clear();
		candidate_chars.extend(candidate.chars());
		let denominator = pattern_chars.len().max(candidate_chars.len()).max(1);
		pattern_distance.distance(&candidate_chars) as f64 / denominator as f64
	};
	let mut ranked = Vec::new();
	let mut offset = 0;
	for line in content.split('\n') {
		let normalized = normalize_text(line);
		if !normalized.text.is_empty() {
			let score = score_candidate(&normalized.text);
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
				let score = score_candidate(&normalized.text[start..end]);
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

/// [`closest_fragment`] for text spanning lines: the run of lines each close to
/// its counterpart, with their mean score. Text may start or end inside a
/// line, so the outer lines give only the part it covers. Without one such run,
/// or with two equally close, only the offset nearest the first line is useful.
fn closest_lines(content: &str, pattern: &str) -> (String, usize, f64) {
	let wanted: Vec<Vec<char>> = pattern
		.split('\n')
		.map(|line| normalize_text(line).text.chars().collect())
		.collect();
	let distances: Vec<_> = wanted
		.iter()
		.map(|line| PatternDistance::new(line))
		.collect();
	let mut lines = Vec::new();
	let mut offset = 0;
	for line in content.split('\n') {
		let normalized = normalize_text(line);
		let chars: Vec<char> = normalized.text.chars().collect();
		lines.push((offset, line, normalized, chars));
		offset += line.len() + 1;
	}
	let score = |index: usize, text: &[char]| {
		let longest = wanted[index].len().max(text.len()).max(1);
		distances[index].distance(text) as f64 / longest as f64
	};
	let last = wanted.len() - 1;
	let mut best: Option<(usize, usize, f64)> = None;
	let mut tied = false;
	'runs: for run in lines.windows(wanted.len()) {
		let mut total = 0.0;
		let mut start = run[0].0;
		let mut end = run[last].0 + run[last].1.len();
		for (index, (line_start, line, normalized, chars)) in run.iter().enumerate() {
			let mut line_score = score(index, chars);
			let extra = chars.len().saturating_sub(wanted[index].len());
			if extra > 0 && index == 0 {
				let part = score(index, &chars[extra..]);
				if part < line_score {
					line_score = part;
					let skipped = chars[..extra].iter().map(|ch| ch.len_utf8()).sum();
					start = line_start + source_start(normalized, skipped, 0);
				}
			} else if extra > 0 && index == last {
				let kept = &chars[..wanted[index].len()];
				let part = score(index, kept);
				if part < line_score {
					line_score = part;
					let kept = kept.iter().map(|ch| ch.len_utf8()).sum();
					end = line_start + source_end(normalized, kept, line.len());
				}
			}
			if line_score >= 0.35 {
				continue 'runs;
			}
			total += line_score;
		}
		match best {
			Some((.., lowest)) if total > lowest => {},
			Some((.., lowest)) if total == lowest => tied = true,
			_ => {
				best = Some((start, end, total));
				tied = false;
			},
		}
	}
	match best {
		Some((start, end, total)) if !tied => {
			(content[start..end].to_owned(), start, total / wanted.len() as f64)
		},
		_ => {
			let first: String = wanted
				.iter()
				.find(|line| !line.is_empty())
				.into_iter()
				.flatten()
				.collect();
			(String::new(), closest_fragment(content, &first).1, 1.0)
		},
	}
}

fn same_rewrite_for_all(operation: &Operation, candidates: &[Candidate]) -> bool {
	match &operation.rewrite {
		OperationRewrite::Insert { .. } => false,
		OperationRewrite::Explicit { text } => {
			let gaps = text.matches(GAP).count();
			(0..gaps.min(candidates[0].captures.len())).all(|index| {
				candidates
					.iter()
					.all(|candidate| candidate.captures[index] == candidates[0].captures[index])
			})
		},
	}
}

/// For a @@:repn whose old side is one bare identifier, drop the matches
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
		let matched = &content[candidate.start..candidate.end];
		let start = candidate.end - matched.trim_start().len();
		let end = candidate.start + matched.trim_end().len();
		!content[..start].chars().next_back().is_some_and(word)
			&& !content[end..].chars().next().is_some_and(word)
	});
}

fn locate(
	haystack: &Haystack<'_>,
	pattern: &ParsedPattern,
	operation: &Operation,
	operation_number: usize,
	path: &str,
) -> Result<(Vec<Candidate>, bool), EditError> {
	let content = haystack.content;
	let old = operation.pattern_text.as_str();
	if old.trim().is_empty() {
		// Match whole blank rows, never zero-width positions within visible
		// lines.
		let starts = std::iter::once(0).chain(content.match_indices('\n').map(|(at, _)| at + 1));
		let candidates: Vec<_> = starts
			.filter(|&start| start < content.len() && content[start..].starts_with(old))
			.filter(|&start| {
				start + old.len() == content.len() || content.as_bytes()[start + old.len()] == b'\n'
			})
			.map(|start| Candidate::literal(start, start + old.len()))
			.collect();
		if candidates.is_empty() {
			return Err(EditError::matched(format!(
				"Operation {operation_number} found 0 matching blank rows in {path}."
			)));
		}
		return resolve_candidates(haystack, pattern, operation, operation_number, path, candidates)
			.map(|candidates| (candidates, true));
	}
	if operation.all && !old.contains(GAP) {
		let candidates: Vec<_> = content
			.match_indices(old)
			.map(|(at, _)| Candidate::literal(at, at + old.len()))
			.collect();
		if !candidates.is_empty() {
			return resolve_candidates(
				haystack,
				pattern,
				operation,
				operation_number,
				path,
				candidates,
			)
			.map(|candidates| (candidates, true));
		}
	}
	let normalized = haystack.normalized();
	let too_broad = || {
		EditError::matched(format!(
			"Operation {operation_number} pattern is too broad; add another distinctive {GAP} \
			 fragment."
		))
	};
	let has_block = pattern
		.tokens
		.iter()
		.any(|token| matches!(token, PatternToken::Gap { block: Some(_), .. }));
	let mut result = CandidateResult { candidates: Vec::new(), overflow: false };
	let mut is_raw = false;
	// A three-line range names its closing line. Never turn it back into
	// an unrestricted gap after the closing-line checks reject every match,
	// unless that line is distinctive text the file holds once: then no nested
	// or continued closer can stand in for it, wherever in its line the Find
	// quoted it. A bare `}` never qualifies, even when `} else {` is its only
	// occurrence.
	let short_block = has_block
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
			let exact = exact_occurrences(&normalized.text, fallback);
			if !exact.is_empty() && (operation.all || exact.len() == 1) {
				let candidates = exact
					.into_iter()
					.map(|occurrence| {
						let match_start = source_start(normalized, occurrence.start, 0);
						let match_end = source_end(normalized, occurrence.end, content.len());
						Candidate {
							start:        match_start,
							end:          match_end,
							captures:     Vec::new(),
							tuple:        vec![occurrence.start],
							literal_gaps: true,
							fuzzy:        false,
						}
					})
					.collect::<Vec<_>>();
				return resolve_candidates(
					haystack,
					pattern,
					operation,
					operation_number,
					path,
					candidates,
				)
				.map(|candidates| (candidates, false));
			}
		}
		result = if raw.candidates.is_empty() {
			is_raw = false;
			collect(MatchMode::Normalized, false)
		} else {
			is_raw = true;
			raw
		};
		if result.candidates.is_empty() && !result.overflow {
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
	resolve_candidates(haystack, pattern, operation, operation_number, path, result.candidates)
		.map(|candidates| (candidates, is_raw))
}

/// Start of the line holding `offset`.
fn line_start(content: &str, offset: usize) -> usize {
	content[..offset].rfind('\n').map_or(0, |at| at + 1)
}

/// Leading blanks of `text`'s first line.
fn indentation(text: &str) -> &str {
	&text[..text.len() - text.trim_start_matches([' ', '\t']).len()]
}

/// Whether `start..end` spans whole lines: only blanks share its first line
/// before it and its last line after it.
fn covers_whole_lines(content: &str, start: usize, end: usize) -> bool {
	let after = if end > start && content[..end].ends_with('\n') {
		""
	} else {
		let line_end = content[end..]
			.find('\n')
			.map_or(content.len(), |at| end + at);
		&content[end..line_end]
	};
	content[line_start(content, start)..start].trim().is_empty() && after.trim().is_empty()
}

/// The one match among several that `find` states as typed: the only one
/// spanning whole lines, else the only one (of the whole-line matches, when
/// there are any) at the indentation `find` was typed with.
fn preferred_candidate(content: &str, find: &str, candidates: &[Candidate]) -> Option<Candidate> {
	let whole = candidates
		.iter()
		.filter(|candidate| covers_whole_lines(content, candidate.start, candidate.end))
		.collect::<Vec<_>>();
	if let [only] = whole[..] {
		return Some(only.clone());
	}
	let pool = if whole.is_empty() {
		candidates.iter().collect()
	} else {
		whole
	};
	let typed = indentation(find);
	let mut same_depth = pool
		.into_iter()
		.filter(|candidate| indentation(&content[line_start(content, candidate.start)..]) == typed);
	match (same_depth.next(), same_depth.next()) {
		(Some(only), None) => Some(only.clone()),
		_ => None,
	}
}

fn resolve_candidates(
	haystack: &Haystack<'_>,
	pattern: &ParsedPattern,
	operation: &Operation,
	operation_number: usize,
	path: &str,
	mut candidates: Vec<Candidate>,
) -> Result<Vec<Candidate>, EditError> {
	let content = haystack.content;
	let located = candidates.len();
	candidates.retain(|candidate| {
		!haystack
			.written
			.iter()
			.any(|written| candidate.start < written.end && candidate.end > written.start)
	});
	if located > 0 && candidates.is_empty() {
		return Err(EditError::matched(format!(
			"Operation {operation_number} matches only text an earlier operation of this call wrote, \
			 and every operation matches the original file. Combine the overlapping operations into \
			 one, or send this one in a separate call."
		)));
	}
	if operation.all {
		retain_whole_words(content, &operation.pattern_text, &mut candidates);
		if !candidates.is_empty() {
			return Ok(candidates);
		}
	}
	if candidates.len() == 1 {
		return Ok(candidates);
	}
	if candidates.len() > 1
		&& !operation.pattern_text.trim().is_empty()
		&& let Some(chosen) = preferred_candidate(content, &operation.pattern_text, &candidates)
	{
		return Ok(vec![chosen]);
	}
	if candidates.is_empty() {
		return Err(no_match_error(haystack, pattern, operation, operation_number, path));
	}
	let retries = candidates
		.iter()
		.take(2)
		.map(|candidate| {
			// Matches are substrings: name the longer line a Find covers only
			// part of, or two nearby matches read as the same line.
			let line_start = line_start(content, candidate.start);
			let line_end = content[candidate.end..]
				.find('\n')
				.map_or(content.len(), |at| candidate.end + at);
			let part = if covers_whole_lines(content, candidate.start, candidate.end) {
				String::new()
			} else {
				format!(
					" (part of the line {})",
					display_fragment(content[line_start..line_end].trim_end_matches('\r'))
				)
			};
			format!(
				"Near line {}{part}:\n{}",
				line_number_at(content, candidate.start),
				numbered_preview(content, candidate.start)
			)
		})
		.collect::<Vec<_>>()
		.join("\n\n");
	let all_retry = if same_rewrite_for_all(operation, &candidates) {
		format!(
			"\n\nAll candidates receive the same rewrite; retry every match:\n{}",
			operation_payload(operation, path, true, None)
		)
	} else {
		String::new()
	};
	Err(EditError::matched(format!(
		"Operation {operation_number} is ambiguous: {} ordered tuples match.\n\nAdd context that \
		 only the intended match has. Current matches:\n\n{retries}{all_retry}",
		candidates.len()
	)))
}

/// Drop replacement ellipses that re-emit the old side's open edges. An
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

fn render_rewrite(
	rewrite: &str,
	captures: &[String],
	edges: EdgeGaps,
	operation_number: usize,
) -> Result<String, EditError> {
	let stripped = strip_edge_gaps(rewrite, edges, captures.len());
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
			if marker >= captures.len() {
				if line.trim() == GAP {
					return Err(EditError::matched(format!(
						"Operation {operation_number}: the new side has a whole-line {GAP} with no \
						 old-side gap to re-emit. Spell out the elided lines or include a matching gap \
						 on the old side."
					)));
				}
				rendered.push_str(GAP);
			} else {
				let capture = captures[marker].as_str();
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
	Ok(rendered)
}

fn full_line_deletion(content: &str, start: usize, end: usize) -> (usize, usize) {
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
	(line_start, newline.map_or(line_end, |at| at + 1))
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
				"Operation {operation} (@@:repn) matched {matches} occurrences but all make no change \
				 to {path}."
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
					 changes are applied verbatim; adjust the authored @@:rep if another whitespace \
					 change was intended.\nCurrent file content near the closest match (no re-read \
					 needed):\n{}",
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
		Placement::Before => content[..candidate.start]
			.rfind('\n')
			.map_or(0, |at| at + 1),
		Placement::After => {
			let end = candidate.end;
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

/// Edits and advisories from locating operations against one base text.
#[derive(Default)]
struct Plan {
	edits:      Vec<PlannedEdit>,
	notes:      Vec<(usize, String)>,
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
	if operation.all
		|| operation.delete
		|| operation.pattern_text.contains(GAP)
		|| text.contains(GAP)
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
		"Operation {number} is already applied: its old text is not in {path}, and its new text is, \
		 at line {line}. Nothing changed for it."
	))
}

/// Locate the operations at `indices` against `content` and plan their edits.
///
/// An operation that fails to locate, render, or
/// change `content` is rejected alone: its edits and advisories are dropped
/// and planning continues with the next.
fn plan_operations(
	content: &str,
	operations: &[Operation],
	indices: &[usize],
	path: &str,
	noop: &NoopTally<'_>,
	written: &[Range<usize>],
) -> Plan {
	// Every operation of the pass locates in the same text: normalize it once.
	let haystack = Haystack::new(content, noop.pass.streaming(), written);
	let mut plan = Plan::default();
	for &index in indices {
		let number = index + 1;
		let mut operation = Cow::Borrowed(&operations[index]);
		let mut located = locate_operation(&haystack, &operation, number, path);
		// A diff-shaped operation whose prefixed rows the file does not hold
		// exactly may have its `-`/`+`/` ` prefixes stripped.
		let exact = matches!(&located, Ok((_, candidates, raw)) if *raw && candidates.iter().all(|c| !c.fuzzy));
		if !exact {
			match locate_diff_hunk(&haystack, &operation, number, path) {
				Some(Ok((unprefixed, found))) => {
					operation = Cow::Owned(unprefixed);
					located = Ok(found);
				},
				// Applying the rows as written would put their prefixes in the
				// file.
				Some(Err(error)) => {
					plan.rejected.push((number, error));
					continue;
				},
				None => {},
			}
		}
		let operation = operation.as_ref();
		let (pattern, candidates, _) = match located {
			Ok(located) => located,
			Err(error) => {
				match already_applied(&haystack, operation, number, path) {
					Some(message) => plan.applied.push((number, message)),
					None => plan.rejected.push((number, error)),
				}
				continue;
			},
		};
		let (edits, last_match) = (plan.edits.len(), plan.last_match);
		let planned =
			plan_operation(&haystack, index, operation, &pattern, candidates, path, noop, &mut plan);
		if let Err(error) = planned {
			plan.edits.truncate(edits);
			plan.last_match = last_match;
			plan.rejected.push((number, error));
		}
	}
	plan
}

/// A parsed Find, where it matched, and whether `candidate.tuple` holds raw
/// source byte offsets (rather than normalized offsets).
type Located = (ParsedPattern, Vec<Candidate>, bool);

/// Parse `operation`'s Find and locate it in `haystack`.
fn locate_operation(
	haystack: &Haystack<'_>,
	operation: &Operation,
	number: usize,
	path: &str,
) -> Result<Located, EditError> {
	verbatim_ellipses(haystack, operation, number, path).unwrap_or_else(|| {
		let pattern = parse_pattern(&operation.pattern_text, number)?;
		let (candidates, raw) = locate(haystack, &pattern, operation, number, path)?;
		Ok((pattern, candidates, raw))
	})
}

/// Whether every row of `side` starts with `marker` or a space (blank rows
/// aside), and if so whether any carries `marker`.
fn diff_marked(side: &str, marker: char) -> Option<bool> {
	let mut marked = false;
	for row in side.split('\n') {
		match row.chars().next() {
			None | Some(' ') => {},
			Some(first) if first == marker => marked = true,
			Some(_) => return None,
		}
	}
	Some(marked)
}

/// The unchanged rows of a diff-shaped side: those without its `marker`,
/// blank ones aside.
fn context_rows(side: &str, marker: char) -> impl Iterator<Item = &str> {
	side
		.split('\n')
		.map(str::trim_end)
		.filter(move |row| !row.is_empty() && !row.starts_with(marker))
}

/// End of the line holding the last byte of `start..end` (stopping at `end`
/// when it already sits right after a `\n`).
fn span_line_end(content: &str, start: usize, end: usize) -> usize {
	if end > start && content[..end].ends_with('\n') {
		end
	} else {
		content[end..]
			.find('\n')
			.map_or(content.len(), |at| end + at)
	}
}

/// Whether every non-empty row in `literal` aligns 1-to-1 with the non-empty
/// lines in `content` covering `span`, with matching indentation on every row
/// that starts a line. When `continues_line` is true, the first non-empty row
/// is the tail of a line split by an inline `…`.
fn literal_indented_as(
	content: &str,
	literal: &str,
	span: Range<usize>,
	continues_line: bool,
) -> bool {
	let (span_start, span_end) = (span.start, span.end);
	let slice = &content[span];
	let first = span_end - slice.trim_start().len();
	let last = span_start + slice.trim_end().len();
	if first >= last {
		return false;
	}
	let start = line_start(content, first);
	if !continues_line
		&& !content[start..first]
			.bytes()
			.all(|b| matches!(b, b' ' | b'\t'))
	{
		return false;
	}
	let end = span_line_end(content, first, last);
	let mut lines = content[start..end]
		.split('\n')
		.filter(|line| !line.trim().is_empty());
	let mut skip_first_indent = continues_line;
	for row in literal.split('\n').filter(|row| !row.trim().is_empty()) {
		let Some(line) = lines.next() else {
			return false;
		};
		if skip_first_indent {
			skip_first_indent = false;
			continue;
		}
		if indentation(line) != indentation(row) {
			return false;
		}
	}
	lines.next().is_none()
}

/// When `side`'s first visible text starts with `…`, whether that row also
/// holds visible text after `…` (an inline edge ellipsis rather than a
/// whole-line `…` row).
fn leading_gap_is_inline(side: &str) -> Option<bool> {
	let first_row = side.split('\n').find(|row| !row.trim().is_empty())?;
	let rest = first_row.trim_start().strip_prefix(GAP)?;
	Some(!rest.trim().is_empty())
}

/// Whether any row starts with spaces or tabs, then `…`, then visible text on
/// that same row. `parse_pattern` drops leading blanks before an edge `…`
/// while `strip_edge_gaps` keeps them (and an inner row-leading `…` splits a
/// line's indentation across a capture), so those blanks shift indentation.
fn has_indented_inline_gap_prefix(side: &str) -> bool {
	side.split('\n').any(|row| {
		let trimmed = row.trim_start_matches([' ', '\t']);
		trimmed.len() < row.len()
			&& trimmed.starts_with(GAP)
			&& !trimmed[GAP.len()..].trim().is_empty()
	})
}

/// Whether every non-empty row of `reading` lines up with its actual matched
/// line in `haystack`, counting marked rows too, and any `…` keeps the matched
/// lines' indentation intact. A row after an inline `…` only consumes its
/// line; a whole-line `…` stands for any lines between the literal segments
/// around it.
fn indented_as(
	haystack: &Haystack<'_>,
	reading: &Operation,
	pattern: &ParsedPattern,
	candidate: &Candidate,
	raw: bool,
	number: usize,
) -> bool {
	let OperationRewrite::Explicit { text: rewrite_text } = &reading.rewrite else {
		return false;
	};
	let content = haystack.content;
	let pattern_text = reading.pattern_text.as_str();
	let literals = pattern
		.tokens
		.iter()
		.enumerate()
		.filter_map(|(index, token)| match token {
			PatternToken::Literal { text, .. } => Some((index, text.as_str())),
			PatternToken::Gap { .. } => None,
		})
		.collect::<Vec<_>>();
	let leading_inline = !candidate.literal_gaps
		&& pattern.edge_gaps.leading
		&& leading_gap_is_inline(pattern_text) == Some(true);
	if !leading_inline
		&& !content[line_start(content, candidate.start)..candidate.start]
			.bytes()
			.all(|b| matches!(b, b' ' | b'\t'))
	{
		return false;
	}
	if !candidate.literal_gaps {
		// A single-line inner capture is re-emitted between the same literal
		// boundaries on both sides. Let the capture-specific check below compare
		// their prefixes; edge and multiline captures still need this guard.
		let inner_captures_are_single_line = !pattern.edge_gaps.leading
			&& !pattern.edge_gaps.trailing
			&& !candidate.captures.is_empty()
			&& candidate
				.captures
				.iter()
				.all(|capture| !capture.contains('\n'));
		if !inner_captures_are_single_line && has_indented_inline_gap_prefix(pattern_text) {
			return false;
		}
		if !inner_captures_are_single_line
			&& (pattern.edge_gaps.leading || !candidate.captures.is_empty())
			&& rewrite_text.contains(GAP)
			&& has_indented_inline_gap_prefix(rewrite_text)
		{
			return false;
		}
		if pattern.edge_gaps.leading {
			let rep_leading = leading_gap_is_inline(rewrite_text);
			if leading_inline {
				if !pattern_text.starts_with(GAP)
					|| (rep_leading.is_some()
						&& (!rewrite_text.starts_with(GAP) || rep_leading != Some(true)))
				{
					return false;
				}
			} else if rep_leading == Some(true) {
				return false;
			}
			let rendered = if rewrite_text.contains(GAP) {
				let Ok(rendered) =
					render_rewrite(rewrite_text, &candidate.captures, pattern.edge_gaps, number)
				else {
					return false;
				};
				Cow::Owned(rendered)
			} else {
				Cow::Borrowed(rewrite_text.as_str())
			};
			let slice = &content[candidate.start..candidate.end];
			let first = candidate.end - slice.trim_start().len();
			if first >= candidate.end {
				return false;
			}
			if leading_inline {
				let line = line_start(content, first);
				if content[line..first]
					.bytes()
					.all(|b| matches!(b, b' ' | b'\t'))
					&& ((candidate.start > line && !rewrite_text.starts_with(GAP))
						|| rendered.is_empty()
						|| rendered.starts_with(['\n', '\r'])
						|| &content[candidate.start..first] != indentation(&rendered))
				{
					return false;
				}
			} else if content[candidate.start..first].contains('\n')
				&& !rendered.starts_with(['\n', '\r'])
			{
				return false;
			}
		}
	}
	if candidate.literal_gaps || literals.len() == 1 {
		let text = if candidate.literal_gaps {
			pattern_text
		} else {
			literals[0].1
		};
		return literal_indented_as(content, text, candidate.start..candidate.end, leading_inline);
	}
	if candidate.tuple.len() != literals.len() || candidate.captures.len() + 1 != literals.len() {
		return false;
	}
	let normalized = haystack.normalized();
	let starts = candidate
		.tuple
		.iter()
		.map(|&offset| {
			if raw {
				offset
			} else {
				source_start(normalized, offset, content.len())
			}
		})
		.collect::<Vec<_>>();
	for (pos, &(token_index, literal)) in literals.iter().enumerate() {
		let start = starts[pos];
		let end = if pos + 1 < literals.len() {
			starts[pos + 1] - candidate.captures[pos].len()
		} else {
			candidate.end
		};
		if start > end || end > content.len() {
			return false;
		}
		let continues_line = if token_index == 0 {
			leading_inline
		} else {
			literal
				.split('\n')
				.next()
				.is_some_and(|head| !head.trim().is_empty())
		};
		if pos > 0
			&& continues_line
			&& literals[pos - 1]
				.1
				.rsplit_once('\n')
				.is_some_and(|(_, tail)| tail.trim().is_empty())
			&& candidate.captures[pos - 1].contains('\n')
		{
			return false;
		}
		if !literal_indented_as(content, literal, start..end, continues_line) {
			return false;
		}
	}
	candidate.literal_gaps
		|| inner_captures_indented_as(
			content,
			rewrite_text,
			pattern.edge_gaps,
			&literals,
			&starts,
			candidate,
			raw,
		)
}

/// Whether every inner `…` capture re-emitted in `rewrite_text` keeps the
/// indentation of the line it starts on.
fn inner_captures_indented_as(
	content: &str,
	rewrite_text: &str,
	edges: EdgeGaps,
	literals: &[(usize, &str)],
	starts: &[usize],
	candidate: &Candidate,
	raw: bool,
) -> bool {
	if !rewrite_text.contains(GAP) {
		return true;
	}
	let stripped = strip_edge_gaps(rewrite_text, edges, candidate.captures.len());
	let rewrite = stripped.as_ref();
	let mut marker = 0;
	let mut index = 0;
	while index < rewrite.len() && marker < candidate.captures.len() {
		if !rewrite[index..].starts_with(GAP) {
			let ch = rewrite[index..].chars().next().expect("non-empty suffix");
			index += ch.len_utf8();
			continue;
		}
		let rep_line_start = rewrite[..index].rfind('\n').map_or(0, |at| at + 1);
		let rep_line_end = rewrite[index + GAP.len()..]
			.find('\n')
			.map_or(rewrite.len(), |at| index + GAP.len() + at);
		let rep_before = &rewrite[rep_line_start..index];
		let rep_after = &rewrite[index + GAP.len()..rep_line_end];
		let open_ended =
			rewrite[rep_line_start..rep_line_end].trim() == GAP || rep_after.trim().is_empty();
		let capture = candidate.captures[marker].as_str();
		if !capture.contains('\n') || open_ended {
			if let Some((_, find_indent)) = literals[marker].1.rsplit_once('\n')
				&& find_indent.bytes().all(|b| matches!(b, b' ' | b'\t'))
			{
				if rep_before != find_indent {
					return false;
				}
				let continues_line = literals[marker + 1]
					.1
					.split('\n')
					.next()
					.is_some_and(|head| !head.trim().is_empty());
				if continues_line {
					if rep_after.trim().is_empty() {
						return false;
					}
					let start = starts[marker + 1];
					let end = if marker + 2 < literals.len() {
						starts[marker + 2] - candidate.captures[marker + 1].len()
					} else {
						candidate.end
					};
					let slice = &content[start..end];
					let first = end - slice.trim_start().len();
					let line = line_start(content, first);
					if content[line..first]
						.bytes()
						.all(|b| matches!(b, b' ' | b'\t'))
						&& &content[start..first] != indentation(rep_after)
					{
						return false;
					}
				} else if !raw {
					return false;
				}
			}
			marker += 1;
		}
		index += GAP.len();
	}
	true
}

/// Locate `operation` without its unified-diff row prefixes, when it is shaped
/// like a diff hunk: every Find row starts with `-` or a space, every
/// replacement row with `+` or a space (blank rows aside), and some row carries
/// a `-` or `+`. A replacement row starting with `-` (a Markdown list) never
/// qualifies.
///
/// A space in column zero is a prefix in a unified diff, but indentation when
/// only the changed rows are marked. The unified reading needs every unchanged
/// replacement row to be one of the Find's; the other strips the `-`/`+` rows
/// alone. Either is taken only if the file indents the Find's rows as that
/// reading has them, except by a deletion, which writes nothing.
///
/// `None` leaves the operation as written.
///
/// # Errors
/// The file holds the hunk, but indented as neither reading has it.
fn locate_diff_hunk(
	haystack: &Haystack<'_>,
	operation: &Operation,
	number: usize,
	path: &str,
) -> Option<Result<(Operation, Located), EditError>> {
	let OperationRewrite::Explicit { text } = &operation.rewrite else {
		return None;
	};
	let find = operation.pattern_text.as_str();
	let find_marked = diff_marked(find, '-')?;
	let rewrite_marked = !operation.delete && diff_marked(text, '+')?;
	if !find_marked && !rewrite_marked {
		return None;
	}
	let context = context_rows(find, '-').collect::<Vec<_>>();
	// Which readings to try, as whether each strips the space-prefixed rows.
	let readings: &[bool] = if !context_rows(text, '+').all(|row| context.contains(&row)) {
		&[false]
	} else if context.is_empty() {
		// Only marked rows: both readings are the same.
		&[true]
	} else {
		&[true, false]
	};
	let mut misindented = None;
	for &unified in readings {
		let strip = |side: &str, marker: char| {
			side
				.split('\n')
				.map(|row| {
					row.strip_prefix(marker).unwrap_or_else(|| {
						if unified {
							row.get(1..).unwrap_or_default()
						} else {
							row
						}
					})
				})
				.collect::<Vec<_>>()
				.join("\n")
		};
		let pattern_text = strip(find, '-');
		if pattern_text.trim().is_empty() {
			return None;
		}
		let reading = Operation {
			pattern_text,
			rewrite: OperationRewrite::Explicit { text: strip(text, '+') },
			all: operation.all,
			delete: operation.delete,
		};
		let Ok(found) = locate_operation(haystack, &reading, number, path) else {
			continue;
		};
		if operation.delete
			|| found
				.1
				.iter()
				.all(|candidate| indented_as(haystack, &reading, &found.0, candidate, found.2, number))
		{
			return Some(Ok((reading, found)));
		}
		misindented.get_or_insert(found.1[0].start);
	}
	misindented.map(|at| {
		let mut message = format!(
			"Operation {number} reads as a diff hunk, but its rows do not line up with the \
			 indentation in {path}. Nothing changed for it; resend it without `-`/`+` prefixes, \
			 copying the current lines exactly."
		);
		if !haystack.quick {
			message.push_str("\nCurrent file content near the match (no re-read needed):\n");
			message.push_str(&numbered_preview(haystack.content, at));
		}
		Err(EditError::matched(message))
	})
}

/// A Find whose `…` the file holds verbatim (prose ellipses, a CJK `……`)
/// quotes them: it matches literally, and `@@:rep` ellipses stay literal.
/// `None` when the Find has no `…`, has a whole-line `…` row (always an
/// omission), or its text is not in the file as typed.
fn verbatim_ellipses(
	haystack: &Haystack<'_>,
	operation: &Operation,
	operation_number: usize,
	path: &str,
) -> Option<Result<Located, EditError>> {
	let old = operation.pattern_text.as_str();
	if !old.contains(GAP)
		|| old
			.lines()
			.any(|line| line.contains(GAP) && line.trim().trim_start_matches(GAP).is_empty())
	{
		return None;
	}
	let occurrences = exact_occurrences(haystack.content, old);
	if occurrences.is_empty() {
		return None;
	}
	let pattern = literal_pattern(old);
	let candidates = occurrences
		.into_iter()
		.map(|occurrence| Candidate {
			start:        occurrence.start,
			end:          occurrence.end,
			captures:     Vec::new(),
			tuple:        vec![occurrence.start],
			literal_gaps: true,
			fuzzy:        false,
		})
		.collect();
	Some(
		resolve_candidates(haystack, &pattern, operation, operation_number, path, candidates)
			.map(|candidates| (pattern, candidates, true)),
	)
}

/// Plan the edits of the located operation at `index` into `plan`.
///
/// # Errors
/// The operation fails to render or leaves `content` unchanged; `plan` may
/// then hold part of its edits, which the caller drops.
fn plan_operation(
	haystack: &Haystack<'_>,
	index: usize,
	operation: &Operation,
	pattern: &ParsedPattern,
	mut candidates: Vec<Candidate>,
	path: &str,
	noop: &NoopTally<'_>,
	plan: &mut Plan,
) -> Result<(), EditError> {
	let content = haystack.content;
	let number = index + 1;
	if operation.all {
		candidates.sort_by_key(|candidate| std::cmp::Reverse(candidate.start));
	}
	match &operation.rewrite {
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
				plan.last_match = candidate.start;
			}
		},
		OperationRewrite::Explicit { text } => {
			let mut changes = 0;
			let mut deleted_lines = 0;
			// Lines a deletion cut inside, keeping the rest of them.
			let mut trimmed_lines = Vec::new();
			// Lines a replacement rewrote only part of.
			let mut partial_lines = Vec::new();
			// A rewrite restating its Find asks for no change: a lenient match
			// must not be rewritten to the Find's spelling.
			let restates = !operation.delete && *text == operation.pattern_text;
			for candidate in &candidates {
				let replacement = if !candidate.literal_gaps && text.contains(GAP) {
					render_rewrite(text, &candidate.captures, pattern.edge_gaps, number)?
				} else {
					text.clone()
				};
				let (start, end) = if operation.delete {
					full_line_deletion(content, candidate.start, candidate.end)
				} else {
					let mut start = candidate.start;
					// If the old side starts at the first visible character, an
					// indented new side states the line's indentation rather than
					// appending to it.
					let leading_inline_gap = !candidate.literal_gaps
						&& pattern.edge_gaps.leading
						&& leading_gap_is_inline(&operation.pattern_text) == Some(true);
					if replacement.starts_with([' ', '\t']) && !leading_inline_gap {
						let line = content[..start].rfind('\n').map_or(0, |at| at + 1);
						let anchor = if !candidate.literal_gaps && pattern.edge_gaps.leading {
							match pattern.tokens.first() {
								Some(PatternToken::Literal { text, .. }) => text.as_str(),
								_ => operation.pattern_text.as_str(),
							}
						} else {
							operation.pattern_text.as_str()
						};
						if content[line..start]
							.bytes()
							.all(|b| matches!(b, b' ' | b'\t'))
							&& (!anchor.starts_with([' ', '\t'])
								|| !content[start..candidate.end].starts_with([' ', '\t']))
						{
							start = line;
						}
					}
					(start, candidate.end)
				};
				plan.last_match = candidate.start;
				if restates || content[start..end] == replacement {
					continue;
				}
				plan
					.edits
					.push(PlannedEdit { start, end, replacement, operation_number: number });
				changes += 1;
				if !operation.delete
					&& !operation.all
					&& noop.pass == ApplyPass::Stage
					&& !covers_whole_lines(content, candidate.start, candidate.end)
				{
					partial_lines.push(line_number_at(content, candidate.start).to_string());
				}
				if operation.delete && noop.pass == ApplyPass::Stage {
					let whole = (start == 0 || content.as_bytes()[start - 1] == b'\n')
						&& (end == content.len() || content.as_bytes()[end - 1] == b'\n');
					if whole {
						deleted_lines += content[candidate.start..candidate.end].split('\n').count();
					} else {
						trimmed_lines.push(line_number_at(content, start).to_string());
					}
				}
			}
			if deleted_lines > 0 {
				plan.notes.push((
					number,
					format!("Note: operation {number} deleted {deleted_lines} line(s)."),
				));
			}
			if !trimmed_lines.is_empty() {
				plan.notes.push((
					number,
					format!(
						"Note: operation {number} matched only part of line {}, so it deleted that text \
						 and kept the rest of the line.",
						trimmed_lines.join(", ")
					),
				));
			}
			if changes == 0 {
				return Err(no_op_error(
					path,
					noop,
					Some(number),
					Some((content, candidates[0].start)),
					operation.all.then_some(candidates.len()),
					None,
				));
			}
			if !partial_lines.is_empty() {
				plan.notes.push((
					number,
					format!(
						"Note: operation {number} replaced only part of line {}; the rest of that line \
						 is unchanged.",
						partial_lines.join(", ")
					),
				));
			}
		},
	}
	if noop.pass == ApplyPass::Stage
		&& let Some(candidate) = candidates.iter().find(|candidate| candidate.fuzzy)
	{
		plan.notes.push((
			number,
			format!(
				"Note: operation {number} matched line {} only approximately; the file read {}, not \
				 the Find's text.",
				line_number_at(content, candidate.start),
				display_fragment(&content[candidate.start..candidate.end])
			),
		));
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
	// An operation with several edits (every match) is not one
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
	let operations = parse_section(input, context.path, context.pass.streaming())?;
	let noop = NoopTally::new(context.store, context.canonical, payload_hash(input), context.pass);
	let overlap_note = |later: usize, earlier: usize| {
		format!(
			"Note: operation {later} overlaps operation {earlier}, so it was located in the file as \
			 operation {earlier} left it."
		)
	};
	let with_overlap_note = |number: usize, error: EditError, earlier: Option<usize>| match earlier {
		Some(earlier) => {
			remessage(error, |message| format!("{}\n{message}", overlap_note(number, earlier)))
		},
		None => error,
	};
	let mut text = content.to_owned();
	let mut notes = Vec::new();
	let mut rejected = BTreeMap::new();
	// Operations the file already shows applied: notes beside other edits,
	// the failure when nothing else changes.
	let mut already = BTreeMap::new();
	let mut last_match = None;
	let mut pending = (0..operations.len()).collect::<Vec<_>>();
	// Operation number withheld from the previous pass → the earlier
	// operation it overlapped.
	let mut overlapped = BTreeMap::<usize, usize>::new();
	// Spans of `text` the passes so far wrote, which withheld operations
	// must not match.
	let mut written = Vec::<Range<usize>>::new();
	while !pending.is_empty() {
		let mut plan = plan_operations(&text, &operations, &pending, context.path, &noop, &written);
		for (number, error) in plan.rejected.drain(..) {
			rejected.insert(number, (error, overlapped.get(&number).copied()));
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
		let growth =
			|edit: &PlannedEdit| edit.replacement.len() as isize - (edit.end - edit.start) as isize;
		let shift = |at: usize| {
			let delta: isize = merged
				.iter()
				.filter(|edit| edit.end <= at)
				.map(|edit| growth(edit))
				.sum();
			at.saturating_add_signed(delta)
		};
		let mut moved = written
			.iter()
			.map(|range| shift(range.start)..shift(range.end))
			.collect::<Vec<_>>();
		let mut delta = 0isize;
		for edit in &merged {
			let start = edit.start.saturating_add_signed(delta);
			moved.push(start..start + edit.replacement.len());
			delta += growth(edit);
		}
		written = moved;
		for edit in merged.iter().rev() {
			text.replace_range(edit.start..edit.end, &edit.replacement);
		}
		let applied =
			|number: &usize| !deferred.contains_key(number) && !rejected.contains_key(number);
		notes.extend(plan.notes.into_iter().filter(|(number, _)| applied(number)));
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
			rejected.insert(number, (EditError::rejected(Rejection::NoChange, message), None));
		}
		let error = join_failures(
			rejected
				.into_iter()
				.map(|(number, (error, earlier))| with_overlap_note(number, error, earlier)),
		)
		.unwrap_or_else(|| {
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
	let rejected = join_failures(rejected.into_iter().map(|(number, (error, earlier))| {
		let error = plan_operations(&text, &operations, &[number - 1], context.path, &noop, &[])
			.rejected
			.pop()
			.map_or(error, |(_, error)| error);
		with_overlap_note(number, error, earlier)
	}));
	context.store.reset_noop(context.canonical);
	context
		.notes
		.extend(notes.into_iter().map(|(_, note)| note));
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
