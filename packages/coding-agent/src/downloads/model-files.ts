/**
 * Offline checks for complete local models. Every downloader writes a file
 * under a temporary name and renames it when finished, so a model is complete
 * exactly when all of its files exist.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import type { TinyModelDtype } from "../tiny/dtype";

/**
 * Identity of a model cache directory in daemon unit keys. Every profile shares the daemon, but a
 * worker reads and downloads only in the cache of the profile that started it.
 */
export function modelCacheKey(cacheDir: string): string {
	return Bun.hash.crc32(path.resolve(cacheDir)).toString(16).padStart(8, "0");
}

/** Whether every one of `files` exists under `dir` and is not empty. */
export async function modelFilesPresent(dir: string, files: readonly string[]): Promise<boolean> {
	const present = await Promise.all(
		files.map(file =>
			fs.stat(path.join(dir, file)).then(
				stats => stats.size > 0,
				() => false,
			),
		),
	);
	return present.every(Boolean);
}

/** The JSON object in `file`; undefined when the file is missing or holds anything else. */
async function readJsonObject(file: string): Promise<Record<string, unknown> | undefined> {
	try {
		const value: unknown = await Bun.file(file).json();
		return isRecord(value) ? value : undefined;
	} catch (error) {
		if (isEnoent(error) || error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** ONNX file suffix transformers.js uses for each precision; {@link autoDtype} resolves `auto`. */
const DTYPE_SUFFIX: Record<Exclude<TinyModelDtype, "auto">, string> = {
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

/**
 * Files inference needs besides `config.json` and the weights. That includes files transformers.js
 * loads without when they are missing: `generation_config.json` holds a model's stop tokens and
 * Whisper's language and task tokens.
 */
export interface TransformersModelLayout {
	files: readonly string[];
	/** ONNX graphs under `onnx/`, without the precision suffix. */
	graphs: readonly string[];
}

/** Layout of a decoder-only text generation model. */
export const TEXT_GENERATION_LAYOUT: TransformersModelLayout = {
	files: ["generation_config.json", "tokenizer.json", "tokenizer_config.json"],
	graphs: ["model"],
};

/** Layout of a Whisper speech recognition model. */
export const WHISPER_LAYOUT: TransformersModelLayout = {
	files: ["generation_config.json", "preprocessor_config.json", "tokenizer.json", "tokenizer_config.json"],
	graphs: ["encoder_model", "decoder_model_merged"],
};

/**
 * The precision transformers.js loads `graph` at for `auto`: the one `config.json` names, else
 * fp32 on every device its Node runtime accepts (it refuses `wasm`, so workers fall back to CPU).
 */
function autoDtype(config: Record<string, unknown>, graph: string): keyof typeof DTYPE_SUFFIX {
	const settings = config["transformers.js_config"];
	const dtype = isRecord(settings) ? settings.dtype : undefined;
	const named = isRecord(dtype) ? dtype[graph] : dtype;
	return typeof named === "string" && Object.hasOwn(DTYPE_SUFFIX, named)
		? (named as keyof typeof DTYPE_SUFFIX)
		: "fp32";
}

/** How many `<graphFile>_data*` weight files `config.json` declares for one graph. */
function externalDataFiles(config: Record<string, unknown>, graph: string, graphFile: string): number {
	const settings = config["transformers.js_config"];
	const format = isRecord(settings) ? settings.use_external_data_format : undefined;
	return Number((isRecord(format) ? (format[graphFile] ?? format[graph]) : format) ?? 0);
}

/**
 * Whether transformers.js can load the model cached in `repoDir` at `dtype`
 * without a download.
 */
export async function transformersModelPresent(
	repoDir: string,
	layout: TransformersModelLayout,
	dtype: TinyModelDtype,
): Promise<boolean> {
	const config = await readJsonObject(path.join(repoDir, "config.json"));
	if (!config) return false;
	const files = [...layout.files];
	for (const graph of layout.graphs) {
		const graphFile = `${graph}${DTYPE_SUFFIX[dtype === "auto" ? autoDtype(config, graph) : dtype]}.onnx`;
		files.push(`onnx/${graphFile}`);
		const count = externalDataFiles(config, graph, graphFile);
		for (let i = 0; i < count; i++) files.push(`onnx/${graphFile}_data${i === 0 ? "" : `_${i}`}`);
	}
	return modelFilesPresent(repoDir, files);
}

/** Whether the MLX worker finished downloading the model in `modelDir` (its marker lists the files). */
export async function mlxModelPresent(modelDir: string): Promise<boolean> {
	const files = (await readJsonObject(path.join(modelDir, ".omp-complete.json")))?.files;
	return (
		Array.isArray(files) &&
		files.every(file => typeof file === "string") &&
		files.length > 0 &&
		(await modelFilesPresent(modelDir, files))
	);
}
