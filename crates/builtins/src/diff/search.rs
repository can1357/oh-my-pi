//! Bounded line-diff search. Small changes use the shared jsdiff ordering;
//! expensive searches can return a longer edit script rather than retain a
//! quadratic number of paths.

use std::hash::Hash;

use foldhash::HashMap;
use stencil_diff::{Run, myers_diff_bounded};

const EXACT_EDITS: usize = 512;
const EXACT_WORK: usize = 2 * 1024 * 1024;
const MIN_SEARCH_DEPTH: isize = 1024;
const POLL_INTERVAL: usize = 1024;

const OLD: u8 = 1;
const NEW: u8 = 2;
const SHARED: u8 = OLD | NEW;
const IGNORED: u8 = 4;
const SHARED_IGNORED: u8 = SHARED | IGNORED;

/// Returns `None` if cancelled. Ignored lines give way to meaningful lines in
/// the approximate search, but can still match inside the resulting gaps.
pub(super) fn line_runs<T: Eq + Hash>(
	old: &[T],
	new: &[T],
	ignored: impl Fn(&T) -> bool,
	cancelled: impl Fn() -> bool,
) -> Option<Vec<Run>> {
	let mut poll = Poll { cancelled: &cancelled, remaining: POLL_INTERVAL };
	let runs = line_runs_with_poll(old, new, ignored, &mut poll)?;
	poll.check()?;
	Some(runs)
}

fn line_runs_with_poll<'a, T: Eq + Hash>(
	old: &'a [T],
	new: &'a [T],
	ignored: impl Fn(&T) -> bool,
	poll: &mut Poll<'_>,
) -> Option<Vec<Run>> {
	poll.check()?;
	let mut prefix = 0;
	for (a, b) in old.iter().zip(new) {
		poll.step()?;
		if a != b {
			break;
		}
		prefix += 1;
	}
	let (old, new) = (&old[prefix..], &new[prefix..]);
	let mut runs = Vec::new();
	push_run(&mut runs, prefix, Edit::Keep);
	if old.is_empty() || new.is_empty() {
		push_run(&mut runs, old.len(), Edit::Remove);
		push_run(&mut runs, new.len(), Edit::Add);
		return Some(runs);
	}

	let mut ids = HashMap::default();
	let mut intern = |lines: &'a [T]| {
		let mut tokens = Vec::with_capacity(lines.len());
		for line in lines {
			poll.step()?;
			let next = ids.len() as u32;
			tokens.push(*ids.entry(line).or_insert(next));
		}
		Some(tokens)
	};
	let (a, b) = (intern(old)?, intern(new)?);
	let id_count = ids.len();
	drop(ids);

	// The shared engine can't poll. Cap both its path count (O(D²)) and
	// matching work (O((N + M)D)) between polls on the interned IDs.
	let limit = EXACT_EDITS.min(EXACT_WORK / (a.len() + b.len()));
	if limit > 0 && a.len().abs_diff(b.len()) <= limit {
		poll.check()?;
		let exact = myers_diff_bounded(&a, &b, limit);
		poll.check()?;
		if let Some(mut exact) = exact {
			runs.append(&mut exact);
			return Some(runs);
		}
	}

	let mut flags = vec![0; id_count];
	for (lines, tokens, side) in [(old, &a, OLD), (new, &b, NEW)] {
		for (line, &id) in lines.iter().zip(tokens) {
			poll.step()?;
			let flag = &mut flags[id as usize];
			if *flag == 0 && ignored(line) {
				*flag = IGNORED;
			}
			*flag |= side;
		}
	}
	let depth = MIN_SEARCH_DEPTH.max((a.len() + b.len()).isqrt() as isize);
	approximate(&a, &b, &flags, depth, &mut runs, poll)?;
	Some(runs)
}

struct Poll<'a> {
	cancelled: &'a dyn Fn() -> bool,
	remaining: usize,
}

impl Poll<'_> {
	fn check(&self) -> Option<()> {
		(!(self.cancelled)()).then_some(())
	}

	#[inline]
	fn step(&mut self) -> Option<()> {
		self.remaining -= 1;
		if self.remaining == 0 {
			self.remaining = POLL_INTERVAL;
			self.check()?;
		}
		Some(())
	}
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Edit {
	Keep,
	Remove,
	Add,
}

fn push_run(runs: &mut Vec<Run>, mut count: usize, edit: Edit) {
	while count > 0 {
		let chunk = count.min(u32::MAX as usize);
		runs.push(Run { count: chunk as u32, added: edit == Edit::Add, removed: edit == Edit::Remove });
		count -= chunk;
	}
}

/// The lines shared by both inputs and eligible for the primary search.
struct Side {
	ids: Vec<u32>,
	positions: Vec<usize>,
}

