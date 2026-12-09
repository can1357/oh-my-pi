/**
 * Unified compaction interface, driver registry, and public entrypoint.
 *
 * Every compaction method (`remote`, `snapcompact`, `handoff`, `soft`,
 * `spotlight`, `shake`, `smolscan`) lives in its own module under
 * `./compaction/` and declares whether it requires the active model's warm
 * prompt-cache prefix (`requiresWarmPrefix`).
 *
 * Idle compaction uses that distinction:
 * - Warm-prefix methods (`remote`, `handoff`, `soft`) run on the idle timer
 *   just before prompt-cache expiry.
 * - Prefix-free methods (`spotlight`, `shake`, `smolscan`, `snapcompact`)
 *   defer to cold resumption when the user returns with a cold cache and a
 *   followup query.
 */

export * from "./compaction/handoff";
export * from "./compaction/idle-gate";
export * from "./compaction/registry";
export * from "./compaction/remote";
export * from "./compaction/shake";
export * from "./compaction/smolscan";
export * from "./compaction/snapcompact";
export * from "./compaction/soft";
export * from "./compaction/spotlight";
export * from "./compaction/types";

import { handoffCompactionDriver } from "./compaction/handoff";
import { remoteCompactionDriver } from "./compaction/remote";
import { shakeCompactionDriver } from "./compaction/shake";
import { smolscanCompactionDriver } from "./compaction/smolscan";
import { snapcompactCompactionDriver } from "./compaction/snapcompact";
import { softCompactionDriver } from "./compaction/soft";
import { spotlightCompactionDriver } from "./compaction/spotlight";
import type { CompactionDriver, CompactionMethod } from "./compaction/types";

/** Unified registry mapping every {@link CompactionMethod} to its {@link CompactionDriver}. */
export const COMPACTION_DRIVERS: Readonly<Record<CompactionMethod, CompactionDriver>> = {
	remote: remoteCompactionDriver,
	snapcompact: snapcompactCompactionDriver,
	handoff: handoffCompactionDriver,
	soft: softCompactionDriver,
	spotlight: spotlightCompactionDriver,
	shake: shakeCompactionDriver,
	smolscan: smolscanCompactionDriver,
};

/** Resolve the {@link CompactionDriver} for `method`. */
export function getCompactionDriver(method: CompactionMethod): CompactionDriver {
	return COMPACTION_DRIVERS[method];
}
