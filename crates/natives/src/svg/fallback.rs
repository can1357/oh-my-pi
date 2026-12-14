//! Keep a font fallback local to the text it can draw. usvg shapes a whole
//! chunk with each candidate, even across styled spans. If a ligature changes
//! the glyph count (e.g. two regional indicators become a flag), it stops at
//! the first such fallback and can leave unrelated glyphs missing.

use std::{collections::HashMap, fmt::Write};

use resvg::usvg::{
	self, Group, Node, Options, Text, TextAnchor, TextFlow, Tree, WritingMode,
	fontdb::{Database, ID},
	roxmltree,
};
use unicode_bidi::{BidiClass, Level, ParagraphBidiInfo, bidi_class};

use super::fonts::{system_cmap, unicode_glyph_index};

/// Keep usvg's fallback order and style preference. Its default resolver
/// opens the entire font file per candidate per character without mmap.
fn select(ch: char, used: &[ID], db: &Database) -> Option<ID> {
	let base = db.face(*used.first()?)?;
	db.faces()
		.find(|face| {
			!used.contains(&face.id)
				&& (face.style == base.style
					|| face.weight == base.weight
					|| face.stretch == base.stretch)
				&& system_cmap(face.id).is_some_and(|map| unicode_glyph_index(map, ch).is_some())
		})
		.map(|face| face.id)
}

pub(super) fn parse(input: &[u8], options: &mut Options<'_>) -> Result<Tree, usvg::Error> {
	options.font_resolver.select_fallback = Box::new(|ch, used, db| select(ch, used, db));
	let decoded;
	let data = if input.starts_with(&[0x1f, 0x8b]) {
		decoded = usvg::decompress_svgz(input)?;
		&decoded[..]
	} else {
		input
	};
	let source = std::str::from_utf8(data).map_err(|_| usvg::Error::NotAnUtf8Str)?;
	let tree = Tree::from_str(source, options)?;
	if !has_missing(tree.root()) {
		return Ok(tree);
	}
	Ok(repair(source, &tree, options).unwrap_or(tree))
}

fn has_missing(group: &Group) -> bool {
	group.children().iter().any(|node| match node {
		Node::Group(group) => has_missing(group),
		Node::Text(text) => missing(text).next().is_some(),
		_ => false,
	})
}

fn missing(text: &Text) -> impl Iterator<Item = &usvg::layout::PositionedGlyph> {
	text
		.layouted()
		.iter()
		.flat_map(|span| &span.positioned_glyphs)
		.filter(|glyph| glyph.id.0 == 0)
}

fn labels<'a>(group: &'a Group, out: &mut Vec<&'a Text>) {
	for node in group.children() {
		match node {
			Node::Group(group) => labels(group, out),
			Node::Text(text) => out.push(text),
			_ => {},
		}
	}
}

/// Split only at changes of fallback face, never inside a grapheme. Leave
/// neighbouring letters using the same font together for kerning and joining.
fn breaks(text: &Text, content: &str, options: &Options<'_>) -> Vec<usize> {
	let mut fonts = HashMap::new();
	for glyph in missing(text) {
		for ch in glyph.text.chars() {
			fonts
				.entry(ch)
				.or_insert_with(|| select(ch, &[glyph.font], &options.fontdb));
		}
	}
	if fonts.values().all(Option::is_none) {
		return Vec::new();
	}
	let mut cuts = Vec::new();
	let mut previous = None;
	let mut offset = 0;
	for cluster in xutf::graphemes_str(content) {
		let face = cluster.chars().find_map(|ch| fonts.get(&ch));
		if offset != 0 && face != previous {
			cuts.push(offset);
		}
		previous = face;
		offset += cluster.len();
	}
	if !cuts.is_empty() {
		preserve_bidi_runs(content, &mut cuts);
	}
	cuts
}

/// usvg resolves bidi separately for each chunk with an LTR base. Keep
/// reordered sequences intact, including spaces and nested numbers (which
/// can have an even, nonzero level). Keep explicit controls with their text.
fn preserve_bidi_runs(content: &str, cuts: &mut Vec<usize>) {
	use BidiClass::{AL, AN, FSI, LRE, LRI, LRO, PDF, PDI, R, RLE, RLI, RLO};

	let opens_scope = |class| matches!(class, LRE | RLE | LRO | RLO | LRI | RLI | FSI);
	if !content
		.chars()
		.map(bidi_class)
		.any(|class| matches!(class, R | AL | AN) || opens_scope(class))
	{
		return;
	}
	let base = Level::ltr();
	let bidi = ParagraphBidiInfo::new(content, Some(base));
	cuts.retain(|&at| {
		(bidi.levels[at - 1] == base || bidi.levels[at] == base)
			&& !opens_scope(bidi.original_classes[at - 1])
			&& !matches!(bidi.original_classes[at], PDF | PDI)
	});
}

/// Only repair directly addressable horizontal labels. A textPath, absolute
/// per-character positions, or a textLength has its own positioning contract.
fn linear(text: &Text) -> bool {
	matches!(text.chunks(), [chunk] if matches!(chunk.text_flow(), TextFlow::Linear)
		&& chunk.spans().iter().all(|span| span.text_length().is_none()))
		&& text.writing_mode() == WritingMode::LeftToRight
		&& text
			.dx()
			.iter()
			.chain(text.dy())
			.chain(text.rotate())
			.all(|&x| x == 0.0)
}

