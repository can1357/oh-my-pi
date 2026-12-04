//! Mermaid → ASCII/Unicode renderer.
//!
//! Supported diagram types (output is pinned by `fixtures/mermaid.json`):
//!
//! - Flowcharts (`graph TD` / `flowchart LR`) and state diagrams
//!   (`stateDiagram-v2`): Sugiyama-style layering onto a grid with A* edge
//!   routing ([`flowchart`]).
//! - Sequence diagrams: column-based timeline layout ([`sequence`]).
//! - Class diagrams: level-based UML layout ([`class`]).
//! - ER diagrams: grid layout with crow's-foot notation ([`er`]).
//! - XY charts: bar/line plots ([`xychart`]).
//!
//! # Example
//! ```ignore
//! let art = pi_natives::mermaid::render("graph LR\n  A --> B", &RenderOptions::default())?;
//! ```

use napi::bindgen_prelude::Error as NapiError;
use napi_derive::napi;

pub mod ansi;
pub mod canvas;
pub mod class;
pub mod er;
pub mod flowchart;
pub mod lex;
pub mod sequence;
pub mod text;
pub mod xychart;

pub use ansi::{ColorMode, Theme};
pub use flowchart::Direction;

/// Diagram source that cannot be rendered (empty input, unknown header).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseError(pub String);

impl std::fmt::Display for ParseError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str(&self.0)
	}
}

impl std::error::Error for ParseError {}

/// Rendering options; `Default` matches the TypeScript renderer's defaults.
#[derive(Clone, Debug)]
pub struct RenderOptions {
	/// `+-|>` instead of Unicode box-drawing characters.
	pub use_ascii:          bool,
	/// Horizontal spacing between nodes.
	pub padding_x:          i32,
	/// Vertical spacing between nodes.
	pub padding_y:          i32,
	/// Padding inside node boxes.
	pub box_border_padding: i32,
	/// Force the layout direction of flowcharts and state diagrams,
	/// overriding the direction in the source. Other diagram types ignore it.
	pub direction:          Option<Direction>,
	/// `None` auto-detects from the terminal environment.
	pub color_mode:         Option<ColorMode>,
	pub theme:              Theme,
}

impl Default for RenderOptions {
	fn default() -> Self {
		Self {
			use_ascii:          false,
			padding_x:          5,
			padding_y:          5,
			box_border_padding: 1,
			direction:          None,
			color_mode:         None,
			theme:              Theme::default(),
		}
	}
}

/// Diagram type, detected from the header line.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiagramKind {
	Flowchart,
	Sequence,
	Class,
	Er,
	XyChart,
}

/// Detect the diagram type from the first non-blank line of the source.
/// Anything unrecognized is treated as a flowchart (which also covers state
/// diagrams).
pub fn detect_diagram_kind(text: &str) -> DiagramKind {
	let first = text
		.trim()
		.lines()
		.next()
		.unwrap_or("")
		.trim()
		.to_lowercase();
	let starts_with_word = |prefix: &str| {
		first
			.strip_prefix(prefix)
			.is_some_and(|rest| rest.chars().next().is_none_or(|c| !word_char(c)))
	};
	if starts_with_word("xychart-beta") || starts_with_word("xychart") {
		DiagramKind::XyChart
	} else if first == "sequencediagram" {
		DiagramKind::Sequence
	} else if first == "classdiagram" {
		DiagramKind::Class
	} else if first == "erdiagram" {
		DiagramKind::Er
	} else {
		DiagramKind::Flowchart
	}
}

/// JavaScript `\w` as used by the header regex `\b` boundary.
const fn word_char(c: char) -> bool {
	c.is_ascii_alphanumeric() || c == '_'
}

/// Render Mermaid source to a multi-line ASCII/Unicode string, dispatching
/// on the detected diagram type.
///
/// # Errors
/// Flowchart/state sources with an empty body or an unrecognized header.
pub fn render(text: &str, options: &RenderOptions) -> Result<String, ParseError> {
	let config = flowchart::AsciiConfig {
		use_ascii:          options.use_ascii,
		padding_x:          options.padding_x,
		padding_y:          options.padding_y,
		box_border_padding: options.box_border_padding,
		direction:          flowchart::LayoutDirection::TD,
	};
	let mode = options.color_mode.unwrap_or_else(ansi::detect_color_mode);
	let theme = &options.theme;
	Ok(match detect_diagram_kind(text) {
		DiagramKind::XyChart => xychart::render(text, &config, mode, theme),
		DiagramKind::Sequence => sequence::render(text, &config, mode, theme),
		DiagramKind::Class => class::render(text, &config, mode, theme),
		DiagramKind::Er => er::render(text, &config, mode, theme),
		DiagramKind::Flowchart => flowchart::render(text, config, options.direction, mode, theme)?,
	})
}

/// Theme colors for [`render_mermaid_ascii`]; hex strings, all optional.
#[napi(object)]
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MermaidTheme {
	pub fg:       Option<String>,
	pub border:   Option<String>,
	pub line:     Option<String>,
	pub arrow:    Option<String>,
	pub accent:   Option<String>,
	pub bg:       Option<String>,
	pub corner:   Option<String>,
	pub junction: Option<String>,
}

/// Options for [`render_mermaid_ascii`]; every field defaults like the
/// TypeScript renderer (`useAscii: false`, paddings 5, border padding 1,
/// `colorMode: "auto"`).
#[napi(object)]
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MermaidRenderOptions {
	/// `+-|>` instead of Unicode box-drawing characters.
	pub use_ascii:          Option<bool>,
	pub padding_x:          Option<i32>,
	pub padding_y:          Option<i32>,
	pub box_border_padding: Option<i32>,
	/// Force the flowchart/state layout direction.
	#[napi(ts_type = "'TD' | 'TB' | 'LR' | 'BT' | 'RL'")]
	pub direction:          Option<String>,
	/// `auto` (or omitted) detects from the terminal environment.
	#[napi(ts_type = "'none' | 'auto' | 'ansi16' | 'ansi256' | 'truecolor' | 'html'")]
	pub color_mode:         Option<String>,
	pub theme:              Option<MermaidTheme>,
}

impl MermaidRenderOptions {
	fn resolve(self) -> napi::Result<RenderOptions> {
		let defaults = RenderOptions::default();
		let direction = match self.direction.as_deref() {
			None => None,
			Some(token) => Some(
				Direction::parse(token)
					.ok_or_else(|| NapiError::from_reason(format!("unknown direction: {token}")))?,
			),
		};
		let color_mode = match self.color_mode.as_deref() {
			None | Some("auto") => None,
			Some("none") => Some(ColorMode::None),
			Some("ansi16") => Some(ColorMode::Ansi16),
			Some("ansi256") => Some(ColorMode::Ansi256),
			Some("truecolor") => Some(ColorMode::Truecolor),
			Some("html") => Some(ColorMode::Html),
			Some(other) => return Err(NapiError::from_reason(format!("unknown color mode: {other}"))),
		};
		let mut theme = defaults.theme;
		if let Some(overrides) = self.theme {
			let MermaidTheme { fg, border, line, arrow, accent, bg, corner, junction } = overrides;
			theme.fg = fg.unwrap_or(theme.fg);
			theme.border = border.unwrap_or(theme.border);
			theme.line = line.unwrap_or(theme.line);
			theme.arrow = arrow.unwrap_or(theme.arrow);
			theme.accent = accent.or(theme.accent);
			theme.bg = bg.or(theme.bg);
			theme.corner = corner.or(theme.corner);
			theme.junction = junction.or(theme.junction);
		}
		Ok(RenderOptions {
			use_ascii: self.use_ascii.unwrap_or(defaults.use_ascii),
			padding_x: self.padding_x.unwrap_or(defaults.padding_x),
			padding_y: self.padding_y.unwrap_or(defaults.padding_y),
			box_border_padding: self
				.box_border_padding
				.unwrap_or(defaults.box_border_padding),
			direction,
			color_mode,
			theme,
		})
	}
}

