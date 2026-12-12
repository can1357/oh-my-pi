import type { IdleCompactionInfo } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { SymbolSet } from "@oh-my-pi/pi-tui/theme/contract";
import {
	compactionLabel,
	compactionSummaryLabel,
	formatIdleCompactionLabel,
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	isIdleCompactionMarkerInfo,
} from "./labels";
import { SHAKE_DELTA_TYPE } from "./types";

type Symbols = Pick<SymbolSet, "symbol">;

/** A recorded marker is display data; recompute its text under the reader's symbol preset. */
export function compactionMarkerLabel(details: unknown, symbols?: Symbols): string {
	return isIdleCompactionMarkerInfo(details)
		? formatIdleCompactionLabel(details, symbols)
		: compactionLabel(undefined, "done", symbols);
}

interface LabelEntry {
	readonly type: string;
	readonly customType?: unknown;
	readonly details?: unknown;
	readonly data?: unknown;
	readonly method?: unknown;
	readonly idle?: IdleCompactionInfo;
}

/** A recorded reduction is visible in the tree; deltas written before markers existed remain bookkeeping. */
export function shakeDeltaMarker(entry: LabelEntry) {
	if (entry.type !== "custom" || entry.customType !== SHAKE_DELTA_TYPE) return undefined;
	const data = entry.data;
	return data && typeof data === "object" && "marker" in data && isIdleCompactionMarkerInfo(data.marker)
		? data.marker
		: undefined;
}

/** Heading for a stored compaction or handoff. Old shake deltas without a marker remain bookkeeping. */
export function compactionEntryLabel(entry: LabelEntry, symbols?: Symbols): string | undefined {
	if (entry.type === "compaction") return compactionSummaryLabel(entry, symbols);
	if (entry.type === "custom_message") {
		if (entry.customType === "handoff") return compactionLabel("handoff", "done", symbols);
		if (entry.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE)
			return compactionMarkerLabel(entry.details, symbols);
	}
	const marker = shakeDeltaMarker(entry);
	return marker ? formatIdleCompactionLabel(marker, symbols) : undefined;
}
