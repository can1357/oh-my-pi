/**
 * Lossless compaction of data dumps: JSON (including pretty JSON cut mid-value) and Python reprs as `key: value`
 * lines and `(N rows) a|b|c` tables, CSV quotes stripped, fixed-width columns as `|`-delimited cells when the columns
 * line up (their padding collapsed otherwise). Every transform applies only where it makes the text shorter.
 */

import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";

/** A number whose source spelling `JSON.stringify` would not preserve (`9007199254740993`, `1.0`), kept as-is. */
interface RawJson {
	readonly rawJSON: string;
}

declare global {
	interface JSON {
		rawJSON(text: string): RawJson;
		isRawJSON(value: unknown): value is RawJson;
	}
}

type Scalar = null | boolean | number | string | RawJson;
type Json = Scalar | Json[] | { [key: string]: Json };

const rawJson = JSON.rawJSON;
const isRaw = JSON.isRawJSON;
const isObj = (v: Json): v is { [key: string]: Json } =>
	v !== null && typeof v === "object" && !Array.isArray(v) && !isRaw(v);
const isScalar = (v: Json): v is Scalar => v === null || typeof v !== "object" || isRaw(v);

/** Appends `items` one by one: a dump's rendered tables can be too long to spread into one call. */
function pushAll(out: string[], items: readonly string[]): void {
	for (const item of items) out.push(item);
}

/** A record whose every value is a scalar. */
function isFlat(o: { [key: string]: Json }): boolean {
	for (const k in o) if (!isScalar(o[k])) return false;
	return true;
}

/** Scalar as a table cell: bare unless ambiguous. */
function cell(v: Json): string {
	if (typeof v !== "string") return JSON.stringify(v);
	if (v === "" || /[|\n\r\t]|^\s|\s$/.test(v) || /^(null|true|false|-?\d[\d.eE+-]*)$/.test(v))
		return JSON.stringify(v);
	return v;
}

/** Long strings with newlines (DDL, messages) collapse whitespace runs to one space. */
function inlineString(v: string): string {
	return v.includes("\n") ? v.replace(/\s*\n\s*/g, " ") : v;
}

function render(v: Json, indent: string): string[] {
	if (isScalar(v)) return [`${indent}${typeof v === "string" ? inlineString(v) : JSON.stringify(v)}`];
	if (Array.isArray(v)) {
		if (v.length === 0) return [`${indent}[]`];
		if (v.every(isScalar)) return [`${indent}${JSON.stringify(v)}`];
		if (v.every(x => Array.isArray(x) && x.every(isScalar))) {
			return [`${indent}(${v.length} rows)`, ...v.map(row => `${indent}${(row as Json[]).map(cell).join("|")}`)];
		}
		if (v.every(isObj)) {
			const objs = v as { [key: string]: Json }[];
			const seen = new Set<string>();
			for (const o of objs) for (const k in o) seen.add(k);
			const keys = [...seen];
			if (objs.every(isFlat)) {
				return [
					`${indent}(${objs.length} rows) ${keys.join("|")}`,
					...objs.map(
						o =>
							`${indent}${keys.map(k => (k in o ? cell(typeof o[k] === "string" ? inlineString(o[k] as string) : o[k]) : "")).join("|")}`,
					),
				];
			}
		}
		const out: string[] = [];
		for (const x of v) {
			const lines = render(x, `${indent}  `);
			lines[0] = `${indent}- ${lines[0].slice(indent.length + 2)}`;
			pushAll(out, lines);
		}
		return out;
	}
	const out: string[] = [];
	for (const k in v) {
		const x = v[k];
		if (isScalar(x)) out.push(`${indent}${k}: ${typeof x === "string" ? inlineString(x) : JSON.stringify(x)}`);
		else if (Array.isArray(x) && x.every(isScalar)) out.push(`${indent}${k}: ${JSON.stringify(x)}`);
		else {
			const lines = render(x, `${indent}  `);
			if (lines.length === 1) out.push(`${indent}${k}: ${lines[0].trim()}`);
			else {
				out.push(`${indent}${k}:`);
				pushAll(out, lines);
			}
		}
	}
	return out.length ? out : [`${indent}{}`];
}

