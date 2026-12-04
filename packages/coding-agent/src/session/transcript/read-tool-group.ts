import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { InternalUrlRouter } from "../../internal-urls/router";
import { splitUrlScheme } from "../../internal-urls/url-scheme";
import { canonicalizeMessage } from "./thinking-display";

/**
 * Extract the read call's target path. `path` is the canonical arg; `file_path`
 * is the legacy alias still tolerated by the read tool schema.
 */
function readArgsTarget(args: unknown): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const record = args as Record<string, unknown>;
	return typeof record.path === "string"
		? record.path
		: typeof record.file_path === "string"
			? record.file_path
			: undefined;
}

export function readArgsHaveTarget(args: unknown): boolean {
	return readArgsTarget(args) !== undefined;
}

/**
 * Whether a read joins the compact read group rather than a full tool card. Filesystem and
 * external targets always do; registered internal-URL schemes draw full so their resolved content
 * shows, unless their spec declares `compactTranscript` (device listings, docs).
 */
export function readArgsCollapseIntoGroup(args: unknown): boolean {
	const target = readArgsTarget(args);
	if (target === undefined) return false;
	const url = splitUrlScheme(target);
	const spec = url && InternalUrlRouter.instance().spec(url.scheme);
	return !spec || spec.compactTranscript === true;
}

/**
 * The grouped read calls that can own a turn's usage row: a turn of grouped reads, or natively the
 * grouped reads a turn of other calls ends on (their group is its last block). Other mixed-tool turns
 * and visible content after a read keep the standalone row so request metrics keep their transcript order.
 * `showImages`: whether a native transcript draws the reply's images (`terminal.showImages`); the
 * terminal counts every image as shown.
 */
export function groupedReadUsageCallIds(
	message: AssistantMessage,
	native: boolean,
	showImages: boolean,
): string[] | undefined {
	const toolCallIds: string[] = [];
	let sawToolCall = false;
	for (const content of message.content) {
		if (content.type === "toolCall") {
			if (content.name !== "read" || !readArgsCollapseIntoGroup(content.arguments))
				return native ? trailingGroupedReadCallIds(message, showImages) : undefined;
			sawToolCall = true;
			toolCallIds.push(content.id);
			continue;
		}
		if (sawToolCall && shows(content, !native || showImages)) return undefined;
	}
	return toolCallIds.length > 0 ? toolCallIds : undefined;
}

/**
 * The grouped reads a turn of other calls ends on, nothing shown after them. A grouped read before
 * shown content between them disqualifies the turn: a replay keeps it in the same group as the
 * reads after, above that content, which would draw the usage above the content too.
 */
function trailingGroupedReadCallIds(message: AssistantMessage, showImages: boolean): string[] | undefined {
	if (usageCardToolCallId(message, showImages) === undefined) return undefined;
	const toolCallIds: string[] = [];
	let shown = false;
	for (const content of message.content.toReversed()) {
		if (content.type !== "toolCall") {
			shown ||= shows(content, showImages);
			continue;
		}
		if (content.name !== "read" || !readArgsCollapseIntoGroup(content.arguments)) break;
		if (shown) return undefined;
		toolCallIds.unshift(content.id);
	}
	return toolCallIds.length > 0 ? toolCallIds : undefined;
}

/**
 * The message's last tool call when no visible content follows it: its card can draw the request's
 * usage (natively; after {@link groupedReadUsageCallIds}, `showImages` as there).
 */
export function usageCardToolCallId(message: AssistantMessage, showImages: boolean): string | undefined {
	let toolCallId: string | undefined;
	for (const content of message.content) {
		if (content.type === "toolCall") toolCallId = content.id;
		else if (shows(content, showImages)) toolCallId = undefined;
	}
	return toolCallId;
}

/** Whether the transcript draws anything for a reply block: text or thinking with content, an image it shows. */
function shows(content: AssistantMessage["content"][number], showImages: boolean): boolean {
	return (
		(content.type === "image" && showImages) ||
		(content.type === "text" && canonicalizeMessage(content.text) !== "") ||
		(content.type === "thinking" && canonicalizeMessage(content.thinking) !== "")
	);
}
