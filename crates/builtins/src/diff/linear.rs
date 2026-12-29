//! Line diff for inputs of any size.
//!
//! The shared Myers search takes time and memory that grow with the square of
//! the number of edits. Past [`EXACT_EDITS`] a linear-space search takes over:
//! Myers' divide-and-conquer variant, with the cost cutoff of GNU diff
//! (gnulib `diffseq`): a search that gets too expensive splits at the
//! furthest point it reached, so the script stays valid but may not be the
//! shortest. Lines that occur in one input only are set aside first; they
//! can never match, so this alone does not lengthen the script.

use std::{hash::Hash, ops::Range};

use stencil_diff::{Run, intern, myers_diff_bounded};

/// Most edits looked for with the shared search.
const EXACT_EDITS: usize = 1024;

/// Least search depth before a split is forced. The limit grows with the
/// square root of the input, so time stays near linear in practice.
const MIN_COST_LIMIT: isize = 4096;

/// Runs of a line diff, `None` once `cancelled` says so.
///
/// Up to [`EXACT_EDITS`] edits they are those of
/// [`stencil_diff::diff_line_tokens`]; past that the script may not be the
/// shortest, and lines whose changes are `ignored` are never kept at the
/// expense of others.
pub fn line_runs<T: Eq + Hash>(
	old: &[T],
	new: &[T],
	ignored: impl Fn(&T) -> bool,
	cancelled: &dyn Fn() -> bool,
) -> Option<Vec<Run>> {
	let prefix = old.iter().zip(new).take_while(|(old, new)| old == new).count();
	let (old, new) = (&old[prefix..], &new[prefix..]);
	let mut runs = Vec::new();
	push_run(&mut runs, prefix, false, false);
	if old.is_empty() || new.is_empty() {
		push_run(&mut runs, old.len(), true, false);
		push_run(&mut runs, new.len(), false, true);
		return Some(runs);
	}
	let (old_ids, new_ids) = intern(old, new);
	let exact = if old.len().abs_diff(new.len()) > EXACT_EDITS {
		None
	} else {
		myers_diff_bounded(&old_ids, &new_ids, EXACT_EDITS)
	};
	if cancelled() {
		return None;
	}
	runs.append(&mut match exact {
		Some(exact) => exact,
		None => {
			let id_count = old_ids
				.iter()
				.chain(&new_ids)
				.max()
				.map_or(0, |&id| id as usize + 1);
			let mut searched = vec![true; id_count];
			for (line, &id) in old.iter().chain(new).zip(old_ids.iter().chain(&new_ids)) {
				searched[id as usize] = !ignored(line);
			}
			let limit = MIN_COST_LIMIT.max((old.len() + new.len()).isqrt() as isize);
			search(&old_ids, &new_ids, &searched, limit, cancelled)?
		},
	});
	Some(runs)
}

fn push_run(runs: &mut Vec<Run>, count: usize, removed: bool, added: bool) {
	if count > 0 {
		runs.push(Run { count: count as u32, added, removed });
	}
}

/// An input without the lines the other one lacks or the search leaves out.
struct Side {
	ids:     Vec<u32>,
	/// Position of each id in the whole input.
	at:      Vec<u32>,
	/// Per line of the whole input: it has a counterpart.
	matched: Vec<bool>,
}

impl Side {
	fn new(ids: &[u32], other: &[u32], searched: &[bool]) -> Self {
		let mut shared = vec![false; searched.len()];
		for &id in other {
			shared[id as usize] = searched[id as usize];
		}
		let (at, kept) = (0u32..)
			.zip(ids)
			.filter(|&(_, &id)| shared[id as usize])
			.map(|(at, &id)| (at, id))
			.unzip();
		Self { ids: kept, at, matched: vec![false; ids.len()] }
	}
}

/// A part of the edit grid still to solve: `old[x0..x1]` against `new[y0..y1]`.
#[derive(Clone, Copy)]
struct Part {
	x0: isize,
	x1: isize,
	y0: isize,
	y1: isize,
}

