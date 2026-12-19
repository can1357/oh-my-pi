//! Logical-grid placement and conversion to character-space coordinates.

use std::collections::HashMap;

use super::{
	AsciiGraph, GridCoord, LayoutDirection, NodeId, SubgraphId, bundling, draw, layering, routing,
	shapes::{self, ShapeRenderOptions},
};
use crate::mermaid::canvas::DrawingCoord;

/// Convert a logical grid position to the center of its character-space cell.
pub fn grid_to_drawing_coord(graph: &AsciiGraph, target: GridCoord) -> DrawingCoord {
	let x = (0..target.x)
		.map(|column| graph.column_width.get(&column).copied().unwrap_or(0))
		.sum::<i32>();
	let y = (0..target.y)
		.map(|row| graph.row_height.get(&row).copied().unwrap_or(0))
		.sum::<i32>();
	let column_width = graph.column_width.get(&target.x).copied().unwrap_or(0);
	let row_height = graph.row_height.get(&target.y).copied().unwrap_or(0);
	DrawingCoord::new(
		x + column_width.div_euclid(2) + graph.offset_x,
		y + row_height.div_euclid(2) + graph.offset_y,
	)
}

/// Convert every logical point in an edge path to character-space coordinates.
pub fn line_to_drawing(graph: &AsciiGraph, line: &[GridCoord]) -> Vec<DrawingCoord> {
	line
		.iter()
		.map(|&coordinate| grid_to_drawing_coord(graph, coordinate))
		.collect()
}

/// Reserve a node's 3×3 grid block, shifting perpendicular to flow on
/// collision.
pub fn reserve_spot_in_grid(
	graph: &mut AsciiGraph,
	node: NodeId,
	mut requested: GridCoord,
) -> GridCoord {
	let direction = graph.config.direction;
	while graph.grid.contains_key(&requested) {
		match direction {
			LayoutDirection::LR => requested.y += routing::RANK_PITCH,
			LayoutDirection::TD => requested.x += routing::RANK_PITCH,
		}
	}

	for dx in 0..3 {
		for dy in 0..3 {
			graph
				.grid
				.insert(GridCoord::new(requested.x + dx, requested.y + dy), node);
		}
	}
	if let Some(ascii_node) = graph.nodes.get_mut(node) {
		ascii_node.grid_coord = Some(requested);
	}
	requested
}

/// Expand the three grid columns and rows occupied by a node to fit its shape.
pub fn set_column_width(graph: &mut AsciiGraph, node: NodeId) {
	let Some(ascii_node) = graph.nodes.get(node) else {
		return;
	};
	let Some(grid_coord) = ascii_node.grid_coord else {
		return;
	};
	let dimensions =
		shapes::shape_dimensions(ascii_node.shape, &ascii_node.label, &ShapeRenderOptions {
			use_ascii: graph.config.use_ascii,
			padding:   graph.config.box_border_padding,
		});
	let needs_subgraph_overhead = has_incoming_edge_from_outside_subgraph(graph, node);

	for (offset, width) in dimensions.grid_columns.into_iter().enumerate() {
		// A center column needs a cell of its own, or a port lands on the corner.
		let width = if offset == 1 { width.max(1) } else { width };
		let coordinate = grid_coord.x + offset as i32;
		graph
			.column_width
			.entry(coordinate)
			.and_modify(|current| *current = (*current).max(width))
			.or_insert(width);
	}
	for (offset, height) in dimensions.grid_rows.into_iter().enumerate() {
		let coordinate = grid_coord.y + offset as i32;
		graph
			.row_height
			.entry(coordinate)
			.and_modify(|current| *current = (*current).max(height))
			.or_insert(height);
	}

	if grid_coord.x > 0 {
		let padding = graph.config.padding_x;
		graph
			.column_width
			.entry(grid_coord.x - 1)
			.and_modify(|current| *current = (*current).max(padding))
			.or_insert(padding);
	}
	if grid_coord.y > 0 {
		let padding = graph.config.padding_y + if needs_subgraph_overhead { 4 } else { 0 };
		graph
			.row_height
			.entry(grid_coord.y - 1)
			.and_modify(|current| *current = (*current).max(padding))
			.or_insert(padding);
	}
}

