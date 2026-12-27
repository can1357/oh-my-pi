//! `patch` mode: JSON `edits[]` of `{op, rename?, diff?}` hunks against one
//! path. Port of `packages/coding-agent/src/edit/modes/patch.ts`.

use std::{cell::OnceCell, collections::HashSet, fmt::Write, sync::Arc};

use crate::{
	diff_string::{
		BlockContextSource, DiffHunk, LineDiff, generate_diff_string, normalize_create_content,
		parse_apply_patch_hunks, parse_diff_hunks,
	},
	engine::{
		EditMode, FileOp, FileOpIntent, HeaderKind, Inspection, ModeEngine, NamedTarget, PreviewFile,
		Resolved, StagedFile, resolve_each,
	},
	error::{EditError, Rejection},
	files::{FileRead, FileSource, persist_new},
	fuzzy::{
		ContextLineResult, ContextMatchStrategy, FALLBACK_THRESHOLD, FindMatchOptions,
		SequenceMatchStrategy, SequenceSearchResult, find_closest_sequence_match, find_context_line,
		find_match, seek_sequence,
	},
	store::EditStore,
	stream_json::{ArgSnapshot, EditEntry},
	text::{
		adjust_indentation, convert_leading_tabs_to_spaces, count_leading_whitespace,
		get_leading_whitespace, js_trim, js_trim_end, normalize_for_fuzzy, normalize_to_lf,
		normalize_unicode,
	},
};

const AMBIGUITY_HINT_WINDOW: usize = 200;
const MATCH_PREVIEW_CONTEXT: usize = 2;
const MATCH_PREVIEW_MAX_LEN: usize = 80;

/// Patch operation selected by an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operation {
	/// Create a complete file from `diff`.
	Create,
	/// Delete an existing file.
	Delete,
	/// Apply unified hunks to an existing file.
	Update,
}

impl Operation {
	fn parse(value: Option<&str>) -> Result<Self, EditError> {
		match value.unwrap_or("update") {
			"create" => Ok(Self::Create),
			"delete" => Ok(Self::Delete),
			"update" => Ok(Self::Update),
			other => Err(EditError::apply(format!("Invalid patch operation: {other}"))),
		}
	}
}

/// One normalized single-file patch request.
pub struct PatchInput<'a> {
	/// Authored source path.
	pub path:        &'a str,
	/// Requested file operation.
	pub op:          Operation,
	/// Optional update destination.
	pub rename:      Option<&'a str>,
	/// Full create content or update hunks.
	pub diff:        Option<&'a str>,
	/// Codex `apply_patch` placement: complete old/context lines must match
	/// exactly or after whitespace/Unicode normalization. Repeated lines bind
	/// to the first match at or after the previous hunk.
	pub first_match: bool,
}

/// JSON patch mode engine.
pub struct PatchEngine {
	/// Whether inexact hunk placement is allowed.
	pub allow_fuzzy:     bool,
	/// Minimum confidence for character-level fallback matching.
	pub fuzzy_threshold: f64,
	/// See [`PatchInput::first_match`].
	pub first_match:     bool,
}

