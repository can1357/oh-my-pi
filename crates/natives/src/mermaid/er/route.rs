//! Reserve boxes and marker stems before routing. Only a perpendicular straight
//! segment may cross a previous line; bends and overlapping runs are obstacles.
use std::{cmp::Reverse, collections::BinaryHeap};

use super::layout::{Layout, Point, Port};

const BLOCKED: u8 = 16;
const HORIZONTAL: u8 = 3;
const VERTICAL: u8 = 12;
const BEND: u32 = 4;
const CROSSING: u32 = 24;

struct Grid {
	width:    usize,
	cells:    Vec<u8>,
	distance: Vec<u32>,
	parent:   Vec<usize>,
	changed:  Vec<usize>,
	queue:    BinaryHeap<Reverse<(u32, u32, usize)>>,
	budget:   usize,
}

impl Grid {
	const fn index(&self, (x, y): Point) -> usize {
		y as usize * self.width + x as usize
	}

	const fn point(&self, index: usize) -> Point {
		((index % self.width) as i32, (index / self.width) as i32)
	}

	fn reserve(&mut self, point: Point) -> Option<usize> {
		let i = self.index(point);
		if self.cells[i] != 0 {
			return None;
		}
		self.cells[i] = BLOCKED;
		Some(i)
	}

	fn stem(&mut self, port: Port, entity: bool) -> Option<Vec<usize>> {
		let (x, y) = port.marker;
		let (dx, dy) = port.direction;
		if entity && dx == 0 {
			self.reserve((x - 1, y))?;
		}
		let depth = if entity {
			if dx == 0 { 2 } else { 3 }
		} else {
			1
		};
		(0..depth)
			.map(|i| self.reserve((x + dx * i, y + dy * i)))
			.collect()
	}

	const fn distance_to(&self, start: usize, end: usize) -> u32 {
		let from = self.point(start);
		let to = self.point(end);
		from.0.abs_diff(to.0) + from.1.abs_diff(to.1)
	}

	// Search states distinguish arrivals along each axis, since a subsequent
	// turn costs more than continuing straight. Reuse the workspace across
	// links.
	fn path(&mut self, start: usize, end: usize, axes: [usize; 2]) -> Option<Vec<usize>> {
		for s in self.changed.drain(..) {
			self.distance[s] = u32::MAX;
		}
		self.queue.clear();
		let root = start * 2 + axes[0];
		self.distance[root] = 0;
		self.changed.push(root);
		self.queue.push(Reverse((0, 0, root)));
		while let Some(Reverse((_, cost, state))) = self.queue.pop() {
			self.budget = self.budget.checked_sub(1)?;
			if cost != self.distance[state] {
				continue;
			}
			let p = state / 2;
			if p == end {
				let mut path = vec![end];
				let mut s = state;
				while s != root {
					s = self.parent[s];
					path.push(s / 2);
				}
				path.reverse();
				return Some(path);
			}
			for (side, q) in [p + 1, p.wrapping_sub(1), p + self.width, p.wrapping_sub(self.width)]
				.into_iter()
				.enumerate()
			{
				let axis = side / 2;
				if q >= self.cells.len()
					|| q == start
					|| (axis == 0 && p / self.width != q / self.width)
				{
					continue;
				}
				let turn = axis != state % 2;
				if turn && p != start && self.cells[p] != 0 {
					continue;
				}
				let crossing = q != end && self.cells[q] != 0;
				if crossing && self.cells[q] != if axis == 0 { VERTICAL } else { HORIZONTAL } {
					continue;
				}
				let candidate = cost
					+ 1
					+ BEND * (u32::from(turn) + u32::from(q == end && axis != axes[1]))
					+ CROSSING * u32::from(crossing);
				let next = q * 2 + axis;
				if candidate >= self.distance[next] {
					continue;
				}
				if self.distance[next] == u32::MAX {
					self.changed.push(next);
				}
				self.distance[next] = candidate;
				self.parent[next] = state;
				self
					.queue
					.push(Reverse((candidate + self.distance_to(q, end), candidate, next)));
			}
		}
		None
	}
}

