//! Reconstruct Markdown blocks from positioned PDF text. Geometry is measured
//! in viewport points and gap thresholds in ems, independent of page scale.

use std::fmt::Write as _;

use smallvec::SmallVec;
use stencil_pdf::{
	PageViewport, PdfDocument, PdfError, Result, TextContent, TextDir, ViewportParams,
};

use super::PdfMarkdownResult;

pub(super) fn convert(document: PdfDocument) -> Result<PdfMarkdownResult> {
	if document.num_pages() == 0 {
		return Err(PdfError::InvalidPdf("document contains no pages".into()));
	}
	let mut result = PdfMarkdownResult {
		markdown:            String::new(),
		title:               document.metadata().title,
		page_count:          document.num_pages() as u32,
		pages_needing_ocr:   Vec::new(),
		has_encoding_issues: false,
	};
	for number in 1..=result.page_count {
		let page = document.get_page(number as usize)?;
		let text = page.text_content_uncached()?;
		let mut bad = text.unmapped_glyphs;
		let mut readable = 0;
		for ch in text.items.iter().flat_map(|item| item.str.chars()) {
			if ch.is_whitespace() {
				continue;
			}
			if ch.is_control()
				|| matches!(ch, '\u{fffd}' | '\u{e000}'..='\u{f8ff}' | '\u{f0000}'..='\u{ffffd}' | '\u{100000}'..='\u{10fffd}')
			{
				bad += 1;
			} else {
				readable += 1;
			}
		}
		result.has_encoding_issues |= bad != 0;
		// A sparse but clean text layer is useful. Flag missing/garbled layers
		// for OCR, not every page with an isolated missing glyph.
		if readable == 0 || bad > readable / 3 {
			result.pages_needing_ocr.push(number);
		}
		if readable == 0 {
			continue;
		}
		let out = &mut result.markdown;
		if !out.is_empty() {
			out.push_str("\n\n");
		}
		let _ = write!(out, "<!-- Page {number} -->");
		write_page(out, &text, page.viewport(ViewportParams::default()));
	}
	Ok(result)
}

struct Span<'a> {
	text:  &'a str,
	order: usize,
	x:     f32,
	right: f32,
	y:     f32,
	size:  f32,
}

struct Row<'a> {
	spans: &'a [Span<'a>],
	cells: SmallVec<[&'a [Span<'a>]; 1]>,
}

impl Row<'_> {
	fn aligned(&self, other: &Self) -> bool {
		self.cells.len() > 1
			&& self.cells.len() == other.cells.len()
			&& other.spans[0].y - self.spans[0].y <= self.spans[0].size * 3.0
			&& list_prefix(self.spans[0].text.trim()).is_none()
			&& list_prefix(other.spans[0].text.trim()).is_none()
			&& self.cells.iter().zip(&other.cells).all(|(a, b)| {
				(a[0].x - b[0].x).abs() <= a[0].size
					|| (a.last().unwrap().right - b.last().unwrap().right).abs() <= a[0].size
			})
	}
}

fn write_page(out: &mut String, text: &TextContent, viewport: PageViewport) {
	// Don't reorder vertical writing, rotated labels or bidi fragments by
	// ascending x: the interpreter's own run order and breaks are safer.
	if text.items.iter().any(|item| {
		let axis = (viewport.transform * item.transform).matrix2.x_axis;
		item.dir != TextDir::Ltr || axis.x <= axis.y.abs()
	}) {
		out.push_str("\n\n");
		for item in &text.items {
			out.push_str(&item.str);
			if item.has_eol {
				out.push('\n');
			}
		}
		return;
	}

	let mut spans = Vec::with_capacity(text.items.len());
	for (order, item) in text.items.iter().enumerate() {
		// Stencil inserts a synthetic space across gaps, extending the span's
		// bounding box to the next cell. Use the last inked glyph instead.
		let Some(last) = item.chars.iter().rfind(|ch| !ch.ch.is_whitespace()) else {
			continue;
		};
		let pos = viewport
			.transform
			.transform_point2(item.transform.translation);
		spans.push(Span {
			text: &item.str,
			order,
			x: pos.x,
			right: viewport.convert_to_viewport_rect(last.rect).right(),
			y: pos.y,
			size: item.height,
		});
	}
	// The lower median treats a title followed by one line as a heading.
	let median = (spans.len() - 1) / 2;
	let body = spans
		.select_nth_unstable_by(median, |a, b| a.size.total_cmp(&b.size))
		.1
		.size;
	spans.sort_unstable_by(|a, b| a.y.total_cmp(&b.y));
	let mut rows = Vec::new();
	for line in spans.chunk_by_mut(|a, b| (a.y - b.y).abs() < a.size.min(b.size) * 0.35) {
		line.sort_unstable_by(|a, b| a.x.total_cmp(&b.x).then(a.order.cmp(&b.order)));
		let cells = line
			.chunk_by(|a, b| b.x - a.right < a.size.max(b.size) * 1.5)
			.collect();
		rows.push(Row { spans: line, cells });
	}
	write_rows(out, &rows, body);
}

