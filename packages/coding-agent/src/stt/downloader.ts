import { normalizeTinyModelDtype } from "../tiny/dtype";
import { tinyWorkerEnv } from "../tiny/title-client";
import { sttClient } from "./asr-client";
import type { SttProgressStatus } from "./asr-protocol";
import type { MissingLocalModel } from "../downloads/missing-model";
import { missingSttModel, sttModelPresent } from "./model-files";
import { resolveSttModelSpec } from "./models";

// ── ONNX Whisper model ─────────────────────────────────────────────

/**
 * Real-progress event for a speech-model download, surfaced to UI callers.
 * `percent` is an integer 0–100 aggregated across all model files (encoder +
 * decoder shards), so it advances monotonically toward completion.
 */
export interface SttDownloadProgress {
	status: SttProgressStatus;
	/** Integer 0–100 aggregated across files. */
	percent: number;
	/** Bytes downloaded so far across all files. */
	loaded: number;
	/** Total bytes across all files seen so far. */
	total: number;
	/** The file currently downloading, when known. */
	file?: string;
	repo: string;
	label: string;
}

/**
 * Whether the selected model is fully present in the local cache, at the
 * configured precision and with the voice activity detector its live sessions
 * need. A partial download reads as not cached.
 */
export async function isSttModelCached(key: string): Promise<boolean> {
	return sttModelPresent(resolveSttModelSpec(key), normalizeTinyModelDtype(tinyWorkerEnv().PI_TINY_DTYPE));
}

/** What {@link isSttModelCached} found missing, for the hint. */
export function missingSttFiles(key: string): Promise<MissingLocalModel> {
	return missingSttModel(resolveSttModelSpec(key), normalizeTinyModelDtype(tinyWorkerEnv().PI_TINY_DTYPE));
}

/** Load a cached speech model into the worker. Never downloads; rejects when the load fails. */
export async function loadSttModel(key: string, options?: { signal?: AbortSignal }): Promise<void> {
	const spec = resolveSttModelSpec(key);
	const result = await sttClient.loadModel(spec.key, { signal: options?.signal });
	if (!result.ok)
		throw new Error(`Failed to load speech model ${spec.label}: ${result.error ?? "worker unavailable"}`);
}

/**
 * Download (or warm from cache) the selected local speech model via the speech
 * worker, resolving once the model is fully present and loaded. Streams real
 * Hub progress with an aggregated integer percent. Rejects if the worker cannot
 * obtain the model. Safe to call non-interactively.
 */
export async function downloadSttModel(
	key: string,
	onProgress?: (progress: SttDownloadProgress) => void,
	options?: { signal?: AbortSignal },
): Promise<void> {
	const spec = resolveSttModelSpec(key);
	const files = new Map<string, { loaded: number; total: number }>();
	const result = await sttClient.downloadModel(spec.key, {
		signal: options?.signal,
		onProgress: event => {
			if ((event.status === "progress" || event.status === "progress_total") && event.file) {
				if (typeof event.loaded === "number" && typeof event.total === "number" && event.total > 0) {
					files.set(event.file, { loaded: event.loaded, total: event.total });
				}
			}
			let loaded = 0;
			let total = 0;
			for (const file of files.values()) {
				loaded += file.loaded;
				total += file.total;
			}
			const settled = event.status === "ready" || event.status === "done";
			const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : settled ? 100 : 0;
			onProgress?.({
				status: event.status,
				percent,
				loaded,
				total,
				file: event.file,
				repo: spec.repo,
				label: spec.label,
			});
		},
	});
	if (!result.ok) {
		const detail = result.error ? `: ${result.error}` : ". Check your network connection.";
		throw new Error(`Failed to download speech model (${spec.repo})${detail}`);
	}
	if (!(await isSttModelCached(spec.key))) {
		throw new Error(`Speech model download finished without required files (${spec.repo}).`);
	}
}
