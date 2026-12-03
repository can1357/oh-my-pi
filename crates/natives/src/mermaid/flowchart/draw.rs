use std::{
	borrow::Cow,
	collections::{HashMap, HashSet},
};

use super::{
	AsciiEdge, AsciiGraph, BundleKind, Dir, EdgeBundle, EdgeStyle, GridCoord, NodeId, NodeShape,
	SubgraphId,
	grid::{grid_to_drawing_coord, line_to_drawing},
	routing::{RANK_PITCH, determine_direction, edge_label_size},
	shapes::{LabelArea, ShapeDimensions, corners::corners, shape_attachment_point},
};
use crate::{
	mermaid::{
		ansi::CharRole,
		canvas::{Canvas, Cell, CellSurface, DrawingCoord, Layer, RoleCanvas, to_cells},
		text::{LABEL_SPACE, display_width, grapheme_width, split_lines},
	},
	utils::Fx,
};

/// Draw a node in the dimensions allocated to its grid cell.
pub fn draw_node(graph: &AsciiGraph, node: NodeId) -> Canvas {
	let Some(node) = graph.nodes.get(node) else {
		return Canvas::new(1, 1);
	};
	let Some(gc) = node.grid_coord else {
		return Canvas::new(1, 1);
	};
	let use_ascii = graph.config.use_ascii;
	let width = (0..2)
		.map(|i| graph.column_width.get(&(gc.x + i)).copied().unwrap_or(0))
		.sum();
	let height = (0..2)
		.map(|i| graph.row_height.get(&(gc.y + i)).copied().unwrap_or(0))
		.sum();
	let mut canvas = Canvas::new(width + 1, height + 1);

	let shape_corners = corners(node.shape, use_ascii);
	let state_start = node.shape == NodeShape::StateStart;
	let state_end = node.shape == NodeShape::StateEnd;
	let (horizontal, vertical) = if use_ascii {
		(if state_end { '=' } else { '-' }, if state_end { '‖' } else { '|' })
	} else {
		(if state_end { '═' } else { '─' }, if state_end { '║' } else { '│' })
	};
	let (top_left, top_right, bottom_left, bottom_right) = if state_end {
		if use_ascii {
			('#', '#', '#', '#')
		} else {
			('╔', '╗', '╚', '╝')
		}
	} else if state_start {
		if use_ascii {
			('+', '+', '+', '+')
		} else {
			('╭', '╮', '╰', '╯')
		}
	} else {
		(
			shape_corners.top_left,
			shape_corners.top_right,
			shape_corners.bottom_left,
			shape_corners.bottom_right,
		)
	};

	for x in 1..width {
		canvas.set(x, 0, Cell::from(horizontal));
		canvas.set(x, height, Cell::from(horizontal));
	}
	for y in 1..height {
		canvas.set(0, y, Cell::from(vertical));
		canvas.set(width, y, Cell::from(vertical));
	}
	canvas.set(0, 0, Cell::from(top_left));
	canvas.set(width, 0, Cell::from(top_right));
	canvas.set(0, height, Cell::from(bottom_left));
	canvas.set(width, height, Cell::from(bottom_right));

	let fallback;
	let label = if node.label.is_empty() {
		fallback = if state_start {
			if use_ascii { "*" } else { "●" }
		} else if state_end {
			if use_ascii { "*" } else { "◎" }
		} else {
			""
		};
		fallback
	} else {
		&node.label
	};
	let lines: Vec<&str> = split_lines(label).collect();
	let start_y = height / 2 - (lines.len() as i32 - 1).div_euclid(2);
	for (i, line) in lines.iter().enumerate() {
		let cells = to_cells(line);
		let text_x = width / 2 - (cells.len() as i32 + 1) / 2 + 1;
		for (j, cell) in cells.into_iter().enumerate() {
			let x = text_x + j as i32;
			let y = start_y + i as i32;
			if x >= 0 && x < canvas.width() && y >= 0 && y < canvas.height() {
				canvas.set(x, y, cell);
			}
		}
	}
	canvas
}

/// Outer `(width, height)` of a multi-section box: one column of padding
/// each side of the widest line, and one divider row between sections.
pub fn multi_box_size(sections: &[Vec<String>]) -> (i32, i32) {
	let max_text_width = sections
		.iter()
		.flatten()
		.map(|line| display_width(line) as i32)
		.max()
		.unwrap_or(0);
	let total_lines: i32 = sections
		.iter()
		.map(|section| section.len().max(1) as i32)
		.sum();
	(max_text_width + 4, total_lines + sections.len() as i32 - 1 + 2)
}

/// Write `cell` with `role` when `(x, y)` lies on the canvas.
pub fn set_cell(
	canvas: &mut Canvas,
	roles: &mut RoleCanvas,
	x: i32,
	y: i32,
	cell: Cell,
	role: CharRole,
) {
	if canvas.in_bounds(x, y) {
		canvas.set(x, y, cell);
		roles.set_role(x, y, role);
	}
}

/// Draw a box split into left-aligned text sections with its top-left corner
/// at `(x, y)`. Spaces inside the box are left untouched.
pub fn stamp_multi_box(
	canvas: &mut Canvas,
	roles: &mut RoleCanvas,
	sections: &[Vec<String>],
	x: i32,
	y: i32,
	use_ascii: bool,
) {
	let (box_width, box_height) = multi_box_size(sections);
	let (
		horizontal,
		vertical,
		top_left,
		top_right,
		bottom_left,
		bottom_right,
		divider_left,
		divider_right,
	) = if use_ascii {
		('-', '|', '+', '+', '+', '+', '+', '+')
	} else {
		('─', '│', '┌', '┐', '└', '┘', '├', '┤')
	};
	let (right, bottom) = (box_width - 1, box_height - 1);
	let mut cell_at = |dx: i32, dy: i32, cell: Cell, role: CharRole| {
		set_cell(canvas, roles, x + dx, y + dy, cell, role);
	};
	let mut border = |dx: i32, dy: i32, ch: char| cell_at(dx, dy, Cell::from(ch), CharRole::Border);
	border(0, 0, top_left);
	border(right, 0, top_right);
	border(0, bottom, bottom_left);
	border(right, bottom, bottom_right);
	for dx in 1..right {
		border(dx, 0, horizontal);
		border(dx, bottom, horizontal);
	}
	for dy in 1..bottom {
		border(0, dy, vertical);
		border(right, dy, vertical);
	}
	let mut row = 1;
	for (section_index, section) in sections.iter().enumerate() {
		if section_index > 0 {
			border(0, row, divider_left);
			border(right, row, divider_right);
			for dx in 1..right {
				border(dx, row, horizontal);
			}
			row += 1;
		}
		row += section.len().max(1) as i32;
	}

	let mut row = 1;
	for section in sections {
		for line in section {
			for (i, cell) in to_cells(line).into_iter().enumerate() {
				if cell.is_space() {
					continue;
				}
				// Border glyphs inside member text (`+id`, `-x`, `a|b`) take the
				// border role: box cells have always been classified by glyph.
				let role = match cell.as_char() {
					Some(
						'┌' | '┐' | '└' | '┘' | '├' | '┤' | '┬' | '┴' | '┼' | '│' | '─' | '╭' | '╮' | '╰'
						| '╯' | '+' | '-' | '|',
					) => CharRole::Border,
					_ => CharRole::Text,
				};
				cell_at(2 + i as i32, row, cell, role);
			}
			row += 1;
		}
		// Empty sections still occupy a blank row; every section is followed
		// by a divider (or the bottom border).
		row += i32::from(section.is_empty()) + 1;
	}
}

const fn drawing_direction(from: DrawingCoord, to: DrawingCoord) -> Dir {
	if from.x == to.x {
		if from.y < to.y { Dir::Down } else { Dir::Up }
	} else if from.y == to.y {
		if from.x < to.x { Dir::Right } else { Dir::Left }
	} else if from.x < to.x {
		if from.y < to.y {
			Dir::LowerRight
		} else {
			Dir::UpperRight
		}
	} else if from.y < to.y {
		Dir::LowerLeft
	} else {
		Dir::UpperLeft
	}
}

const fn line_chars(style: EdgeStyle, use_ascii: bool) -> (char, char) {
	match (style, use_ascii) {
		(EdgeStyle::Solid, false) => ('─', '│'),
		(EdgeStyle::Solid, true) => ('-', '|'),
		(EdgeStyle::Dotted, false) => ('┄', '┆'),
		(EdgeStyle::Dotted, true) => ('.', ':'),
		(EdgeStyle::Thick, false) => ('━', '┃'),
		(EdgeStyle::Thick, true) => ('=', '‖'),
	}
}

/// Draw an orthogonal line and return every coordinate written.
pub fn draw_line(
	canvas: &mut impl CellSurface,
	from: DrawingCoord,
	to: DrawingCoord,
	offset_from: i32,
	offset_to: i32,
	use_ascii: bool,
	style: EdgeStyle,
) -> Vec<DrawingCoord> {
	let dir = drawing_direction(from, to);
	let (horizontal, vertical) = line_chars(style, use_ascii);
	let mut drawn = Vec::new();
	let mut put = |x: i32, y: i32, c: char| {
		drawn.push(DrawingCoord::new(x, y));
		canvas.put(x, y, Cell::from(c));
	};

	match dir {
		Dir::Up => {
			let mut y = from.y - offset_from;
			while y >= to.y - offset_to {
				put(from.x, y, vertical);
				y -= 1;
			}
		},
		Dir::Down => {
			let mut y = from.y + offset_from;
			while y <= to.y + offset_to {
				put(from.x, y, vertical);
				y += 1;
			}
		},
		Dir::Left => {
			let mut x = from.x - offset_from;
			while x >= to.x - offset_to {
				put(x, from.y, horizontal);
				x -= 1;
			}
		},
		Dir::Right => {
			let mut x = from.x + offset_from;
			while x <= to.x + offset_to {
				put(x, from.y, horizontal);
				x += 1;
			}
		},
		Dir::UpperLeft | Dir::UpperRight | Dir::LowerLeft | Dir::LowerRight => {
			if dir == Dir::LowerRight && to.x - from.x <= 1 {
				let mut y = from.y + offset_from;
				while y <= to.y + offset_to {
					put(from.x, y, vertical);
					y += 1;
				}
				return drawn;
			}
			let right = matches!(dir, Dir::UpperRight | Dir::LowerRight);
			let down = matches!(dir, Dir::LowerLeft | Dir::LowerRight);
			let mut x = if right {
				from.x + offset_from
			} else {
				from.x - offset_from
			};
			while if right { x <= to.x } else { x >= to.x } {
				put(x, from.y, horizontal);
				x += if right { 1 } else { -1 };
			}
			let mut y = if down { from.y + 1 } else { from.y - 1 };
			let end = to.y + if down { offset_to } else { -offset_to };
			while if down { y <= end } else { y >= end } {
				put(to.x, y, vertical);
				y += if down { 1 } else { -1 };
			}
		},
		Dir::Middle => {},
	}
	drawn
}