struct Anchor {
	index:    usize,
	at:       usize,
	x:        f32,
	fraction: f32,
}

fn repair(source: &str, original: &Tree, options: &Options<'_>) -> Option<Tree> {
	let xml = roxmltree::Document::parse(source).ok()?;
	let mut texts = Vec::new();
	labels(original.root(), &mut texts);
	// Most chart labels have no ID. Match repeated labels in paint order,
	// including the ones that did not need a fallback.
	let mut by_label = HashMap::new();
	for (index, &text) in texts.iter().enumerate().rev() {
		if let [chunk] = text.chunks() {
			by_label
				.entry(text.id())
				.or_insert_with(HashMap::new)
				.entry(chunk.text())
				.or_insert_with(Vec::new)
				.push(index);
		}
	}
	let mut output = String::new();
	let mut cursor = 0;
	let mut anchors = Vec::new();
	for node in xml
		.descendants()
		.filter(|n| n.has_tag_name(("http://www.w3.org/2000/svg", "text")))
	{
		if node
			.descendants()
			.any(|n| n.is_element() && n != node && !n.has_tag_name("tspan"))
		{
			continue;
		}
		let leaves = || node.descendants().filter(roxmltree::Node::is_text);
		let Some(candidates) = by_label.get_mut(node.attribute("id").unwrap_or_default()) else {
			continue;
		};
		let content: String = leaves().filter_map(|n| n.text()).collect();
		let Some(index) = candidates.get_mut(content.as_str()).and_then(Vec::pop) else {
			continue;
		};
		let text = texts[index];
		if !linear(text) || missing(text).next().is_none() {
			continue;
		}
		let cuts = breaks(text, &content, options);
		if cuts.is_empty() {
			continue;
		}
		let chunk = &text.chunks()[0];
		let y = chunk.y().unwrap_or_default();
		let mut cuts = std::iter::once(0).chain(cuts).peekable();
		let mut offset = 0;
		for leaf in leaves() {
			let range = leaf.range();
			let value = leaf.text()?;
			output.push_str(source.get(cursor..range.start)?);
			cursor = range.end;
			let end = offset + value.len();
			while offset < end {
				// An absolute y starts an independent shaping chunk without
				// resetting the pen's x. A plain tspan alone does not.
				let starts_chunk = cuts.next_if_eq(&offset).is_some();
				if starts_chunk {
					write!(output, "<tspan y=\"{y}\" text-anchor=\"start\"").ok()?;
					if offset == 0 && chunk.anchor() != TextAnchor::Start {
						anchors.push(Anchor {
							index,
							at: output.len(),
							x: chunk.x().unwrap_or_default(),
							fraction: if chunk.anchor() == TextAnchor::Middle {
								0.5
							} else {
								1.0
							},
						});
					}
					output.push('>');
				}
				let next = cuts.peek().copied().unwrap_or(end).min(end);
				for c in content.get(offset..next)?.chars() {
					match c {
						'&' => output.push_str("&amp;"),
						'<' => output.push_str("&lt;"),
						'>' => output.push_str("&gt;"),
						_ => output.push(c),
					}
				}
				if starts_chunk {
					output.push_str("</tspan>");
				}
				offset = next;
			}
		}
	}
	if cursor == 0 {
		return None;
	}
	output.push_str(&source[cursor..]);
	let measured = Tree::from_str(&output, options).ok()?;
	if anchors.is_empty() {
		return Some(measured);
	}
	// Anchor the whole line, not each chunk. Local typographic bounds use
	// the actual advances, before any parent transforms or raster scaling.
	let mut lines = Vec::new();
	labels(measured.root(), &mut lines);
	if lines.len() != texts.len() {
		return None;
	}
	let mut positioned = String::with_capacity(output.len());
	let mut start = 0;
	for anchor in anchors {
		let width = lines[anchor.index].bounding_box().width();
		positioned.push_str(&output[start..anchor.at]);
		let x = width.mul_add(-anchor.fraction, anchor.x);
		write!(positioned, " x=\"{x}\"").ok()?;
		start = anchor.at;
	}
	positioned.push_str(&output[start..]);
	Tree::from_str(&positioned, options).ok()
}

#[cfg(test)]
mod tests {
	use std::sync::Arc;

	use resvg::{
		tiny_skia,
		usvg::fontdb::{Family, Query},
	};

	use super::*;
	use crate::svg::system_font_db;

	fn render(tree: &Tree) -> tiny_skia::Pixmap {
		let size = tree.size().to_int_size();
		let mut bitmap = tiny_skia::Pixmap::new(size.width(), size.height()).unwrap();
		resvg::render(tree, tiny_skia::Transform::identity(), &mut bitmap.as_mut());
		bitmap
	}