impl Side {
	fn filter(ids: &[u32], flags: &[u8], poll: &mut Poll<'_>) -> Option<Self> {
		let mut side = Self { ids: Vec::new(), positions: Vec::new() };
		for (at, &id) in ids.iter().enumerate() {
			poll.step()?;
			if flags[id as usize] == SHARED {
				side.ids.push(id);
				side.positions.push(at);
			}
		}
		Some(side)
	}
}

/// A subproblem in the edit grid: `a[x0..x1]` against `b[y0..y1]`.
#[derive(Clone, Copy)]
struct Part {
	x0: isize,
	x1: isize,
	y0: isize,
	y1: isize,
}

/// Furthest old position on each diagonal `x - y`, from both corners.
struct Frontiers {
	forward: Vec<isize>,
	backward: Vec<isize>,
	zero: isize,
	limit: isize,
}

// Adapted from the issue #24956 reporter's patch: linear-space Myers with a
// gnulib diffseq-style cutoff, discarding unmatchable lines before the search.
fn approximate(
	old: &[u32],
	new: &[u32],
	flags: &[u8],
	limit: isize,
	runs: &mut Vec<Run>,
	poll: &mut Poll<'_>,
) -> Option<()> {
	let (mut shared, mut shared_ignored) = (false, false);
	for &flag in flags {
		poll.step()?;
		shared |= flag == SHARED;
		shared_ignored |= flag == SHARED_IGNORED;
		if shared && shared_ignored {
			break;
		}
	}
	if !shared && !shared_ignored {
		push_run(runs, old.len(), Edit::Remove);
		push_run(runs, new.len(), Edit::Add);
		return Some(());
	}
	let a = Side::filter(old, flags, poll)?;
	let b = Side::filter(new, flags, poll)?;
	let (mut old_kept, mut new_kept) = (vec![false; old.len()], vec![false; new.len()]);
	let mut keep = |x: isize, y: isize| {
		old_kept[a.positions[x as usize]] = true;
		new_kept[b.positions[y as usize]] = true;
	};
	let (n, m) = (a.ids.len() as isize, b.ids.len() as isize);
	let mut frontiers = None;
	let mut parts = vec![Part { x0: 0, x1: n, y0: 0, y1: m }];
	while let Some(mut part) = parts.pop() {
		poll.step()?;
		while part.x0 < part.x1
			&& part.y0 < part.y1
			&& a.ids[part.x0 as usize] == b.ids[part.y0 as usize]
		{
			poll.step()?;
			keep(part.x0, part.y0);
			part.x0 += 1;
			part.y0 += 1;
		}
		while part.x0 < part.x1
			&& part.y0 < part.y1
			&& a.ids[part.x1 as usize - 1] == b.ids[part.y1 as usize - 1]
		{
			poll.step()?;
			part.x1 -= 1;
			part.y1 -= 1;
			keep(part.x1, part.y1);
		}
		if part.x0 == part.x1 || part.y0 == part.y1 {
			continue;
		}
		let size = (n + m + 3) as usize;
		let frontiers = frontiers.get_or_insert_with(|| Frontiers {
			forward: vec![0; size],
			backward: vec![0; size],
			zero: m + 1,
			limit,
		});
		let (x, y) = frontiers.split(&a.ids, &b.ids, part, poll)?;
		parts.push(Part { x0: x, y0: y, ..part });
		parts.push(Part { x1: x, y1: y, ..part });
	}
	drop(frontiers);
	drop((a, b));

	pair_gap_edges(old, new, &mut old_kept, &mut new_kept, poll)?;
	if shared_ignored {
		pair_ignored(old, new, flags, &mut old_kept, &mut new_kept, poll)?;
		pair_gap_edges(old, new, &mut old_kept, &mut new_kept, poll)?;
	}
	join(&old_kept, &new_kept, runs, poll)
}

