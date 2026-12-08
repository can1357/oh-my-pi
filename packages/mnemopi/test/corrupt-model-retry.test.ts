import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getFastembedCacheDir, TempDir } from "@oh-my-pi/pi-utils";
import { defaultLocalModelInitializer, type LocalEmbeddingModel } from "../src/core/embeddings";
import * as runtime from "../src/core/fastembed-runtime";

const fakeModel = { embed: async function* () {} } satisfies LocalEmbeddingModel;

test.each(["recovered", "default", "still-corrupt"] as const)(
	"retries corrupt model initialization at most once: %s",
	async mode => {
		await using root = await TempDir.create();
		const defaultRoot = mode === "default";
		const cacheDir = defaultRoot ? getFastembedCacheDir() : root.path();
		const modelDir = path.join(
			cacheDir,
			defaultRoot ? `missing-${path.basename(root.path())}` : "Qdrant_bge-small-en-v1.5-onnx-Q",
		);
		const file = path.join(modelDir, "model_optimized.onnx");
		if (!defaultRoot) await Bun.write(file, "garbage");
		const calls: (string | undefined)[] = [];
		const spy = spyOn(runtime, "loadFastembed").mockResolvedValue({
			FlagEmbedding: {
				async init(options: { cacheDir?: string }) {
					calls.push(options.cacheDir);
					if (calls.length === 1 || mode === "still-corrupt")
						throw new Error(`Load model from ${file} failed:Protobuf parsing failed.`);
					return fakeModel;
				},
			},
		} as never);
		try {
			const result = defaultLocalModelInitializer({
				model: "fast-bge-small-en-v1.5" as never,
				cacheDir: defaultRoot ? undefined : cacheDir,
			});
			if (mode === "still-corrupt") await expect(result).rejects.toThrow(/Protobuf parsing failed/);
			else expect(await result).toBe(fakeModel);
			expect(calls).toEqual([cacheDir, cacheDir]);
			if (!defaultRoot)
				expect(await fs.readdir(modelDir)).toEqual([expect.stringMatching(/^model_optimized\.onnx\.corrupt-/)]);
		} finally {
			spy.mockRestore();
		}
	},
);