/** ASCII that strict JSON allows outside strings: whitespace, punctuation, number chars, letters of true/false/null. */
const JSON_BARE = new Uint8Array(128);
for (const c of ' \t\n\r{}[]:,"0123456789+-.eEtrufalsn') JSON_BARE[c.charCodeAt(0)] = 1;

/**
 * Index just past the strict-JSON array/object opening at `start`, or -1 when the text there can't be one: unbalanced
 * or mismatched brackets, a bare non-JSON character, a raw control character in a string. Any end it returns is the
 * matching bracket's. A scan settles every bracket it opens on the way into `ends`, so nested blocks are never rescanned.
 */
function jsonEnd(text: string, start: number, ends: Map<number, number>): number {
	const known = ends.get(start);
	if (known !== undefined) return known;
	const stack: number[] = [];
	scan: for (let i = start; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c === 0x22) {
			for (i++; ; i++) {
				if (i >= text.length) break scan;
				const s = text.charCodeAt(i);
				if (s === 0x22) break;
				if (s < 0x20) break scan;
				if (s === 0x5c) i++;
			}
		} else if (c === 0x7b || c === 0x5b) stack.push(i);
		else if (c === 0x7d || c === 0x5d) {
			// `{` + 2 is `}`, `[` + 2 is `]`.
			if (text.charCodeAt(stack[stack.length - 1]) + 2 !== c) break;
			ends.set(stack.pop()!, i + 1);
			if (stack.length === 0) return i + 1;
		} else if (c >= 128 || !JSON_BARE[c]) break;
	}
	for (const open of stack) ends.set(open, -1);
	return -1;
}

/** Python repr (single quotes, None/True/False, tuples) → JSON text, or undefined when it isn't a plain literal. */
function pyToJson(src: string): string | undefined {
	let out = "";
	for (let i = 0; i < src.length; i++) {
		const c = src[i];
		if (c === "'" || c === '"') {
			let s = "";
			let j = i + 1;
			for (; j < src.length && src[j] !== c; j++) {
				if (src[j] === "\\") {
					const n = src[++j];
					s += n === "n" ? "\n" : n === "t" ? "\t" : n;
				} else s += src[j];
			}
			if (j >= src.length) return undefined;
			out += JSON.stringify(s);
			i = j;
		} else if (c === "(") out += "[";
		else if (c === ")") out += "]";
		else if (/[A-Za-z_]/.test(c)) {
			const word = /^[A-Za-z_][A-Za-z_0-9.]*/.exec(src.slice(i))?.[0] ?? c;
			if (word === "None") out += "null";
			else if (word === "True") out += "true";
			else if (word === "False") out += "false";
			else if (/^(nan|inf)$/i.test(word)) out += JSON.stringify(word);
			else return undefined;
			i += word.length - 1;
		} else out += c;
	}
	return out.replace(/,\s*([\]}])/g, "$1");
}

function parseJson(text: string): Json {
	return JSON.parse(text, (_key: string, value: Json, ctx?: { source?: string }) =>
		typeof value === "number" && ctx?.source && String(value) !== ctx.source ? rawJson(ctx.source) : value,
	);
}

function tryParse(text: string, py: boolean): Json | undefined {
	try {
		return parseJson(text);
	} catch {
		if (!py) return undefined;
		const converted = pyToJson(text);
		if (converted === undefined) return undefined;
		try {
			return parseJson(converted);
		} catch {
			return undefined;
		}
	}
}

/** Worth rendering: holds records/rows (not a lone scalar), and the render is under 80% of the original. */
function compactValue(value: Json, original: string): string[] | undefined {
	if (!isObj(value) && !Array.isArray(value)) return undefined;
	const lines = render(value, "");
	return lines.join("\n").length < original.length * 0.8 ? lines : undefined;
}