/// Furthest old position per diagonal `x - y`, searching from both corners.
struct Frontiers {
	forward:  Vec<isize>,
	backward: Vec<isize>,
	/// Index of diagonal 0.
	zero:     isize,
	limit:    isize,
}

/// [`line_runs`] with the linear-space search, over interned lines;
/// `searched` tells per id whether it takes part in it, `limit` is the
/// search depth at which a split is forced.
fn search(
	old: &[u32],
	new: &[u32],
	searched: &[bool],
	limit: isize,
	cancelled: &dyn Fn() -> bool,
) -> Option<Vec<Run>> {
	let mut a = Side::new(old, new, searched);
	let mut b = Side::new(new, old, searched);
	let (n, m) = (a.ids.len() as isize, b.ids.len() as isize);
	let size = (n + m + 3) as usize;
	let mut frontiers = Frontiers {
		forward:  vec![0; size],
		backward: vec![0; size],
		zero:     m + 1,
		limit,
	};
	let mut parts = vec![Part { x0: 0, x1: n, y0: 0, y1: m }];
	while let Some(mut part) = parts.pop() {
		let mut keep = |x: isize, y: isize| {
			a.matched[a.at[x as usize] as usize] = true;
			b.matched[b.at[y as usize] as usize] = true;
		};
		while part.x0 < part.x1
			&& part.y0 < part.y1
			&& a.ids[part.x0 as usize] == b.ids[part.y0 as usize]
		{
			keep(part.x0, part.y0);
			part.x0 += 1;
			part.y0 += 1;
		}
		while part.x0 < part.x1
			&& part.y0 < part.y1
			&& a.ids[part.x1 as usize - 1] == b.ids[part.y1 as usize - 1]
		{
			part.x1 -= 1;
			part.y1 -= 1;
			keep(part.x1, part.y1);
		}
		if part.x0 == part.x1 || part.y0 == part.y1 {
			continue;
		}
		let (x, y) = frontiers.split(&a.ids, &b.ids, part, cancelled)?;
		parts.push(Part { x0: x, y0: y, ..part });
		parts.push(Part { x1: x, y1: y, ..part });
	}
	pair_around_matches(old, new, &mut a.matched, &mut b.matched);
	if searched.contains(&false) {
		pair_left_out(old, new, searched, &mut a.matched, &mut b.matched, cancelled)?;
		pair_around_matches(old, new, &mut a.matched, &mut b.matched);
	}
	Some(join(&a.matched, &b.matched))
}

