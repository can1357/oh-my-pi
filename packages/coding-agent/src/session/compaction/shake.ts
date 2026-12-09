/**
 * Algorithmic progressive trimming compaction driver (`shake`).
 *
 * Purely local, score-free progressive compaction & elision (`planProgressiveShake`
 * in `@oh-my-pi/pi-agent-core/compaction`). Does not read the main model's warm
 * prompt prefix (`requiresWarmPrefix: false`), so idle compaction applies it on
 * cold resumption rather than on an idle timer.
 */

import type { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	planProgressiveShake,
	type ProgressiveShakePlan,
	type SessionEntry,
	type ShakeConfig,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { CompactionDriver } from "./types";

/** Default target token budget when `/compact shake` or cold-resumption shake trims to budget. */
export const DEFAULT_SHAKE_COMPACT_TARGET_TOKENS = 64_000;

/** Unified {@link CompactionDriver} descriptor for progressive algorithmic trimming (`shake`). */
export const shakeCompactionDriver: CompactionDriver = {
	method: "shake",
	requiresWarmPrefix: false,
	canRun: () => true,
};

/** Plan a score-free progressive shake compaction targeting `targetTokens`. */
export function planShakeCompaction(
	entries: SessionEntry[],
	tokenizer: Tokenizer,
	config: ShakeConfig = AGGRESSIVE_SHAKE_CONFIG,
	options: { targetTokens?: number; artifactId?: string; toolResultsOnly?: boolean } = {},
): ProgressiveShakePlan {
	const effectiveConfig: ShakeConfig =
		options.targetTokens !== undefined ? { ...config, targetTokens: options.targetTokens } : config;
	return planProgressiveShake(entries, tokenizer, effectiveConfig, {
		artifactId: options.artifactId,
		toolResultsOnly: options.toolResultsOnly,
	});
}
