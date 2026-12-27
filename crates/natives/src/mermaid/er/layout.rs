//! Place relationship labels as nodes so that routes cannot overwrite them.
use std::cmp::Reverse;

use super::{ErDiagram, build_entity_sections, entity_index, multi_box_size, split_lines};
use crate::mermaid::text::display_width;

pub(super) type Point = (i32, i32);
const SIDES: [Point; 4] = [(-1, 0), (1, 0), (0, -1), (0, 1)];

pub(super) struct Node {
	pub sections: Vec<Vec<String>>,
	pub origin:   Point,
	pub size:     Point,
}

#[derive(Clone, Copy, Default)]
pub(super) struct Port {
	pub marker:    Point,
	pub direction: Point,
}

pub(super) struct Layout {
	pub nodes: Vec<Node>,
	pub links: Vec<[Port; 2]>,
	pub size:  Point,
}

// A relationship is two links: entity -> label -> entity. Costing the label's
// displacement from the midpoint discourages doglegs without fixing its side.
fn place(nodes: &[Node], neighbours: &[Vec<usize>], entities: usize, columns: usize) -> Vec<Point> {
	let count = nodes.len();
	let rows = (count + count / 5).div_ceil(columns);
	let center_distance =
		|(x, y): Point| (2 * x - columns as i32 + 1).abs() + (2 * y - rows as i32 + 1).abs();
	let mut cells: Vec<_> = (0..rows * columns)
		.map(|i| ((i % columns) as i32, (i / columns) as i32))
		.collect();
	cells.sort_by_key(|&p| center_distance(p));
	let mut order: Vec<_> = (0..count).collect();
	order.sort_by_key(|&i| (Reverse(neighbours[i].len()), &nodes[i].sections[0]));
	let mut positions = vec![(0, 0); cells.len()];
	for (i, p) in order.into_iter().chain(count..cells.len()).zip(cells) {
		positions[i] = p;
	}
	let score = |points: &[Point]| {
		let mut cost = 0;
		for (i, adj) in neighbours.iter().enumerate() {
			let (x, y) = points[i];
			if i < entities {
				cost += adj.len().saturating_sub(2) as i32 * center_distance(points[i]);
				continue;
			}
			let from = points[adj[0]];
			let to = points[adj[1]];
			cost += 7 * ((from.0 + to.0 - 2 * x).abs() + (from.1 + to.1 - 2 * y).abs());
			for (col, row) in [from, to] {
				let dx = (col - x).abs();
				let dy = (row - y).abs();
				cost += 9 * (dx * dx + dy * dy) + 4 * dx + 6 * i32::from(dx != 0 && dy != 0);
			}
		}
		cost
	};
	// Fixed seed: repeated terminal redraws of the same diagram must not jump.
	let mut seed = 19_u64;
	let mut next = || {
		seed = seed * 16807 % 2_147_483_647;
		seed as usize
	};
	let mut cost = score(&positions);
	let mut best = positions.clone();
	let mut minimum = cost;
	let steps = positions.len() * 160;
	for step in 0..steps {
		let a = next() % count;
		let b = next() % positions.len();
		if a == b {
			continue;
		}
		positions.swap(a, b);
		let candidate = score(&positions);
		let temperature = 42.0 * (1.0 - step as f64 / steps as f64);
		if candidate <= cost
			|| next() as f64 / 2_147_483_647.0 < (f64::from(cost - candidate) / temperature).exp()
		{
			cost = candidate;
			if cost < minimum {
				minimum = cost;
				best.clone_from(&positions);
			}
		} else {
			positions.swap(a, b);
		}
	}
	best.truncate(count);
	best
}

fn centers(sizes: &mut [i32], gap: i32) -> i32 {
	let mut cursor = gap;
	for size in sizes {
		let width = *size;
		*size = cursor + width / 2;
		cursor += width + gap;
	}
	cursor
}