/// Draw an edge into five independently composited layers; its label is
/// drawn later, once every route is known.
fn draw_arrow(graph: &AsciiGraph, edge: &AsciiEdge, drawing_path: &[DrawingCoord]) -> [Layer; 5] {
	if edge.path.is_empty() {
		return std::array::from_fn(|_| Layer::over(&graph.canvas));
	}
	let (path_canvas, lines_drawn, line_dirs) =
		draw_path(graph, &edge.path, drawing_path, edge.style);
	let source_shape = graph.nodes.get(edge.from).map_or_default(|node| node.shape);
	// With no gap between the boxes, both heads take the route's one port
	// cell: the start head steps a cell back, and no tee covers the end head.
	let port = lines_drawn.first().and_then(|line| line.first());
	let shared_port = edge.has_arrow_start
		&& edge.has_arrow_end
		&& port.is_some()
		&& lines_drawn.last().and_then(|line| line.last()) == port;
	let box_start_canvas = if shared_port {
		Layer::over(&graph.canvas)
	} else {
		draw_box_start(graph, &edge.path, drawing_path, source_shape)
	};
	let arrow_end_canvas = if edge.has_arrow_end {
		match (lines_drawn.last(), line_dirs.last()) {
			(Some(line), Some(&dir)) => draw_arrow_head(graph, line, dir),
			_ => Layer::over(&graph.canvas),
		}
	} else {
		Layer::over(&graph.canvas)
	};
	let arrow_start_canvas = if edge.has_arrow_start {
		match (lines_drawn.first(), line_dirs.first().copied()) {
			// A stem too short to draw leaves only its port, which takes the
			// head, pointing into the box: a cell back would be inside it.
			(Some(line), Some(_)) if line.first() == drawing_path.first() && !shared_port => {
				draw_arrow_head(graph, &line[..1], reverse_direction(edge.start_dir))
			},
			(Some(line), Some(dir)) if !line.is_empty() => {
				let first = line[0];
				let mut arrow_position = first;
				match dir {
					Dir::Right => arrow_position.x -= 1,
					Dir::Left => arrow_position.x += 1,
					Dir::Down => arrow_position.y -= 1,
					Dir::Up => arrow_position.y += 1,
					_ => {},
				}
				draw_arrow_head(graph, &[first, arrow_position], reverse_direction(dir))
			},
			_ => Layer::over(&graph.canvas),
		}
	} else {
		Layer::over(&graph.canvas)
	};
	let corners_canvas = draw_corners(graph, &edge.path, drawing_path);
	[path_canvas, box_start_canvas, arrow_end_canvas, arrow_start_canvas, corners_canvas]
}

const fn reverse_direction(dir: Dir) -> Dir {
	match dir {
		Dir::Up => Dir::Down,
		Dir::Down => Dir::Up,
		Dir::Left => Dir::Right,
		Dir::Right => Dir::Left,
		Dir::UpperLeft => Dir::LowerRight,
		Dir::UpperRight => Dir::LowerLeft,
		Dir::LowerLeft => Dir::UpperRight,
		Dir::LowerRight => Dir::UpperLeft,
		Dir::Middle => Dir::Middle,
	}
}

/// Drawing coordinates of an edge's path: [`line_to_drawing`], with stems of
/// parallel edges moved apart.
///
/// A parallel edge sharing a port with another edge moves its stem segment
/// beside that edge's stem, so the two lines, tee and arrowhead stay apart. The
/// end stem moves when another edge leaves the port it enters; the start stem
/// of a repeated edge moves when another edge already uses the port it leaves.
pub fn edge_drawing_path(graph: &AsciiGraph, edge: &AsciiEdge) -> Vec<DrawingCoord> {
	let mut coords = line_to_drawing(graph, &edge.path);
	let n = edge.path.len();
	if n < 3 || edge.from == edge.to {
		return coords;
	}
	let twins = graph
		.edges
		.iter()
		.filter(|other| edge.joins_same_pair(other))
		.count();
	if twins < 2 {
		return coords;
	}
	let mut others = graph
		.edges
		.iter()
		.filter(|other| !std::ptr::eq(*other, edge) && !other.path.is_empty());
	if others
		.clone()
		.any(|other| other.from == edge.to && other.start_dir == edge.end_dir)
	{
		shift_stem(graph, &mut coords, &edge.path, [n - 1, n - 2, n - 3], edge.end_dir);
	}
	let is_repeat = graph
		.edges
		.iter()
		.position(|other| std::ptr::eq(other, edge))
		.is_some_and(|id| {
			graph.edges[..id]
				.iter()
				.any(|other| edge.joins_same_pair(other))
		});
	if is_repeat
		&& others.any(|other| {
			(other.from == edge.from && other.start_dir == edge.start_dir)
				|| (other.to == edge.from && other.end_dir == edge.start_dir)
		}) {
		shift_stem(graph, &mut coords, &edge.path, [0, 1, 2], edge.start_dir);
	}
	coords
}

/// Move the stem segment `port`→`corner` of `path` sideways, toward `beyond`
/// (the point after the corner) so it never crosses the stem it leaves: half a
/// center column (at most 2 cells) for top and bottom ports, one row for side
/// ports, never onto the box corner. An incoming stem may line up with the
/// corner, a cell outside the box, when nodes have spacing.
fn shift_stem(
	graph: &AsciiGraph,
	coords: &mut [DrawingCoord],
	path: &[GridCoord],
	[port, corner, beyond]: [usize; 3],
	side: Dir,
) {
	let (p, c, b) = (path[port], path[corner], path[beyond]);
	// A source stem starts with a tee on the border; an incoming one stops a
	// cell outside the box. Not between touching boxes: the cell outside the
	// corner belongs to the next box, and moving a short stem's corner can push
	// the other end's head inside its box.
	let in_line = port != 0 && graph.config.padding_x > 0 && graph.config.padding_y > 0;
	match side {
		Dir::Up | Dir::Down if p.x == c.x && c.y == b.y => {
			let dir = (b.x - c.x).signum();
			let half = graph
				.column_width
				.get(&p.x)
				.copied()
				.unwrap_or(0)
				.div_euclid(2);
			let limit = room(&graph.column_width, p.x, dir, in_line);
			let dx = dir * half.clamp(1, 2).min(limit);
			coords[port].x += dx;
			coords[corner].x += dx;
		},
		Dir::Left | Dir::Right if p.y == c.y && c.x == b.x => {
			let dir = (b.y - c.y).signum();
			let dy = dir * room(&graph.row_height, p.y, dir, in_line).min(1);
			coords[port].y += dy;
			coords[corner].y += dy;
		},
		_ => {},
	}
}

/// Cells a port in the center column (or row) `at` can move toward `dir`
/// before it reaches the box corner on that side, or up to the corner's line
/// with `in_line`.
fn room(sizes: &HashMap<i32, i32>, at: i32, dir: i32, in_line: bool) -> i32 {
	let size = |i| sizes.get(&i).copied().unwrap_or(0);
	let (border, center) = (size(at - 1), size(at));
	// Offsets from the border column's start: a node box is drawn from the
	// border column's middle, `border + center` cells wide, and the port sits in
	// the center column's middle.
	let corner = border / 2 + if dir > 0 { border + center } else { 0 };
	let port = border + center / 2;
	((corner - port).abs() - i32::from(!in_line)).max(0)
}

fn draw_path(
	graph: &AsciiGraph,
	path: &[GridCoord],
	drawing_path: &[DrawingCoord],
	style: EdgeStyle,
) -> (Layer, Vec<Vec<DrawingCoord>>, Vec<Dir>) {
	let mut canvas = Layer::over(&graph.canvas);
	let mut lines = Vec::new();
	let mut directions = Vec::new();
	let Some(&first) = path.first() else {
		return (canvas, lines, directions);
	};
	let mut previous = first;
	let mut previous_drawing = drawing_path[0];
	for (&next, &next_drawing) in path[1..].iter().zip(&drawing_path[1..]) {
		if previous_drawing == next_drawing {
			previous = next;
			continue;
		}
		let dir = determine_direction(previous, next);
		let mut segment = draw_line(
			&mut canvas,
			previous_drawing,
			next_drawing,
			1,
			-1,
			graph.config.use_ascii,
			style,
		);
		if segment.is_empty() {
			segment.push(previous_drawing);
		}
		lines.push(segment);
		directions.push(dir);
		previous = next;
		previous_drawing = next_drawing;
	}
	(canvas, lines, directions)
}

/// Mark where an edge leaves its source box with a tee on the border. The
/// path's first cell is the box's border cell, so the tee goes exactly there
/// (moved with the stem, see [`edge_drawing_path`]) even when the first
/// segment is too short to draw any line cell.
fn draw_box_start(
	graph: &AsciiGraph,
	path: &[GridCoord],
	drawing_path: &[DrawingCoord],
	source_shape: NodeShape,
) -> Layer {
	let mut canvas = Layer::over(&graph.canvas);
	if graph.config.use_ascii || matches!(source_shape, NodeShape::StateStart | NodeShape::StateEnd)
	{
		return canvas;
	}
	let (Some((&first, &second)), Some(&from)) =
		(path.first().zip(path.get(1)), drawing_path.first())
	else {
		return canvas;
	};
	let tee = match determine_direction(first, second) {
		Dir::Up => '┴',
		Dir::Down => '┬',
		Dir::Left => '┤',
		Dir::Right => '├',
		_ => return canvas,
	};
	canvas.set(from.x, from.y, Cell::from(tee));
	canvas
}

