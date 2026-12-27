/**
 * The shaping cuts: runs of lines the agent has already seen, and windows of the lines Spotlight ranks highest within
 * a character budget. A window says why it showed or hid each line ({@link SpotlightReason}) and what it spent, for the result's
 * trace.
 */
import { reasonShows, type SpotlightReason } from "../../tools/details/spotlight";
import { MARKER, norm, pairKey, WITNESS_CHARS } from "./lines";
import type { SourcePeak } from "./view";
import type { Seen } from "./state";

/**
 * Runs of ≥ `run` lines already seen in any of `seen`, in the order a text there holds them: each line came right
 * after the one before it in one text (short lines inside a run count only so), and a run starts and ends on a seen
 * line. A line dropped, moved or changed between two passages splits them. A line `keep` marks never counts as seen
 * and ends any run it is in. Neighbouring qualified runs share a marker, including an isolated brace or short block
 * opener between them; novel text such as a changed status stays visible.
 */
export function witnessedRuns(
	lines: readonly string[],
	seen: readonly Seen[],
	run: number,
	keep?: readonly boolean[],
): boolean[] {
	const mask = Array.from<boolean>({ length: lines.length }).fill(false);
	if (!seen.some(s => s.lines.size)) return mask;
	const keys = lines.map(norm);
	const seenLine = (key: string) => seen.some(s => s.lines.has(key));
	const seenPair = (pair: string) => seen.some(s => s.pairs.has(pair));
	const open = (i: number) => !keep?.[i] && !MARKER.test(lines[i]);
	for (let i = 0; i < lines.length;) {
		if (!open(i) || !seenLine(keys[i])) {
			i++;
			continue;
		}
		let last = i;
		let count = 1;
		// A pair names two lines of a seen text, so a line it reaches is seen or short.
		for (let j = i + 1; j < lines.length && open(j); j++) {
			if (!seenPair(pairKey(keys[j - 1], keys[j]))) break;
			if (!seenLine(keys[j])) continue;
			count++;
			last = j;
		}
		if (count >= run) {
			const gap = keys[i - 1];
			if (
				mask[i - 2] &&
				open(i - 1) &&
				(BARE.test(gap) || (gap.length < WITNESS_CHARS && (!gap || gap.endsWith("{"))))
			) {
				mask[i - 1] = true;
			}
			mask.fill(true, i, last + 1);
		}
		i = last + 1;
	}
	return mask;
}

/** Knobs of the valve window ({@link frameLines}). */
export interface WindowKnobs {
	budget: number;
	/** Lines shown on each side of a chosen line. */
	ctx: number;
	/** First and last lines reserved before ranking. */
	head: number;
	tail: number;
	/** Per line, its pipe table ({@link tableOf}): a row is priced and shown with the table's structure. */
	table: readonly number[];
	/** The Git file header each line needs, including both paths of a change. */
	diff?: readonly (DiffHeader | undefined)[];
	/** Per line, the section label it sits under ({@link labelsOf}). */
	labels?: readonly number[];
	/** Lines that may be chosen on their score (default: every open line); the frame and neighbours still show. */
	pick?: readonly boolean[];
	/** Peaks ranked in the original file, paired with their enclosing signature rows in this view. */
	source?: readonly SourcePeak[];
	/** Absent for unscored or uniform results, whose ordinary selection is final. */
	passages?: {
		peaks: readonly number[];
		named(line: number): boolean;
		/** Only unstructured results may spend extra space from the preview's savings. */
		previewChars?: number;
	};
}

/**
 * Which lines a window shows and why: `s` head, tail and markers, `a` chosen on its score, `c` a neighbour of a
 * chosen line or a lone gap filled, `b` hidden by the budget (`r`: already seen, never chosen). `used` is the
 * characters the window counted against its budget, `last` its last line chosen on score and what that cost.
 */
export interface Window {
	why: SpotlightReason[];
	budget: number;
	used: number;
	last?: { item: number; chars: number };
}

/** The density part shown in traces; the independent peak reserve uses the inspector's unsmoothed heat. */
export const DENSITY_PARTS = ["Spotlight ÷ length^¼"];

/** Ascending source-score order shared by peak selection and window density. */
export function scoreOrder(scores: readonly (number | null)[]): number[] {
	return [...scores.keys()].sort((a, b) => (scores[a] ?? 0) - (scores[b] ?? 0));
}

/** Density for the lexical window and its ascending score order, reused to find peaks without a second sort. */
export function rankLines(lines: readonly string[], scores: readonly (number | null)[]) {
	const order = scoreOrder(scores);
	const density = Array.from<number>({ length: lines.length });
	const denominator = Math.max(1, lines.length - 1);
	for (const [place, i] of order.entries()) {
		density[i] = lines[i].trim() ? place / denominator / (lines[i].length + 1) ** 0.25 : -1;
	}
	return { density, order };
}

