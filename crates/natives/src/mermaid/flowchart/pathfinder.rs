use std::{
	collections::{HashMap, HashSet},
	ops::ControlFlow,
};

use super::{GridCoord, NodeId};
use crate::utils::Fx;

#[derive(Clone, Copy)]
struct QueueItem {
	coord:    GridCoord,
	priority: i32,
}

#[derive(Default)]
struct MinHeap {
	items: Vec<QueueItem>,
}

impl MinHeap {
	fn push(&mut self, item: QueueItem) {
		// Sift with a hole: one write per level instead of a swap.
		let mut index = self.items.len();
		self.items.push(item);
		while index > 0 {
			let parent = (index - 1) >> 1;
			if item.priority >= self.items[parent].priority {
				break;
			}
			self.items[index] = self.items[parent];
			index = parent;
		}
		self.items[index] = item;
	}

	fn pop(&mut self) -> Option<QueueItem> {
		let last = self.items.pop()?;
		let Some(&top) = self.items.first() else {
			return Some(last);
		};
		let len = self.items.len();
		let mut index = 0;
		loop {
			let mut child = 2 * index + 1;
			if child >= len {
				break;
			}
			// On ties the parent stays, and the left child wins over the right.
			if child + 1 < len && self.items[child + 1].priority < self.items[child].priority {
				child += 1;
			}
			if self.items[child].priority >= last.priority {
				break;
			}
			self.items[index] = self.items[child];
			index = child;
		}
		self.items[index] = last;
		Some(top)
	}
}

/// Manhattan distance with an extra penalty when both axes differ.
pub fn heuristic(a: GridCoord, b: GridCoord) -> i32 {
	let dx = (a.x - b.x).abs();
	let dy = (a.y - b.y).abs();
	dx + dy + i32::from(dx != 0 && dy != 0)
}

#[derive(Clone, Copy)]
struct SearchBounds {
	min_x:           i32,
	max_x:           i32,
	min_y:           i32,
	max_y:           i32,
	/// Columns in the box.
	width:           i64,
	/// Cells in the box: sizes the expansion budget and the dense store.
	area:            i64,
	expansion_limit: usize,
}

const MOVE_DIRS: [GridCoord; 4] =
	[GridCoord::new(1, 0), GridCoord::new(-1, 0), GridCoord::new(0, 1), GridCoord::new(0, -1)];
const MIN_ROUTING_MARGIN: i32 = 8;
/// Extra step cost for entering an avoided cell: outweighs any realistic
/// detour, so overlap is only chosen when no way around exists.
const AVOID_PENALTY: i32 = 1_000;
const MIN_EXPANSION_BUDGET: i64 = 256;
const MAX_EXPANSION_BUDGET: i64 = 50_000;
/// A search moves to a dense store after expanding this share (1 in N) of its
/// area.
const DENSE_SHARE: i64 = 32;

fn search_bounds_for<S: ::std::hash::BuildHasher>(
	grid: &HashMap<GridCoord, NodeId, S>,
	from: GridCoord,
	to: GridCoord,
) -> SearchBounds {
	let mut min_x = from.x.min(to.x);
	let mut max_x = from.x.max(to.x);
	let mut min_y = from.y.min(to.y);
	let mut max_y = from.y.max(to.y);

	for coord in grid.keys() {
		min_x = min_x.min(coord.x);
		max_x = max_x.max(coord.x);
		min_y = min_y.min(coord.y);
		max_y = max_y.max(coord.y);
	}

	let width = i64::from(max_x) - i64::from(min_x) + 1;
	let height = i64::from(max_y) - i64::from(min_y) + 1;
	let margin = i64::from(MIN_ROUTING_MARGIN).max((width.max(height) + 1) / 2);
	let clamp = |value: i64| value.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32;
	let min_x = clamp(i64::from(min_x).saturating_sub(margin).max(0));
	let max_x = clamp(i64::from(max_x).saturating_add(margin));
	let min_y = clamp(i64::from(min_y).saturating_sub(margin).max(0));
	let max_y = clamp(i64::from(max_y).saturating_add(margin));
	let width = i64::from(max_x) - i64::from(min_x) + 1;
	let area = width.saturating_mul(i64::from(max_y) - i64::from(min_y) + 1);
	let expansion_limit =
		MAX_EXPANSION_BUDGET.min(MIN_EXPANSION_BUDGET.max(area.saturating_mul(4))) as usize;

	SearchBounds { min_x, max_x, min_y, max_y, width, area, expansion_limit }
}

const fn inside_bounds(coord: GridCoord, bounds: SearchBounds) -> bool {
	coord.x >= bounds.min_x
		&& coord.x <= bounds.max_x
		&& coord.y >= bounds.min_y
		&& coord.y <= bounds.max_y
}

