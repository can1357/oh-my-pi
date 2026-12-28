/** OpenAI Responses / Codex provider-native server compaction helpers. */

import {
	type CompactionSettings as EngineCompactionSettings,
	shouldUseProviderNativeCompaction,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";

/** Whether `model` uses OpenAI Responses / Codex server compaction. */
export function isOpenAiRemoteCompactionModel(
	model: Model | null | undefined,
	settings: EngineCompactionSettings,
): boolean {
	if (!model) return false;
	return (
		(model.api === "openai-responses" ||
			model.api === "openai-codex-responses" ||
			model.api === "azure-openai-responses") &&
		shouldUseProviderNativeCompaction(model, settings)
	);
}
