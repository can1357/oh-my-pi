/** @jsxImportSource @oh-my-pi/pi-tui */
/** Transcript blocks the event controller mounts for session events (recap, usage row). */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { UsageRow, type UsageRowProps } from "../../ui/overlays/panels/usage-row";
import { Recap } from "../../ui/transcript/messages/notices";

/** The idle recap line. */
export function recapBlock(recap: string): JSXNode {
	return <Recap recap={recap} />;
}

/** A request's usage row (tokens, timing, throughput). */
export function usageRowBlock(props: UsageRowProps): JSXNode {
	return (
		<col>
			<UsageRow {...props} />
		</col>
	);
}