#[derive(Debug, Clone)]
struct Replacement {
	start_index: usize,
	old_len:     usize,
	new_lines:   Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HunkVariantKind {
	TrimCommon,
	DedupeShared,
	CollapseRepeated,
	SingleLine,
}

#[derive(Debug, Clone)]
struct HunkVariant {
	old_lines:    Vec<String>,
	new_lines:    Vec<String>,
	/// [`DiffHunk::context_rows`]; none once repeated rows were collapsed, as
	/// the one left may stand for a changed row.
	context_rows: Vec<(usize, usize)>,
	kind:         HunkVariantKind,
}

fn is_blank_line(line: &str) -> bool {
	js_trim(line).is_empty()
}

fn equal_trimmed(left: &[String], right: &[String]) -> bool {
	left.len() == right.len()
		&& left
			.iter()
			.zip(right)
			.all(|(a, b)| js_trim(a) == js_trim(b))
}

fn indent_char(lines: &[String]) -> char {
	lines
		.iter()
		.find_map(|line| get_leading_whitespace(line).chars().next())
		.unwrap_or(' ')
}

fn apply_indent_delta(lines: &[String], delta: isize, indent: char) -> Vec<String> {
	lines
		.iter()
		.map(|line| {
			if is_blank_line(line) {
				return line.clone();
			}
			if delta > 0 {
				return format!("{}{}", indent.to_string().repeat(delta as usize), line);
			}
			let remove = (-delta) as usize;
			let remove = remove.min(count_leading_whitespace(line));
			line[remove..].to_owned()
		})
		.collect()
}

/// `new_lines` in the matched file lines' indentation. The rows the patch
/// leaves unchanged ([`DiffHunk::context_rows`]) keep the file's own text,
/// however loosely they matched.
fn adjust_lines_indentation(
	pattern: &[String],
	actual: &[String],
	new_lines: &[String],
	context_rows: &[(usize, usize)],
) -> Vec<String> {
	if pattern.is_empty() || actual.is_empty() || new_lines.is_empty() || pattern == actual {
		return new_lines.to_vec();
	}
	let mut adjusted = adapt_indentation(pattern, actual, new_lines);
	for &(old, new) in context_rows {
		// The JSON matcher can leave the end of the hunk unmatched.
		if let (Some(matched), Some(line)) = (actual.get(old), adjusted.get_mut(new)) {
			line.clone_from(matched);
		}
	}
	adjusted
}

fn adapt_indentation(pattern: &[String], actual: &[String], new_lines: &[String]) -> Vec<String> {
	if equal_trimmed(pattern, new_lines) {
		return new_lines.to_vec();
	}

	let pattern_tab_only = pattern
		.iter()
		.filter(|line| !is_blank_line(line))
		.all(|line| !get_leading_whitespace(line).contains(' '));
	let actual_space_only = actual
		.iter()
		.filter(|line| !is_blank_line(line))
		.all(|line| !get_leading_whitespace(line).contains('\t'));
	let pattern_space_only = pattern
		.iter()
		.filter(|line| !is_blank_line(line))
		.all(|line| !get_leading_whitespace(line).contains('\t'));
	let actual_tab_only = actual
		.iter()
		.filter(|line| !is_blank_line(line))
		.all(|line| !get_leading_whitespace(line).contains(' '));
	let pattern_mixed = pattern.iter().any(|line| {
		let ws = get_leading_whitespace(line);
		ws.contains(' ') && ws.contains('\t')
	});
	let actual_mixed = actual.iter().any(|line| {
		let ws = get_leading_whitespace(line);
		ws.contains(' ') && ws.contains('\t')
	});
	if !pattern_mixed && !actual_mixed && pattern_tab_only && actual_space_only {
		let mut ratio = None;
		let mut consistent = true;
		for (old, found) in pattern.iter().zip(actual) {
			if is_blank_line(old) || is_blank_line(found) {
				continue;
			}
			let old_indent = count_leading_whitespace(old);
			let found_indent = count_leading_whitespace(found);
			if old_indent == 0 {
				continue;
			}
			if !found_indent.is_multiple_of(old_indent) {
				consistent = false;
				break;
			}
			let next = found_indent / old_indent;
			if ratio.is_some_and(|value| value != next) {
				consistent = false;
				break;
			}
			ratio = Some(next);
		}
		if consistent && ratio.is_some_and(|value| value > 0) {
			let ratio = ratio.unwrap();
			let valid = pattern.iter().zip(actual).all(|(old, found)| {
				is_blank_line(old)
					|| is_blank_line(found)
					|| get_leading_whitespace(old).is_empty()
					|| count_leading_whitespace(found) == count_leading_whitespace(old) * ratio
			});
			if valid {
				return convert_leading_tabs_to_spaces(&new_lines.join("\n"), ratio)
					.split('\n')
					.map(str::to_owned)
					.collect();
			}
		}
	}

	if !pattern_mixed && !actual_mixed && pattern_space_only && actual_tab_only {
		let mut samples = std::collections::BTreeMap::<usize, usize>::new();
		let mut consistent = true;
		for (old, found) in pattern.iter().zip(actual) {
			if is_blank_line(old) || is_blank_line(found) {
				continue;
			}
			let spaces = count_leading_whitespace(old);
			let tabs = count_leading_whitespace(found);
			if tabs == 0 {
				continue;
			}
			if samples
				.insert(tabs, spaces)
				.is_some_and(|prior| prior != spaces)
			{
				consistent = false;
				break;
			}
		}
		if consistent && !samples.is_empty() {
			let (width, offset) = if samples.len() == 1 {
				let (&tabs, &spaces) = samples.first_key_value().unwrap();
				(
					spaces
						.checked_div(tabs)
						.filter(|_| spaces.is_multiple_of(tabs)),
					0_isize,
				)
			} else {
				let mut values = samples.iter();
				let (&tabs_a, &spaces_a) = values.next().unwrap();
				let (&tabs_b, &spaces_b) = values.next().unwrap();
				let tabs_delta = tabs_b as isize - tabs_a as isize;
				let spaces_delta = spaces_b as isize - spaces_a as isize;
				if tabs_delta != 0 && spaces_delta > 0 && spaces_delta % tabs_delta == 0 {
					let width = spaces_delta / tabs_delta;
					let offset = spaces_a as isize - tabs_a as isize * width;
					let valid = width > 0
						&& samples
							.iter()
							.all(|(&tabs, &spaces)| tabs as isize * width + offset == spaces as isize);
					(valid.then_some(width as usize), offset)
				} else {
					(None, 0)
				}
			};
			if let Some(width) = width.filter(|width| *width > 0) {
				return new_lines
					.iter()
					.map(|line| {
						if is_blank_line(line) {
							return line.clone();
						}
						let spaces = count_leading_whitespace(line);
						if spaces == 0 {
							return line.clone();
						}
						let adjusted = spaces as isize - offset;
						if adjusted < 0 {
							return line.clone();
						}
						let tabs = adjusted as usize / width;
						let remainder = adjusted as usize - tabs * width;
						format!("{}{}{}", "\t".repeat(tabs), " ".repeat(remainder), &line[spaces..])
					})
					.collect();
			}
		}
	}

	let mut deltas = pattern
		.iter()
		.zip(actual)
		.filter(|(a, b)| !is_blank_line(a) && !is_blank_line(b))
		.map(|(a, b)| count_leading_whitespace(b) as isize - count_leading_whitespace(a) as isize);
	let delta = deltas
		.next()
		.filter(|first| deltas.all(|value| value == *first));
	let pattern_min = pattern
		.iter()
		.filter(|line| !is_blank_line(line))
		.map(|line| count_leading_whitespace(line))
		.min()
		.unwrap_or(0);
	let mut by_content = std::collections::HashMap::<String, Vec<&String>>::new();
	for line in actual.iter().filter(|line| !is_blank_line(line)) {
		by_content
			.entry(js_trim(line).to_owned())
			.or_default()
			.push(line);
	}
	let mut used = std::collections::HashMap::<String, usize>::new();
	let indent = indent_char(actual);
	new_lines
		.iter()
		.enumerate()
		.map(|(line_index, line)| {
			if is_blank_line(line) {
				return line.clone();
			}
			let trimmed = js_trim(line).to_owned();
			if let Some(matches) = by_content.get(&trimmed) {
				if matches.len() == 1 {
					return (*matches[0]).clone();
				}
				if matches.iter().any(|candidate| candidate.as_str() == line) {
					return line.clone();
				}
				let index = used.entry(trimmed).or_default();
				if let Some(found) = matches.get(*index) {
					*index += 1;
					return (**found).clone();
				}
			}
			if pattern.len() == new_lines.len()
				&& let (Some(pattern_line), Some(actual_line)) =
					(pattern.get(line_index), actual.get(line_index))
				&& !is_blank_line(pattern_line)
				&& !is_blank_line(actual_line)
			{
				let local_delta = count_leading_whitespace(actual_line) as isize
					- count_leading_whitespace(pattern_line) as isize;
				if local_delta != 0
					&& count_leading_whitespace(line) == count_leading_whitespace(pattern_line)
				{
					return apply_indent_delta(std::slice::from_ref(line), local_delta, indent)
						.remove(0);
				}
			}
			if let Some(delta) = delta.filter(|value| *value != 0)
				&& count_leading_whitespace(line) == pattern_min
			{
				return apply_indent_delta(std::slice::from_ref(line), delta, indent).remove(0);
			}
			line.clone()
		})
		.collect()
}

#[allow(clippy::suspicious_operation_groupings, reason = "paired index bounds are intentional")]
fn trim_common_context(hunk: &DiffHunk) -> Option<HunkVariant> {
	let (old, new) = (&hunk.old_lines, &hunk.new_lines);
	let mut start = 0;
	let mut old_end = old.len();
	let mut new_end = new.len();
	while start < old_end && start < new_end && old[start] == new[start] {
		start += 1;
	}
	while old_end > start && new_end > start && old[old_end - 1] == new[new_end - 1] {
		old_end -= 1;
		new_end -= 1;
	}
	if start == 0 && old_end == old.len() && new_end == new.len() {
		return None;
	}
	let old_lines = old[start..old_end].to_vec();
	let new_lines = new[start..new_end].to_vec();
	let context_rows = hunk
		.context_rows
		.iter()
		.filter(|(old, new)| (start..old_end).contains(old) && (start..new_end).contains(new))
		.map(|(old, new)| (old - start, new - start))
		.collect();
	(!old_lines.is_empty() || !new_lines.is_empty()).then_some(HunkVariant {
		old_lines,
		new_lines,
		context_rows,
		kind: HunkVariantKind::TrimCommon,
	})
}

fn collapse_consecutive_shared(old: &[String], new: &[String]) -> Option<HunkVariant> {
	let new_set = new.iter().collect::<HashSet<_>>();
	let shared = old
		.iter()
		.filter(|line| new_set.contains(*line))
		.collect::<HashSet<_>>();
	let collapse = |lines: &[String]| {
		lines
			.chunk_by(|line, next| next == line && shared.contains(line))
			.map(|run| run[0].clone())
			.collect::<Vec<_>>()
	};
	let old_lines = collapse(old);
	let new_lines = collapse(new);
	(old_lines.len() != old.len() || new_lines.len() != new.len()).then_some(HunkVariant {
		old_lines,
		new_lines,
		context_rows: Vec::new(),
		kind: HunkVariantKind::DedupeShared,
	})
}

fn collapse_repeated_blocks(old: &[String], new: &[String]) -> Option<HunkVariant> {
	let new_set = new.iter().collect::<HashSet<_>>();
	let shared = old
		.iter()
		.filter(|line| new_set.contains(*line))
		.collect::<HashSet<_>>();
	let collapse = |lines: &[String]| {
		let mut output = lines.to_vec();
		let mut changed = false;
		let mut index = 0;
		while index < output.len() {
			let mut collapsed = false;
			if shared.contains(&output[index]) {
				for size in (2..=(output.len() - index) / 2).rev() {
					if (0..size).all(|offset| {
						output[index + offset] == output[index + size + offset]
							&& shared.contains(&output[index + offset])
					}) {
						output.drain(index + size..index + size * 2);
						changed = true;
						collapsed = true;
						break;
					}
				}
			}
			if !collapsed {
				index += 1;
			}
		}
		(changed, output)
	};
	let (old_changed, old_lines) = collapse(old);
	let (new_changed, new_lines) = collapse(new);
	(old_changed || new_changed).then_some(HunkVariant {
		old_lines,
		new_lines,
		context_rows: Vec::new(),
		kind: HunkVariantKind::CollapseRepeated,
	})
}

fn reduce_single_line(old: &[String], new: &[String]) -> Option<HunkVariant> {
	if old.is_empty() || old.len() != new.len() {
		return None;
	}
	let changed = old
		.iter()
		.zip(new)
		.enumerate()
		.filter(|(_, (a, b))| a != b)
		.map(|(i, _)| i)
		.collect::<Vec<_>>();
	(changed.len() == 1).then(|| HunkVariant {
		old_lines:    vec![old[changed[0]].clone()],
		new_lines:    vec![new[changed[0]].clone()],
		context_rows: Vec::new(),
		kind:         HunkVariantKind::SingleLine,
	})
}

fn fallback_variants(hunk: &DiffHunk, aggressive: bool) -> Vec<HunkVariant> {
	let mut variants = Vec::new();
	let trimmed = trim_common_context(hunk);
	if let Some(value) = &trimmed {
		variants.push(value.clone());
	}
	let base_old = trimmed
		.as_ref()
		.map_or(hunk.old_lines.as_slice(), |value| value.old_lines.as_slice());
	let base_new = trimmed
		.as_ref()
		.map_or(hunk.new_lines.as_slice(), |value| value.new_lines.as_slice());
	let deduped = collapse_consecutive_shared(base_old, base_new);
	if let Some(value) = &deduped {
		variants.push(value.clone());
	}
	let collapse_old = deduped
		.as_ref()
		.map_or(base_old, |value| value.old_lines.as_slice());
	let collapse_new = deduped
		.as_ref()
		.map_or(base_new, |value| value.new_lines.as_slice());
	if let Some(value) = collapse_repeated_blocks(collapse_old, collapse_new) {
		variants.push(value);
	}
	if let Some(value) = reduce_single_line(base_old, base_new) {
		variants.push(value);
	}
	let mut seen = HashSet::new();
	variants.retain(|variant| {
		(aggressive
			|| !matches!(
				variant.kind,
				HunkVariantKind::CollapseRepeated | HunkVariantKind::SingleLine
			))
			&& seen.insert(format!(
				"{}||{}",
				variant.old_lines.join("\n"),
				variant.new_lines.join("\n")
			))
	});
	variants
}

const fn sequence_strategy_label(strategy: SequenceMatchStrategy) -> &'static str {
	match strategy {
		SequenceMatchStrategy::Exact => "exact",
		SequenceMatchStrategy::TrimTrailing => "trim-trailing",
		SequenceMatchStrategy::Trim => "trim",
		SequenceMatchStrategy::CommentPrefix => "comment-prefix",
		SequenceMatchStrategy::Unicode => "unicode",
		SequenceMatchStrategy::Prefix => "prefix",
		SequenceMatchStrategy::Substring => "substring",
		SequenceMatchStrategy::Fuzzy => "fuzzy",
		SequenceMatchStrategy::FuzzyDominant => "fuzzy-dominant",
		SequenceMatchStrategy::Character => "character",
	}
}

