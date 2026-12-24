/**
 * The local models the setup wizard offers, one per feature that can run on
 * this computer, and their explicit download. A feature with a model role gets
 * the first local model that role uses, else the default one.
 */
import { isFastembedModelCached } from "@oh-my-pi/pi-mnemopi/core/fastembed-model-cache";
import { formatBytes, getFastembedCacheDir, logger } from "@oh-my-pi/pi-utils";
import { localCandidateIds } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { withDownload } from "../downloads/activity";
import { configuredEmbeddingModel } from "../mnemopi/config";
import { mnemopiEmbedClient } from "../mnemopi/embed-client";
import { fastembedModelId, findLocalEmbeddingModel } from "../mnemopi/embedding-models";
import { ensureSmolLmWeights, SMOLLM_LABEL, SMOLLM_TOTAL_BYTES, smolLmWeightsReady } from "../predict/smollm-weights";
import { downloadSttModel, isSttModelCached } from "../stt/downloader";
import { resolveSttModelSpec } from "../stt/models";
import {
	DEFAULT_TINY_TITLE_LOCAL_MODEL_KEY,
	getTinyLocalModelSpec,
	isTinyLocalModelKey,
	type TinyLocalModelKey,
} from "../tiny/models";
import { collectOnlineTinyCandidates, TITLE_MODEL_ROLES } from "../tiny/online-candidates";
import { tinyTitleClient, tinyWorkerUsesMlx } from "../tiny/title-client";
import { downloadTtsModel, isTtsModelCached } from "../tts/downloader";
import { TTS_LOCAL_MODELS } from "../tts/models";
import type { LocalModelOffer } from "../ui/setup/types";
import type { ModelBrowserRegistry } from "./view-model/overlays/model-browser";

export interface SetupLocalModel {
	offer: Omit<LocalModelOffer, "downloaded">;
	isDownloaded(): Promise<boolean>;
	/** Fetch the model; the download HUD shows progress and failure. */
	download(): Promise<unknown>;
}

/** The first local model that writes session titles or that the `tiny` role names. */
function configuredTinyModel(settings: Settings, registry: ModelBrowserRegistry): TinyLocalModelKey | undefined {
	// Titles also follow the `default` and per-model fallback chains, which the role's own chain leaves out.
	const titleModels = collectOnlineTinyCandidates(
		TITLE_MODEL_ROLES,
		settings,
		roleCandidatePool("tiny", settings, registry),
	).flatMap(({ model }) => (model.provider === "local" ? [model.id] : []));
	return [...titleModels, ...localCandidateIds("tiny", settings, registry)].find(isTinyLocalModelKey);
}

export function setupLocalModels(settings: Settings, registry: ModelBrowserRegistry): SetupLocalModel[] {
	const tts = TTS_LOCAL_MODELS[0];
	const stt = resolveSttModelSpec(localCandidateIds("dictation", settings, registry)[0]);
	const tinyKey = configuredTinyModel(settings, registry) ?? DEFAULT_TINY_TITLE_LOCAL_MODEL_KEY;
	const tiny = getTinyLocalModelSpec(tinyKey)!;
	const models: SetupLocalModel[] = [];
	// The ONNX backend refuses to download a model it cannot run.
	if (!tiny.onnxUnsupportedReason || tinyWorkerUsesMlx()) {
		models.push({
			offer: { id: "tiny", label: tiny.label, size: tiny.sizeHint, purpose: "session titles, small tasks" },
			isDownloaded: () => tinyTitleClient.isDownloaded(tinyKey),
			download: () => tinyTitleClient.downloadModel(tinyKey),
		});
	}
	models.push(
		{
			offer: {
				id: "smollm",
				label: SMOLLM_LABEL,
				size: formatBytes(SMOLLM_TOTAL_BYTES),
				purpose: "word completion",
			},
			isDownloaded: () => smolLmWeightsReady(),
			download: () =>
				withDownload(
					SMOLLM_LABEL,
					tracker =>
						ensureSmolLmWeights({ onProgress: (loaded, file) => tracker.update({ loaded, detail: file }) }),
					{ loaded: 0, total: SMOLLM_TOTAL_BYTES },
				),
		},
		{
			offer: {
				id: "tts",
				label: tts.label,
				size: formatBytes(tts.files.reduce((sum, file) => sum + file.size, 0)),
				purpose: "spoken replies",
			},
			isDownloaded: () => isTtsModelCached(tts.key),
			download: () => downloadTtsModel(tts.key),
		},
		{
			offer: { id: "stt", label: stt.label, size: stt.sizeHint, purpose: "dictation" },
			isDownloaded: () => isSttModelCached(stt.key),
			download: () => downloadSttModel(stt.key),
		},
	);
	const embedding = findLocalEmbeddingModel(configuredEmbeddingModel(settings));
	if (embedding) {
		const id = fastembedModelId(embedding);
		models.push({
			offer: { id: "embedding", label: embedding.key, size: formatBytes(embedding.bytes), purpose: "memory search" },
			isDownloaded: () => isFastembedModelCached(id, getFastembedCacheDir()),
			download: () => mnemopiEmbedClient.download(id),
		});
	}
	return models;
}

/** What the wizard offers, with each model's state on disk. */
export function listSetupLocalModels(models: readonly SetupLocalModel[]): Promise<LocalModelOffer[]> {
	return Promise.all(models.map(async model => ({ ...model.offer, downloaded: await model.isDownloaded() })));
}

/** Download the picked models, one after another. */
export async function downloadSetupLocalModels(
	models: readonly SetupLocalModel[],
	ids: readonly string[],
): Promise<void> {
	for (const model of models) {
		if (!ids.includes(model.offer.id)) continue;
		try {
			await model.download();
		} catch (error) {
			// The download HUD shows the failure; the other picked models still download.
			logger.warn("Local model download failed", { model: model.offer.label, error: String(error) });
		}
	}
}
