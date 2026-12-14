import { expect, spyOn, test } from "bun:test";
import { defaultLocalModelInitializer } from "../src/core/embeddings";
import * as runtime from "../src/core/fastembed-runtime";

const WINDOW = 512;

/**
 * Stand-in for fastembed 3.0.0's FlagEmbedding: the tokenizer pads every text to the full window
 * until padding is disabled, and one forward pass needs equal-length rows (its tensor is sized
 * from the first row). Records the sequence length of every pass.
 */
function fastembedEncoder() {
	const passes: number[][] = [];
	let padded = true;
	return {
		passes,
		tokenizer: {
			disablePadding() {
				padded = false;
			},
		},
		async *embed(texts: string[]) {
			const lengths = texts.map(text => (padded ? WINDOW : text.split(" ").length));
			if (lengths.some(length => length !== lengths[0])) throw new Error("tensor size mismatch");
			passes.push(lengths);
			yield texts.map(text => [text.length]);
		},
	};
}

test("local embeddings run each text at its own token length, not the padded window (#22355)", async () => {
	const encoder = fastembedEncoder();
	const loadSpy = spyOn(runtime, "loadFastembed").mockResolvedValue({
		FlagEmbedding: { init: async () => encoder },
	} as never);
	try {
		const model = await defaultLocalModelInitializer({ model: "fast-bge-small-en-v1.5" as never, cacheDir: "/x" });
		const texts = ["query: short recall", "a longer stored memory with several more tokens", "one"];
		const rows: number[][] = [];
		for await (const batch of model.embed(texts)) rows.push(...batch);

		expect(rows).toEqual(texts.map(text => [text.length]));
		expect(encoder.passes).toEqual([[3], [8], [1]]);
	} finally {
		loadSpy.mockRestore();
	}
});