const fn context_strategy_label(strategy: ContextMatchStrategy) -> &'static str {
	match strategy {
		ContextMatchStrategy::Exact => "exact",
		ContextMatchStrategy::Trim => "trim",
		ContextMatchStrategy::Unicode => "unicode",
		ContextMatchStrategy::Prefix => "prefix",
		ContextMatchStrategy::Substring => "substring",
		ContextMatchStrategy::Fuzzy => "fuzzy",
	}
}

fn sequence_preview(lines: &[&str], index: usize) -> String {
	let start = index.saturating_sub(MATCH_PREVIEW_CONTEXT);
	let end = lines.len().min(index + MATCH_PREVIEW_CONTEXT + 1);
	lines[start..end]
		.iter()
		.enumerate()
		.map(|(offset, line)| {
			let truncated = if line.chars().count() > MATCH_PREVIEW_MAX_LEN {
				format!(
					"{}…",
					line
						.chars()
						.take(MATCH_PREVIEW_MAX_LEN - 1)
						.collect::<String>()
				)
			} else {
				(*line).to_owned()
			};
			format!("  {} | {truncated}", start + offset + 1)
		})
		.collect::<Vec<_>>()
		.join("\n")
}

fn sequence_previews(
	lines: &[&str],
	indices: Option<&[usize]>,
	count: Option<usize>,
) -> Option<String> {
	let indices = indices.filter(|value| !value.is_empty())?;
	let mut output = indices
		.iter()
		.map(|index| sequence_preview(lines, *index))
		.collect::<Vec<_>>()
		.join("\n\n");
	if let Some(count) = count
		&& count > indices.len()
	{
		let _ = write!(output, " (showing first {} of {})", indices.len(), count);
	}
	Some(output)
}

fn find_sequence_with_hint(
	lines: &[&str],
	pattern: &[&str],
	current: usize,
	hint: Option<usize>,
	eof: bool,
	allow_fuzzy: bool,
) -> SequenceSearchResult {
	let primary = seek_sequence(lines, pattern, current, eof, allow_fuzzy);
	if primary.match_count.is_some_and(|count| count > 1)
		&& hint.is_some_and(|value| value != current)
	{
		let hinted = seek_sequence(lines, pattern, hint.unwrap(), eof, allow_fuzzy);
		if hinted.index.is_some() || hinted.match_count.is_some_and(|count| count > 1) {
			return hinted;
		}
	}
	if primary.index.is_some() || primary.match_count.is_some_and(|count| count > 1) {
		return primary;
	}
	if let Some(hint) = hint.filter(|value| *value != current) {
		let hinted = seek_sequence(lines, pattern, hint, eof, allow_fuzzy);
		if hinted.index.is_some() || hinted.match_count.is_some_and(|count| count > 1) {
			return hinted;
		}
	}
	if current != 0 {
		let from_start = seek_sequence(lines, pattern, 0, eof, allow_fuzzy);
		if from_start.index.is_some() || from_start.match_count.is_some_and(|count| count > 1) {
			return from_start;
		}
	}
	primary
}

fn attempt_sequence_fallback(
	lines: &[&str],
	hunk: &DiffHunk,
	current: usize,
	hint: Option<usize>,
	allow_fuzzy: bool,
	aggressive: bool,
	variants: &OnceCell<Vec<HunkVariant>>,
) -> Option<usize> {
	if hunk.old_lines.is_empty() {
		return None;
	}
	let pattern = hunk
		.old_lines
		.iter()
		.map(String::as_str)
		.collect::<Vec<_>>();
	let result = find_sequence_with_hint(lines, &pattern, current, hint, false, allow_fuzzy);
	if let Some(found) = result
		.index
		.filter(|_| result.match_count.unwrap_or(1) <= 1)
	{
		let next = found + 1;
		if next <= lines.len().saturating_sub(pattern.len())
			&& seek_sequence(lines, &pattern, next, false, allow_fuzzy)
				.index
				.is_some()
		{
			return None;
		}
		return Some(found);
	}
	for variant in variants.get_or_init(|| fallback_variants(hunk, aggressive)) {
		if variant.old_lines.is_empty() {
			continue;
		}
		let pattern = variant
			.old_lines
			.iter()
			.map(String::as_str)
			.collect::<Vec<_>>();
		let result = find_sequence_with_hint(lines, &pattern, current, hint, false, allow_fuzzy);
		if result.match_count.unwrap_or(1) <= 1
			&& let Some(found) = result.index
		{
			return Some(found);
		}
	}
	None
}

fn space_hierarchy(
	lines: &[&str],
	parts: &[&str],
	start: usize,
	allow_fuzzy: bool,
) -> Option<ContextLineResult> {
	if parts.len() < 2 {
		return None;
	}
	let outer = parts[..parts.len() - 1].join(" ");
	let inner = parts[parts.len() - 1];
	let outer_result = find_context_line(lines, &outer, start, allow_fuzzy, false);
	if outer_result.match_count.is_some_and(|count| count > 1) {
		return Some(ContextLineResult { index: None, ..outer_result });
	}
	let outer_index = outer_result.index?;
	let inner_result = find_context_line(lines, inner, outer_index + 1, allow_fuzzy, false);
	if inner_result.index.is_some() {
		return Some(if inner_result.match_count.is_some_and(|count| count > 1) {
			ContextLineResult {
				match_count: Some(1),
				match_indices: inner_result.index.map(|index| vec![index]),
				..inner_result
			}
		} else {
			inner_result
		});
	}
	if inner_result.match_count.is_some_and(|count| count > 1) {
		return Some(ContextLineResult {
			match_count: Some(1),
			match_indices: inner_result
				.index
				.map(|index| vec![index])
				.or_else(|| inner_result.match_indices.clone()),
			..inner_result
		});
	}
	Some(inner_result)
}

fn find_hierarchical_context(
	lines: &[&str],
	context: &str,
	start: usize,
	hint: Option<usize>,
	allow_fuzzy: bool,
) -> ContextLineResult {
	let parts = context
		.split('\n')
		.map(js_trim)
		.filter(|part| !part.is_empty())
		.collect::<Vec<_>>();
	if parts.len() > 1 {
		let mut current = start;
		for (index, part) in parts.iter().enumerate() {
			let last = index + 1 == parts.len();
			let result = find_context_line(lines, part, current, allow_fuzzy, false);
			if last
				&& (result.index.is_none() || result.match_count.is_some_and(|count| count > 1))
				&& let Some(hint_start) = hint
					.map(|value| value.saturating_sub(1))
					.filter(|value| *value >= current)
			{
				let hinted = find_context_line(lines, part, hint_start, allow_fuzzy, false);
				if hinted.index.is_some() {
					return ContextLineResult {
						match_count: Some(1),
						match_indices: hinted.index.map(|i| vec![i]),
						..hinted
					};
				}
			}
			let Some(found) = result.index else {
				return result;
			};
			if result.match_count.is_some_and(|count| count > 1) {
				return ContextLineResult { index: None, ..result };
			}
			if last {
				return result;
			}
			current = found + 1;
		}
	}

	let space_parts = context.split_whitespace().collect::<Vec<_>>();
	let has_signature = context
		.chars()
		.any(|ch| matches!(ch, '(' | ')' | '{' | '}' | '[' | ']'));
	if !has_signature
		&& space_parts.len() > 2
		&& let Some(result) = space_hierarchy(lines, &space_parts, start, allow_fuzzy)
		&& (result.index.is_some() || result.match_count.is_some_and(|count| count > 1))
	{
		return result;
	}

	let mut result = find_context_line(lines, context, start, allow_fuzzy, false);
	if (result.index.is_none() || result.match_count.is_some_and(|count| count > 1))
		&& let Some(hint) = hint
	{
		let hinted = find_context_line(lines, context, hint.saturating_sub(1), allow_fuzzy, false);
		if hinted.index.is_some() {
			return ContextLineResult {
				match_count: Some(1),
				match_indices: hinted.index.map(|i| vec![i]),
				..hinted
			};
		}
	}
	if result.index.is_some() && result.match_count.unwrap_or(0) <= 1 {
		return result;
	}
	if result.match_count.is_some_and(|count| count > 1) {
		return result;
	}
	if result.index.is_none() && start != 0 {
		let from_start = find_context_line(lines, context, 0, allow_fuzzy, false);
		if from_start.index.is_some() && from_start.match_count.unwrap_or(0) <= 1 {
			return from_start;
		}
		if from_start.match_count.is_some_and(|count| count > 1) {
			return from_start;
		}
	}
	if !has_signature
		&& space_parts.len() > 1
		&& let Some(hierarchical) = space_hierarchy(lines, &space_parts, start, allow_fuzzy)
	{
		result = hierarchical;
	}
	result
}

fn find_context_relative(
	lines: &[&str],
	pattern: &str,
	context: usize,
	prefer_second: bool,
) -> Option<usize> {
	let pattern = js_trim(pattern);
	let forward = (context + 1..lines.len())
		.filter(|index| js_trim(lines[*index]) == pattern)
		.collect::<Vec<_>>();
	if !forward.is_empty() {
		return Some(if prefer_second && forward.len() > 1 {
			forward[1]
		} else {
			forward[0]
		});
	}
	(0..context)
		.rev()
		.find(|index| js_trim(lines[*index]) == pattern)
}

