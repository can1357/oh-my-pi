// Pack Hugging Face byte-level BPE vocabularies that split with a tiktoken pattern into UTOK1 + zstd -19:
//
//   qwen2    Qwen 2 / 2.5 / 3.0 and every Xiaomi MiMo release: one vocabulary, merges list, NFC normalizer and
//            pre-tokenizer; sourced from the Apache-2.0 Qwen2.5-7B-Instruct release. Splits with cl100k_base's
//            pattern at single-codepoint `\p{N}`.
//   minimax  MiniMax Text-01 … M3.1: one tokenizer since Text-01 (vocab, merges, NFC normalizer and
//            pre-tokenizer hash-identical through M3.1-Flash); sourced from the Apache-2.0 M1-80k release.
//   llama4   Llama 4 Scout/Maverick and Meta's Muse line (Spark, Wonder, Ember, Glimmer): one vocabulary,
//            merges list and pre-tokenizer; sourced from the Apache-2.0 Muse Glimmer 30B release.
//            `ignore_merges`.
//
// The MiniMax and Llama 4 Split regexes are character-identical to tiktoken's o200k_base pattern, so the runtime
// reuses the o200k scanner; Qwen 2 runs the cl100k scanner at a one-codepoint digit run. Every merges list runs in
// vocabulary-id order with every entry merge-reachable, so the engine's rank merge (priority = id of the merged
// token) follows HF's merge order. tools/gen-hf-fixtures.py proves the whole pipeline against `tokenizers`.
//
// Missing sources are fetched at their pinned revisions into cache/.
//
// Usage: bun tools/pack-hf.ts

import { byteLevelBytes, writeUtok1 } from "./utok1";

/** tiktoken `o200k_base` pattern (openai_public.py), joined as the tokenizer.json `Split` regex spells it. */
const O200K_PATTERN = [
	String.raw`[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]*[\p{Ll}\p{Lm}\p{Lo}\p{M}]+(?i:'s|'t|'re|'ve|'m|'ll|'d)?`,
	String.raw`[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]+[\p{Ll}\p{Lm}\p{Lo}\p{M}]*(?i:'s|'t|'re|'ve|'m|'ll|'d)?`,
	String.raw`\p{N}{1,3}`,
	String.raw` ?[^\s\p{L}\p{N}]+[\r\n/]*`,
	String.raw`\s*[\r\n]+`,
	String.raw`\s+(?!\S)`,
	String.raw`\s+`,
].join("|");

/** tiktoken `cl100k_base` pattern with a single-codepoint `\p{N}`, as Qwen 2 spells it. */
const QWEN2_PATTERN = [
	String.raw`(?i:'s|'t|'re|'ve|'m|'ll|'d)`,
	String.raw`[^\r\n\p{L}\p{N}]?\p{L}+`,
	String.raw`\p{N}`,
	String.raw` ?[^\s\p{L}\p{N}]+[\r\n]*`,
	String.raw`\s*[\r\n]+`,
	String.raw`\s+(?!\S)`,
	String.raw`\s+`,
].join("|");

interface Family {
	/** Blob name: data/<name>.bin.zst. */
	name: string;
	repo: string;
	revision: string;
	/** Base vocabulary size; added tokens sit above it and are excluded. */
	vocab: number;
	normalizer: "NFC" | null;
	ignoreMerges: boolean;
	/** `Split` regex the runtime scanner reproduces. */
	pattern: string;
}

const FAMILIES: Family[] = [
	{
		name: "qwen2",
		repo: "Qwen/Qwen2.5-7B-Instruct",
		revision: "a09a35458c702b33eeacc393d103063234e8bc28",
		vocab: 151_643,
		normalizer: "NFC",
		ignoreMerges: false,
		pattern: QWEN2_PATTERN,
	},
	{
		name: "minimax",
		repo: "MiniMaxAI/MiniMax-M1-80k",
		revision: "8d1494b1a260e22040d5b9b2eb332eb44500b34d",
		vocab: 200_000,
		normalizer: "NFC",
		ignoreMerges: false,
		pattern: O200K_PATTERN,
	},
	{
		name: "llama4",
		repo: "meta-models/Muse-Glimmer-30B",
		revision: "1297fd7dfeac4598948a5d15886968435c81c2b7",
		vocab: 200_000,
		normalizer: null,
		ignoreMerges: true,
		pattern: O200K_PATTERN,
	},
];