/// Add default dimensions for grid cells introduced only by an edge path.
pub fn increase_grid_size_for_path(graph: &mut AsciiGraph, path: &[GridCoord], start_head: bool) {
	// A route needs a cell to show in, and half of a padding of 1 is none.
	let size = |padding: i32| {
		if padding > 0 {
			padding.div_euclid(2).max(1)
		} else {
			padding.div_euclid(2)
		}
	};
	let (width, height) = (size(graph.config.padding_x), size(graph.config.padding_y));
	for coordinate in path {
		graph.column_width.entry(coordinate.x).or_insert(width);
		graph.row_height.entry(coordinate.y).or_insert(height);
	}
	// A start head needs a stem cell before the route's first bend. When that
	// bend is in the gap beside the box, the gap's center must leave one: two
	// cells after the box, three before it.
	let [port, bend, ..] = path else {
		return;
	};
	let step = (bend.x - port.x, bend.y - port.y);
	let (at, sizes) = if step.1 == 0 {
		(bend.x, &mut graph.column_width)
	} else {
		(bend.y, &mut graph.row_height)
	};
	if start_head
		&& step.0.abs() + step.1.abs() == 1
		&& at.rem_euclid(routing::RANK_PITCH) == routing::RANK_PITCH - 1
		&& let Some(size) = sizes.get_mut(&at)
		&& *size > 0
	{
		*size = (*size).max(if step.0 + step.1 > 0 { 2 } else { 3 });
	}
}

/// Return the deepest subgraph that directly or transitively contains a node.
pub fn get_node_subgraph(graph: &AsciiGraph, node: NodeId) -> Option<SubgraphId> {
	let mut innermost = None;
	for (subgraph_id, subgraph) in graph.subgraphs.iter().enumerate() {
		if subgraph.nodes.contains(&node)
			&& innermost.is_none_or(|current| is_ancestor_or_self(graph, current, subgraph_id))
		{
			innermost = Some(subgraph_id);
		}
	}
	innermost
}

fn is_ancestor_or_self(graph: &AsciiGraph, candidate: SubgraphId, target: SubgraphId) -> bool {
	let mut current = Some(target);
	while let Some(subgraph_id) = current {
		if subgraph_id == candidate {
			return true;
		}
		current = graph
			.subgraphs
			.get(subgraph_id)
			.and_then(|subgraph| subgraph.parent);
	}
	false
}

/// Return the node's innermost direction override or the graph direction.
pub fn effective_direction(graph: &AsciiGraph, node: NodeId) -> LayoutDirection {
	get_node_subgraph(graph, node)
		.and_then(|subgraph| graph.subgraphs.get(subgraph)?.direction)
		.unwrap_or(graph.config.direction)
}

fn has_incoming_edge_from_outside_subgraph(graph: &AsciiGraph, node: NodeId) -> bool {
	let Some(node_subgraph) = get_node_subgraph(graph, node) else {
		return false;
	};
	let has_external_edge = graph
		.edges
		.iter()
		.any(|edge| edge.to == node && get_node_subgraph(graph, edge.from) != Some(node_subgraph));
	if !has_external_edge {
		return false;
	}

	let Some(node_y) = graph
		.nodes
		.get(node)
		.and_then(|node| node.grid_coord)
		.map(|coord| coord.y)
	else {
		return true;
	};
	for &other_node in &graph.subgraphs[node_subgraph].nodes {
		if other_node == node {
			continue;
		}
		let Some(other_y) = graph
			.nodes
			.get(other_node)
			.and_then(|other| other.grid_coord)
			.map(|coord| coord.y)
		else {
			continue;
		};
		let other_has_external_edge = graph.edges.iter().any(|edge| {
			edge.to == other_node && get_node_subgraph(graph, edge.from) != Some(node_subgraph)
		});
		if other_has_external_edge && other_y < node_y {
			return false;
		}
	}
	true
}