/** One gap marker's cost, roughly. */
const FRAME_MARKER = 40;
/** A line of brackets and separators alone (`{`, `};`, `)`), after any read prefix (`12|`, `12:`): no context. */
const BARE = /^\s*(?:\d+(?:#\w+)?[|:])?\s*[{}()[\];,]+\s*$/;

/** Context around a line, looking through a brace to the signature it belongs to. */
function neighborhood(lines: readonly string[], i: number, reach = 1): [number, number] {
	if (!reach) return [i, i];
	let lo = Math.max(0, i - reach);
	let hi = Math.min(lines.length - 1, i + reach);
	while (lo > 0 && BARE.test(lines[lo])) lo--;
	while (hi + 1 < lines.length && BARE.test(lines[hi])) hi++;
	return [lo, hi];
}

/** Price of the visible text plus one marker per contiguous omission. */
function footprint(width: readonly number[], why: readonly SpotlightReason[]): number {
	let chars = 0;
	for (let i = 0; i < why.length; i++) {
		if (reasonShows(why[i])) chars += width[i] + 1;
		else if (i === 0 || reasonShows(why[i - 1])) chars += FRAME_MARKER;
	}
	return chars;
}

/**
 * Price of showing the hidden (`b`) lines of `unit` (ascending): their text plus the change in gap markers, as
 * {@link footprint} counts them. With `source`, only the lines it shows are priced.
 */
function marginal(
	width: readonly number[],
	why: readonly SpotlightReason[],
	unit: readonly number[],
	source?: readonly SpotlightReason[],
): number {
	const n = why.length;
	let cost = 0;
	let previous = -2;
	for (const j of unit) {
		if (why[j] !== "b" || (source && !reasonShows(source[j]))) continue;
		const left = j === 0 || previous === j - 1 || reasonShows(why[j - 1]);
		const right = j === n - 1 || reasonShows(why[j + 1]);
		cost += width[j] + 1 + (left === right ? (left ? -FRAME_MARKER : FRAME_MARKER) : 0);
		previous = j;
	}
	return cost;
}

/** A Markdown-style heading line (`# dir/`, `## file.ts`, `### Section`) and its level. */
const HEADING = /^(#{1,6}) \S/;
/** A pipe table's rule, under its column names (`| --- | ---: |`). */
const TABLE_RULE = /^\|(?:\s*:?---+:?\s*\|)+$/;

/**
 * Per line, the column-names line of the pipe table it belongs to; -1 outside tables. A table is its rows and its
 * structure: a Markdown heading right over it (blank lines between) that titles it, its column names and the rule
 * under them. Column names with no rows under them make no table.
 */
export function tableOf(lines: readonly string[]): number[] {
	const table = Array.from<number>({ length: lines.length }).fill(-1);
	let names = -1;
	for (let i = 0; i < lines.length; i++) {
		const row = lines[i].trim();
		if (!row.startsWith("|")) names = -1;
		else if (i && TABLE_RULE.test(row) && lines[i - 1].trimStart().startsWith("|")) names = i - 1;
		else if (names >= 0) {
			// The first row claims the structure over it.
			if (table[names + 1] !== names) {
				let title = names - 1;
				while (title >= 0 && !lines[title].trim()) title--;
				table.fill(names, title >= 0 && HEADING.test(lines[title]) ? title : names, names + 2);
			}
			table[i] = names;
		}
	}
	return table;
}

/**
 * Whether line `i` is a table's structure ({@link tableOf}): its title, the blank lines under it, column names or rule.
 * Structure says what the rows hold, so it is never chosen on its own: it shows, and is charged, with a row.
 */
export function tableStructure(table: readonly number[], i: number): boolean {
	const names = table[i];
	return names >= 0 && i <= names + 1;
}

interface DiffHeader {
	start: number;
	end: number;
}

const DIFF_METADATA =
	/^(?:index [\da-f]+\.\.[\da-f]+(?: [0-7]{6})?|(?:dis)?similarity index \d{1,3}%|(?:new file|deleted file|old|new) mode [0-7]{6}|(?:rename|copy) (?:from|to) .+)$/;

/** A Git file's paths belong together, even when a previous call showed them but not the change under them. */
export function diffHeaders(lines: readonly string[], witnessed: boolean[]): (DiffHeader | undefined)[] | undefined {
	const first = lines.findIndex(line => line.startsWith("diff --git "));
	if (first < 0) return undefined;
	const headers = Array.from<DiffHeader | undefined>({ length: lines.length });
	let header: DiffHeader | undefined;
	let allSeen = false;
	let remaining = 0;
	let binaryBlocks = 0;
	for (let i = first; i < lines.length; i++) {
		if (lines[i].startsWith("diff --git ")) {
			let end = i;
			// At most two modes, similarity, two rename/copy paths and an index line.
			while (end - i < 6 && DIFF_METADATA.test(lines[end + 1] ?? "")) end++;
			// Only a pair before the hunk names files. A deletion and addition inside it can also read `---` / `+++`.
			if (lines[end + 1]?.startsWith("--- ") && lines[end + 2]?.startsWith("+++ ")) end += 2;
			if (lines[end + 1]?.startsWith("Binary files ") || lines[end + 1] === "GIT binary patch") end++;
			header = { start: i, end };
			allSeen = true;
			remaining = 0;
			binaryBlocks = 0;
		} else if (header && i > header.end) {
			// A following command (e.g. git status --short) can start with a patch prefix too.
			const line = lines[i];
			if (lines[header.end] === "GIT binary patch") {
				// Forward and reverse blocks each have a size line, base85 rows and a blank terminator.
				if (i === header.end + 1 || lines[i - 1] === "") {
					if (binaryBlocks < 2 && /^(?:literal|delta) \d+$/.test(line)) binaryBlocks++;
					else header = undefined;
				} else if (line && !/^[A-Za-z](?:[!-~]{5}){1,13}$/.test(line)) header = undefined;
			} else if (line.startsWith("@@ ")) {
				// Context consumes a line on both sides, additions and deletions on just one.
				const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
				if (hunk) remaining = Number(hunk[1] ?? 1) + Number(hunk[2] ?? 1);
				else header = undefined;
			} else if (remaining > 0 && (line[0] === "+" || line[0] === "-")) {
				remaining--;
			} else if (remaining > 0 && (line[0] === " " || line === "")) {
				// diff.suppressBlankEmpty omits the space on empty context lines.
				remaining -= 2;
			} else if (!line.startsWith("\\ ")) {
				header = undefined;
			}
		}
		if (!header) continue;
		headers[i] = header;
		if (allSeen && !witnessed[i]) {
			witnessed.fill(false, header.start, header.end + 1);
			allSeen = false;
		}
	}
	return headers;
}

/**
 * A line opened by a run of `=`, `-` or `#`: `== a.ts`, `--- tests ---`, `==> a.log <==`; not an option (`--json`),
 * a SQL or Lua comment (`-- users`) or a table's rule (`----+----`).
 */
const LABEL = /^(={2,}>?|-{3,}|#{2,}) ?[^\s=#>+|-]/;

/**
 * Per line, the label of the section it sits under (a label's own is itself); -1 for blank lines and lines under none.
 * Scripts print a label between their parts, and `head` and `tail` over each file. One run opens all of an output's
 * labels: the first used at least twice, a run of `#` only when no other is. `#` also needs text right under most of its
 * lines (a Markdown heading has a blank line there), and its sections end at any heading with fewer `#`, unless the run
 * is longer than Markdown's six: only a script prints those. A label an earlier result showed is far from the new lines
 * it names here, so it no longer counts as seen.
 */
export function labelsOf(
	lines: readonly string[],
	diff: readonly (DiffHeader | undefined)[] | undefined,
	witnessed: boolean[],
): number[] | undefined {
	// A patch without a `diff --git` line (`diff -u`, a merge's `diff --cc`) has no headers here, even beside one that
	// has them: its `-` lines are old paths and deletions.
	const patch = lines.some((line, i) => !diff?.[i] && line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ "));
	const runs = lines.map((line, i) => (diff?.[i] || (patch && line[0] === "-") ? undefined : LABEL.exec(line)?.[1]));
	const uses = new Map<string, { text: number; blank: number }>();
	for (const [i, run] of runs.entries()) {
		if (run === undefined) continue;
		let use = uses.get(run);
		if (!use) uses.set(run, (use = { text: 0, blank: 0 }));
		if (lines[i + 1]?.trim()) use.text++;
		else use.blank++;
	}
	let opener: string | undefined;
	for (const [run, { text, blank }] of uses) {
		if (run[0] === "#" ? text < 2 || text <= blank : text + blank < 2) continue;
		if (opener === undefined || (opener[0] === "#" && run[0] !== "#")) opener = run;
	}
	if (opener === undefined) return undefined;
	let label = -1;
	return lines.map((line, i) => {
		if (runs[i] === opener) label = i;
		else if (opener[0] === "#" && opener.length <= 6) {
			const heading = HEADING.exec(line);
			if (heading && heading[1].length < opener.length) label = -1;
		}
		if (label < 0 || !line.trim()) return -1;
		if (!witnessed[i]) witnessed[label] = false;
		return label;
	});
}

/**
 * The lines showing `lo..hi` takes, ascending: section label, file or table headers above the range, then the range,
 * completing any file header it ends in. Unlike column names, a file name can itself be what the call asks for.
 */
function passage({ table, diff, labels }: WindowKnobs, lo: number, hi: number): number[] {
	const unit: number[] = [];
	let label = -1;
	for (let j = lo; labels && label < 0 && j <= hi; j++) label = labels[j];
	if (label >= 0 && label < lo) unit.push(label);
	const first = diff?.[lo];
	if (first) for (let j = first.start; j < lo && j <= first.end; j++) unit.push(j);
	const last = diff?.[hi];
	if (last && last.end > hi) hi = last.end;
	for (let j = lo; j <= hi; j++) {
		const names = table[j];
		if (names < 0 || j <= names + 1) continue;
		let top = names;
		while (top > 0 && table[top - 1] === names) top--;
		// The label can be the table's title.
		if (label === top) top++;
		for (let s = top; s < lo && s <= names + 1; s++) unit.push(s);
		break;
	}
	for (let j = lo; j <= hi; j++) unit.push(j);
	return unit;
}

/**
 * The valve's frame within `budget`. `width[i]` is line i's shown size; lines with `skip` set (already seen) are never
 * chosen. The first and last open lines first, then best-first by `scores` with neighbours; a table row brings its
 * table's structure, charged with it.
 */
export function frameLines(
	width: readonly number[],
	lines: readonly string[],
	skip: readonly boolean[],
	scores: readonly number[],
	k: WindowKnobs,
): Window {
	const n = lines.length;
	const why = Array.from({ length: n }, (_, i): SpotlightReason => (skip[i] ? "r" : "b"));
	const open = [...lines.keys()].filter(i => !skip[i]);
	let used = 0;
	let last: Window["last"];
	const take = (i: number, reason: SpotlightReason) => {
		if (why[i] !== "b") return;
		why[i] = reason;
		used += width[i] + 1;
	};
	const hidden = (unit: readonly number[]) => {
		let chars = 0;
		for (const j of unit) if (why[j] === "b") chars += width[j] + 1;
		return chars;
	};
	const head = open.slice(0, k.head);
	const tail = open.slice(-k.tail);
	// A frame row can bring a long label: leave a third of the window to the lines the call asks for and their labels.
	const frameBudget = k.labels ? (k.budget * 2) / 3 : k.budget;
	// Reserve unrelated output, the last line first, before a long rename can spend its share of the frame.
	for (const i of [...tail.toReversed(), ...head]) {
		if (k.diff?.[i]) continue;
		const unit = passage(k, i, i);
		if (k.labels && used + hidden(unit) > frameBudget) continue;
		for (const j of unit) take(j, "s");
	}
	if (k.diff) {
		for (const i of [...head, ...tail]) {
			if (!k.diff[i] || why[i] !== "b") continue;
			const unit = passage(k, i, i);
			if (used + hidden(unit) > frameBudget) continue;
			for (const j of unit) take(j, "s");
		}
	}
	const order = open
		.filter(i => why[i] === "b" && lines[i].trim() && k.pick?.[i] !== false && !tableStructure(k.table, i))
		.sort((a, b) => scores[b] - scores[a] || a - b);
	for (const i of order) {
		if (why[i] !== "b") continue;
		let unit = passage(k, ...neighborhood(lines, i, k.ctx));
		let cost = FRAME_MARKER + hidden(unit);
		if (used + cost > k.budget) {
			unit = passage(k, i, i);
			cost = FRAME_MARKER + hidden(unit);
			if (used + cost > k.budget) continue;
		}
		for (const j of unit) take(j, j === i ? "a" : tableStructure(k.table, j) ? "s" : "c");
		used += FRAME_MARKER;
		last = { item: i, chars: cost };
		if (used >= k.budget) break;
	}
	fillSmallGaps(width, why);
	const compact: Window = { why, used, last, budget: k.budget };
	let chosen = compact;
	if (k.passages?.peaks.length) {
		const { named, previewChars } = k.passages;
		// A table's structure shows with its rows, never as a passage of its own.
		const peaks = k.passages.peaks.filter(i => !tableStructure(k.table, i));
		if (previewChars !== undefined && coverHotPassages(compact, lines, width, k, peaks, previewChars)) {
			return compact;
		}
		chosen = exchangePassages(compact, lines, width, k, scores, peaks, named);
	}
	if (k.source?.length) chosen = sourcePassages(chosen, lines, width, scores, k.source, k.passages?.peaks, k.labels);
	if (chosen !== compact) {
		for (let i = 0; i < n; i++) if (skip[i] && chosen.why[i] === "b") chosen.why[i] = "r";
	}
	return chosen;
}

/**
 * The outline already paid for a skeleton. Exchange its visible text for source-ranked passages, buying the
 * center, its immediate neighbours and its enclosing declaration as one unit. Shared rows are charged once.
 */
function sourcePassages(
	compact: Window,
	lines: readonly string[],
	width: readonly number[],
	priority: readonly number[],
	peaks: readonly SourcePeak[],
	viewPeaks?: readonly number[],
	labels?: readonly number[],
): Window {
	const prior = compact.why;
	const n = prior.length;
	const bounds = (i: number): [number, number] => [Math.max(0, i - 1), Math.min(n - 1, i + 1)];
	const complete = (p: SourcePeak) => {
		const [lo, hi] = bounds(p.line);
		for (let i = lo; i <= hi; i++) if (prior[i] === "b") return false;
		for (let i = p.head; i <= p.headEnd; i++) if (!reasonShows(prior[i])) return false;
		return true;
	};
	if (peaks.every(complete)) return compact;

	const owner = new Map(peaks.map(p => [p.line, p]));
	const why = prior.map((r): SpotlightReason => (r === "r" ? "r" : "b"));
	let last: Window["last"];
	let used = FRAME_MARKER;
	let limit = compact.budget;
	// Price new rows and the change in the number of hidden runs, regardless of insertion order.
	const pending = new Map<number, SpotlightReason>();
	const offer = (lo: number, hi: number, center: number, source?: readonly SpotlightReason[]) => {
		pending.clear();
		// A source peak may also be restored as an incumbent seed: its qualifier is not optional there either.
		if (owner.has(center)) {
			const [before, after] = bounds(center);
			for (let j = before; j <= after; j++) if (why[j] === "b") pending.set(j, "c");
		}
		for (let i = lo; i <= hi; i++) {
			if (why[i] === "r" || (source && !reasonShows(source[i]))) continue;
			if (why[i] === "b") pending.set(i, source?.[i] ?? (i === center ? "a" : "c"));
		}
		// A neighbour may itself belong to a different declaration, or a signature may itself have scored hot.
		for (const i of pending.keys()) {
			const p = owner.get(i);
			if (p)
				for (let j = p.head; j <= p.headEnd; j++) {
					if (!reasonShows(why[j]) && !pending.has(j)) pending.set(j, "s");
				}
		}
		if (labels) {
			for (const i of pending.keys()) {
				const label = labels[i];
				if (label >= 0 && why[label] === "b" && !pending.has(label)) pending.set(label, "s");
			}
		}
		let cost = 0;
		for (const i of pending.keys()) {
			const left = i === 0 || reasonShows(why[i - 1]) || pending.has(i - 1);
			const right = i + 1 === n || reasonShows(why[i + 1]);
			cost += width[i] + 1 + (left === right ? (left ? -FRAME_MARKER : FRAME_MARKER) : 0);
		}
		if (used + cost > limit) return false;
		for (const [i, reason] of pending) why[i] = reason;
		if (pending.get(center) === "a") last = { item: center, chars: Math.max(width[center] + 1, cost) };
		used += cost;
		return true;
	};
	let visibleChars = 0;
	let gaps = 0;
	const retained: number[] = [];
	for (let i = 0; i < n; i++) {
		if (!reasonShows(prior[i])) {
			if (!i || reasonShows(prior[i - 1])) gaps++;
			continue;
		}
		visibleChars += width[i] + 1;
		retained.push(i);
		if (prior[i] === "s" || priority[i] >= 20) offer(i, i, i, prior);
	}
	// Fragmented source snippets need more gap markers. Pay those from the previous window's text allowance.
	limit = Math.max(used, Math.min(limit, visibleChars + gaps * (FRAME_MARKER / 2)));
	for (const p of peaks) if (complete(p)) offer(...bounds(p.line), p.line, prior);
	const bids: { line: number; price: number }[] = [];
	const bid = (line: number, head: number, headEnd: number) => {
		const [lo, hi] = bounds(line);
		let price = 0;
		for (let j = head; j <= headEnd; j++) if (!reasonShows(why[j])) price += width[j] + 1;
		for (let j = lo; j <= hi; j++) if ((j < head || j > headEnd) && why[j] === "b") price += width[j] + 1;
		if (price) bids.push({ line, price: bids.length ? price : 0 });
	};
	for (const p of peaks) bid(p.line, p.head, p.headEnd);
	for (const i of viewPeaks ?? []) if (!owner.has(i)) bid(i, i, i);
	for (const { line } of bids.sort((a, b) => a.price - b.price)) offer(...bounds(line), line);
	retained.sort((a, b) => Number(prior[b] === "a") - Number(prior[a] === "a") || priority[b] - priority[a]);
	for (const i of retained) {
		if (why[i] !== "b") continue;
		if (
			(MARKER.test(lines[i]) || prior[i] === "c") &&
			!(i > 0 && reasonShows(why[i - 1])) &&
			!(i + 1 < n && reasonShows(why[i + 1]))
		)
			continue;
		if (!offer(...neighborhood(lines, i, prior[i] === "a" ? 1 : 0), i, prior)) offer(i, i, i, prior);
	}
	return { why, last, used, budget: compact.budget };
}

/**
 * Complete missing peak passages by trading out ordinary text, not by growing the window. Keep the prior frame,
 * visible targets and already-shown context of visible peaks. At most half the priced window pays for new text;
 * any leftover space goes back to the compact selection, not unrelated new lines. A table's structure stays only
 * with a row that needs it.
 */
function exchangePassages(
	initial: Window,
	lines: readonly string[],
	width: readonly number[],
	k: WindowKnobs,
	scores: readonly number[],
	peaks: readonly number[],
	named: (line: number) => boolean,
): Window {
	const prior = initial.why;
	const n = lines.length;
	const why = prior.map((reason): SpotlightReason => (reason === "r" ? "r" : "b"));
	const restore = (unit: readonly number[]) => {
		for (const j of unit) if (reasonShows(prior[j])) why[j] = prior[j];
	};
	const retained: number[] = [];
	for (let i = 0; i < n; i++) {
		if (!reasonShows(prior[i]) || tableStructure(k.table, i)) continue;
		retained.push(i);
		if (named(i)) restore(passage(k, ...neighborhood(lines, i, prior[i] === "a" ? 1 : 0)));
		else if (prior[i] === "s") restore(passage(k, i, i));
	}
	const bids: { line: number; unit: number[]; priority: number }[] = [];
	for (const line of peaks) {
		const unit = passage(k, ...neighborhood(lines, line));
		if (reasonShows(prior[line])) restore(unit);
		let missing = 0;
		for (const j of unit) if (prior[j] === "b") missing += width[j] + 1;
		// Give the highest-ranked missing passage first refusal; then prefer cheap completions, breaking ties by rank.
		if (missing) bids.push({ line, unit, priority: bids.length ? missing : 0 });
	}
	if (!bids.length) return initial;
	const limit = Math.min(footprint(width, prior), initial.budget);
	let used = footprint(width, why);
	if (used >= limit) return initial;

	let newChars = 0;
	let last = initial.last;
	for (const { line, unit } of bids.sort((a, b) => a.priority - b.priority)) {
		let fresh = 0;
		for (const j of unit) if (why[j] === "b" && prior[j] === "b") fresh += width[j] + 1;
		if (!fresh || newChars + fresh > limit / 2) continue;
		const cost = marginal(width, why, unit);
		if (used + cost > limit) continue;
		newChars += fresh;
		used += cost;
		if (why[line] === "b") last = { item: line, chars: Math.max(width[line] + 1, cost) };
		for (const j of unit) {
			if (why[j] !== "b") continue;
			why[j] = reasonShows(prior[j]) ? prior[j] : j === line ? "a" : tableStructure(k.table, j) ? "s" : "c";
		}
	}
	if (!newChars) return initial;
	retained.sort((a, b) => Number(prior[b] === "a") - Number(prior[a] === "a") || scores[b] - scores[a]);
	for (const i of retained) {
		if (reasonShows(why[i])) continue;
		// A context line whose whole passage is gone need not start a new island.
		if (prior[i] === "c" && !(i > 0 && reasonShows(why[i - 1])) && !(i + 1 < n && reasonShows(why[i + 1]))) continue;
		let unit = passage(k, ...neighborhood(lines, i, prior[i] === "a" ? 1 : 0));
		let cost = marginal(width, why, unit, prior);
		if (used + cost > limit) {
			unit = passage(k, i, i);
			cost = marginal(width, why, unit, prior);
			if (used + cost > limit) continue;
		}
		restore(unit);
		used += cost;
	}
	return { why, used, budget: initial.budget, last: last && why[last.item] === "a" ? last : undefined };
}

/** Rendered width at which a missed peak justifies checking the larger allowance. */
const MIN_PEAK_WIDTH = 4 * FRAME_MARKER;
/** Delimiters may supply context; they do not qualify as independent evidence. */
const SEPARATOR = /^(?:```[\w-]*|[{}()[\];,.*|:=+\-•…`\s]*)$/;

/** An island containing nothing but gap decoration can be merged into the surrounding omission. */
const DECORATION = /^(?:\.{3}|…|- •|---)?$/;

/** Fold a shown island containing only dividers into its surrounding gap, after structural context is complete. */
export function foldDividers(window: Window, lines: readonly string[]): void {
	for (let i = 0; i < lines.length;) {
		if (!reasonShows(window.why[i])) {
			i++;
			continue;
		}
		let j = i;
		let empty = true;
		while (j < lines.length && reasonShows(window.why[j])) {
			if (empty && (window.why[j] === "s" || !DECORATION.test(lines[j].trim()))) empty = false;
			j++;
		}
		if (empty) {
			window.why.fill("b", i, j);
			if (window.last && window.last.item >= i && window.last.item < j) delete window.last;
		}
		i = j;
	}
}

/** Scorable, unseen content in the inspector's highest heat bucket; equal scores share a percentile. */
export function peakLines(
	lines: readonly string[],
	skip: readonly boolean[] | undefined,
	spot: readonly (number | null)[],
	order: readonly number[],
): number[] {
	const scored = order.filter(i => spot[i] !== null);
	const peaks: number[] = [];
	for (let end = scored.length; end > 0;) {
		let a = end - 1;
		while (a > 0 && spot[scored[a - 1]] === spot[scored[end - 1]]) a--;
		const rank = scored.length === 1 ? 1 : (a + end - 1) / (2 * (scored.length - 1));
		if (Math.round(9 * rank) !== 9) break;
		for (let j = a; j < end; j++) {
			const i = scored[j];
			if (skip?.[i] || MARKER.test(lines[i]) || SEPARATOR.test(norm(lines[i]))) continue;
			peaks.push(i);
		}
		end = a;
	}
	return peaks;
}

/** Try to cover every peak without evictions under the bounded large-preview allowance; leave no partial expansion. */
function coverHotPassages(
	window: Window,
	lines: readonly string[],
	width: readonly number[],
	k: WindowKnobs,
	peaks: readonly number[],
	previewChars: number,
): boolean {
	if (!peaks.some(i => window.why[i] === "b" && width[i] >= MIN_PEAK_WIDTH)) return false;
	const ceiling = Math.min(2 * window.budget, Math.floor(previewChars / 6));
	let used = footprint(width, window.why);
	if (ceiling <= used) return false;
	const added: number[] = [];
	let last = window.last;
	for (const i of peaks) {
		const unit = passage(k, ...neighborhood(lines, i));
		if (!unit.some(j => window.why[j] === "b")) continue;
		const cost = marginal(width, window.why, unit);
		if (used + cost > ceiling) {
			for (const j of added) window.why[j] = "b";
			return false;
		}
		if (window.why[i] === "b") last = { item: i, chars: Math.max(width[i] + 1, cost) };
		for (const j of unit) {
			if (window.why[j] !== "b") continue;
			added.push(j);
			window.why[j] = j === i ? "a" : tableStructure(k.table, j) ? "s" : "c";
		}
		used += cost;
	}
	window.used = used;
	window.last = last;
	window.budget = Math.max(window.budget, used);
	return true;
}

/**
 * Shows each hidden run of one line, or of two lines with at most two markers' worth of text, between shown lines
 * (`c`): such a run costs about what its marker does. A gap and an already-seen fragment are runs of their own; runs
 * again after later steps (commit headers) split runs into fragments.
 */
export function fillSmallGaps(width: readonly number[], why: (SpotlightReason | undefined)[]): void {
	const shows = (i: number) => {
		const reason = why[i];
		return reason === undefined || reasonShows(reason);
	};
	const n = why.length;
	for (let i = 1; i < n - 1; i++) {
		if (shows(i) || !shows(i - 1)) continue;
		const seen = why[i] === "r";
		let j = i;
		while (j < n && j - i < 2 && !shows(j) && (why[j] === "r") === seen) j++;
		if (j >= n || !shows(j)) continue;
		let chars = 0;
		for (let g = i; g < j; g++) chars += width[g] + 1;
		if (j - i > 1 && chars > FRAME_MARKER * 2) continue;
		for (let g = i; g < j; g++) why[g] = "c";
	}
}

/**
 * Shows the headings for kept lines, as structure (`s`): `grep` and `glob` group their lines under `# dir/` and
 * `## file` headings, and a Markdown result its paragraphs under sections, so a line shown without them names nothing.
 * Blank lines pull no heading. Only lines hidden by rank or budget (`b`) are shown; `undefined` counts as shown. A
 * table row's title and column names come with it from the window ({@link frameLines}).
 */
export function keepHeadings(lines: readonly string[], why: (SpotlightReason | undefined)[]): void {
	const shows = (i: number) => {
		const reason = why[i];
		return reason === undefined || reasonShows(reason);
	};
	// The headings open above the current line, outermost first.
	const open: { line: number; level: number }[] = [];
	for (let i = 0; i < lines.length; i++) {
		const heading = HEADING.exec(lines[i]);
		if (heading) {
			const level = heading[1].length;
			while (open.length && open[open.length - 1].level >= level) open.pop();
		}
		if (shows(i) && lines[i].trim()) {
			for (const h of open) if (why[h.line] === "b") why[h.line] = "s";
		}
		if (heading) open.push({ line: i, level: heading[1].length });
	}
}

/** A `git log` commit's first line, the header lines under it, and its `--stat` total. */
export const COMMIT = /^commit [0-9a-f]{7,40}\b/;
const COMMIT_HEADER = /^(?:Merge|Author|AuthorDate|Commit|CommitDate|Date):/;
const STAT_TOTAL = /^ \d+ files? changed\b/;

/**
 * Shows, as structure (`s`), the record of the commit every shown line of `git log` output sits under: its header
 * (`commit`, `Merge:`, `Author:`, `Date:` lines), subject, and `--stat` total. A stat line, message or lone `Date:`
 * shown without them names no commit. Lines hidden by rank or budget (`b`) and as already seen (`r`) are shown: a
 * header an earlier result showed is far from the lines it names here. A section label ({@link labelsOf}) ends the
 * commit above it. Output without commit lines is left as it is.
 */
export function keepCommitHeaders(
	lines: readonly string[],
	why: (SpotlightReason | undefined)[],
	labels?: readonly number[],
): void {
	const shows = (i: number) => {
		const reason = why[i];
		return reason === undefined || reasonShows(reason);
	};
	const open = (i: number) => {
		if (why[i] === "b" || why[i] === "r") why[i] = "s";
	};
	const ends = (i: number) => COMMIT.test(lines[i]) || labels?.[i] === i;
	let header = -1;
	let pulled = -1;
	for (let i = 0; i < lines.length; i++) {
		if (ends(i)) {
			header = COMMIT.test(lines[i]) ? i : -1;
			continue;
		}
		if (header < 0 || header === pulled || !lines[i].trim() || !shows(i)) continue;
		let h = header;
		for (; h === header || COMMIT_HEADER.test(lines[h] ?? ""); h++) open(h);
		while (h < lines.length && !lines[h].trim()) h++;
		if (h < lines.length && !ends(h)) open(h);
		for (let end = h; end < lines.length && !ends(end); end++) {
			if (!STAT_TOTAL.test(lines[end])) continue;
			open(end);
			break;
		}
		pulled = header;
	}
}

/** A line with its numbers blanked: lines of one shape say the same thing with other counts. */
export function lineShape(line: string): string {
	return line.replace(/\d+/g, "N");
}

/**
 * Fewest open lines; the share of them the uniform shapes must cover together; the most shapes, each holding at least
 * its share of the lines, for output to read as uniform.
 */
const UNIFORM_LINES = 50;
const UNIFORM_SHARE = 0.95;
const UNIFORM_SHAPES = 3;
const UNIFORM_SHAPE_SHARE = 0.05;

/**
 * Output that repeats one to {@link UNIFORM_SHAPES} line shapes (`sync batch N: wrote N rows … ok`; table rows
 * whose status is `ok`, `shipped` or `packed`): the shapes, most common first; which open lines inside the run (from
 * the first line of a shape to the last) have none of them; and which open lines lie outside it (a table's header, a
 * closing summary). Undefined unless at least {@link UNIFORM_LINES} non-blank open lines exist and the shapes cover
 * {@link UNIFORM_SHARE} of them; blank lines and markers neither count nor differ.
 */
export function uniformShape(
	lines: readonly string[],
	skip: readonly boolean[],
): { shapes: string[]; differs: boolean[]; edges: boolean[] } | undefined {
	const counted = (i: number) => !skip[i] && lines[i].trim() !== "" && !MARKER.test(lines[i]);
	const count = new Map<string, number>();
	let open = 0;
	for (let i = 0; i < lines.length; i++) {
		if (!counted(i)) continue;
		open++;
		const shape = lineShape(lines[i]);
		count.set(shape, (count.get(shape) ?? 0) + 1);
	}
	if (open < UNIFORM_LINES) return undefined;
	const shapes: string[] = [];
	let covered = 0;
	for (const [shape, n] of [...count].sort((a, b) => b[1] - a[1])) {
		if (covered >= open * UNIFORM_SHARE || shapes.length === UNIFORM_SHAPES || n < open * UNIFORM_SHAPE_SHARE) break;
		shapes.push(shape);
		covered += n;
	}
	if (covered < open * UNIFORM_SHARE) return undefined;
	const kept = new Set(shapes);
	const shaped = lines.map((l, i) => counted(i) && kept.has(lineShape(l)));
	const from = shaped.indexOf(true);
	const to = shaped.lastIndexOf(true);
	return {
		shapes,
		differs: lines.map((_, i) => counted(i) && !shaped[i] && i > from && i < to),
		edges: lines.map((_, i) => counted(i) && (i < from || i > to)),
	};
}

/** Unified diff text (`git diff`, a `.patch` read back): a hunk header and a file header. */
export function isDiff(lines: readonly string[]): boolean {
	return lines.some(l => /^@@ -\d/.test(l)) && lines.some(l => /^(?:diff --git |\+\+\+ |--- a\/)/.test(l));
}

/**
 * A picture or matrix: at least 10 non-blank lines, 60% of them of one length (±1, at least 8), drawn from at most
 * 16 distinct non-space characters. Any line subset of one is meaningless.
 */
export function isGrid(lines: readonly string[]): boolean {
	const rows = lines.filter(l => l.trim());
	if (rows.length < 10) return false;
	const count = new Map<number, number>();
	for (const l of rows) count.set(l.length, (count.get(l.length) ?? 0) + 1);
	let mode = 0;
	let best = 0;
	for (const [len, n] of count) {
		const near = n + (count.get(len - 1) ?? 0) + (count.get(len + 1) ?? 0);
		if (near > best) {
			best = near;
			mode = len;
		}
	}
	if (best < rows.length * 0.6 || mode < 8) return false;
	const chars = new Set<string>();
	for (const l of rows) if (Math.abs(l.length - mode) <= 1) for (const ch of l) if (ch !== " ") chars.add(ch);
	return chars.size <= 16;
}
