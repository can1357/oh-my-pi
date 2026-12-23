//! Top-level parser for hashline file sections.

use std::{
	cell::OnceCell,
	collections::HashMap,
	path::{Path, PathBuf},
};

use super::{
	clipboard::has_clipboard_edit,
	format::{HL_FILE_HASH_EXAMPLES, HL_FILE_HASH_LENGTH, is_snapshot_tag},
	messages::{
		ABORT_MARKER, BEGIN_PATCH_MARKER, CLIPBOARD_INTERLEAVED_SECTIONS, END_PATCH_MARKER,
		json_quote,
	},
	parser::{ParseFailure, is_unified_hunk_header, parse_section_body},
	tokenizer::{Token, Tokenizer, header_path_has_orphan_bracket},
	types::{Cursor, Edit, FileOp, PasteTarget},
};
use crate::{error::EditError, scan};

/// Envelope and abort sentinels recognized when nested inside a header row.
const ENVELOPE_MARKERS: [&str; 3] = [BEGIN_PATCH_MARKER, END_PATCH_MARKER, ABORT_MARKER];

/// Strip at most three leading framing asterisks and any following whitespace.
fn strip_path_stars(path: &str) -> &str {
	let stars = path
		.bytes()
		.take(3)
		.take_while(|&byte| byte == b'*')
		.count();
	path[stars..].trim_start()
}

/// Strip an optional operation label such as `Update File:` from the path.
fn path_after_label(path: &str) -> Option<&str> {
	let verb = match path.as_bytes().first()?.to_ascii_lowercase() {
		b'u' => "update",
		b'a' => "add",
		b'd' => "delete",
		b'm' => "move",
		_ => return None,
	};
	let label = scan::keyword(path, verb)?;
	let split = label
		.find(|c: char| c.is_ascii_alphanumeric())
		.unwrap_or(label.len());
	let (separator, target) = label.split_at(split);
	if let Some(tail) = scan::keyword(target, "file").or_else(|| scan::keyword(target, "to")) {
		let end = tail
			.find(|c: char| c.is_ascii_alphanumeric())
			.unwrap_or(tail.len());
		if let Some(colon) = tail[..end].rfind(':') {
			return Some(&tail[colon + 1..]);
		}
	}
	Some(&label[separator.rfind(':')? + 1..])
}

/// Strip framing asterisks and an optional `apply_patch` label from a path.
fn strip_apply_patch_path_noise(path: &str) -> &str {
	let path = strip_path_stars(path);
	strip_path_stars(path_after_label(path).map_or(path, str::trim_start))
}

/// Split the last `#TAG` suffix off a path, if any.
fn split_header_tag(body: &str) -> Option<(&str, &str)> {
	body.trim_end().rsplit_once('#')
}

/// Whether a short non-path tag is a placeholder, such as `#AUTO` or `#????`.
fn is_placeholder_tag(tag: &str) -> bool {
	if tag.len() > 16 * char::MAX_LEN_UTF8 {
		return false;
	}
	let mut chars = tag.chars();
	chars.by_ref().take(16).all(is_placeholder_tag_char) && chars.next().is_none()
}

/// Whether a character is allowed in a stand-in snapshot tag.
const fn is_placeholder_tag_char(c: char) -> bool {
	!c.is_whitespace() && !matches!(c, '#' | '.' | '/' | '\\' | ':' | '[' | ']')
}

/// Parsed edits, optional file operation, and parser warnings for one section.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parsed {
	pub edits:    Vec<Edit>,
	pub file_op:  Option<FileOp>,
	pub warnings: Vec<String>,
}

#[derive(Debug, Clone)]
struct RawSection {
	path:        String,
	file_hash:   Option<String>,
	diff:        String,
	interleaved: bool,
	/// Some authored header for this path held a placeholder instead of a tag.
	placeholder: bool,
	/// First `diff` row (1-indexed) of each same-path section merged in.
	boundaries:  Vec<u32>,
}

/// One target file section with a lazily memoized parsed body.
#[derive(Debug)]
pub struct PatchSection {
	pub path:      String,
	pub file_hash: Option<String>,
	pub diff:      String,
	parsed:        OnceCell<Result<Parsed, String>>,
	interleaved:   bool,
	boundaries:    Vec<u32>,
}
impl PatchSection {
	/// Construct a section from its authored path, optional tag, and body.
	pub const fn new(path: String, file_hash: Option<String>, diff: String) -> Self {
		Self {
			path,
			file_hash,
			diff,
			parsed: OnceCell::new(),
			interleaved: false,
			boundaries: Vec::new(),
		}
	}