/// Render Mermaid diagram text (flowchart, state, sequence, class, ER, or
/// xychart) to ASCII/Unicode art. Synchronous: callers render inside the
/// TUI compositor.
///
/// # Errors
/// Unparseable flowchart source or an unknown `direction`/`colorMode` value.
#[napi]
pub fn render_mermaid_ascii(
	text: String,
	options: Option<MermaidRenderOptions>,
) -> napi::Result<String> {
	let options = options.unwrap_or_default().resolve()?;
	render(&text, &options).map_err(|err| NapiError::from_reason(err.0))
}

#[cfg(test)]
mod tests {
	use std::fmt::Write;

	use super::*;

	/// Render `source` and check that every edge label in it shows whole.
	fn assert_edge_labels_intact(source: &str) -> String {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render(source, &options).unwrap();
		for label in source.split('|').skip(1).step_by(2) {
			assert!(art.contains(label), "{label} overwritten\n{art}");
		}
		art
	}

	#[test]
	fn labels_on_merged_routes_stay_apart() {
		assert_edge_labels_intact(
			"flowchart LR\nB -->|labelBH| H\nG --> I\nC --> G\nG -->|labelGH| H",
		);
	}

	#[test]
	fn labels_keep_off_subgraph_titles() {
		let art = assert_edge_labels_intact(
			"flowchart TD\nsubgraph Clients\nUI\nend\nsubgraph Services\nAPI\nend\nAPI -->|reply| \
			 UI\nUI --> API",
		);
		assert!(art.contains("Clients") && art.contains("Services"), "{art}");
	}

	/// A label whose route leaves a subgraph right before its target grows the
	/// gap past the wall instead of covering the wall or leaving its route.
	#[test]
	fn labels_grow_past_a_subgraph_wall() {
		let art = assert_edge_labels_intact("flowchart LR\nsubgraph S0\nN0\nend\nN0 -->|q04| N3");
		let row = art.lines().find(|line| line.contains("N0")).expect(&art);
		assert!(
			matches!(
				(row.find('┼'), row.find("q04"), row.find('►')),
				(Some(wall), Some(label), Some(head)) if wall < label && label < head
			),
			"{art}"
		);
	}

	/// A label never covers a wall its route runs along.
	#[test]
	fn labels_keep_off_walls_along_their_route() {
		let options = RenderOptions {
			color_mode: Some(ColorMode::None),
			padding_x: 1,
			padding_y: 1,
			..RenderOptions::default()
		};
		let art = render(
			"flowchart LR\nsubgraph S0\nA\nC\nend\nA -->|0| C\nB -->|1| C\nA -->|2| D\nB -->|3| D\nC \
			 -->|4| A\nD -->|5| B",
			&options,
		)
		.unwrap();
		let wall = art
			.lines()
			.rev()
			.find(|line| !line.trim().is_empty())
			.expect(&art);
		assert!(wall.trim().chars().all(|c| "└┘─┴┬┼".contains(c)), "{art}");
	}

