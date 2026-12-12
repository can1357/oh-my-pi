// Pack GLM-5 vocab (zai-org/GLM-5 tokenizer.json) into UTOK1 + zstd -19.
// Base vocab only: 154,820 entries, ids 0..154819 contiguous; the 36
// added_tokens all sit above the base vocab (154820+) and are excluded.
// Vocab keys use the GPT-2 byte-level alphabet; decode back to raw bytes
// and assert every char maps (alphabet-decode cleanliness).
//
// Usage: bun tools/pack-glm.ts

import { byteLevelBytes, writeUtok1 } from "./utok1";

const EXPECTED = 154_820;

const tj = await Bun.file(new URL("cache/glm-5.tokenizer.json", import.meta.url)).json();
const vocab: Record<string, number> = tj.model.vocab;

// added_tokens must all be out-of-vocab (above base range).
for (const t of tj.added_tokens) {
	if (t.id < EXPECTED) throw new Error(`added token '${t.content}' (id ${t.id}) inside base vocab`);
	if (vocab[t.content] !== undefined) throw new Error(`added token '${t.content}' also in model.vocab`);
}

// Decode each key to raw bytes; assert contiguity + alphabet cleanliness.
const byRank: Uint8Array[] = new Array(EXPECTED);
let seen = 0;
for (const key in vocab) {
	const rank = vocab[key];
	seen++;
	if (!Number.isInteger(rank) || rank < 0 || rank >= EXPECTED)
		throw new Error(`rank ${rank} out of range for '${key}'`);
	if (byRank[rank] !== undefined) throw new Error(`duplicate rank ${rank}`);
	const bytes = byteLevelBytes(key);
	if (bytes === undefined) throw new Error(`rank ${rank}: '${key}' has a char outside the GPT-2 byte alphabet`);
	byRank[rank] = bytes;
}
if (seen !== EXPECTED) throw new Error(`vocab size ${seen} != ${EXPECTED}`);
for (let i = 0; i < EXPECTED; i++) if (byRank[i] === undefined) throw new Error(`missing rank ${i}`);

const size = await writeUtok1(Bun.fileURLToPath(new URL("../data/glm5.bin.zst", import.meta.url)), byRank);
console.log(`glm5: ${EXPECTED} tokens, raw ${size.raw} B, zst ${size.zst} B`);