impl Frontiers {
	/// A point on a shortest path through the part, or a point of good
	/// progress from either corner if finding the middle gets too expensive.
	fn split(&mut self, a: &[u32], b: &[u32], part: Part, poll: &mut Poll<'_>) -> Option<(isize, isize)> {
		let Part { x0, x1, y0, y1 } = part;
		let (zero, limit) = (self.zero, self.limit);
		let (fd, bd) = (&mut self.forward, &mut self.backward);
		let at = |diagonal: isize| (diagonal + zero) as usize;
		let (lowest, highest) = (x0 - y1, x1 - y0);
		let (fmid, bmid) = (x0 - y0, x1 - y1);
		let (mut fmin, mut fmax, mut bmin, mut bmax) = (fmid, fmid, bmid, bmid);
		// Odd-length paths meet on a forward step, even-length ones on a backward step.
		let odd = (fmid - bmid) & 1 != 0;
		fd[at(fmid)] = x0;
		bd[at(bmid)] = x1;
		for cost in 1.. {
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
				poll.step()?;
				let (low, high) = (fd[at(d - 1)], fd[at(d + 1)]);
				let mut x = if low < high { high } else { low + 1 };
				while x < x1 && x - d < y1 && a[x as usize] == b[(x - d) as usize] {
					poll.step()?;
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
				poll.step()?;
				let (low, high) = (bd[at(d - 1)], bd[at(d + 1)]);
				let mut x = if low < high { low } else { high - 1 };
				while x > x0 && x - d > y0 && a[x as usize - 1] == b[(x - d) as usize - 1] {
					poll.step()?;
					x -= 1;
				}
				bd[at(d)] = x;
				if !odd && fmin <= d && d <= fmax && x <= fd[at(d)] {
					return Some((x, x - d));
				}
				d -= 2;
			}
			if cost >= limit {
				let mut forward = (x0, y0);
				for d in (fmin..=fmax).rev().step_by(2) {
					poll.step()?;
					let x = fd[at(d)].min(x1).min(y1 + d);
					if 2 * x - d >= forward.0 + forward.1 {
						forward = (x, x - d);
					}
				}
				let mut backward = (x1, y1);
				for d in (bmin..=bmax).rev().step_by(2) {
					poll.step()?;
					let x = bd[at(d)].max(x0).max(y0 + d);
					if 2 * x - d < backward.0 + backward.1 {
						backward = (x, x - d);
					}
				}
				let gained = forward.0 + forward.1 - (x0 + y0);
				let gained_back = (x1 + y1) - (backward.0 + backward.1);
				return Some(if gained > gained_back { forward } else { backward });
			}
		}
		unreachable!("the paths meet within old + new steps")
	}
}

fn gap_end(kept: &[bool], mut at: usize, poll: &mut Poll<'_>) -> Option<usize> {
	while kept.get(at) == Some(&false) {
		poll.step()?;
		at += 1;
	}
	Some(at)
}

/// Reconnect lines next to an existing match before pairing other ignored lines.
fn pair_gap_edges(
	old: &[u32],
	new: &[u32],
	old_kept: &mut [bool],
	new_kept: &mut [bool],
	poll: &mut Poll<'_>,
) -> Option<()> {
	let (mut x, mut y) = (0, 0);
	while x < old.len() && y < new.len() {
		poll.step()?;
		let (mut x1, mut y1) = (gap_end(old_kept, x, poll)?, gap_end(new_kept, y, poll)?);
		let next = (x1 + 1, y1 + 1);
		while x < x1 && y < y1 && old[x] == new[y] {
			poll.step()?;
			(old_kept[x], new_kept[y]) = (true, true);
			(x, y) = (x + 1, y + 1);
		}
		while x < x1 && y < y1 && old[x1 - 1] == new[y1 - 1] {
			poll.step()?;
			(x1, y1) = (x1 - 1, y1 - 1);
			(old_kept[x1], new_kept[y1]) = (true, true);
		}
		(x, y) = next;
	}
	Some(())
}

/// Pair the remaining ignored lines without disturbing matches between other lines.
fn pair_ignored(
	old: &[u32],
	new: &[u32],
	flags: &[u8],
	old_kept: &mut [bool],
	new_kept: &mut [bool],
	poll: &mut Poll<'_>,
) -> Option<()> {
	let (mut x, mut y) = (0, 0);
	let (mut a, mut b, mut old_at, mut new_at) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
	while x < old.len() && y < new.len() {
		poll.step()?;
		let (x1, y1) = (gap_end(old_kept, x, poll)?, gap_end(new_kept, y, poll)?);
		if x < x1 && y < y1 {
			for (ids, range, tokens, positions) in [
				(old, x..x1, &mut a, &mut old_at),
				(new, y..y1, &mut b, &mut new_at),
			] {
				tokens.clear();
				positions.clear();
				let start = range.start;
				for (offset, &id) in ids[range].iter().enumerate() {
					poll.step()?;
					if flags[id as usize] == SHARED_IGNORED {
						tokens.push(id);
						positions.push(start + offset);
					}
				}
			}
			if !a.is_empty() && !b.is_empty() {
				let (mut i, mut j) = (0, 0);
				// No ids are ignored in this secondary search, so it cannot recurse here.
				for run in line_runs_with_poll(&a, &b, |_| false, poll)? {
					poll.step()?;
					let count = run.count as usize;
					if !run.added && !run.removed {
						for (&x, &y) in old_at[i..i + count].iter().zip(&new_at[j..j + count]) {
							poll.step()?;
							(old_kept[x], new_kept[y]) = (true, true);
						}
					}
					i += if run.added { 0 } else { count };
					j += if run.removed { 0 } else { count };
				}
			}
		}
		(x, y) = (x1 + 1, y1 + 1);
	}
	Some(())
}

