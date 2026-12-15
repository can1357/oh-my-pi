//! Sloppy edits pair a literal Find anchor with a replacement or insertion.
//! Inspection, preview and apply share one scanner for operation boundaries.

use std::{borrow::Cow, collections::HashMap, fmt::Write as _};

use super::types::{InlineSloppyRegion, Operation, OperationRewrite, Placement, SloppySection};
use crate::error::EditError;

const OPERATIONS: &str = "Use @@:find and literal old text, then @@:rep, @@:repn, @@:before or \
                          @@:after and literal new text.";

#[derive(Clone, Copy)]
enum Header<'a> {
	File(&'a str),
	Replace { all: bool },
	Find,
	Insert(Placement),
	Begin,
	End,
	CodexEnd,
}

fn header(line: &str) -> Option<Header<'_>> {
	if let Some(verb) = line.strip_prefix("@@:") {
		return Some(match verb {
			"find" => Header::Find,
			"rep" => Header::Replace { all: false },
			"repn" => Header::Replace { all: true },
			"before" => Header::Insert(Placement::Before),
			"after" => Header::Insert(Placement::After),
			"begin" => Header::Begin,
			"end" => Header::End,
			"open" => Header::File(""),
			_ => Header::File(verb.strip_prefix("open ")?.trim()),
		});
	}
	let rest = line.strip_prefix("***")?;
	let mut words = rest.split_ascii_whitespace();
	(rest.starts_with([' ', '\t'])
		&& words.next().is_some_and(|s| s.eq_ignore_ascii_case("end"))
		&& words
			.next()
			.is_some_and(|s| s.eq_ignore_ascii_case("patch"))
		&& words.next().is_none())
	.then_some(Header::CodexEnd)
}

/// A column-zero `@@:` row that names no header (`@@:mv`, `@@:replace`, a
/// bare `@@:`): a malformed directive, never file text unless escaped.
fn stray_directive(line: &str) -> bool {
	header(line).is_none()
		&& line.strip_prefix("@@:").is_some_and(|rest| {
			rest.trim().is_empty()
				|| rest.starts_with(|character: char| character.is_ascii_alphabetic())
		})
}

/// A row a body must escape to hold it as text.
fn control_row(line: &str) -> bool {
	header(line).is_some() || stray_directive(line)
}

/// One backslash quotes a control row, leaving all other backslashes literal.
fn decoded_row(row: &str) -> &str {
	if let Some(rest) = row.strip_prefix('\\')
		&& control_row(rest.trim_start_matches('\\'))
	{
		rest
	} else {
		row
	}
}

fn emit_rows(out: &mut String, text: &str) {
	for row in text.split('\n') {
		if control_row(row.trim_start_matches('\\')) {
			out.push('\\');
		}
		out.push_str(row);
		out.push('\n');
	}
}

fn all_suffix(path: &str) -> bool {
	path
		.split_whitespace()
		.next_back()
		.is_some_and(|word| word.eq_ignore_ascii_case("all"))
}

fn file_path(path: &str) -> Result<Cow<'_, str>, EditError> {
	if path.starts_with('"') {
		return serde_json::from_str::<String>(path)
			.ok()
			.filter(|path| !path.is_empty())
			.map(Cow::Owned)
			.ok_or_else(|| EditError::parse("Expected a nonempty JSON-quoted file path."));
	}
	if path.is_empty() {
		return Err(EditError::parse("Missing file target: use @@:open relative/path.ts."));
	}
	if all_suffix(path) {
		return Err(EditError::parse(
			"The file header does not take an all flag. Use @@:repn for all matches, or JSON-quote a \
			 literal path ending in all.",
		));
	}
	Ok(Cow::Borrowed(path))
}

/// The unconsumed suffix also gives exact byte spans without rebuilding lines.
#[derive(Clone, Copy)]
struct Cursor<'a>(&'a str);