/// Applies a single context-free JSON patch hunk at the character level.
fn character_match(
	content: &str,
	path: &str,
	hunk: &DiffHunk,
	threshold: f64,
	allow_fuzzy: bool,
) -> Result<(String, Vec<String>), EditError> {
	let old_text = hunk.old_lines.join("\n");
	let new_text = hunk.new_lines.join("\n");
	let mut outcome = find_match(content, &old_text, &FindMatchOptions {
		allow_fuzzy,
		threshold: Some(threshold),
		excluded_ranges: &[],
	});
	if outcome.matched.is_none() && allow_fuzzy {
		let relaxed = threshold.min(0.92);
		if relaxed < threshold {
			let next = find_match(content, &old_text, &FindMatchOptions {
				allow_fuzzy,
				threshold: Some(relaxed),
				excluded_ranges: &[],
			});
			if next.matched.is_some() {
				outcome = next;
			}
		}
	}
	if outcome.occurrences.is_some_and(|count| count > 1) {
		let count = outcome.occurrences.unwrap();
		let previews = outcome
			.occurrence_previews
			.as_deref()
			.unwrap_or_default()
			.join("\n\n");
		let more = if count > 5 {
			format!(" (showing first 5 of {count})")
		} else {
			String::new()
		};
		return Err(EditError::apply(format!(
			"Found {count} occurrences in {path}{more}:\n\n{previews}\n\nAdd more context lines to \
			 disambiguate."
		)));
	}
	if outcome.fuzzy_matches.is_some_and(|count| count > 1) {
		return Err(EditError::apply(format!(
			"Found {} high-confidence matches in {path}. The text must be unique. Please provide \
			 more context to make it unique.",
			outcome.fuzzy_matches.unwrap()
		)));
	}
	let Some(found) = outcome.matched else {
		if let Some(closest) = outcome.closest {
			return Err(EditError::apply(format!(
				"Could not find a close enough match in {path}. Closest match ({:.0}% similar) at \
				 line {}.",
				closest.confidence * 100.0,
				closest.start_line
			)));
		}
		return Err(EditError::apply(format!(
			"Failed to find expected lines in {path}:\n{old_text}"
		)));
	};
	let adjusted = adjust_indentation(&old_text, &found.actual_text, &new_text);
	let mut warnings = Vec::new();
	if outcome.dominant_fuzzy == Some(true) {
		warnings.push(format!(
			"Dominant fuzzy match selected in {path} near line {} ({:.0}% similar).",
			found.start_line,
			found.confidence * 100.0
		));
	}
	let mut result = String::with_capacity(content.len() + adjusted.len());
	result.push_str(&content[..found.start_index]);
	result.push_str(&adjusted);
	result.push_str(&content[found.start_index + found.actual_text.len()..]);
	Ok((result, warnings))
}

fn assert_partial_match(
	path: &str,
	pattern: &[String],
	matched: &[&str],
	new_lines: &[String],
	start: usize,
) -> Result<(), EditError> {
	let new_normalized = new_lines
		.iter()
		.map(|line| normalize_for_fuzzy(line))
		.collect::<Vec<_>>()
		.join("\n");
	for (offset, (expected, actual)) in pattern.iter().zip(matched).enumerate() {
		let actual = normalize_for_fuzzy(actual);
		let expected = normalize_for_fuzzy(expected);
		if actual == expected {
			continue;
		}
		let Some(at) = actual.find(&expected) else {
			continue;
		};
		for discarded in [&actual[..at], &actual[at + expected.len()..]] {
			let discarded = discarded.trim();
			if !discarded.is_empty() && !new_normalized.contains(discarded) {
				return Err(EditError::apply(format!(
					"Refusing partial-line match in {path} at line {}: the file line also contains \
					 {:?}, which the replacement would silently drop. Provide the complete line in the \
					 hunk.",
					start + offset + 1,
					discarded
				)));
			}
		}
	}
	Ok(())
}

