import {
	formatIdleCompactionLabel,
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	type IdleCompactionMarkerInfo,
} from "../compaction/labels";
import { createCustomMessage } from "../messages";

/** Display-only message for both live delivery and transcript replay of a committed compaction. */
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
