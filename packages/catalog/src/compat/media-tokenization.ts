/**
 * Billed input tokens per second of audio and video, from the `media-tokenization`
 * rules in the compat cascade. Used by `Tokenizer` to price non-image media
 * blocks in context estimation and compaction triggers.
 */
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { classifyModel } from "../identity";
import { resolveCascade } from "./cascade";
import type { ImageTokenizationTarget } from "./image-tokenization";
import type { ModelIdentity } from "./types";

/** Per-second token pricing for audio and video inputs. */
export interface MediaTokenization {
	audioTokensPerSec: number;
	videoTokensPerSec: number;
	videoAudioTokensPerSec: number;
}

/**
 * Default per-second rates when a model declares no `media-tokenization` rule
 * (aligned with Gemini's documented 32 audio tok/s and ~263 video tok/s at 1 fps).
 */
export const DEFAULT_MEDIA_TOKENIZATION: MediaTokenization = {
	audioTokensPerSec: 32,
	videoTokensPerSec: 263,
	videoAudioTokensPerSec: 32,
};

const UNCLASSIFIED: Pick<ModelIdentity, "class"> = { class: "unknown" };

function nonNegativeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Resolve the reader's `media-tokenization` rule, falling back to {@link DEFAULT_MEDIA_TOKENIZATION}. */
export function resolveMediaTokenization(target: ImageTokenizationTarget): MediaTokenization {
	const provider = target.provider ?? "";
	const model = target.id ?? "";
	const identity: Pick<ModelIdentity, "class" | "family" | "revision"> =
		target.identity ?? (model ? classifyModel(provider, model, { lenient: true }) : UNCLASSIFIED);
	const raw = resolveCascade({
		provider,
		api: target.api ?? "",
		class: identity.class,
		model,
		reasoning: false,
		...(identity.family !== undefined && { family: identity.family }),
		...(identity.revision !== undefined && { revision: identity.revision }),
	}).catalog.mediaTokenization;
	if (!isRecord(raw)) return DEFAULT_MEDIA_TOKENIZATION;
	return {
		audioTokensPerSec: nonNegativeNumber(raw.audioTokensPerSec) ?? DEFAULT_MEDIA_TOKENIZATION.audioTokensPerSec,
		videoTokensPerSec: nonNegativeNumber(raw.videoTokensPerSec) ?? DEFAULT_MEDIA_TOKENIZATION.videoTokensPerSec,
		videoAudioTokensPerSec:
			nonNegativeNumber(raw.videoAudioTokensPerSec) ?? DEFAULT_MEDIA_TOKENIZATION.videoAudioTokensPerSec,
	};
}
