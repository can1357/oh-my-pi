/** Anthropic and Bedrock provider-native server compaction eligibility helpers. */

import {
	type CompactionSettings as EngineCompactionSettings,
	shouldUseProviderNativeCompaction,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";

/** Whether `model` uses Anthropic Messages / Bedrock server compaction beta. */
export function isAnthropicRemoteCompactionModel(
	model: Model | null | undefined,
	settings: EngineCompactionSettings,
): boolean {
	if (!model) return false;
	return (
		(model.api === "anthropic-messages" || model.api === "bedrock-converse-stream") &&
		shouldUseProviderNativeCompaction(model, settings)
	);
}
