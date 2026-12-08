// Pack OpenAI tiktoken rank files into UTOK1 + zstd -19 blobs.
//
//   bun tools/pack-openai.ts
//
// Reads tools/cache/{o200k_base,cl100k_base}.tiktoken (base64-token + rank
// per line), asserts rank contiguity, writes data/<name>.bin.zst.

import { writeUtok1 } from "./utok1";

const root = new URL("..", import.meta.url).pathname;

async function pack(name: string, expected: number) {
	const text = await Bun.file(`${root}tools/cache/${name}.tiktoken`).text();
	const lines = text.split("\n").filter(l => l.length > 0);
	if (lines.length !== expected) {
		throw new Error(`${name}: expected ${expected} entries, got ${lines.length}`);
	}
	const tokens: Uint8Array[] = [];
	for (let rank = 0; rank < lines.length; rank++) {
		const [b64, rankStr] = lines[rank].split(" ");
		if (Number(rankStr) !== rank) {
			throw new Error(`${name}: rank discontinuity at line ${rank}: got ${rankStr}`);
		}
		tokens.push(Uint8Array.fromBase64(b64));
	}
	const size = await writeUtok1(`${root}data/${name}.bin.zst`, tokens);
	console.log(`${name}: ${lines.length} entries, ${size.raw} raw -> ${size.zst} zst`);
}

await pack("o200k_base", 199998);
await pack("cl100k_base", 100256);
