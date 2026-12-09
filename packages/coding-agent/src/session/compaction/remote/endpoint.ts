/** Custom OpenAI-compatible remote compaction endpoint helpers (`compaction.remoteEndpoint`). */

import type { CompactionSettings as EngineCompactionSettings } from "@oh-my-pi/pi-agent-core/compaction";

/** Whether an explicit custom remote compaction endpoint is configured. */
export function hasConfiguredRemoteEndpoint(settings: EngineCompactionSettings): boolean {
	return typeof settings.remoteEndpoint === "string" && settings.remoteEndpoint.trim().length > 0;
}
