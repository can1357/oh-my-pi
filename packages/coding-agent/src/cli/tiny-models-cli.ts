import { isFastembedModelCached } from "@oh-my-pi/pi-mnemopi/core/fastembed-model-cache";
import { formatBytes, getFastembedCacheDir } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { mnemopiEmbedClient, shutdownMnemopiEmbedClient } from "../mnemopi/embed-client";
import {
	fastembedModelId,
	findLocalEmbeddingModel,
	LOCAL_EMBEDDING_MODELS,
	type LocalEmbeddingModelSpec,
} from "../mnemopi/embedding-models";
import {
	DEFAULT_TINY_TITLE_LOCAL_MODEL_KEY,
	getTinyLocalModelSpec,
	isTinyLocalModelKey,
	TINY_LOCAL_MODELS,
	type TinyLocalModelKey,
} from "../tiny/models";
import {
	ensureSmolLmWeights,
	getSmolLmModelDir,
	SMOLLM_LABEL,
	SMOLLM_TOTAL_BYTES,
	smolLmWeightsReady,
} from "../predict/smollm-weights";
import { shutdownTinyTitleClient, tinyTitleClient, tinyWorkerUsesMlx } from "../tiny/title-client";

/** CLI key for the word-completion model (`spelling.autocomplete` `smollm`). */
const SMOLLM_KEY = "smollm";

export type TinyModelsAction = "download" | "list";

export interface TinyModelsCommandArgs {
	action: TinyModelsAction;
	model?: string;
	flags: {
		json?: boolean;
	};
}

/** One progress snapshot for the terminal bar. */
interface CliProgress {
	/** Percent 0–100, when known. */
	progress?: number;
	loaded?: number;
	total?: number;
	file?: string;
	ready?: boolean;
}

interface ProgressReporter {
	onProgress(event: CliProgress): void;
	finish(ok: boolean): void;
}

interface DownloadResult {
	model: string;
	ok: boolean;
	error?: string;
}

function writeLine(text = ""): void {
	process.stdout.write(`${text}\n`);
}

const ACTIONABLE_DOWNLOAD_ERROR_LINE = /PI_TINY_|CUDA|cuDNN|cudnn|libcudnn|tiny-title-runtime|onnxruntime-node/i;

function downloadErrorSummary(error: string | undefined): string | undefined {
	const lines =
		error
			?.split(/\r?\n/)
			.map(line => line.trim().replace(/^Error:\s*/, ""))
			.filter(line => line.length > 0) ?? [];
	const first = lines[0];
	if (!first) return undefined;
	const details = lines.slice(1).filter(line => ACTIONABLE_DOWNLOAD_ERROR_LINE.test(line));
	if (details.length === 0) return first;
	return [first, ...details].join("\n");
}

export function resolveModels(model: string | undefined, mlx = tinyWorkerUsesMlx()): TinyLocalModelKey[] {
	if (!model) return [DEFAULT_TINY_TITLE_LOCAL_MODEL_KEY];
	// `all` is a prefetch convenience: skip models the active backend refuses before
	// load, so the bulk download stays green when every *usable* model succeeds.
	if (model === "all")
		return TINY_LOCAL_MODELS.filter(
			spec => mlx || !("onnxUnsupportedReason" in spec) || !spec.onnxUnsupportedReason,
		).map(spec => spec.key);
	if (!isTinyLocalModelKey(model)) {
		const values = [...TINY_LOCAL_MODELS, ...LOCAL_EMBEDDING_MODELS].map(spec => spec.key).join(", ");
		throw new Error(`Unknown local model: ${model}. Expected one of: ${values}, ${SMOLLM_KEY}, all`);
	}
	return [model];
}

async function listModels(json: boolean | undefined): Promise<void> {
	const wordCompletion = {
		key: SMOLLM_KEY,
		label: SMOLLM_LABEL,
		description: "Word completion (spelling.autocomplete smollm)",
		bytes: SMOLLM_TOTAL_BYTES,
		dir: getSmolLmModelDir(),
		ready: await smolLmWeightsReady(),
	};
	const models = await Promise.all(
		TINY_LOCAL_MODELS.map(async spec => ({ ...spec, ready: await tinyTitleClient.isDownloaded(spec.key) })),
	);
	const embeddings = await Promise.all(
		LOCAL_EMBEDDING_MODELS.map(async spec => ({
			...spec,
			ready: await isFastembedModelCached(fastembedModelId(spec), getFastembedCacheDir()),
		})),
	);
	if (json) {
		writeLine(JSON.stringify({ models, wordCompletion, embeddings }));
		return;
	}
	const status = (ready: boolean): string => (ready ? chalk.green("downloaded") : chalk.dim("not downloaded"));
	writeLine(chalk.bold("Tiny local models"));
	for (const model of models) {
		const defaultMark = model.key === DEFAULT_TINY_TITLE_LOCAL_MODEL_KEY ? chalk.cyan(" default") : "";
		writeLine(`${chalk.cyan(model.key)}${defaultMark} ${status(model.ready)}`);
		writeLine(`  ${model.label} — ${model.description}`);
	}
	writeLine(`${chalk.cyan(SMOLLM_KEY)} ${status(wordCompletion.ready)}`);
	writeLine(`  ${SMOLLM_LABEL} — ${wordCompletion.description}, ${formatBytes(SMOLLM_TOTAL_BYTES)}`);
	writeLine(`  ${chalk.dim(wordCompletion.dir)}`);
	writeLine(chalk.bold("Memory search models"));
	for (const model of embeddings) {
		writeLine(`${chalk.cyan(model.key)} ${status(model.ready)}`);
		writeLine(`  Mnemopi embeddings, ${formatBytes(model.bytes)}`);
	}
}

