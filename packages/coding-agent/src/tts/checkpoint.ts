/**
 * On-disk checkpoints of the local TTS models: `<tiny-models>/tts/<key>/`,
 * filled with the model's pinned files by {@link installPinnedHubFiles} when
 * `omp setup speech` sends the worker a `download` request. Synthesis only
 * loads a checkpoint that is already installed.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getTinyModelsCacheDir, logger } from "@oh-my-pi/pi-utils";
import { modelDownloadsAllowed } from "../downloads/consent";
import { LocalModelMissingError, type MissingLocalModel } from "../downloads/missing-model";
import { installPinnedHubFiles, type PinnedHubFileProgress, pinnedHubFilesReady } from "../downloads/pinned-hub-files";
import type { TtsLocalModelSpec } from "./models";

/** Directory `PhononTts.load` reads a model's checkpoint from. */
export function getTtsModelDir(spec: TtsLocalModelSpec): string {
	return path.join(getTinyModelsCacheDir(), "tts", spec.key);
}

/** Whether `spec`'s pinned checkpoint is installed and verified. */
export function ttsCheckpointReady(spec: TtsLocalModelSpec): Promise<boolean> {
	return pinnedHubFilesReady(getTtsModelDir(spec), spec.files);
}

/** The hint for a text-to-speech model that is not on disk. */
export function missingTtsModel(spec: TtsLocalModelSpec): MissingLocalModel {
	return { id: `tts:${spec.key}`, label: spec.label, command: "omp setup speech" };
}

/**
 * Caches of the Kokoro-82M backend this checkpoint replaced: its
 * transformers.js weights and the `kokoro-js` side runtime.
 */
function obsoleteTtsCaches(): string[] {
	const tinyModels = getTinyModelsCacheDir();
	return [
		path.join(tinyModels, "onnx-community", "Kokoro-82M-v1.0-ONNX"),
		path.join(tinyModels, "onnx-community_Kokoro-82M-v1.0-ONNX"),
		path.join(path.dirname(tinyModels), "tts-runtime"),
	];
}

/**
 * Ensure `spec`'s checkpoint is installed and verified, then drop the
 * obsolete Kokoro caches, and return the model directory.
 *
 * @throws {LocalModelMissingError} when it is not installed and no download was requested.
 * @throws when a download fails or a file does not match its pinned digest.
 */
export async function ensureTtsCheckpoint(
	spec: TtsLocalModelSpec,
	onProgress?: (progress: PinnedHubFileProgress) => void,
): Promise<string> {
	const dir = getTtsModelDir(spec);
	if (!modelDownloadsAllowed() && !(await ttsCheckpointReady(spec))) {
		throw new LocalModelMissingError(missingTtsModel(spec));
	}
	await installPinnedHubFiles(dir, spec.files, { onProgress });
	for (const obsolete of obsoleteTtsCaches()) {
		await fs.rm(obsolete, { recursive: true, force: true }).catch((error: unknown) => {
			logger.debug("tts: could not remove obsolete cache", { path: obsolete, error: String(error) });
		});
	}
	return dir;
}