	fn from_raw(raw: RawSection) -> Self {
		Self {
			path:        raw.path,
			file_hash:   raw.file_hash,
			diff:        raw.diff,
			parsed:      OnceCell::new(),
			interleaved: raw.interleaved,
			boundaries:  raw.boundaries,
		}
	}

	/// Parse this section's body without memoizing; a merged same-path
	/// section's rows never continue the previous section's hunk.
	pub fn parse_body(&self, streaming: bool) -> Result<Parsed, ParseFailure> {
		parse_section_body(&self.diff, &self.boundaries, streaming)
	}

	/// Parse and memoize this section's body.
	pub fn parse(&self) -> Result<&Parsed, EditError> {
		let result = self.parsed.get_or_init(|| {
			let mut parsed = self.parse_body(false).map_err(|error| error.to_string())?;
			if self.interleaved && has_clipboard_edit(&parsed.edits) {
				return Err(CLIPBOARD_INTERLEAVED_SECTIONS.to_string());
			}
			if let Some(FileOp::Move { dest }) = &mut parsed.file_op {
				*dest = normalize_hashline_path(dest, None);
			}
			Ok(parsed)
		});
		match result {
			Ok(parsed) => Ok(parsed),
			Err(message) => Err(EditError::parse(message.clone())),
		}
	}

	/// Return the parsed low-level edits.
	pub fn edits(&self) -> Result<&[Edit], EditError> {
		Ok(&self.parse()?.edits)
	}

	/// Return the optional whole-file operation.
	pub fn file_op(&self) -> Result<Option<&FileOp>, EditError> {
		Ok(self.parse()?.file_op.as_ref())
	}

	/// Return parser recovery warnings.
	pub fn warnings(&self) -> Result<&[String], EditError> {
		Ok(&self.parse()?.warnings)
	}

	/// Whether any edit targets concrete source content.
	pub fn has_anchor_scoped_edit(&self) -> Result<bool, EditError> {
		Ok(self.edits()?.iter().any(|edit| match edit {
			Edit::Delete { .. } | Edit::Cut { .. } | Edit::Block { .. } => true,
			Edit::Paste { at: PasteTarget::Span { .. }, .. } => true,
			Edit::Paste { at: PasteTarget::Gap { cursor }, .. } | Edit::Insert { cursor, .. } => {
				matches!(cursor, Cursor::BeforeAnchor(_) | Cursor::AfterAnchor(_))
			},
		}))
	}

	/// Collect concrete anchor lines in ascending order without duplicates.
	pub fn collect_anchor_lines(&self) -> Result<Vec<u32>, EditError> {
		let mut lines = Vec::new();
		for edit in self.edits()? {
			match edit {
				Edit::Delete { anchor, .. } | Edit::Block { anchor, .. } => lines.push(anchor.line),
				Edit::Cut { range, .. } | Edit::Paste { at: PasteTarget::Span { range }, .. } => {
					lines.extend(range.start.line..=range.end.line);
				},
				Edit::Paste { at: PasteTarget::Gap { cursor }, .. } | Edit::Insert { cursor, .. } => {
					if let Cursor::BeforeAnchor(anchor) | Cursor::AfterAnchor(anchor) = cursor {
						lines.push(anchor.line);
					}
				},
			}
		}
		lines.sort_unstable();
		lines.dedup();
		Ok(lines)
	}

	#[must_use]
	/// Rebind this section to another path while preserving its cached parse.
	pub fn with_path(&self, path: &str) -> Self {
		let next = Self {
			path:        path.to_string(),
			file_hash:   self.file_hash.clone(),
			diff:        self.diff.clone(),
			parsed:      OnceCell::new(),
			interleaved: self.interleaved,
			boundaries:  self.boundaries.clone(),
		};
		if let Some(parsed) = self.parsed.get() {
			let _ = next.parsed.set(parsed.clone());
		}
		next
	}
}

