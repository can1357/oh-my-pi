// Helpers shared by the vocabulary pack scripts (pack-openai, pack-jev, pack-deepseek, pack-glm, pack-kimi, pack-qwen,
// pack-hf, pack-gemma4): the UTOK1 blob writer, its varints and the Hugging Face byte-level alphabet decoder.
//
// Layout: magic "UTOK1\n", u32le entry count, then per rank varint(len) + raw bytes;
// a zero-length entry is an unused slot the engine's parser skips.

/** GPT-2 `bytes_to_unicode`, inverted: byte-level alphabet codepoint → raw byte. */
const BYTE_OF_CODEPOINT: ReadonlyMap<number, number> = (() => {
	const bytes: number[] = [];
	for (let b = 0x21; b <= 0x7e; b++) bytes.push(b);
	for (let b = 0xa1; b <= 0xac; b++) bytes.push(b);
	for (let b = 0xae; b <= 0xff; b++) bytes.push(b);
	const codepoints = bytes.slice();
	let shifted = 0;
	for (let b = 0; b < 256; b++) {
		if (!bytes.includes(b)) {
			bytes.push(b);
			codepoints.push(256 + shifted++);
		}
	}
	return new Map(codepoints.map((cp, i) => [cp, bytes[i]!]));
})();

/**
 * Raw bytes of a Hugging Face byte-level BPE vocabulary key, or `undefined` when a char lies outside the
 * GPT-2 byte alphabet (a sentinel special stored in `model.vocab`).
 */
export function byteLevelBytes(key: string): Uint8Array | undefined {
	const out: number[] = [];
	for (const ch of key) {
		const byte = BYTE_OF_CODEPOINT.get(ch.codePointAt(0)!);
		if (byte === undefined) return undefined;
		out.push(byte);
	}
	return Uint8Array.from(out);
}

/** LEB128 bytes of a non-negative 32-bit integer. */
export function varint(n: number): number[] {
	const out: number[] = [];
	while (n >= 0x80) {
		out.push((n & 0x7f) | 0x80);
		n >>>= 7;
	}
	out.push(n);
	return out;
}

/** Write `tokens` (index = rank) as a zstd -19 UTOK1 blob at `file`; returns the raw and compressed byte sizes. */
export async function writeUtok1(file: string, tokens: readonly Uint8Array[]): Promise<{ raw: number; zst: number }> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const push = (b: Uint8Array) => {
		chunks.push(b);
		total += b.length;
	};
	const header = new Uint8Array(10);
	header.set(new TextEncoder().encode("UTOK1\n"), 0);
	new DataView(header.buffer).setUint32(6, tokens.length, true);
	push(header);
	for (const token of tokens) {
		push(new Uint8Array(varint(token.length)));
		push(token);
	}
	const raw = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		raw.set(c, off);
		off += c.length;
	}
	const zst = Bun.zstdCompressSync(raw, { level: 19 });
	await Bun.write(file, zst);
	return { raw: raw.length, zst: zst.length };
}
