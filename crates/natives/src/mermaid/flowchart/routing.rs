use std::{
	cmp::Reverse,
	collections::{HashMap, HashSet},
};

use super::{
	AsciiEdge, AsciiGraph, Dir, EdgeId, GridCoord, LayoutDirection,
	draw::edge_drawing_path,
	grid::get_node_subgraph,
	pathfinder::{get_path, get_path_avoiding, is_staircase, merge_path, path_cells, straighten},
};
use crate::mermaid::{
	canvas::DrawingCoord,
	text::{display_width, split_lines},
};

/// Grid distance between adjacent ranks (a 3-cell node block plus one gap).
pub(super) const RANK_PITCH: i32 = 4;

/// Determine the cardinal or diagonal direction from one coordinate to another.
pub const fn determine_direction(from: GridCoord, to: GridCoord) -> Dir {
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

fn self_reference_direction(graph_direction: LayoutDirection) -> (Dir, Dir, Dir, Dir) {
	if graph_direction == LayoutDirection::LR {
		(Dir::Right, Dir::Down, Dir::Down, Dir::Right)
	} else {
		(Dir::Down, Dir::Right, Dir::Right, Dir::Down)
	}
}

/// Return `(preferred start, preferred end, alternative start, alternative
/// end)` directions.
pub fn determine_start_and_end_dir(
	graph: &AsciiGraph,
	edge: EdgeId,
	graph_direction: LayoutDirection,
) -> (Dir, Dir, Dir, Dir) {
	let Some(edge) = graph.edges.get(edge) else {
		return (Dir::default(), Dir::default(), Dir::default(), Dir::default());
	};
	if edge.from == edge.to {
		return self_reference_direction(graph_direction);
	}
	let (Some(from), Some(to)) = (
		graph.nodes.get(edge.from).and_then(|node| node.grid_coord),
		graph.nodes.get(edge.to).and_then(|node| node.grid_coord),
	) else {
		return (Dir::default(), Dir::default(), Dir::default(), Dir::default());
	};
	let direction = determine_direction(from, to);
	let is_backwards = match graph_direction {
		LayoutDirection::LR => matches!(direction, Dir::Left | Dir::UpperLeft | Dir::LowerLeft),
		LayoutDirection::TD => matches!(direction, Dir::Up | Dir::UpperLeft | Dir::UpperRight),
	};
	// A straight edge that skips over intermediate ranks would otherwise
	// share the in-between nodes' connecting cells; leave and enter on the
	// perpendicular side so it runs beside the chain with its own arrowhead.
	let skips_ranks = match graph_direction {
		LayoutDirection::LR => direction == Dir::Right && to.x - from.x > RANK_PITCH,
		LayoutDirection::TD => direction == Dir::Down && to.y - from.y > RANK_PITCH,
	};
	if skips_ranks {
		return match graph_direction {
			LayoutDirection::LR => (Dir::Down, Dir::Down, Dir::Right, Dir::Left),
			LayoutDirection::TD => (Dir::Right, Dir::Right, Dir::Down, Dir::Up),
		};
	}

	match (direction, graph_direction) {
		(Dir::LowerRight, LayoutDirection::LR) => (Dir::Down, Dir::Left, Dir::Right, Dir::Up),
		(Dir::LowerRight, LayoutDirection::TD) => (Dir::Right, Dir::Up, Dir::Down, Dir::Left),
		(Dir::UpperRight, LayoutDirection::LR) => (Dir::Up, Dir::Left, Dir::Right, Dir::Down),
		(Dir::UpperRight, LayoutDirection::TD) => (Dir::Right, Dir::Down, Dir::Up, Dir::Left),
		(Dir::LowerLeft, LayoutDirection::LR) => (Dir::Down, Dir::Down, Dir::Left, Dir::Up),
		(Dir::LowerLeft, LayoutDirection::TD) => (Dir::Left, Dir::Up, Dir::Down, Dir::Right),
		(Dir::UpperLeft, LayoutDirection::LR) => (Dir::Down, Dir::Down, Dir::Left, Dir::Down),
		(Dir::UpperLeft, LayoutDirection::TD) => (Dir::Right, Dir::Right, Dir::Up, Dir::Right),
		(Dir::Left, LayoutDirection::LR) if is_backwards => {
			(Dir::Down, Dir::Down, Dir::Left, Dir::Right)
		},
		(Dir::Up, LayoutDirection::TD) if is_backwards => {
			(Dir::Right, Dir::Right, Dir::Up, Dir::Down)
		},
		_ => (direction, direction.opposite(), direction, direction.opposite()),
	}
}

/// Route an edge using the shorter of its preferred and alternative A* paths.
pub fn determine_path(graph: &mut AsciiGraph, edge: EdgeId) {
	let Some(edge_data) = graph.edges.get(edge) else {
		return;
	};
	let (from_id, to_id) = (edge_data.from, edge_data.to);
	let source_subgraph = get_node_subgraph(graph, from_id);
	let target_subgraph = get_node_subgraph(graph, to_id);
	let effective_direction = if source_subgraph.is_some() && source_subgraph == target_subgraph {
		source_subgraph
			.and_then(|subgraph| graph.subgraphs.get(subgraph))
			.and_then(|subgraph| subgraph.direction)
			.unwrap_or(graph.config.direction)
	} else {
		graph.config.direction
	};
	let (preferred, preferred_end, alternative, alternative_end) =
		determine_start_and_end_dir(graph, edge, effective_direction);
	let (Some(from), Some(to)) = (
		graph.nodes.get(from_id).and_then(|node| node.grid_coord),
		graph.nodes.get(to_id).and_then(|node| node.grid_coord),
	) else {
		return;
	};

	let preferred_from = from.offset(preferred);
	let preferred_to = to.offset(preferred_end);
	let preferred_path = get_path(&graph.grid, preferred_from, preferred_to).map(merge_path);
	// Equal ports find the same route, and ties go to the preferred one.
	let alternative_path = if (alternative, alternative_end) == (preferred, preferred_end) {
		None
	} else {
		get_path(&graph.grid, from.offset(alternative), to.offset(alternative_end)).map(merge_path)
	};

	let (mut start_dir, mut end_dir, mut path) = match (preferred_path, alternative_path) {
		(Some(preferred_path), Some(alternative_path)) => {
			if preferred_path.len() <= alternative_path.len() {
				(preferred, preferred_end, preferred_path)
			} else {
				(alternative, alternative_end, alternative_path)
			}
		},
		(Some(path), None) => (preferred, preferred_end, path),
		(None, Some(path)) => (alternative, alternative_end, path),
		(None, None) => (preferred, preferred_end, vec![preferred_from, preferred_to]),
	};

	// Another edge joining the same two nodes may already run along this
	// route; drawing both on the same cells would merge their lines and
	// stack their labels. Re-route around every routed edge (repeats are
	// routed last, see `grid::create_mapping`), also trying to leave and
	// enter on the sides across the flow, as backward edges do.
	let parallel_taken = parallel_route_cells(graph, edge);
	if !parallel_taken.is_empty() && route_rank(&path, &parallel_taken).1 > 0 {
		let other_taken = other_route_cells(graph, edge);
		let all_taken = all_route_cells(graph, edge);
		let (side_a, side_b) = match effective_direction {
			LayoutDirection::LR => (Dir::Down, Dir::Up),
			LayoutDirection::TD => (Dir::Right, Dir::Left),
		};
		let pairs = [
			(preferred, preferred_end),
			(preferred, alternative_end),
			(alternative, preferred_end),
			(alternative, alternative_end),
			(side_a, side_a),
			(side_b, side_b),
			(side_a, side_b),
			(side_b, side_a),
		];
		let candidates = (0..).zip(pairs).filter_map(|(index, (start, end))| {
			// A repeated pair finds the same route with the same rank, and
			// `min_by_key` keeps the first of equal ranks.
			if pairs[..index].contains(&(start, end)) {
				return None;
			}
			let candidate =
				get_path_avoiding(&graph.grid, from.offset(start), to.offset(end), &all_taken)
					.map(merge_path)?;
			let shares_end_port = graph.edges.iter().enumerate().any(|(id, other)| {
				id != edge
					&& !other.path.is_empty()
					&& ((other.to == to_id && other.end_dir == end)
						|| (other.from == to_id && other.start_dir == end))
			});
			let shares_parallel_end = graph.edges.iter().enumerate().any(|(id, other)| {
				id != edge
					&& !other.path.is_empty()
					&& other.from == from_id
					&& other.to == to_id
					&& other.end_dir == end
			});
			// `draw::edge_drawing_path` moves a last segment that enters a port
			// another edge leaves from beside that edge's stem, so sharing those
			// cells draws no collision.
			let leaves_end_port = graph.edges.iter().enumerate().any(|(id, other)| {
				id != edge && !other.path.is_empty() && other.from == to_id && other.start_dir == end
			});
			let separated_end: HashSet<GridCoord> = if leaves_end_port && candidate.len() >= 3 {
				path_cells(&candidate[candidate.len() - 2..]).collect()
			} else {
				HashSet::new()
			};
			let other_shared = path_cells(&candidate)
				.filter(|cell| other_taken.contains(cell) && !separated_end.contains(cell))
				.count();
			let parallel_rank = route_rank(&candidate, &parallel_taken);
			Some((
				(
					parallel_rank.0,
					shares_parallel_end,
					other_shared,
					parallel_rank.2,
					shares_end_port,
					parallel_rank.1,
				),
				start,
				end,
				candidate,
			))
		});
		if let Some((_, start, end, candidate)) = candidates.min_by_key(|(rank, ..)| *rank) {
			(start_dir, end_dir, path) = (start, end, candidate);
		}
	}

	if let Some(edge) = graph.edges.get_mut(edge) {
		edge.start_dir = start_dir;
		edge.end_dir = end_dir;
		edge.path = path;
	}
}

/// Flatten the staircases of every routed edge without a label or bundle.
///
/// See [`straighten`]. It runs once all edges are routed, so ports stay as
/// routing chose them, and new cells stay clear of boxes and of every other
/// route's cells. Edges go in declaration order, and an earlier edge's new
/// cells can block a later edge, so the result depends on that order.
pub fn straighten_routes(graph: &mut AsciiGraph) {
	let eligible = |edge: &AsciiEdge| {
		edge.bundle.is_none() && edge.text.is_empty() && edge.path.array_windows().any(is_staircase)
	};
	if !graph.edges.iter().any(eligible) {
		return;
	}
	let mut taken: HashMap<GridCoord, u32> = HashMap::new();
	for cell in graph.edges.iter().flat_map(|edge| path_cells(&edge.path)) {
		*taken.entry(cell).or_default() += 1;
	}
	for edge in &mut graph.edges {
		if !eligible(edge) {
			continue;
		}
		for cell in path_cells(&edge.path) {
			if let Some(count) = taken.get_mut(&cell) {
				*count -= 1;
			}
		}
		let path = std::mem::take(&mut edge.path);
		let taken_by_others = |cell: GridCoord| taken.get(&cell).is_some_and(|&count| count > 0);
		edge.path = straighten(&graph.grid, path, taken_by_others);
		for cell in path_cells(&edge.path) {
			*taken.entry(cell).or_default() += 1;
		}
	}
}

/// Every grid cell crossed by the routed edges other than `edge`.
fn all_route_cells(graph: &AsciiGraph, edge: EdgeId) -> HashSet<GridCoord> {
	let mut cells = HashSet::new();
	for (id, other) in graph.edges.iter().enumerate() {
		if id != edge && !other.path.is_empty() {
			cells.extend(path_cells(&other.path));
		}
	}
	cells
}

/// Every grid cell crossed by the routed edges that do not join the same two
/// nodes as `edge`.
fn other_route_cells(graph: &AsciiGraph, edge: EdgeId) -> HashSet<GridCoord> {
	let mut cells = HashSet::new();
	let Some(this) = graph.edges.get(edge) else {
		return cells;
	};
	for (id, other) in graph.edges.iter().enumerate() {
		if id != edge && !this.joins_same_pair(other) && !other.path.is_empty() {
			cells.extend(path_cells(&other.path));
		}
	}
	cells
}

/// Every grid cell crossed by the already-routed edges that join the same two
/// nodes as `edge` (in either direction).
fn parallel_route_cells(graph: &AsciiGraph, edge: EdgeId) -> HashSet<GridCoord> {
	let mut cells = HashSet::new();
	let Some(this) = graph.edges.get(edge) else {
		return cells;
	};
	if this.from == this.to {
		return cells;
	}
	for (id, other) in graph.edges.iter().enumerate() {
		if id != edge && this.joins_same_pair(other) {
			cells.extend(path_cells(&other.path));
		}
	}
	cells
}

/// Sort key for a merged `path` against cells other routes already use:
/// `(entirely hidden under them, shared cell count, point count)`. A hidden
/// route draws nothing of its own, so any partly visible one beats it.
fn route_rank(path: &[GridCoord], cells: &HashSet<GridCoord>) -> (bool, usize, usize) {
	let (mut total, mut shared) = (0, 0);
	for cell in path_cells(path) {
		total += 1;
		shared += usize::from(cells.contains(&cell));
	}
	(shared == total, shared, path.len())
}

pub(super) fn edge_label_size(text: &str) -> (i32, i32) {
	split_lines(text)
		.map(display_width)
		.fold((0, 0), |(width, rows), line| {
			(width.max(i32::try_from(line).unwrap_or(i32::MAX)), rows.saturating_add(1))
		})
}

/// Cells a label gets on a segment between its drawn ends. A wide column
/// alone is not enough: a short vertical stem may hold only the arrowhead.
fn label_room(
	graph: &AsciiGraph,
	line: [GridCoord; 2],
	[from, to]: [DrawingCoord; 2],
	rows: i32,
	head: bool,
) -> i32 {
	let inner = |a: i32, b: i32| (a - b).abs() - 1 - i32::from(head);
	if from.y == to.y {
		inner(from.x, to.x).max(0)
	} else if from.x == to.x && inner(from.y, to.y) >= rows {
		graph.column_width.get(&line[0].x).copied().unwrap_or(0)
	} else {
		0
	}
}

/// Choose an edge segment for its label and widen a column of it to fit the
/// label.
pub(super) fn determine_label_line(graph: &mut AsciiGraph, edge: EdgeId, centers: &HashSet<i32>) {
	let Some(edge_data) = graph.edges.get(edge) else {
		return;
	};
	if edge_data.text.is_empty() || edge_data.path.len() < 2 {
		return;
	}
	let (label_width, rows) = edge_label_size(&edge_data.text);
	// The span a label asks of its run: the label plus a cell each side. An
	// endpoint column may need more cells than this to give it.
	let span = label_width.saturating_add(2);
	// Measured where the drawing puts the segments, so a short stem in a
	// column widened for another label holds no label over its arrowhead.
	let drawn = edge_drawing_path(graph, edge_data);
	let parallel = edge_data.from != edge_data.to
		&& graph.edges.iter().enumerate().any(|(id, other)| {
			id != edge && !other.path.is_empty() && edge_data.joins_same_pair(other)
		});
	let taken = parallel.then(|| all_route_cells(graph, edge));
	// Prefer a visible (unshared) run, then one with a widenable column. Among
	// those, the last fit wins; a run that needs a node's center column widened
	// does not fit. Otherwise prefer a gap, more room, then the first run.
	#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
	enum Fit {
		Grow(bool, i32, Reverse<usize>),
		Fits(usize),
	}
	// The best run demoted for needing a node's center widened.
	let mut demoted = None;
	let best = edge_data
		.path
		.array_windows()
		.zip(drawn.array_windows())
		.enumerate()
		.map(|(i, (&line, &points))| {
			let [a, b] = line;
			let (lo, hi) = (a.x.min(b.x), a.x.max(b.x));
			let column = label_column(centers, lo, hi);
			let visible = taken
				.as_ref()
				.is_none_or(|cells| path_cells(&line).any(|p| !cells.contains(&p)));
			let head = edge_data.has_arrow_end && i + 2 == drawn.len();
			let room = label_room(graph, line, points, rows, head);
			let grows_center = column.is_some_and(|x| {
				centers.contains(&x)
					&& required_column_width(graph, lo, hi, x, span)
						> graph.column_width.get(&x).copied().unwrap_or(0)
			});
			// A run already wide enough keeps its node's center as it is.
			let roomy = room >= span;
			let rank = |fit| (visible, column.is_some(), fit);
			let fit = if room >= label_width && (roomy || !grows_center) {
				Fit::Fits(i)
			} else {
				if room >= label_width {
					demoted = demoted.max(Some((rank(Fit::Fits(i)), i)));
				}
				Fit::Grow(column.is_some_and(|x| !centers.contains(&x)), room, Reverse(i))
			};
			let skipped = roomy && grows_center;
			(rank(fit), i, column.filter(|_| !skipped), skipped)
		})
		.max_by_key(|&(rank, ..)| rank);
	let Some((rank, index, column, skipped)) = best else {
		return;
	};
	let [a, b] = [edge_data.path[index], edge_data.path[index + 1]];
	let edge_data = &mut graph.edges[edge];
	edge_data.label_segment = Some(index);
	edge_data.label_fallback =
		demoted.and_then(|(prior, run)| (prior > rank && run != index).then_some(run));
	if let Some(col) = column {
		let required = required_column_width(graph, a.x.min(b.x), a.x.max(b.x), col, span);
		let width = graph.column_width.entry(col).or_default();
		*width = (*width).max(required);
	} else if skipped {
		// At padding_y 0 the run's row may have no cells; the route along it and
		// its label need one. Only a horizontal run can skip its center growth.
		let height = graph.row_height.entry(a.y).or_default();
		*height = (*height).max(1);
	}
}

/// Only the inner half of an endpoint column contributes to a horizontal run.
fn required_column_width(
	graph: &AsciiGraph,
	min_x: i32,
	max_x: i32,
	column: i32,
	target_span: i32,
) -> i32 {
	if min_x < max_x && (column == min_x || column == max_x) {
		let width = |x| graph.column_width.get(&x).copied().unwrap_or(0);
		let other_end = if column == min_x { max_x } else { min_x };
		let other_end_half = width(other_end) / 2;
		let interior: i32 = (min_x + 1..max_x).map(width).sum();
		let needed_half = (target_span - other_end_half - interior).max(0);
		needed_half.saturating_mul(2).max(target_span)
	} else {
		target_span
	}
}

/// Border columns anchor the box drawing and must never grow. On ties, a gap
/// is cheaper than resizing every box in the center column.
fn label_column(centers: &HashSet<i32>, lo: i32, hi: i32) -> Option<i32> {
	let middle = lo + (hi - lo) / 2;
	(lo..=hi)
		.filter(|x| !centers.contains(&(x - 1)) && !centers.contains(&(x + 1)))
		.min_by_key(|&x| ((x - middle).abs(), centers.contains(&x)))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn determines_axis_and_diagonal_directions() {
		let origin = GridCoord::new(2, 2);
		assert_eq!(determine_direction(origin, GridCoord::new(2, 1)), Dir::Up);
		assert_eq!(determine_direction(origin, GridCoord::new(2, 3)), Dir::Down);
		assert_eq!(determine_direction(origin, GridCoord::new(1, 2)), Dir::Left);
		assert_eq!(determine_direction(origin, GridCoord::new(3, 2)), Dir::Right);
		assert_eq!(determine_direction(origin, GridCoord::new(3, 3)), Dir::LowerRight);
	}
}