/// Find a four-directional A* path through unoccupied grid cells.
pub fn get_path<S: ::std::hash::BuildHasher>(
	grid: &HashMap<GridCoord, NodeId, S>,
	from: GridCoord,
	to: GridCoord,
) -> Option<Vec<GridCoord>> {
	get_path_avoiding(grid, from, to, &HashSet::new())
}

/// Search state of one probed cell. `blocked` and `avoided` cache the
/// `grid` and `avoid` lookups, which a cell would otherwise repeat for each
/// of its neighbours.
#[derive(Clone, Copy)]
struct Cell {
	cost:    i32,
	/// Index into [`MOVE_DIRS`] of the step that reached this cell.
	step:    Option<u8>,
	blocked: bool,
	avoided: bool,
}

/// [`get_path`] that steps onto `avoid` cells (another edge's route) only when
/// no route around them exists.
pub fn get_path_avoiding<S: ::std::hash::BuildHasher, A: ::std::hash::BuildHasher>(
	grid: &HashMap<GridCoord, NodeId, S>,
	from: GridCoord,
	to: GridCoord,
	avoid: &HashSet<GridCoord, A>,
) -> Option<Vec<GridCoord>> {
	let bounds = search_bounds_for(grid, from, to);
	let mut queue = MinHeap::default();
	queue.push(QueueItem { coord: from, priority: 0 });
	let mut expansions = 0;
	let mut sparse = Sparse { cells: HashMap::default(), grid, avoid, to };
	sparse
		.cells
		.insert(from, Cell { cost: 0, step: None, blocked: false, avoided: false });
	// A dense store costs its whole area up front, so a search moves to one
	// only once it has expanded a share of that area. The budget bounds its
	// memory, and the store needs the source inside the clipped box.
	let area = bounds.area;
	let pause = if inside_bounds(from, bounds) && area <= MAX_EXPANSION_BUDGET {
		(area / DENSE_SHARE) as usize
	} else {
		usize::MAX
	};
	if let ControlFlow::Break(path) =
		search(&mut sparse, &mut queue, &mut expansions, to, bounds, pause)
	{
		return path;
	}
	let blank = Cell { cost: i32::MAX, step: None, blocked: false, avoided: false };
	let mut dense =
		Dense { cells: vec![blank; area as usize], bounds, width: bounds.width as usize };
	for &at in grid.keys() {
		if inside_bounds(at, bounds) {
			dense.at(at).blocked = true;
		}
	}
	for &at in avoid {
		if inside_bounds(at, bounds) {
			dense.at(at).avoided = true;
		}
	}
	for (at, cell) in sparse.cells {
		*dense.at(at) = cell;
	}
	search(&mut dense, &mut queue, &mut expansions, to, bounds, usize::MAX)
		.break_value()
		.flatten()
}

/// The per-cell state one search runs over.
trait Cells {
	fn at(&mut self, at: GridCoord) -> &mut Cell;
}

/// A flat vector over the whole box, with `blocked` and `avoided` filled in
/// up front. Unlike [`Sparse`], it marks blocked cells `avoided` too: harmless,
/// since [`search`] skips a blocked cell other than the target before it reads
/// `avoided`.
struct Dense {
	cells:  Vec<Cell>,
	bounds: SearchBounds,
	width:  usize,
}

impl Cells for Dense {
	fn at(&mut self, at: GridCoord) -> &mut Cell {
		&mut self.cells
			[(at.y - self.bounds.min_y) as usize * self.width + (at.x - self.bounds.min_x) as usize]
	}
}

/// A map of the cells probed so far, each looking up `grid` and `avoid` the
/// first time it is reached.
struct Sparse<'a, S, A> {
	cells: HashMap<GridCoord, Cell, Fx>,
	grid:  &'a HashMap<GridCoord, NodeId, S>,
	avoid: &'a HashSet<GridCoord, A>,
	to:    GridCoord,
}

impl<S: std::hash::BuildHasher, A: std::hash::BuildHasher> Cells for Sparse<'_, S, A> {
	fn at(&mut self, next: GridCoord) -> &mut Cell {
		self.cells.entry(next).or_insert_with(|| {
			let blocked = self.grid.contains_key(&next);
			Cell {
				cost: i32::MAX,
				step: None,
				blocked,
				avoided: (!blocked || next == self.to) && self.avoid.contains(&next),
			}
		})
	}
}