const fn arrowhead_char(dir: Dir, fallback: Dir, use_ascii: bool) -> char {
	if use_ascii {
		match dir {
			Dir::Up => '^',
			Dir::Down => 'v',
			Dir::Left => '<',
			Dir::Right => '>',
			_ => match fallback {
				Dir::Up => '^',
				Dir::Down => 'v',
				Dir::Left => '<',
				Dir::Right => '>',
				_ => '*',
			},
		}
	} else {
		match dir {
			Dir::Up => '▲',
			Dir::Down => '▼',
			Dir::Left => '◄',
			Dir::Right => '►',
			Dir::UpperRight => '◥',
			Dir::UpperLeft => '◤',
			Dir::LowerRight => '◢',
			Dir::LowerLeft => '◣',
			Dir::Middle => match fallback {
				Dir::Up => '▲',
				Dir::Down => '▼',
				Dir::Left => '◄',
				Dir::Right => '►',
				Dir::UpperRight => '◥',
				Dir::UpperLeft => '◤',
				Dir::LowerRight => '◢',
				Dir::LowerLeft => '◣',
				Dir::Middle => '●',
			},
		}
	}
}

fn draw_arrow_head(graph: &AsciiGraph, line: &[DrawingCoord], fallback: Dir) -> Layer {
	let mut canvas = Layer::over(&graph.canvas);
	let (Some(&from), Some(&last)) = (line.first(), line.last()) else {
		return canvas;
	};
	let mut dir = drawing_direction(from, last);
	if line.len() == 1 || dir == Dir::Middle {
		dir = fallback;
	}
	canvas.set(last.x, last.y, Cell::from(arrowhead_char(dir, fallback, graph.config.use_ascii)));
	canvas
}

const fn corner_char(previous: Dir, next: Dir, use_ascii: bool) -> char {
	if use_ascii {
		return '+';
	}
	match (previous, next) {
		(Dir::Right, Dir::Down) | (Dir::Up, Dir::Left) => '┐',
		(Dir::Right, Dir::Up) | (Dir::Down, Dir::Left) => '┘',
		(Dir::Left, Dir::Down) | (Dir::Up, Dir::Right) => '┌',
		(Dir::Left, Dir::Up) | (Dir::Down, Dir::Right) => '└',
		_ => '+',
	}
}

fn draw_corners(graph: &AsciiGraph, path: &[GridCoord], drawing_path: &[DrawingCoord]) -> Layer {
	let mut canvas = Layer::over(&graph.canvas);
	for (index, &[first, middle, last]) in path.array_windows().enumerate() {
		let drawing = drawing_path[index + 1];
		let previous = determine_direction(first, middle);
		let next = determine_direction(middle, last);
		canvas.set(
			drawing.x,
			drawing.y,
			Cell::from(corner_char(previous, next, graph.config.use_ascii)),
		);
	}
	canvas
}

/// The label of `edge`, or `None` when it has none.
fn edge_label(
	id: usize,
	layer: usize,
	edge: &AsciiEdge,
	drawing_path: Vec<DrawingCoord>,
) -> Option<EdgeLabel<'_>> {
	let primary = edge.label_segment?;
	let fallback = edge.label_fallback;
	let line = [drawing_path[primary], drawing_path[primary + 1]];
	let bias = (edge.path.first()?.y - edge.path.last()?.y).signum();
	let lines = split_lines(&edge.text)
		.map(|line| {
			if !line.contains(' ') {
				return (Cow::Borrowed(line), display_width(line) as i32);
			}
			// Protect only lone spaces: replacing the space of a space plus
			// combining mark would split that grapheme into two cells.
			let mut text = String::with_capacity(line.len());
			let mut width = 0;
			for grapheme in xutf::graphemes_str(line) {
				if grapheme == " " {
					text.push(LABEL_SPACE);
				} else {
					text.push_str(grapheme);
				}
				width += grapheme_width(grapheme) as i32;
			}
			(Cow::Owned(text), width)
		})
		.collect::<Vec<_>>();
	let width = lines.iter().map(|line| line.1).max().unwrap_or(0);
	let run = LabelRun::new(line, width, lines.len() as i32, bias);
	Some(EdgeLabel { id, layer, path: drawing_path, lines, width, run, primary, fallback })
}

struct EdgeLabel<'a> {
	id:       usize,
	layer:    usize,
	path:     Vec<DrawingCoord>,
	primary:  usize,
	fallback: Option<usize>,
	lines:    Vec<(Cow<'a, str>, i32)>,
	width:    i32,
	run:      LabelRun,
}

impl EdgeLabel<'_> {
	/// Left column, row and width of each label line centered on `(x, y)`.
	fn spans(&self, (x, y): (i32, i32)) -> impl Iterator<Item = (i32, i32, i32)> + '_ {
		let rows = self.lines.len() as i32;
		self.lines.iter().enumerate().map(move |(i, &(_, width))| {
			(x - width.div_euclid(2), y - (rows - 1).div_euclid(2) + i as i32, width)
		})
	}

	/// The center nearest home that passes `check`, the first in search order
	/// on ties, among those at which a row of text can touch this edge at
	/// `reach` cells from it, but not nearer, with every row above `height`.
	/// Only centers nearer than the best so far are checked, and a failed
	/// check names the last center of its row that fails with it.
	fn touching(
		&self,
		reach: i32,
		height: i32,
		mut check: impl FnMut((i32, i32)) -> Result<(), (i32, i32)>,
	) -> Option<(i32, i32)> {
		let (w, h) = (self.width, self.lines.len() as i32);
		let (dx, dy) = (w / 2, (h - 1) / 2);
		let (home_x, home_y) = self.run.home;
		let mut best: Option<(i32, (i32, i32))> = None;
		for &[a, b] in self.path.array_windows().rev() {
			// Centers that put the text against the segment, before `reach`.
			let (x0, x1) = (a.x.min(b.x) - w + 1 + dx, a.x.max(b.x) + dx);
			let (y0, y1) = (a.y.min(b.y) - h + 1 + dy, a.y.max(b.y) + dy);
			let (left, right) = (x0 - reach, x1 + reach);
			for y in (y0 - reach).max(dy)..=(y1 + reach).min(height - 1 - h / 2) {
				// Nearer centers were tried at a smaller `reach`: past the first,
				// only the outer rows and the two outer columns are new.
				let whole = reach == 1 || y == y0 - reach || y == y1 + reach;
				let (mut x, step) = if whole {
					(left.max(dx), 1)
				} else {
					(left, right - left)
				};
				while x <= right {
					let distance = (x - home_x).abs() + (y - home_y).abs();
					let mut next = x + step;
					if x >= dx && best.is_none_or(|(least, _)| distance < least) {
						match check((x, y)) {
							Ok(()) => best = Some((distance, (x, y))),
							Err((_, last)) if whole => next = last + 1,
							Err(_) => {},
						}
					}
					x = next;
				}
			}
		}
		best.map(|(_, spot)| spot)
	}

	fn overlaps_node(&self, graph: &AsciiGraph, spot: (i32, i32)) -> bool {
		graph
			.nodes
			.iter()
			.filter_map(|n| n.drawing_coord.zip(n.drawing.as_ref()))
			.any(|(p, drawing)| {
				self.spans(spot).any(|(left, row, w)| {
					(p.y..p.y + drawing.height()).contains(&row)
						&& left < p.x + drawing.width()
						&& left + w > p.x
				})
			})
	}

	/// Spots on either side of the chosen run, touching its route.
	fn beside(&self) -> impl Iterator<Item = (i32, i32)> + '_ {
		let w = self.width;
		let h = self.lines.len() as i32;
		self.run.candidates(true).flat_map(move |(x, y)| {
			if self.run.vertical {
				[(x + w / 2 + 1, y), (x - (w + 1) / 2, y)]
			} else {
				[(x, y - h / 2 - 1), (x, y + (h + 1) / 2)]
			}
		})
	}
}

struct LabelRun {
	home:     (i32, i32),
	vertical: bool,
	centers:  std::ops::Range<i32>,
	line:     [(i32, i32); 2],
}

impl LabelRun {
	fn new([a, b]: [DrawingCoord; 2], width: i32, rows: i32, bias: i32) -> Self {
		let (left, right) = (a.x.min(b.x), a.x.max(b.x));
		let (top, bottom) = (a.y.min(b.y), a.y.max(b.y));
		let vertical = left == right;
		let x = left + (right - left) / 2;
		let mut y = top + (bottom - top) / 2;
		let centers = if vertical {
			y += bias * (1.max((bottom - top) / 4));
			top + 1 + (rows - 1) / 2..bottom - rows / 2
		} else if top == bottom {
			left + 1 + width / 2..right + 1 - (width - width / 2).max(1)
		} else {
			0..0
		};
		if vertical && !centers.is_empty() {
			y = y.clamp(centers.start, centers.end - 1);
		}
		Self { home: (x, y), vertical, centers, line: [(left, top), (right, bottom)] }
	}

	/// Home, then the other centers nearest first, the lower one first on ties.
	fn candidates(&self, include_home: bool) -> impl Iterator<Item = (i32, i32)> + '_ {
		let (home_x, home_y) = self.home;
		let center = if self.vertical { home_y } else { home_x };
		let reach = if self.centers.is_empty() {
			0
		} else {
			(center - self.centers.start).max(self.centers.end - 1 - center)
		};
		(include_home || self.centers.contains(&center))
			.then_some(self.home)
			.into_iter()
			.chain(
				(1..=reach)
					.flat_map(move |distance| [center - distance, center + distance])
					.filter(|c| self.centers.contains(c))
					.map(move |c| {
						if self.vertical {
							(home_x, c)
						} else {
							(c, home_y)
						}
					}),
			)
	}
}

fn node_attachment_point(graph: &AsciiGraph, node: NodeId, dir: Dir) -> Option<DrawingCoord> {
	let node = graph.nodes.get(node)?;
	let gc = node.grid_coord?;
	let width: i32 = (0..2)
		.map(|i| graph.column_width.get(&(gc.x + i)).copied().unwrap_or(0))
		.sum();
	let height: i32 = (0..2)
		.map(|i| graph.row_height.get(&(gc.y + i)).copied().unwrap_or(0))
		.sum();
	let dimensions = ShapeDimensions {
		width:        width + 1,
		height:       height + 1,
		label_area:   LabelArea { x: 0, y: 0, width: 0, height: 0 },
		grid_columns: [0, 0, 0],
		grid_rows:    [0, 0, 0],
	};
	let mut point = shape_attachment_point(node.shape, dir, &dimensions, node.drawing_coord?);
	// Edge paths run through grid cell centers; when the box is an even
	// number of cells wide (2-wide border columns), its midpoint rounds away
	// from the center of the middle column, so snap cardinal attachments to
	// the column/row the path actually uses.
	let middle = grid_to_drawing_coord(graph, GridCoord::new(gc.x + 1, gc.y + 1));
	match dir {
		Dir::Up | Dir::Down => point.x = middle.x,
		Dir::Left | Dir::Right => point.y = middle.y,
		_ => {},
	}
	Some(point)
}

