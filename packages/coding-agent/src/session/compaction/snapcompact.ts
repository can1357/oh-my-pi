/**
 * Snapcompact local bitmap-frame compaction driver (`snapcompact`).
 *
 * Renders history onto dense bitmap frames locally with no LLM call over the
 * prompt prefix (`requiresWarmPrefix: false`), so idle compaction defers to
 * cold resumption rather than firing speculatively on an idle timer.
 */

import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { CompactionDriver } from "./types";

/** Unified {@link CompactionDriver} descriptor for bitmap-frame compaction (`snapcompact`). */
export const snapcompactCompactionDriver: CompactionDriver = {
	method: "snapcompact",
	requiresWarmPrefix: false,
	canRun: ({ model, excludeMedia }) => !excludeMedia && model !== undefined && sendsImageInputOnWire(model),
};
