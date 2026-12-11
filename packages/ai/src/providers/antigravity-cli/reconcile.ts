/** Maps omp's per-step transcript onto one stateful agy turn. */
import { logger, prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { matchesShakenText } from "@oh-my-pi/pi-utils/shake-text";
import { PROVIDER_IMAGE_OMISSION_TEXT, parseProviderImageOmission } from "../../images/shared";
import type {
	AntigravityCliCheckpoint,
	DeveloperMessage,
	ImageContent,
	Message,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "../../types";
import { isResponsesFamilyApi, responsesCallComponent } from "../transform-messages";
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
 * mid-turn, so it ends by asking agy to resume that turn. When the replay is too large, it keeps
 * every user and developer message except background job results, the tool call whose result the
 * turn continues from, and the answer new input follows. It then adds the newest earlier replies,
 * tool calls and job results that fit, and tells the model how many messages were left out.
 * Reject when that required context alone is too large: dropping any of it could lose the request
 * or a constraint on it.
 */
export function replayPrompt(replay: readonly Message[]): ContentBlock[] {
	const split = trailingInputStart(replay);
	const originalBlocks = replayBlocks(replay, split);
	if (textBytes(originalBlocks) <= REPLAY_TEXT_LIMIT) {
		return originalBlocks;
	}

	const input = replay.slice(split).flatMap(message => (isInputMessage(message) ? inputBlocks(message) : []));
	const inputBytes = textBytes(input);
	if (inputBytes > REPLAY_TEXT_LIMIT) throw oversizedInput(inputBytes);
	const history = replay.slice(0, split);
	const open: ContentBlock = { type: "text", text: prompt.render(transcriptTemplate, {}) };
	const close: ContentBlock = { type: "text", text: "</conversation-checkpoint>" };
	const hasInput = split < replay.length;
	const trailing = hasInput ? input : [resumeTurnBlock()];

	// Tasks, steering, continue directives, summaries, rules and system-frame carriers all constrain the work.
	// Background job results are context, like tool results.
	const pinned = new Set<number>();
	for (let index = 0; index < split; index++) {
		const message = history[index]!;
		if (message.role === "user" || (message.role === "developer" && !message.jobResult)) pinned.add(index);
	}
	// Each tool-call message travels with the results it owns; a result without its call answers nothing.
	const units = new Map<number, number[]>();
	const unitOf = new Map<number, number>();
	const callOwner = new Map<string, number>();
	// Codex/Responses results may carry `call_id|item_id` while their call carries another form of the
	// same `call_id`. Pair with the nearest earlier exact id, else an earlier Responses call's `call_id`.
	const responsesCallOwner = new Map<string, number>();
	for (let index = 0; index < split; index++) {
		const message = history[index]!;
		if (message.role === "assistant" && message.content.some(part => part.type === "toolCall")) {
			units.set(index, [index]);
			const responses = isResponsesFamilyApi(message.api);
			for (const part of message.content) {
				if (part.type !== "toolCall" || typeof part.id !== "string") continue;
				callOwner.set(part.id, index);
				if (responses) responsesCallOwner.set(responsesCallComponent(part.id), index);
			}
		} else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			const owner =
				callOwner.get(message.toolCallId) ?? responsesCallOwner.get(responsesCallComponent(message.toolCallId));
			if (owner === undefined) continue;
			units.get(owner)!.push(index);
			unitOf.set(index, owner);
		}
	}
	const last = history.at(-1);
	const continuedFrom = last?.role === "toolResult" ? unitOf.get(split - 1) : undefined;
	const continuedCall = continuedFrom === undefined ? undefined : history[continuedFrom];
	if (
		continuedCall?.role === "assistant" &&
		continuedCall.stopReason !== "error" &&
		continuedCall.stopReason !== "aborted"
	) {
		for (const member of units.get(continuedFrom!)!) pinned.add(member);
	} else if (hasInput && last?.role === "assistant" && !units.has(split - 1)) {
		// New input may refer to the answer it follows.
		pinned.add(split - 1);
	}

	const historyBlocksByMessage = history.map(historyBlocks);
	const historyBytes = historyBlocksByMessage.map(textBytes);
	const fixedBytes = textBytes([open, close, ...trailing]);
	const selected = new Set<number>(pinned);
	let keptHistoryBytes = 0;
	for (const index of selected) keptHistoryBytes += historyBytes[index]!;
	const omittedCount = () => split - selected.size;
	const omissionBytes = (count: number) => (count > 0 ? textBytes([omissionBlock(count)]) : 0);
	const currentBytes = () => fixedBytes + keptHistoryBytes + omissionBytes(omittedCount());
	if (currentBytes() > REPLAY_TEXT_LIMIT) {
		// Only the checkpoint framing overflows, so no history could fit beside the input anyway.
		if (pinned.size === 0 && hasInput) return input;
		throw oversizedActiveReplay(currentBytes());
	}

	for (let index = split - 1; index >= 0; index--) {
		if (selected.has(index) || history[index]!.role === "toolResult") continue;
		const unit = units.get(index) ?? [index];
		// A call that has no result yet shows nothing agy can use.
		if (units.has(index) && unit.length === 1) continue;
		const additions = unit.filter(member => !selected.has(member));
		const addedBytes = additions.reduce((sum, member) => sum + historyBytes[member]!, 0);
		const candidateBytes =
			fixedBytes + keptHistoryBytes + addedBytes + omissionBytes(omittedCount() - additions.length);
		if (candidateBytes > REPLAY_TEXT_LIMIT) continue;
		for (const member of additions) selected.add(member);
		keptHistoryBytes += addedBytes;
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

function trailingInputStart(replay: readonly Message[]): number {
	let split = replay.length;
	while (split > 0 && isInputMessage(replay[split - 1]!)) split--;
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