fn calculate_subgraph_bounding_box(graph: &mut AsciiGraph, subgraph_id: SubgraphId) {
	let Some(subgraph) = graph.subgraphs.get(subgraph_id) else {
		return;
	};
	if subgraph.nodes.is_empty() {
		return;
	}
	let children = subgraph.children.clone();
	for child in &children {
		calculate_subgraph_bounding_box(graph, *child);
	}

	let (mut min_x, mut min_y) = (i32::MAX, i32::MAX);
	let (mut max_x, mut max_y) = (i32::MIN, i32::MIN);
	for child in children {
		let Some(child) = graph.subgraphs.get(child) else {
			continue;
		};
		if !child.nodes.is_empty() {
			min_x = min_x.min(child.min_x);
			min_y = min_y.min(child.min_y);
			max_x = max_x.max(child.max_x);
			max_y = max_y.max(child.max_y);
		}
	}

	let nodes = graph.subgraphs[subgraph_id].nodes.clone();
	for node in nodes {
		let Some(node) = graph.nodes.get(node) else {
			continue;
		};
		let (Some(coordinate), Some(drawing)) = (node.drawing_coord, node.drawing.as_ref()) else {
			continue;
		};
		min_x = min_x.min(coordinate.x);
		min_y = min_y.min(coordinate.y);
		max_x = max_x.max(coordinate.x + drawing.width() - 1);
		max_y = max_y.max(coordinate.y + drawing.height() - 1);
	}
	if min_x > max_x {
		return;
	}

	let subgraph_padding = 2;
	let subgraph_label_space = 2;
	let subgraph = &mut graph.subgraphs[subgraph_id];
	subgraph.min_x = min_x - subgraph_padding;
	subgraph.min_y = min_y - subgraph_padding - subgraph_label_space;
	subgraph.max_x = max_x + subgraph_padding;
	subgraph.max_y = max_y + subgraph_padding;
}

fn ensure_subgraph_spacing(graph: &mut AsciiGraph) {
	let roots: Vec<_> = graph
		.subgraphs
		.iter()
		.enumerate()
		.filter_map(|(id, subgraph)| {
			(subgraph.parent.is_none() && !subgraph.nodes.is_empty()).then_some(id)
		})
		.collect();
	let minimum_spacing = 1;
	for (position, &left_id) in roots.iter().enumerate() {
		for &right_id in &roots[position + 1..] {
			let [left, right] = graph
				.subgraphs
				.get_disjoint_mut([left_id, right_id])
				.expect("root subgraph ids are distinct and in bounds");

			if left.min_x < right.max_x && left.max_x > right.min_x {
				if left.max_y >= right.min_y - minimum_spacing && left.min_y < right.min_y {
					right.min_y = left.max_y + minimum_spacing + 1;
				} else if right.max_y >= left.min_y - minimum_spacing && right.min_y < left.min_y {
					left.min_y = right.max_y + minimum_spacing + 1;
				}
			}
			if left.min_y < right.max_y && left.max_y > right.min_y {
				if left.max_x >= right.min_x - minimum_spacing && left.min_x < right.min_x {
					right.min_x = left.max_x + minimum_spacing + 1;
				} else if right.max_x >= left.min_x - minimum_spacing && right.min_x < left.min_x {
					left.min_x = right.max_x + minimum_spacing + 1;
				}
			}
		}
	}
}

/// Shift subgraph and node coordinates so no subgraph border is negative.
pub fn offset_drawing_for_subgraphs(graph: &mut AsciiGraph) {
	if graph.subgraphs.is_empty() {
		return;
	}
	let min_x = graph
		.subgraphs
		.iter()
		.fold(0, |minimum, subgraph| minimum.min(subgraph.min_x));
	let min_y = graph
		.subgraphs
		.iter()
		.fold(0, |minimum, subgraph| minimum.min(subgraph.min_y));
	let offset_x = -min_x;
	let offset_y = -min_y;
	if offset_x == 0 && offset_y == 0 {
		return;
	}

	graph.offset_x = offset_x;
	graph.offset_y = offset_y;
	// An empty subgraph's bounds are never laid out; shifting them on every
	// redraw would push its 1×1 box, and the canvas, further out each time.
	for subgraph in graph
		.subgraphs
		.iter_mut()
		.filter(|subgraph| !subgraph.nodes.is_empty())
	{
		subgraph.min_x += offset_x;
		subgraph.min_y += offset_y;
		subgraph.max_x += offset_x;
		subgraph.max_y += offset_y;
	}
	for node in &mut graph.nodes {
		if let Some(coordinate) = &mut node.drawing_coord {
			coordinate.x += offset_x;
			coordinate.y += offset_y;
		}
	}
	graph
		.canvas
		.ensure_size(graph.canvas.width() + offset_x, graph.canvas.height() + offset_y);
	graph
		.role_canvas
		.ensure_size(graph.role_canvas.width() + offset_x, graph.role_canvas.height() + offset_y);
}