impl<'a> Cursor<'a> {
	fn pop(&mut self) -> Option<&'a str> {
		if self.0.is_empty() {
			return None;
		}
		if let Some((line, rest)) = self.0.split_once('\n') {
			self.0 = rest;
			Some(line.strip_suffix('\r').unwrap_or(line))
		} else {
			Some(std::mem::take(&mut self.0))
		}
	}

	fn peek(self) -> Option<&'a str> {
		let mut copy = self;
		copy.pop()
	}

	fn take(&mut self, mut accepts: impl FnMut(&str) -> bool) -> &'a str {
		let start = *self;
		let mut next = *self;
		while let Some(line) = next.pop() {
			if !accepts(line) {
				break;
			}
			*self = next;
		}
		start.to(*self)
	}

	fn to(self, end: Self) -> &'a str {
		&self.0[..self.0.len() - end.0.len()]
	}
}

enum Body<'a> {
	Replace { anchor: &'a str, added: &'a str, all: bool },
	Insert { anchor: &'a str, added: &'a str, at: Placement },
}

/// The cursor includes the final row delimiter; remove only that delimiter.
fn raw_text(rows: &str) -> String {
	let mut text = String::with_capacity(rows.len());
	for (i, row) in rows.lines().enumerate() {
		if i != 0 {
			text.push('\n');
		}
		text.push_str(decoded_row(row));
	}
	text
}

impl Body<'_> {
	fn operation(self) -> Operation {
		match self {
			Self::Replace { anchor, added, all } => Operation {
				pattern_text: raw_text(anchor),
				rewrite: OperationRewrite::Explicit { text: raw_text(added) },
				all,
				delete: added.is_empty(),
			},
			Self::Insert { anchor, added, at } => {
				let mut text = String::with_capacity(added.len() + usize::from(!added.ends_with('\n')));
				for row in added.lines() {
					text.push_str(decoded_row(row));
					text.push('\n');
				}
				Operation {
					pattern_text: raw_text(anchor),
					rewrite:      OperationRewrite::Insert { text, at },
					all:          false,
					delete:       false,
				}
			},
		}
	}
}

fn fence(line: &str) -> bool {
	let line = line.trim_start();
	line.starts_with("```") || line.starts_with("~~~")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Pass {
	Final,
	Streaming,
	Inline,
}

/// Only the complete wire input owns its final transport terminator; the
/// slices produced by `sections` have already had it removed.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Frame {
	Payload,
	Section,
}

/// An unescaped Codex terminator closes a final payload only at EOF. Elsewhere
/// it is file text, except when it explicitly bounds an edit embedded in prose.
fn action_rows<'a>(rows: &mut Cursor<'a>, pass: Pass, frame: Frame) -> &'a str {
	if frame == Frame::Section {
		return rows.take(|row| matches!(header(row), None | Some(Header::CodexEnd)));
	}
	let start = *rows;
	loop {
		rows.take(|row| header(row).is_none());
		if pass == Pass::Inline || !matches!(rows.peek().and_then(header), Some(Header::CodexEnd)) {
			break;
		}
		let mut after = *rows;
		after.pop();
		let mut tail = after;
		tail.take(|row| row.trim().is_empty() || fence(row));
		if tail.0.is_empty() {
			break;
		}
		*rows = after;
	}
	start.to(*rows)
}