impl Frontiers {
	/// A point on a shortest path through `part`, or on a good one once the
	/// search costs more than the limit.
	fn split(
		&mut self,
		a: &[u32],
		b: &[u32],
		part: Part,
		cancelled: &dyn Fn() -> bool,
	) -> Option<(isize, isize)> {
		let Part { x0, x1, y0, y1 } = part;
		let (zero, limit) = (self.zero, self.limit);
		let (fd, bd) = (&mut self.forward, &mut self.backward);
		let at = |diagonal: isize| (diagonal + zero) as usize;
		let (lowest, highest) = (x0 - y1, x1 - y0);
		let (fmid, bmid) = (x0 - y0, x1 - y1);
		let (mut fmin, mut fmax, mut bmin, mut bmax) = (fmid, fmid, bmid, bmid);
		// Whether the paths meet while the forward one is extended.
		let odd = (fmid - bmid) & 1 != 0;
		fd[at(fmid)] = x0;
		bd[at(bmid)] = x1;
		for cost in 1.. {
			if cancelled() {
				return None;
			}
			if fmin > lowest {
				fmin -= 1;
				fd[at(fmin - 1)] = -1;
			} else {
				fmin += 1;
			}
			if fmax < highest {
				fmax += 1;
				fd[at(fmax + 1)] = -1;
			} else {
				fmax -= 1;
			}
			let mut d = fmax;
			while d >= fmin {
				let (low, high) = (fd[at(d - 1)], fd[at(d + 1)]);
				let mut x = if low < high { high } else { low + 1 };
				while x < x1 && x - d < y1 && a[x as usize] == b[(x - d) as usize] {
					x += 1;
				}
				fd[at(d)] = x;
				if odd && bmin <= d && d <= bmax && bd[at(d)] <= x {
					return Some((x, x - d));
				}
				d -= 2;
			}
			if bmin > lowest {
				bmin -= 1;
				bd[at(bmin - 1)] = isize::MAX;
			} else {
				bmin += 1;
			}
			if bmax < highest {
				bmax += 1;
				bd[at(bmax + 1)] = isize::MAX;
			} else {
				bmax -= 1;
			}
			let mut d = bmax;
			while d >= bmin {
				let (low, high) = (bd[at(d - 1)], bd[at(d + 1)]);
				let mut x = if low < high { low } else { high - 1 };
				while x > x0 && x - d > y0 && a[x as usize - 1] == b[(x - d) as usize - 1] {
					x -= 1;
				}
				bd[at(d)] = x;
				if !odd && fmin <= d && d <= fmax && x <= fd[at(d)] {
					return Some((x, x - d));
				}
				d -= 2;
			}
			if cost >= limit {
				// The point furthest from its corner, clipped to the part.
				let forward = (fmin..=fmax)
					.rev()
					.step_by(2)
					.map(|d| {
						let x = fd[at(d)].min(x1).min(y1 + d);
						(x, x - d)
					})
					.max_by_key(|&(x, y)| x + y)
					.expect("a search covers at least one diagonal");
				let backward = (bmin..=bmax)
					.rev()
					.step_by(2)
					.map(|d| {
						let x = bd[at(d)].max(x0).max(y0 + d);
						(x, x - d)
					})
					.min_by_key(|&(x, y)| x + y)
					.expect("a search covers at least one diagonal");
				let gained = forward.0 + forward.1 - (x0 + y0);
				let gained_back = (x1 + y1) - (backward.0 + backward.1);
				return Some(if gained_back < gained {
					forward
				} else {
					backward
				});
			}
		}
		unreachable!("the paths meet within old + new steps")
	}
}

/// The end of the change (or of nothing) that starts at `x` and `y`. Both
/// inputs then hold one matched pair, or end.
fn change_end(old_matched: &[bool], new_matched: &[bool], x: usize, y: usize) -> (usize, usize) {
	let unmatched = |matched: &[bool]| matched.iter().take_while(|&&matched| !matched).count();
	(x + unmatched(&old_matched[x..]), y + unmatched(&new_matched[y..]))
}

/// Matches equal lines at both ends of every change: the lines the search
/// left out stay next to the ones it kept.
fn pair_around_matches(old: &[u32], new: &[u32], old_matched: &mut [bool], new_matched: &mut [bool]) {
	let (mut x, mut y) = (0, 0);
	while x < old.len() || y < new.len() {
		let (mut x1, mut y1) = change_end(old_matched, new_matched, x, y);
		let next = (x1 + 1, y1 + 1);
		while x < x1 && y < y1 && old[x] == new[y] {
			(old_matched[x], new_matched[y]) = (true, true);
			(x, y) = (x + 1, y + 1);
		}
		while x < x1 && y < y1 && old[x1 - 1] == new[y1 - 1] {
			(x1, y1) = (x1 - 1, y1 - 1);
			(old_matched[x1], new_matched[y1]) = (true, true);
		}
		(x, y) = next;
	}
}

