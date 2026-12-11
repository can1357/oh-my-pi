/** Maps omp's per-step transcript onto one stateful agy turn. */
import { logger, prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { matchesShakenText } from "@oh-my-pi/pi-utils/shake-text";
import { PROVIDER_IMAGE_OMISSION_TEXT, parseProviderImageOmission } from "../../images/shared";
import type {
	AntigravityCliCheckpoint,
	AssistantMessage,
	DeveloperMessage,
	ImageContent,
	Message,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "../../types";
import type { McpContent, McpToolOutput } from "./mcp-bridge";
import lateToolResultTemplate from "./late-tool-result.md" with { type: "text" };
import resumeTurnTemplate from "./resume-turn.md" with { type: "text" };
import toolResultBlockTemplate from "./tool-result-block.md" with { type: "text" };
import toolResultReferenceTemplate from "./tool-result-reference.md" with { type: "text" };
import omittedHistoryTemplate from "./omitted-history.md" with { type: "text" };
import transcriptTemplate from "./transcript.md" with { type: "text" };

type LedgerPart = { type: "text"; text: string } | { type: "thinking" | "image" | "toolCall"; value: string };

// agy 1.5.25 has truncated replay at 152,227 characters. Budget bytes and leave room for framing.
const REPLAY_TEXT_LIMIT = 150_000;

/** What the live conversation received for one transcript message. */
export interface LedgerEntry {
	digest: string;
	role: Message["role"];
	parts?: LedgerPart[];
	/** Agy's native turn identity also survives local elision of the message's content. */
	turnDigest?: string;
	/** Tool results may be pruned locally while agy keeps the original. */
	toolResult?: { id: string; name: string; isError: boolean };
}
/** The leading transcript represented by the live conversation, one entry per message. */
export interface Ledger {
	entries: LedgerEntry[];
	pendingToolCallId?: string;
}

/** New user-side input for agy. */
export type InputMessage = UserMessage | DeveloperMessage;

export type TurnPlan =
	| { kind: "resume"; toolResult?: ToolResultMessage; input: InputMessage[] }
	| {
			kind: "restore";
			conversationId: string;
			digest: string;
			checkpoint: AntigravityCliCheckpoint;
			replay: Message[];
	  }
	| { kind: "fresh"; replay: Message[] };

/** Reuse only a visible prefix the live conversation holds; otherwise fork a recorded turn end or reseed. */
export function planTurn(messages: readonly Message[], ledger: Ledger | undefined): TurnPlan {
	if (
		ledger &&
		messages.length > ledger.entries.length &&
		ledger.entries.every((entry, index) => holds(entry, messages[index]!))
	) {
		const tail = messages.slice(ledger.entries.length);
		const first = tail[0];
		const toolResult =
			ledger.pendingToolCallId !== undefined &&
			first?.role === "toolResult" &&
			first.toolCallId === ledger.pendingToolCallId
				? first
				: undefined;
		const input = toolResult ? tail.slice(1) : tail;
		if ((ledger.pendingToolCallId === undefined || toolResult) && input.every(isInputMessage)) {
			return { kind: "resume", toolResult, input };
		}
	}
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint) continue;
		if (transcriptDigest(messages.slice(0, index + 1)) !== payload.digest) continue;
		return {
			kind: "restore",
			conversationId: payload.conversationId,
			digest: payload.digest,
			checkpoint: payload.checkpoint,
			replay: messages.slice(index + 1),
		};
	}
	return { kind: "fresh", replay: [...messages] };
}

/** Fingerprint model-visible ordered content, excluding timestamps, usage and presentation metadata. */
export function transcriptDigest(messages: readonly Message[]): string {
	const hash = new Bun.SHA256();
	for (const message of messages) {
		hash.update(stableStringifyJson(messageContent(message)));
		hash.update("\n");
	}
	return hash.digest("hex");
}

