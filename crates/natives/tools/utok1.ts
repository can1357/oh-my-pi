// UTOK1 blob writer shared by the vocabulary pack scripts (pack-openai, pack-jev, pack-deepseek, pack-glm, pack-kimi, pack-qwen).
//
// Layout: magic "UTOK1\n", u32le entry count, then per rank varint(len) + raw bytes;
// a zero-length entry is an unused slot the engine's parser skips.

function varint(n: number): number[] {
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