	fn options() -> Options<'static> {
		Options { fontdb: Arc::clone(system_font_db()), ..Options::default() }
	}

	#[test]
	fn ordinary_labels_keep_their_exact_pixels() {
		let source = r#"<svg xmlns="http://www.w3.org/2000/svg" width="320" height="40">
			<text x="160" y="26" text-anchor="middle" font-size="20" font-family="sans-serif">AV office <tspan fill="red" font-weight="bold">ABC</tspan></text>
		</svg>"#;
		let original = Tree::from_str(source, &options()).unwrap();
		let actual = parse(source.as_bytes(), &mut options()).unwrap();
		assert_eq!(render(&actual).data(), render(&original).data());
	}

	#[test]
	fn missing_character_does_not_block_a_later_font_or_change_the_anchor() {
		let db = system_font_db();
		let Some(base) = db.query(&Query { families: &[Family::SansSerif], ..Query::default() })
		else {
			return; // No fonts on this host.
		};
		// Pick a real glyph outside the default sans, without requiring any
		// particular OpenType family on CI.
		let Some(ch) = ['中', '⠿', '∭', 'א', '☃', '𝛼', 'あ', 'ก', 'Ω']
			.into_iter()
			.find(|&ch| {
				system_cmap(base).is_some_and(|map| unicode_glyph_index(map, ch).is_none())
					&& select(ch, &[base], db).is_some()
			})
		else {
			return; // A single installed font cannot demonstrate a second fallback.
		};
		let mut source = String::from(
			r#"<svg xmlns="http://www.w3.org/2000/svg" width="600" height="120" font-size="20" font-family="sans-serif">"#,
		);
		for (anchor, y) in [("start", 30), ("middle", 65), ("end", 100)] {
			write!(source, r#"<text id="{anchor}" x="300" y="{y}" text-anchor="{anchor}">A&#x10FFFF; &amp; <tspan fill="red">{ch}</tspan></text>"#).unwrap();
		}
		source.push_str("</svg>");
		let tree = parse(source.as_bytes(), &mut options()).unwrap();
		for (anchor, fraction) in [("start", 0.0), ("middle", 0.5), ("end", 1.0)] {
			let Some(Node::Text(text)) = tree.node_by_id(anchor) else {
				panic!("missing {anchor} label")
			};
			let bbox = text.bounding_box();
			assert!((bbox.x() + fraction * bbox.width() - 300.0).abs() < 0.01);
			let absent: String = missing(text).map(|g| g.text.as_str()).collect();
			assert_eq!(absent, "\u{10ffff}", "only the noncharacter should be missing");
		}
		let bitmap = render(&tree);
		assert!(
			bitmap
				.pixels()
				.iter()
				.any(|p| p.red() > 0 && p.green() == 0)
		);
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn emoji_fallback_keeps_rtl_words_in_visual_order() {
		// Avenir lacks both the emoji and the RTL letters. The emoji ligature
		// stops the initial fallback, leaving the words but not the spaces
		// missing.
		for (label, first, second) in [
			("🇺🇳 صباح الخير", 'ص', 'خ'),
			("👩‍🎨 שלום עולם", 'ש', 'ע'),
			("👩‍🎨 שלום 12 עולם", 'ש', 'ע'),
			("👩‍🎨 \u{2067}שלום עולם\u{2069}", 'ש', 'ע'),
		] {
			let svg = format!(
				r#"<svg xmlns="http://www.w3.org/2000/svg" width="420" height="48"><text id="label" x="8" y="32" font-family="Avenir" font-size="24">{label}</text></svg>"#
			);
			let tree = parse(svg.as_bytes(), &mut options()).unwrap();
			let Some(Node::Text(text)) = tree.node_by_id("label") else {
				panic!("missing label: {label}")
			};
			assert!(missing(text).next().is_none(), "unresolved glyphs: {label}");
			let x = |ch: char| {
				text
					.layouted()
					.iter()
					.flat_map(|span| &span.positioned_glyphs)
					.find(|glyph| glyph.text.contains(ch))
					.unwrap()
					.transform()
					.tx
			};
			assert!(x(first) > x(second), "reversed words: {label}");
			if label.contains("12") {
				assert!(
					x(second) < x('1') && x('1') < x('2') && x('2') < x(first),
					"misplaced number: {label}"
				);
			}
		}
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn flags_and_cjk_paint_like_separately_shaped_runs() {
		let svg = |label: &str| {
			format!(
				r#"<svg xmlns="http://www.w3.org/2000/svg" width="420" height="48"><text x="8" y="32" font-family="Arial" font-size="24">{label}</text></svg>"#
			)
		};
		let reference = svg(
			r#"<tspan font-family="Apple Color Emoji">🇺🇳</tspan><tspan y="32"> </tspan><tspan y="32" font-family="Arial Unicode MS">星光</tspan><tspan y="32"> ABC</tspan>"#,
		);
		let expected = render(&Tree::from_str(&reference, &options()).unwrap());
		let actual = render(&parse(svg("🇺🇳 星光 ABC").as_bytes(), &mut options()).unwrap());
		assert!(actual.pixels().iter().any(|p| p.red() != p.blue()), "the flag lost its colour");
		assert!(actual.data() == expected.data(), "the flag displaced or replaced the label");
	}
}