/// A parsed multi-file hashline patch.
#[derive(Debug)]
pub struct Patch {
	pub sections: Vec<PatchSection>,
}
/// Optional context for section splitting and headerless streaming recovery.
#[derive(Default)]
pub struct SplitOptions<'a> {
	/// Working directory used to shorten absolute header paths.
	pub cwd:  Option<&'a Path>,
	/// Target path used when a streaming body has no header yet.
	pub path: Option<&'a str>,
}
impl Patch {
	/// Split and coalesce authored file sections.
	pub fn parse(input: &str, options: &SplitOptions<'_>) -> Result<Self, EditError> {
		let raw = merge_same_path_sections(split_raw_sections(input, options)?)?;
		Ok(Self { sections: raw.into_iter().map(PatchSection::from_raw).collect() })
	}

	/// Parse exactly the first section, rejecting an empty patch.
	pub fn parse_single(input: &str, options: &SplitOptions<'_>) -> Result<PatchSection, EditError> {
		Self::parse(input, options)?
			.sections
			.into_iter()
			.next()
			.ok_or_else(|| EditError::parse("Patch input did not produce any sections."))
	}
}

/// Whether any input row is a recognizable hashline operation header.
pub fn contains_recognizable_hashline_operations(input: &str) -> bool {
	let tokenizer = Tokenizer::new();
	input
		.lines()
		.any(|line| tokenizer.is_op(line.trim_end_matches('\r')))
}

/// Path of the first section header, for input whose headers carry no ops
/// (so [`Patch::parse`] yields no sections).
pub fn first_header_path(input: &str, options: &SplitOptions<'_>) -> Option<String> {
	let input = input.strip_prefix('\u{feff}').unwrap_or(input);
	input.lines().find_map(|line| {
		let clean = unbracket_envelope_markers(line.trim_end());
		Some(parse_header_line(clean, options.cwd).ok()??.path)
	})
}

/// Byte spans of the rows the section splitter reads as file headers.
///
/// Returns `(path, header start, body start)` per header, plus the byte offset
/// where the patch ends (an envelope end or abort row, else the input's end).
/// Rows the splitter keeps as body content, such as an indented `[name]`,
/// never start a span.
pub fn header_spans(input: &str) -> (Vec<(String, usize, usize)>, usize) {
	let tokenizer = Tokenizer::new();
	let mut spans = Vec::new();
	let mut offset = 0;
	for raw in input.split_inclusive('\n') {
		let start = offset;
		offset += raw.len();
		let line = raw.strip_suffix('\n').unwrap_or(raw);
		let body_start = start + line.len();
		let line = line.strip_suffix('\r').unwrap_or(line);
		let line = if start == 0 {
			line.strip_prefix('\u{feff}').unwrap_or(line)
		} else {
			line
		};
		let clean = unbracket_envelope_markers(line.trim_end());
		if matches!(tokenizer.tokenize(clean, 0), Token::EnvelopeEnd { .. } | Token::Abort { .. }) {
			return (spans, start);
		}
		if clean.starts_with('[')
			&& let Ok(Some(header)) = parse_header_line(clean, None)
		{
			spans.push((header.path, start, body_start));
		}
	}
	(spans, input.len())
}

fn unquote(path: &str) -> &str {
	path
		.strip_circumfix('"', '"')
		.or_else(|| path.strip_circumfix('\'', '\''))
		.unwrap_or(path)
}
pub(super) fn normalize_hashline_path(raw: &str, cwd: Option<&Path>) -> String {
	let cleaned = strip_apply_patch_path_noise(unquote(raw.trim()));
	let path = Path::new(cleaned);
	let Some(cwd) = cwd else {
		return cleaned.to_owned();
	};
	// Shortening is lexical, so a rooted path counts even without a Windows
	// drive prefix (`/repo/src/a.ts` under cwd `/repo`); a prefix mismatch
	// simply fails `strip_prefix` below.
	if !path.has_root() {
		return cleaned.to_owned();
	}
	let path = lexical_normalize(path);
	let cwd = lexical_normalize(cwd);
	if let Ok(relative) = path.strip_prefix(&cwd) {
		let text = relative
			.to_string_lossy()
			.replace(std::path::MAIN_SEPARATOR, "/");
		return if text.is_empty() { ".".into() } else { text };
	}
	cleaned.to_owned()
}

fn lexical_normalize(path: &Path) -> PathBuf {
	use std::path::Component;
	let mut normalized = PathBuf::new();
	for component in path.components() {
		match component {
			Component::CurDir => {},
			Component::ParentDir => {
				normalized.pop();
			},
			other => normalized.push(other.as_os_str()),
		}
	}
	normalized
}

