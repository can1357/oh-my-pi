/**
 * Row moves for terminals without synchronized output.
 *
 * Such a terminal may show any prefix of a frame's bytes, so a frame whose
 * rows moved must not repaint through them (a row would show beside its
 * stale copy). Instead the rows that survive are shifted into place with
 * DL/IL, and only rows that still differ are rewritten: every intermediate
 * screen is the previous one shifted, never a duplicate.
 */

/** One step on a screen region (rows relative to the region top). */
export type ShiftStep =
	/** Delete `count` lines at `row` (rows below move up, blanks enter at the bottom). */
	| { readonly kind: "delete"; readonly row: number; readonly count: number }
	/** Insert `count` blank lines at `row` (rows below move down, the bottom ones fall off). */
	| { readonly kind: "insert"; readonly row: number; readonly count: number }
	/** Blank `row`: a stale copy of a row about to be written elsewhere. */
	| { readonly kind: "clear"; readonly row: number }
	/** Write the target row. */
	| { readonly kind: "write"; readonly row: number };

/** Matched (current index, target index) pairs: a longest common subsequence of the non-blank rows. */
function matchRows(current: readonly (string | undefined)[], target: readonly string[]): [number, number][] {
	const n = current.length;
	const m = target.length;
	// LCS lengths of current[i..] and target[j..], flattened at i * (m + 1) + j.
	const lengths = new Uint16Array((n + 1) * (m + 1));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			lengths[i * (m + 1) + j] =
				current[i] !== "" && current[i] === target[j]
					? lengths[(i + 1) * (m + 1) + j + 1]! + 1
					: Math.max(lengths[(i + 1) * (m + 1) + j]!, lengths[i * (m + 1) + j + 1]!);
		}
	}
	const pairs: [number, number][] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (current[i] !== "" && current[i] === target[j]) {
			pairs.push([i, j]);
			i++;
			j++;
		} else if (lengths[(i + 1) * (m + 1) + j]! >= lengths[i * (m + 1) + j + 1]!) i++;
		else j++;
	}
	return pairs;
}

/**
 * Plan the steps from `current` (the region to the screen bottom, undefined for unowned rows) to
 * `target` (the prefix we own after the shifts). With `topIsScreenTop` no line is
 * ever deleted at region row 0: some terminals (Terminal.app) archive a
 * line deleted on the screen's first row into scrollback; a row that must
 * move up to row 0 is deleted from below it and rewritten there instead.
 * With `avoidDuplicates` a stale copy of a row further down is cleared before
 * the row is written, so no intermediate screen shows it twice; a frame the
 * terminal presents atomically (synchronized output) can skip that.
 */
export function planShift(
	current: readonly (string | undefined)[],
	target: readonly string[],
	{ topIsScreenTop, avoidDuplicates }: { readonly topIsScreenTop: boolean; readonly avoidDuplicates: boolean },
): ShiftStep[] {
	const length = current.length;
	// Simulated region: indexes into `current`, -1 for a blank row.
	const sim: number[] = current.map((_, index) => index);
	const steps: ShiftStep[] = [];
	const fill = (): void => {
		while (sim.length < length) sim.push(-1);
	};
	for (const [from, to] of matchRows(current, target)) {
		const at = sim.indexOf(from);
		if (at < 0) continue; // pushed off the bottom by an earlier insert
		if (at > to && to === 0 && topIsScreenTop) {
			// Delete rows 1..at (the row itself included); row 0 is rewritten below.
			sim.splice(1, at);
			fill();
			steps.push({ kind: "delete", row: 1, count: at });
		} else if (at > to) {
			sim.splice(to, at - to);
			fill();
			steps.push({ kind: "delete", row: to, count: at - to });
		} else if (at < to) {
			sim.splice(at, 0, ...Array.from({ length: to - at }, () => -1));
			sim.length = length;
			steps.push({ kind: "insert", row: at, count: to - at });
		}
	}
	const shown = (row: number): string | undefined => (sim[row]! < 0 ? "" : current[sim[row]!]);
	for (let row = 0; row < target.length; row++) {
		const text = target[row]!;
		if (shown(row) === text) continue;
		if (avoidDuplicates) {
			// A stale copy of this text further down goes first, so it never shows twice.
			for (let other = row + 1; other < length && text !== ""; other++) {
				if (shown(other) === text && target[other] !== text) {
					steps.push({ kind: "clear", row: other });
					sim[other] = -1;
				}
			}
		}
		steps.push({ kind: "write", row });
	}
	// IL can push an old owned row past the target. Erase that copy, not unrelated host rows.
	for (let row = target.length; row < length; row++) {
		if (shown(row)) steps.push({ kind: "clear", row });
	}
	return steps;
}

/**
 * Detect a dominant vertical scroll within a sub-region `[top..bottom]` of equal-height screens.
 * Returns `{ top, bottom, delta }` (positive `delta` = content moved down, use `IL`;
 * negative `delta` = content moved up, use `DL`), or `undefined` when repainting is cheaper.
 */
export function planRegionScroll(
	current: readonly string[],
	target: readonly string[],
): { readonly top: number; readonly bottom: number; readonly delta: number } | undefined {
	const height = Math.min(current.length, target.length);
	let top = -1;
	let bottom = -1;
	let diffs = 0;
	for (let i = 0; i < height; i++) {
		if (current[i] !== target[i]) {
			if (top === -1) top = i;
			bottom = i;
			diffs++;
		}
	}
	const span = bottom - top + 1;
	if (top < 0 || span < 4 || diffs < 4) return undefined;

	const maxShift = Math.floor(span / 2);
	const indexMap = new Map<string, number[]>();
	for (let i = top; i <= bottom; i++) {
		const row = current[i]!;
		if (row === "") continue;
		let list = indexMap.get(row);
		if (!list) {
			list = [i];
			indexMap.set(row, list);
		} else if (list.length < 4) {
			list.push(i);
		}
	}

	const votes = new Map<number, number>();
	let bestDelta = 0;
	let bestVotes = 0;
	for (let j = top; j <= bottom; j++) {
		const row = target[j]!;
		if (row === "") continue;
		const indices = indexMap.get(row);
		if (!indices) continue;
		for (const i of indices) {
			const delta = j - i;
			if (delta === 0 || Math.abs(delta) > maxShift) continue;
			const count = (votes.get(delta) ?? 0) + 1;
			votes.set(delta, count);
			if (count > bestVotes) {
				bestVotes = count;
				bestDelta = delta;
			}
		}
	}

	if (bestVotes < Math.max(4, Math.floor(span / 3))) return undefined;
	return { top, bottom, delta: bestDelta };
}
