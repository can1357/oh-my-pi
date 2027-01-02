// Pack Google's Gemma 4 E4B tokenizer.json into data/gemma4.bin.zst (zstd -19), the ID-pair merge table
// src/utok/gemma4.rs reads.
//
// Layout: magic "UPAIR1\n", then LEB128 varints throughout, each list behind its length:
//   added tokens   (id, UTF-8 length, raw UTF-8 bytes) each
//   byte fallback  the 256 ids of <0x00> … <0xFF>, no length
//   codepoints     (codepoint, id) per single-codepoint piece
//   merges         three columns in rank order: left ids, right ids, zigzag delta of the merged id
//
// The source is fetched at its pinned revision into cache/ when missing.
// tools/gen-hf-fixtures.py proves the result against `tokenizers`.
//
// Usage: bun tools/pack-gemma4.ts

import { isDeepStrictEqual } from "node:util";
import { varint } from "./utok1";

const URL_PINNED =
	"https://huggingface.co/google/gemma-4-E4B-it/resolve/4ecc2ba63bcac23ba4a767fc87025b1450f84c9c/tokenizer.json";
const SHA256 = "91d9cf86906f78e197021fda88214d448e5c120665d0243a8e776e046986c6bc";

interface AddedToken {
	id: number;
	content: string;
	single_word: boolean;
	lstrip: boolean;
	rstrip: boolean;
	normalized: boolean;
}

interface TokenizerJson {
	normalizer: unknown;
	pre_tokenizer: unknown;
	model: {
		type: string;
		dropout: number | null;
		continuing_subword_prefix: string | null;
		end_of_word_suffix: string | null;
		byte_fallback: boolean;
		ignore_merges: boolean;
		vocab: Record<string, number>;
		merges: [string, string][];
	};
	added_tokens: AddedToken[];
}

function check(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(`gemma4: ${message}`);
}

async function load(): Promise<TokenizerJson> {
	const file = Bun.file(new URL("cache/google--gemma-4-E4B-it.tokenizer.json", import.meta.url));
	if (!(await file.exists())) {
		const response = await fetch(URL_PINNED);
		check(response.ok, `${URL_PINNED}: HTTP ${response.status}`);
		await Bun.write(file, response);
	}
	const bytes = await file.bytes();
	const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	check(hash === SHA256, `source SHA-256 is ${hash}, expected ${SHA256}`);
	return JSON.parse(new TextDecoder().decode(bytes));
}

const { normalizer, pre_tokenizer, model, added_tokens } = await load();

// The rules src/utok/gemma4.rs hard-codes. The pre-tokenizer splits at ASCII spaces, which the normalizer
// has already replaced, so it never splits.
check(
	isDeepStrictEqual(normalizer, { type: "Replace", pattern: { String: " " }, content: "▁" }),
	`normalizer ${JSON.stringify(normalizer)}`,
);
check(
	isDeepStrictEqual(pre_tokenizer, {
		type: "Split",
		pattern: { String: " " },
		behavior: "MergedWithPrevious",
		invert: false,
	}),
	`pre-tokenizer ${JSON.stringify(pre_tokenizer)}`,
);
check(
	model.type === "BPE" &&
		model.byte_fallback &&
		!model.ignore_merges &&
		model.dropout === null &&
		model.continuing_subword_prefix === null &&
		model.end_of_word_suffix === null,
	"expected plain BPE with byte fallback",
);
check(
	added_tokens.every(token => !token.single_word && !token.lstrip && !token.rstrip && !token.normalized),
	"added tokens must match literally, before normalization",
);

const vocab = new Map(Object.entries(model.vocab));
function idOf(piece: string): number {
	const id = vocab.get(piece);
	check(id !== undefined, `no vocab entry for ${JSON.stringify(piece)}`);
	return id;
}

const out: number[] = [];
const put = (n: number) => {
	for (const byte of varint(n)) out.push(byte);
};
for (const byte of new TextEncoder().encode("UPAIR1\n")) out.push(byte);

put(added_tokens.length);
for (const { id, content } of added_tokens) {
	const bytes = new TextEncoder().encode(content);
	put(id);
	put(bytes.length);
	for (const byte of bytes) out.push(byte);
}

for (let byte = 0; byte < 256; byte++) put(idOf(`<0x${byte.toString(16).toUpperCase().padStart(2, "0")}>`));

const codepoints = [...vocab.keys()]
	.filter(piece => [...piece].length === 1)
	.map(piece => piece.codePointAt(0)!)
	.sort((a, b) => a - b);
check(!codepoints.includes(0x20), "a piece holds an ASCII space, which the normalizer removes");
put(codepoints.length);
for (const codepoint of codepoints) {
	put(codepoint);
	put(idOf(String.fromCodePoint(codepoint)));
}

put(model.merges.length);
for (const [left] of model.merges) put(idOf(left));
for (const [, right] of model.merges) put(idOf(right));
let previous = 0;
for (const [left, right] of model.merges) {
	const id = idOf(left + right);
	const delta = id - previous;
	put(delta < 0 ? -2 * delta - 1 : 2 * delta);
	previous = id;
}

const raw = Uint8Array.from(out);
const zst = Bun.zstdCompressSync(raw, { level: 19 });
await Bun.write(new URL("../data/gemma4.bin.zst", import.meta.url), zst);
console.log(
	`gemma4: ${codepoints.length} codepoints, ${model.merges.length} merges, raw ${raw.length} B -> ${zst.length} B zst`,
);