fn write_rows(out: &mut String, rows: &[Row<'_>], body: f32) {
	let mut flow = Flow::default();
	for group in rows.chunk_by(Row::aligned) {
		let first = &group[0];
		if group.len() == 1 {
			flow.line(out, first.spans, body);
			continue;
		}
		// Finishing the left column before starting the right one usually
		// means prose rather than a table.
		if first.cells.len() == 2 && first.cells[1][0].order > group[1].cells[0][0].order {
			for column in 0..2 {
				let mut column_flow = Flow::default();
				for row in group {
					column_flow.line(out, row.cells[column], body);
				}
			}
		} else {
			write_table(out, group);
		}
		flow = Flow::default();
	}
}

fn write_table(out: &mut String, rows: &[Row<'_>]) {
	out.push('\n');
	for (index, row) in rows.iter().enumerate() {
		out.push_str("\n|");
		for cell in &row.cells {
			out.push(' ');
			write_text(out, cell, cell[0].text.trim(), true);
			out.push_str(" |");
		}
		if index == 0 {
			out.push_str("\n|");
			for _ in &row.cells {
				out.push_str(" --- |");
			}
		}
	}
}

/// The prefix and remaining text of a list item, including markers drawn
/// separately from the text. Keep the original numbering of ordered lists.
fn list_prefix(text: &str) -> Option<(&str, &str)> {
	let (marker, rest) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
	let marker = match marker {
		"•" | "◦" | "▪" | "‣" | "●" | "–" | "-" | "+" | "*" => "-",
		_ => {
			let digits = marker.strip_suffix(['.', ')'])?;
			if digits.is_empty() || digits.len() > 9 || !digits.bytes().all(|b| b.is_ascii_digit()) {
				return None;
			}
			marker
		},
	};
	Some((marker, rest.trim_start()))
}

#[derive(Default)]
struct Flow {
	previous:    Option<(f32, f32)>,
	list_margin: Option<f32>,
}

impl Flow {
	fn line(&mut self, out: &mut String, spans: &[Span<'_>], body: f32) {
		let first = &spans[0];
		let text = first.text.trim();
		let list = list_prefix(text);
		let heading = list.is_none() && first.size >= body * 1.15;
		let new_block = self
			.previous
			.is_none_or(|(y, size)| first.y - y > size * 1.65)
			|| (list.is_none()
				&& self
					.list_margin
					.is_some_and(|x| first.x <= first.size.mul_add(0.25, x)));
		if heading || new_block || (self.list_margin.is_none() && list.is_some()) {
			self.list_margin = None;
			out.push_str("\n\n");
		} else if list.is_some() {
			out.push('\n');
		} else if !out.ends_with('-') {
			out.push(' ');
		}
		let text = if let Some((marker, rest)) = list {
			self.list_margin = Some(first.x);
			out.push_str(marker);
			out.push(' ');
			rest
		} else {
			if heading {
				out.push_str(if first.size >= body * 1.5 {
					"# "
				} else {
					"## "
				});
			}
			text
		};
		write_text(out, spans, text, false);
		self.previous = (!heading).then_some((first.y, first.size));
	}
}

fn write_text(out: &mut String, spans: &[Span<'_>], first: &str, table: bool) {
	for (index, span) in spans.iter().enumerate() {
		let text = if index == 0 {
			first
		} else {
			let prev = &spans[index - 1];
			if !out.ends_with(' ')
				&& (span.x - prev.right > span.size * 0.15
					|| prev.text.ends_with(char::is_whitespace)
					|| span.text.starts_with(char::is_whitespace))
			{
				out.push(' ');
			}
			span.text.trim()
		};
		if table && text.contains('|') {
			for ch in text.chars() {
				if ch == '|' {
					out.push('\\');
				}
				out.push(ch);
			}
		} else {
			out.push_str(text);
		}
	}
}