/**
 * Every JSON / Python-literal block of `text` densified: multi-line JSON blocks over 300 chars, runs of 3+ one-line
 * flat dicts, one-line JSON or reprs on lines over 300 chars. `strict` (file reads) converts only multi-line JSON.
 */
export function densify(text: string, strict: boolean): { text: string; blocks: number } {
	const lines = text.split("\n");
	const out: string[] = [];
	let blocks = 0;
	const starts: number[] = [];
	const ends = new Map<number, number>();
	let off = 0;
	for (const line of lines) {
		starts.push(off);
		off += line.length + 1;
	}
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const trimmed = line.trimEnd();
		if (trimmed.endsWith("{") || trimmed.endsWith("[")) {
			const open = starts[i] + trimmed.length - 1;
			const end = jsonEnd(text, open, ends);
			if (end > 0 && end - open > 300) {
				const src = text.slice(open, end);
				const value = tryParse(src, false);
				const rendered = value === undefined ? undefined : compactValue(value, src);
				if (rendered) {
					blocks++;
					const prefix = trimmed.slice(0, -1).trimEnd();
					if (prefix) out.push(prefix);
					pushAll(out, rendered);
					let j = i;
					while (j + 1 < lines.length && starts[j + 1] < end) j++;
					const rest = text.slice(end, starts[j] + lines[j].length).trim();
					if (rest) out.push(rest);
					i = j;
					continue;
				}
			}
		}
		if (!strict && /^\s*\{/.test(line)) {
			const run: { [key: string]: Json }[] = [];
			let j = i;
			for (; j < lines.length && /^\s*\{.*\}\s*$/.test(lines[j]); j++) {
				const value = tryParse(lines[j].trim(), true);
				if (value === undefined || !isObj(value) || !isFlat(value)) break;
				run.push(value);
			}
			const rendered = run.length >= 3 ? compactValue(run, lines.slice(i, j).join("\n")) : undefined;
			if (rendered) {
				blocks++;
				pushAll(out, rendered);
				i = j - 1;
				continue;
			}
		}
		if (!strict && line.length > 300) {
			const at = line.search(/[[{]/);
			if (at >= 0) {
				const src = line.slice(at).trim();
				const value = tryParse(src, true);
				const rendered = value === undefined ? undefined : compactValue(value, src);
				if (rendered) {
					blocks++;
					const prefix = line.slice(0, at).trimEnd();
					if (prefix) out.push(prefix);
					pushAll(out, rendered);
					continue;
				}
			}
		}
		out.push(line);
	}
	return { text: out.join("\n"), blocks };
}

/**
 * Pretty JSON the command itself cut mid-value, closed after its last complete nested value so `densify` can
 * tabulate the complete part; the incomplete tail stays as printed, after a note. Nothing is dropped.
 */
function salvageTruncated(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		out.push(line);
		if (!/^\S/.test(line) || !/[{[]$/.test(line.trimEnd()) || !/^\s+\S/.test(lines[i + 1] ?? "")) continue;
		let j = i + 1;
		while (j < lines.length && /^\s/.test(lines[j])) j++;
		if ((j < lines.length && /^[}\]]/.test(lines[j])) || j - i < 20) continue;
		for (let k = j - 1; k > i; k--) {
			if (!/^\s+[}\]],?$/.test(lines[k])) continue;
			const head = [line, ...lines.slice(i + 1, k), lines[k].replace(/,$/, "")].join("\n");
			const stack: string[] = [];
			let quote = false;
			for (let c = 0; c < head.length; c++) {
				const ch = head[c];
				if (quote) {
					if (ch === "\\") c++;
					else if (ch === '"') quote = false;
				} else if (ch === '"') quote = true;
				else if (ch === "{") stack.push("}");
				else if (ch === "[") stack.push("]");
				else if (ch === "}" || ch === "]") stack.pop();
			}
			const open = line.search(/[{[]\s*$/);
			const repaired = `${head}\n${stack.reverse().join("\n")}`;
			try {
				JSON.parse(repaired.slice(open));
			} catch {
				continue;
			}
			out.pop();
			pushAll(out, repaired.split("\n"));
			out.push(
				"[the command's own output stops mid-value here (cut by the command, not by this display); the incomplete rest follows exactly as printed:]",
			);
			pushAll(out, lines.slice(k + 1, j));
			i = j - 1;
			break;
		}
	}
	return out.join("\n");
}

interface LineBlock {
	start: number;
	/** Exclusive. */
	end: number;
	delim?: string;
}

/** Longest run of ≥ `minRun` lines where `ok` holds; -1s when none. */
function longestRun(lines: readonly string[], ok: (line: string) => boolean, minRun: number): LineBlock {
	let best = { start: -1, end: -1 };
	let start = -1;
	for (let i = 0; i <= lines.length; i++) {
		if (i < lines.length && ok(lines[i])) {
			if (start < 0) start = i;
		} else if (start >= 0) {
			if (i - start >= minRun && i - start > best.end - best.start) best = { start, end: i };
			start = -1;
		}
	}
	return best;
}

const delimCount = (line: string, delim: string) => (line.match(delim === "\t" ? /\t/g : /,/g) ?? []).length;

/** CSV/TSV: ≥ 6 lines with the same delimiter count (≥ 2), no leading whitespace. */
function csvBlock(lines: readonly string[]): LineBlock | undefined {
	let best: LineBlock | undefined;
	for (const delim of ["\t", ","]) {
		const run = longestRun(lines, l => delimCount(l, delim) >= 2 && !/^\s/.test(l), 6);
		if (run.start < 0) continue;
		const count = delimCount(lines[run.start], delim);
		if (lines.slice(run.start, run.end).some(l => delimCount(l, delim) !== count)) continue;
		if (!best || run.end - run.start > best.end - best.start) best = { ...run, delim };
	}
	return best;
}

/** Fixed-width table: ≥ 8 lines whose 2+-space gaps sit at consistent columns (pandas, psql, `column`). */
function alignedBlock(lines: readonly string[]): LineBlock | undefined {
	const run = longestRun(
		lines,
		l => (l.match(/\S {2,}\S/g) ?? []).length >= 2 && (l.match(/ {2,}/g) ?? []).length >= 2,
		8,
	);
	if (run.start < 0) return undefined;
	const positions: number[] = [];
	for (let i = run.start; i < run.end; i++) for (const m of lines[i].matchAll(/ {2,}/g)) positions.push(m.index ?? 0);
	if (!positions.length) return undefined;
	const counts = new Map<number, number>();
	for (const p of positions) counts.set(p, (counts.get(p) ?? 0) + 1);
	let covered = 0;
	for (const p of positions) {
		let best = 0;
		for (const [c, n] of counts) if (Math.abs(c - p) <= 2 && n > best) best = n;
		if (best >= (run.end - run.start) * 0.6) covered++;
	}
	if (covered < positions.length * 0.7) return undefined;
	let suspicious = 0;
	for (let i = run.start; i < run.end; i++) {
		if (/[.;:]$/.test(lines[i].trim()) || (lines[i].match(/[{}]/g) ?? []).length > 2) suspicious++;
	}
	if (suspicious > (run.end - run.start) * 0.3) return undefined;
	return run;
}

/** Printable ASCII: one UTF-16 code unit per display column. */
const ASCII_LINE = /^[\x20-\x7e]*$/;

/** How a line maps onto display columns: printable ASCII is one code unit per column. */
type LineLayout =
	| { readonly plain: true; readonly width: number }
	| {
			readonly plain: false;
			readonly width: number;
			readonly length: number;
			/** Code-unit index of each grapheme start, ending with the line's length. */
			readonly units: readonly number[];
			/** Display column of each grapheme start, ending with the line's width. */
			readonly columns: readonly number[];
			/** One flag per grapheme: whether it is a single space. */
			readonly blanks: readonly boolean[];
	  };

/** `line`'s display-column layout; undefined when a tab or zero-width grapheme makes its columns ambiguous. */
function lineLayout(line: string): LineLayout | undefined {
	if (line.includes("\t")) return undefined;
	if (ASCII_LINE.test(line)) return { plain: true, width: line.length };
	const units = [0];
	const columns = [0];
	const blanks: boolean[] = [];
	let unit = 0;
	let column = 0;
	for (const { segment } of segmentGraphemes(line)) {
		const width = visibleWidth(segment);
		if (width < 1) return undefined;
		blanks.push(segment === " ");
		unit += segment.length;
		column += width;
		units.push(unit);
		columns.push(column);
	}
	return { plain: false, width: column, length: line.length, units, columns, blanks };
}

/** Code-unit index where display `column` starts; undefined when the column splits a grapheme. */
function indexAt(layout: LineLayout, column: number): number | undefined {
	if (layout.plain) return Math.min(column, layout.width);
	if (column >= layout.width) return layout.length;
	let lo = 0;
	let hi = layout.columns.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const at = layout.columns[mid];
		if (at === column) return layout.units[mid];
		if (at < column) lo = mid + 1;
		else hi = mid - 1;
	}
	return undefined;
}