fn compute_replacements(
	lines: &[&str],
	path: &str,
	hunks: &[DiffHunk],
	allow_fuzzy: bool,
) -> Result<(Vec<Replacement>, Vec<String>), EditError> {
	let mut replacements = Vec::new();
	let mut warnings = Vec::new();
	let mut line_index = 0;
	for hunk in hunks {
		if hunk.old_start_line == Some(0) {
			return Err(EditError::apply(format!(
				"Line hint 0 is out of range for {path} (line numbers start at 1)"
			)));
		}
		if hunk.new_start_line == Some(0) {
			return Err(EditError::apply(format!(
				"Line hint 0 is out of range for {path} (line numbers start at 1)"
			)));
		}
		let line_hint = hunk.old_start_line;
		let aggressive = hunk.change_context.is_some() || line_hint.is_some() || hunk.is_end_of_file;
		// Only consulted after the primary search misses, so built on demand.
		let variants = OnceCell::new();
		let lazy_variants = || variants.get_or_init(|| fallback_variants(hunk, aggressive));
		if let Some(hint) = line_hint
			&& hunk.change_context.is_none()
			&& !hunk.has_context_lines
		{
			line_index = (hint.saturating_sub(1) as usize).min(lines.len().saturating_sub(1));
		}
		let mut context_index = None;
		if let Some(context) = &hunk.change_context {
			let result = find_hierarchical_context(
				lines,
				context,
				line_index,
				line_hint.map(|value| value as usize),
				allow_fuzzy,
			);
			context_index = result.index;
			if let Some(found) = result.index
				&& result.match_count.is_none_or(|count| count <= 1)
			{
				let first = hunk.old_lines.first().map(|line| js_trim(line));
				let final_context = context.split('\n').next_back().map(js_trim);
				let hierarchical = context.contains('\n') || context.split_whitespace().count() > 2;
				line_index = if first == final_context || hierarchical {
					found
				} else {
					found + 1
				};
			} else {
				let fallback = attempt_sequence_fallback(
					lines,
					hunk,
					line_index,
					line_hint.map(|value| value.saturating_sub(1) as usize),
					allow_fuzzy,
					aggressive,
					&variants,
				);
				if let Some(found) = fallback {
					line_index = found;
				} else if let Some(count) = result.match_count
					&& count > 1
				{
					let display = context.split('\n').next_back().unwrap_or(context);
					let strategy = result
						.strategy
						.map(context_strategy_label)
						.map_or_default(|value| format!(" Matching strategy: {value}."));
					let preview =
						sequence_previews(lines, result.match_indices.as_deref(), result.match_count)
							.map_or_default(|value| format!("\n\n{value}"));
					return Err(EditError::apply(format!(
						"Found {count} matches for context '{display}' in \
						 {path}.{strategy}{preview}\n\nAdd more surrounding context or additional @@ \
						 anchors to make it unique."
					)));
				} else {
					return Err(EditError::apply(format!(
						"Failed to find context '{}' in {path}",
						context.replace('\n', " > ")
					)));
				}
			}
		}

		if hunk.old_lines.is_empty() {
			let insertion = if hunk.change_context.is_some() {
				line_index
			} else if let Some(hint) = hunk.old_start_line.or(hunk.new_start_line) {
				if hint < 1 {
					return Err(EditError::apply(format!(
						"Line hint {hint} is out of range for insertion in {path} (line numbers start \
						 at 1)"
					)));
				}
				if hint as usize > lines.len() + 1 {
					return Err(EditError::apply(format!(
						"Line hint {hint} is out of range for insertion in {path} (file has {} lines)",
						lines.len()
					)));
				}
				hint.saturating_sub(1) as usize
			} else if lines.last() == Some(&"") {
				lines.len() - 1
			} else {
				lines.len()
			};
			replacements.push(Replacement {
				start_index: insertion,
				old_len:     0,
				new_lines:   hunk.new_lines.clone(),
			});
			continue;
		}

		let mut pattern = hunk.old_lines.clone();
		let mut new_lines = hunk.new_lines.clone();
		let mut context_rows = &hunk.context_rows;
		let match_hint = hunk
			.old_start_line
			.map(|value| value.saturating_sub(1) as usize)
			.filter(|value| *value >= line_index);
		let mut result = find_sequence_with_hint(
			lines,
			&pattern.iter().map(String::as_str).collect::<Vec<_>>(),
			line_index,
			match_hint,
			hunk.is_end_of_file,
			allow_fuzzy,
		);
		if result.index.is_none() && pattern.pop_if(|line| line.is_empty()).is_some() {
			new_lines.pop_if(|line| line.is_empty());
			result = find_sequence_with_hint(
				lines,
				&pattern.iter().map(String::as_str).collect::<Vec<_>>(),
				line_index,
				match_hint,
				hunk.is_end_of_file,
				allow_fuzzy,
			);
		}
		if result.index.is_none() || result.match_count.is_some_and(|count| count > 1) {
			for variant in lazy_variants() {
				if variant.old_lines.is_empty() {
					continue;
				}
				let candidate = find_sequence_with_hint(
					lines,
					&variant
						.old_lines
						.iter()
						.map(String::as_str)
						.collect::<Vec<_>>(),
					line_index,
					match_hint,
					hunk.is_end_of_file,
					allow_fuzzy,
				);
				if candidate.index.is_some() && candidate.match_count.unwrap_or(1) <= 1 {
					pattern.clone_from(&variant.old_lines);
					new_lines.clone_from(&variant.new_lines);
					context_rows = &variant.context_rows;
					result = candidate;
					break;
				}
			}
		}
		if result.index.is_none()
			&& let Some(context) = context_index
		{
			for variant in lazy_variants()
				.iter()
				.filter(|variant| variant.old_lines.len() == 1 && variant.new_lines.len() == 1)
			{
				if let Some(found) = find_context_relative(
					lines,
					&variant.old_lines[0],
					context,
					hunk
						.new_lines
						.iter()
						.any(|line| js_trim(line) == js_trim(&variant.old_lines[0])),
				) {
					pattern.clone_from(&variant.old_lines);
					new_lines.clone_from(&variant.new_lines);
					context_rows = &variant.context_rows;
					result.index = Some(found);
					result.confidence = 0.95;
					break;
				}
			}
		}
		if result.index.is_some()
			&& let Some(context) = context_index
			&& pattern.len() == 1
		{
			let duplicate_count = lines
				.iter()
				.filter(|line| js_trim(line) == js_trim(&pattern[0]))
				.count();
			if duplicate_count > 1 {
				let prefer_second = hunk
					.new_lines
					.iter()
					.any(|line| js_trim(line) == js_trim(&pattern[0]));
				if let Some(found) = find_context_relative(lines, &pattern[0], context, prefer_second) {
					result.index = Some(found);
				}
			}
		}
		if result.match_count.is_some_and(|count| count > 1) {
			let hint = match_hint.or_else(|| line_hint.map(|value| value.saturating_sub(1) as usize));
			if let Some(hint) = hint {
				let candidates = result
					.match_indices
					.as_deref()
					.unwrap_or_default()
					.iter()
					.copied()
					.filter(|value| value.abs_diff(hint) <= AMBIGUITY_HINT_WINDOW)
					.collect::<Vec<_>>();
				if candidates.len() == 1 {
					result.index = Some(candidates[0]);
					result.match_count = Some(1);
				}
			}
		}
		let Some(found) = result.index else {
			if result.match_count.is_some_and(|count| count > 1) {
				let count = result.match_count.unwrap();
				let strategy = result
					.strategy
					.map(sequence_strategy_label)
					.map_or_default(|value| format!(" Matching strategy: {value}."));
				let preview =
					sequence_previews(lines, result.match_indices.as_deref(), result.match_count)
						.map_or_default(|value| format!("\n\n{value}"));
				return Err(EditError::apply(format!(
					"Found {count} matches for the text in {path}.{strategy}{preview}\n\nAdd more \
					 surrounding context or additional @@ anchors to make it unique."
				)));
			}
			let refs = pattern.iter().map(String::as_str).collect::<Vec<_>>();
			let (closest, confidence, _) =
				find_closest_sequence_match(lines, &refs, Some(line_index), hunk.is_end_of_file);
			if let Some(closest) = closest.filter(|_| confidence > 0.0) {
				return Err(EditError::apply(format!(
					"Failed to find expected lines in {path}:\n{}\n\nClosest match ({:.0}% similar) \
					 near line {}:\n{}",
					hunk.old_lines.join("\n"),
					confidence * 100.0,
					closest + 1,
					sequence_preview(lines, closest)
				)));
			}
			return Err(EditError::apply(format!(
				"Failed to find expected lines in {path}:\n{}",
				hunk.old_lines.join("\n")
			)));
		};
		if let Some(strategy) = result.strategy {
			if strategy == SequenceMatchStrategy::FuzzyDominant {
				warnings.push(format!(
					"Dominant fuzzy match selected in {path} near line {} ({:.0}% similar).",
					found + 1,
					result.confidence * 100.0
				));
			} else if matches!(
				strategy,
				SequenceMatchStrategy::CommentPrefix
					| SequenceMatchStrategy::Prefix
					| SequenceMatchStrategy::Substring
					| SequenceMatchStrategy::Fuzzy
					| SequenceMatchStrategy::Character
			) {
				warnings.push(format!(
					"Inexact match in {path} near line {}: matched via {} strategy ({:.0}% similar). \
					 Re-read the file if the result is not what you intended.",
					found + 1,
					sequence_strategy_label(strategy),
					result.confidence * 100.0
				));
			}
		}
		if hunk.change_context.is_none()
			&& !hunk.has_context_lines
			&& !hunk.is_end_of_file
			&& line_hint.is_none()
		{
			let refs = pattern.iter().map(String::as_str).collect::<Vec<_>>();
			// The fuzzy pass returns the best-scoring candidate, not the first,
			// so the forward-only search below would miss earlier candidates.
			if let Some(count) = result.match_count.filter(|count| *count > 1) {
				let preview =
					sequence_previews(lines, result.match_indices.as_deref(), result.match_count)
						.map_or_default(|value| format!(":\n\n{value}"));
				return Err(EditError::apply(format!(
					"Found {count} occurrences in {path}{preview}\n\nAdd more context lines to \
					 disambiguate."
				)));
			}
			let second = seek_sequence(lines, &refs, found + 1, false, allow_fuzzy);
			if let Some(second) = second.index {
				return Err(EditError::apply(format!(
					"Found 2 occurrences in {path}:\n\n{}\n\n{}\n\nAdd more context lines to \
					 disambiguate.",
					sequence_preview(lines, found),
					sequence_preview(lines, second)
				)));
			}
		}
		if pattern == new_lines {
			line_index = found + pattern.len();
			continue;
		}
		let matched = &lines[found..(found + pattern.len()).min(lines.len())];
		if matches!(
			result.strategy,
			Some(SequenceMatchStrategy::Prefix | SequenceMatchStrategy::Substring)
		) {
			assert_partial_match(path, &pattern, matched, &new_lines, found)?;
		}
		replacements.push(Replacement {
			start_index: found,
			old_len:     pattern.len(),
			new_lines:   adjust_lines_indentation(
				&pattern,
				&matched
					.iter()
					.map(|line| (*line).to_owned())
					.collect::<Vec<_>>(),
				&new_lines,
				context_rows,
			),
		});
		line_index = found + pattern.len();
	}
	replacements.sort_by_key(|a| a.start_index);
	for [left, right] in replacements.array_windows() {
		if right.start_index < left.start_index + left.old_len {
			let range = |replacement: &Replacement| {
				if replacement.old_len == 0 {
					format!("{} (insertion)", replacement.start_index + 1)
				} else {
					format!(
						"{}-{}",
						replacement.start_index + 1,
						replacement.start_index + replacement.old_len
					)
				}
			};
			return Err(EditError::apply(format!(
				"Overlapping hunks detected in {path} at lines {} and {}. Split hunks or add more \
				 context to avoid overlap.",
				range(left),
				range(right)
			)));
		}
	}
	Ok((replacements, warnings))
}

/// Codex's line-oriented ladder deliberately excludes the JSON patch mode's
/// comment-prefix, substring, fuzzy, and narrowed-hunk recovery strategies.
fn seek_apply_patch_sequence(
	lines: &[&str],
	pattern: &[impl AsRef<str>],
	start: usize,
	eof: bool,
) -> Option<usize> {
	let end = lines.len().checked_sub(pattern.len())?;
	if start > end {
		return None;
	}
	let comparisons: [fn(&str, &str) -> bool; 4] = [
		|a, b| a == b,
		|a, b| js_trim_end(a) == js_trim_end(b),
		|a, b| js_trim(a) == js_trim(b),
		|a, b| normalize_unicode(a) == normalize_unicode(b),
	];
	let preferred = if eof { end } else { start };
	for from in [preferred, start] {
		for compare in comparisons {
			if let Some(found) = (from..=end).find(|&index| {
				lines[index..index + pattern.len()]
					.iter()
					.zip(pattern)
					.all(|(actual, expected)| compare(actual, expected.as_ref()))
			}) {
				return Some(found);
			}
		}
		if preferred == start {
			break;
		}
	}
	None
}

/// `line`, or the [`MATCH_PREVIEW_MAX_LEN`] characters around `column` when it
/// is longer.
fn mismatch_window(line: &str, column: usize) -> String {
	let start = if line.chars().nth(MATCH_PREVIEW_MAX_LEN).is_some() {
		column.saturating_sub(MATCH_PREVIEW_MAX_LEN / 2)
	} else {
		0
	};
	let mut chars = line.chars().skip(start);
	let mut preview = String::new();
	if start > 0 {
		preview.push('…');
	}
	preview.extend(chars.by_ref().take(MATCH_PREVIEW_MAX_LEN));
	if chars.next().is_some() {
		preview.push('…');
	}
	preview
}

