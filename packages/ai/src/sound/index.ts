import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { assertProviderEnabled } from "../registry/oauth";
import { createCodexSoundClient } from "./openai-codex-sound";
import type { SoundClient, SoundOptions } from "./types";

export * from "./openai-codex-sound";
export * from "./types";

/** Client for the sound generation service selected by the catalog model's `api`. */
export function createSoundClient(model: Model<Api>, options: SoundOptions): SoundClient {
	assertProviderEnabled(model.provider);
	if (model.api === "openai-codex-sound") return createCodexSoundClient(model, options);
	throw new AIError.ConfigurationError(`Unsupported sound API: ${model.api}`);
}