/// Matches the lines the search left out among themselves, within each change.
fn pair_left_out(
	old: &[u32],
	new: &[u32],
	searched: &[bool],
	old_matched: &mut [bool],
	new_matched: &mut [bool],
	cancelled: &dyn Fn() -> bool,
) -> Option<()> {
	let left_out = |ids: &[u32], range: Range<usize>| -> (Vec<usize>, Vec<u32>) {
		range
			.map(|at| (at, ids[at]))
			.filter(|&(_, id)| !searched[id as usize])
			.unzip()
	};
	let (mut x, mut y) = (0, 0);
	while x < old.len() && y < new.len() {
		let (x1, y1) = change_end(old_matched, new_matched, x, y);
		let (old_at, old_ids) = left_out(old, x..x1);
		let (new_at, new_ids) = left_out(new, y..y1);
		let (mut i, mut j) = (0, 0);
		for run in line_runs(&old_ids, &new_ids, |_| false, cancelled)? {
			let count = run.count as usize;
			if !run.added && !run.removed {
				old_at[i..i + count].iter().for_each(|&at| old_matched[at] = true);
				new_at[j..j + count].iter().for_each(|&at| new_matched[at] = true);
			}
			i += if run.added { 0 } else { count };
			j += if run.removed { 0 } else { count };
		}
		(x, y) = (x1 + 1, y1 + 1);
	}
	Some(())
}

/// Forward-ordered runs; within a change, removed lines come first.
fn join(old_matched: &[bool], new_matched: &[bool]) -> Vec<Run> {
	let mut runs = Vec::new();
	let (mut x, mut y) = (0, 0);
	while x < old_matched.len() || y < new_matched.len() {
		let (x1, y1) = change_end(old_matched, new_matched, x, y);
		let (removed, added) = (x1 - x, y1 - y);
		(x, y) = (x1, y1);
		// Both sides at once: one side's run can be far longer than the other's.
		let common = old_matched[x..]
			.iter()
			.zip(&new_matched[y..])
			.take_while(|&(&old, &new)| old && new)
			.count();
		x += common;
		y += common;
		push_run(&mut runs, removed, true, false);
		push_run(&mut runs, added, false, true);
		push_run(&mut runs, common, false, false);
	}
	runs
}

#[cfg(test)]
mod tests {
	use stencil_diff::myers_diff;

	use super::*;

	fn long(old: &[u32], new: &[u32], cancelled: &dyn Fn() -> bool) -> Option<Vec<Run>> {
		search(old, new, &[true; 64], MIN_COST_LIMIT, cancelled)
	}

	/// Deterministic pseudo-random numbers below `bound`.
	fn random(seed: &mut u64, bound: u32) -> u32 {
		*seed ^= *seed << 13;
		*seed ^= *seed >> 7;
		*seed ^= *seed << 17;
		(*seed >> 32) as u32 % bound
	}

	/// Checks that `runs` turns `old` into `new`; returns its edit count.
	fn check(old: &[u32], new: &[u32], runs: &[Run]) -> usize {
		let (mut x, mut y, mut edits) = (0, 0, 0);
		for run in runs {
			let count = run.count as usize;
			assert!(count > 0);
			if run.removed {
				x += count;
				edits += count;
			} else if run.added {
				y += count;
				edits += count;
			} else {
				assert_eq!(old[x..x + count], new[y..y + count]);
				x += count;
				y += count;
			}
		}
		assert_eq!((x, y), (old.len(), new.len()));
		edits
	}

	#[test]
	fn scripts_are_valid_and_as_short_as_the_exact_ones() {
		let mut seed = 0x9e37_79b9_7f4a_7c15;
		for case in 0..4000 {
			let words = 1 + random(&mut seed, 12);
			let mut input = |max: u32| -> Vec<u32> {
				let len = random(&mut seed, max);
				(0..len).map(|_| random(&mut seed, words)).collect()
			};
			let (old, new) = (input(40), input(40));
			let found = check(&old, &new, &long(&old, &new, &|| false).unwrap());
			assert_eq!(found, check(&old, &new, &myers_diff(&old, &new)), "{case}: {old:?} {new:?}");
		}
	}

