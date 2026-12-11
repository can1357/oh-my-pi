/**
 * OptMem store: append-only memories plus a rebuildable binary summary tree.
 *
 * The format is byte-compatible with VictorTaelin/OptMem (`memo`, MIT): the log
 * is the only source of truth, summaries are a cache, and records are fixed
 * width so a memory or a block is found by seeking to its offset. Position is
 * identity.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { OptmemConfig } from "./config";

export const LOG_REC = 320;
export const TREE_REC = 288;
export const RAW_MAX = 16;
export const PART_CHARS = 20_000;
export const PART_LINES = 500;

/** Aligned power-of-two range of memories, [lo, hi). */
export interface Block {
	lo: number;
	hi: number;
}

export interface LogEntry {
	id: number;
	date: string;
	text: string;
}

export interface WakeResult {
	text: string;
	awake: boolean;
	part: number;
	parts: number;
	snapshot: number;
}

export interface RecallResult {
	entries: LogEntry[];
	total: number;
	text: string;
}

export interface StoreStats {
	dir: string;
	count: number;
	pending: number;
	bytes: number;
	wakeLines: number;
	entryBytes: number;
}

function logPath(dir: string): string {
	return path.join(dir, "LOG.txt");
}

function treePath(dir: string, size: number): string {
	return path.join(dir, "TREE", String(size));
}

