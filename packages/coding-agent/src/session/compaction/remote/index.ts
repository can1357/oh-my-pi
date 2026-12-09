/**
 * Provider-native & custom-endpoint server compaction driver (`remote`).
 *
 * Requires the active model's warm prompt-cache prefix (`requiresWarmPrefix: true`)
 * so idle compaction runs before cache expiry on the idle timer.
 */

import { canUseRemoteCompaction, resolveMethodSettings } from "../registry";
import type { CompactionDriver } from "../types";
import { isAnthropicRemoteCompactionModel } from "./anthropic";
import { hasConfiguredRemoteEndpoint } from "./endpoint";
import { isOpenAiRemoteCompactionModel } from "./openai";

export * from "./anthropic";
export * from "./endpoint";
export * from "./openai";

/** Active remote compaction backend route for `model` and `settings`. */
export type RemoteCompactionProviderKind = "endpoint" | "anthropic" | "openai" | "other" | "none";

/** Identify which server-compaction backend handles `model` under `settings`. */
export function resolveRemoteCompactionProvider(
	model: Parameters<typeof canUseRemoteCompaction>[0],
	settings: Parameters<typeof resolveMethodSettings>[0],
): RemoteCompactionProviderKind {
	const engine = resolveMethodSettings(settings, "remote");
	if (hasConfiguredRemoteEndpoint(engine)) return "endpoint";
	if (isAnthropicRemoteCompactionModel(model, engine)) return "anthropic";
	if (isOpenAiRemoteCompactionModel(model, engine)) return "openai";
	return canUseRemoteCompaction(model, engine) ? "other" : "none";
}

/** Unified {@link CompactionDriver} descriptor for server-native compaction (`remote`). */
export const remoteCompactionDriver: CompactionDriver = {
	method: "remote",
	requiresWarmPrefix: true,
	canRun: ({ model, settings }) => canUseRemoteCompaction(model, resolveMethodSettings(settings, "remote")),
};
