/** Maps omp's per-step transcript onto one stateful agy turn. */
import { isRecord, logger, prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { matchesShakenText } from "@oh-my-pi/pi-utils/shake-text";
import { PROVIDER_IMAGE_OMISSION_TEXT, parseProviderImageOmission } from "../../images/shared";
import type {
	AntigravityCliCheckpoint,
	AssistantMessage,
	DeveloperMessage,
	ImageContent,
	Message,
	ToolCall,
	ToolResultMessage,
	UserContentBlock,
	UserMessage,
} from "../../types";
import { ToolCallIndex } from "../transform-messages";
import { flattenFallbackMediaBlocks } from "../vision-guard";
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
	/** Source positions not delivered in full, including projected assistant replies. */
	omitted?: ReadonlySet<number>;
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
			omitted?: readonly number[];
			replay: Message[];
	  }
	| { kind: "fresh"; replay: Message[] };

/** Reuse only a visible prefix the live conversation holds; otherwise fork a recorded turn end or reseed. */
export function planTurn(messages: readonly Message[], ledger: Ledger | undefined): TurnPlan {
	if (
		ledger &&
		messages.length > ledger.entries.length &&
		ledger.entries.every((entry, index) => {
			const message = messages[index]!;
			// An elision can rely on a native copy only if the replay actually delivered it.
			if (!ledger.omitted?.has(index)) return holds(entry, message);
			if (requiresDelivery(message)) return false;
			if (message.role === "assistant" || (message.role === "toolResult" && message.prunedAt !== undefined))
				return holds(entry, message);
			return entry.digest === transcriptDigest([message]);
		})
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
		if (payload.omitted?.some(i => i >= index || !messages[i] || requiresDelivery(messages[i]))) continue;
		const prefix = messages.slice(0, index + 1);
		const digest =
			payload.replayVersion === 2
				? transcriptDigest(prefix, payload.omitted && new Set(payload.omitted))
				: transcriptDigest(prefix, undefined, true);
		if (digest !== payload.digest) continue;
		return {
			kind: "restore",
			conversationId: payload.conversationId,
			digest: payload.digest,
			checkpoint: payload.checkpoint,
			omitted: payload.omitted,
			replay: messages.slice(index + 1),
		};
	}
	return { kind: "fresh", replay: [...messages] };
}

