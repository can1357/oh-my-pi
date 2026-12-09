/**
 * Soft (local active-model) summarization compaction driver (`soft`).
 *
 * Requires the active model's warm prompt-cache prefix (`requiresWarmPrefix: true`),
 * so idle compaction runs before cache expiry on the idle timer.
 */

import type { CompactionDriver } from "./types";

/** Unified {@link CompactionDriver} descriptor for local LLM summarization (`soft`). */
export const softCompactionDriver: CompactionDriver = {
	method: "soft",
	requiresWarmPrefix: true,
	canRun: () => true,
};
