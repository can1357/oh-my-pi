import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isFastembedModelCached } from "../src/core/fastembed-model-cache";

it("recognizes only complete fastembed@3 models in the Qdrant layout", async () => {
	await using root = await TempDir.create();
	const model = "fast-multilingual-e5-large";
	const repo = "Qdrant_multilingual-e5-large-onnx";
	const files = [
		"model.onnx",
		"model.onnx_data",
		"tokenizer.json",
		"tokenizer_config.json",
		"config.json",
		"special_tokens_map.json",
	];
	const populate = (dir: string) => Promise.all(files.map(name => Bun.write(root.join(dir, name), "x")));
	const cached = (id = model) => isFastembedModelCached(id, root.path());
	await populate(model);
	expect(await cached()).toBe(false);
	await populate(repo);
	expect(await cached()).toBe(true);
	expect(await cached("custom")).toBe(false);
	await fs.rm(root.join(repo, "model.onnx_data"));
	expect(await cached()).toBe(false);
});
