/**
 * The font metrics Windows Terminal sizes a text cell from, read straight out
 * of an installed OpenType/TrueType file (collections included).
 *
 * WT's Atlas renderer takes the cell height from DirectWrite's
 * `ascent + descent + lineGap` and the width from the advance of "0" (CSS's
 * `ch`). Only the few tables those need are read, in small ranges, so a lookup
 * over WSL's 9p mount of `C:\Windows\Fonts` stays cheap.
 */

import { logger } from "@oh-my-pi/pi-utils";

/** A font's cell metrics in em. */
export interface CellFontMetrics {
	/** `ascent + descent + lineGap` as DirectWrite reports them. */
	readonly lineHeight: number;
	/** Advance width of "0"; 0.5 when the font has none (CSS `ch`). */
	readonly zeroAdvance: number;
}

/** Filesystem access a font lookup needs; injectable for tests. */
export interface FontIo {
	/** Lists directory entry names. */
	readDir(dir: string): Promise<string[]>;
	/** Reads up to `length` bytes at `offset` (fewer at end of file). */
	readBytes(file: string, offset: number, length: number): Promise<Uint8Array>;
}

const FONT_FILE_RE = /\.(?:ttf|otf|ttc|otc)$/i;
/** fsSelection bit 7: ascent/descent/lineGap come from the typo metrics. */
const USE_TYPO_METRICS = 0x80;
/** fsSelection bits 0 and 9: the face is italic / oblique. */
const FS_ITALIC = 0x01;
const FS_OBLIQUE = 0x200;
/** Files read at once: hides per-read latency on WSL's 9p mount without flooding it. */
const SCAN_CONCURRENCY = 16;
/** Upper bound on one table read, so a corrupt length cannot balloon a read. */
const MAX_TABLE_BYTES = 16 * 1024 * 1024;

class Truncated extends Error {}

function u16(b: Uint8Array, at: number): number {
	if (at + 2 > b.length) throw new Truncated();
	return (b[at]! << 8) | b[at + 1]!;
}

function i16(b: Uint8Array, at: number): number {
	const v = u16(b, at);
	return v & 0x8000 ? v - 0x10000 : v;
}

function u32(b: Uint8Array, at: number): number {
	if (at + 4 > b.length) throw new Truncated();
	return ((b[at]! << 24) >>> 0) + ((b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!);
}

function tag(b: Uint8Array, at: number): string {
	return String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);
}

interface Table {
	readonly offset: number;
	readonly length: number;
}

class FontFile {
	constructor(
		readonly file: string,
		readonly io: FontIo,
	) {}

	async read(offset: number, length: number): Promise<Uint8Array> {
		const bytes = await this.io.readBytes(this.file, offset, length);
		if (bytes.length < length) throw new Truncated();
		return bytes;
	}

	/** Offsets of each face's table directory (one unless a collection). */
	async faceOffsets(): Promise<number[]> {
		const header = await this.read(0, 12);
		if (tag(header, 0) !== "ttcf") return [0];
		const count = Math.min(u32(header, 8), 64);
		const offsets = await this.read(12, count * 4);
		return Array.from({ length: count }, (_, i) => u32(offsets, i * 4));
	}

	async tables(faceOffset: number): Promise<Map<string, Table>> {
		const header = await this.read(faceOffset, 12);
		const count = u16(header, 4);
		const records = await this.read(faceOffset + 12, count * 16);
		const tables = new Map<string, Table>();
		for (let i = 0; i < count; i++) {
			const at = i * 16;
			tables.set(tag(records, at), { offset: u32(records, at + 8), length: u32(records, at + 12) });
		}
		return tables;
	}

	async table(tables: Map<string, Table>, name: string): Promise<Uint8Array | undefined> {
		const table = tables.get(name);
		if (table === undefined || table.length > MAX_TABLE_BYTES) return undefined;
		return this.read(table.offset, table.length);
	}
}

function decodeName(platform: number, encoding: number, bytes: Uint8Array): string | undefined {
	if (platform === 0 || (platform === 3 && (encoding === 0 || encoding === 1 || encoding === 10))) {
		let out = "";
		for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
		return out;
	}
	if (platform === 1 && encoding === 0) return String.fromCharCode(...bytes);
	return undefined;
}

