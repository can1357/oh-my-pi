import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { TinyModelDtype } from "../tiny/dtype";
import { type SttModelSpec, sttModelCacheDir, type TransformersSttModelSpec } from "./models";

async function filePresentNonEmpty(file: string): Promise<boolean> {
	const stats = await fs.stat(file).catch(() => undefined);
	return stats !== undefined && stats.isFile() && stats.size > 0;
}

/** Transformers.js dtype suffix for the model's ONNX file names (`auto` follows the device default). */
function transformersDtypeSuffix(dtype: TinyModelDtype, device: string | undefined): string {
	if (dtype === "auto") return device?.trim().toLowerCase() === "wasm" ? "_quantized" : "";
	const suffixes: Record<Exclude<TinyModelDtype, "auto">, string> = {
		fp32: "",
		fp16: "_fp16",
		q8: "_quantized",
		int8: "_int8",
		uint8: "_uint8",
		q4: "_q4",
		bnb4: "_bnb4",
		q4f16: "_q4f16",
		q2: "_q2",
		q2f16: "_q2f16",
		q1: "_q1",
		q1f16: "_q1f16",
	};
	return suffixes[dtype];
}

async function transformersModelFilesPresent(
	spec: TransformersSttModelSpec,
	options: { dtype?: TinyModelDtype; device?: string },
): Promise<boolean> {
	const repoDir = sttModelCacheDir(spec);
	const suffix = transformersDtypeSuffix(options.dtype ?? spec.dtype, options.device);
	const required = [
		"config.json",
		"tokenizer.json",
		"tokenizer_config.json",
		"preprocessor_config.json",
		`onnx/encoder_model${suffix}.onnx`,
		`onnx/decoder_model_merged${suffix}.onnx`,
	];
	for (const file of required) {
		if (!(await filePresentNonEmpty(path.join(repoDir, file)))) return false;
	}
	return true;
}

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
		const files = [...Object.values(spec.files), ...spec.externalData];
		for (const file of files) {
			if (!(await filePresentNonEmpty(path.join(repoDir, file)))) return false;
		}
		return true;
	}
	try {
		if (!(await filePresentNonEmpty(path.join(repoDir, "config.json")))) return false;
		// Whisper tiers are encoder-decoder: a complete download leaves both an
		// `encoder*.onnx` and a `decoder*.onnx` (the dtype suffix varies). Require
		// both rather than any single `.onnx`, so an interrupted fetch that landed
		// only one shard reads as not-cached and the caller takes the foreground
		// download path with progress instead of silently fetching mid-recording.
		const onnxFiles = await fs.readdir(path.join(repoDir, "onnx")).catch(() => [] as string[]);
		const encoders = onnxFiles.filter(file => file.startsWith("encoder") && file.endsWith(".onnx"));
		const decoders = onnxFiles.filter(file => file.startsWith("decoder") && file.endsWith(".onnx"));
		if (encoders.length === 0 || decoders.length === 0) return false;
		// Any non-empty encoder/decoder shard counts: another precision's empty or interrupted file must not reject
		// a complete cache for the selected dtype.
		const hasEncoder = (
			await Promise.all(encoders.map(file => filePresentNonEmpty(path.join(repoDir, "onnx", file))))
		).some(Boolean);
		if (!hasEncoder) return false;
		return (await Promise.all(decoders.map(file => filePresentNonEmpty(path.join(repoDir, "onnx", file))))).some(
			Boolean,
		);
	} catch {
		return false;
	}
}

/**
 * Whether a warm-up would load `spec` without fetching or installing anything: every file the selected
 * engine, device, and dtype needs is on disk and non-empty. Whisper tiers require their tokenizer/processor
 * files and the ONNX shards for the selected dtype and device; sherpa tiers require every model and
 * external-data file.
 */
export async function sttModelWarmFilesPresent(
	spec: SttModelSpec,
	options: { dtype?: TinyModelDtype; device?: string } = {},
): Promise<boolean> {
	if (spec.engine === "sherpa") return sttModelFilesCached(spec);
	return transformersModelFilesPresent(spec, options);
}