/// Consume one file's complete operations. Leave the following file/envelope
/// header untouched. At a streaming EOF, exclude an unfinished operation from
/// the body.
fn operations<'a>(
	rows: &mut Cursor<'a>,
	path: &str,
	pass: Pass,
	frame: Frame,
	mut visit: impl FnMut(Body<'a>),
) -> Result<&'a str, EditError> {
	let start = *rows;
	let mut complete = start;
	let mut number = 0;
	while let Some(line) = rows.peek() {
		let kind = header(line);
		if matches!(kind, Some(Header::File(_) | Header::End | Header::CodexEnd))
			|| (kind.is_none() && pass == Pass::Inline)
		{
			break;
		}
		rows.pop();
		number += 1;
		let problem = |why: &str| EditError::parse(format!("{path}, operation {number}: {why}"));
		if !matches!(kind, Some(Header::Find)) {
			return Err(problem(&format!("Unexpected row {line:?}. {OPERATIONS}")));
		}
		let anchor = rows.take(|row| matches!(header(row), None | Some(Header::CodexEnd)));
		// A streaming payload's unfinished last row may still grow into a
		// header.
		let open_tail = |body: &str, rows: Cursor<'_>| {
			pass == Pass::Streaming && rows.0.is_empty() && !body.ends_with('\n')
		};
		if let Some(row) = stray_row(anchor, open_tail(anchor, *rows)) {
			return Err(problem(&stray_message(row)));
		}
		let Some(action @ (Header::Replace { .. } | Header::Insert(_))) =
			rows.peek().and_then(header)
		else {
			if rows.0.is_empty() && pass == Pass::Streaming {
				break;
			}
			return Err(problem(OPERATIONS));
		};
		if anchor.is_empty() {
			return Err(problem("@@:find needs at least one raw anchor row."));
		}
		rows.pop();
		let added = action_rows(rows, pass, frame);
		if added.is_empty() && rows.0.is_empty() && pass == Pass::Streaming {
			break;
		}
		if let Some(row) = stray_row(added, open_tail(added, *rows)) {
			return Err(problem(&stray_message(row)));
		}
		match action {
			Header::Replace { all } => visit(Body::Replace { anchor, added, all }),
			Header::Insert(at) if !added.is_empty() => visit(Body::Insert { anchor, added, at }),
			Header::Insert(_) => {
				return Err(problem("An insertion needs at least one raw row of new text."));
			},
			_ => unreachable!(),
		}
		complete = *rows;
	}
	Ok(start.to(complete))
}

/// The first malformed directive row of `body`; with `open_tail`, its last
/// row is still arriving and may yet become a header.
fn stray_row(body: &str, open_tail: bool) -> Option<&str> {
	let mut rows = body.lines().peekable();
	while let Some(row) = rows.next() {
		if stray_directive(row) && !(open_tail && rows.peek().is_none()) {
			return Some(row);
		}
	}
	None
}

fn stray_message(row: &str) -> String {
	format!(
		"Unknown header row {row:?}. Headers are @@:open, @@:find, @@:rep, @@:repn, @@:before and \
		 @@:after; to keep the row as file text, prefix it with \\."
	)
}

fn preamble(input: &str) -> Cursor<'_> {
	let mut rows = Cursor(input);
	rows.take(|line| line.trim().is_empty());
	if matches!(rows.peek().and_then(header), Some(Header::Begin)) {
		rows.pop();
		rows.take(|line| line.trim().is_empty());
	}
	rows
}

fn sections<'a>(
	rows: &mut Cursor<'a>,
	pass: Pass,
	mut visit: impl FnMut(Cow<'a, str>, &'a str),
) -> Result<(), EditError> {
	while let Some(Header::File(raw)) = rows.peek().and_then(header) {
		let path = file_path(raw)?;
		rows.pop();
		let body = operations(rows, &path, pass, Frame::Payload, |_| {})?;
		if body.is_empty() && (pass != Pass::Streaming || !rows.0.is_empty()) {
			return Err(EditError::parse(format!("{path} has no complete operation. {OPERATIONS}")));
		}
		visit(path, body);
	}
	if pass != Pass::Inline
		&& matches!(rows.peek().and_then(header), Some(Header::End | Header::CodexEnd))
	{
		rows.pop();
		rows.take(|line| line.trim().is_empty() || fence(line));
		if !rows.0.is_empty() {
			return Err(EditError::parse("Unexpected text after the end of the patch."));
		}
	}
	Ok(())
}

/// Split and validate a pathful tool payload before opening or modifying any
/// file.
pub fn split_sloppy_sections(input: &str) -> Result<Vec<SloppySection>, EditError> {
	split_sloppy_sections_for_preview(input, false)
}

pub(super) fn split_sloppy_sections_for_preview(
	input: &str,
	streaming: bool,
) -> Result<Vec<SloppySection>, EditError> {
	let mut sections = all_sections(input, streaming)?;
	sections.retain(|section| !section.body.is_empty());
	Ok(sections)
}