fn draw_bundled_edge_segment(
	graph: &AsciiGraph,
	edge: &AsciiEdge,
	bundle: &EdgeBundle,
) -> [Layer; 5] {
	if edge.path_to_junction.is_empty() {
		return std::array::from_fn(|_| Layer::over(&graph.canvas));
	}
	let mut path_canvas = Layer::over(&graph.canvas);
	let drawing_path: Vec<DrawingCoord> = edge
		.path_to_junction
		.iter()
		.enumerate()
		.map(|(index, &coord)| {
			if bundle.kind == BundleKind::FanIn && index == 0 {
				node_attachment_point(graph, edge.from, edge.start_dir)
					.unwrap_or_else(|| grid_to_drawing_coord(graph, coord))
			} else if bundle.kind == BundleKind::FanOut && index + 1 == edge.path_to_junction.len() {
				node_attachment_point(graph, edge.to, edge.end_dir)
					.unwrap_or_else(|| grid_to_drawing_coord(graph, coord))
			} else {
				grid_to_drawing_coord(graph, coord)
			}
		})
		.collect();
	for &[from, to] in drawing_path.array_windows() {
		if from != to {
			draw_line(&mut path_canvas, from, to, 1, -1, graph.config.use_ascii, edge.style);
		}
	}

	let mut corners_canvas = Layer::over(&graph.canvas);
	for &[first, middle, last] in edge.path_to_junction.array_windows() {
		let dc = grid_to_drawing_coord(graph, middle);
		let c = corner_char(
			determine_direction(first, middle),
			determine_direction(middle, last),
			graph.config.use_ascii,
		);
		corners_canvas.set(dc.x, dc.y, Cell::from(c));
	}

	let mut box_start_canvas = Layer::over(&graph.canvas);
	if bundle.kind == BundleKind::FanIn
		&& edge.path_to_junction.len() >= 2
		&& !graph.config.use_ascii
		&& let Some(&point) = drawing_path.first()
	{
		let dir = determine_direction(edge.path_to_junction[0], edge.path_to_junction[1]);
		let c = match dir {
			Dir::Up => Some('┴'),
			Dir::Down => Some('┬'),
			Dir::Left => Some('┤'),
			Dir::Right => Some('├'),
			_ => None,
		};
		if let Some(c) = c {
			box_start_canvas.set(point.x, point.y, Cell::from(c));
		}
	}
	[
		path_canvas,
		box_start_canvas,
		Layer::over(&graph.canvas),
		Layer::over(&graph.canvas),
		corners_canvas,
	]
}

fn draw_bundle_shared_path(graph: &AsciiGraph, bundle: &EdgeBundle) -> (Layer, Layer) {
	let mut path_canvas = Layer::over(&graph.canvas);
	let mut corners_canvas = Layer::over(&graph.canvas);
	if bundle.shared_path.len() < 2 {
		return (path_canvas, corners_canvas);
	}
	let style = bundle
		.edges
		.first()
		.and_then(|&edge| graph.edges.get(edge))
		.map_or(EdgeStyle::Solid, |edge| edge.style);
	let last_index = bundle.shared_path.len() - 1;
	let drawing_path: Vec<DrawingCoord> = bundle
		.shared_path
		.iter()
		.enumerate()
		.map(|(index, &coord)| {
			if bundle.kind == BundleKind::FanIn && index == last_index {
				let entry = if graph.config.direction == super::LayoutDirection::TD {
					Dir::Up
				} else {
					Dir::Left
				};
				node_attachment_point(graph, bundle.shared_node, entry)
					.unwrap_or_else(|| grid_to_drawing_coord(graph, coord))
			} else if bundle.kind == BundleKind::FanOut && index == 0 {
				let exit = if graph.config.direction == super::LayoutDirection::TD {
					Dir::Down
				} else {
					Dir::Right
				};
				node_attachment_point(graph, bundle.shared_node, exit)
					.unwrap_or_else(|| grid_to_drawing_coord(graph, coord))
			} else {
				grid_to_drawing_coord(graph, coord)
			}
		})
		.collect();
	for &[from, to] in drawing_path.array_windows() {
		if from != to {
			draw_line(&mut path_canvas, from, to, 1, -1, graph.config.use_ascii, style);
		}
	}
	for &[first, middle, last] in bundle.shared_path.array_windows() {
		let dc = grid_to_drawing_coord(graph, middle);
		let c = corner_char(
			determine_direction(first, middle),
			determine_direction(middle, last),
			graph.config.use_ascii,
		);
		corners_canvas.set(dc.x, dc.y, Cell::from(c));
	}
	(path_canvas, corners_canvas)
}

/// Arrowhead just outside `node`'s entry side, pointing along the last step of
/// `path` (a bundle's shared path or a fan-out edge's path to the junction).
fn draw_bundle_arrowhead(graph: &AsciiGraph, path: &[GridCoord], node: NodeId) -> Layer {
	let mut canvas = Layer::over(&graph.canvas);
	let [.., before, last] = path else {
		return canvas;
	};
	let td = graph.config.direction == super::LayoutDirection::TD;
	let Some(mut dc) = node_attachment_point(graph, node, if td { Dir::Up } else { Dir::Left })
	else {
		return canvas;
	};
	if td {
		dc.y -= 1;
	} else {
		dc.x -= 1;
	}
	// Bundle arrowheads only use the four cardinal glyphs; anything else
	// (diagonal or degenerate step) points down.
	let direction = match determine_direction(*before, *last) {
		dir @ (Dir::Up | Dir::Down | Dir::Left | Dir::Right) => dir,
		_ => Dir::Down,
	};
	let c = arrowhead_char(direction, Dir::Down, graph.config.use_ascii);
	canvas.set(dc.x, dc.y, Cell::from(c));
	canvas
}

fn draw_junction_character(graph: &AsciiGraph, bundle: &EdgeBundle) -> Layer {
	let mut canvas = Layer::over(&graph.canvas);
	let Some(junction) = bundle.junction_point else {
		return canvas;
	};
	let dc = grid_to_drawing_coord(graph, junction);
	let (mut up, mut down, mut left, mut right) = (false, false, false, false);
	if bundle.shared_path.len() >= 2 {
		let (junction_index, adjacent_index) = if bundle.kind == BundleKind::FanIn {
			(0, 1)
		} else {
			(bundle.shared_path.len() - 1, bundle.shared_path.len() - 2)
		};
		match determine_direction(
			bundle.shared_path[junction_index],
			bundle.shared_path[adjacent_index],
		) {
			Dir::Up => up = true,
			Dir::Down => down = true,
			Dir::Left => left = true,
			Dir::Right => right = true,
			_ => {},
		}
	}
	for &edge_id in &bundle.edges {
		let Some(edge) = graph.edges.get(edge_id) else {
			continue;
		};
		if edge.path_to_junction.len() < 2 {
			continue;
		}
		let (junction_index, adjacent_index) = if bundle.kind == BundleKind::FanIn {
			(edge.path_to_junction.len() - 1, edge.path_to_junction.len() - 2)
		} else {
			(0, 1)
		};
		match determine_direction(
			edge.path_to_junction[adjacent_index],
			edge.path_to_junction[junction_index],
		) {
			Dir::Down => up = true,
			Dir::Up => down = true,
			Dir::Right => left = true,
			Dir::Left => right = true,
			_ => {},
		}
	}
	let c = if graph.config.use_ascii {
		'+'
	} else {
		match (up, down, left, right) {
			(true, true, true, true) => '┼',
			(false, true, true, true) => '┬',
			(true, false, true, true) => '┴',
			(true, true, false, true) => '├',
			(true, true, true, false) => '┤',
			(_, _, true, true) => '─',
			(true, true, ..) => '│',
			(false, true, false, true) => '┌',
			(false, true, true, false) => '┐',
			(true, false, false, true) => '└',
			(true, false, true, false) => '┘',
			_ => '┼',
		}
	};
	canvas.set(dc.x, dc.y, Cell::from(c));
	canvas
}

/// Draw a subgraph border relative to its bounding-box origin.
pub fn draw_subgraph_box(graph: &AsciiGraph, sg: SubgraphId) -> Canvas {
	let Some(sg) = graph.subgraphs.get(sg) else {
		return Canvas::new(1, 1);
	};
	let width = sg.max_x - sg.min_x;
	let height = sg.max_y - sg.min_y;
	if width <= 0 || height <= 0 {
		return Canvas::new(1, 1);
	}
	let mut canvas = Canvas::new(width + 1, height + 1);
	let (horizontal, vertical, top_left, top_right, bottom_left, bottom_right) =
		if graph.config.use_ascii {
			('-', '|', '+', '+', '+', '+')
		} else {
			('─', '│', '┌', '┐', '└', '┘')
		};
	for x in 1..width {
		canvas.set(x, 0, Cell::from(horizontal));
		canvas.set(x, height, Cell::from(horizontal));
	}
	for y in 1..height {
		canvas.set(0, y, Cell::from(vertical));
		canvas.set(width, y, Cell::from(vertical));
	}
	canvas.set(0, 0, Cell::from(top_left));
	canvas.set(width, 0, Cell::from(top_right));
	canvas.set(0, height, Cell::from(bottom_left));
	canvas.set(width, height, Cell::from(bottom_right));
	canvas
}

/// Draw a subgraph label and return its placement offset.
fn draw_subgraph_label(graph: &AsciiGraph, sg: SubgraphId) -> (Canvas, DrawingCoord) {
	let Some(bounds) = graph.subgraphs.get(sg) else {
		return (Canvas::new(1, 1), DrawingCoord::new(0, 0));
	};
	let width = bounds.max_x - bounds.min_x;
	let height = bounds.max_y - bounds.min_y;
	if width <= 0 || height <= 0 {
		return (Canvas::new(1, 1), DrawingCoord::new(0, 0));
	}
	let mut canvas = Canvas::new(width + 1, height + 1);
	for (x, y, cell) in subgraph_title_cells(graph, sg) {
		canvas.set(x, y, cell);
	}
	(canvas, DrawingCoord::new(bounds.min_x, bounds.min_y))
}