/** Record `messages` as the transcript the live conversation now holds. */
export function ledgerEntries(messages: readonly Message[]): LedgerEntry[] {
	return messages.map(message => ({
		digest: transcriptDigest([message]),
		role: message.role,
		parts:
			message.role !== "toolResult" || message.content.some(part => part.type === "image")
				? ledgerParts(message)
				: undefined,
		turnDigest:
			message.role === "assistant" && message.providerPayload?.type === "antigravityCli"
				? message.providerPayload.digest
				: undefined,
		toolResult:
			message.role === "toolResult"
				? { id: message.toolCallId, name: message.toolName, isError: message.isError }
				: undefined,
	}));
}

/** Local elisions keep the live conversation intact only when agy still holds the retained content. */
function holds(entry: LedgerEntry, message: Message): boolean {
	if (entry.role !== message.role) return false;
	if (message.role === "toolResult") {
		const result = entry.toolResult;
		if (!result || message.toolCallId !== result.id) return false;
		if (message.prunedAt !== undefined) return true;
		if (message.toolName !== result.name || message.isError !== result.isError) return false;
	}
	if (entry.digest === transcriptDigest([message])) return true;
	if (!entry.parts) return false;
	const parts = ledgerParts(message);
	const allowTextElision = message.role !== "toolResult";
	if (matchesParts(parts, entry.parts, { allowTextElision }) === 0) return true;
	if (!entry.parts.some(part => part.type === "image")) return false;

	const prior = imageOmissions(entry.parts);
	const current = imageOmissions(parts);
	const dropped = matchesParts(current.parts, prior.parts, { allowTextElision, allowImageOmission: true });
	if (dropped === undefined || dropped === 0) return false;
	if (current.omitted === "all") return !current.parts.some(part => part.type === "image");
	return typeof prior.omitted === "number" && current.omitted === prior.omitted + dropped;
}

/**
 * Build the replay prompt for a new agy conversation. A replay without new input was rebuilt
 * mid-turn, so it ends by asking agy to resume that turn. When the replay is too large, keep the
 * original task, the active request and its latest completed tool group, then the newest earlier
 * messages that fit, and tell the model how many messages were left out. Reject when the required
 * context alone is too large: dropping it would lose the request.
 */