/** Family names (legacy, typographic, WWS), lowercased. */
function familyNames(name: Uint8Array): Set<string> {
	const count = u16(name, 2);
	const strings = u16(name, 4);
	const families = new Set<string>();
	for (let i = 0; i < count; i++) {
		const at = 6 + i * 12;
		const id = u16(name, at + 6);
		if (id !== 1 && id !== 16 && id !== 21) continue;
		const start = strings + u16(name, at + 10);
		const value = decodeName(u16(name, at), u16(name, at + 2), name.subarray(start, start + u16(name, at + 8)));
		if (value !== undefined) families.add(value.trim().toLowerCase());
	}
	return families;
}

/** Glyph of `codePoint` from a format 4 or 12 Unicode cmap subtable, 0 when unmapped. */
function glyphIndex(cmap: Uint8Array, codePoint: number): number {
	const count = u16(cmap, 2);
	let best: { offset: number; rank: number } | undefined;
	for (let i = 0; i < count; i++) {
		const at = 4 + i * 8;
		const platform = u16(cmap, at);
		const encoding = u16(cmap, at + 2);
		const rank =
			platform === 3 && encoding === 10 ? 3 : platform === 3 && encoding === 1 ? 2 : platform === 0 ? 1 : 0;
		if (rank > 0 && (best === undefined || rank > best.rank)) best = { offset: u32(cmap, at + 4), rank };
	}
	if (best === undefined) return 0;
	const sub = best.offset;
	const format = u16(cmap, sub);
	if (format === 4) {
		const segments = u16(cmap, sub + 6) / 2;
		const ends = sub + 14;
		const starts = ends + segments * 2 + 2;
		const deltas = starts + segments * 2;
		const rangeOffsets = deltas + segments * 2;
		for (let s = 0; s < segments; s++) {
			if (codePoint > u16(cmap, ends + s * 2)) continue;
			const start = u16(cmap, starts + s * 2);
			if (codePoint < start) return 0;
			const delta = u16(cmap, deltas + s * 2);
			const rangeOffset = u16(cmap, rangeOffsets + s * 2);
			if (rangeOffset === 0) return (codePoint + delta) & 0xffff;
			const glyph = u16(cmap, rangeOffsets + s * 2 + rangeOffset + (codePoint - start) * 2);
			return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
		}
		return 0;
	}
	if (format === 12) {
		const groups = u32(cmap, sub + 12);
		for (let g = 0; g < groups; g++) {
			const at = sub + 16 + g * 12;
			const start = u32(cmap, at);
			if (codePoint >= start && codePoint <= u32(cmap, at + 4)) return u32(cmap, at + 8) + codePoint - start;
		}
	}
	return 0;
}

/**
 * DirectWrite's `DWRITE_FONT_METRICS` line height in design units: the typo
 * metrics when the font asks for them (USE_TYPO_METRICS), otherwise the Win
 * metrics with the line gap that makes up the hhea line spacing.
 */
function lineHeightUnits(os2: Uint8Array | undefined, hhea: Uint8Array): number {
	const hheaHeight = i16(hhea, 4) - i16(hhea, 6) + i16(hhea, 8);
	if (os2 === undefined || os2.length < 78) return hheaHeight;
	if (u16(os2, 62) & USE_TYPO_METRICS) return i16(os2, 68) - i16(os2, 70) + i16(os2, 72);
	const win = u16(os2, 74) + u16(os2, 76);
	return win + Math.max(0, hheaHeight - win);
}

async function readFace(font: FontFile, tables: Map<string, Table>): Promise<FaceMatch | null> {
	const [head, hhea, os2, cmap] = await Promise.all([
		font.table(tables, "head"),
		font.table(tables, "hhea"),
		font.table(tables, "OS/2"),
		font.table(tables, "cmap"),
	]);
	const hmtx = tables.get("hmtx");
	if (head === undefined || hhea === undefined) return null;
	const unitsPerEm = u16(head, 18);
	if (unitsPerEm === 0) return null;
	let zeroAdvance = 0.5;
	const glyph = cmap === undefined ? 0 : glyphIndex(cmap, 0x30);
	if (glyph !== 0 && hmtx !== undefined) {
		const metric = Math.min(glyph, Math.max(1, u16(hhea, 34)) - 1);
		zeroAdvance = u16(await font.read(hmtx.offset + metric * 4, 2), 0) / unitsPerEm;
	}
	const lineHeight = lineHeightUnits(os2, hhea) / unitsPerEm;
	if (!(lineHeight > 0 && zeroAdvance > 0)) return null;
	const hasOs2 = os2 !== undefined && os2.length >= 64;
	return {
		metrics: { lineHeight, zeroAdvance },
		weight: hasOs2 ? u16(os2, 4) : 400,
		slanted: hasOs2 && (u16(os2, 62) & (FS_ITALIC | FS_OBLIQUE)) !== 0,
	};
}