fn parse_header_line(line: &str, cwd: Option<&Path>) -> Result<Option<RawSection>, EditError> {
	let trimmed = unbracket_envelope_markers(line.trim_end());
	if !trimmed.starts_with('[') {
		return Ok(None);
	}
	let tokenizer = Tokenizer::new();
	if let Token::Header { path, file_hash, .. } = tokenizer.tokenize(trimmed, 0) {
		let path = normalize_hashline_path(&path, cwd);
		if path.is_empty() {
			return Err(EditError::parse("Input header \"[]\" is empty; provide a file path."));
		}
		return Ok(Some(RawSection {
			path,
			file_hash,
			diff: String::new(),
			interleaved: false,
			placeholder: false,
			boundaries: Vec::new(),
		}));
	}
	if let Some(recovered) = recover_header(trimmed, cwd) {
		return Ok(Some(recovered));
	}
	Err(EditError::parse(format!(
		"Input header must be [PATH#TAG] with a {HL_FILE_HASH_LENGTH}-hex content-hash tag; got {}.",
		json_quote(trimmed)
	)))
}

fn recover_header(line: &str, cwd: Option<&Path>) -> Option<RawSection> {
	let body = line.strip_circumfix('[', ']')?.trim();
	let body = strip_apply_patch_path_noise(body);
	if body.is_empty() {
		return None;
	}
	let (path_text, file_hash, placeholder) = match split_header_tag(body) {
		Some((path, tag)) if is_snapshot_tag(tag) => (path, Some(tag.to_ascii_uppercase()), false),
		// A placeholder is no tag: staging answers with the current tag.
		Some((path, tag)) if is_placeholder_tag(tag) => (path, None, true),
		_ => (body.trim_end(), None, false),
	};
	// Only a recovered tag disambiguates a `#` inside the path; untagged, it is
	// a malformed tag (`a.ts#1A2B copied`), not part of a file name.
	if (file_hash.is_none() && path_text.contains('#')) || header_path_has_orphan_bracket(path_text)
	{
		return None;
	}
	let path = normalize_hashline_path(path_text, cwd);
	(!path.is_empty()).then_some(RawSection {
		path,
		file_hash,
		diff: String::new(),
		interleaved: false,
		placeholder,
		boundaries: Vec::new(),
	})
}

/// Unwrap leading bracketed `apply_patch` envelope markers from a row.
///
/// Models that mix `apply_patch` framing into hashline nest the sentinel in the
/// section header (`[*** Begin Patch] [src/a.ts#1A2B]`, or unclosed as
/// `[*** Begin Patch [src/a.ts#1A2B]`) or put it alone on a bracketed row
/// (`[*** End Patch]`). Bare sentinel rows are already consumed by the
/// tokenizer, so unwrapping the bracketed shape routes it down the same path —
/// otherwise the whole row parses as one header and the edit targets a file
/// called `Begin Patch] [src/a.ts`. A row carrying no such group comes back
/// unchanged; a row that is nothing but one comes back as the bare marker for
/// the tokenizer to classify.
fn unbracket_envelope_markers(line: &str) -> &str {
	let mut rest = line;
	loop {
		let Some(inner) = rest.strip_prefix('[').map(str::trim_start) else {
			return rest;
		};
		let Some(marker) = ENVELOPE_MARKERS
			.iter()
			.find(|marker| inner.starts_with(**marker))
		else {
			return rest;
		};
		let tail = inner[marker.len()..].trim_start();
		let tail = tail.strip_prefix(']').unwrap_or(tail).trim_start();
		if tail.is_empty() {
			return marker;
		}
		rest = tail;
	}
}

fn strip_leading_blanks(input: &str) -> String {
	let input = input.strip_prefix('\u{feff}').unwrap_or(input);
	let tokenizer = Tokenizer::new();
	let mut lines: Vec<&str> = input.split('\n').collect();
	while lines.first().is_some_and(|line| {
		let clean = unbracket_envelope_markers(line.trim_end_matches('\r'));
		clean.trim().is_empty() || matches!(tokenizer.tokenize(clean, 0), Token::EnvelopeBegin { .. })
	}) {
		lines.remove(0);
	}
	lines.join("\n")
}

