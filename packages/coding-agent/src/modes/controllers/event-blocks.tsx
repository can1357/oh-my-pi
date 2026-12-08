/** @jsxImportSource @oh-my-pi/pi-tui */
/** Transcript blocks the event controller mounts for session events (recap). */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { Recap } from "../../ui/transcript/messages/notices";

/** The idle recap line. */
export function recapBlock(recap: string): JSXNode {
	return <Recap recap={recap} />;
}