/// Perform node placement, edge routing, drawing-coordinate mapping, and
/// subgraph sizing.
pub fn create_mapping(graph: &mut AsciiGraph) {
	let direction = graph.config.direction;
	// An edge repeating an earlier edge's node pair is rerouted around every
	// other route (`routing::determine_path`), so it is routed after all of
	// them; declaration order must not decide what it can avoid.
	let repeats: Vec<bool> = (0..graph.edges.len())
		.map(|id| {
			let edge = &graph.edges[id];
			edge.from != edge.to
				&& graph.edges[..id]
					.iter()
					.any(|other| edge.joins_same_pair(other))
		})
		.collect();
	// A rerouted repeat may need to pass outside the first row (LR) or column
	// (TD) of nodes to reach a free port; leave a corridor there, and drop it
	// again below when no route uses it.
	let corridor = if repeats.contains(&true) {
		routing::RANK_PITCH
	} else {
		0
	};
	let layering = layering::layer(graph);
	for row in &layering.order {
		for &node in row {
			let pitch = routing::RANK_PITCH;
			let (level, position) =
				(layering.rank[node] as i32 * pitch, layering.slot[node] as i32 * pitch + corridor);
			let requested = match direction {
				LayoutDirection::LR => GridCoord::new(level, position),
				LayoutDirection::TD => GridCoord::new(position, level),
			};
			reserve_spot_in_grid(graph, node, requested);
		}
	}

	for node in 0..graph.nodes.len() {
		set_column_width(graph, node);
	}
	bundling::analyze_edge_bundles(graph);
	bundling::process_bundles(graph);
	let first_pass = (0..graph.edges.len()).filter(|&edge| !repeats[edge]);
	let second_pass = (0..graph.edges.len()).filter(|&edge| repeats[edge]);
	for edge in first_pass.chain(second_pass) {
		let already_routed_bundle =
			graph.edges[edge].bundle.is_some() && !graph.edges[edge].path.is_empty();
		if !already_routed_bundle {
			routing::determine_path(graph, edge);
		}
	}
	routing::straighten_routes(graph);
	if corridor > 0 {
		let cross = |coord: &GridCoord| match direction {
			LayoutDirection::LR => coord.y,
			LayoutDirection::TD => coord.x,
		};
		let corridor_used = graph
			.edges
			.iter()
			.flat_map(|edge| &edge.path)
			.chain(graph.bundles.iter().flat_map(|bundle| &bundle.shared_path))
			.any(|coord| cross(coord) < corridor);
		if !corridor_used {
			match direction {
				LayoutDirection::LR => graph.row_height.retain(|&y, _| y >= corridor),
				LayoutDirection::TD => graph.column_width.retain(|&x, _| x >= corridor),
			}
		}
	}
	let centers = graph
		.nodes
		.iter()
		.filter_map(|n| n.grid_coord.map(|p| p.x + 1))
		.collect();
	// Label placement widens columns, so it keeps declaration order.
	for edge in 0..graph.edges.len() {
		let path = graph.edges[edge].path.clone();
		increase_grid_size_for_path(graph, &path, graph.edges[edge].has_arrow_start);
		routing::determine_label_line(graph, edge, &centers);
	}

	position_drawings(graph);
}

/// Layout rounds that may widen gaps for subgraph frames, capped so
/// degenerate paddings cannot loop.
const FRAME_ROUNDS: usize = 4;

pub(super) fn position_drawings(graph: &mut AsciiGraph) {
	// Frame room follows the current sizes, so a rejected label trial leaves
	// none of it behind.
	for ((is_column, index), extra) in std::mem::take(&mut graph.frame_growth) {
		*graph.grid_sizes(is_column).entry(index).or_default() -= extra;
	}
	// Widening gaps leaves box sizes alone, so boxes are drawn once.
	let drawings: Vec<_> = (0..graph.nodes.len())
		.map(|node| draw::draw_node(graph, node))
		.collect();
	for (node, drawing) in graph.nodes.iter_mut().zip(drawings) {
		node.drawing = Some(drawing);
	}
	for round in 0.. {
		for node in 0..graph.nodes.len() {
			if let Some(grid_coordinate) = graph.nodes[node].grid_coord {
				graph.nodes[node].drawing_coord = Some(grid_to_drawing_coord(graph, grid_coordinate));
			}
		}
		for subgraph_id in 0..graph.subgraphs.len() {
			calculate_subgraph_bounding_box(graph, subgraph_id);
		}
		if graph.subgraphs.is_empty() || round == FRAME_ROUNDS {
			break;
		}
		let gaps = frame_gaps(graph);
		if gaps.is_empty() {
			break;
		}
		for (gap, extra) in gaps {
			*graph.grid_sizes(gap.0).entry(gap.1).or_default() += extra;
			*graph.frame_growth.entry(gap).or_default() += extra;
		}
	}
	ensure_subgraph_spacing(graph);
	graph.size_canvases_to_grid();
	offset_drawing_for_subgraphs(graph);
}