/// The cells of a subgraph's title, relative to its bounding-box origin.
fn subgraph_title_cells(graph: &AsciiGraph, sg: SubgraphId) -> Vec<(i32, i32, Cell)> {
	let mut title = Vec::new();
	let Some(sg) = graph.subgraphs.get(sg) else {
		return title;
	};
	let width = sg.max_x - sg.min_x;
	let height = sg.max_y - sg.min_y;
	// A box's inside is blank too, but a title never moves into one.
	let in_box = |x: i32, y: i32| {
		graph
			.nodes
			.iter()
			.filter_map(|n| n.drawing_coord.zip(n.drawing.as_ref()))
			.any(|(p, d)| (p.x..p.x + d.width()).contains(&x) && (p.y..p.y + d.height()).contains(&y))
	};
	for (i, line) in split_lines(&sg.name).enumerate() {
		let y = 1 + i as i32;
		let text_width = display_width(line) as i32;
		let home = (width / 2 - text_width / 2).max(1);
		let row = sg.min_y + y;
		let free = |x: i32| graph.canvas.is_space_at(sg.min_x + x, row) && !in_box(sg.min_x + x, row);
		// A title centered over an arrowhead slides along its row to the
		// nearest empty span, else it is cut to the widest one: it never
		// covers what the row holds. `end` bounds the text.
		let (x, end) = if (home..home + text_width)
			.any(|x| graph.role_canvas.get(sg.min_x + x, row) == Some(&Some(CharRole::Arrow)))
		{
			(1..=width - text_width)
				.filter(|&x| (x..x + text_width).all(free))
				.min_by_key(|&x| (x - home).abs())
				.map_or_else(
					|| {
						// Spans start after a drawn cell; the frame is one at 0.
						(1..width)
							.filter(|&x| free(x) && !free(x - 1))
							.map(|x| (x, x + (x..width).take_while(|&c| free(c)).count() as i32))
							.max_by_key(|&(x, end)| (end - x, -(x - home).abs()))
							.unwrap_or((home, home))
					},
					|x| (x, x + text_width),
				)
		} else {
			(home, width)
		};
		let cells = to_cells(line);
		for (j, cell) in cells.iter().enumerate() {
			if cell.is_wide_pad() {
				continue;
			}
			let cx = x + j as i32;
			let wide = cells.get(j + 1).is_some_and(Cell::is_wide_pad);
			if cx + i32::from(wide) >= end || y >= height {
				continue;
			}
			title.push((cx, y, cell.clone()));
			if wide {
				title.push((cx + 1, y, Cell::WIDE_PAD));
			}
		}
	}
	title
}

fn subgraph_depth(graph: &AsciiGraph, mut sg: SubgraphId) -> usize {
	let mut depth = 0;
	let mut seen = HashSet::new();
	while seen.insert(sg) {
		let Some(parent) = graph.subgraphs.get(sg).and_then(|item| item.parent) else {
			break;
		};
		depth += 1;
		sg = parent;
	}
	depth
}

fn fill_roles_from_canvas(
	roles: &mut RoleCanvas,
	canvas: &Canvas,
	offset: DrawingCoord,
	role: CharRole,
) {
	for x in 0..canvas.width() {
		for y in 0..canvas.height() {
			if canvas.get(x, y).is_some_and(|cell| !cell.is_space()) {
				let rx = x + offset.x;
				let ry = y + offset.y;
				if rx >= 0 && ry >= 0 {
					roles.set_role(rx, ry, role);
				}
			}
		}
	}
}

fn fill_roles_from_layers(roles: &mut RoleCanvas, layers: &[Layer], role: CharRole) {
	for layer in layers {
		for (x, y, cell) in layer.cells() {
			if !cell.is_space() {
				roles.set_role(x, y, role);
			}
		}
	}
}

const fn is_border_char(c: char) -> bool {
	matches!(
		c,
		'┌' | '┐'
			| '└'
			| '┘'
			| '├'
			| '┤'
			| '┬'
			| '┴'
			| '┼'
			| '│'
			| '─'
			| '╭'
			| '╮'
			| '╰'
			| '╯'
			| '+'
			| '-'
			| '|'
			| '.'
			| '\''
			| ':'
	)
}

const fn is_state_end_border_char(c: char) -> bool {
	matches!(c, '╔' | '╗' | '╚' | '╝' | '═' | '║' | '#' | '=' | '‖')
}

fn fill_roles_for_node_box(roles: &mut RoleCanvas, canvas: &Canvas, offset: DrawingCoord) {
	let max_x = canvas.width() - 1;
	let max_y = canvas.height() - 1;
	for x in 0..canvas.width() {
		for y in 0..canvas.height() {
			let Some(cell) = canvas.get(x, y) else {
				continue;
			};
			if cell.is_space() {
				continue;
			}
			let rx = x + offset.x;
			let ry = y + offset.y;
			if rx < 0 || ry < 0 {
				continue;
			}
			let outer = x == 0 || x == max_x || y == 0 || y == max_y;
			let border = cell
				.as_char()
				.is_some_and(|c| is_border_char(c) || outer && is_state_end_border_char(c));
			roles.set_role(
				rx,
				ry,
				if border {
					CharRole::Border
				} else {
					CharRole::Text
				},
			);
		}
	}
}

/// One bit per cell over a `width × height` extent, each row in words of its
/// own, so a span of a row is tested a word at a time.
struct CellBits {
	width:  i32,
	height: i32,
	stride: usize,
	words:  Vec<u64>,
}

impl CellBits {
	fn new((width, height): (i32, i32)) -> Self {
		let (width, height) = (width.max(0), height.max(0));
		let stride = (width as usize).div_ceil(64);
		Self { width, height, stride, words: vec![0; stride * height as usize] }
	}

	/// Set `(x, y)`; false when it lies outside the extent.
	fn set(&mut self, x: i32, y: i32) -> bool {
		let inside = x >= 0 && y >= 0 && x < self.width && y < self.height;
		if inside {
			self.words[y as usize * self.stride + x as usize / 64] |= 1 << (x % 64);
		}
		inside
	}

	/// The set cells of row `y` from `left` up to `right`.
	fn ones(&self, y: i32, left: i32, right: i32) -> Ones<'_> {
		let row = if y >= 0 && y < self.height {
			&self.words[y as usize * self.stride..][..self.stride]
		} else {
			&[]
		};
		Ones { row, left: left.max(0), right: right.min(self.width).min(row.len() as i32 * 64) }
	}
}

/// The set cells of one row of [`CellBits`] left in `left..right`, from
/// either end.
struct Ones<'a> {
	row:   &'a [u64],
	left:  i32,
	right: i32,
}

impl Iterator for Ones<'_> {
	type Item = i32;

	fn next(&mut self) -> Option<i32> {
		while self.left < self.right {
			let word = self.row[self.left as usize / 64] >> (self.left % 64);
			if word == 0 {
				self.left = (self.left / 64 + 1) * 64;
				continue;
			}
			let x = self.left + word.trailing_zeros() as i32;
			self.left = x + 1;
			return (x < self.right).then_some(x);
		}
		None
	}
}

impl DoubleEndedIterator for Ones<'_> {
	fn next_back(&mut self) -> Option<i32> {
		while self.left < self.right {
			let last = self.right - 1;
			let word = self.row[last as usize / 64] << (63 - last % 64);
			if word == 0 {
				self.right = last / 64 * 64;
				continue;
			}
			let x = last - word.leading_zeros() as i32;
			self.right = x;
			return (x >= self.left).then_some(x);
		}
		None
	}
}

/// Flag bits per cell over a `width × height` extent; cells outside it have
/// none.
struct CellFlags {
	width:  i32,
	cells:  Vec<u8>,
	/// The cells with any flag.
	marked: CellBits,
}

impl CellFlags {
	fn new(size: (i32, i32)) -> Self {
		Self {
			width:  size.0,
			cells:  vec![0; size.0.max(0) as usize * size.1.max(0) as usize],
			marked: CellBits::new(size),
		}
	}

	fn index(&self, x: i32, y: i32) -> Option<usize> {
		(x >= 0 && y >= 0 && x < self.width)
			.then(|| y as usize * self.width as usize + x as usize)
			.filter(|&i| i < self.cells.len())
	}

	fn get(&self, x: i32, y: i32) -> u8 {
		self.index(x, y).map_or(0, |i| self.cells[i])
	}

	/// Set `bits` at `(x, y)` and return the flags it had.
	fn add(&mut self, x: i32, y: i32, bits: u8) -> u8 {
		let Some(i) = self.index(x, y) else {
			return 0;
		};
		let old = self.cells[i];
		self.cells[i] |= bits;
		self.marked.set(x, y);
		old
	}

	/// Clear `bits` at `(x, y)`; the cell stays marked.
	fn remove(&mut self, x: i32, y: i32, bits: u8) {
		if let Some(i) = self.index(x, y) {
			self.cells[i] &= !bits;
		}
	}
}

/// Cells label text holds: a grid over the canvas, and a set for text the far
/// search puts past it.
struct Occupied {
	grid: CellBits,
	past: HashSet<(i32, i32), Fx>,
}

impl Occupied {
	/// The first and last cells of row `y` from `left` up to `right` that
	/// text holds.
	fn ends(&self, y: i32, left: i32, right: i32) -> Option<(i32, i32)> {
		let mut cells = self.grid.ones(y, left, right);
		// Text never lies left of or above the grid: cells past it come
		// after the grid's cells of a row.
		let mut past = (left..right)
			.filter(|_| !self.past.is_empty())
			.filter(|&x| self.past.contains(&(x, y)));
		let first = cells.next().or_else(|| past.next())?;
		let last = past.next_back().or_else(|| cells.next_back());
		Some((first, last.unwrap_or(first)))
	}

	fn insert(&mut self, x: i32, y: i32) {
		if !self.grid.set(x, y) {
			self.past.insert((x, y));
		}
	}
}

enum CoverStroke {
	None,
	/// The run's cells that no other route strokes along the same axis.
	Alone([(i32, i32); 2]),
	Run([(i32, i32); 2]),
	OwnRoute,
}

/// Where `draw_labels` looks for a label's spot.
#[derive(Clone, Copy, PartialEq)]
enum Search {
	Route,
	/// On the route, a one-row label may cover one cell where its own stroke
	/// crosses a subgraph wall: the wall still reads as whole around it.
	Wall,
	/// Beside the route, then against it.
	Near,
	/// Against the route at any distance.
	Far,
}

