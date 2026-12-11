/**
 * Billed input tokens per second of audio and video, from the `media-tokenization`
 * rules in the compat cascade. Used by `Tokenizer` to price non-image media
 * blocks in context estimation and compaction triggers.
 */
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { resolveCascade } from "./cascade";
import { type ImageTokenizationTarget, toResolveTarget } from "./image-tokenization";

/** Per-second token pricing for audio and video inputs. A video's soundtrack is billed at the audio rate. */
export interface MediaTokenization {
	audioTokensPerSec: number;
	/** The picture alone. */
	videoTokensPerSec: number;
}

/**
 * Default per-second rates when a model declares no `media-tokenization` rule
 * (aligned with Gemini's documented 32 audio tok/s and ~263 video tok/s at 1 fps).
 */
export const DEFAULT_MEDIA_TOKENIZATION: MediaTokenization = {
	audioTokensPerSec: 32,
	videoTokensPerSec: 263,
};

function nonNegativeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Resolve the reader's `media-tokenization` rule, falling back to {@link DEFAULT_MEDIA_TOKENIZATION}. */
export function resolveMediaTokenization(target: ImageTokenizationTarget): MediaTokenization {
	const raw = resolveCascade(toResolveTarget(target)).catalog.mediaTokenization;
	if (!isRecord(raw)) return DEFAULT_MEDIA_TOKENIZATION;
	return {
		audioTokensPerSec: nonNegativeNumber(raw.audioTokensPerSec) ?? DEFAULT_MEDIA_TOKENIZATION.audioTokensPerSec,
		videoTokensPerSec: nonNegativeNumber(raw.videoTokensPerSec) ?? DEFAULT_MEDIA_TOKENIZATION.videoTokensPerSec,
	};
}