/// Run A* until it finishes, or pause once it has made `pause` expansions so
/// the caller can move its cells to another store and resume.
fn search(
	cells: &mut impl Cells,
	queue: &mut MinHeap,
	expansions: &mut usize,
	to: GridCoord,
	bounds: SearchBounds,
	pause: usize,
) -> ControlFlow<Option<Vec<GridCoord>>> {
	loop {
		if *expansions >= pause && !queue.items.is_empty() {
			return ControlFlow::Continue(());
		}
		let Some(item) = queue.pop() else {
			return ControlFlow::Break(None);
		};
		if *expansions >= bounds.expansion_limit {
			return ControlFlow::Break(None);
		}
		*expansions += 1;
		let current = item.coord;

		if current == to {
			let mut path = vec![current];
			let mut cursor = current;
			while let Some(step) = cells.at(cursor).step {
				let direction = MOVE_DIRS[usize::from(step)];
				cursor = GridCoord::new(cursor.x - direction.x, cursor.y - direction.y);
				path.push(cursor);
			}
			path.reverse();
			return ControlFlow::Break(Some(path));
		}

		let current_cost = cells.at(current).cost;
		for (step, direction) in (0..).zip(MOVE_DIRS) {
			let next = GridCoord::new(
				current.x.saturating_add(direction.x),
				current.y.saturating_add(direction.y),
			);
			if !inside_bounds(next, bounds) {
				continue;
			}
			let cell = cells.at(next);
			if cell.blocked && next != to {
				continue;
			}

			let penalty = if cell.avoided { AVOID_PENALTY } else { 0 };
			let new_cost = current_cost + 1 + penalty;
			if new_cost < cell.cost {
				*cell = Cell { cost: new_cost, step: Some(step), ..*cell };
				queue.push(QueueItem { coord: next, priority: new_cost + heuristic(next, to) });
			}
		}
	}
}

/// Remove intermediate coordinates along straight path segments.
pub fn merge_path(path: Vec<GridCoord>) -> Vec<GridCoord> {
	if path.len() <= 2 {
		return path;
	}

	let mut merged = Vec::with_capacity(path.len());
	merged.push(path[0]);
	for &[previous, current, next] in path.array_windows() {
		let previous_step = (current.x - previous.x, current.y - previous.y);
		let next_step = (next.x - current.x, next.y - current.y);
		if previous_step != next_step {
			merged.push(current);
		}
	}
	merged.push(*path.last().expect("path has at least three coordinates"));
	merged
}

/// Five points whose segments step one way, across, the same way and across
/// again: a staircase, which turns three times and can turn once instead.
pub fn is_staircase(&[start, first, second, third, end]: &[GridCoord; 5]) -> bool {
	step(start, first) == step(second, third) && step(first, second) == step(third, end)
}

/// Flatten the staircases of a merged `path`.
///
/// The route keeps its length and the two end segments of each staircase keep
/// their directions. A move replaces the middle three points with one new
/// corner, and is made only when the cells it adds are free of boxes, not
/// `taken` and not on the route, counting cells an earlier move left.
pub fn straighten<S: ::std::hash::BuildHasher>(
	grid: &HashMap<GridCoord, NodeId, S>,
	mut path: Vec<GridCoord>,
	taken: impl Fn(GridCoord) -> bool,
) -> Vec<GridCoord> {
	let mut own: HashSet<GridCoord> = path_cells(&path).collect();
	let mut at = 0;
	while let Some(&points) = path[at..].first_chunk::<5>() {
		let [_, first, second, third, _] = points;
		let corner = GridCoord::new(first.x + third.x - second.x, first.y + third.y - second.y);
		let new_cells = run_cells(first, corner)
			.chain(run_cells(corner, third))
			.filter(move |&cell| cell != third);
		if is_staircase(&points)
			&& new_cells
				.clone()
				.all(|cell| !grid.contains_key(&cell) && !taken(cell) && !own.contains(&cell))
		{
			own.extend(new_cells);
			path.splice(at + 1..at + 4, [corner]);
			// Only the windows holding the new corner changed. Earlier ones keep
			// their points, and what blocks them only grew.
			at = at.saturating_sub(3);
		} else {
			at += 1;
		}
	}
	path
}

/// Expand a merged path back into the cells its segments cross.
pub fn path_cells(path: &[GridCoord]) -> impl Iterator<Item = GridCoord> + '_ {
	path.first().copied().into_iter().chain(
		path
			.array_windows()
			.flat_map(|&[from, to]| run_cells(from, to)),
	)
}

/// The cells after `from` up to and including `to`. A diagonal jump (an
/// unroutable fallback) walks both axes until each reaches its end.
fn run_cells(from: GridCoord, to: GridCoord) -> impl Iterator<Item = GridCoord> + Clone {
	let (span_x, span_y) = ((to.x - from.x).abs(), (to.y - from.y).abs());
	let (dx, dy) = step(from, to);
	(1..=span_x.max(span_y))
		.map(move |k| GridCoord::new(from.x + dx * k.min(span_x), from.y + dy * k.min(span_y)))
}