/// Draw the edge labels once every route is known, moving each along its line
/// off nodes, labels, subgraph titles and route marks, and off other routes
/// when it can.
///
/// Fails with the first label that has no spot, unless its id is below
/// `resolved`. Labels marked in `given_up` skip the spots beside their route.
/// Returns the layers and the ids of labels the far search placed.
fn draw_labels(
	graph: &AsciiGraph,
	labels: Vec<EdgeLabel<'_>>,
	lines: &[Layer],
	marks: [&[Layer]; 5],
	resolved: usize,
	given_up: &[bool],
) -> Result<(Vec<Layer>, Vec<usize>), usize> {
	if labels.is_empty() {
		return Ok((Vec::new(), Vec::new()));
	}
	// Avoid hiding routes: cells where a horizontal and a vertical route meet,
	// and other routes off the label's own line. Routes running along its line
	// read as one line in any style, so a label may cover them.
	let horizontal = |cell: &Cell| {
		[EdgeStyle::Solid, EdgeStyle::Dotted, EdgeStyle::Thick]
			.into_iter()
			.any(|style| *cell == line_chars(style, graph.config.use_ascii).0)
	};
	const CROSSING: u8 = 0b11;
	// Set where a second route strokes a cell along the same axis.
	const SHARED: u8 = 0b100;
	// Route marks and subgraph titles.
	const MARK: u8 = 0b1000;
	// Frames and boxes: all the canvas holds yet.
	const DRAWN: u8 = 0b1_0000;
	// The strokes of the label being placed.
	const OWN: u8 = 0b10_0000;
	let titles: Vec<(i32, i32)> = graph
		.subgraphs
		.iter()
		.enumerate()
		.filter(|(_, bounds)| !bounds.nodes.is_empty())
		.flat_map(|(sg, bounds)| {
			subgraph_title_cells(graph, sg)
				.into_iter()
				.map(|(x, y, _)| (bounds.min_x + x, bounds.min_y + y))
		})
		.collect();
	let mark_cells = || marks.into_iter().flatten().flat_map(Layer::cells);
	let stroke_cells = || lines.iter().flat_map(Layer::cells);
	let mut flags = CellFlags::new(
		mark_cells()
			.chain(stroke_cells())
			.map(|(x, y, _)| (x, y))
			.chain(titles.iter().copied())
			.fold((graph.canvas.width(), graph.canvas.height()), |(w, h), (x, y)| {
				(w.max(x + 1), h.max(y + 1))
			}),
	);
	for (x, y) in mark_cells().map(|(x, y, _)| (x, y)).chain(titles) {
		flags.add(x, y, MARK);
	}
	for (x, y, cell) in stroke_cells() {
		let axis = 1 << u8::from(horizontal(cell));
		if flags.add(x, y, axis) & axis != 0 {
			flags.add(x, y, SHARED);
		}
	}
	for x in 0..graph.canvas.width() {
		for y in 0..graph.canvas.height() {
			if graph.canvas.get(x, y).is_some_and(|cell| !cell.is_space()) {
				flags.add(x, y, DRAWN);
			}
		}
	}
	// A frame wall, not a corner or a junction, that the stroke crosses. Box
	// borders look the same, but labels never overlap boxes.
	let (across, down) = line_chars(EdgeStyle::Solid, graph.config.use_ascii);
	let crosses_wall = |x: i32, y: i32, stroke: &Cell| {
		!stroke.is_space()
			&& graph
				.canvas
				.get(x, y)
				.is_some_and(|wall| *wall == if horizontal(stroke) { down } else { across })
	};
	let place = |label: &EdgeLabel<'_>, flags: &CellFlags, occupied: &Occupied, search: Search| {
		let own_line = &lines[label.layer];
		let height = graph.canvas.height().max(label.lines.len() as i32);
		// Whether the label fits at `spot`. If not, neither does it between
		// the two centers of that row returned: each still holds a cell in
		// the way.
		let check = |spot: (i32, i32), cover| {
			let mut wall = search == Search::Wall;
			let only = Err((spot.0, spot.0));
			for (left, row, width) in label.spans(spot) {
				if row >= height || width > 0 && (left < 0 || row < 0) {
					return only;
				}
				let shift = spot.0 - left;
				// Cells without a flag are free: only the others are checked.
				let mut marked = flags.marked.ones(row, left, left + width);
				let mut taken = |&col: &i32| {
					let axes = flags.get(col, row);
					let free = (axes & DRAWN == 0
						|| std::mem::take(&mut wall)
							&& own_line
								.cell(col, row)
								.is_some_and(|c| crosses_wall(col, row, c)))
						&& axes & MARK == 0
						&& (axes & CROSSING == 0
							|| axes & CROSSING != CROSSING
								&& match cover {
									CoverStroke::None => false,
									CoverStroke::Alone([(l, t), (r, b)]) => {
										axes & SHARED == 0 && (l..=r).contains(&col) && (t..=b).contains(&row)
									},
									CoverStroke::Run([(l, t), (r, b)]) => {
										(l..=r).contains(&col) && (t..=b).contains(&row)
									},
									CoverStroke::OwnRoute => true,
								}
								&& axes & OWN != 0);
					!free
				};
				if let Some(first) = marked.find(&mut taken) {
					// A covered wall depends on the order of the cells.
					if search == Search::Wall {
						return only;
					}
					let last = marked.rfind(&mut taken).unwrap_or(first);
					return Err((first - width + 1 + shift, last + shift));
				}
				// Leave a separating cell on each side of the label.
				if let Some((first, last)) = occupied.ends(row, left - 1, left + width + 1) {
					return Err((first - width + shift, last + 1 + shift));
				}
			}
			if label.overlaps_node(graph, spot) {
				return only;
			}
			Ok(())
		};
		let clear = |spot, cover| check(spot, cover).is_ok();
		let touching =
			|reach| label.touching(reach, height, |spot| check(spot, CoverStroke::OwnRoute));
		// Whether the label fits at a spot of a run's candidates. Along a row
		// they move away from home on both sides, so the centers that failed
		// checks ruled out, `failed`, are one stretch: those are not checked.
		let fits = |failed: &mut Option<(i32, i32)>, run: &LabelRun, (x, y), cover| {
			if failed.is_some_and(|(first, last)| !run.vertical && (first..=last).contains(&x)) {
				debug_assert!(check((x, y), cover).is_err(), "skipped a fitting spot");
				return false;
			}
			check((x, y), cover)
				.map_err(|(first, last)| {
					let (low, high) = failed.unwrap_or((first, last));
					*failed = Some((low.min(first), high.max(last)));
				})
				.is_ok()
		};
		match search {
			// Cells past the right edge are free, so this ends.
			Search::Far => return (1..).find_map(touching),
			Search::Near => {
				// The spots alternate between the two sides of the run.
				let mut failed = [None; 2];
				return label
					.beside()
					.zip([0, 1].into_iter().cycle())
					.find(|&(p, side)| fits(&mut failed[side], &label.run, p, CoverStroke::None))
					.map(|(p, _)| p)
					.or_else(|| touching(1));
			},
			Search::Wall if label.lines.len() > 1 => return None,
			Search::Route | Search::Wall => {},
		}
		let along = |run: &LabelRun, home: bool, cover: fn([(i32, i32); 2]) -> CoverStroke| {
			let mut failed = None;
			run.candidates(home)
				.find(|&p| fits(&mut failed, run, p, cover(run.line)))
		};
		let on = |run: &LabelRun, primary| along(run, primary, CoverStroke::Run);
		// A stroke other routes share reads as theirs too: try the stretch of
		// the chosen run that only this route draws first, at its middle when
		// only sharing moved the text off home. Obstacles drawn after sizing can
		// split the chosen run. Next try the unshared stretch of the run that
		// lost for needing a node widened, then the rest of this edge.
		let run = &label.run;
		let alone = |p| clear(p, CoverStroke::Alone(run.line));
		along(run, true, CoverStroke::Alone)
			.map(|first| {
				if first == run.home || !clear(run.home, CoverStroke::Run(run.line)) {
					return first;
				}
				let (sx, sy) = if run.vertical { (0, 1) } else { (1, 0) };
				let end = |dir: i32| {
					let mut p = first;
					loop {
						let next = (p.0 + dir * sx, p.1 + dir * sy);
						if !run.centers.contains(&(next.0 * sx + next.1 * sy)) || !alone(next) {
							return p;
						}
						p = next;
					}
				};
				let (low, high) = (end(-1), end(1));
				(low.0.midpoint(high.0), low.1.midpoint(high.1))
			})
			.or_else(|| {
				let i = label.fallback?;
				let line = [label.path[i], label.path[i + 1]];
				let rows = label.lines.len() as i32;
				along(&LabelRun::new(line, label.width, rows, 0), false, CoverStroke::Alone)
			})
			.or_else(|| on(run, true))
			.or_else(|| {
				label
					.path
					.array_windows()
					.enumerate()
					.rev()
					.find_map(|(i, &line)| {
						if i == label.primary {
							return None;
						}
						on(&LabelRun::new(line, label.width, label.lines.len() as i32, 0), false)
					})
			})
	};
	let mut occupied = Occupied {
		grid: CellBits::new((graph.canvas.width(), graph.canvas.height())),
		past: HashSet::default(),
	};
	let mut placed: Vec<(&EdgeLabel<'_>, _)> = Vec::with_capacity(labels.len());
	let mut far = Vec::new();
	let mut draw = |label, spot, occupied: &mut Occupied| {
		placed.push((label, spot));
		for (left, row, width) in label.spans(spot) {
			(left..left + width).for_each(|x| occupied.insert(x, row));
		}
	};
	// Flag a label's own strokes while it is placed, so each check reads one
	// cell flag instead of looking the cell up in the route's layer.
	let strokes = |label: &EdgeLabel<'_>| {
		lines[label.layer]
			.cells()
			.filter(|(.., cell)| !cell.is_space())
	};
	for label in &labels {
		let id = label.id;
		strokes(label).for_each(|(x, y, _)| _ = flags.add(x, y, OWN));
		// Growing the drawing comes before covering a wall, and that before
		// leaving the route.
		let spot = match place(label, &flags, &occupied, Search::Route) {
			Some(spot) => Some(spot),
			None => match place(label, &flags, &occupied, Search::Wall) {
				// Below `resolved`, growing failed or ran out of budget.
				Some(_) if id >= resolved => return Err(id),
				Some(spot) => Some(spot),
				None if given_up[id] => None,
				None => place(label, &flags, &occupied, Search::Near),
			},
		};
		strokes(label).for_each(|(x, y, _)| flags.remove(x, y, OWN));
		match spot {
			Some(spot) => draw(label, spot, &mut occupied),
			// The drawing could not make room for it: place it farther away
			// once every other label is set, so a pass that fails on a later
			// label never searches for it.
			None if id < resolved => far.push(label),
			None => return Err(id),
		}
	}
	let far_ids = far.iter().map(|label| label.id).collect();
	for label in far {
		strokes(label).for_each(|(x, y, _)| _ = flags.add(x, y, OWN));
		if let Some(spot) = place(label, &flags, &occupied, Search::Far) {
			draw(label, spot, &mut occupied);
		}
		strokes(label).for_each(|(x, y, _)| flags.remove(x, y, OWN));
	}
	// Text is drawn once every label has its spot: a failed pass draws none.
	let layers = placed
		.into_iter()
		.map(|(label, spot)| {
			let mut canvas = Layer::over(&graph.canvas);
			for ((text, _), (left, row, _)) in label.lines.iter().zip(label.spans(spot)) {
				canvas.draw_text(DrawingCoord::new(left, row), text, false);
			}
			canvas
		})
		.collect();
	Ok((layers, far_ids))
}