/** Display columns occupied by non-space text on `line` in `blank` (1 = still blank). */
function markBlank(line: string, layout: LineLayout, blank: Uint8Array): void {
	if (layout.plain) {
		for (let i = 0; i < line.length; i++) if (line[i] !== " ") blank[i] = 0;
		return;
	}
	const { units, columns, blanks } = layout;
	for (let k = 0; k + 1 < units.length; k++) {
		if (blanks[k]) continue;
		for (let c = columns[k]; c < columns[k + 1]; c++) blank[c] = 0;
	}
}

/** `[start, end)` display columns of `line`'s non-space runs. */
function tokenRuns(line: string, layout: LineLayout): [number, number][] {
	const runs: [number, number][] = [];
	if (layout.plain) {
		for (let i = 0; i < line.length; i++) {
			if (line[i] === " ") continue;
			const start = i;
			while (i < line.length && line[i] !== " ") i++;
			runs.push([start, i]);
		}
		return runs;
	}
	const { columns, blanks } = layout;
	for (let k = 0; k < blanks.length; k++) {
		if (blanks[k]) continue;
		const start = columns[k];
		while (k < blanks.length && !blanks[k]) k++;
		runs.push([start, columns[k]]);
	}
	return runs;
}

/** Strip only ASCII-space padding from both ends of `text`; other whitespace (e.g. U+00A0) is cell content. */
function trimAsciiSpaces(text: string): string {
	return text.replace(/^ +| +$/g, "");
}