/// Grid cells and drawn rectangle (`[left, top, right, bottom]`) of a box or
/// of a subgraph frame around its boxes.
struct Area {
	columns: (i32, i32),
	rows:    (i32, i32),
	rect:    [i32; 4],
}

/// Gaps to widen, keyed by (is a column, index), so that no subgraph frame
/// is drawn over or against a box outside it or an unrelated frame. A box
/// placed between the subgraph's own boxes cannot be cleared by spacing and
/// is left where it is.
fn frame_gaps(graph: &AsciiGraph) -> HashMap<(bool, i32), i32> {
	let boxes: Vec<Option<Area>> = graph
		.nodes
		.iter()
		.map(|node| {
			let (grid, at, drawing) = (node.grid_coord?, node.drawing_coord?, node.drawing.as_ref()?);
			Some(Area {
				columns: (grid.x, grid.x + 2),
				rows:    (grid.y, grid.y + 2),
				rect:    [at.x, at.y, at.x + drawing.width() - 1, at.y + drawing.height() - 1],
			})
		})
		.collect();
	let frames: Vec<Option<Area>> = graph
		.subgraphs
		.iter()
		.map(|subgraph| {
			let mut members = subgraph
				.nodes
				.iter()
				.filter_map(|&node| boxes[node].as_ref());
			let first = members.next()?;
			let (columns, rows) = members.fold((first.columns, first.rows), |(c, r), area| {
				(
					(c.0.min(area.columns.0), c.1.max(area.columns.1)),
					(r.0.min(area.rows.0), r.1.max(area.rows.1)),
				)
			});
			let rect = [subgraph.min_x, subgraph.min_y, subgraph.max_x, subgraph.max_y];
			Some(Area { columns, rows, rect })
		})
		.collect();

	// Growth of a gap so that `high`, past it, ends one blank cell from `low`,
	// before it. A route through the gap runs along its center, so that cell
	// must clear both too, or the route runs along a wall.
	let room = |is_column: bool, gap: i32, low: i32, high: i32| {
		let base = low + 2 - high;
		let axis = |at: GridCoord| if is_column { at.x } else { at.y };
		if !graph
			.edges
			.iter()
			.any(|edge| edge.path.iter().any(|&at| axis(at) == gap))
		{
			return base;
		}
		let sizes = if is_column {
			&graph.column_width
		} else {
			&graph.row_height
		};
		let size = sizes.get(&gap).copied().unwrap_or(0);
		let at = grid_to_drawing_coord(graph, GridCoord::new(gap, gap));
		let start = if is_column { at.x } else { at.y } - size.div_euclid(2);
		// The center, `start + (size + extra) / 2`, lies strictly between
		// `low` and `high + extra`.
		base
			.max(2 * (low + 1 - start) - size)
			.max(size - 2 * (high - start) + 1)
	};
	let mut gaps = HashMap::new();
	let mut clear = |frame: &Area, other: &Area| {
		let [left, top, right, bottom] = frame.rect;
		let [x0, y0, x1, y1] = other.rect;
		if x0 > right + 1 || x1 < left - 1 || y0 > bottom + 1 || y1 < top - 1 {
			return;
		}
		// Widen the gap just outside the frame's boxes, on the other's side.
		let (after, before) =
			((frame.columns.1 + 1, frame.rows.1 + 1), (frame.columns.0 - 1, frame.rows.0 - 1));
		let options = [
			(other.columns.0 > frame.columns.1)
				.then(|| ((true, after.0), room(true, after.0, right, x0))),
			(other.columns.1 < frame.columns.0)
				.then(|| ((true, before.0), room(true, before.0, x1, left))),
			(other.rows.0 > frame.rows.1)
				.then(|| ((false, after.1), room(false, after.1, bottom, y0))),
			(other.rows.1 < frame.rows.0).then(|| ((false, before.1), room(false, before.1, y1, top))),
		];
		if let Some((gap, extra)) = options
			.into_iter()
			.flatten()
			.min_by_key(|&(_, extra)| extra)
		{
			let size = gaps.entry(gap).or_insert(0);
			*size = extra.max(*size);
		}
	};
	let mut member = vec![false; graph.nodes.len()];
	for (id, subgraph) in graph.subgraphs.iter().enumerate() {
		let Some(frame) = &frames[id] else {
			continue;
		};
		member.fill(false);
		for &node in &subgraph.nodes {
			member[node] = true;
		}
		for (node, area) in boxes.iter().enumerate() {
			if let Some(area) = area
				&& !member[node]
			{
				clear(frame, area);
			}
		}
		// Frames sharing a box are nested; each other pair is checked once.
		for (other_id, other) in frames.iter().enumerate().skip(id + 1) {
			if let Some(other) = other
				&& !graph.subgraphs[other_id]
					.nodes
					.iter()
					.any(|&node| member[node])
			{
				clear(frame, other);
			}
		}
	}
	gaps
}