/// Redraws a chart may spend making room for labels, and trials one label
/// may. Random charts with labels of one or two lines needed at most 12
/// trials in a sample of 11,500, at the smallest padding.
const LABEL_REDRAWS: usize = 24;
const LABEL_TRIALS: usize = 8;

/// Where the drawing can grow to make room for the label of an edge.
struct LabelRoom {
	segment: [GridCoord; 2],
	/// Columns on the route with the width each needs: gaps, then box
	/// centers, the label's segment first.
	columns: Vec<(i32, i32)>,
	/// Gap rows the segment spans that may grow.
	gaps:    Vec<i32>,
	rows:    i32,
	/// Rows the segment spans.
	room:    i32,
}

impl LabelRoom {
	fn new(graph: &AsciiGraph, edge: &AsciiEdge) -> Self {
		let segment = edge.label_segment.unwrap();
		let [a, b] = [edge.path[segment], edge.path[segment + 1]];
		let (width, rows) = edge_label_size(&edge.text);
		let width = width.saturating_add(2);
		// Boxes sit at multiples of the pitch: their centers one slot in, and
		// the gap between ranks or slots in the last one.
		let (gap, center) = (RANK_PITCH - 1, 1);
		let mut columns = Vec::new();
		// Prefer gaps, then center columns. Do not grow node walls.
		for kind in [gap, center] {
			for &[a, b] in std::iter::once(&[a, b]).chain(edge.path.array_windows()) {
				for x in a.x.min(b.x)..=a.x.max(b.x) {
					if x.rem_euclid(RANK_PITCH) == kind && !columns.iter().any(|&(col, _)| x == col) {
						if kind == gap {
							columns.push((x, width));
						}
						columns.push((x, 2 * width));
					}
				}
			}
		}
		let gaps = (a.y.min(b.y)..=a.y.max(b.y))
			.filter(|&y| y.rem_euclid(RANK_PITCH) == gap && can_grow_label_row(graph, y))
			.collect();
		let room = (a.y.min(b.y)..=a.y.max(b.y))
			.map(|y| graph.row_height.get(&y).copied().unwrap_or(0))
			.sum();
		Self { segment: [a, b], columns, gaps, rows, room }
	}

	/// Changes of one column and one gap row to try: width only, then each
	/// height alone and with each width. Growing a gap row by less than the
	/// rows the segment lacks cannot fit the text there, so heights start
	/// there and double up to the text's height; a label taller than its
	/// segment tries them alone first.
	fn trials(&self) -> impl Iterator<Item = [Option<(i32, i32)>; 2]> + '_ {
		let tall = self.rows > self.room;
		let widths = std::iter::once(None).chain(self.columns.iter().copied().map(Some));
		let extras = std::iter::successors(Some((self.rows - self.room).max(1)), |&extra| {
			(extra < self.rows).then(|| extra.saturating_mul(2).min(self.rows))
		});
		let heights = extras.flat_map(|extra| self.gaps.iter().map(move |&y| Some((y, extra))));
		let heights_alone = heights.clone().map(|height| [None, height]);
		let trials = std::iter::once(None)
			.chain(heights)
			.flat_map(move |height| {
				widths
					.clone()
					.skip(usize::from(height.is_none()))
					.map(move |width| [width, height])
			})
			.filter(move |&[width, _]| !tall || width.is_some());
		tall
			.then_some(heights_alone)
			.into_iter()
			.flatten()
			.chain(trials)
	}

	/// A column on the segment, and its first gap row grown by the whole text.
	fn whole(&self) -> [Option<(i32, i32)>; 2] {
		let [a, b] = self.segment;
		let column = self
			.columns
			.iter()
			.find(|(x, _)| (a.x.min(b.x)..=a.x.max(b.x)).contains(x))
			.or_else(|| self.columns.first());
		[column.copied(), self.gaps.first().map(|&y| (y, self.rows))]
	}
}

/// Composite subgraphs, nodes, edges, labels, and role metadata into the graph
/// canvases.
pub fn draw_graph(graph: &mut AsciiGraph) {
	let mut given_up = vec![false; graph.edges.len()];
	let mut attempt = draw_once(graph, 0, &given_up);
	let mut resolved = 0;
	let mut redraws = 0;
	'placement: while let Err(id) = attempt {
		let room = LabelRoom::new(graph, &graph.edges[id]);
		let spent = redraws;
		for change in room.trials().take(LABEL_TRIALS) {
			if redraws >= LABEL_REDRAWS {
				break;
			}
			redraws += 1;
			resize_label_gap(graph, change, 1);
			reset_drawing(graph);
			let next = draw_once(graph, resolved, &given_up);
			if next.as_ref().err().is_none_or(|&next_id| next_id > id) {
				attempt = next;
				continue 'placement;
			}
			resize_label_gap(graph, change, -1);
		}
		given_up[id] = true;
		// A label without a trial pays for this redraw, so passes stay bounded.
		redraws += usize::from(redraws == spent);
		resolved = if redraws >= LABEL_REDRAWS {
			graph.edges.len()
		} else {
			id + 1
		};
		reset_drawing(graph);
		attempt = draw_once(graph, resolved, &given_up);
	}
	// Text set away from its route reads as no edge's: grow the drawing by the
	// whole text on each such segment, planned on the current drawing and
	// applied in one redraw, twice at most. Labels on one gap share its
	// growth. A round is kept only if fewer labels end up away.
	let Ok(mut routes) = attempt else { return };
	for _ in 0..2 {
		if routes.far.is_empty() {
			break;
		}
		let (mut columns, mut rows) = (HashMap::new(), HashMap::new());
		for &id in &routes.far {
			let [column, row] = LabelRoom::new(graph, &graph.edges[id]).whole();
			for (sizes, growth) in [(&mut columns, column), (&mut rows, row)] {
				if let Some((index, extra)) = growth {
					let size = sizes.entry(index).or_insert(0);
					*size = extra.max(*size);
				}
			}
		}
		let changes: Vec<_> = columns
			.into_iter()
			.map(|growth| [Some(growth), None])
			.chain(rows.into_iter().map(|growth| [None, Some(growth)]))
			.collect();
		for &change in &changes {
			resize_label_gap(graph, change, 1);
		}
		for &id in &routes.far {
			given_up[id] = false;
		}
		reset_drawing(graph);
		match draw_once(graph, graph.edges.len(), &given_up) {
			Ok(now) if now.far.len() < routes.far.len() => routes = now,
			_ => {
				// The routes kept were drawn on these sizes: they go back over
				// the same frames and boxes.
				for &change in &changes {
					resize_label_gap(graph, change, -1);
				}
				reset_drawing(graph);
				draw_frames(graph);
				break;
			},
		}
	}
	composite(graph, &routes);
}

/// A row holding a subgraph's top or bottom wall that crosses a box cannot
/// grow: the wall would split from the box.
fn can_grow_label_row(graph: &AsciiGraph, row: i32) -> bool {
	let center = grid_to_drawing_coord(graph, GridCoord::new(0, row)).y;
	let height = graph.row_height.get(&row).copied().unwrap_or(0);
	let top = center - height / 2;
	!graph
		.subgraphs
		.iter()
		.filter(|s| !s.nodes.is_empty())
		.any(|s| {
			[s.min_y, s.max_y]
				.into_iter()
				.filter(|wall| (top..=top + height).contains(wall))
				.any(|wall| {
					graph.nodes.iter().any(|n| {
						n.drawing_coord
							.zip(n.drawing.as_ref())
							.is_some_and(|(p, d)| {
								p.x <= s.max_x
									&& p.x + d.width() > s.min_x
									&& (p.y..p.y + d.height()).contains(&wall)
							})
					})
				})
		})
}

fn resize_label_gap(graph: &mut AsciiGraph, change: [Option<(i32, i32)>; 2], direction: i32) {
	for (sizes, growth) in [&mut graph.column_width, &mut graph.row_height]
		.into_iter()
		.zip(change)
	{
		if let Some((index, extra)) = growth {
			*sizes.entry(index).or_default() += direction * extra;
		}
	}
}

fn reset_drawing(graph: &mut AsciiGraph) {
	graph.offset_x = 0;
	graph.offset_y = 0;
	graph.canvas = Canvas::new(0, 0);
	graph.role_canvas = RoleCanvas::new(0, 0);
	for node in &mut graph.nodes {
		node.drawn = false;
	}
	super::grid::position_drawings(graph);
}

/// The routes and labels of one drawing, for [`composite`]: the layers of
/// each kind, and the ids of labels the far search placed.
struct Routes {
	layers: [(Vec<Layer>, CharRole); 7],
	far:    Vec<usize>,
}