/// Include targets whose operations have not arrived yet (for inspection).
pub(super) fn all_sections(input: &str, streaming: bool) -> Result<Vec<SloppySection>, EditError> {
	let mut results: Vec<SloppySection> = Vec::new();
	let mut slots = HashMap::new();
	let pass = if streaming {
		Pass::Streaming
	} else {
		Pass::Final
	};
	sections(&mut preamble(input), pass, |path, body| {
		let slot = *slots.entry(path.clone()).or_insert_with(|| {
			results.push(SloppySection { path: path.into_owned(), body: String::new() });
			results.len() - 1
		});
		results[slot].body.push_str(body);
	})?;
	Ok(results)
}

pub(super) fn declared_paths(input: &str) -> Vec<String> {
	let rows = preamble(input);
	let mut paths = Vec::new();
	if matches!(rows.peek().and_then(header), Some(Header::File(_))) {
		for line in rows.0.lines() {
			if let Some(Header::File(raw)) = header(line)
				&& let Ok(path) = file_path(raw)
				&& !paths.iter().any(|seen| seen == &*path)
			{
				paths.push(path.into_owned());
			}
		}
	}
	paths
}

/// A retired or foreign patch can quote a complete new-format edit as data.
/// Never lift an action out of such a payload into an executable tool call.
fn is_foreign_patch(line: &str) -> bool {
	let mut words = line.split_ascii_whitespace();
	if words.next() != Some("***") {
		return false;
	}
	match (words.next(), words.next()) {
		(Some(a), Some(b)) if a.eq_ignore_ascii_case("begin") => b.eq_ignore_ascii_case("patch"),
		(Some(a), Some(b))
			if ["edit", "update", "add", "delete"]
				.iter()
				.any(|op| a.eq_ignore_ascii_case(op)) =>
		{
			b.eq_ignore_ascii_case("file:")
		},
		_ => false,
	}
}

/// Locate standalone payloads and explicitly terminated edits embedded in
/// prose. Offsets are JS UTF-16.
pub fn extract_inline_sloppy_regions(text: &str) -> Vec<InlineSloppyRegion> {
	let mut result = Vec::new();
	if !text.contains("@@:open")
		|| text
			.lines()
			.find(|line| !line.trim().is_empty())
			.is_some_and(is_foreign_patch)
	{
		return result;
	}
	let mut rows = Cursor(text);
	let mut position = 0;
	let mut fenced = false;
	while let Some(line) = rows.peek() {
		let start = rows;
		if fence(line) {
			fenced = !fenced;
		} else if !fenced && matches!(header(line), Some(Header::File(_))) {
			let mut end = rows;
			if sections(&mut end, Pass::Inline, |_, _| {}).is_ok()
				&& (matches!(end.peek().and_then(header), Some(Header::End | Header::CodexEnd))
					|| (Cursor(text).to(start).trim().is_empty() && end.0.is_empty()))
			{
				let consumed = start.to(end);
				// Preserve an actual final blank body row ("\n\n" or CRLF
				// equivalent).
				let payload = if consumed.lines().next_back() == Some("") {
					consumed
				} else {
					consumed
						.strip_suffix("\r\n")
						.or_else(|| consumed.strip_suffix('\n'))
						.unwrap_or(consumed)
				};
				let end_position = position + consumed.encode_utf16().count();
				result.push(InlineSloppyRegion {
					start:   position,
					end:     end_position,
					payload: payload.to_owned(),
				});
				position = end_position;
				rows = end;
				continue;
			}
		}
		rows.pop();
		position += start.to(rows).encode_utf16().count();
	}
	result
}

/// Parse one file's complete operations; accepts either a section body or its
/// pathful payload.
pub fn parse_operations(input: &str, path: &str) -> Result<Vec<Operation>, EditError> {
	parse_input(input, path, Pass::Final, Frame::Payload)
}

pub(super) fn parse_section(
	input: &str,
	path: &str,
	streaming: bool,
) -> Result<Vec<Operation>, EditError> {
	parse_input(
		input,
		path,
		if streaming {
			Pass::Streaming
		} else {
			Pass::Final
		},
		Frame::Section,
	)
}