export function replayPrompt(replay: readonly Message[]): ContentBlock[] {
	const originalSplit = trailingInputStart(replay, false);
	const originalBlocks = replayBlocks(replay, originalSplit);
	if (textBytes(originalBlocks) <= REPLAY_TEXT_LIMIT) {
		return originalBlocks;
	}

	const split = trailingInputStart(replay, true);
	const input = replay.slice(split).flatMap(message => (isInputMessage(message) ? inputBlocks(message) : []));
	const inputBytes = textBytes(input);
	if (inputBytes > REPLAY_TEXT_LIMIT) throw oversizedInput(inputBytes);
	const history = replay.slice(0, split);
	const open: ContentBlock = { type: "text", text: prompt.render(transcriptTemplate, {}) };
	const close: ContentBlock = { type: "text", text: "</conversation-checkpoint>" };
	const trailing = input.length > 0 ? input : [resumeTurnBlock()];

	const firstTask = history.findIndex(message => message.role === "user" && !isHistorySummary(message));
	const firstUser = history.findIndex(message => message.role === "user");
	const systemCarrier =
		firstUser >= 0 &&
		Array.isArray(history[firstUser]!.content) &&
		history[firstUser]!.content.some(part => part.type === "image")
			? firstUser
			: -1;
	const pinned = new Set<number>();
	if (firstTask >= 0) pinned.add(firstTask);
	if (systemCarrier >= 0) pinned.add(systemCarrier);

	let activeRangeStart = 0;
	for (let index = split - 1; index >= 0; index--) {
		const message = history[index]!;
		if (message.role === "assistant" && !continuesTurn(message)) {
			activeRangeStart = index + 1;
			break;
		}
	}
	// The agent loop accumulates a running turn's task and steering, so each still constrains it.
	for (let index = activeRangeStart; index < split; index++) {
		if (isInputMessage(history[index]!) && !isHistorySummary(history[index]!)) pinned.add(index);
	}
	// A turn whose opening inputs hold no user task continues an earlier request: compaction summarized
	// its start, or a continue directive opened it. Later user messages only steer that request.
	const opening = replay.slice(activeRangeStart);
	let openingEnd = 0;
	while (openingEnd < opening.length && isInputMessage(opening[openingEnd]!)) openingEnd++;
	if (!opening.slice(0, openingEnd).some(message => message.role === "user" && !isHistorySummary(message))) {
		const latestTask = history.findLastIndex(
			(message, index) => index < activeRangeStart && message.role === "user" && !isHistorySummary(message),
		);
		const latestSummary = history.findLastIndex(isHistorySummary);
		if (latestTask >= 0) pinned.add(latestTask);
		if (latestSummary > latestTask) pinned.add(latestSummary);
	}
	if (input.length > 0 && activeRangeStart === split) {
		pinned.add(split - 1);
	}

	const callOwner = new Map<string, number>();
	const resultIndices = new Map<number, number[]>();
	for (let index = 0; index < split; index++) {
		const message = history[index]!;
		if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "toolCall") callOwner.set(part.id, index);
			}
		} else if (message.role === "toolResult") {
			const owner = callOwner.get(message.toolCallId);
			if (owner !== undefined) {
				const matches = resultIndices.get(owner) ?? [];
				matches.push(index);
				resultIndices.set(owner, matches);
			}
		}
	}
	const groups: { start: number; end: number }[] = [];
	for (let index = 0; index < split; index++) {
		const message = history[index]!;
		if (message.role !== "assistant") continue;
		if (!message.content.some(part => part.type === "toolCall")) continue;
		const results = resultIndices.get(index) ?? [];
		groups.push({ start: index, end: results.at(-1) ?? index });
	}
	const mergedGroups: { start: number; end: number }[] = [];
	for (const group of groups) {
		const previous = mergedGroups.at(-1);
		if (previous && group.start <= previous.end) previous.end = Math.max(previous.end, group.end);
		else mergedGroups.push({ ...group });
	}
	const groupAt = new Map<number, { start: number; end: number }>();
	for (const group of mergedGroups) {
		for (let member = group.start; member <= group.end; member++) groupAt.set(member, group);
	}
	// A pending call has no result to show; a side question asks about the completed work before it.
	const latestActiveGroup = mergedGroups
		.filter(group => group.end >= activeRangeStart && history[group.end]!.role === "toolResult")
		.at(-1);
	if (latestActiveGroup) {
		for (let index = latestActiveGroup.start; index <= latestActiveGroup.end; index++) pinned.add(index);
	}

	const leadingSummary = history[0] && isHistorySummary(history[0]) ? 0 : -1;
	const historyBlocksByMessage = history.map(historyBlocks);
	const historyBytes = historyBlocksByMessage.map(textBytes);
	const fixedBytes = textBytes([open, close, ...trailing]);
	const selected = new Set<number>(pinned);
	const calls = new Set<string>();
	let keptHistoryBytes = 0;
	for (const index of selected) {
		const message = history[index]!;
		keptHistoryBytes += historyBytes[index]!;
		if (message.role === "assistant") {
			for (const part of message.content) if (part.type === "toolCall") calls.add(part.id);
		}
	}
	for (const index of selected) {
		const message = history[index]!;
		if (message.role === "toolResult" && !calls.has(message.toolCallId)) {
			throw oversizedActiveReplay(fixedBytes + keptHistoryBytes);
		}
	}
	const omittedCount = () => split - selected.size;
	const omissionBytes = (count: number) => (count > 0 ? textBytes([omissionBlock(count)]) : 0);
	const currentBytes = () => fixedBytes + keptHistoryBytes + omissionBytes(omittedCount());
	if (currentBytes() > REPLAY_TEXT_LIMIT) throw oversizedActiveReplay(currentBytes());

	if (leadingSummary >= 0 && !selected.has(leadingSummary)) {
		const omittedAfterAdd = omittedCount() - 1;
		const candidateBytes =
			fixedBytes + keptHistoryBytes + historyBytes[leadingSummary]! + omissionBytes(omittedAfterAdd);
		if (candidateBytes <= REPLAY_TEXT_LIMIT) {
			selected.add(leadingSummary);
			keptHistoryBytes += historyBytes[leadingSummary]!;
		}
	}
	let candidateIndex = split - 1;
	while (candidateIndex >= 0) {
		if (selected.has(candidateIndex)) {
			candidateIndex--;
			continue;
		}
		const group = groupAt.get(candidateIndex);
		const start = group?.start ?? candidateIndex;
		const end = group?.end ?? candidateIndex;
		if (history[candidateIndex]!.role === "toolResult" && !group) {
			candidateIndex--;
			continue;
		}
		const additions: number[] = [];
		let addedBytes = 0;
		for (let member = start; member <= end; member++) {
			if (selected.has(member)) continue;
			additions.push(member);
			addedBytes += historyBytes[member]!;
		}
		const omittedAfterAdd = omittedCount() - additions.length;
		const candidateBytes = fixedBytes + keptHistoryBytes + addedBytes + omissionBytes(omittedAfterAdd);
		if (candidateBytes <= REPLAY_TEXT_LIMIT) {
			for (const member of additions) selected.add(member);
			keptHistoryBytes += addedBytes;
		}
		candidateIndex = start - 1;
	}

	const omitted = split - selected.size;
	const note = omitted > 0 ? omissionBlock(omitted) : undefined;
	const blocks: ContentBlock[] = [open];
	let noteWritten = false;
	for (let index = 0; index < split; index++) {
		if (selected.has(index)) blocks.push(...historyBlocksByMessage[index]!);
		else if (!noteWritten && note) {
			blocks.push(note);
			noteWritten = true;
		}
	}
	blocks.push(close, ...trailing);
	const finalBytes = textBytes(blocks);
	if (finalBytes > REPLAY_TEXT_LIMIT) throw oversizedActiveReplay(finalBytes);
	logger.debug("Antigravity CLI replay left out earlier messages to fit its size limit", {
		omitted,
		kept: selected.size,
	});
	return blocks;
}