/// Draw the subgraph frames and the boxes: all a label pass reads from the
/// canvas.
fn draw_frames(graph: &mut AsciiGraph) {
	let use_ascii = graph.config.use_ascii;
	let mut subgraphs: Vec<SubgraphId> = (0..graph.subgraphs.len()).collect();
	subgraphs.sort_by_key(|&sg| subgraph_depth(graph, sg));
	for sg in subgraphs {
		let canvas = draw_subgraph_box(graph, sg);
		let Some(bounds) = graph.subgraphs.get(sg) else {
			continue;
		};
		let offset = DrawingCoord::new(bounds.min_x, bounds.min_y);
		graph.canvas.merge(offset, use_ascii, &[&canvas]);
		fill_roles_from_canvas(&mut graph.role_canvas, &canvas, offset, CharRole::Border);
	}

	for node in &mut graph.nodes {
		if !node.drawn
			&& let (Some(drawing), Some(coord)) = (&node.drawing, node.drawing_coord)
		{
			graph.canvas.merge(coord, use_ascii, &[drawing]);
			fill_roles_for_node_box(&mut graph.role_canvas, drawing, coord);
			node.drawn = true;
		}
	}
}

/// Draw the chart once, up to its routes and labels: a pass that fails, or
/// that another replaces, composites nothing. Fails like `draw_labels`.
fn draw_once(graph: &mut AsciiGraph, resolved: usize, given_up: &[bool]) -> Result<Routes, usize> {
	draw_frames(graph);
	let mut lines = Vec::new();
	let mut corners = Vec::new();
	let mut arrow_ends = Vec::new();
	let mut arrow_starts = Vec::new();
	let mut box_starts = Vec::new();
	let mut junctions = Vec::new();
	let mut labels = Vec::new();
	let mut processed_bundles = HashSet::new();

	for (id, edge) in graph.edges.iter().enumerate() {
		if let Some(bundle_id) = edge.bundle {
			let Some(bundle) = graph.bundles.get(bundle_id) else {
				continue;
			};
			let [path, box_start, _, _, edge_corners] = draw_bundled_edge_segment(graph, edge, bundle);
			lines.push(path);
			corners.push(edge_corners);
			box_starts.push(box_start);
			if processed_bundles.insert(bundle_id) {
				let (shared_path, shared_corners) = draw_bundle_shared_path(graph, bundle);
				lines.push(shared_path);
				corners.push(shared_corners);
				if bundle.kind == BundleKind::FanIn {
					arrow_ends.push(draw_bundle_arrowhead(
						graph,
						&bundle.shared_path,
						bundle.shared_node,
					));
				}
				junctions.push(draw_junction_character(graph, bundle));
			}
			if bundle.kind == BundleKind::FanOut && edge.has_arrow_end {
				arrow_ends.push(draw_bundle_arrowhead(graph, &edge.path_to_junction, edge.to));
			}
		} else {
			let drawing_path = edge_drawing_path(graph, edge);
			let [path, box_start, arrow_end, arrow_start, edge_corners] =
				draw_arrow(graph, edge, &drawing_path);
			labels.extend(edge_label(id, lines.len(), edge, drawing_path));
			lines.push(path);
			corners.push(edge_corners);
			arrow_ends.push(arrow_end);
			arrow_starts.push(arrow_start);
			box_starts.push(box_start);
		}
	}

	let (labels, far) = draw_labels(
		graph,
		labels,
		&lines,
		[&corners, &junctions, &arrow_ends, &box_starts, &arrow_starts],
		resolved,
		given_up,
	)?;

	// Edge layers composite by kind, each kind over every edge in order.
	let layers = [
		(lines, CharRole::Line),
		(corners, CharRole::Corner),
		(junctions, CharRole::Junction),
		(arrow_ends, CharRole::Arrow),
		(box_starts, CharRole::Junction),
		(arrow_starts, CharRole::Arrow),
		(labels, CharRole::Text),
	];
	Ok(Routes { layers, far })
}

/// Composite routes, labels and subgraph titles over the frames and boxes.
fn composite(graph: &mut AsciiGraph, routes: &Routes) {
	let use_ascii = graph.config.use_ascii;
	for (layers, role) in &routes.layers {
		graph.canvas.overlay_layers(use_ascii, layers);
		fill_roles_from_layers(&mut graph.role_canvas, layers, *role);
	}

	for sg in 0..graph.subgraphs.len() {
		if graph.subgraphs[sg].nodes.is_empty() {
			continue;
		}
		let (label, offset) = draw_subgraph_label(graph, sg);
		graph.canvas.merge(offset, use_ascii, &[&label]);
		fill_roles_from_canvas(&mut graph.role_canvas, &label, offset, CharRole::Text);
	}
}

#[cfg(test)]
mod tests {
	use std::collections::HashMap;

	use super::*;
	use crate::mermaid::flowchart::{AsciiConfig, LayoutDirection};

	fn rows(canvas: &Canvas) -> Vec<String> {
		canvas
			.to_plain_string()
			.split('\n')
			.map(str::to_owned)
			.collect()
	}

	#[test]
	fn multi_box_matches_two_and_three_section_outputs() {
		let draw_multi_box = |sections: &[Vec<String>], use_ascii: bool| {
			let (width, height) = multi_box_size(sections);
			let mut canvas = Canvas::new(width, height);
			let mut roles = RoleCanvas::new(width, height);
			stamp_multi_box(&mut canvas, &mut roles, sections, 0, 0, use_ascii);
			canvas
		};
		let two = vec![vec!["CUSTOMER".into()], vec!["+id: int".into()]];
		assert_eq!(rows(&draw_multi_box(&two, false)), [
			"┌──────────┐",
			"│ CUSTOMER │",
			"├──────────┤",
			"│ +id: int │",
			"└──────────┘"
		]);
		assert_eq!(rows(&draw_multi_box(&two, true)), [
			"+----------+",
			"| CUSTOMER |",
			"+----------+",
			"| +id: int |",
			"+----------+"
		]);

		let three =
			vec![vec!["Animal".into()], vec!["+name: String".into()], vec!["+eat: void".into()]];
		assert_eq!(rows(&draw_multi_box(&three, false)), [
			"┌───────────────┐",
			"│ Animal        │",
			"├───────────────┤",
			"│ +name: String │",
			"├───────────────┤",
			"│ +eat: void    │",
			"└───────────────┘",
		]);
		assert_eq!(rows(&draw_multi_box(&three, true)), [
			"+---------------+",
			"| Animal        |",
			"+---------------+",
			"| +name: String |",
			"+---------------+",
			"| +eat: void    |",
			"+---------------+",
		]);
	}

	#[test]
	fn line_styles_draw_exact_horizontal_vertical_and_bend_rows_with_roles() {
		for (style, unicode_h, unicode_v, ascii_h, ascii_v) in [
			(EdgeStyle::Solid, '─', '│', '-', '|'),
			(EdgeStyle::Dotted, '┄', '┆', '.', ':'),
			(EdgeStyle::Thick, '━', '┃', '=', '‖'),
		] {
			for (use_ascii, horizontal, vertical) in
				[(false, unicode_h, unicode_v), (true, ascii_h, ascii_v)]
			{
				let mut horizontal_canvas = Canvas::new(6, 4);
				draw_line(
					&mut horizontal_canvas,
					DrawingCoord::new(1, 1),
					DrawingCoord::new(4, 1),
					0,
					0,
					use_ascii,
					style,
				);
				assert_eq!(
					rows(&horizontal_canvas)[1],
					format!(" {horizontal}{horizontal}{horizontal}{horizontal} ")
				);

				let mut vertical_canvas = Canvas::new(6, 4);
				draw_line(
					&mut vertical_canvas,
					DrawingCoord::new(2, 0),
					DrawingCoord::new(2, 3),
					0,
					0,
					use_ascii,
					style,
				);
				assert_eq!(rows(&vertical_canvas), vec![format!("  {vertical}   "); 4]);

				let mut bend = Canvas::new(6, 4);
				draw_line(
					&mut bend,
					DrawingCoord::new(1, 1),
					DrawingCoord::new(4, 3),
					0,
					0,
					use_ascii,
					style,
				);
				assert_eq!(rows(&bend), [
					"      ".to_owned(),
					format!(" {horizontal}{horizontal}{horizontal}{horizontal} "),
					format!("    {vertical} "),
					format!("    {vertical} "),
				]);
				let mut roles = RoleCanvas::new(1, 1);
				fill_roles_from_canvas(&mut roles, &bend, DrawingCoord::new(0, 0), CharRole::Line);
				assert_eq!(roles.get(1, 1), Some(&Some(CharRole::Line)));
				assert_eq!(roles.get(4, 3), Some(&Some(CharRole::Line)));
			}
		}
	}

	fn empty_graph(use_ascii: bool) -> AsciiGraph {
		AsciiGraph {
			nodes:        Vec::new(),
			edges:        Vec::new(),
			canvas:       Canvas::new(5, 5),
			role_canvas:  RoleCanvas::new(5, 5),
			grid:         HashMap::new(),
			column_width: HashMap::new(),
			row_height:   HashMap::new(),
			subgraphs:    Vec::new(),
			config:       AsciiConfig {
				use_ascii,
				padding_x: 0,
				padding_y: 0,
				box_border_padding: 1,
				direction: LayoutDirection::TD,
			},
			offset_x:     0,
			offset_y:     0,
			bundles:      Vec::new(),
			frame_growth: HashMap::new(),
		}
	}

	#[test]
	fn arrowhead_glyphs_match_every_direction_and_mode() {
		let directions = [
			(Dir::Up, DrawingCoord::new(2, 1), '▲', '^'),
			(Dir::Down, DrawingCoord::new(2, 3), '▼', 'v'),
			(Dir::Left, DrawingCoord::new(1, 2), '◄', '<'),
			(Dir::Right, DrawingCoord::new(3, 2), '►', '>'),
			(Dir::UpperRight, DrawingCoord::new(3, 1), '◥', '*'),
			(Dir::UpperLeft, DrawingCoord::new(1, 1), '◤', '*'),
			(Dir::LowerRight, DrawingCoord::new(3, 3), '◢', '*'),
			(Dir::LowerLeft, DrawingCoord::new(1, 3), '◣', '*'),
		];
		for (direction, end, unicode, ascii) in directions {
			for (use_ascii, expected) in [(false, unicode), (true, ascii)] {
				let graph = empty_graph(use_ascii);
				let layer = draw_arrow_head(&graph, &[DrawingCoord::new(2, 2), end], direction);
				assert_eq!(layer.cell(end.x, end.y), Some(&Cell::from(expected)));
			}
		}
	}
}