/// Unit step from `from` toward `to` on each axis.
const fn step(from: GridCoord, to: GridCoord) -> (i32, i32) {
	((to.x - from.x).signum(), (to.y - from.y).signum())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn routes_straight_across_empty_grid() {
		let grid = HashMap::new();
		assert_eq!(
			get_path(&grid, GridCoord::new(0, 0), GridCoord::new(3, 0)),
			Some(vec![
				GridCoord::new(0, 0),
				GridCoord::new(1, 0),
				GridCoord::new(2, 0),
				GridCoord::new(3, 0),
			])
		);
	}

	#[test]
	fn routes_around_an_obstacle_with_heap_tie_breaking() {
		let grid = HashMap::from([(GridCoord::new(1, 0), 0)]);
		assert_eq!(
			get_path(&grid, GridCoord::new(0, 0), GridCoord::new(2, 0)),
			Some(vec![
				GridCoord::new(0, 0),
				GridCoord::new(0, 1),
				GridCoord::new(1, 1),
				GridCoord::new(2, 1),
				GridCoord::new(2, 0),
			])
		);
	}

	#[test]
	fn returns_none_when_destination_is_enclosed() {
		let grid = HashMap::from([
			(GridCoord::new(0, 1), 0),
			(GridCoord::new(2, 1), 0),
			(GridCoord::new(1, 0), 0),
			(GridCoord::new(1, 2), 0),
		]);
		assert_eq!(get_path(&grid, GridCoord::new(0, 0), GridCoord::new(1, 1)), None);
	}

	#[test]
	fn starts_outside_the_bounds_clamped_at_zero() {
		// Bundling routes from junctions at y = -1, above the clamped bounds.
		let to = GridCoord::new(1, 0);
		let grid = HashMap::from([(to, 0)]);
		assert_eq!(get_path(&grid, GridCoord::new(1, -1), to), Some(vec![GridCoord::new(1, -1), to]));
	}

	#[test]
	fn collapses_collinear_runs() {
		let path = vec![
			GridCoord::new(0, 0),
			GridCoord::new(1, 0),
			GridCoord::new(2, 0),
			GridCoord::new(2, 1),
			GridCoord::new(2, 2),
		];
		assert_eq!(merge_path(path), vec![
			GridCoord::new(0, 0),
			GridCoord::new(2, 0),
			GridCoord::new(2, 2)
		]);
	}

	fn staircase() -> Vec<GridCoord> {
		[(0, 0), (2, 0), (2, 3), (5, 3), (5, 5)]
			.map(|(x, y)| GridCoord::new(x, y))
			.to_vec()
	}

	#[test]
	fn straightens_a_staircase_into_one_bend() {
		let grid = HashMap::new();
		let flat = [(0, 0), (5, 0), (5, 5)].map(|(x, y)| GridCoord::new(x, y));
		assert_eq!(straighten(&grid, staircase(), |_| false), flat);
		// A taken cell on a segment the route already runs along does not matter.
		assert_eq!(straighten(&grid, staircase(), |cell| cell == GridCoord::new(1, 0)), flat);
	}

	#[test]
	fn keeps_a_staircase_whose_new_cells_are_blocked() {
		let grid = HashMap::new();
		// Every new cell: both runs and the corner (5, 0).
		for blocked in [(3, 0), (4, 0), (5, 0), (5, 1), (5, 2)].map(|(x, y)| GridCoord::new(x, y)) {
			let boxed = HashMap::from([(blocked, 0)]);
			assert_eq!(straighten(&boxed, staircase(), |_| false), staircase(), "box at {blocked:?}");
			assert_eq!(straighten(&grid, staircase(), |cell| cell == blocked), staircase());
		}
	}

	#[test]
	fn never_straightens_a_route_across_itself() {
		let coords = |cells: &[(i32, i32)]| {
			cells
				.iter()
				.map(|&(x, y)| GridCoord::new(x, y))
				.collect::<Vec<_>>()
		};
		// Flattening the first staircase over (2, 8) would cross the last segment
		// at (4, 8), so only the second one flattens.
		let path = coords(&[(2, 2), (2, 4), (7, 4), (7, 8), (10, 8), (10, 12), (4, 12), (4, 6)]);
		let flat = coords(&[(2, 2), (2, 4), (10, 4), (10, 12), (4, 12), (4, 6)]);
		assert_eq!(straighten(&HashMap::new(), path, |_| false), flat);
		// Flattening the last staircase over (4, 0) would run back over (4, 1)
		// and (4, 2) at the start of the route.
		let path = coords(&[
			(4, 2),
			(4, 1),
			(6, 1),
			(6, 5),
			(-1, 5),
			(-1, 0),
			(1, 0),
			(1, 3),
			(4, 3),
			(4, 4),
		]);
		assert_eq!(straighten(&HashMap::new(), path.clone(), |_| false), path);
	}
}