fn parse_input(
	input: &str,
	path: &str,
	pass: Pass,
	frame: Frame,
) -> Result<Vec<Operation>, EditError> {
	let mut rows = preamble(input);
	if let Some(Header::File(raw)) = rows.peek().and_then(header) {
		file_path(raw)?;
		rows.pop();
	}
	let mut result = Vec::new();
	operations(&mut rows, path, pass, frame, |body| result.push(body.operation()))?;
	if matches!(rows.peek().and_then(header), Some(Header::End | Header::CodexEnd)) {
		rows.pop();
		rows.take(|row| row.trim().is_empty() || fence(row));
	}
	if !rows.0.is_empty() {
		return Err(EditError::parse("Expected operations for a single file."));
	}
	if result.is_empty() && pass != Pass::Streaming {
		return Err(EditError::parse(OPERATIONS));
	}
	Ok(result)
}

fn header_path(path: &str) -> Cow<'_, str> {
	if path.trim() != path
		|| path.starts_with('"')
		|| path.contains(['\n', '\r'])
		|| all_suffix(path)
	{
		Cow::Owned(serde_json::to_string(path).expect("path serialization"))
	} else {
		Cow::Borrowed(path)
	}
}

/// Render a retry using only public syntax. Empty strings can represent a row;
/// only the explicit deletion flag means there are no new-side rows.
pub fn operation_payload(
	operation: &Operation,
	path: &str,
	all: bool,
	pattern_text: Option<&str>,
) -> String {
	let pattern = pattern_text.unwrap_or(&operation.pattern_text);
	let mut payload = format!("@@:open {}\n@@:find\n", header_path(path));
	emit_rows(&mut payload, pattern);
	match &operation.rewrite {
		OperationRewrite::Explicit { text } => {
			payload.push_str(if all { "@@:repn\n" } else { "@@:rep\n" });
			if !operation.delete {
				emit_rows(&mut payload, text);
			}
		},
		OperationRewrite::Insert { at, text } => {
			writeln!(payload, "{}", at.header()).expect("writing to String");
			emit_rows(&mut payload, text.strip_suffix('\n').unwrap_or(text));
		},
	}
	payload
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn retry_preserves_literal_control_rows_and_their_leading_backslashes() {
		for action in ["@@:rep", "@@:repn", "@@:after", "@@:before"] {
			let payload =
				format!("@@:open a\n@@:find\n\\@@:open b\n{action}\n\\\\@@:find\n\\*** End Patch\n");
			let ops = parse_operations(&payload, "a").unwrap();
			assert_eq!(ops[0].pattern_text, "@@:open b");
			let retry = operation_payload(&ops[0], "a", ops[0].all, None);
			assert_eq!(parse_operations(&retry, "a").unwrap(), ops);
		}
	}

	#[test]
	fn unknown_header_rows_fail_unless_still_streaming_in() {
		let payload = "@@:open a\n@@:find\nx\n@@:rep\ny\n@@:mv";
		assert!(all_sections(payload, true).is_ok());
		assert!(all_sections(payload, false).is_err());
		assert!(all_sections(&format!("{payload}\n"), true).is_err());
		assert!(all_sections("@@:open a\n@@:find\nx\n@@:\n@@:rep\ny\n", false).is_err());
	}

	#[test]
	fn retry_escapes_literal_unknown_header_rows() {
		let ops =
			parse_operations("@@:open a\n@@:find\nx\n@@:rep\n\\@@:mv b\n\\\\@@:\n", "a").unwrap();
		assert_eq!(ops[0].rewrite, OperationRewrite::Explicit { text: "@@:mv b\n\\@@:".to_owned() });
		let retry = operation_payload(&ops[0], "a", false, None);
		assert_eq!(parse_operations(&retry, "a").unwrap(), ops);
	}

	#[test]
	fn retry_keeps_one_empty_new_row_distinct_from_deletion() {
		for (body, delete) in [("\n", false), ("", true)] {
			let payload = format!("@@:open a\n@@:find\nx\n@@:repn\n{body}");
			let ops = parse_operations(&payload, "a").unwrap();
			assert_eq!(ops[0].delete, delete);
			let retry = operation_payload(&ops[0], "a", true, None);
			assert_eq!(parse_operations(&retry, "a").unwrap(), ops);
		}
	}
}
