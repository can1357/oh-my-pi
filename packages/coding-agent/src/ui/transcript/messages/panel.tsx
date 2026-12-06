/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Transcript containers: the transcript's block list, the tool-activity
 * group (hidden with tool activity) and the streaming panel overlays render
 * their body in (sections, then a muted footer line).
 *
 * Terminal looks: `src/ui/styles/messages/panel.ts`.
 */
import { type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import type { TspChatPart } from "@oh-my-pi/pi-wire";

/** The transcript's block list: blocks in order, set off by blank rows in the terminal. */
export function TranscriptBlocks(props: { children: JSXNode }): JSXNode {
	return <col role="omp.transcript">{props.children}</col>;
}

/** Tool activity: shown and hidden with the transcript's tool-activity toggle. `chatPart` as the block's own. */
export function ToolActivity(props: {
	visible: Reactive<boolean>;
	chatPart?: TspChatPart;
	children: JSXNode;
}): JSXNode {
	return (
		<col
			role="omp.activity"
			{...(props.chatPart ? { chatPart: props.chatPart } : {})}
			hidden={() => (read(props.visible) ? undefined : true)}
		>
			{props.children}
		</col>
	);
}