/**
 * The rows of a fixed-width block as `|`-delimited cells, or undefined when its columns cannot be told apart without
 * moving a value out of its column. A boundary is a run of 2+ display columns blank on every row, so each row gets one
 * separator per boundary and an empty cell stays in its column (`02||bb|cc`); padding blank on every row before the
 * first value is every row's empty first cell (`|aa|bb|cc`). A row's first value may start inside its cell, but only
 * when it is left-aligned there or right-aligned against the cell's edge; every later value must start at a cell edge,
 * and one row must fill every cell but a leading empty one: a row that overflows its column, or padding that only some
 * rows share, would otherwise put values in the wrong cells.
 */
function alignedCells(block: readonly string[]): string[] | undefined {
	const layouts: LineLayout[] = [];
	let width = 0;
	for (const line of block) {
		const layout = lineLayout(line);
		if (!layout) return undefined;
		layouts.push(layout);
		width = Math.max(width, layout.width);
	}
	const blank = new Uint8Array(width).fill(1);
	for (let i = 0; i < block.length; i++) markBlank(block[i], layouts[i], blank);
	const boundaries: [number, number][] = [];
	for (let c = 0; c < width; c++) {
		if (!blank[c]) continue;
		const start = c;
		while (c < width && blank[c]) c++;
		if (c < width && c - start >= 2) boundaries.push([start, c]);
	}
	if (!boundaries.length) return undefined;
	// Leading padding is every row's empty first cell, so no row can have a value in that cell.
	const leading = boundaries[0][0] === 0;
	const edges = new Set(boundaries.map(([, end]) => end));
	const cellStarts = [0, ...boundaries.map(([, end]) => end)];
	const cellEnds = boundaries.map(([start]) => start);
	let fullest = 0;
	for (let i = 0; i < block.length; i++) {
		const runs = tokenRuns(block[i], layouts[i]);
		for (let k = 1; k < runs.length; k++) if (!edges.has(runs[k][0])) return undefined;
		if (runs.length) {
			// The first value has no separator before it: anchor it to its cell's left or right edge, so padding that
			// puts it in a later cell (`aa|bb|cc`, an empty first cell) cannot be read as the first cell's own value.
			const [start, end] = runs[0];
			let cell = cellStarts.length - 1;
			while (cell > 0 && cellStarts[cell] > start) cell--;
			if (start !== cellStarts[cell] && end !== cellEnds[cell]) return undefined;
		}
		fullest = Math.max(fullest, runs.length);
	}
	if (fullest !== boundaries.length + (leading ? 0 : 1)) return undefined;
	const rows: string[] = [];
	for (let i = 0; i < block.length; i++) {
		const line = block[i];
		let row = "";
		let from = 0;
		for (const [start, end] of boundaries) {
			const startIndex = indexAt(layouts[i], start);
			const endIndex = indexAt(layouts[i], end);
			if (startIndex === undefined || endIndex === undefined) return undefined;
			row += `${trimAsciiSpaces(line.slice(from, startIndex))}|`;
			from = endIndex;
		}
		rows.push(row + trimAsciiSpaces(line.slice(from)));
	}
	return rows;
}