function oversizedInput(bytes: number): Error {
	return new Error(
		`Antigravity CLI input is ${bytes} bytes, over the ${REPLAY_TEXT_LIMIT}-byte replay limit. Shorten it or use another model; the prompt was not sent.`,
	);
}

function trailingInputStart(replay: readonly Message[], summariesAreHistory: boolean): number {
	let split = replay.length;
	while (
		split > 0 &&
		isInputMessage(replay[split - 1]!) &&
		!(summariesAreHistory && isHistorySummary(replay[split - 1]!))
	)
		split--;
	return split;
}

function replayBlocks(replay: readonly Message[], split: number): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	if (split > 0) {
		blocks.push({ type: "text", text: prompt.render(transcriptTemplate, {}) });
		for (const message of replay.slice(0, split)) blocks.push(...historyBlocks(message));
		blocks.push({ type: "text", text: "</conversation-checkpoint>" });
		if (split === replay.length) blocks.push(resumeTurnBlock());
	}
	for (const message of replay.slice(split)) {
		if (isInputMessage(message)) blocks.push(...inputBlocks(message));
	}
	return blocks;
}

function resumeTurnBlock(): ContentBlock {
	return { type: "text", text: prompt.render(resumeTurnTemplate, {}) };
}

function omissionBlock(count: number): ContentBlock {
	return { type: "text", text: prompt.render(omittedHistoryTemplate, { count }) };
}

function oversizedActiveReplay(bytes: number): Error {
	return new Error(
		`Antigravity CLI required context is ${bytes} bytes, over the ${REPLAY_TEXT_LIMIT}-byte replay limit. Use another model; the prompt was not sent.`,
	);
}