#[cfg(test)]
mod tests {
	use std::collections::HashMap;

	use super::*;
	use crate::mermaid::{
		canvas::{Canvas, RoleCanvas},
		flowchart::{AsciiConfig, AsciiNode, AsciiSubgraph, NodeShape},
	};

	fn node(index: NodeId) -> AsciiNode {
		AsciiNode {
			name: format!("N{index}"),
			label: format!("node {index}"),
			shape: NodeShape::Rectangle,
			index,
			grid_coord: None,
			drawing_coord: None,
			drawing: None,
			drawn: false,
		}
	}

	fn graph(direction: LayoutDirection, node_count: usize) -> AsciiGraph {
		AsciiGraph {
			nodes:        (0..node_count).map(node).collect(),
			edges:        Vec::new(),
			canvas:       Canvas::new(1, 1),
			role_canvas:  RoleCanvas::new(1, 1),
			grid:         HashMap::new(),
			column_width: HashMap::new(),
			row_height:   HashMap::new(),
			subgraphs:    Vec::new(),
			config:       AsciiConfig {
				use_ascii: false,
				padding_x: 5,
				padding_y: 5,
				box_border_padding: 1,
				direction,
			},
			offset_x:     0,
			offset_y:     0,
			bundles:      Vec::new(),
			frame_growth: HashMap::new(),
		}
	}

	#[test]
	fn grid_coordinate_uses_prior_sizes_and_centers_target_cell() {
		let mut graph = graph(LayoutDirection::TD, 0);
		graph.column_width.extend([(0, 2), (1, 4), (2, 6)]);
		graph.row_height.extend([(0, 3), (1, 5)]);
		graph.offset_x = 1;
		graph.offset_y = 2;
		assert_eq!(grid_to_drawing_coord(&graph, GridCoord::new(2, 1)), DrawingCoord::new(10, 7));
	}

	#[test]
	fn collisions_shift_perpendicular_to_each_layout_direction() {
		let mut top_down = graph(LayoutDirection::TD, 2);
		assert_eq!(
			reserve_spot_in_grid(&mut top_down, 0, GridCoord::new(0, 0)),
			GridCoord::new(0, 0)
		);
		assert_eq!(
			reserve_spot_in_grid(&mut top_down, 1, GridCoord::new(0, 0)),
			GridCoord::new(4, 0)
		);

		let mut left_right = graph(LayoutDirection::LR, 2);
		assert_eq!(
			reserve_spot_in_grid(&mut left_right, 0, GridCoord::new(0, 0)),
			GridCoord::new(0, 0)
		);
		assert_eq!(
			reserve_spot_in_grid(&mut left_right, 1, GridCoord::new(0, 0)),
			GridCoord::new(0, 4)
		);
	}

	#[test]
	fn node_subgraph_prefers_innermost_and_direction_falls_back_to_graph() {
		let mut graph = graph(LayoutDirection::TD, 2);
		graph.subgraphs = vec![
			AsciiSubgraph {
				name:      "outer".into(),
				nodes:     vec![0, 1],
				parent:    None,
				children:  vec![1],
				min_x:     0,
				min_y:     0,
				max_x:     0,
				max_y:     0,
				direction: Some(LayoutDirection::TD),
			},
			AsciiSubgraph {
				name:      "inner".into(),
				nodes:     vec![1],
				parent:    Some(0),
				children:  Vec::new(),
				min_x:     0,
				min_y:     0,
				max_x:     0,
				max_y:     0,
				direction: Some(LayoutDirection::LR),
			},
		];
		assert_eq!(get_node_subgraph(&graph, 0), Some(0));
		assert_eq!(get_node_subgraph(&graph, 1), Some(1));
		assert_eq!(effective_direction(&graph, 0), LayoutDirection::TD);
		assert_eq!(effective_direction(&graph, 1), LayoutDirection::LR);
	}
}
