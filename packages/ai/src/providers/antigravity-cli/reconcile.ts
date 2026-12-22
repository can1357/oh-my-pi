/** Maps omp's per-step transcript onto one stateful agy turn. */
import { resolveReplayByteLimit } from "@oh-my-pi/pi-catalog/compat/request-size";
import { prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { matchesShakenText } from "@oh-my-pi/pi-utils/shake-text";
import * as AIError from "../../error";
import { PROVIDER_IMAGE_OMISSION_TEXT, parseProviderImageOmission } from "../../images/shared";
import type {
	AntigravityCliCheckpoint,
	AntigravityCliPayload,
	DeveloperMessage,
	ImageContent,
	Message,
	Model,
	ToolResultMessage,
	UserContentBlock,
	UserMessage,
} from "../../types";
import { isInbandToolResult } from "../../utils/block-symbols";
import { flattenFallbackMediaBlocks } from "../vision-guard";
import type { McpContent, McpToolOutput } from "./mcp-bridge";
import lateToolResultTemplate from "./late-tool-result.md" with { type: "text" };
import resumeTurnTemplate from "./resume-turn.md" with { type: "text" };
import toolResultBlockTemplate from "./tool-result-block.md" with { type: "text" };
import toolResultReferenceTemplate from "./tool-result-reference.md" with { type: "text" };
import transcriptTemplate from "./transcript.md" with { type: "text" };

type LedgerPart = { type: "text"; text: string } | { type: "thinking" | "image" | "toolCall"; value: string };

const TEXT_BLOCK_FRAMING_BYTES = 2;

function replayTextBytes(block: ContentBlock): number {
	return block.type === "text" ? Buffer.byteLength(block.text, "utf8") + TEXT_BLOCK_FRAMING_BYTES : 0;
}

/** A local refusal, before ACP receives a prompt. Only older history can be compacted. */
export class ReplayTextLimitError extends Error {
	static readonly classification = "Antigravity CLI conversation replay";
	static readonly irreducible = "Antigravity CLI conversation replay: live input";

	constructor(
		bytes: number,
		limit: number,
		readonly compactable: boolean,
	) {
		const remedy = compactable
			? "Compact older history or start a new session"
			: "Shorten the current request or tool output";
		super(
			`${ReplayTextLimitError.classification} is ${bytes} bytes, above the ${limit}-byte limit. ${remedy}; the prompt was not sent.`,
		);
	}

	static isRejection(message: AssistantMessage): boolean {
		return (
			message.api === "antigravity-acp" &&
			message.errorStatus === undefined &&
			(message.errorClassificationMessage === ReplayTextLimitError.classification ||
				message.errorClassificationMessage === ReplayTextLimitError.irreducible) &&
			AIError.isContextOverflow(message)
		);
	}
}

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
	return reusableTurn(messages, ledger) ?? { kind: "fresh", replay: [...messages] };
}

function reusableTurn(
	messages: readonly Message[],
	ledger: Ledger | undefined,
): Exclude<TurnPlan, { kind: "fresh" }> | undefined {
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

	// Hash only through the last checkpoint. Finalize copies so later prefixes retain the earlier bytes.
	let hash: Bun.CryptoHasher | undefined;
	let hashed = 0;
	let latest: AntigravityCliPayload | undefined;
	let replayStart = 0;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint) continue;
		hash ??= new Bun.CryptoHasher("sha256");
		while (hashed <= index) updateTranscriptHash(hash, messages[hashed++]!);
		if (hash.copy().digest("hex") !== payload.digest) continue;
		latest = payload;
		replayStart = hashed;
	}
	if (!latest?.checkpoint) return { kind: "fresh", replay: [...messages] };
	return {
		kind: "restore",
		conversationId: latest.conversationId,
		digest: latest.digest,
		checkpoint: latest.checkpoint,
		replay: messages.slice(replayStart),
	};
}

function updateTranscriptHash(hash: Bun.SHA256 | Bun.CryptoHasher, message: Message): void {
	hash.update(stableStringifyJson(messageContent(message)));
	hash.update("\n");
}

/** The agy conversation the newest Antigravity CLI step ran in. */
export function latestConversationId(messages: readonly Message[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "assistant" && message.providerPayload?.type === "antigravityCli") {
			return message.providerPayload.conversationId;
		}
	}
	return undefined;
}