pub(super) struct Routes {
	pub lines:     Vec<(Point, u8, usize)>,
	pub crossings: usize,
	pub bends:     usize,
}

const fn bit((x, y): Point) -> u8 {
	match (x, y) {
		(1, 0) => 1,
		(-1, 0) => 2,
		(0, 1) => 4,
		_ => 8,
	}
}

pub(super) fn route(layout: &Layout) -> Option<Routes> {
	let (width, height) = layout.size;
	let area = width as usize * height as usize;
	if area > 256 * 1024 {
		return None;
	}
	let mut grid = Grid {
		width:    width as usize,
		cells:    vec![0; area],
		distance: vec![u32::MAX; 2 * area],
		parent:   vec![0; 2 * area],
		changed:  vec![],
		queue:    BinaryHeap::new(),
		budget:   500_000,
	};
	for node in &layout.nodes {
		let (x, y) = node.origin;
		let (w, h) = node.size;
		for row in y..y + h {
			let start = grid.index((x, row));
			grid.cells[start..start + w as usize].fill(BLOCKED);
		}
	}
	let mut jobs = Vec::new();
	for (i, &[a, b]) in layout.links.iter().enumerate() {
		let from = grid.stem(a, i % 2 == 0)?;
		let to = grid.stem(b, i % 2 == 1)?;
		jobs.push((grid.distance_to(*from.last()?, *to.last()?), i, from, to));
	}
	jobs.sort_by_key(|j| (j.0, j.1));
	let mut result = Routes { lines: vec![], crossings: 0, bends: 0 };
	// A short early route may fence off a later one. Give that link first choice
	// once.
	for attempt in 0..2 {
		let mut failed = None;
		for (index, (_, i, a, b)) in jobs.iter().enumerate() {
			let ports = layout.links[*i];
			let axes = ports.map(|p| usize::from(p.direction.0 == 0));
			let Some(path) = grid.path(*a.last()?, *b.last()?, axes) else {
				failed = Some(index);
				break;
			};
			let [start, end] = ports.map(|port| {
				let (x, y) = port.marker;
				let (dx, dy) = port.direction;
				(x - dx, y - dy)
			});
			let mut points = Vec::with_capacity(a.len() + b.len() + path.len());
			points.push(start);
			points.extend(
				a[..a.len() - 1]
					.iter()
					.chain(&path)
					.chain(b[..b.len() - 1].iter().rev())
					.map(|&k| grid.point(k)),
			);
			points.push(end);
			for &[prev, p, next] in points.array_windows() {
				let mask = bit((prev.0 - p.0, prev.1 - p.1)) | bit((next.0 - p.0, next.1 - p.1));
				let k = grid.index(p);
				if grid.cells[k] == 0 {
					grid.cells[k] = mask;
				} else if grid.cells[k] != BLOCKED {
					grid.cells[k] |= mask;
					result.crossings += 1;
				}
				result.bends += usize::from(mask != HORIZONTAL && mask != VERTICAL);
				result.lines.push((p, mask, *i / 2));
			}
		}
		let Some(index) = failed else {
			for (p, mask, _) in &mut result.lines {
				let cell = grid.cells[grid.index(*p)];
				if cell != BLOCKED {
					*mask = cell;
				}
			}
			// An unlabeled relationship still needs a continuous line through its
			// label slot.
			for (i, links) in layout.links.as_chunks::<2>().0.iter().enumerate() {
				let label = &layout.nodes[layout.nodes.len() - layout.links.len() / 2 + i];
				if label.sections[0].iter().all(String::is_empty) {
					result.lines.push((
						label.origin,
						bit(links[0][1].direction) | bit(links[1][0].direction),
						i,
					));
				}
			}
			return Some(result);
		};
		if attempt != 0 || index == 0 || grid.budget == 0 {
			return None;
		}
		jobs[..=index].rotate_right(1);
		for cell in &mut grid.cells {
			if *cell != BLOCKED {
				*cell = 0;
			}
		}
		result.lines.clear();
		result.crossings = 0;
		result.bends = 0;
	}
	None
}
