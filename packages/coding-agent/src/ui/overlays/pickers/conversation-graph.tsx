/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A conversation's branches drawn in Tern as `/resume`'s fork graph ({@link SessionGraph}): one row per split
 * and branch end of {@link conversationRows}, the current branch filled. `/tree` and `/rewind` show it as soon as
 * they open; every row is a point to go to (a click picks it, a double click goes there). Needs `el` and
 * program stylesheets: see {@link conversationGraphShown}.
 */
import { type JSXNode, nativeFeature, nativeSupports } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { ConversationRow } from "../../../modes/view-model/overlays/conversation-rows";
import { SessionGraph, type SessionGraphRow } from "./session-graph";

export interface ConversationGraphProps {
	readonly rows: () => readonly ConversationRow[];
	/** The session's current leaf: the rows on its branch are drawn filled. */
	readonly currentLeaf: string | undefined;
	/** The entry id of the highlighted row. */
	readonly selected: () => string | undefined;
	/** A click picks the row's entry, a double click goes there. */
	readonly onPick: (entryId: string, activate: boolean) => void;
}

/** Whether this terminal draws the graph (Tern with `el` and program stylesheets). */
export function conversationGraphShown(): boolean {
	return nativeSupports("el") && nativeFeature("styles");
}

const oneLine = (text: string): string => replaceTabs(sanitizeText(text.replace(/[\r\n\u2028\u2029]/g, " ")));

/** A conversation row as a graph row; a split before any entry (several roots) gets an id of its own. */
function graphRow(row: ConversationRow, index: number, currentLeaf: string | undefined): SessionGraphRow {
	const id = row.at ?? `root-${index}`;
	// A split whose other branches are left off still shows they leave: a stub off its ring and their count.
	const parting = row.parting !== undefined && row.parting > 1 ? `${row.parting} branches` : undefined;
	const detail = [row.detail && oneLine(row.detail), parting].filter(Boolean).join(" · ");
	return {
		id,
		path: id,
		shape: row.shape,
		split: row.kind === "split",
		...(parting ? { stub: true } : {}),
		title: oneLine(row.label),
		...(detail ? { detail } : {}),
		age: "",
		current: currentLeaf !== undefined && row.keys.includes(currentLeaf),
	};
}

export function ConversationGraph(props: ConversationGraphProps): JSXNode {
	return (
		<SessionGraph
			rows={() => props.rows().map((row, index) => graphRow(row, index, props.currentLeaf))}
			selected={props.selected}
			pickSplits
			onPick={(id, activate) => {
				// A split before any entry (several roots) is no point to go to.
				if (props.rows().some(row => row.at === id)) props.onPick(id, activate);
			}}
		/>
	);
}