	/// Its own arrowhead, another edge's, or a tee.
	#[test]
	fn labels_keep_off_arrowheads_and_tees() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art =
			render("flowchart LR\nN5 -->|q01| N6\nN5 -->|q03| N6\nN1 -->|q04| N3", &options).unwrap();
		let heads = art.chars().filter(|c| "►◄▲▼".contains(*c)).count();
		assert_eq!(heads, 3, "an arrowhead is hidden\n{art}");
		let art = render("flowchart TD\nN3 -->|q04| N5\nN3 --> N4\nN1 --> N5", &options).unwrap();
		assert!(art.contains("q04") && art.contains('┤'), "{art}");
	}

	/// A label takes the cells drawn between its segment's ends: a back edge's
	/// short stem into its target holds only the arrowhead, so the label goes
	/// on the run below the boxes and the target box keeps its width.
	#[test]
	fn labels_keep_off_short_stems() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render("flowchart LR\nA --> B\nB -->|yes| A", &options).unwrap();
		assert_eq!(art.matches(['►', '◄', '▲', '▼']).count(), 2, "an arrowhead is hidden\n{art}");
		assert!(art.contains("─yes─"), "{art}");
		assert!(art.contains("│ A ├"), "{art}");
	}

	#[test]
	fn labels_leave_ports_on_the_box_border() {
		let art = assert_edge_labels_intact(
			"flowchart TD\nN1 -->|q00| N2\nN1 --> N2\nN0 --> N2\nN1 --> N2\nN0 --> N2\nN0 --> N2\nN0 \
			 -->|q08| N2\nN0 -->|q10 some longer text| N2",
		);
		// The repeated edge leaves N0 on the row below its label, on the
		// right wall, not partway across the box interior.
		let mut rows = art.lines().skip_while(|row| !row.contains("N0"));
		let node = rows.next().unwrap();
		let left = node[..node.find("N0").unwrap()].trim_end().chars().count();
		let right = node.chars().skip(left).position(|c| c == '│').unwrap();
		let port: String = rows
			.next()
			.unwrap()
			.chars()
			.skip(left)
			.take(right + 1)
			.collect();
		assert_eq!(port.trim_start(), "├", "{art}");
	}

	#[test]
	fn labels_try_another_run_before_covering_an_arrow() {
		let art = assert_edge_labels_intact(
			"flowchart TD\nN3 --- N2\nN1 -.-> N2\nN3 --> N3\nN2 --> N3\nN1 <-->|q04 some longer \
			 text| N3\nN0 --> N2\nN2 -.->|q07 some longer text| N3",
		);
		assert_eq!(art.matches(['►', '◄', '▲', '▼']).count(), 5, "{art}");
	}

	#[test]
	fn labels_fit_beside_an_obstructed_straight_edge() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render(
			"flowchart LR\nN5 ==>|q00 some longer text| N6\nN6 -->|q03 top<br/>r03 low| N7\nN6 --> \
			 N5\nN2 --> N6\nN1 --> N3\nN6 --- N6",
			&options,
		)
		.unwrap();
		assert!(art.contains("q00 some longer text"), "{art}");
		assert_eq!(art.matches(['►', '◄', '▲', '▼']).count(), 5, "{art}");
	}

	#[test]
	fn subgraph_title_keeps_the_incoming_arrow_visible() {
		let art = assert_edge_labels_intact(
			"flowchart TD\nsubgraph S0\nN2\nN3\nN4\nend\nsubgraph S1\nN7\nN8\nend\nN0 -->|q00 some \
			 longer text| N3\nN5 -->|q01 some longer text| N2\nN5 --> N6\nN8 --> N4\nN5 --> N8\nN7 \
			 --> N5\nN4 -->|q10| N5",
		);
		assert!(art.contains("S0"), "{art}");
		assert_eq!(art.matches(['►', '◄', '▲', '▼']).count(), 7, "{art}");
	}

	/// A label holding a space with a combining mark takes the one cell it is
	/// measured in, not two, so it leaves the arrowhead after it.
	#[test]
	fn labels_with_combining_marks_keep_their_width() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render("flowchart LR\nN0 -->|a04 \u{301}b| N1", &options).unwrap();
		assert!(art.contains("a04 \u{301}b") && art.contains('►'), "{art}");
	}

	/// A cell holding a space with a combining mark is label text, so a later
	/// label drawn over it does not replace it.
	#[test]
	fn labels_with_combining_marks_keep_their_cells() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art =
			render("flowchart LR\nA --> B\nC -->|a \u{301}b| D\nB -->|xxx| D", &options).unwrap();
		assert!(art.contains("a \u{301}b"), "{art}");
	}

	#[test]
	fn moved_labels_leave_stuck_labels_intact() {
		assert_edge_labels_intact(
			"flowchart LR\nN0 -->|q00| N1\nN0 -->|q01 some longer text| N2\nN2 -->|q02| N3\nN1 --> \
			 N2\nN1 -->|q06 some longer text| N3",
		);
	}

	/// A run demoted for needing a node widened still beats a stroke another
	/// route shares.
	#[test]
	fn demoted_label_run_still_beats_a_shared_stroke() {
		let options = RenderOptions {
			color_mode: Some(ColorMode::None),
			padding_x: 2,
			padding_y: 3,
			..RenderOptions::default()
		};
		let art = render("flowchart TD\nA --> A\nD ---|qbx| B\nD --- C", &options).unwrap();
		let mut rows = art.lines().skip_while(|row| !row.contains("qbx"));
		let label = rows.next().expect(&art);
		let col = label[..label.find("qbx").unwrap()].chars().count() + 1;
		// The label is on the stem into B, not the stroke shared with A's loop.
		let mut rows = rows.skip_while(|row| row.chars().nth(col) == Some('│'));
		assert_eq!(rows.next().and_then(|row| row.chars().nth(col)), Some('─'), "{art}");
		assert_eq!(rows.nth(1).and_then(|row| row.chars().nth(col)), Some('B'), "{art}");
	}

	#[test]
	fn moved_label_leaves_the_junction_visible() {
		let art = assert_edge_labels_intact(
			"flowchart LR\nB --> E\nA --> B\nC -->|q1 some longer text| D\nB -->|q2| D",
		);
		let mut rows = art.lines().skip_while(|r| !r.contains("q2"));
		assert!(rows.next().unwrap().contains('┴'), "{art}");
		assert!(rows.next().unwrap().contains("q1 some longer text"), "{art}");
	}

	#[test]
	fn moved_labels_keep_a_gap_to_other_labels() {
		let art = assert_edge_labels_intact(
			"flowchart LR\nN6 -.->|q00 some longer text| N4\nN5 <--> N6\nN6 <-->|q03| N7\nN3 ==> \
			 N6\nN5 ---|q08| N7",
		);
		let (_, after) = art.split_once("q08").unwrap();
		let (gap, _) = after.split_once("q03").unwrap();
		assert!(!gap.is_empty() && gap.chars().all(|c| c == '─'), "{art}");
	}

	#[test]
	fn forced_label_keeps_arrowheads_visible() {
		let art = assert_edge_labels_intact(
			"flowchart LR\nN2 --> N4\nN0 --> N2\nN3 -->|q02 some longer text| N4\nN5 ==> N3\nN1 <--> \
			 N3\nN0 -.->|q06 some longer text| N3\nN4 -.-> N3",
		);
		assert!(art.contains(" N4 │◄"), "{art}");
		assert_eq!(art.matches(['►', '◄', '▲', '▼']).count(), 7, "{art}");
	}

	#[test]
	fn label_beside_its_route_keeps_other_stems_intact() {
		let art = assert_edge_labels_intact(
			"flowchart TD\nN0 --> N3\nN1 --> N3\nN2 -->|q02| N3\nN1 --> N3\nN1 --> N3\nN1 --> N3\nN2 \
			 -->|q07 some longer text| N3\nN0 --> N1",
		);
		let mut rows = art.lines().rev().skip_while(|r| !r.contains("q07"));
		let text = rows.next().unwrap();
		let cell = text[..text.find("q07").unwrap()].chars().count();
		let route = rows.next().unwrap();
		assert!(matches!(route.chars().nth(cell), Some('─')), "{art}");
		assert!(route.contains('┴') && text[..text.find("q07").unwrap()].contains('│'), "{art}");
	}

	#[test]
	fn multiline_label_only_widens_for_its_longest_row() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let chart = |label| render(&format!("flowchart LR\nA -->|{label}| B"), &options).unwrap();
		let width = |s: &str| s.lines().map(|l| l.chars().count()).max().unwrap();
		let multi = chart("abc<br/>def<br/>ghi");
		assert_eq!(width(&multi), width(&chart("abc")), "{multi}");
		let row = |text| multi.lines().position(|l| l.contains(text));
		let first = row("abc").unwrap();
		assert_eq!([row("def"), row("ghi")], [Some(first + 1), Some(first + 2)], "{multi}");
	}

	/// Where other routes run along a label's segment, the label takes the
	/// stretch only its own route draws.
	#[test]
	fn labels_keep_off_shared_route_stretches() {
		let art = assert_edge_labels_intact(
			"flowchart LR\nU[User] -->|login| A[Auth]\nA -->|token| G[Gateway]\nG -->|read| \
			 D[(DB)]\nG -->|publish| Q[[Queue]]\nQ -->|consume| W[Worker]\nW -->|write| D\nW \
			 -->|notify| U\nA -->|denied| U",
		);
		// notify and read share the bottom row between their two junctions.
		let row = art.lines().find(|r| r.contains("notify")).unwrap();
		let stretches: Vec<&str> = row.split('┴').collect();
		assert_eq!(stretches.len(), 3, "{art}");
		assert!(stretches[1].chars().all(|c| c == '─'), "{art}");
		// Each label sits mid-way along its own stretch, not at its near end.
		for (stretch, label) in [(stretches[0], "notify"), (stretches[2], "read")] {
			let (left, right) = stretch.split_once(label).expect(&art);
			let before = left.chars().rev().take_while(|&c| c == '─').count();
			let after = right.chars().take_while(|&c| c == '─').count();
			assert!(before.abs_diff(after) <= 1, "{label}: {before} and {after}\n{art}");
		}
	}

	/// Labels taller than the gaps between ranks: making room for them stays
	/// bounded, and every row of every label shows.
	#[test]
	fn tall_labels_show_every_row() {
		let edges = [
			"N1 ---", "N0 -.->", "N0 -->", "N2 -->", "N0 -->", "N2 <-->", "N0 ---", "N1 -->",
			"N0 ==>", "N3 -->",
		];
		let targets = ["N2", "N2", "N1", "N0", "N2", "N3", "N1", "N2", "N1", "N0"];
		let mut source = String::from("flowchart LR\nsubgraph S0\nN0\nend\nsubgraph S1\nN1\nend\n");
		source.push_str("subgraph S2\nN2\nend\n");
		for (i, (edge, to)) in edges.iter().zip(targets).enumerate() {
			let label = vec![format!("q{i:02} xxxxxx"); 16].join("<br/>");
			writeln!(source, "{edge}|{label}| {to}").unwrap();
		}
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render(&source, &options).unwrap();
		let route = |c: Option<char>| c.is_some_and(|c| "─━┄┌┐└┘├┤┬┴┼".contains(c));
		let mut on_route = 0;
		for i in 0..edges.len() {
			let text = format!("q{i:02} xxxxxx");
			assert_eq!(art.matches(&text).count(), 16, "q{i:02}\n{art}");
			// Text set apart from every route reads as no edge's.
			on_route += usize::from(art.lines().any(|line| {
				line.match_indices(&text).any(|(at, _)| {
					route(line[..at].chars().next_back())
						&& route(line[at + text.len()..].chars().next())
				})
			}));
		}
		assert!(on_route * 2 > edges.len(), "{on_route} labels on a route\n{art}");
	}

	/// Redrawing to make room for labels does not push an empty subgraph,
	/// and the canvas with it, further down each time.
	#[test]
	fn empty_subgraph_leaves_no_blank_rows_below() {
		let mut source =
			String::from("flowchart TD\nsubgraph S0\nsubgraph S1\nN0\nend\nsubgraph E\nend\nend\n");
		for i in 0..6 {
			let there = vec![format!("q{i} xxxxxxxxxx"); 4].join("<br/>");
			let back = vec![format!("r{i} xxxxxxxxxx"); 4].join("<br/>");
			writeln!(source, "N0 -->|{there}| N1\nN1 -->|{back}| N0").unwrap();
		}
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render(&source, &options).unwrap();
		assert!(art.lines().last().is_some_and(|row| !row.trim().is_empty()), "{art}");
	}

	/// The earlier edge's label shows, as before labels could move.
	#[test]
	fn stuck_labels_overlap_in_edge_order() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art =
			render("flowchart LR\nN0 --> N2\nN4 -->|q3| N1\nN2 -->|q4long| N1", &options).unwrap();
		assert!(art.contains("q3"), "q3 overwritten\n{art}");
	}

	#[test]
	fn moved_labels_keep_route_crossings_visible() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let source = "flowchart LR\nC --> A\nB --> C\nC --> A\nA --> B\nC -->|q5| A";
		let art = render(source, &options).unwrap();
		assert!(art.contains("q5") && art.contains('┼'), "{art}");
	}

	/// A label on a run another route shares, in the same or another line
	/// style, moves to the stretch its own route alone draws: below the fork,
	/// above its arrowhead.
	#[test]
	fn labels_move_off_runs_routes_share() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		for (arrow, bend) in [("-->", "├───┐"), ("-.->", "└───┐")] {
			let source = format!("flowchart TD\nC --> A\nB --> A\nB {arrow}|q| C");
			let art = render(&source, &options).unwrap();
			let lines: Vec<&str> = art.lines().collect();
			let q = lines.iter().position(|line| line.contains('q')).unwrap();
			let head = lines[q + 1].trim_start().starts_with('▼');
			assert!(lines[q - 1].trim() == bend && head, "{art}");
		}
	}

	/// A label keeps off another route's straight stroke beside its own line,
	/// whether that line runs across or down.
	#[test]
	fn labels_keep_other_routes_visible() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render("flowchart LR\nD --> D\nD -->|q1<br/>below| B", &options).unwrap();
		assert!(art.contains("q1") && art.contains("below"), "{art}");
		let mut stem = art.lines().skip_while(|r| !r.contains(" D "));
		let junction = stem.next().unwrap().chars().position(|c| c == '┬').unwrap();
		assert_eq!(stem.next().unwrap().chars().nth(junction), Some('│'), "{art}");
		let art =
			render("flowchart TD\nA -->|hello| B\nB --> A\nB --> A\nB --> A", &options).unwrap();
		let lines: Vec<&str> = art.lines().collect();
		let head = lines.iter().position(|line| line.contains('▲')).unwrap();
		let column = lines[head].chars().position(|c| c == '▲').unwrap();
		assert!(art.contains("hello"), "{art}");
		assert_eq!(lines[head + 1].chars().nth(column), Some('│'), "{art}");
	}

	/// Both crossings remain visible when another segment can hold the label.
	#[test]
	fn multiline_label_leaves_route_crossings_visible() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render(
			"flowchart TD\nC --> A\nC --> B\nA --> B\nA -->|q<br/>abcdef| C\nB --> A",
			&options,
		)
		.unwrap();
		assert!(art.contains("abcdef"), "{art}");
		assert!(art.contains('q'), "{art}");
		assert_eq!(art.matches('┼').count(), 2, "{art}");
	}

	const EDGE_GLYPHS: &str = "─│┌┐└┘├┤┬┴┼▲▼◄►┄┆";

	/// Rendered art as display cells; a wide glyph's second cell is `'\0'`.
	fn cells(art: &str) -> Vec<Vec<char>> {
		art.lines()
			.map(|line| {
				let mut row = Vec::new();
				for c in line.chars() {
					row.push(c);
					if text::char_width(c) == 2 {
						row.push('\0');
					}
				}
				row
			})
			.collect()
	}

	/// `(top, left, bottom, right)` border cells of the box whose text starts
	/// with `prefix`.
	fn node_box(grid: &[Vec<char>], prefix: &str) -> Option<(usize, usize, usize, usize)> {
		let prefix: Vec<char> = cells(prefix).remove(0);
		let (row, col) = grid.iter().enumerate().find_map(|(r, line)| {
			line
				.windows(prefix.len())
				.position(|window| window == prefix.as_slice())
				.map(|c| (r, c))
		})?;
		let line = &grid[row];
		let left = (0..col).rev().find(|&c| "│├┤".contains(line[c]))?;
		let right = (col..line.len()).find(|&c| "│├┤".contains(line[c]))?;
		let top = (0..row).rev().find(|&r| grid[r].get(left) == Some(&'┌'))?;
		let bottom = (row..grid.len()).find(|&r| grid[r].get(left) == Some(&'└'))?;
		Some((top, left, bottom, right))
	}

	/// Check that the box of the node whose text starts with `prefix` has whole
	/// borders (tees only where an edge leaves or meets it from outside) and
	/// holds `label` intact and no edge glyph; return the arrowheads pointing
	/// into it.
	fn assert_clean_box(art: &str, prefix: &str, label: &str) -> usize {
		let grid = cells(art);
		let (top, left, bottom, right) =
			node_box(&grid, prefix).unwrap_or_else(|| panic!("no box for {prefix}:\n{art}"));
		let at = |r: usize, c: usize| grid.get(r).and_then(|line| line.get(c)).copied();
		let corners = [at(top, left), at(top, right), at(bottom, left), at(bottom, right)];
		assert_eq!(corners, [Some('┌'), Some('┐'), Some('└'), Some('┘')], "{prefix} corners:\n{art}");
		for c in left + 1..right {
			assert!("─┴".contains(at(top, c).unwrap()), "{prefix} top border:\n{art}");
			assert!("─┬".contains(at(bottom, c).unwrap()), "{prefix} bottom border:\n{art}");
		}
		let mut inside = String::new();
		for r in top + 1..bottom {
			assert!("│┤".contains(at(r, left).unwrap()), "{prefix} left wall:\n{art}");
			assert!("│├".contains(at(r, right).unwrap()), "{prefix} right wall:\n{art}");
			for c in left + 1..right {
				let cell = at(r, c).unwrap();
				assert!(!EDGE_GLYPHS.contains(cell), "edge glyph inside {prefix}:\n{art}");
				inside.push(cell);
			}
		}
		let squash = |s: &str| {
			s.replace("<br/>", "")
				.chars()
				.filter(|c| !c.is_whitespace() && *c != '\0')
				.collect::<String>()
		};
		assert_eq!(squash(&inside), squash(label), "{prefix} label:\n{art}");
		let mut arrowheads = 0;
		for c in left + 1..right {
			arrowheads += usize::from(top > 0 && at(top - 1, c) == Some('▼'));
			arrowheads += usize::from(at(bottom + 1, c) == Some('▲'));
		}
		for r in top + 1..bottom {
			arrowheads += usize::from(left > 0 && at(r, left - 1) == Some('►'));
			arrowheads += usize::from(at(r, right + 1) == Some('◄'));
		}
		arrowheads
	}

	/// Two back edges into a top-rank node of a graph that also fans out:
	/// neither may cut through the nodes or merge into the other, and each
	/// ends in its own arrowhead (top-down and left-to-right).
	#[test]
	fn back_edges_route_around_nodes_into_their_own_arrowheads() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let nodes = ["judge", "ladder", "more", "stop", "confirm", "next"];
		let source = "flowchart TD\nG[judge] --> L[ladder]\nG --> M[more]\nG --> S[stop]\nL --> \
		              C[confirm]\nL --> M\nM --> G\nC --> N[next]\nN --> G";
		for direction in ["TD", "LR"] {
			let art = render(&source.replacen("TD", direction, 1), &options).unwrap();
			for label in nodes {
				let arrowheads = assert_clean_box(&art, label, label);
				if label == "judge" {
					assert_eq!(arrowheads, 2, "{direction}: an edge into judge has no arrowhead\n{art}");
				}
			}
		}
	}

	/// Wide CJK node text, multi-line nodes and long edge labels.
	#[test]
	fn labeled_back_edges_keep_node_text_and_edge_labels_intact() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let source = "flowchart TD
  G[一次レビューの判定 10:30] -->|承認 ≥ 2 かつ未解決 = 0 かつ差分 ≤ +400| L[本番版と検証版の比較 \
		              1,024件]
  G -->|1 ≤ 承認 < 2| M[同じ環境でテストを追加<br/>夜間ジョブで数千〜一万件]
  G -->|承認 < 1| S[α版は直す余地が少ない<br/>リリースを止めて報告・別の案を検討]
  L -->|差分が誤差ではない かつ 本番版が劣らない| C[最適な設定で確認<br/>検証環境の結果と build \
		              v512 に]
  L -->|届かない| M
  M --> G
  C --> N[採用した版を次の基準にして 2 回目のレビュー]
  N --> G";
		let nodes = [
			("一次レ", "一次レビューの判定 10:30"),
			("本番版と", "本番版と検証版の比較 1,024件"),
			("同じ環", "同じ環境でテストを追加<br/>夜間ジョブで数千〜一万件"),
			("α版", "α版は直す余地が少ない<br/>リリースを止めて報告・別の案を検討"),
			("最適な", "最適な設定で確認<br/>検証環境の結果と build v512 に"),
			("採用し", "採用した版を次の基準にして 2 回目のレビュー"),
		];
		let edge_labels = [
			"承認 ≥ 2 かつ未解決 = 0 かつ差分 ≤ +400",
			"1 ≤ 承認 < 2",
			"承認 < 1",
			"差分が誤差ではない かつ 本番版が劣らない",
			"届かない",
		];
		for direction in ["TD", "LR"] {
			let art = render(&source.replacen("TD", direction, 1), &options).unwrap();
			for (prefix, label) in nodes {
				let arrowheads = assert_clean_box(&art, prefix, label);
				if prefix == "一次レ" {
					assert_eq!(arrowheads, 2, "{direction}: a back edge has no arrowhead\n{art}");
				}
			}
			for label in edge_labels {
				assert!(art.contains(label), "{direction}: {label} overwritten\n{art}");
			}
		}
	}

	/// A back edge whose source also has a forward edge must leave the
	/// source's fan-out bundle, which can only enter a target from above.
	#[test]
	fn back_edge_leaves_its_sources_fan_out() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render("flowchart TD\nA --> B\nB --> C\nB --> A", &options).unwrap();
		assert_eq!(assert_clean_box(&art, "A", "A"), 1, "{art}");
		assert_eq!(assert_clean_box(&art, "B", "B"), 1, "{art}");
		assert_eq!(assert_clean_box(&art, "C", "C"), 1, "{art}");
	}

	/// Two back edges into a top node stay unbundled, yet the source with
	/// forward edges still fans them out through one exit, apart from its back
	/// edge.
	#[test]
	fn fan_out_stays_apart_from_its_sources_back_edge() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art =
			render("flowchart TD\nA --> B\nB --> C\nC --> D\nC --> E\nB --> A\nC --> A", &options)
				.unwrap();
		assert_eq!(assert_clean_box(&art, "A", "A"), 2, "{art}");
		assert_eq!(assert_clean_box(&art, "D", "D"), 1, "{art}");
		assert_eq!(assert_clean_box(&art, "E", "E"), 1, "{art}");
		assert_clean_box(&art, "C", "C");
		let grid = cells(&art);
		let (top, left, bottom, right) = node_box(&grid, "C").unwrap();
		let at = |r: usize, c: usize| grid.get(r).and_then(|line| line.get(c)).copied();
		let (exit, start, step) = (top + 1..bottom)
			.flat_map(|r| [(r, right + 1, 1), (r, left.wrapping_sub(1), -1)])
			.find(|&(r, c, _)| at(r, c) == Some('─'))
			.unwrap();
		let mut c = start;
		while at(exit, c) == Some('─') {
			c = c.wrapping_add_signed(step);
		}
		assert!(
			matches!(at(exit, c), Some('┘' | '┐' | '└' | '┌')),
			"back edge from C shares its line:\n{art}"
		);
		let column = (left + 1..right)
			.find(|&c| at(bottom + 1, c) == Some('│'))
			.unwrap();
		let mut r = bottom + 1;
		while at(r, column) == Some('│') {
			r += 1;
		}
		assert!(
			matches!(at(r, column), Some('├' | '┤' | '┴' | '┼')),
			"no shared exit below C:\n{art}"
		);
	}

	/// Edges inside a left-to-right subgraph on the top row of a top-down
	/// graph all end on row zero, so they cannot be bundled either.
	#[test]
	fn top_row_edges_in_a_sideways_subgraph_stay_out_of_bundles() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art =
			render("flowchart TD\nsubgraph S\ndirection LR\nA --> C\nB --> C\nend", &options).unwrap();
		assert_clean_box(&art, "A", "A");
		assert_clean_box(&art, "B", "B");
		assert_eq!(assert_clean_box(&art, "C", "C"), 2, "{art}");
	}

	#[test]
	fn bundled_edges_stay_aligned_with_mixed_width_borders() {
		let source = "graph TD\nA --> B[Order Service]\nA --> C\nB --> D[[Queue]]\nB --> E\nD --> E";
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render(source, &options).unwrap();
		assert!(art.contains("Order Service") && art.contains("Queue"), "{art}");
		assert!(!art.contains("│▼"), "arrowhead must align with its incoming line:\n{art}");
		assert!(!art.contains("┬┬"), "shared exits must attach at the same border column:\n{art}");
	}

	#[test]
	fn zero_width_entities_do_not_shift_node_borders() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render("flowchart TD\nA[\"a&ZeroWidthSpace;b#8203;c\"]", &options).unwrap();
		assert!(art.lines().any(|line| line.contains("│ abc │")), "{art}");
		assert!(!art.contains('\u{200b}'), "{art}");
	}

	#[test]
	fn parallel_edges_keep_separate_routes_and_labels() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		for source in [
			"flowchart LR\nA -->|first label| B\nA -.->|second label| B",
			"flowchart TD\nA -->|first label| B\nA -.->|second label| B",
			"flowchart LR\nA -->|first label| B\nB -.->|second label| A",
		] {
			let art = render(source, &options).unwrap();
			assert!(art.contains("first label") && art.contains("second label"), "{art}");
		}

		let is_arrowhead = |c: char| matches!(c, '►' | '◄' | '▲' | '▼');
		for source in [
			"flowchart LR\nA --> B\nA -.-> B",
			// Same style and unlabeled: TD would otherwise bundle the pair.
			"flowchart TD\nA --> B\nA --> B",
			"flowchart LR\nA --> B\nB -.-> A",
		] {
			let art = render(source, &options).unwrap();
			assert_eq!(art.chars().filter(|&c| is_arrowhead(c)).count(), 2, "{art}");
			assert!(
				art.lines()
					.all(|line| line.chars().filter(|&c| is_arrowhead(c)).count() < 2),
				"each edge must end on its own route:\n{art}"
			);
		}
	}

	/// A label on the sibling edge must not widen the source's border column,
	/// or the side edge would start past the drawn border (#16730).
	#[test]
	fn side_edge_starts_on_border_when_sibling_label_spans_it() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art =
			render("flowchart LR\nC[Signed in?] -->|no| D[Cognito]\nC -->|yes| E[App]", &options)
				.unwrap();
		assert!(
			art.lines()
				.any(|line| line.contains("│ Signed in? ├─no─►│ Cognito │")),
			"{art}"
		);
	}

	/// #16773: a rerouted parallel edge keeps clear of the other edges at both
	/// of its nodes, whatever the declaration order and layout direction.
	#[test]
	fn rerouted_parallel_edge_keeps_clear_of_sibling_edges() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let edges = [
			"X[Client] --> A[Gateway]",
			"A -->|first parallel| B[Service B]",
			"B -->|branch a| D[Target D]",
			"B -->|longer branch b| E[Target E]",
			"A -->|forward request| C[Service C]",
			"F[Caller] --> G[Proxy] --> C",
			"A -.->|second parallel| B",
		];
		let source = |direction: &str, order: &[usize]| {
			let lines: Vec<&str> = order.iter().map(|&i| edges[i]).collect();
			format!("flowchart {direction}\n{}", lines.join("\n"))
		};
		let arrowheads = |art: &str| art.chars().filter(|c| "►◄▲▼".contains(*c)).count();
		let labels =
			["first parallel", "second parallel", "branch a", "longer branch b", "forward request"];

		for direction in ["LR", "TD"] {
			let art = render(&source(direction, &[0, 1, 2, 3, 4, 5, 6]), &options).unwrap();
			// The parallel edge declared right after its twin, before the edges
			// it has to avoid, routes the same.
			let reordered = render(&source(direction, &[0, 1, 6, 2, 3, 4, 5]), &options).unwrap();
			assert_eq!(art, reordered, "declaration order changed the {direction} layout");
			for label in labels {
				assert!(art.contains(label), "{direction}: {label} overwritten\n{art}");
			}
			assert_eq!(arrowheads(&art), 8, "{direction}: an arrowhead was overwritten\n{art}");
		}

		let lr = render(&source("LR", &[0, 1, 2, 3, 4, 5, 6]), &options).unwrap();
		// Both parallel edges leave Gateway's top border with their own tee, and
		// the solid sibling edges keep solid stems.
		assert!(lr.contains("┌────┴─┴──┐"), "{lr}");
		assert!(lr.contains("├─forward request►"), "{lr}");
		assert!(lr.contains("▲ │"), "{lr}");
		// TD moves stems by a row: the dotted edge's tee and arrowhead sit on a
		// box side wall, not on a corner row.
		let td = render(&source("TD", &[0, 1, 2, 3, 4, 5, 6]), &options).unwrap();
		let (_, after) = td.split_once("first parallel").unwrap();
		let (stem, _) = after.split_once('┤').unwrap();
		assert!(!stem.is_empty() && stem.chars().all(|c| c == '─'), "{td}");
		assert!(td.contains("┄┄┄┄┤                 │"), "{td}");
		assert!(td.contains("│◄┄"), "{td}");
	}

	/// A parallel edge whose only clear route runs outside the first row of
	/// nodes takes that corridor instead of the sibling edge's port.
	#[test]
	fn parallel_edge_uses_outer_corridor_to_reach_a_free_port() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render("flowchart LR\nA --> B\nB --> E\nA --> C\nA -.-> B", &options).unwrap();
		// The dotted edge leaves A's top border; A --> C keeps A's bottom port
		// and a solid stem.
		assert!(art.lines().any(|line| line == "┌─┴─┐     ┌───┐     ┌───┐"), "{art}");
		let below_a: Vec<&str> = art
			.lines()
			.skip_while(|line| !line.starts_with("└─┬─┘"))
			.collect();
		assert!(below_a.len() > 1 && below_a.iter().all(|line| !line.contains('┆')), "{art}");
	}

	/// A corridor reserved for parallel edges that no route uses adds no rows.
	#[test]
	fn unused_outer_corridor_adds_no_blank_rows() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render("flowchart LR\nA --> B\nA -.-> B", &options).unwrap();
		assert!(art.lines().next().is_some_and(|line| line.starts_with('┌')), "{art}");
	}

	/// Stems of repeated edges moved aside off a box's port stop short of its
	/// corner, whatever the box's border and center sizes; an arrowhead into the
	/// box may line up with the corner, a cell outside it, where nodes have
	/// spacing.
	#[test]
	fn shifted_stems_stay_off_box_corners() {
		let render_with = |source: &str, box_border_padding| {
			let options = RenderOptions {
				color_mode: Some(ColorMode::None),
				box_border_padding,
				..RenderOptions::default()
			};
			render(source, &options).unwrap()
		};
		let heads = |art: &str| art.matches(['▲', '▼', '◄', '►']).count();
		let art = render_with("flowchart LR\nN5 --- N4\nN1 --> N5\nN5 --> N1", 1);
		// N5's head lines up with its corner, outside the helper's columns.
		assert_eq!(assert_clean_box(&art, "N5", "N5"), 0, "{art}");
		assert_eq!(assert_clean_box(&art, "N1", "N1"), 1, "{art}");
		let lines: Vec<&str> = art.lines().collect();
		let bottom = lines
			.iter()
			.position(|line| line.starts_with("└───┬┘"))
			.expect(&art);
		assert_eq!(lines[bottom + 1].chars().nth(5), Some('▲'), "{art}");
		assert_eq!(heads(&art), 2, "{art}");
		// With no spacing on one axis, moved stems keep node text and heads.
		let touching = |padding_x, padding_y, source: &str| {
			let options = RenderOptions {
				color_mode: Some(ColorMode::None),
				padding_x,
				padding_y,
				box_border_padding: 0,
				..RenderOptions::default()
			};
			render(source, &options).unwrap()
		};
		let short_stems = "flowchart TD\nN0 -.-> N2\nN2 --> N3\nN1 ==> N3\nN1 <--> N2\nN2 --> \
		                   N3\nN1 -.-> N2\nN2 -.-> N3";
		for (padding_x, padding_y) in [(0, 0), (5, 0)] {
			let art = touching(padding_x, padding_y, short_stems);
			for name in ["N0", "N1", "N2", "N3"] {
				assert!(art.contains(name), "{art}");
			}
			assert_eq!(heads(&art), 5, "{art}");
		}
		// At `padding_x` 0 a moved corner can hit the next point and lose a head.
		let fan = "flowchart TD\nN0 --> N1\nN0 --> N1\nN0 --> N2\nN0 --> N1\nN0 --> N1\nN0 --> \
		           N1\nN1 --> N2\nN0 --> N2\nN1 --> N2";
		let art = touching(0, 5, fan);
		assert_eq!(heads(&art), 5, "{art}");
		// A box with an empty label keeps a center cell for its port.
		let art = render_with("flowchart LR\nA[\"\"] --- B[\"\"]\nC[\"\"] --> A\nA --> C", 0);
		assert!(art.lines().any(|line| line.starts_with("└┬┘")), "{art}");
		assert_eq!(heads(&art), 2, "{art}");
		// Side ports of boxes with a one-row center.
		let art = render_with("flowchart TD\nA --> B\nA --> B\nA --> B\nA --> B", 0);
		assert_eq!(assert_clean_box(&art, "A", "A"), 0, "{art}");
		assert_eq!(assert_clean_box(&art, "B", "B"), 3, "{art}");
		// Subroutine borders are two cells wide: C's two bottom stems still fit.
		let art = render_with(
			"flowchart LR\nB[[B]]\nC[[C]]\nC -.-> B\nC -.-> A\nC <--> B\nB --> C\nC <--> A",
			0,
		);
		assert!(art.contains("╟▲▲╢"), "{art}");
		assert_eq!(heads(&art), 7, "{art}");
	}

	/// At a padding of 1, a route beside the boxes still gets a column, and the
	/// start head of a stem with no room to draw stays on its port instead of
	/// inside the box.
	#[test]
	fn compact_padding_keeps_routes_and_heads_outside_boxes() {
		let render_padded = |source: &str, padding_x, padding_y| {
			let options = RenderOptions {
				color_mode: Some(ColorMode::None),
				padding_x,
				padding_y,
				..RenderOptions::default()
			};
			render(source, &options).unwrap()
		};
		let charts = [
			("flowchart TD\nA <--> B\nA <--> B", ['A', 'B'].as_slice(), 4),
			("flowchart TD\nA <--> B\nA <--> B\nC --> D", ['A', 'B', 'C', 'D'].as_slice(), 5),
		];
		for (padding_x, padding_y) in [(1, 5), (1, 1)] {
			for (source, names, heads) in charts {
				let art = render_padded(source, padding_x, padding_y);
				let grid = cells(&art);
				assert_eq!(art.matches(['▲', '▼', '◄', '►']).count(), heads, "{art}");
				// The start head keeps a stem before the bend beside its box.
				assert!(art.contains("A ◄─") && art.contains("B │◄┘"), "{art}");
				for &name in names {
					// A start head may sit on a side border, so take the box from
					// its top.
					let (row, col) = grid
						.iter()
						.enumerate()
						.find_map(|(r, line)| Some((r, line.iter().position(|&c| c == name)?)))
						.expect(&art);
					let top = (0..row)
						.rev()
						.find(|&r| "─┴".contains(grid[r][col]))
						.expect(&art);
					let left = (0..col).rev().find(|&c| grid[top][c] == '┌').expect(&art);
					let right = (col..grid[top].len())
						.find(|&c| grid[top][c] == '┐')
						.expect(&art);
					let bottom = (row..grid.len())
						.find(|&r| grid[r][left] == '└')
						.expect(&art);
					for line in &grid[top + 1..bottom] {
						assert!(!line[left + 1..right].iter().any(|c| "▲▼◄►".contains(*c)), "{art}");
					}
				}
			}
		}
		// A gap above one box and below another holds a stem for each start head.
		for (padding_x, padding_y) in [(1, 1), (2, 2)] {
			let art = render_padded(
				"flowchart LR\nA <--> C\nC --> B\nA <--> B\nD <--> B",
				padding_x,
				padding_y,
			);
			let grid = cells(&art);
			let (row, col) = grid
				.iter()
				.enumerate()
				.find_map(|(r, line)| Some((r, line.iter().position(|&c| c == '▼')?)))
				.expect(&art);
			assert_eq!(grid[row - 1][col], '│', "{art}");
		}
		// With no gap between the boxes, the two heads still take two cells.
		for (use_ascii, heads) in [(true, "A<>|"), (false, "A◄►│")] {
			let options = RenderOptions {
				color_mode: Some(ColorMode::None),
				use_ascii,
				padding_x: 0,
				..RenderOptions::default()
			};
			let art = render("flowchart LR\nA <--> B", &options).unwrap();
			assert!(art.contains(heads), "{art}");
		}
	}

	/// A run that would need a node's center column widened ranks below the gap
	/// run, whose column grows even though the drawing then puts the text on
	/// D's own stem: that growth keeps two arrowheads off one cell.
	#[test]
	fn label_growth_keeps_facing_heads_apart() {
		let options = RenderOptions {
			color_mode: Some(ColorMode::None),
			padding_x: 1,
			padding_y: 5,
			..RenderOptions::default()
		};
		let art = render(
			"flowchart LR\nA --- D\nB --> D\nA --> B\nD -->|xxx| C\nD --> B\nA ==> E",
			&options,
		)
		.unwrap();
		assert_eq!(art.matches(['▲', '▼', '◄', '►']).count(), 5, "{art}");
		assert!(art.contains("xxx"), "{art}");
	}

	/// At padding_y 0, a long run that keeps its node's center still gets a row
	/// for the routes along it.
	#[test]
	fn roomy_label_runs_get_a_row() {
		let options = RenderOptions {
			color_mode: Some(ColorMode::None),
			padding_x: 0,
			padding_y: 0,
			..RenderOptions::default()
		};
		let art = render(
			"flowchart RL\nC ---|q| A\nD --> A\nB ==>|x| D\nB ---|qjxxxxxx| C\nA ---|z| B",
			&options,
		)
		.unwrap();
		assert_eq!(art.matches(['▲', '▼', '◄', '►']).count(), 2, "{art}");
		assert!(art.contains("qjxxxxxx"), "{art}");
	}

	/// At a padding of 1, a subgraph frame keeps off a box beside it and off
	/// the frame next to it, and keeps all four corners.
	#[test]
	fn compact_padding_keeps_frames_off_boxes_outside_them() {
		let charts = [
			"flowchart TD\nsubgraph S0\nA\nend\nA --> C\nB --> C",
			"flowchart TD\nsubgraph S0\nA\nend\nsubgraph S1\nB\nend\nA --> C\nB --> C",
			"flowchart LR\nsubgraph S0\nA\nB\nend\nC --> A\nC --> D",
		];
		for (padding_x, padding_y) in [(1, 5), (1, 1)] {
			let options = RenderOptions {
				color_mode: Some(ColorMode::None),
				padding_x,
				padding_y,
				..RenderOptions::default()
			};
			for source in charts {
				let art = render(source, &options).unwrap();
				// Box names are the single letters after the header line.
				let body = source.split_once('\n').unwrap().1;
				for name in ["A", "B", "C", "D"]
					.into_iter()
					.filter(|name| body.contains(name))
				{
					assert_clean_box(&art, name, name);
				}
				let grid = cells(&art);
				for title in ["S0", "S1"]
					.into_iter()
					.filter(|title| source.contains(title))
				{
					let (top, left, bottom, right) =
						node_box(&grid, title).unwrap_or_else(|| panic!("no frame for {title}:\n{art}"));
					let corners =
						[grid[top][left], grid[top][right], grid[bottom][left], grid[bottom][right]];
					assert_eq!(corners, ['┌', '┐', '└', '┘'], "{title} corners:\n{art}");
				}
			}
		}
	}

	/// A frame stacked under another keeps the title rows above its box at
	/// the default padding, as the upper frame does.
	#[test]
	fn stacked_frames_keep_their_title_rows() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art =
			render("flowchart LR\nsubgraph S0\nN2\nend\nsubgraph S1\nN0\nend\nN0 --> N1", &options)
				.unwrap();
		let grid = cells(&art);
		let top = |name: &str| {
			node_box(&grid, name)
				.unwrap_or_else(|| panic!("no {name}:\n{art}"))
				.0
		};
		assert_eq!(top("N0") - top("S1"), top("N2") - top("S0"), "{art}");
	}

	/// At padding 1 a route through the gap a frame needs runs beside the
	/// frame's wall, not along it.
	#[test]
	fn compact_padding_keeps_routes_off_frame_walls() {
		let options = RenderOptions {
			padding_x: 1,
			padding_y: 1,
			color_mode: Some(ColorMode::None),
			..RenderOptions::default()
		};
		let art =
			render("flowchart LR\nsubgraph S0\nN3\nend\nN1 --> N0\nN1 --> N2", &options).unwrap();
		let grid = cells(&art);
		let (_, left, bottom, right) =
			node_box(&grid, "S0").unwrap_or_else(|| panic!("no S0:\n{art}"));
		assert!(grid[bottom][left + 1..right].iter().all(|&c| c == '─'), "{art}");
	}

	/// A subgraph title slides off an arrowhead in its row, with or without
	/// edge labels: blanking the titles shows no head they were hiding. A
	/// title too long for any empty span of its row is cut to the widest one.
	#[test]
	fn subgraph_titles_leave_arrowheads_visible() {
		let source = "flowchart TD\nsubgraph S0\nN0\nN1\nN2\nend\nsubgraph S1\nN3\nN4\nend\nN1 --> \
		              N4\nN1 --> N4\nN8 --> N7\nN3 --> N6\nN4 --> N6\nN6 --> N7\nN0 --> N3\nN2 --> \
		              N4\nN7 --> N8\nN1 --> N0\nN0 --> N1\nN4 --> N7\nN7 --> N6\nN3 --> N2";
		let blank = source
			.replace("subgraph S0", "subgraph S0 [\" \"]")
			.replace("subgraph S1", "subgraph S1 [\" \"]");
		let options = RenderOptions {
			color_mode: Some(ColorMode::None),
			padding_x: 1,
			padding_y: 1,
			..RenderOptions::default()
		};
		let heads = |source: &str| {
			let art = render(source, &options).unwrap();
			(art.matches(['▲', '▼', '◄', '►']).count(), art)
		};
		let ((titled, art), (blanked, _)) = (heads(source), heads(&blank));
		assert_eq!(titled, blanked, "{art}");
		// Too long for the empty span beside the head, or for any: never
		// inside the box under the title row.
		for (name, shown) in [("TT", "TT"), ("TTTTT", "TTTT"), ("TTTTTT", "TTTT")] {
			let (cut, art) = heads(&source.replace("subgraph S1", &format!("subgraph S1 [{name}]")));
			assert_eq!(cut, blanked, "{art}");
			assert!(art.contains(shown) && !art.contains(&format!("{shown}T")), "{art}");
			let grid = cells(&art);
			let (top, left, bottom, right) = node_box(&grid, "N4").expect(&art);
			assert!(
				grid[top..=bottom]
					.iter()
					.all(|r| !r[left..=right].contains(&'T')),
				"{art}"
			);
		}
	}

	/// A long label on a two-column segment into a box fits between the
	/// corner and the arrowhead instead of running over the box.
	#[test]
	fn label_on_short_segment_keeps_box_and_arrowhead() {
		let art = assert_edge_labels_intact(
			"flowchart TD\nN2 --> N3\nN2 -->|q03 some longer text| N3\nN0 --> N3\nN2 -->|q06 some \
			 longer text| N3",
		);
		assert_eq!(assert_clean_box(&art, "N3", "N3"), 3, "{art}");
	}

	/// The repeated N1 → N3 edge, routed around the first one, used to jog
	/// sideways twice on its way up. It now runs straight: the art has 17
	/// corners (12 of them on boxes) instead of 21, and every box stays whole.
	#[test]
	fn repeated_edge_drops_needless_bends() {
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = render("flowchart LR\nN2 --> N3\nN1 --> N3\nN1 --> N3", &options).unwrap();
		assert_eq!(art.matches(['┌', '┐', '└', '┘']).count(), 17, "{art}");
		assert_eq!(assert_clean_box(&art, "N3", "N3"), 3, "{art}");
		assert_eq!(assert_clean_box(&art, "N2", "N2"), 0, "{art}");
		assert_eq!(assert_clean_box(&art, "N1", "N1"), 0, "{art}");
	}

	/// One case of `fixtures/mermaid.json`: the exact output (or error
	/// message) for a source and option set. Originally captured from the
	/// TypeScript renderer; flowchart layouts have since been re-baselined
	/// after the Sugiyama layering work, so the file is the golden spec of
	/// this module's output rather than TS parity.
	#[derive(serde::Deserialize)]
	struct Fixture {
		name:    String,
		source:  String,
		options: MermaidRenderOptions,
		output:  Option<String>,
		error:   Option<String>,
	}

	fn first_difference(expected: &str, actual: &str) -> String {
		let mut report = String::new();
		for (i, (e, a)) in expected.split('\n').zip(actual.split('\n')).enumerate() {
			if e != a {
				let _ = writeln!(report, "  line {}:\n    expected {e:?}\n    actual   {a:?}", i + 1);
				break;
			}
		}
		let (el, al) = (expected.split('\n').count(), actual.split('\n').count());
		if el != al {
			let _ = writeln!(report, "  line count: expected {el}, actual {al}");
		}
		report
	}

	/// Compare rendered art against the reviewed diagram gallery.
	///
	/// Filter with `MERMAID_FIXTURE=<name substring>`; show changed art with
	/// `MERMAID_DUMP=1`.
	#[test]
	fn matches_golden_fixtures() {
		let fixtures: Vec<Fixture> =
			serde_json::from_str(include_str!("../../fixtures/mermaid.json")).unwrap();
		let filter = std::env::var("MERMAID_FIXTURE").ok();
		let dump = std::env::var_os("MERMAID_DUMP").is_some();
		let mut failures = String::new();
		let mut ran = 0;
		for fixture in fixtures {
			if filter
				.as_ref()
				.is_some_and(|f| !fixture.name.contains(f.as_str()))
			{
				continue;
			}
			ran += 1;
			let options = fixture.options.resolve().unwrap();
			let actual = render(&fixture.source, &options);
			match (&fixture.output, &fixture.error, actual) {
				(Some(expected), _, Ok(actual)) if *expected == actual => {},
				(Some(expected), _, Ok(actual)) => {
					let _ = write!(
						failures,
						"[{}] output differs\n{}",
						fixture.name,
						first_difference(expected, &actual)
					);
					if dump {
						let _ = writeln!(failures, "--- expected\n{expected}\n--- actual\n{actual}\n---");
					}
				},
				(Some(_), _, Err(err)) => {
					let _ = writeln!(failures, "[{}] unexpected error: {err}", fixture.name);
				},
				(None, Some(expected), Err(err)) if *expected == err.0 => {},
				(None, Some(expected), Err(err)) => {
					let _ = writeln!(
						failures,
						"[{}] error differs\n  expected {expected:?}\n  actual   {:?}",
						fixture.name, err.0
					);
				},
				(None, Some(expected), Ok(_)) => {
					let _ = writeln!(failures, "[{}] expected error {expected:?}", fixture.name);
				},
				(None, None, _) => unreachable!("fixture without output or error"),
			}
		}
		assert!(ran > 0, "no fixtures matched");
		assert!(failures.is_empty(), "{ran} fixtures\n{failures}");
	}
}