/** numpy array body: ≥ 5 lines of only digits, brackets, dots and padding. */
function numarrayBlock(lines: readonly string[]): LineBlock | undefined {
	const run = longestRun(
		lines,
		l => l.length > 10 && /^[\s[\].,eE+\-\d]*$/.test(l) && /\d/.test(l) && / {2,}/.test(l),
		5,
	);
	return run.start < 0 ? undefined : run;
}

const csvFields = (line: string, delim: string) =>
	line
		.split(delim)
		.map(f =>
			f.length >= 2 && f.startsWith('"') && f.endsWith('"') && !f.slice(1, -1).includes('"') ? f.slice(1, -1) : f,
		);

/**
 * The lossless view of an output: truncated JSON salvaged, JSON/reprs densified, CSV quotes stripped, fixed-width
 * columns to `|`-delimited cells when they line up (their padding collapsed otherwise; when it saves ≥ 20% of the block
 * and > 100 chars), numeric-array padding to one space (> 100 chars).
 */
export function losslessView(output: string): string {
	const lines = densify(salvageTruncated(output), false).text.split("\n");
	const csv = csvBlock(lines);
	if (csv) {
		const delim = csv.delim ?? ",";
		for (let i = csv.start; i < csv.end; i++) {
			const stripped = csvFields(lines[i], delim).join(delim);
			if (stripped.length < lines[i].length) lines[i] = stripped;
		}
	}
	const aligned = alignedBlock(lines);
	if (aligned && (!csv || aligned.start >= csv.end || csv.start >= aligned.end)) {
		const block = lines.slice(aligned.start, aligned.end);
		const compacted = alignedCells(block) ?? block.map(l => l.trimEnd().replace(/ {2,}/g, "|"));
		const before = block.join("\n").length;
		const saved = before - compacted.join("\n").length;
		if (saved >= 0.2 * before && saved > 100) compacted.forEach((l, k) => (lines[aligned.start + k] = l));
	}
	const num = numarrayBlock(lines);
	if (num) {
		const block = lines.slice(num.start, num.end);
		const collapsed = block.map(l => l.replace(/ {2,}/g, " ").trimEnd());
		if (block.join("\n").length - collapsed.join("\n").length > 100) {
			collapsed.forEach((l, k) => (lines[num.start + k] = l));
		}
	}
	return lines.join("\n");
}
