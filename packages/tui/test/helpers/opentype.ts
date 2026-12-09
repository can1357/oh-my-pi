/** Builds minimal OpenType files (and collections) carrying just the tables a cell-metrics read needs. */

export interface FontSpec {
	readonly family: string;
	/** OS/2 usWeightClass; 400 by default. */
	readonly weight?: number;
	/** Sets fsSelection ITALIC. */
	readonly italic?: boolean;
	readonly unitsPerEm: number;
	/** hhea ascender, descender (negative), lineGap. */
	readonly hhea: readonly [number, number, number];
	/** OS/2 sTypoAscender, sTypoDescender (negative), sTypoLineGap. */
	readonly typo: readonly [number, number, number];
	/** OS/2 usWinAscent, usWinDescent. */
	readonly win: readonly [number, number];
	readonly useTypoMetrics: boolean;
	/** Advance of "0" in design units; omitted: the font maps no "0". */
	readonly zeroAdvance?: number;
	/** Map "0" through a (3,10) format 12 cmap instead of a (3,1) format 4 one. */
	readonly cmap12?: boolean;
	/** One hmtx metric only: "0" (glyph 1) takes the last metric's advance, as monospace fonts often do. */
	readonly shortHmtx?: boolean;
}

class Writer {
	readonly bytes: number[] = [];
	u16(v: number): this {
		this.bytes.push((v >> 8) & 0xff, v & 0xff);
		return this;
	}
	i16(v: number): this {
		return this.u16(v & 0xffff);
	}
	u32(v: number): this {
		this.bytes.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
		return this;
	}
	pad(length: number): this {
		while (this.bytes.length < length) this.bytes.push(0);
		return this;
	}
}

function utf16be(text: string): number[] {
	const out: number[] = [];
	for (const ch of text) {
		const code = ch.charCodeAt(0);
		out.push(code >> 8, code & 0xff);
	}
	return out;
}

function tables(spec: FontSpec): [string, number[]][] {
	const head = new Writer().pad(18).u16(spec.unitsPerEm).pad(54);
	const hhea = new Writer()
		.u32(0x00010000)
		.i16(spec.hhea[0])
		.i16(spec.hhea[1])
		.i16(spec.hhea[2])
		.pad(34)
		.u16(spec.shortHmtx ? 1 : 2);
	const os2 = new Writer()
		.pad(4)
		.u16(spec.weight ?? 400)
		.pad(62)
		.u16((spec.useTypoMetrics ? 0x80 : 0x40) | (spec.italic ? 0x01 : 0))
		.pad(68)
		.i16(spec.typo[0])
		.i16(spec.typo[1])
		.i16(spec.typo[2])
		.u16(spec.win[0])
		.u16(spec.win[1]);
	const names = [utf16be(spec.family), utf16be(spec.italic ? "Italic" : "Regular")];
	const name = new Writer()
		.u16(0)
		.u16(2)
		.u16(6 + 2 * 12);
	let offset = 0;
	names.forEach((bytes, i) => {
		name
			.u16(3)
			.u16(1)
			.u16(0x409)
			.u16(i + 1)
			.u16(bytes.length)
			.u16(offset);
		offset += bytes.length;
	});
	for (const bytes of names) name.bytes.push(...bytes);
	// Format 4: one segment mapping "0" to glyph 1 (when present) plus the 0xFFFF terminator.
	const segments: [number, number][] = spec.zeroAdvance === undefined ? [] : [[0x30, 1 - 0x30]];
	segments.push([0xffff, 1]);
	const sub = new Writer()
		.u16(4)
		.u16(16 + segments.length * 8)
		.u16(0)
		.u16(segments.length * 2)
		.u16(0)
		.u16(0)
		.u16(0);
	for (const [code] of segments) sub.u16(code);
	sub.u16(0);
	for (const [code] of segments) sub.u16(code);
	for (const [, delta] of segments) sub.i16(delta);
	for (const _ of segments) sub.u16(0);
	const groups = spec.zeroAdvance === undefined ? [] : [[0x30, 0x30, 1]];
	const sub12 = new Writer()
		.u16(12)
		.u16(0)
		.u32(16 + groups.length * 12)
		.u32(0)
		.u32(groups.length);
	for (const [start, end, glyph] of groups) sub12.u32(start!).u32(end!).u32(glyph!);
	const cmap = new Writer()
		.u16(0)
		.u16(1)
		.u16(3)
		.u16(spec.cmap12 ? 10 : 1)
		.u32(12);
	cmap.bytes.push(...(spec.cmap12 ? sub12 : sub).bytes);
	const hmtx = spec.shortHmtx
		? new Writer()
				.u16(spec.zeroAdvance ?? 500)
				.i16(0)
				.i16(0)
		: new Writer()
				.u16(500)
				.i16(0)
				.u16(spec.zeroAdvance ?? 500)
				.i16(0);
	return [
		["OS/2", os2.bytes],
		["cmap", cmap.bytes],
		["head", head.bytes],
		["hhea", hhea.bytes],
		["hmtx", hmtx.bytes],
		["name", name.bytes],
	];
}

/** One sfnt whose table offsets assume it starts at `base` in its file. */
function sfnt(spec: FontSpec, base: number): number[] {
	const list = tables(spec);
	const header = new Writer().u32(0x00010000).u16(list.length).u16(0).u16(0).u16(0);
	let offset = base + 12 + list.length * 16;
	const body: number[] = [];
	for (const [tag, bytes] of list) {
		header.bytes.push(...[...tag].map(c => c.charCodeAt(0)));
		header.u32(0).u32(offset).u32(bytes.length);
		const padded = [...bytes];
		while (padded.length % 4) padded.push(0);
		body.push(...padded);
		offset += padded.length;
	}
	return [...header.bytes, ...body];
}

export function buildFont(spec: FontSpec): Uint8Array {
	return Uint8Array.from(sfnt(spec, 0));
}

/** A TrueType collection (`ttcf`) of `specs`. */
export function buildCollection(specs: readonly FontSpec[]): Uint8Array {
	const header = new Writer().u32(0x74746366).u32(0x00010000).u32(specs.length);
	let base = 12 + specs.length * 4;
	const faces: number[][] = [];
	for (const spec of specs) {
		header.u32(base);
		const face = sfnt(spec, base);
		faces.push(face);
		base += face.length;
	}
	return Uint8Array.from([...header.bytes, ...faces.flat()]);
}