pub(super) fn plan(diagram: &ErDiagram, columns: usize) -> Option<Layout> {
	let entity_count = diagram.entities.len();
	let sections = diagram.entities.iter().map(build_entity_sections).chain(
		diagram
			.relationships
			.iter()
			.map(|r| vec![split_lines(&r.label).map(str::to_owned).collect()]),
	);
	let mut nodes: Vec<_> = sections
		.map(|sections| Node { sections, origin: (0, 0), size: (0, 0) })
		.collect();
	let mut neighbours = vec![Vec::new(); nodes.len()];
	let mut edges = Vec::new();
	for (i, r) in diagram.relationships.iter().enumerate() {
		let label = entity_count + i;
		for (u, v) in
			[(entity_index(diagram, &r.entity1)?, label), (label, entity_index(diagram, &r.entity2)?)]
		{
			edges.push([u, v]);
			neighbours[u].push(v);
			neighbours[v].push(u);
		}
	}
	let positions = place(&nodes, &neighbours, entity_count, columns);
	let mut groups = vec![[vec![], vec![], vec![], vec![]]; nodes.len()];
	for (i, &[u, v]) in edges.iter().enumerate() {
		for (end, (a, b)) in [(u, v), (v, u)].into_iter().enumerate() {
			let dx = positions[b].0 - positions[a].0;
			let dy = positions[b].1 - positions[a].1;
			let side = (0..4)
				.filter(|&k| a < entity_count || groups[a][k].is_empty())
				.min_by_key(|&k| {
					let (x, y) = SIDES[k];
					3 * groups[a][k].len() as i32 - 4 * (x * dx + y * dy)
				})?;
			groups[a][side].push((if side < 2 { dy } else { dx }, i, end));
		}
	}
	let mut widths = vec![3; columns];
	let mut heights = vec![3; positions.iter().map(|p| p.1 as usize).max()? + 1];
	for (i, node) in nodes.iter_mut().enumerate() {
		let s = &mut node.sections;
		node.size = if i < entity_count {
			let sides = &groups[i];
			let (w, h) = multi_box_size(s);
			let height = sides[0].len().max(sides[1].len()) as i32 + 2;
			s.last_mut()?
				.extend(std::iter::repeat_n(String::new(), (height - h).max(0) as usize));
			let width = 2 * sides[2].len().max(sides[3].len()) as i32 + 1;
			if width > w {
				let title = s[0].first_mut()?;
				title.push_str(&" ".repeat((width - 4) as usize - display_width(title)));
			}
			multi_box_size(s)
		} else {
			(
				s[0]
					.iter()
					.map(|l| display_width(l))
					.max()
					.unwrap_or(0)
					.max(1) as i32,
				s[0].len().max(1) as i32,
			)
		};
		let (x, y) = positions[i];
		widths[x as usize] = widths[x as usize].max(node.size.0);
		heights[y as usize] = heights[y as usize].max(node.size.1);
	}
	// Two opposing ports need room for their markers and one straight cell each.
	let size = (centers(&mut widths, 6), centers(&mut heights, 4));
	let mut links = vec![[Port::default(); 2]; edges.len()];
	for (i, node) in nodes.iter_mut().enumerate() {
		let (col, row) = positions[i];
		let (w, h) = node.size;
		let (cx, cy) = (widths[col as usize], heights[row as usize]);
		let (x, y) = (cx - w / 2, cy - h / 2);
		node.origin = (x, y);
		for (side, group) in groups[i].iter_mut().enumerate() {
			group.sort_unstable();
			let len = group.len() as i32;
			for (j, &(_, edge, end)) in group.iter().enumerate() {
				let horizontal = cy + j as i32 - len / 2;
				let vertical = cx + 2 * j as i32 - len + 1;
				let marker = match side {
					0 => (x - 1, horizontal),
					1 => (x + w, horizontal),
					2 => (vertical, y - 1),
					_ => (vertical, y + h),
				};
				links[edge][end] = Port { marker, direction: SIDES[side] };
			}
		}
	}
	Some(Layout { nodes, links, size })
}
