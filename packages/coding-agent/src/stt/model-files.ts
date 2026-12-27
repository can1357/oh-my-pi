/**
 * What a local speech-to-text model needs on disk, shared by the worker (which
 * refuses to load an incomplete one) and the clients that ask before recording.
 */
import * as path from "node:path";
import { getTinyModelsCacheDir } from "@oh-my-pi/pi-utils";
import type { MissingLocalModel } from "../downloads/missing-model";
import { modelFilesPresent, transformersModelPresent, WHISPER_LAYOUT } from "../downloads/model-files";
import type { TinyModelDtype } from "../tiny/dtype";
import { type SttModelSpec, sttModelCacheDir } from "./models";

// Silero VAD (MIT, ~2 MB) splits live audio into utterances for the non-streaming models.
export const SILERO_VAD_REPO = "istupakov/silero-vad-onnx";
export const SILERO_VAD_FILE = "silero_vad.onnx";

/** Whether a model decodes whole utterances and so needs the VAD endpointer for live sessions. */
export function needsEndpointer(spec: SttModelSpec): boolean {
	return !(spec.engine === "sherpa" && spec.mode === "online");
}

/** Whether the files of the speech model itself are on disk. */
function speechModelPresent(spec: SttModelSpec, dtype: TinyModelDtype | undefined): Promise<boolean> {
	const dir = sttModelCacheDir(spec);
	return spec.engine === "sherpa"
		? modelFilesPresent(dir, [...Object.values(spec.files), ...spec.externalData])
		: transformersModelPresent(dir, WHISPER_LAYOUT, dtype ?? spec.dtype);
}

/** Whether every file dictation with `spec` loads is on disk, the voice activity detector included. */
export async function sttModelPresent(spec: SttModelSpec, dtype: TinyModelDtype | undefined): Promise<boolean> {
	if (
		needsEndpointer(spec) &&
		!(await modelFilesPresent(path.join(getTinyModelsCacheDir(), SILERO_VAD_REPO), [SILERO_VAD_FILE]))
	) {
		return false;
	}
	return speechModelPresent(spec, dtype);
}

/**
 * The hint when {@link sttModelPresent} is false. A model downloaded before omp used the voice
 * activity detector lacks only that file, so the hint names the detector instead of the model.
 */
export async function missingSttModel(
	spec: SttModelSpec,
	dtype: TinyModelDtype | undefined,
): Promise<MissingLocalModel> {
	if (await speechModelPresent(spec, dtype)) {
		return { id: "stt:vad", label: "Voice activity detector for dictation", command: "omp setup speech" };
	}
	return { id: `stt:${spec.key}`, label: spec.label, command: "omp setup speech" };
}