interface TokenizerJson {
	normalizer: { type: string } | null;
	pre_tokenizer: {
		type: string;
		pretokenizers: {
			type: string;
			pattern?: { Regex?: string };
			behavior?: string;
			invert?: boolean;
			add_prefix_space?: boolean;
			use_regex?: boolean;
		}[];
	};
	model: {
		type: string;
		byte_fallback: boolean;
		ignore_merges?: boolean;
		vocab: Record<string, number>;
		merges: (string | [string, string])[];
	};
	added_tokens: { id: number; content: string }[];
}

/** The family's tokenizer.json, fetched at its pinned revision on a cache miss. */
async function load(family: Family): Promise<TokenizerJson> {
	const file = new URL(`cache/${family.repo.replace("/", "--")}.tokenizer.json`, import.meta.url);
	try {
		return await Bun.file(file).json();
	} catch (err) {
		if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
	}
	const url = `https://huggingface.co/${family.repo}/resolve/${family.revision}/tokenizer.json`;
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
	const text = await response.text();
	await Bun.write(file, text);
	return JSON.parse(text);
}

function check(condition: boolean, family: Family, message: string): asserts condition {
	if (!condition) throw new Error(`${family.name}: ${message}`);
}

async function pack(family: Family): Promise<void> {
	const tj = await load(family);
	const { model } = tj;
	check(model.type === "BPE" && !model.byte_fallback, family, "expected byte-level BPE without byte fallback");
	check((model.ignore_merges ?? false) === family.ignoreMerges, family, "ignore_merges changed");
	check((tj.normalizer?.type ?? null) === family.normalizer, family, `normalizer ${JSON.stringify(tj.normalizer)}`);

	// Split then ByteLevel without its own regex. MiniMax spells the split `Removed` + `invert`: it keeps the
	// matches and drops the gaps between them, and the o200k pattern's `\s+` and ` ?[^\s\p{L}\p{N}]+` alternates
	// leave no gap, so it splits exactly like `Isolated`.
	const [split, byteLevel, ...rest] = tj.pre_tokenizer.pretokenizers;
	check(tj.pre_tokenizer.type === "Sequence" && rest.length === 0, family, "expected Split + ByteLevel");
	check(split?.type === "Split" && split.pattern?.Regex === family.pattern, family, "split pattern changed");
	check(
		(split.behavior === "Isolated" && !split.invert) || (split.behavior === "Removed" && split.invert === true),
		family,
		`split behavior ${split.behavior} (invert ${split.invert})`,
	);
	check(
		byteLevel?.type === "ByteLevel" && !byteLevel.add_prefix_space && !byteLevel.use_regex,
		family,
		"ByteLevel must not add a prefix space or split again",
	);

	for (const token of tj.added_tokens) {
		check(token.id >= family.vocab, family, `added token ${token.content} (id ${token.id}) inside the base vocab`);
	}

	const byRank: Uint8Array[] = new Array(family.vocab);
	const reachable = new Set<string>();
	for (const key in model.vocab) {
		const rank = model.vocab[key]!;
		check(Number.isInteger(rank) && rank >= 0 && rank < family.vocab, family, `rank ${rank} out of range`);
		check(byRank[rank] === undefined, family, `duplicate rank ${rank}`);
		const bytes = byteLevelBytes(key);
		check(bytes !== undefined, family, `rank ${rank}: '${key}' has a char outside the GPT-2 byte alphabet`);
		byRank[rank] = bytes;
		if ([...key].length === 1) reachable.add(key);
	}
	for (let rank = 0; rank < family.vocab; rank++) check(byRank[rank] !== undefined, family, `missing rank ${rank}`);

	// Rank merging is HF's merge order only when the list never revisits a lower-ranked result, and every
	// entry the whole-piece lookup can return must be one HF can build.
	let previous = -1;
	for (const merge of model.merges) {
		// The byte-level alphabet maps space to Ġ, so a string merge holds exactly one separator.
		const [left, right, ...extra] = typeof merge === "string" ? merge.split(" ") : merge;
		check(left !== undefined && right !== undefined && extra.length === 0, family, `malformed merge ${merge}`);
		const result = model.vocab[left + right];
		check(result !== undefined, family, `merge ${merge} builds no vocab entry`);
		check(result >= previous, family, `merge ${merge} (rank ${result}) runs after rank ${previous}`);
		previous = result;
		reachable.add(left + right);
	}
	check(reachable.size === family.vocab, family, `${family.vocab - reachable.size} vocab entries no merge builds`);

	const size = await writeUtok1(Bun.fileURLToPath(new URL(`../data/${family.name}.bin.zst`, import.meta.url)), byRank);
	console.log(
		`${family.name}: ${family.vocab} tokens, ${model.merges.length} merges, raw ${size.raw} B -> ${size.zst} B zst`,
	);
}

for (const family of FAMILIES) await pack(family);
