/** Maps omp's per-step transcript onto one stateful agy turn. */
import { createHash } from "node:crypto";
import { prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import type {
	AntigravityCliCheckpoint,
	DeveloperMessage,
	ImageContent,
	Message,
	Model,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "../../types";
import { dropsForeignThinking } from "../transform-messages";
import lateToolResultTemplate from "./late-tool-result.md" with { type: "text" };
import toolResultImagesTemplate from "./tool-result-images.md" with { type: "text" };
import transcriptTemplate from "./transcript.md" with { type: "text" };

/** What the live conversation received for one transcript message. */
export interface LedgerEntry {
	digest: string;
	/** Set for tool results: omp may prune them later while agy keeps the original. */
	toolCallId: string | undefined;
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
	return messages.map(message => ({
		digest: transcriptDigest([message]),
		toolCallId: message.role === "toolResult" ? message.toolCallId : undefined,
	}));
}

/**
 * Whether the live conversation still represents `message`. Pruning only elides tool-result content
 * agy already received, so a pruned result still matches the original result of the same call.
 */
function holds(entry: LedgerEntry, message: Message): boolean {
	if (message.role === "toolResult" && message.prunedAt !== undefined && message.toolCallId === entry.toolCallId)
		return true;
	return entry.digest === transcriptDigest([message]);
}

/**
 * Replay earlier turns as labelled text and image blocks, then send trailing input directly.
 * Another model's thinking stays out where `target` drops it (`dropsForeignThinking`).
 */
export function replayPrompt(replay: readonly Message[], target: Model): ContentBlock[] {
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
							if (message.role === "assistant" && dropsForeignThinking(message, target)) break;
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

/**
 * The transcript agy replayed into a native conversation: the messages at `[from, to)`, for
 * `target`. A conversation created from a transcript replays all of it (`from` 0); one forked
 * from a checkpoint replays only what follows the checkpoint.
 */
export interface ConversationSeed {
	target: Model;
	from: number;
	to: number;
}

/**
 * Whether a native conversation built from `prefix` may hold thinking that `target` drops
 * (`dropsForeignThinking`). A turn the conversation's `seed` replayed holds its thinking only
 * where the seed's target kept it. Every other turn, which agy wrote in this conversation or
 * which a forked checkpoint carried, holds its thinking natively. An undefined `seed` counts
 * every turn's thinking as held.
 */
export function holdsDroppedThinking(
	prefix: readonly Message[],
	seed: ConversationSeed | undefined,
	target: Model,
): boolean {
	return prefix.some((message, index) => {
		if (message.role !== "assistant" || !message.content.some(part => part.type === "thinking")) return false;
		if (!dropsForeignThinking(message, target)) return false;
		if (seed === undefined || index < seed.from || index >= seed.to) return true;
		return !dropsForeignThinking(message, seed.target);
	});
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

/** Deliver MCP tool-result images as ACP prompt blocks because agy offloads MCP media to unexposed files. */
export function toolResultImagesPrompt(result: ToolResultMessage): ContentBlock[] {
	const images = result.content.filter((part): part is ImageContent => part.type === "image");
	if (images.length === 0) return [];
	return [
		{
			type: "text",
			text: prompt.render(toolResultImagesTemplate, {
				toolCallId: result.toolCallId,
				toolName: result.toolName,
				isError: result.isError,
			}),
		},
		...contentBlocks(images),
		{ type: "text", text: "</tool_result>" },
	];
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