/** One earlier message as labelled replay history. */
function historyBlocks(message: Message): ContentBlock[] {
	const tag = message.role === "toolResult" ? "tool_result" : message.role;
	const attrs =
		message.role === "toolResult"
			? ` id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(message.toolName)} error=${message.isError}`
			: "";
	const blocks: ContentBlock[] = [{ type: "text", text: `<${tag}${attrs}>` }];
	if (typeof message.content === "string") blocks.push({ type: "text", text: message.content });
	else
		for (const part of message.content) {
			switch (part.type) {
				case "text":
					blocks.push({ type: "text", text: part.text });
					break;
				case "image":
					blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
					break;
				case "thinking":
					blocks.push({ type: "text", text: `<thinking>${part.thinking}</thinking>` });
					break;
				case "toolCall":
					blocks.push({
						type: "text",
						text: `<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>${stableStringifyJson(part.arguments)}</tool_call>`,
					});
					break;
			}
		}
	blocks.push({ type: "text", text: `</${tag}>` });
	return blocks;
}

/** UTF-8 text bytes agy counts against its replay limit, with room for its per-block framing. */
function textBytes(blocks: readonly ContentBlock[]): number {
	let bytes = 0;
	for (const block of blocks) {
		if (block.type === "text") bytes += Buffer.byteLength(block.text, "utf8") + 2;
	}
	return bytes;
}

/** A compaction or branch summary standing in for older history. */
function isHistorySummary(message: Message): boolean {
	return message.role === "user" && message.attribution === "agent" && message.historyRewriteAt !== undefined;
}

/** The agent loop continues this reply's turn: its tool calls get results, or the provider paused it. */
function continuesTurn(message: AssistantMessage): boolean {
	return (
		message.stopReason === "toolUse" ||
		message.stopDetails?.type === "pause_turn" ||
		message.content.some(part => part.type === "toolCall")
	);
}

/** Supply the actual delayed result only after agy's old prompt has confirmed cancellation. */
export function lateToolResultPrompt(result: ToolResultMessage): ContentBlock[] {
	return [
		{
			type: "text",
			text: prompt.render(lateToolResultTemplate, {
				toolName: result.toolName,
				toolCallId: result.toolCallId,
				isError: result.isError,
			}),
		},
		...contentBlocks(result.content),
		{ type: "text", text: "</tool_result>" },
	];
}

/**
 * Largest UTF-8 text payload a tool result sends inline in its MCP reply. agy offloads MCP results
 * over 10,240 bytes to a file; the margin covers its per-part framing.
 */
const MCP_INLINE_TEXT_BYTES = 8 * 1024;

/** How one tool result reaches agy: the MCP reply plus ACP prompt blocks sent ahead of it. */
export interface ToolResultDelivery {
	mcp: McpToolOutput;
	prompt: ContentBlock[];
}

/**
 * Split a tool result between its MCP reply and ACP prompt blocks. agy offloads MCP images and
 * oversized MCP text to files the tool-less bridge agent cannot open, so that content travels
 * as a `<tool_result>` prompt block and the MCP reply points at it.
 */
export function toolResultDelivery(result: ToolResultMessage): ToolResultDelivery {
	const texts: McpContent[] = [];
	const images: ImageContent[] = [];
	let textBytes = 0;
	for (const part of result.content) {
		if (part.type === "image") {
			images.push(part);
		} else {
			texts.push({ type: "text", text: part.text });
			textBytes += Buffer.byteLength(part.text, "utf8");
		}
	}
	const whole = textBytes > MCP_INLINE_TEXT_BYTES;
	if (!whole && images.length === 0) return { mcp: { content: texts, isError: result.isError }, prompt: [] };
	const attrs = { toolCallId: result.toolCallId, toolName: result.toolName, isError: result.isError };
	const reference: McpContent = {
		type: "text",
		text: prompt.render(toolResultReferenceTemplate, { ...attrs, whole }),
	};
	return {
		mcp: { content: whole ? [reference] : [...texts, reference], isError: result.isError },
		prompt: [
			{ type: "text", text: prompt.render(toolResultBlockTemplate, attrs) },
			...contentBlocks(whole ? result.content : images),
			{ type: "text", text: "</tool_result>" },
		],
	};
}