	#[test]
	fn a_search_over_the_cost_limit_still_gives_a_valid_script() {
		let mut seed = 42;
		let mut input = |len: usize| -> Vec<u32> { (0..len).map(|_| random(&mut seed, 2)).collect() };
		let (old, new) = (input(30_000), input(30_000));
		let edits = check(&old, &new, &long(&old, &new, &|| false).unwrap());
		// Two random bit strings share about 81% of their length.
		assert!(edits < 60_000 * 25 / 100, "{edits}");
	}

	#[test]
	fn a_forced_split_gives_a_valid_script_of_near_shortest_length() {
		let inputs: Vec<Vec<u32>> = (0..=6u32)
			.flat_map(|len| (0..1 << len).map(move |bits: u32| (0..len).map(|at| bits >> at & 1).collect()))
			.collect();
		let (mut shortest, mut found) = (0, [0; 3]);
		for (old, new) in inputs.iter().flat_map(|old| inputs.iter().map(move |new| (old, new))) {
			shortest += check(old, new, &myers_diff(old, new));
			for (limit, found) in (1..).zip(&mut found) {
				*found += check(old, new, &search(old, new, &[true; 2], limit, &|| false).unwrap());
			}
		}
		// The first limit is low enough to matter, yet costs little.
		assert!(shortest < found[0] && found[0] < shortest * 102 / 100, "{shortest} {found:?}");
		assert!(found.is_sorted_by(|more, less| more >= less), "{shortest} {found:?}");
	}

	// Exactly 1024 edits, with two shortest scripts: past the limit the ignored
	// line would give way.
	#[test]
	fn up_to_the_exact_limit_the_shared_search_decides() {
		let old: Vec<u32> = [0, 1].into_iter().chain([2; 511]).collect();
		let new: Vec<u32> = [1, 0].into_iter().chain([3; 511]).collect();
		let exact = myers_diff(&old, &new);
		assert_eq!(check(&old, &new, &exact), EXACT_EDITS);
		assert_eq!(line_runs(&old, &new, |&line| line == 1, &|| false).as_ref(), Some(&exact));
		let longer: Vec<u32> = new.iter().copied().chain([3]).collect();
		assert_ne!(line_runs(&old, &longer, |&line| line == 1, &|| false).unwrap()[0], exact[0]);
	}

	#[test]
	fn cancelling_stops_the_search() {
		let mut seed = 7;
		let mut input = |len: usize| -> Vec<u32> { (0..len).map(|_| random(&mut seed, 2)).collect() };
		let (old, new) = (input(30_000), input(30_000));
		let polls = std::cell::Cell::new(0);
		let cancelled = || {
			polls.set(polls.get() + 1);
			polls.get() > 3
		};
		assert_eq!(long(&old, &new, &cancelled), None);
		assert_eq!(polls.get(), 4);
	}

	// Two shortest scripts exist: only the one that moves the blank lines is
	// nothing but ignored changes.
	#[test]
	fn ignored_lines_give_way_to_others() {
		let blank = u32::MAX;
		let block = |k: u32, moved: bool| {
			let (a, b) = (3 * k, 3 * k + 1);
			if moved { [3 * k + 2, a, blank, b, blank] } else { [3 * k + 2, a, b, blank, blank] }
		};
		let old: Vec<u32> = (0..600).flat_map(|k| block(k, false)).collect();
		let new: Vec<u32> = (0..600).flat_map(|k| block(k, true)).collect();
		let runs = line_runs(&old, &new, |&line| line == blank, &|| false).unwrap();
		check(&old, &new, &runs);
		let (mut x, mut y) = (0, 0);
		for run in runs {
			let count = run.count as usize;
			assert!(!run.removed || old[x..x + count].iter().all(|&line| line == blank));
			assert!(!run.added || new[y..y + count].iter().all(|&line| line == blank));
			x += if run.added { 0 } else { count };
			y += if run.removed { 0 } else { count };
		}
	}
}