/** Fingerprint model-visible ordered content, excluding timestamps, usage and presentation metadata. */
export function transcriptDigest(
	messages: readonly Message[],
	omitted?: ReadonlySet<number>,
	legacyMedia = false,
): string {
	const hash = new Bun.SHA256();
	for (const [index, message] of messages.entries()) {
		hash.update(stableStringifyJson(messageContent(message, legacyMedia, omitted?.has(index))));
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

interface ReplayGroup {
	indices: number[];
	required: boolean;
	results?: Map<number, ToolCall>;
}

function isRequiredInput(message: Message): boolean {
	return message.role === "user" || (message.role === "developer" && !message.jobResult);
}

function requiresDelivery(message: Message): boolean {
	return message.role === "toolResult" ? carriesAnswer(message) : isRequiredInput(message);
}

function carriesAnswer(result: ToolResultMessage, call?: ToolCall): boolean {
	if (result.attribution === "user") return true;
	const details = result.details;
	if (isRecord(details)) {
		if (details.__synthetic === true && details.executed === false) return false;
		if (isRecord(details.cfg) && (details.cfg.outcome === "declined" || details.cfg.outcome === "applied"))
			return true;
	}
	// An approval denial is recorded as a tool error without separate decision metadata.
	if (result.toolName !== "ask" && call?.name !== "ask") return result.isError;
	// Invalid forms have no answers. Interrupted submissions can carry text without structured details.
	return (
		!isRecord(details) ||
		!Array.isArray(details.answers) ||
		details.answers.length > 0 ||
		(Array.isArray(details.notes) && details.notes.length > 0)
	);
}

/** The agent loop executes complete calls under both end_turn and tool_use. */
function canHavePendingCalls(message: AssistantMessage): boolean {
	return message.stopReason === "stop" || message.stopReason === "toolUse";
}

/** Pair in transcript order. A future provider switch must not change the owner of an earlier result. */
function replayGroups(messages: readonly Message[], split: number, hasRequest: boolean): ReplayGroup[] {
	const calls = new ToolCallIndex<{ group: ReplayGroup; call: ToolCall }>();
	const groups: ReplayGroup[] = [];
	const batches = new Map<string, ReplayGroup>();
	let afterSummary = false;
	for (const [index, message] of messages.entries()) {
		if (message.role === "toolResult") {
			const match = calls.claim(message.toolCallId);
			if (match) {
				const { group, call } = match;
				group.indices.push(index);
				(group.results ??= new Map()).set(index, call);
				const owner = messages[group.indices[0]!]!;
				const continuing =
					index === split - 1 &&
					owner.role === "assistant" &&
					owner.stopReason !== "error" &&
					owner.stopReason !== "aborted";
				if (continuing) group.required = true;
			} else if (carriesAnswer(message) || afterSummary) {
				// Handoff can fold a call into the summary before its result arrives.
				groups.push({ indices: [index], required: carriesAnswer(message) || index === split - 1 });
			}
			continue;
		}
		if (isInputMessage(message)) {
			if (message.role === "user" && message.historyRewriteAt !== undefined) afterSummary = true;
			groups.push({
				indices: [index],
				required: isRequiredInput(message) || (!hasRequest && index === messages.length - 1),
			});
			continue;
		}
		afterSummary = false;
		const payload = message.providerPayload;
		// A job preview can insert a user-role image between siblings. Only the native batch ID links them.
		const key = payload?.type === "antigravityCli" ? payload.toolBatch : undefined;
		let group = key ? batches.get(key) : undefined;
		if (!group) {
			group = { indices: [], required: false };
			groups.push(group);
			if (key) batches.set(key, group);
		}
		group.indices.push(index);
		// A side question can arrive after one native sibling has completed but before the next one returns.
		if (canHavePendingCalls(message) && index === split - 1 && split < messages.length && group.results)
			group.required = true;
		for (const call of message.content) {
			if (call.type === "toolCall") calls.add(message.api, call.id, { group, call });
		}
	}
	return groups;
}

function projectReply(message: AssistantMessage, calls?: ReadonlySet<string>): ContentBlock[] | undefined {
	const content = message.content.filter(
		part => part.type === "text" || part.type === "image" || (part.type === "toolCall" && calls?.has(part.id)),
	);
	if (content.length === message.content.length) return undefined;
	return content.length ? historyBlocks({ ...message, content }) : [];
}

/** Keep visible dialogue independently of the tool calls that share an assistant message. */
function selectReplay(
	replay: readonly Message[],
	parts: ContentBlock[][],
	groups: ReplayGroup[],
	split: number,
	framing: number,
	onOmit?: (index: number) => void,
): { bare: boolean; note?: ContentBlock } {
	const selected = new Map<number, ContentBlock[]>();
	const projected = new Set<number>();
	const splitDecisions: ReplayGroup[] = [];
	let keptBytes = framing;
	let fullBytes = framing;
	let fullCount = 0;
	let requiresHistory = false;
	for (const group of groups) {
		let answered: Set<string> | undefined;
		let pinned: Set<string> | undefined;
		if (group.results) {
			answered = new Set();
			pinned = group.required ? answered : new Set();
			for (const [index, call] of group.results) {
				answered.add(call.id);
				const result = replay[index]!;
				if (!group.required && result.role === "toolResult" && carriesAnswer(result, call)) pinned.add(call.id);
			}
			if (pinned.size && pinned.size < answered.size) splitDecisions.push(group);
		}
		for (const index of group.indices) {
			const message = replay[index]!;
			let minimum: ContentBlock[] | undefined;
			if (message.role === "assistant") {
				const full = projectReply(message, answered);
				if (full) {
					parts[index] = full;
					projected.add(index);
				}
				minimum = pinned?.size === answered?.size ? parts[index] : (projectReply(message, pinned) ?? parts[index]);
				if (full && canHavePendingCalls(message) && group.indices.at(-1) === split - 1 && split < replay.length) {
					const content = message.content.filter(
						part =>
							part.type === "text" ||
							part.type === "image" ||
							(part.type === "toolCall" && typeof part.id === "string" && part.id),
					);
					if (content.some(part => part.type === "toolCall" && !answered?.has(part.id))) {
						parts[index] = historyBlocks({ ...message, content }, "assistant", answered ?? new Set());
						if (content.length === message.content.length) projected.delete(index);
					}
				}
			} else if (message.role === "toolResult") {
				const call = group.results?.get(index);
				if (!call) parts[index] = historyBlocks(message, "stale-tool-result");
				if (group.required || (call && pinned?.has(call.id))) minimum = parts[index];
			} else if (group.required) minimum = parts[index];
			if (parts[index]!.length) {
				fullCount++;
				fullBytes += textBytes(parts[index]!);
			}
			if (!minimum?.length) continue;
			selected.set(index, minimum);
			keptBytes += textBytes(minimum);
			if (index < split) requiresHistory = true;
		}
	}

	// Only the decimal count varies. A full projection needs no omission notice.
	const noteBytes = textBytes([omissionBlock(1)]) - 1;
	const total = (size: number, count: number) => size + (count ? noteBytes + String(count).length : 0);
	if (fullCount === replay.length && fullBytes <= REPLAY_TEXT_LIMIT) {
		for (const index of projected) onOmit?.(index);
		return { bare: false };
	}
	const required = total(keptBytes, replay.length - selected.size);
	const bare = required > REPLAY_TEXT_LIMIT;
	if (bare && (split === replay.length || requiresHistory)) throw oversizedActiveReplay(required);

	function include(group: ReplayGroup): void {
		// Even a required batch can have optional arguments for calls still in flight.
		let extra = 0;
		let restored = 0;
		for (const index of group.indices) {
			const blocks = parts[index]!;
			if (!blocks.length) continue;
			const prior = selected.get(index);
			if (prior === blocks) continue;
			extra += textBytes(blocks) - (prior ? textBytes(prior) : 0);
			if (!prior) restored++;
		}
		if (
			(!extra && !restored) ||
			total(keptBytes + extra, replay.length - selected.size - restored) > REPLAY_TEXT_LIMIT
		)
			return;
		for (const index of group.indices) if (parts[index]!.length) selected.set(index, parts[index]!);
		keptBytes += extra;
	}

	if (!bare) {
		// Prefer the evidence that accompanied a decision over unrelated output.
		for (let i = splitDecisions.length - 1; i >= 0; i--) include(splitDecisions[i]!);
		const activeStart = groups.findLastIndex(group => {
			const index = group.indices[0]!;
			const message = replay[index]!;
			return index < split && message.role === "user" && !message.steering;
		});
		// A job delivered with the request can be the reason for the investigation.
		let trigger: ReplayGroup | undefined;
		for (let i = activeStart + 1; i < groups.length; i++) {
			const group = groups[i]!;
			const message = replay[group.indices[0]!]!;
			if (!isInputMessage(message)) break;
			if (message.role === "developer" && message.jobResult) trigger = group;
		}
		if (trigger) include(trigger);
		for (let i = groups.length - 1; i > activeStart; i--) {
			const group = groups[i]!;
			if (group.results) include(group);
		}
		for (let i = groups.length - 1; i >= 0; i--) include(groups[i]!);
	}
	const omitted = replay.length - selected.size;
	for (let index = 0; index < replay.length; index++) {
		const kept = selected.get(index);
		if (kept !== parts[index] || projected.has(index)) onOmit?.(index);
		parts[index] = kept ?? [];
	}
	logger.debug("Antigravity CLI bounded replay", { omitted, kept: selected.size });
	return { bare, note: !bare && omitted ? omissionBlock(omitted) : undefined };
}

/** Budget the whole ACP prompt, including any tool result delivered ahead of steering. Omission positions are relative to the replay. */
export function replayPrompt(
	replay: readonly Message[],
	onOmit?: (index: number) => void,
	prefix?: readonly ContentBlock[],
): ContentBlock[] {
	let split = replay.length;
	while (split > 0 && isInputMessage(replay[split - 1]!)) split--;
	const hasRequest = prefix !== undefined || (split < replay.length && replay.findLastIndex(isRequiredInput) >= split);
	const open: ContentBlock | undefined = split
		? { type: "text", text: prompt.render(transcriptTemplate, {}) }
		: undefined;
	const close: ContentBlock = { type: "text", text: "</conversation-checkpoint>" };
	const resume = split > 0 && split === replay.length ? resumeTurnBlock() : undefined;
	const reserved = prefix ? textBytes(prefix) : 0;
	const framing = reserved + (open ? textBytes([open, close]) + (resume ? textBytes([resume]) : 0) : 0);
	let bytes = framing;
	let inputBytes = 0;
	const parts = replay.map((message, index) => {
		const direct = index >= split && isInputMessage(message);
		const blocks = direct ? inputBlocks(message) : historyBlocks(message);
		const size = textBytes(blocks);
		bytes += size;
		if (direct && (isRequiredInput(message) || (!hasRequest && index === replay.length - 1))) inputBytes += size;
		return blocks;
	});
	if (inputBytes > REPLAY_TEXT_LIMIT) throw oversizedInput(inputBytes);
	if (reserved + inputBytes > REPLAY_TEXT_LIMIT) throw oversizedActiveReplay(reserved + inputBytes);

	const selection =
		bytes > REPLAY_TEXT_LIMIT
			? selectReplay(replay, parts, replayGroups(replay, split, hasRequest), split, framing, onOmit)
			: undefined;
	let note = selection?.note;
	const blocks: ContentBlock[] = prefix ? [...prefix] : [];
	if (open && !selection?.bare) blocks.push(open);
	for (let i = 0; i < split; i++) {
		if (!parts[i]!.length && note) {
			blocks.push(note);
			note = undefined;
		}
		blocks.push(...parts[i]!);
	}
	if (note) blocks.push(note);
	if (open && !selection?.bare) blocks.push(close);
	if (resume) blocks.push(resume);
	for (let i = split; i < parts.length; i++) blocks.push(...parts[i]!);
	return blocks;
}

function oversizedInput(bytes: number): Error {
	return new Error(
		`Antigravity CLI input is ${bytes} bytes, over the ${REPLAY_TEXT_LIMIT}-byte replay limit. Shorten it or use another model; the prompt was not sent.`,
	);
}

function resumeTurnBlock(): ContentBlock {
	return { type: "text", text: prompt.render(resumeTurnTemplate, {}) };
}

function omissionBlock(count: number): ContentBlock {
	return { type: "text", text: prompt.render(omittedHistoryTemplate, { count }) };
}

function oversizedActiveReplay(bytes: number): Error {
	return new Error(
		`Antigravity CLI required context is ${bytes} bytes, over the ${REPLAY_TEXT_LIMIT}-byte replay limit. Compact the conversation or shorten the request; the prompt was not sent.`,
	);
}

function historyBlocks(
	message: Message,
	tag: string = message.role === "toolResult" ? "tool_result" : message.role,
	answered?: ReadonlySet<string>,
): ContentBlock[] {
	const attrs =
		message.role === "toolResult"
			? ` id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(message.toolName)} error=${message.isError}`
			: "";
	const blocks: ContentBlock[] = [{ type: "text", text: `<${tag}${attrs}>` }];
	if (typeof message.content === "string") blocks.push({ type: "text", text: message.content });
	else
		for (const part of replayContent(message)) {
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
				case "toolCall": {
					const callTag = answered && !answered.has(part.id) ? "pending_tool_call" : "tool_call";
					blocks.push({
						type: "text",
						text: `<${callTag} id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>${stableStringifyJson(part.arguments)}</${callTag}>`,
					});
					break;
				}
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
	for (const part of flattenFallbackMediaBlocks(result.content)) {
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

function contentBlocks(content: string | readonly UserContentBlock[]): ContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return flattenFallbackMediaBlocks(content).map(part =>
		part.type === "text"
			? { type: "text", text: part.text }
			: { type: "image", data: part.data, mimeType: part.mimeType },
	);
}

function replayContent(message: Message) {
	if (message.role === "assistant") return message.content;
	if (typeof message.content === "string") return [{ type: "text" as const, text: message.content }];
	return flattenFallbackMediaBlocks(message.content);
}

function messageContent(message: Message, legacyMedia: boolean, omitThinking = false): unknown {
	const content =
		typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: (legacyMedia ? message.content : replayContent(message)).flatMap((part): unknown[] => {
					switch (part.type) {
						case "text":
							return [{ type: part.type, text: part.text }];
						case "image":
							return [{ type: part.type, data: part.data, mimeType: part.mimeType }];
						case "thinking":
							return omitThinking ? [] : [{ type: part.type, thinking: part.thinking }];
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
	for (const part of replayContent(message)) {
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
