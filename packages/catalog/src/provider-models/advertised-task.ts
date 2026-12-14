import { isRecord } from "../utils";

/** Lowercased modality names collected from every shape an OpenAI-compatible row may use. */
export function collectModalities(values: readonly unknown[]): Set<string> {
	const modalities = new Set<string>();
	for (const value of values) {
		if (!Array.isArray(value)) continue;
		for (const entry of value) {
			if (typeof entry === "string") modalities.add(entry.toLowerCase());
		}
	}
	return modalities;
}

/** Non-chat kinds a `/models` row can name by its sole output modality. */
export type AdvertisedOutputKind = "embedding" | "image" | "tts" | "stt";

/**
 * The non-chat kind an OpenAI-compatible `/models` row names by its sole
 * output modality: `embeddings`, `image`, and OpenRouter's `speech` and
 * `transcription`. Outputs come from the row's arrays or OpenRouter's
 * `architecture.modality` summary (`text->speech`).
 *
 * Anything else stays chat. Rows that also emit `text` are ordinary
 * (multimodal) chat models, and an `audio` or `video` output alone cannot
 * distinguish a TTS SKU from a music generator, or a chat response from a
 * video-job API: Poe lists TTS voices, music generators and `gpt-audio` alike
 * as `text->audio` and serves them all on `/chat/completions`. Text from audio
 * input reads the same for a transcriber and an audio-understanding chat model.
 * OpenRouter's `decisions` output is left alone too: it names a task but not
 * the wire (OpenRouter's own `/decisions` takes the System One body, OpenAI's
 * Decisions API another). A row that declares nothing stays chat.
 */
export function advertisedOutputKind(item: Readonly<Record<string, unknown>>): AdvertisedOutputKind | undefined {
	const architecture = isRecord(item.architecture) ? item.architecture : undefined;
	const summary = typeof architecture?.modality === "string" ? architecture.modality.split("->") : [];
	const output = collectModalities([
		item.output,
		item.output_modalities,
		architecture?.output_modalities,
		summary.length === 2 ? summary[1].split("+") : undefined,
	]);
	if (output.size !== 1) return undefined;
	const [modality] = output;
	switch (modality) {
		case "embedding":
		case "embeddings":
			return "embedding";
		case "image":
			return "image";
		case "speech":
			return "tts";
		case "transcription":
			return "stt";
		default:
			return undefined;
	}
}