/** ACP input preserves text/image ordering and the complete image bytes. */
export function inputBlocks(message: InputMessage): ContentBlock[] {
	return contentBlocks(message.content);
}

/** Whether a transcript message can be sent directly as ACP user input. */
export function isInputMessage(message: Message): message is InputMessage {
	return message.role === "user" || message.role === "developer";
}

function contentBlocks(content: string | readonly (TextContent | ImageContent)[]): ContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.map(part =>
		part.type === "text"
			? { type: "text", text: part.text }
			: { type: "image", data: part.data, mimeType: part.mimeType },
	);
}

function messageContent(message: Message): unknown {
	const content =
		typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: message.content.flatMap((part): unknown[] => {
					switch (part.type) {
						case "text":
							return [{ type: part.type, text: part.text }];
						case "image":
							return [{ type: part.type, data: part.data, mimeType: part.mimeType }];
						case "thinking":
							return [{ type: part.type, thinking: part.thinking }];
						case "toolCall":
							return [{ type: part.type, id: part.id, name: part.name, arguments: part.arguments }];
						// Opaque blocks from other providers are not sent to agy.
						default:
							return [];
					}
				});
	return message.role === "toolResult"
		? {
				role: message.role,
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				isError: message.isError,
				content,
			}
		: { role: message.role, content };
}

function ledgerParts(message: Message): LedgerPart[] {
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	const parts: LedgerPart[] = [];
	for (const part of message.content) {
		switch (part.type) {
			case "text":
				parts.push({ type: "text", text: part.text });
				break;
			case "thinking":
				parts.push({ type: "thinking", value: part.thinking });
				break;
			case "image":
				parts.push({
					type: "image",
					value: new Bun.SHA256().update(part.mimeType).update("\n").update(part.data).digest("hex"),
				});
				break;
			case "toolCall":
				parts.push({
					type: "toolCall",
					value: stableStringifyJson({ id: part.id, name: part.name, arguments: part.arguments }),
				});
				break;
		}
	}
	return parts;
}

function imageOmissions(parts: LedgerPart[]): { parts: LedgerPart[]; omitted: number | "all" } {
	let start = 0;
	let end = parts.length;
	const last = parts[end - 1];
	if (
		last?.type === "text" &&
		last.text === PROVIDER_IMAGE_OMISSION_TEXT &&
		!parts.some(part => part.type === "image")
	) {
		return { parts: parts.slice(0, -1), omitted: "all" };
	}
	let omitted = 0;
	while (end > start) {
		const tail = parts[end - 1]!;
		const count = tail.type === "text" ? parseProviderImageOmission(tail.text) : undefined;
		if (count === undefined) break;
		omitted += count;
		end--;
	}
	while (start < end) {
		const head = parts[start]!;
		const count = head.type === "text" ? parseProviderImageOmission(head.text) : undefined;
		if (count === undefined) break;
		omitted += count;
		start++;
	}
	return { parts: start === 0 && end === parts.length ? parts : parts.slice(start, end), omitted };
}

/** Match retained parts in order; an image may disappear only when accompanied by a clamp marker. */
function matchesParts(
	candidate: readonly LedgerPart[],
	original: readonly LedgerPart[],
	{ allowTextElision, allowImageOmission }: { allowTextElision: boolean; allowImageOmission?: boolean },
): number | undefined {
	const dropThinking = !candidate.some(part => part.type === "thinking");
	let cursor = 0;
	let dropped = 0;
	for (const prior of original) {
		const current = candidate[cursor];
		if (prior.type === "text") {
			if (current?.type !== "text") return undefined;
			if (current.text !== prior.text && (!allowTextElision || !matchesShakenText(prior.text, current.text))) {
				return undefined;
			}
		} else if (current?.type !== prior.type || current.value !== prior.value) {
			if (prior.type === "thinking" && dropThinking) continue;
			if (prior.type !== "image" || !allowImageOmission) return undefined;
			dropped++;
			continue;
		}
		cursor++;
	}
	return cursor === candidate.length ? dropped : undefined;
}
