/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Turns of a transcript selector (`/rewind`, `/copy`) drawn by the transcript's own blocks (prompt bubble, reply,
 * tool cards, read groups); only the terminal looks paint them, never the screen's native tree.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type Accessor,
	getOwner,
	type JSXNode,
	type Owner,
	resolveChildren,
	runWithOwner,
	signal,
	type UiNode,
	untrack,
} from "@oh-my-pi/pi-tui";
import { legacyTextToRichText } from "../../../atoms";
import { readArgsCollapseIntoGroup } from "../../../session/transcript/read-tool-group";
import { imageContent, textContent } from "../../../session/transcript/transcript-entry";
import "../../tools";
import { AssistantMessageBlock } from "../../transcript/messages/assistant-message";
import { UserMessage } from "../../transcript/messages/user-message";
import { ReadGroup, ReadGroupBlock } from "../../transcript/read-group";
import { fileChangeCalls, type JobFileChangesData } from "../../../session/transcript/file-change-calls";
import { fileChangeToolCall, ToolBlock, ToolCall } from "../../transcript/tool-block";

/** What ^O expands. */
interface Expandable {
	setExpanded(expanded: boolean): void;
}

/** One turn's blocks (`messages`: the prompt, or the reply then its tool results). */
function TurnBlocks(props: {
	readonly messages: readonly AgentMessage[];
	/** What backgrounded calls' jobs changed, by call id: their results predate it. */
	readonly jobChanges: ReadonlyMap<string, JobFileChangesData> | undefined;
	readonly expanded: Accessor<boolean>;
	/** Takes each tool card and read group created. */
	readonly onExpandable: (item: Expandable) => void;
}): JSXNode {
	const [message, ...results] = props.messages;
	if (message?.role === "user") {
		const richText = message.richText ?? legacyTextToRichText(textContent(message.content, "\n"));
		return <UserMessage model={{ richText, images: imageContent(message.content), promptZones: false }} />;
	}
	if (message?.role !== "assistant") return null;
	const expanded = untrack(props.expanded);
	const blocks: JSXNode[] = [
		<AssistantMessageBlock model={{ message, finalized: true, expandThinking: props.expanded }} />,
	];
	let reads: ReadGroup | undefined;
	for (const part of message.content) {
		if (part.type !== "toolCall") continue;
		const result = results.find(
			(entry): entry is Extract<AgentMessage, { role: "toolResult" }> =>
				entry.role === "toolResult" && entry.toolCallId === part.id,
		);
		if (part.name === "read" && readArgsCollapseIntoGroup(part.arguments)) {
			if (!reads) {
				const group = new ReadGroup();
				group.setExpanded(expanded);
				props.onExpandable(group);
				blocks.push(<col>{ReadGroupBlock({ group })}</col>);
				reads = group;
			}
			reads.updateArgs(part.arguments, part.id);
			if (result) reads.updateResult(result, false, part.id);
			continue;
		}
		reads?.seal();
		reads = undefined;
		const call = new ToolCall({ id: part.id, name: part.name, args: part.arguments });
		call.setArgsComplete();
		call.setExpanded(expanded);
		if (result) {
			call.updateResult({ content: result.content, details: result.details, isError: result.isError }, false);
			call.seal();
		}
		props.onExpandable(call);
		blocks.push(<ToolBlock call={call} />);
		const changes = result
			? fileChangeCalls(part.id, part.name, props.jobChanges?.get(part.id) ?? result.details)
			: [];
		for (const change of changes) {
			const card = fileChangeToolCall(change);
			card.setExpanded(expanded);
			props.onExpandable(card);
			blocks.push(<ToolBlock call={card} />);
		}
	}
	reads?.seal();
	return blocks;
}

/** The nodes a selector's look draws, built on first draw and owned by the creating screen; ^O expands every turn. */
export class TurnViews {
	readonly #owner: Owner | null = getOwner();
	readonly #views = new Map<string, Accessor<readonly UiNode[]>>();
	readonly #expanded = signal(false);
	readonly #expandables: Expandable[] = [];
	readonly #jobChanges: ReadonlyMap<string, JobFileChangesData> | undefined;

	/** `jobChanges`: what backgrounded calls' jobs changed, by call id (`jobFileChanges` of the session's entries). */
	constructor(jobChanges?: ReadonlyMap<string, JobFileChangesData>) {
		this.#jobChanges = jobChanges;
	}

	/** The blocks of the turn keyed `key` drawing `messages`. */
	blocks(key: string, messages: readonly AgentMessage[]): readonly UiNode[] {
		return this.nodes(key, () => (
			<TurnBlocks
				messages={messages}
				jobChanges={this.#jobChanges}
				expanded={this.#expanded}
				onExpandable={item => this.#expandables.push(item)}
			/>
		));
	}

	/** The nodes `view` builds, built once per `key`. */
	nodes(key: string, view: () => JSXNode): readonly UiNode[] {
		let nodes = this.#views.get(key);
		if (!nodes) {
			nodes = runWithOwner(this.#owner, () => untrack(() => resolveChildren(view())));
			this.#views.set(key, nodes);
		}
		return nodes();
	}

	/** Expand or fold every turn's tool output and thinking. */
	toggleExpanded(): void {
		const expanded = !this.#expanded.peek();
		this.#expanded.set(expanded);
		for (const item of this.#expandables) item.setExpanded(expanded);
	}
}
