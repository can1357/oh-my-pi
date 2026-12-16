import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type SttModelSpec, sttModelCacheDir } from "./models";

/**
 * Whether a model is fully present in the local cache. For transformers.js Whisper tiers a complete download
 * leaves `config.json` plus matching `encoder*.onnx` and `decoder*.onnx` shards under `onnx/` (a partial fetch with
 * only one shard, or a bare `config.json`, reads as not-cached); for sherpa-onnx tiers every model file
 * (encoder/decoder/joiner + tokens, plus any external-data weights) must be present (`.part` sidecars from an
 * interrupted fetch are ignored).
 *
 * Shared by the client's preflight and the speech worker, which must answer the same way: a model the client
 * saw as cached is one the worker's `warm` request loads without fetching.
 */
export async function sttModelFilesCached(spec: SttModelSpec): Promise<boolean> {
	const repoDir = sttModelCacheDir(spec);
	if (spec.engine === "sherpa") {
		try {
			const root = new Set(await fs.readdir(repoDir));
			for (const role in spec.files) {
				if (!root.has(spec.files[role as keyof typeof spec.files])) return false;
			}
			return spec.externalData.every(file => root.has(file));
		} catch {
			return false;
		}
	}
	try {
		const root = await fs.readdir(repoDir);
		if (!root.includes("config.json")) return false;
		// Whisper tiers are encoder-decoder: a complete download leaves both an
		// `encoder*.onnx` and a `decoder*.onnx` (the dtype suffix varies). Require
		// both rather than any single `.onnx`, so an interrupted fetch that landed
		// only one shard reads as not-cached and the caller takes the foreground
		// download path with progress instead of silently fetching mid-recording.
		const onnxFiles = await fs.readdir(path.join(repoDir, "onnx")).catch(() => [] as string[]);
		const hasEncoder = onnxFiles.some(file => file.startsWith("encoder") && file.endsWith(".onnx"));
		const hasDecoder = onnxFiles.some(file => file.startsWith("decoder") && file.endsWith(".onnx"));
		return hasEncoder && hasDecoder;
	} catch {
		return false;
	}
}