/// Explains why exact placement missed `hunks[index]`. The closest block only
/// feeds this message; it never decides placement.
fn apply_patch_mismatch(
	lines: &[&str],
	path: &str,
	hunks: &[DiffHunk],
	index: usize,
	cursor: usize,
) -> EditError {
	const MAX_ROWS: usize = 3;
	/// The scorer compares characters pairwise; this many take about 0.2 s.
	const MAX_COMPARISONS: usize = 1 << 28;

	let hunk = &hunks[index];
	let mut message = format!("Failed to find expected lines in {path}");
	if hunks.len() > 1 {
		let _ = write!(message, " (hunk {} of {})", index + 1, hunks.len());
	}
	message.push(':');
	if let Some(found) = seek_apply_patch_sequence(lines, &hunk.old_lines, 0, false) {
		let _ = write!(
			message,
			"\nThey match at line {}, before this hunk's search starts (line {}). Hunks must follow \
			 file order without overlapping, each below its @@ line.",
			found + 1,
			cursor + 1
		);
		return EditError::apply(message);
	}

	let expected = hunk
		.old_lines
		.iter()
		.map(String::as_str)
		.collect::<Vec<_>>();
	let bytes = |rows: &[&str]| rows.iter().map(|row| row.len() + 1).sum::<usize>();
	let closest = if bytes(&expected).saturating_mul(bytes(&lines[cursor..])) <= MAX_COMPARISONS {
		let (closest, score, _) =
			find_closest_sequence_match(lines, &expected, Some(cursor), hunk.is_end_of_file);
		closest.filter(|_| score >= FALLBACK_THRESHOLD)
	} else {
		None
	};
	let Some(closest) = closest else {
		let _ = write!(message, "\n{}", hunk.old_lines.join("\n"));
		return EditError::apply(message);
	};

	let differing = expected
		.iter()
		.zip(&lines[closest..])
		.enumerate()
		.filter(|(_, (want, have))| js_trim(want) != js_trim(have))
		.collect::<Vec<_>>();
	let _ = write!(
		message,
		"\nClosest match near line {}, {} of {} lines differ:",
		closest + 1,
		differing.len(),
		expected.len()
	);
	for &(row, (want, have)) in differing.iter().take(MAX_ROWS) {
		let column = want
			.chars()
			.zip(have.chars())
			.take_while(|(a, b)| a == b)
			.count();
		let _ = write!(
			message,
			"\n  line {}:\n    expected: {}\n    actual:   {}",
			closest + row + 1,
			mismatch_window(want, column),
			mismatch_window(have, column)
		);
	}
	if differing.len() > MAX_ROWS {
		let _ = write!(
			message,
			"\n  … {} more; re-read lines {}-{}",
			differing.len() - MAX_ROWS,
			closest + 1,
			closest + expected.len()
		);
	}
	EditError::apply(message)
}

fn compute_apply_patch_replacements(
	lines: &[&str],
	path: &str,
	hunks: &[DiffHunk],
) -> Result<Vec<Replacement>, EditError> {
	let mut replacements = Vec::with_capacity(hunks.len());
	let mut cursor = 0;
	for (index, hunk) in hunks.iter().enumerate() {
		if let Some(hint) = hunk.old_start_line.or(hunk.new_start_line) {
			if hint < 1 || hint as usize > lines.len() + 1 {
				return Err(EditError::apply(format!("Line hint {hint} is out of range for {path}")));
			}
			cursor = cursor.max(hint.saturating_sub(1) as usize);
		}
		if let Some(context) = &hunk.change_context {
			for anchor in context.split('\n') {
				let pattern = [anchor];
				let found =
					seek_apply_patch_sequence(lines, &pattern, cursor, false).ok_or_else(|| {
						EditError::apply(format!("Failed to find context '{anchor}' in {path}"))
					})?;
				cursor = found + 1;
			}
		}
		let found = if hunk.old_lines.is_empty() {
			if hunk.change_context.is_some() || hunk.old_start_line.or(hunk.new_start_line).is_some() {
				cursor
			} else {
				lines.len()
			}
		} else {
			seek_apply_patch_sequence(lines, &hunk.old_lines, cursor, hunk.is_end_of_file)
				.ok_or_else(|| apply_patch_mismatch(lines, path, hunks, index, cursor))?
		};
		let matched = &lines[found..found + hunk.old_lines.len()];
		replacements.push(Replacement {
			start_index: found,
			old_len:     hunk.old_lines.len(),
			new_lines:   adjust_lines_indentation(
				&hunk.old_lines,
				&matched
					.iter()
					.map(|line| (*line).to_owned())
					.collect::<Vec<_>>(),
				&hunk.new_lines,
				&hunk.context_rows,
			),
		});
		cursor = found + hunk.old_lines.len();
	}
	Ok(replacements)
}

fn apply_hunks(
	content: &str,
	path: &str,
	hunks: &[DiffHunk],
	threshold: f64,
	allow_fuzzy: bool,
	first_match: bool,
) -> Result<(String, Vec<String>), EditError> {
	let had_newline = content.ends_with('\n');
	if !first_match && hunks.len() == 1 {
		let hunk = &hunks[0];
		if hunk.change_context.is_none()
			&& !hunk.has_context_lines
			&& !hunk.old_lines.is_empty()
			&& hunk.old_start_line.is_none()
			&& !hunk.is_end_of_file
		{
			let (mut next, warnings) = character_match(content, path, hunk, threshold, allow_fuzzy)?;
			if had_newline && !next.ends_with('\n') {
				next.push('\n');
			} else if !had_newline {
				next.truncate(next.trim_end_matches('\n').len());
			}
			return Ok((next, warnings));
		}
	}
	let mut lines = content.split('\n').collect::<Vec<_>>();
	if first_match && content.is_empty() {
		lines.clear();
	}
	let stripped = had_newline && lines.pop_if(|line| line.is_empty()).is_some();
	let (replacements, warnings) = if first_match {
		(compute_apply_patch_replacements(&lines, path, hunks)?, Vec::new())
	} else {
		compute_replacements(&lines, path, hunks, allow_fuzzy)?
	};
	// Replacements are sorted and disjoint: copy forward over borrowed lines.
	let mut result: Vec<&str> = Vec::with_capacity(lines.len() + 1);
	let mut copied = 0;
	for replacement in &replacements {
		result.extend_from_slice(&lines[copied..replacement.start_index]);
		result.extend(replacement.new_lines.iter().map(String::as_str));
		copied = replacement.start_index + replacement.old_len;
	}
	result.extend_from_slice(&lines[copied..]);
	if first_match && result.is_empty() {
		return Ok((String::new(), warnings));
	}
	if stripped {
		result.push("");
	}
	let mut next = result.join("\n");
	if had_newline && !next.ends_with('\n') {
		next.push('\n');
	} else if !had_newline {
		next.truncate(next.trim_end_matches('\n').len());
	}
	Ok((next, warnings))
}

fn validate_rename(
	input: &PatchInput<'_>,
	source: &Resolved,
	files: &mut dyn FileSource,
) -> Result<Option<Resolved>, EditError> {
	let Some(rename) = input.rename else {
		return Ok(None);
	};
	let destination = files.resolve(rename, false)?;
	if destination.location == source.location {
		return Err(EditError::apply("rename path is the same as source path"));
	}
	if files.exists(&destination.location) {
		return Err(EditError::apply(format!(
			"Cannot rename {} to {rename}: destination already exists.",
			input.path
		)));
	}
	Ok(Some(destination))
}

const fn engine_op(op: Operation) -> FileOp {
	match op {
		Operation::Create => FileOp::Create,
		Operation::Delete => FileOp::Delete,
		Operation::Update => FileOp::Update,
	}
}

fn stage_from_parts(
	input: &PatchInput<'_>,
	resolved: Resolved,
	read: Option<Arc<FileRead>>,
	after: Option<String>,
	warnings: Vec<String>,
	move_to: Option<Resolved>,
	use_new_encoding: bool,
) -> Result<StagedFile, EditError> {
	let before = read.as_ref().map_or_default(|value| value.text.clone());
	let comparison_after = after.as_deref().unwrap_or("");
	let source_path = move_to
		.as_ref()
		.map_or(input.path, |value| value.display.as_str());
	// Both renderings come from one Myers run over the same line tokens.
	let source =
		BlockContextSource { path: Some(source_path), lang: None, streaming: false };
	let line_diff = LineDiff::new(&before, comparison_after);
	let unified = line_diff.unified(None, &source);
	let preview = line_diff.numbered(None, &source);
	let op = engine_op(input.op);
	let persisted = match after.as_deref() {
		Some(text) if use_new_encoding || read.is_none() => Some(persist_new(&resolved, text)?),
		Some(text) if move_to.is_some() && read.as_ref().is_some_and(|read| read.text == text) => {
			Some(read.as_ref().unwrap().raw.clone())
		},
		Some(text) => Some(read.as_ref().unwrap().persist(text)?),
		None => None,
	};
	let mut staged = StagedFile::new(resolved.display.clone(), resolved.location, op);
	staged.move_to = move_to;
	staged.existed = read.is_some();
	staged.before_raw = read.as_ref().map(|value| value.raw.clone());
	staged.before = before;
	staged.after = after.unwrap_or_else(|| staged.before.clone());
	staged.persisted = persisted;
	staged.diff = unified.diff;
	staged.preview_diff = Some(preview.diff);
	staged.first_changed_line = unified.first_changed_line;
	staged.header = HeaderKind::Path;
	staged.warnings = warnings;
	Ok(staged)
}