fn join(old_kept: &[bool], new_kept: &[bool], runs: &mut Vec<Run>, poll: &mut Poll<'_>) -> Option<()> {
	let (mut x, mut y) = (0, 0);
	while x < old_kept.len() || y < new_kept.len() {
		let (x1, y1) = (gap_end(old_kept, x, poll)?, gap_end(new_kept, y, poll)?);
		push_run(runs, x1 - x, Edit::Remove);
		push_run(runs, y1 - y, Edit::Add);
		(x, y) = (x1, y1);
		while old_kept.get(x) == Some(&true) && new_kept.get(y) == Some(&true) {
			poll.step()?;
			(x, y) = (x + 1, y + 1);
		}
		push_run(runs, x - x1, Edit::Keep);
	}
	Some(())
}

#[cfg(test)]
mod tests {
	use std::cell::Cell;

	use super::*;

	fn kept(old: &[u32], new: &[u32], runs: &[Run]) -> Vec<u32> {
		let (mut x, mut y) = (0, 0);
		let mut common = Vec::new();
		for run in runs {
			let n = run.count as usize;
			assert!(n > 0 && !(run.added && run.removed));
			if !run.added && !run.removed {
				assert_eq!(old[x..x + n], new[y..y + n]);
				common.extend_from_slice(&new[y..y + n]);
			}
			x += if run.added { 0 } else { n };
			y += if run.removed { 0 } else { n };
		}
		assert_eq!((x, y), (old.len(), new.len()));
		common
	}

	#[test]
	fn small_reorder_preserves_shared_run_order() {
		let old = [0, 1, 2, 1, 2, 3];
		let new = [0, 2, 1, 2, 1, 3];
		let runs = line_runs(&old, &new, |_| false, || false).unwrap();
		assert_eq!(runs, stencil_diff::diff_line_tokens(&old, &new));
		assert_eq!(kept(&old, &new, &runs).len(), 5);
	}

	#[test]
	fn fallback_keeps_meaningful_lines_when_repeated_blanks_move() {
		let blocks = 20;
		let old: Vec<_> = (0..blocks).flat_map(|i| [2 * i + 1, 2 * i + 2, 0, 0]).collect();
		let new: Vec<_> = (0..blocks)
			.flat_map(|i| [2 * i + 1, 0, 2 * i + 2, 0])
			.chain(std::iter::repeat_n(u32::MAX, EXACT_EDITS + 1))
			.collect();
		let runs = line_runs(&old, &new, |&line| line == 0, || false).unwrap();
		let common = kept(&old, &new, &runs);
		assert!(common.iter().copied().filter(|&line| line != 0).eq(1..=2 * blocks));
		assert_eq!(common.iter().filter(|&&line| line == 0).count(), blocks as usize);
	}

	#[test]
	fn forced_splits_keep_the_shared_block() {
		let old: Vec<_> = [1, 2].into_iter().chain(5..69).chain([3; 7]).chain([4; 8]).collect();
		let new: Vec<_> = [2, 1].into_iter().chain(5..69).chain([4; 8]).chain([3; 7]).collect();
		let mut runs = Vec::new();
		let mut poll = Poll { cancelled: &|| false, remaining: POLL_INTERVAL };
		approximate(&old, &new, &[SHARED; 69], 2, &mut runs, &mut poll).unwrap();
		assert!(kept(&old, &new, &runs).into_iter().filter(|&line| line >= 5).eq(5..69));
	}

	#[test]
	fn cancellation_interrupts_a_long_matching_scan_inside_search() {
		let old: Vec<_> = [0].into_iter().chain([1; 3 * POLL_INTERVAL]).chain([2]).collect();
		let new: Vec<_> = [1; 3 * POLL_INTERVAL].into_iter().chain([3]).collect();
		let (n, m) = (old.len() as isize, new.len() as isize);
		let size = (n + m + 3) as usize;
		let mut frontiers = Frontiers { forward: vec![0; size], backward: vec![0; size], zero: m + 1, limit: 2 };
		let polls = Cell::new(0);
		let cancelled = || {
			polls.set(polls.get() + 1);
			polls.get() == 2
		};
		let mut poll = Poll { cancelled: &cancelled, remaining: POLL_INTERVAL };
		assert_eq!(frontiers.split(&old, &new, Part { x0: 0, x1: n, y0: 0, y1: m }, &mut poll), None);
	}
}