interface FaceMatch {
	readonly metrics: CellFontMetrics;
	/** OS/2 usWeightClass. */
	readonly weight: number;
	/** fsSelection ITALIC or OBLIQUE. */
	readonly slanted: boolean;
}

/** Every face of `file` in `family` (several in a collection). */
async function matchFile(file: string, family: string, io: FontIo): Promise<FaceMatch[]> {
	const font = new FontFile(file, io);
	const matches: FaceMatch[] = [];
	try {
		for (const offset of await font.faceOffsets()) {
			const tables = await font.tables(offset);
			const name = await font.table(tables, "name");
			if (name === undefined || !familyNames(name).has(family)) continue;
			const face = await readFace(font, tables);
			if (face !== null) matches.push(face);
		}
	} catch (error) {
		// Truncated, corrupt or unreadable: not this file.
		if (!(error instanceof Truncated))
			logger.debug("pi-tui: reading a font file failed", { file, error: String(error) });
	}
	return matches;
}

/**
 * The face DirectWrite's `GetFirstMatchingFont(weight, normal stretch, normal
 * style)` picks: upright before slanted, then the closest weight, ties going
 * lighter for a requested weight up to 500 and heavier above it (CSS rules).
 */
function bestFace(matches: readonly FaceMatch[], weight: number): FaceMatch | undefined {
	let best: FaceMatch | undefined;
	let bestRank: number[] | undefined;
	for (const face of matches) {
		const rank = [
			face.slanted ? 1 : 0,
			Math.abs(face.weight - weight),
			(weight <= 500 ? face.weight > weight : face.weight < weight) ? 1 : 0,
		];
		// Lexicographic: the first differing component decides; equal ranks keep the earlier face.
		const prev = bestRank;
		const order = prev === undefined ? -1 : (rank.map((v, i) => v - (prev[i] ?? 0)).find(d => d !== 0) ?? 0);
		if (order < 0) {
			best = face;
			bestRank = rank;
		}
	}
	return best;
}

function compact(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Whether a file stem looks like `family`'s (e.g. CascadiaMono.ttf, consola.ttf for Consolas). */
function likelyFile(stem: string, family: string): boolean {
	const s = compact(stem);
	return s.startsWith(family) || (s.length >= 4 && family.startsWith(s));
}

/**
 * Cell metrics of the first installed family in `faces` (WT's primary font) at
 * the face closest to `weight`, searched in `dirs`. Files named like the
 * family are read first; the rest only when none of those is it. Null when no
 * family is installed.
 */
export async function findCellFontMetrics(
	faces: readonly string[],
	weight: number,
	dirs: readonly string[],
	io: FontIo,
	join: (...parts: string[]) => string,
): Promise<CellFontMetrics | null> {
	const listed = await Promise.all(
		dirs.map(async dir => {
			try {
				return (await io.readDir(dir)).filter(name => FONT_FILE_RE.test(name)).map(name => ({ dir, name }));
			} catch {
				return [];
			}
		}),
	);
	const files = listed.flat();
	for (const face of faces) {
		const family = face.trim().toLowerCase();
		if (family === "") continue;
		const key = compact(family);
		const likely = files.filter(f => likelyFile(f.name.replace(FONT_FILE_RE, ""), key));
		const rest = files.filter(f => !likely.includes(f));
		for (const group of [likely, rest]) {
			const matches: FaceMatch[] = [];
			for (let at = 0; at < group.length; at += SCAN_CONCURRENCY) {
				const found = await Promise.all(
					group.slice(at, at + SCAN_CONCURRENCY).map(({ dir, name }) => matchFile(join(dir, name), family, io)),
				);
				matches.push(...found.flat());
			}
			const best = bestFace(matches, weight);
			if (best !== undefined) return best.metrics;
		}
	}
	return null;
}