/** Fingerprint model-visible ordered content, excluding timestamps, usage and presentation metadata. */
export function transcriptDigest(messages: readonly Message[]): string {
	const hash = new Bun.SHA256();
	for (const message of messages) updateTranscriptHash(hash, message);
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
		if (message.compactedAt !== undefined) return true;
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
 * Replay earlier turns as labelled history, then send trailing input directly. A replay without
 * trailing input was rebuilt mid-turn (e.g. by compaction), so it asks agy to resume that turn.
 * Reject oversized replay instead of letting agy silently truncate its tail.
 */
export function replayPrompt(replay: readonly Message[], model: Model): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	const { bytes, inputBytes } = measureReplay(replay, blocks);
	const limit = resolveReplayByteLimit(model);
	if (limit !== undefined && bytes > limit) {
		// Summary callers can shrink even a single input. Main turns must keep the live request intact.
		throw AIError.attach(
			new ReplayTextLimitError(bytes, limit, inputBytes <= limit),
			AIError.create(AIError.Flag.ContextOverflow),
		);
	}
	return blocks;
}

/** A live resume sends input directly. Only fresh and restored turns go through replayPrompt. */
export function exceedsReplayTextLimit(messages: readonly Message[], model: Model, ledger?: Ledger): boolean {
	const limit = resolveReplayByteLimit(model);
	if (limit === undefined) return false;
	const plan = reusableTurn(messages, ledger);
	return plan?.kind !== "resume" && measureReplay(plan?.replay ?? messages).bytes > limit;
}

function measureReplay(replay: readonly Message[], blocks?: ContentBlock[]): { bytes: number; inputBytes: number } {
	let split = replay.length;
	let hasToolTail = false;
	// In-band results travel as direct input, but still need the call and request in the checkpoint.
	while (split > 0 && isInputMessage(replay[split - 1]!)) {
		split--;
		hasToolTail ||= isInbandToolResult(replay[split]);
	}
	hasToolTail ||= replay[split - 1]?.role === "toolResult";
	let bytes = 0;
	let inputBytes = 0;
	function append(block: ContentBlock): void {
		blocks?.push(block);
		const size = replayTextBytes(block);
		bytes += size;
		inputBytes += size;
	}
	if (split > 0) {
		append({ type: "text", text: prompt.render(transcriptTemplate, {}) });
		const checkpointBytes = bytes;
		let requestBytes = 0;
		for (let index = 0; index < split; index++) {
			const message = replay[index]!;
			// A new tool round replaces the previous exchange, not the request that started it.
			if (hasToolTail && message.role === "assistant") {
				// A call can end with "stop". In-band encoding replaces the call with text but marks its result.
				const toolRound =
					message.stopReason === "toolUse" ||
					isInbandToolResult(replay[index + 1]) ||
					message.content.some(part => part.type === "toolCall");
				if (!toolRound) requestBytes = 0;
				inputBytes = checkpointBytes + requestBytes;
			}
			const start = bytes;
			const tag = message.role === "toolResult" ? "tool_result" : message.role;
			const attrs =
				message.role === "toolResult"
					? ` id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(message.toolName)} error=${message.isError}`
					: "";
			append({ type: "text", text: `<${tag}${attrs}>` });
			if (typeof message.content === "string") append({ type: "text", text: message.content });
			else
				for (const part of message.content) {
					switch (part.type) {
						case "text":
							append({ type: "text", text: part.text });
							break;
						case "image":
							append({ type: "image", data: part.data, mimeType: part.mimeType });
							break;
						case "thinking":
							append({ type: "text", text: `<thinking>${part.thinking}</thinking>` });
							break;
						case "toolCall":
							append({
								type: "text",
								text: `<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>${stableStringifyJson(part.arguments)}</tool_call>`,
							});
							break;
					}
				}
			append({ type: "text", text: `</${tag}>` });
			if (hasToolTail && isInputMessage(message) && !isInbandToolResult(message)) requestBytes += bytes - start;
		}
		append({ type: "text", text: "</conversation-checkpoint>" });
		if (split === replay.length) append({ type: "text", text: prompt.render(resumeTurnTemplate, {}) });
	}
	if (!hasToolTail) inputBytes = 0;
	for (let index = split; index < replay.length; index++) {
		const message = replay[index]!;
		if (isInputMessage(message)) {
			for (const block of inputBlocks(message)) append(block);
		}
	}
	return { bytes, inputBytes };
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
