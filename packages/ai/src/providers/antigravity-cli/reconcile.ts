/** Maps omp's per-step transcript onto one stateful agy turn. */
import { createHash } from "node:crypto";
import { prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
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
import type { McpContent, McpToolOutput } from "./mcp-bridge";
import lateToolResultTemplate from "./late-tool-result.md" with { type: "text" };
import toolResultBlockTemplate from "./tool-result-block.md" with { type: "text" };
import toolResultReferenceTemplate from "./tool-result-reference.md" with { type: "text" };
import transcriptTemplate from "./transcript.md" with { type: "text" };

type ClampedPart = { type: "text"; text: string } | { type: "image"; digest: string };

interface ImageClampingState {
	metaDigest: string;
	parts: ClampedPart[];
	imageCount: number;
	omittedImages: number | "all";
}

/** What the live conversation received for one transcript message. */
export interface LedgerEntry {
	digest: string;
	/** Set for tool results: omp may prune them later while agy keeps the original. */
	toolCallId: string | undefined;
	/** Set when the message carried images: provider image-budget clamping may omit them later. */
	imageClamping?: ImageClampingState;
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
	const hash = createHash("sha256");
	for (const message of messages) {
		hash.update(stableStringifyJson(messageContent(message)));
		hash.update("\n");
	}
	return hash.digest("hex");
}

/** Record `messages` as the transcript the live conversation now holds. */
export function ledgerEntries(messages: readonly Message[]): LedgerEntry[] {
	return messages.map(message => {
		const clamping = extractImageClampingState(message);
		return {
			digest: transcriptDigest([message]),
			toolCallId: message.role === "toolResult" ? message.toolCallId : undefined,
			...(clamping?.imageCount ? { imageClamping: clamping } : {}),
		};
	});
}

/**
 * Whether the live conversation still represents `message`. Tool-result pruning and provider
 * image-budget clamping only elide content agy already received, so those elisions keep the
 * live conversation intact instead of forcing a fresh full-history replay.
 */
function holds(entry: LedgerEntry, message: Message): boolean {
	if (message.role === "toolResult" && message.prunedAt !== undefined && message.toolCallId === entry.toolCallId)
		return true;
	if (entry.digest === transcriptDigest([message])) return true;
	const prior = entry.imageClamping;
	if (!prior) return false;
	const current = extractImageClampingState(message);
	if (!current || current.metaDigest !== prior.metaDigest) return false;
	const dropped = countRemovedImages(current.parts, prior.parts);
	if (dropped === undefined || dropped <= 0) return false;
	if (current.omittedImages === "all") return current.imageCount === 0;
	return typeof prior.omittedImages === "number" && current.omittedImages === prior.omittedImages + dropped;
}
/** Replay earlier turns as labelled text and image blocks, then send trailing input directly. */
export function replayPrompt(replay: readonly Message[]): ContentBlock[] {
	let split = replay.length;
	while (split > 0 && isInputMessage(replay[split - 1]!)) split--;
	const blocks: ContentBlock[] = [];
	if (split > 0) {
		blocks.push({ type: "text", text: prompt.render(transcriptTemplate, {}) });
		for (const message of replay.slice(0, split)) {
			const tag = message.role === "toolResult" ? "tool_result" : message.role;
			const attrs =
				message.role === "toolResult"
					? ` id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(message.toolName)} error=${message.isError}`
					: "";
			blocks.push({ type: "text", text: `<${tag}${attrs}>` });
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
		}
		blocks.push({ type: "text", text: "</conversation-checkpoint>" });
	}
	for (const message of replay.slice(split)) {
		if (isInputMessage(message)) blocks.push(...inputBlocks(message));
	}
	return blocks;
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
function extractImageClampingState(message: Message): ImageClampingState | undefined {
	if (message.role !== "user" && message.role !== "developer" && message.role !== "toolResult") return undefined;
	if (!Array.isArray(message.content)) return undefined;
	let imageCount = 0;
	const parts: ClampedPart[] = [];
	for (const part of message.content) {
		if (part.type === "image") {
			imageCount++;
			parts.push({
				type: "image",
				digest: createHash("sha256")
					.update(stableStringifyJson({ data: part.data, mimeType: part.mimeType }))
					.digest("hex"),
			});
		} else if (part.type === "text") {
			parts.push({ type: "text", text: part.text });
		}
	}
	let start = 0;
	let end = parts.length;
	let omittedImages: number | "all" = 0;
	const last = parts[end - 1];
	if (imageCount === 0 && last?.type === "text" && last.text === PROVIDER_IMAGE_OMISSION_TEXT) {
		omittedImages = "all";
		end--;
	} else {
		let summed = 0;
		while (end > start) {
			const tail = parts[end - 1]!;
			const count = tail.type === "text" ? parseProviderImageOmission(tail.text) : undefined;
			if (count === undefined) break;
			summed += count;
			end--;
		}
		while (start < end) {
			const head = parts[start]!;
			const count = head.type === "text" ? parseProviderImageOmission(head.text) : undefined;
			if (count === undefined) break;
			summed += count;
			start++;
		}
		omittedImages = summed;
	}
	const meta =
		message.role === "toolResult"
			? { role: message.role, toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError }
			: { role: message.role };
	return {
		metaDigest: createHash("sha256").update(stableStringifyJson(meta)).digest("hex"),
		parts: start === 0 && end === parts.length ? parts : parts.slice(start, end),
		imageCount,
		omittedImages,
	};
}

/** Count images removed from `original` to reach `candidate`, or `undefined` if any text or retained image moved/changed. */
function countRemovedImages(candidate: readonly ClampedPart[], original: readonly ClampedPart[]): number | undefined {
	let c = 0;
	let dropped = 0;
	for (const orig of original) {
		const cur = candidate[c];
		if (orig.type === "text") {
			if (cur?.type !== "text" || cur.text !== orig.text) return undefined;
			c++;
		} else if (cur?.type === "image" && cur.digest === orig.digest) {
			c++;
		} else {
			dropped++;
		}
	}
	return c === candidate.length ? dropped : undefined;
}