function makeProgressReporter(label: string, json: boolean | undefined): ProgressReporter {
	if (json || !process.stdout.isTTY) {
		return { onProgress: () => undefined, finish: () => undefined };
	}
	let lastWidth = 0;
	let lastProgress = -1;
	const render = (event: CliProgress): void => {
		const progress = event.progress ?? lastProgress;
		if (progress >= 0 && progress < lastProgress + 1 && !event.ready) return;
		if (progress >= 0) lastProgress = progress;
		const ratio = progress >= 0 ? Math.max(0, Math.min(1, progress / 100)) : 0;
		const barWidth = 30;
		const filled = Math.round(ratio * barWidth);
		const bar = `${"█".repeat(filled)}${"░".repeat(barWidth - filled)}`;
		const pct = progress >= 0 ? `${Math.floor(progress).toString().padStart(3, " ")}%` : " --%";
		const bytes = event.loaded && event.total ? ` ${formatBytes(event.loaded)}/${formatBytes(event.total)}` : "";
		const file = event.file ? ` ${event.file.split("/").at(-1) ?? event.file}` : "";
		const statusLabel = event.ready ? "Ready" : "Downloading";
		const line = `${chalk.cyan(statusLabel)} ${label} [${bar}] ${pct}${bytes}${file}`;
		process.stdout.write(`\r${line.padEnd(lastWidth)}`);
		lastWidth = line.length;
	};
	return {
		onProgress: render,
		finish(ok) {
			const suffix = ok ? chalk.green("done") : chalk.red("failed");
			process.stdout.write(`\r${`${label}: ${suffix}`.padEnd(lastWidth)}\n`);
		},
	};
}

async function downloadOne(modelKey: TinyLocalModelKey, json: boolean | undefined): Promise<DownloadResult> {
	const label = getTinyLocalModelSpec(modelKey)?.label ?? modelKey;
	if (!json && !process.stdout.isTTY) writeLine(`Downloading ${label} (${modelKey})...`);
	const progress = makeProgressReporter(label, json);
	const result = await tinyTitleClient.downloadModel(modelKey, {
		onProgress: event => {
			if (event.modelKey !== modelKey) return;
			progress.onProgress({ ...event, ready: event.status === "ready" });
		},
	});
	progress.finish(result.ok);
	const error = downloadErrorSummary(result.error);
	if (!json && !process.stdout.isTTY) {
		writeLine(result.ok ? `Downloaded ${label}.` : `Failed to download ${label}${error ? `: ${error}` : ""}.`);
	} else if (!json && !result.ok && error) {
		writeLine(`${label} failed: ${error}`);
	}
	return result.error ? { model: modelKey, ok: result.ok, error: result.error } : { model: modelKey, ok: result.ok };
}

/** Fetch a Mnemopi embedding model; fastembed reports no byte progress. */
async function downloadEmbeddingModel(
	spec: LocalEmbeddingModelSpec,
	json: boolean | undefined,
): Promise<DownloadResult> {
	if (!json) writeLine(`Downloading ${spec.key} (${formatBytes(spec.bytes)})...`);
	const result = await mnemopiEmbedClient.download(fastembedModelId(spec));
	if (!json) writeLine(result.ok ? `Downloaded ${spec.key}.` : `${spec.key} failed: ${result.error}`);
	return { model: spec.key, ...result };
}

/** Fetch the word-completion model. */
async function downloadSmolLm(json: boolean | undefined): Promise<DownloadResult> {
	if (!json && !process.stdout.isTTY) writeLine(`Downloading ${SMOLLM_LABEL} (${SMOLLM_KEY})...`);
	const progress = makeProgressReporter(SMOLLM_LABEL, json);
	try {
		await ensureSmolLmWeights({
			onProgress: (loaded, file) =>
				progress.onProgress({
					progress: (loaded / SMOLLM_TOTAL_BYTES) * 100,
					loaded,
					total: SMOLLM_TOTAL_BYTES,
					file,
					ready: loaded === SMOLLM_TOTAL_BYTES,
				}),
		});
		progress.finish(true);
		if (!json && !process.stdout.isTTY) writeLine(`Downloaded ${SMOLLM_LABEL} to ${getSmolLmModelDir()}.`);
		return { model: SMOLLM_KEY, ok: true };
	} catch (error) {
		progress.finish(false);
		const message = error instanceof Error ? error.message : String(error);
		if (!json) writeLine(`${SMOLLM_LABEL} failed: ${message}`);
		return { model: SMOLLM_KEY, ok: false, error: message };
	}
}

export async function runTinyModelsCommand(command: TinyModelsCommandArgs): Promise<void> {
	if (command.action === "list") {
		await listModels(command.flags.json);
		return;
	}

	const embedding = command.model === undefined ? undefined : findLocalEmbeddingModel(command.model);
	const wantsSmolLm = command.model === SMOLLM_KEY || command.model === "all";
	const models = command.model === SMOLLM_KEY || embedding ? [] : resolveModels(command.model);
	const results: DownloadResult[] = [];
	try {
		for (const model of models) {
			results.push(await downloadOne(model, command.flags.json));
		}
		if (embedding) results.push(await downloadEmbeddingModel(embedding, command.flags.json));
	} finally {
		await shutdownTinyTitleClient();
		await shutdownMnemopiEmbedClient();
	}
	if (wantsSmolLm) results.push(await downloadSmolLm(command.flags.json));

	if (command.flags.json) {
		writeLine(JSON.stringify({ results }));
	}
	if (results.some(result => !result.ok)) {
		throw new Error("One or more local models failed to download");
	}
}
