//! Content-anchored replacements. Every match refers to the original UTF-8
//! text.

use std::{borrow::Cow, iter::Peekable, str::Lines};

use super::input::PatchSection;
use crate::error::{EditError, EditResult};

pub(super) fn is_header(row: &str) -> bool {
	row == "SUB" || row.starts_with("SUB ")
}

pub(super) fn starts_section(diff: &str) -> bool {
	diff
		.trim_start_matches('\n')
		.lines()
		.next()
		.is_some_and(is_header)
}

fn literal<'a>(rows: &mut Peekable<Lines<'a>>, prefix: char) -> EditResult<Cow<'a, str>> {
	let mut next = || {
		rows
			.next_if(|row| row.starts_with(prefix))
			.map(|row| &row[1..])
	};
	let first = next().ok_or_else(|| EditError::parse("SUB needs -old then +new rows."))?;
	let mut text = Cow::Borrowed(first);
	while let Some(row) = next() {
		text.to_mut().push('\n');
		text.to_mut().push_str(row);
	}
	Ok(text)
}

fn unique_offset(source: &str, old: &str, path: &str) -> EditResult<usize> {
	let offset = source.find(old).ok_or_else(|| {
		EditError::matched(format!("SUB: no exact match in {path}. Read the target and use PUT."))
	})?;
	// `match_indices` would miss overlapping occurrences such as `aba` in
	// `ababa`.
	if source.rfind(old) != Some(offset) {
		return Err(EditError::matched(format!(
			"SUB: multiple matches in {path}. Include more text or specify a line."
		)));
	}
	Ok(offset)
}

pub(super) fn apply(section: &PatchSection, source: &str) -> EditResult<String> {
	let mut rows = section.diff.lines().peekable();
	let mut replacements = Vec::new();
	let mut spans = Vec::new();
	let mut next_start = 0;
	let starts = xutf::lines_str(source, xutf::LineEnds::Lf).map_while(|line| {
		let row = line.with_end();
		next_start += row.len();
		row.ends_with('\n').then_some(next_start)
	});
	let mut starts = std::iter::once(0).chain(starts);
	let mut line_offsets = Vec::new();
	while let Some(header) = rows.next() {
		if header.is_empty() {
			continue;
		}
		if !is_header(header) {
			return Err(EditError::parse("Do not mix SUB and numbered operations in one section."));
		}
		let old = literal(&mut rows, '-')?;
		let new = literal(&mut rows, '+')?;
		if old.trim().is_empty() || old == new {
			return Err(EditError::parse(
				"SUB needs nonblank original text and a different replacement.",
			));
		}
		let mut locate = |text: &str, base: usize| -> EditResult<()> {
			let start = base + unique_offset(text, &old, &section.path)?;
			spans.push((start, start + old.len(), replacements.len()));
			Ok(())
		};
		if let Some(numbers) = header.strip_prefix("SUB ") {
			for number in numbers.split(',') {
				let index = number
					.trim()
					.parse::<usize>()
					.ok()
					.and_then(|n| n.checked_sub(1))
					.ok_or_else(|| EditError::parse("Use positive line numbers: SUB 2,9"))?;
				// Stop at the target's end; later targets can be out of order.
				while line_offsets.len() <= index + 1 {
					let Some(start) = starts.next() else {
						break;
					};
					line_offsets.push(start);
				}
				let Some(&start) = line_offsets.get(index) else {
					return Err(EditError::matched(format!(
						"SUB: line {number} outside {}.",
						section.path
					)));
				};
				let end = line_offsets.get(index + 1).map_or(source.len(), |n| n - 1);
				locate(&source[start..end], start)?;
			}
		} else {
			locate(source, 0)?;
		}
		replacements.push(new);
	}
	spans.sort_unstable();
	let mut size = source.len();
	let mut cursor = 0;
	for &(start, end, replacement) in &spans {
		if start < cursor {
			return Err(EditError::apply("SUB targets overlap. Combine them into one replacement."));
		}
		size = size - (end - start) + replacements[replacement].len();
		cursor = end;
	}
	let mut output = String::with_capacity(size);
	cursor = 0;
	for (start, end, replacement) in spans {
		output.push_str(&source[cursor..start]);
		output.push_str(&replacements[replacement]);
		cursor = end;
	}
	output.push_str(&source[cursor..]);
	Ok(output)
}