/// One patch entry resolved and applied in memory, before it is staged or
/// previewed.
struct AppliedEntry {
	resolved:         Resolved,
	read:             Option<Arc<FileRead>>,
	after:            Option<String>,
	warnings:         Vec<String>,
	move_to:          Option<Resolved>,
	use_new_encoding: bool,
	/// The target exists but could not be decoded; a delete needs no text.
	undecodable:      bool,
}

/// Diff presence for create/update entries, checked before rename
/// resolution so a rename-only entry reports the missing diff instead
/// of a destination error. `entry` is the 1-based entry index when the
/// caller iterates a multi-entry batch. Returns the entry's diff for
/// create/update, or `None` for delete, which carries no diff.
fn require_diff<'a>(
	input: &PatchInput<'a>,
	entry: Option<usize>,
) -> Result<Option<&'a str>, EditError> {
	let label = match entry {
		Some(n) => format!("entry {n} for {}", input.path),
		None => input.path.to_owned(),
	};
	match input.op {
		Operation::Delete => Ok(None),
		Operation::Create => input.diff.map(Some).ok_or_else(|| {
			EditError::apply(format!(
				"Create operation requires diff (file content): {label} has no diff. Set diff to the \
				 full file content. No file was changed."
			))
		}),
		Operation::Update => match input.diff {
			Some(diff) => Ok(Some(diff)),
			None => Err(EditError::apply(match input.rename {
				Some(rename) => format!(
					"Update operation requires diff (hunks): {label} carries rename={rename:?} but no \
					 diff. rename moves the file only together with diff hunks in the same entry; omit \
					 rename entirely for a plain in-place update. Put `diff` first in the entry, \
					 before `op`. No file was changed."
				),
				None => format!(
					"Update operation requires diff (hunks): {label} has no diff. Add @@ hunks to the \
					 entry's diff, or use op=delete to remove the file. Put `diff` first in the entry, \
					 before `op`. No file was changed."
				),
			})),
		},
	}
}

fn apply_entry(
	input: &PatchInput<'_>,
	files: &mut dyn FileSource,
	allow_fuzzy: bool,
	threshold: f64,
	allow_create_overwrite: bool,
) -> Result<AppliedEntry, EditError> {
	let must_exist = input.op != Operation::Create;
	let resolved = files.resolve(input.path, must_exist)?;
	// Check diff presence before resolving rename so a rename-only entry
	// reports the missing diff instead of a destination error.
	let required_diff = require_diff(input, None)?;
	let move_to = validate_rename(input, &resolved, files)?;
	match input.op {
		Operation::Create => {
			let diff = required_diff.expect("presence checked by require_diff above");
			// Existence must not decode, but the generated-file guard must
			// still run: an undecodable file still exists, and a generated
			// one still rejects on overwrite. try_read runs the guard before
			// decoding, so only the undecodable-target error means it passed.
			match files.try_read(&resolved) {
				Ok(read) => {
					if read.is_some() && !allow_create_overwrite {
						return Err(EditError::apply(format!(
							"Cannot create {}: file already exists. Use *** Update File to modify it in \
							 place.",
							input.path
						)));
					}
				},
				Err(err) if err.is_invalid_utf8() => {
					if !allow_create_overwrite {
						return Err(EditError::apply(format!(
							"Cannot create {}: file already exists. Use *** Update File to modify it in \
							 place.",
							input.path
						)));
					}
				},
				Err(err) => return Err(err),
			}
			let normalized = normalize_create_content(diff);
			let content = if normalized.ends_with('\n') {
				normalized
			} else {
				format!("{normalized}\n")
			};
			Ok(AppliedEntry {
				resolved,
				read: None,
				after: Some(content),
				warnings: Vec::new(),
				move_to: None,
				use_new_encoding: true,
				undecodable: false,
			})
		},
		Operation::Delete => {
			match files.try_read(&resolved) {
				Ok(Some(read)) => Ok(AppliedEntry {
					resolved:         read.resolved.clone(),
					read:             Some(read),
					after:            None,
					warnings:         Vec::new(),
					move_to:          None,
					use_new_encoding: false,
					undecodable:      false,
				}),
				Ok(None) => Err(EditError::rejected(
					Rejection::FileNotFound,
					format!("File not found: {}", resolved.display),
				)),
				// Deleting needs existence, not text: the failed read already
				// proved the file exists.
				Err(err) if err.is_invalid_utf8() => Ok(AppliedEntry {
					resolved,
					read: None,
					after: None,
					warnings: Vec::new(),
					move_to: None,
					use_new_encoding: false,
					undecodable: true,
				}),
				Err(err) => Err(err),
			}
		},
		Operation::Update => {
			let diff = required_diff.expect("presence checked by require_diff above");
			let read = files.read(input.path)?;
			let (after, warnings) = if input.first_match
				&& move_to.is_some()
				&& js_trim(diff).is_empty()
			{
				(read.text.clone(), Vec::new())
			} else {
				let hunks = if input.first_match {
					parse_apply_patch_hunks(diff, input.path)?
				} else {
					parse_diff_hunks(diff)?
				};
				if hunks.is_empty() {
					return Err(EditError::apply("Diff contains no hunks"));
				}
				apply_hunks(&read.text, input.path, &hunks, threshold, allow_fuzzy, input.first_match)?
			};
			Ok(AppliedEntry {
				resolved: read.resolved.clone(),
				read: Some(read),
				after: Some(after),
				warnings,
				move_to,
				use_new_encoding: false,
				undecodable: false,
			})
		},
	}
}

/// Stage one patch entry without writing to disk.
pub fn stage_patch(
	input: PatchInput<'_>,
	files: &mut dyn FileSource,
	allow_fuzzy: bool,
	threshold: f64,
	allow_create_overwrite: bool,
) -> Result<StagedFile, EditError> {
	let entry = apply_entry(&input, files, allow_fuzzy, threshold, allow_create_overwrite)?;
	let mut staged = stage_from_parts(
		&input,
		entry.resolved,
		entry.read,
		entry.after,
		entry.warnings,
		entry.move_to,
		entry.use_new_encoding,
	)?;
	staged.existed |= entry.undecodable;
	Ok(staged)
}

/// Preview one patch entry, returning its error as model-facing text.
/// `streaming` skips block context while arguments are still arriving.
pub fn preview_patch(
	input: PatchInput<'_>,
	files: &mut dyn FileSource,
	allow_fuzzy: bool,
	threshold: f64,
	allow_create_overwrite: bool,
	streaming: bool,
) -> PreviewFile {
	let display = input.path.to_owned();
	let rename = input.rename.map(str::to_owned);
	match apply_entry(&input, files, allow_fuzzy, threshold, allow_create_overwrite)
		.and_then(|entry| preview_entry(&input, entry, streaming))
	{
		Ok(preview) => preview,
		Err(error) => {
			PreviewFile { display, error: Some(error.to_string()), rename, ..PreviewFile::default() }
		},
	}
}

/// The part of [`stage_from_parts`] a preview shows: the numbered diff, plus
/// the persist step only where it can fail (notebook re-serialization).
fn preview_entry(
	input: &PatchInput<'_>,
	entry: AppliedEntry,
	streaming: bool,
) -> Result<PreviewFile, EditError> {
	if let Some(text) = entry.after.as_deref() {
		match &entry.read {
			Some(read) if !entry.use_new_encoding => {
				if read.is_notebook {
					read.persist(text)?;
				}
			},
			_ => {
				if entry.resolved.location.is_notebook() {
					persist_new(&entry.resolved, text)?;
				}
			},
		}
	}
	let before = entry.read.as_ref().map_or("", |read| read.text.as_str());
	let source_path = entry
		.move_to
		.as_ref()
		.map_or(input.path, |value| value.display.as_str());
	let diff = generate_diff_string(
		before,
		entry.after.as_deref().unwrap_or(""),
		None,
		&BlockContextSource { path: Some(source_path), lang: None, streaming },
	);
	Ok(PreviewFile {
		display:            entry.resolved.display,
		diff:               Some(diff.diff),
		first_changed_line: diff.first_changed_line,
		error:              None,
		op:                 Some(engine_op(input.op)),
		rename:             entry.move_to.map(|value| value.display),
	})
}

fn entry_input<'a>(
	path: &'a str,
	entry: &'a EditEntry,
	first_match: bool,
) -> Result<PatchInput<'a>, EditError> {
	Ok(PatchInput {
		path,
		op: Operation::parse(entry.op.as_deref())?,
		rename: entry.rename.as_deref(),
		diff: entry.diff.as_deref(),
		first_match,
	})
}

impl ModeEngine for PatchEngine {
	fn mode(&self) -> EditMode {
		EditMode::Patch
	}

	fn preview(
		&self,
		args: &ArgSnapshot,
		streaming: bool,
		files: &mut dyn FileSource,
		_store: &EditStore,
	) -> Vec<PreviewFile> {
		let Some(path) = args.path.as_deref() else {
			return Vec::new();
		};
		let Some(entry) = args.edits.iter().find(|entry| !streaming || entry.closed) else {
			return Vec::new();
		};
		match entry_input(path, entry, self.first_match) {
			Ok(input) => {
				vec![preview_patch(
					input,
					files,
					self.allow_fuzzy,
					self.fuzzy_threshold,
					true,
					streaming,
				)]
			},
			Err(error) => vec![PreviewFile {
				display: path.to_owned(),
				error: Some(error.to_string()),
				..PreviewFile::default()
			}],
		}
	}

