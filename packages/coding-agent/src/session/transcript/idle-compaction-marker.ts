import type { IdleCompactionInfo } from "@oh-my-pi/pi-agent-core/compaction/idle";
import type { CompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction/messages";
import {
	formatIdleCompactionLabel,
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	type IdleCompactionMarkerInfo,
} from "../compaction/labels";
import { createCustomMessage } from "../messages";

/** Older sessions wrote a second, display-only record after the summary. Never fold a standalone shake. */
export function pairedIdleCompaction(
	summary: Pick<CompactionSummaryMessage, "method" | "tokensBefore" | "tokensAfter" | "idle">,
	marker: IdleCompactionMarkerInfo,
): IdleCompactionInfo | undefined {
	if (
		summary.idle ||
		marker.trigger === "shake" ||
		(summary.method ?? "soft") !== marker.method ||
		summary.tokensBefore !== marker.tokensBefore ||
		summary.tokensAfter !== marker.tokensAfter
	) {
		return undefined;
	}
	return { trigger: marker.trigger, fallbackFrom: marker.fallbackFrom };
}

/** Display-only divider for a reduction that didn't write an expandable summary. */
export function createCompactionMarker(info: IdleCompactionMarkerInfo, timestamp: string) {
	return createCustomMessage(
		IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
		formatIdleCompactionLabel(info),
		true,
		info,
		timestamp,
		"agent",
		true,
	);
}