fn split_raw_sections(
	input: &str,
	options: &SplitOptions<'_>,
) -> Result<Vec<RawSection>, EditError> {
	let input = normalize_fallback(input, options)?;
	let stripped = strip_leading_blanks(&input);
	let lines: Vec<&str> = stripped
		.split('\n')
		.map(|line| line.strip_suffix('\r').unwrap_or(line))
		.collect();
	let first = lines.first().copied().unwrap_or("");
	if parse_header_line(first, options.cwd)?.is_none() {
		if is_unified_hunk_header(first.trim_end()) {
			return Err(EditError::parse(
				"unified-diff hunk header (`@@ -N,M +N,M @@`) is not valid in hashline. File sections \
				 start with `[path#HASH]`; use `replace`, `delete`, or `insert` ops.",
			));
		}
		let preview: String = first.chars().take(120).collect();
		return Err(EditError::parse(format!(
			"input must begin with \"[PATH#HASH]\" on the first non-blank line for anchored edits; \
			 got: {}. Example: \"[src/foo.ts#{}]\" then edit ops.",
			json_quote(&preview),
			HL_FILE_HASH_EXAMPLES[0]
		)));
	}
	let tokenizer = Tokenizer::new();
	let mut sections = Vec::new();
	let mut current: Option<RawSection> = None;
	let mut body = Vec::new();
	for line in lines {
		let clean = unbracket_envelope_markers(line.trim_end());
		match tokenizer.tokenize(clean, 0) {
			Token::EnvelopeEnd { .. } | Token::Abort { .. } => break,
			Token::EnvelopeBegin { .. } => continue,
			_ => {},
		}
		if clean.starts_with('[')
			&& let Some(header) = parse_header_line(clean, options.cwd)?
		{
			flush_section(&mut sections, &mut current, &mut body);
			current = Some(header);
			continue;
		}
		body.push(line.to_string());
	}
	flush_section(&mut sections, &mut current, &mut body);
	Ok(sections)
}
fn normalize_fallback(input: &str, options: &SplitOptions<'_>) -> Result<String, EditError> {
	let stripped = input.strip_prefix('\u{feff}').unwrap_or(input);
	for line in stripped.lines() {
		if parse_header_line(line, options.cwd)?.is_some() {
			return Ok(input.to_string());
		}
	}
	let Some(path) = options.path else {
		return Ok(input.to_string());
	};
	if !contains_recognizable_hashline_operations(input) {
		return Ok(input.to_string());
	}
	let path = normalize_hashline_path(path, options.cwd);
	if path.is_empty() {
		return Ok(input.to_string());
	}
	Ok(format!("[{path}]\n{input}"))
}
fn flush_section(
	sections: &mut Vec<RawSection>,
	current: &mut Option<RawSection>,
	body: &mut Vec<String>,
) {
	let Some(mut section) = current.take() else {
		body.clear();
		return;
	};
	if body.iter().any(|line| !line.trim().is_empty()) {
		section.diff = body.join("\n");
		sections.push(section);
	}
	body.clear();
}
fn merge_same_path_sections(sections: Vec<RawSection>) -> Result<Vec<RawSection>, EditError> {
	let mut result: Vec<RawSection> = Vec::new();
	let mut positions = HashMap::<String, usize>::new();
	let mut previous: Option<String> = None;
	for section in sections {
		if let Some(&index) = positions.get(&section.path) {
			let existing = &mut result[index];
			if let (Some(first), Some(second)) = (&existing.file_hash, &section.file_hash)
				&& first != second
			{
				return Err(EditError::parse(format!(
					"Conflicting hashline snapshot tags for {}: #{first} and #{second}. Re-read the \
					 file and retry with one current header.",
					section.path
				)));
			}
			if existing.file_hash.is_none() {
				existing.file_hash = section.file_hash;
			}
			// A placeholder never borrows another header's tag: the merged
			// section stays untagged, so it gets the current-tag reply.
			if section.placeholder || existing.placeholder {
				existing.placeholder = true;
				existing.file_hash = None;
			}
			if previous.as_deref() != Some(&section.path) {
				existing.interleaved = true;
			}
			// Merging drops this section's header; the boundary keeps the
			// parser from reading its rows as the previous hunk's body.
			let boundary = existing.diff.matches('\n').count() + 2;
			existing
				.boundaries
				.push(u32::try_from(boundary).unwrap_or(u32::MAX));
			existing.diff.push('\n');
			existing.diff.push_str(&section.diff);
			previous = Some(section.path);
			continue;
		}
		positions.insert(section.path.clone(), result.len());
		previous = Some(section.path.clone());
		result.push(section);
	}
	Ok(result)
}