function today(): string {
	const d = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Create the store (only a write does this) or report that it does not exist. */
export function ensureStore(config: OptmemConfig, create: boolean): boolean {
	const log = logPath(config.dir);
	if (fs.existsSync(log)) return true;
	if (!create) return false;
	fs.mkdirSync(path.join(config.dir, "TREE"), { recursive: true });
	fs.closeSync(fs.openSync(log, "a"));
	return true;
}

export function storeExists(config: OptmemConfig): boolean {
	return fs.existsSync(logPath(config.dir));
}

function recordCount(p: string, rec: number): number {
	try {
		return Math.floor(fs.statSync(p).size / rec);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw error;
	}
}

export function logLen(dir: string): number {
	return recordCount(logPath(dir), LOG_REC);
}

function repair(p: string, rec: number): void {
	let n: number;
	try {
		n = fs.statSync(p).size;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (n % rec) fs.truncateSync(p, n - (n % rec));
}

function padTo(text: string, rec: number): Buffer {
	const body = Buffer.from(text, "utf8");
	if (body.length > rec - 1) {
		throw new Error(`Too long: ${body.length} bytes; a record holds ${rec - 1}.`);
	}
	return Buffer.concat([body, Buffer.alloc(rec - 1 - body.length, 0x20), Buffer.from("\n")]);
}

function parse(line: string): LogEntry | undefined {
	const m = /^#(\d+) (\d{4}-\d{2}-\d{2}) (.*)$/.exec(line);
	if (!m) return undefined;
	return { id: Number.parseInt(m[1], 10), date: m[2], text: m[3] };
}

function decodeRecords(buf: Buffer, rec: number): LogEntry[] {
	const out: LogEntry[] = [];
	for (let i = 0; i + rec <= buf.length; i += rec) {
		const line = buf
			.subarray(i, i + rec)
			.toString("utf8")
			.replace(/\s+$/u, "");
		const entry = parse(line);
		if (entry) out.push(entry);
	}
	return out;
}

export function logSlice(dir: string, lo: number, hi: number): LogEntry[] {
	const total = logLen(dir);
	const start = Math.max(0, Math.min(lo, total));
	const end = Math.max(start, Math.min(hi, total));
	if (end === start) return [];
	const buf = Buffer.alloc((end - start) * LOG_REC);
	const fd = fs.openSync(logPath(dir), "r");
	try {
		let read = 0;
		while (read < buf.length) {
			const n = fs.readSync(fd, buf, read, buf.length - read, start * LOG_REC + read);
			if (n <= 0) break;
			read += n;
		}
		return decodeRecords(buf.subarray(0, read), LOG_REC);
	} finally {
		fs.closeSync(fd);
	}
}

export function logGet(dir: string, i: number): LogEntry | undefined {
	return logSlice(dir, i, i + 1)[0];
}

/** Cross-process exclusion by directory creation; readers never take it. */
function withLock<T>(dir: string, fn: () => T): T {
	const lock = path.join(dir, ".omp-lock");
	let waited = 0;
	for (;;) {
		try {
			fs.mkdirSync(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				const stat = fs.statSync(lock);
				if (Date.now() - stat.mtimeMs > 30_000) {
					fs.rmdirSync(lock);
					continue;
				}
			} catch {
				continue;
			}
			if (waited >= 30_000) {
				throw new Error(`Timed out waiting for ${lock}; remove it if no other session is writing.`);
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
			waited += 10;
		}
	}
	try {
		return fn();
	} finally {
		try {
			fs.rmdirSync(lock);
		} catch {}
	}
}

/** Append memories; ids are assigned under the lock. Returns the first id used. */
export function appendLog(config: OptmemConfig, items: Array<{ date: string; text: string }>): number {
	fs.mkdirSync(config.dir, { recursive: true });
	return withLock(config.dir, () => {
		ensureStore(config, true);
		repair(logPath(config.dir), LOG_REC);
		const base = logLen(config.dir);
		const fd = fs.openSync(logPath(config.dir), "a");
		try {
			for (const [index, item] of items.entries()) {
				fs.writeSync(fd, padTo(`#${base + index} ${item.date} ${item.text}`, LOG_REC));
			}
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		return base;
	});
}

export function treeGet(dir: string, lo: number, hi: number): string | undefined {
	const size = hi - lo;
	const p = treePath(dir, size);
	try {
		const fd = fs.openSync(p, "r");
		try {
			const buf = Buffer.alloc(TREE_REC);
			const n = fs.readSync(fd, buf, 0, TREE_REC, (lo / size) * TREE_REC);
			if (n < TREE_REC) return undefined;
			const text = buf.toString("utf8").replace(/\s+$/u, "");
			return text || undefined;
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** A blank/corrupt summary is dropped, and everything built on it with it. */
function treeGetOrRepair(dir: string, lo: number, hi: number): string | undefined {
	const summary = treeGet(dir, lo, hi);
	if (summary !== undefined) return summary;
	const size = hi - lo;
	if (recordCount(treePath(dir, size), TREE_REC) >= lo / size + 1) treeDrop(dir, lo, hi);
	return undefined;
}

function treePut(dir: string, lo: number, hi: number, text: string): boolean {
	const size = hi - lo;
	return withLock(dir, () => {
		const p = treePath(dir, size);
		fs.mkdirSync(path.dirname(p), { recursive: true });
		repair(p, TREE_REC);
		if (recordCount(p, TREE_REC) !== lo / size) return false;
		const fd = fs.openSync(p, "a");
		try {
			fs.writeSync(fd, padTo(text, TREE_REC));
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		return true;
	});
}

/** Drop block [lo,hi) and every block built from it; the log is untouched. */
export function treeDrop(dir: string, lo: number, hi: number): Block[] {
	const gone: Block[] = [];
	withLock(dir, () => {
		const total = logLen(dir);
		let size = hi - lo;
		while (size <= total) {
			const p = treePath(dir, size);
			const k = lo / size;
			const n = recordCount(p, TREE_REC);
			if (n > k) {
				for (let i = k; i < n; i++) gone.push({ lo: i * size, hi: (i + 1) * size });
				const fd = fs.openSync(p, "r+");
				try {
					fs.ftruncateSync(fd, k * TREE_REC);
				} finally {
					fs.closeSync(fd);
				}
			}
			size *= 2;
		}
	});
	return gone;
}

/** Blocks that can be built and have not been, smallest first. */
export function pending(dir: string, total = logLen(dir), limit?: number): Block[] {
	const todo: Block[] = [];
	for (let size = 2; size <= total; size *= 2) {
		const have = recordCount(treePath(dir, size), TREE_REC);
		const want = Math.floor(total / size);
		for (let k = have; k < want; k++) {
			todo.push({ lo: k * size, hi: (k + 1) * size });
			if (limit !== undefined && todo.length >= limit) return todo;
		}
	}
	return todo;
}

export function pendingCount(dir: string, total = logLen(dir)): number {
	let n = 0;
	for (let size = 2; size <= total; size *= 2) {
		n += Math.max(0, Math.floor(total / size) - recordCount(treePath(dir, size), TREE_REC));
	}
	return n;
}

function coverAt(total: number, alpha: number): Block[] {
	let root = 1;
	while (root < total) root *= 2;
	const out: Block[] = [];
	const stack: Block[] = [{ lo: 0, hi: root }];
	while (stack.length > 0) {
		const block = stack.pop();
		if (!block) break;
		const { lo, hi } = block;
		if (lo >= total) continue;
		const size = hi - lo;
		if (size > 1 && (hi > total || size > alpha * (total - lo))) {
			const mid = (lo + hi) >>> 1;
			stack.push({ lo: mid, hi }, { lo, hi: mid });
		} else {
			out.push({ lo, hi });
		}
	}
	return out.sort((a, b) => a.lo - b.lo);
}

/**
 * The blocks wake prints: at most budget, finest near the end. Detail decays
 * with age, so recent memories stay verbatim and ancient ones collapse. The
 * budget is soft at non-power-of-two boundaries; if everything fits, nothing
 * is compressed.
 */
export function cover(total: number, budget: number): Block[] {
	if (total <= 0) return [];
	if (total <= budget) return Array.from({ length: total }, (_, i) => ({ lo: i, hi: i + 1 }));
	let lo = 0;
	let hi = 1;
	for (let i = 0; i < 60; i++) {
		const mid = (lo + hi) / 2;
		if (coverAt(total, mid).length > budget) lo = mid;
		else hi = mid;
	}
	const out = coverAt(total, hi);
	while (out.length < budget) {
		let index = -1;
		for (let i = 0; i < out.length; i++) {
			const block = out[i];
			if (block && block.hi - block.lo > 1) index = i;
		}
		if (index < 0) break;
		const block = out[index];
		if (!block) break;
		const mid = (block.lo + block.hi) >>> 1;
		out.splice(index, 1, { lo: block.lo, hi: mid }, { lo: mid, hi: block.hi });
	}
	return out;
}

export function formatBlock(lo: number, hi: number): string {
	return `${lo}-${hi - 1}`;
}

export function parseBlock(id: string): Block {
	const m = /^#?(\d+)-(\d+)$/.exec(id.trim());
	if (!m) throw new Error(`'${id}' is not a block id. Copy it from the prompt, like 16-31.`);
	const lo = Number.parseInt(m[1], 10);
	const hi = Number.parseInt(m[2], 10) + 1;
	const size = hi - lo;
	if (size < 2 || (size & (size - 1)) !== 0 || lo % size !== 0) {
		throw new Error(`${id} is not a block. Copy the id printed by wake, like 16-31.`);
	}
	return { lo, hi };
}

export function checkEntry(text: string, entryBytes: number, what = "memory"): string {
	const clean = text.trim();
	if (!clean) throw new Error(`Empty. A ${what} is one line of text.`);
	if (/[\r\n]/u.test(clean)) {
		throw new Error(
			`${clean.split(/\r?\n/u).length} lines. A ${what} is one line: merge them, or note them separately.`,
		);
	}
	const n = Buffer.byteLength(clean, "utf8");
	if (n > entryBytes) throw new Error(`Too long: ${n} bytes, limit ${entryBytes}. Compress it further.`);
	return clean;
}

function rawLines(dir: string, lo: number, hi: number): string {
	return logSlice(dir, lo, hi)
		.map(e => `  #${e.id} ${e.date} ${e.text}`)
		.join("\n");
}

export function napPrompt(config: OptmemConfig, block: Block, left: number): string {
	const { lo, hi } = block;
	let body: string;
	if (hi - lo <= RAW_MAX) {
		body = rawLines(config.dir, lo, hi);
	} else {
		const mid = (lo + hi) >>> 1;
		const halves: string[] = [];
		for (const [a, b] of [
			[lo, mid],
			[mid, hi],
		]) {
			const summary = treeGetOrRepair(config.dir, a, b);
			if (summary === undefined) {
				return `Cannot compress #${formatBlock(lo, hi)} yet: #${formatBlock(a, b)} is not compressed. Do that first.`;
			}
			halves.push(`  #${formatBlock(a, b)} ${summary}`);
		}
		body = halves.join("\n");
	}
	const tail =
		left <= 0 ? "" : `\n${left === 1 ? "1 compression remains" : `${left} compressions remain`} after this one.`;
	return `Compress memories #${formatBlock(lo, hi)} into one line of at most ${config.entryBytes} bytes.
Keep what has lasting effect, drop what does not. Invent nothing.

${body}
${tail}
Run: memory_compress with block "${formatBlock(lo, hi)}" and summary "<your line>"`;
}

export function nextNap(config: OptmemConfig, total = logLen(config.dir)): string | undefined {
	const [block] = pending(config.dir, total, 1);
	if (!block) return undefined;
	return napPrompt(config, block, pendingCount(config.dir, total) - 1);
}

function paginate(lines: string[]): string[][] {
	const parts: string[][] = [];
	let current: string[] = [];
	let chars = 0;
	for (const line of lines) {
		const n = Buffer.byteLength(line, "utf8") + 1;
		if (current.length > 0 && (current.length >= PART_LINES || chars + n > PART_CHARS)) {
			parts.push(current);
			current = [];
			chars = 0;
		}
		current.push(line);
		chars += n;
	}
	if (current.length > 0) parts.push(current);
	return parts;
}

export function wake(config: OptmemConfig, part = 1, snapshot?: number): WakeResult {
	const total = snapshot ?? logLen(config.dir);
	const now = logLen(config.dir);
	if (total > now) throw new Error(`T=${total}, but the log holds ${now} ${now === 1 ? "memory" : "memories"}.`);
	if (total === 0) {
		return {
			text: "No memories yet. Record the first with `retain`.\nYou are awake.",
			awake: true,
			part: 1,
			parts: 1,
			snapshot: 0,
		};
	}
	const lines: string[] = [];
	for (const block of cover(total, config.wakeLines)) {
		if (block.hi - block.lo === 1) {
			const entry = logGet(config.dir, block.lo);
			if (entry) lines.push(`#${entry.id} ${entry.date} ${entry.text}`);
			continue;
		}
		const summary = treeGetOrRepair(config.dir, block.lo, block.hi);
		if (summary === undefined) {
			const left = pendingCount(config.dir, total);
			const nap = nextNap(config, total);
			return {
				text: `Cannot wake: the memory context needs #${formatBlock(block.lo, block.hi)}, which is not compressed yet.
Do the ${left === 1 ? "compression" : "compressions"} below, then run memory_wake again.

${nap ?? ""}`.trimEnd(),
				awake: false,
				part: 0,
				parts: 0,
				snapshot: total,
			};
		}
		lines.push(`#${formatBlock(block.lo, block.hi)} ${summary}`);
	}
	const parts = paginate(lines);
	if (part < 1 || part > parts.length) {
		throw new Error(`No part ${part}: the memory has ${parts.length} ${parts.length === 1 ? "part" : "parts"}.`);
	}
	const page = parts[part - 1];
	if (!page) throw new Error(`No part ${part}: the memory has ${parts.length} parts.`);
	let text =
		parts.length > 1
			? `Your memory, part ${part} of ${parts.length}, oldest first (${total} ${total === 1 ? "memory" : "memories"}).\n`
			: "";
	text += page.join("\n");
	if (part < parts.length) {
		text += `\nNot awake yet. Run memory_wake with part ${part + 1} and snapshot ${total}.`;
	} else {
		text += "\nYou are awake.";
		const nap = nextNap(config, total);
		if (nap) text += `\n\n${nap}`;
	}
	return { text, awake: part === parts.length, part, parts: parts.length, snapshot: total };
}

export function note(config: OptmemConfig, text: string): { id: number; next?: string } {
	const clean = checkEntry(text, config.entryBytes);
	ensureStore(config, true);
	const base = appendLog(config, [{ date: today(), text: clean }]);
	return { id: base, next: nextNap(config, base + 1) };
}

/** Append a batch after validating every item, so one bad item stores nothing. */
export function noteMany(config: OptmemConfig, texts: readonly string[]): { ids: number[]; next?: string } {
	const clean = texts.map(text => checkEntry(text, config.entryBytes));
	ensureStore(config, true);
	const date = today();
	const base = appendLog(
		config,
		clean.map(text => ({ date, text })),
	);
	return {
		ids: clean.map((_, index) => base + index),
		next: nextNap(config, base + clean.length),
	};
}

export function compress(
	config: OptmemConfig,
	blockId: string,
	summary: string,
): { ok: boolean; message: string; next?: string } {
	if (!storeExists(config)) {
		return { ok: false, message: `No memory at ${config.dir}. Record the first with retain.` };
	}
	const block = parseBlock(blockId);
	const clean = checkEntry(summary, config.entryBytes, "summary");
	const total = logLen(config.dir);
	const [next] = pending(config.dir, total, 1);
	if (!next) return { ok: false, message: "Nothing left to compress." };
	if (next.lo !== block.lo || next.hi !== block.hi) {
		if (treeGet(config.dir, block.lo, block.hi) !== undefined) {
			return { ok: false, message: `${formatBlock(block.lo, block.hi)} is already settled.` };
		}
		return {
			ok: false,
			message: `Wrong block: ${blockId}. Blocks are built in order; the next is ${formatBlock(next.lo, next.hi)}.`,
		};
	}
	if (!treePut(config.dir, block.lo, block.hi, clean)) {
		return { ok: false, message: `${formatBlock(block.lo, block.hi)} was settled or forgotten meanwhile.` };
	}
	return {
		ok: true,
		message: `${formatBlock(block.lo, block.hi)} saved.`,
		next: nextNap(config, total),
	};
}

export function forget(config: OptmemConfig, blockId: string): { ok: boolean; message: string } {
	const block = parseBlock(blockId);
	if (!storeExists(config)) return { ok: false, message: `No summary at ${blockId}.` };
	const gone = treeDrop(config.dir, block.lo, block.hi);
	if (gone.length === 0) return { ok: false, message: `No summary at ${blockId}.` };
	const first = gone[0];
	return {
		ok: true,
		message: `Forgot ${gone.length} ${gone.length === 1 ? "summary" : "summaries"}${
			first ? `, from ${formatBlock(first.lo, first.hi)} up` : ""
		}.`,
	};
}

export function zoom(config: OptmemConfig, blockId: string): string {
	const { lo, hi } = parseBlock(blockId);
	const total = logLen(config.dir);
	if (lo >= total) {
		throw new Error(`#${blockId} is beyond the memory: it holds ${total} ${total === 1 ? "memory" : "memories"}.`);
	}
	const mid = (lo + hi) >>> 1;
	const out: string[] = [];
	for (const [a, b] of [
		[lo, mid],
		[mid, hi],
	]) {
		if (a >= total) continue;
		if (b - a === 1) {
			const entry = logGet(config.dir, a);
			if (entry) out.push(`#${entry.id} ${entry.date} ${entry.text}`);
		} else {
			const summary = treeGet(config.dir, a, b);
			out.push(`#${formatBlock(a, b)} ${summary ?? "not compressed yet"}`);
		}
	}
	return out.join("\n");
}

export function recall(config: OptmemConfig, pattern: string): RecallResult {
	const query = pattern.trim();
	if (!query) return { entries: [], total: 0, text: "No match." };
	let re: RegExp | undefined;
	try {
		re = new RegExp(query, "i");
	} catch {
		re = undefined;
	}
	const needle = query.toLowerCase();
	const total = logLen(config.dir);
	if (total === 0) return { entries: [], total: 0, text: "No match." };
	const kept: LogEntry[] = [];
	let matches = 0;
	let size = 0;
	const fd = fs.openSync(logPath(config.dir), "r");
	try {
		let index = 0;
		while (index < total) {
			const count = Math.min(4096, total - index);
			const buf = Buffer.alloc(count * LOG_REC);
			let read = 0;
			while (read < buf.length) {
				const n = fs.readSync(fd, buf, read, buf.length - read, index * LOG_REC + read);
				if (n <= 0) break;
				read += n;
			}
			for (const entry of decodeRecords(buf.subarray(0, read), LOG_REC)) {
				const line = `#${entry.id} ${entry.date} ${entry.text}`;
				const isMatch = re ? re.test(line) : line.toLowerCase().includes(needle);
				if (!isMatch) continue;
				matches += 1;
				kept.push(entry);
				size += Buffer.byteLength(line, "utf8") + 1;
				while (size > PART_CHARS) {
					const first = kept.shift();
					if (!first) break;
					size -= Buffer.byteLength(`#${first.id} ${first.date} ${first.text}`, "utf8") + 1;
				}
			}
			index += count;
		}
	} finally {
		fs.closeSync(fd);
	}
	if (matches === 0) return { entries: [], total: 0, text: "No match." };
	const lines = kept.map(e => `#${e.id} ${e.date} ${e.text}`).join("\n");
	const text =
		kept.length < matches
			? `${lines}\nNewest ${kept.length} of ${matches} matches. Narrow the pattern.`
			: `${lines}\n${matches} ${matches === 1 ? "match" : "matches"}.`;
	return { entries: kept, total: matches, text };
}

export function stats(config: OptmemConfig): StoreStats {
	const count = logLen(config.dir);
	let bytes = 0;
	try {
		bytes = fs.statSync(logPath(config.dir)).size;
	} catch {}
	return {
		dir: config.dir,
		count,
		pending: pendingCount(config.dir, count),
		bytes,
		wakeLines: config.wakeLines,
		entryBytes: config.entryBytes,
	};
}

/** Wipe the store's data but keep its directory; never deletes a parent. */
export function clearStore(config: OptmemConfig): void {
	try {
		fs.unlinkSync(path.join(config.dir, "LOG.txt"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	fs.rmSync(path.join(config.dir, ".omp-lock"), { recursive: true, force: true });
	fs.rmSync(path.join(config.dir, "TREE"), { recursive: true, force: true });
}