	fn stage(
		&self,
		args: &ArgSnapshot,
		files: &mut dyn FileSource,
		_store: &EditStore,
	) -> Result<Vec<StagedFile>, EditError> {
		let path = args
			.path
			.as_deref()
			.ok_or_else(|| EditError::parse("Patch path is required"))?;
		let entries = args
			.edits
			.iter()
			.filter(|entry| entry.closed || args.complete)
			.collect::<Vec<_>>();
		if entries.is_empty() {
			return Err(EditError::apply("No files were modified."));
		}
		if entries.len() == 1 {
			return Ok(vec![stage_patch(
				entry_input(path, entries[0], self.first_match)?,
				files,
				self.allow_fuzzy,
				self.fuzzy_threshold,
				true,
			)?]);
		}

		let first = entry_input(path, entries[0], self.first_match)?;
		let initial_resolved = files.resolve(path, first.op != Operation::Create)?;
		// After a create or delete, later updates use replacement text or fail
		// the existence check; only an initial update needs the original text.
		let needs_content = first.op == Operation::Update;
		let (initial, initially_existed) = match files.try_read(&initial_resolved) {
			Ok(initial) => {
				let existed = initial.is_some();
				(initial, existed)
			},
			Err(err) if err.is_invalid_utf8() && !needs_content => (None, true),
			Err(err) => return Err(err),
		};
		let initial_before = initial.as_ref().map_or_default(|read| read.text.clone());
		let mut current = initial_before;
		let mut exists = initially_existed;
		let mut final_op = FileOp::Update;
		let mut warnings = Vec::new();
		let mut move_to = None;
		let mut use_new_encoding = false;
		for (index, entry) in entries.into_iter().enumerate() {
			let input = entry_input(path, entry, self.first_match)?;
			// Check diff presence before resolving rename (see apply_entry).
			let required_diff = require_diff(&input, Some(index + 1))?;
			if let Some(rename) = input.rename {
				let destination = files.resolve(rename, false)?;
				if destination.location == initial_resolved.location {
					return Err(EditError::apply("rename path is the same as source path"));
				}
				if files.exists(&destination.location) {
					return Err(EditError::apply(format!(
						"Cannot rename {path} to {rename}: destination already exists."
					)));
				}
				if input.op == Operation::Update {
					move_to = Some(destination);
				}
			}
			match input.op {
				Operation::Create => {
					let diff = required_diff.expect("presence checked by require_diff above");
					let normalized = normalize_create_content(diff);
					current = if normalized.ends_with('\n') {
						normalized
					} else {
						format!("{normalized}\n")
					};
					exists = true;
					final_op = FileOp::Create;
					use_new_encoding = true;
				},
				Operation::Delete => {
					if !exists {
						return Err(EditError::rejected(
							Rejection::FileNotFound,
							format!("File not found: {path}"),
						));
					}
					exists = false;
					final_op = FileOp::Delete;
				},
				Operation::Update => {
					if !exists {
						return Err(EditError::rejected(
							Rejection::FileNotFound,
							format!("File not found: {path}"),
						));
					}
					let diff = required_diff.expect("presence checked by require_diff above");
					let hunks = if self.first_match {
						parse_apply_patch_hunks(diff, path)?
					} else {
						parse_diff_hunks(diff)?
					};
					if hunks.is_empty() {
						return Err(EditError::apply("Diff contains no hunks"));
					}
					let (next, mut next_warnings) = apply_hunks(
						&current,
						path,
						&hunks,
						self.fuzzy_threshold,
						self.allow_fuzzy,
						self.first_match,
					)?;
					current = next;
					warnings.append(&mut next_warnings);
					final_op = FileOp::Update;
				},
			}
		}
		let synthetic = PatchInput {
			path,
			op: match final_op {
				FileOp::Create => Operation::Create,
				FileOp::Delete => Operation::Delete,
				_ => Operation::Update,
			},
			rename: None,
			diff: None,
			first_match: self.first_match,
		};
		let after = exists.then_some(current);
		Ok(vec![{
			let mut staged = stage_from_parts(
				&synthetic,
				initial_resolved,
				initial,
				after,
				warnings,
				move_to,
				use_new_encoding,
			)?;
			if !needs_content && initially_existed {
				// Existence-only sequence on an unreadable file stages without
				// content, but the target did exist.
				staged.existed = true;
			}
			staged
		}])
	}

	fn resolve_targets(
		&self,
		args: &ArgSnapshot,
		files: &mut dyn FileSource,
		_store: &EditStore,
	) -> Vec<NamedTarget> {
		let Some(path) = args.path.as_ref() else {
			return Vec::new();
		};
		// As in `stage`, the first operation decides whether the file must exist.
		let Some(first) = args
			.edits
			.iter()
			.find(|entry| entry.closed || args.complete)
		else {
			return Vec::new();
		};
		let Ok(op) = Operation::parse(first.op.as_deref()) else {
			return Vec::new();
		};
		let mut targets = resolve_each(vec![path.clone()], op != Operation::Create, files);
		// `stage` makes one change of all entries: a removal when the last one
		// deletes the file or an update moves it.
		let is_op =
			|entry: &EditEntry, op| Operation::parse(entry.op.as_deref()).is_ok_and(|is| is == op);
		let removed = args
			.edits
			.last()
			.is_some_and(|last| is_op(last, Operation::Delete))
			|| args
				.edits
				.iter()
				.any(|entry| entry.rename.is_some() && is_op(entry, Operation::Update));
		for source in &mut targets {
			source.removed = removed;
		}
		let renames = args.edits.iter().filter_map(|entry| entry.rename.clone());
		targets.extend(resolve_each(renames.collect(), false, files));
		targets
	}

	fn inspect(&self, args: &ArgSnapshot) -> Inspection {
		let Some(path) = args.path.as_ref().filter(|path| !path.is_empty()) else {
			return Inspection::default();
		};
		let mut digest = None::<String>;
		let mut file_ops = Vec::new();
		for entry in &args.edits {
			if let Some(diff) = &entry.diff {
				// The digest describes the lines the file will hold, so it reads
				// the same normalized text the engines apply.
				let added = if entry.op.as_deref() == Some("create") {
					normalize_create_content(diff)
				} else {
					super::added_lines(normalize_to_lf(diff).split('\n')).unwrap_or_default()
				};
				match &mut digest {
					Some(current) => {
						current.push('\n');
						current.push_str(&added);
					},
					None => digest = Some(added),
				}
			}
			if entry.op.as_deref() == Some("delete") {
				file_ops.push(FileOpIntent::Delete { path: path.clone() });
			}
			if let Some(rename) = &entry.rename
				&& entry.op.as_deref().is_none_or(|op| op == "update")
			{
				file_ops.push(FileOpIntent::Move { from: path.clone(), to: rename.clone() });
			}
		}
		let mut entries = digest.map_or_default(|value| vec![(path.clone(), value)]);
		let unseen = FileOpIntent::destinations(&file_ops);
		// `stage` applies every entry to the one file, then writes it to the
		// destination.
		if let Some((_, digest)) = entries.first().cloned() {
			for to in &unseen {
				if !entries.iter().any(|(known, _)| known == to) {
					entries.push((to.clone(), digest.clone()));
				}
			}
		}
		Inspection { paths: vec![path.clone()], entries, file_ops, sections: Vec::new(), unseen }
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn inspect_digest_strips_create_prefixes() {
		let inspect = |diff: &str| {
			let args = ArgSnapshot {
				path: Some("a.txt".into()),
				edits: vec![EditEntry {
					op: Some("create".into()),
					diff: Some(diff.into()),
					..EditEntry::default()
				}],
				..ArgSnapshot::default()
			};
			PatchEngine { allow_fuzzy: false, fuzzy_threshold: 0.95, first_match: false }
				.inspect(&args)
				.entries
		};
		assert_eq!(inspect("+one\n+two"), vec![("a.txt".to_owned(), "one\ntwo".to_owned())]);
		assert_eq!(inspect("one\ntwo"), vec![("a.txt".to_owned(), "one\ntwo".to_owned())]);
		// Only a `+` on every row is a prefix; otherwise it is the file's text.
		assert_eq!(inspect("one\n+two"), vec![("a.txt".to_owned(), "one\n+two".to_owned())]);
	}

	#[test]
	fn trailing_newline_policy_is_preserved() {
		let hunk = DiffHunk {
			change_context:    None,
			old_start_line:    None,
			new_start_line:    None,
			has_context_lines: false,
			old_lines:         vec!["one".into()],
			new_lines:         vec!["two".into()],
			context_rows:      Vec::new(),
			is_end_of_file:    false,
		};
		assert_eq!(
			apply_hunks("one\n", "a.txt", std::slice::from_ref(&hunk), 0.95, true, false)
				.unwrap()
				.0,
			"two\n"
		);
		assert_eq!(
			apply_hunks("one", "a.txt", &[hunk], 0.95, true, false)
				.unwrap()
				.0,
			"two"
		);
	}
}
