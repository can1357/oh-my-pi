/** Maps omp's per-step transcript onto one stateful agy turn. */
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
	ToolResultMessage,
	UserContentBlock,
	UserMessage,
} from "../../types";
import { flattenFallbackMediaBlocks } from "../vision-guard";
import type { McpContent, McpToolOutput } from "./mcp-bridge";
import lateToolResultTemplate from "./late-tool-result.md" with { type: "text" };
import resumeTurnTemplate from "./resume-turn.md" with { type: "text" };
import toolResultBlockTemplate from "./tool-result-block.md" with { type: "text" };
import toolResultReferenceTemplate from "./tool-result-reference.md" with { type: "text" };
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
/** Native store high-water marks recorded when a parked ledger was committed. */
export interface LedgerCheckpoint {
	checkpoint: AntigravityCliCheckpoint;
	digest: string;
}

/** The leading transcript represented by the live conversation, one entry per message. */
export interface Ledger {
	entries: LedgerEntry[];
	pendingToolCallId?: string;
	bound?: LedgerCheckpoint;
	/** Owning omp session id recorded when the ledger was written; only that session may resume in place. */
	ownerSessionId?: string;
}

/** New user-side input for agy. */
export type InputMessage = UserMessage | DeveloperMessage;

/** Checkpoint bound and trailing messages for a side request forking a parked ledger. */
export interface LedgerFork extends LedgerCheckpoint {
	replay: Message[];
}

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

/**
 * Checkpoint bound and trailing messages for a side request that arrived while the saved
 * conversation was parked on a tool call, or after the tool result was delivered before the
 * next ledger commit. Requires the checkpoint recorded when the parked ledger was committed:
 * truncating the fork to that bound ensures the fork ends at `ledger.entries.length` (dropping
 * any steered tool result or partial turn written to the live store afterwards), so replaying
 * only `replay` neither loses the prefix nor duplicates post-park steps. Returns undefined
 * without a recorded park checkpoint, when the prefix no longer holds, or when the tail is a
 * plain resume.
 */
export function ledgerForkReplay(messages: readonly Message[], ledger: Ledger | undefined): LedgerFork | undefined {
	if (!ledger || ledger.pendingToolCallId === undefined || !ledger.bound) return undefined;
	if (messages.length <= ledger.entries.length) return undefined;
	if (!ledger.entries.every((entry, index) => holds(entry, messages[index]!))) return undefined;
	const tail = messages.slice(ledger.entries.length);
	const first = tail[0]!;
	if (
		first.role === "toolResult" &&
		first.toolCallId === ledger.pendingToolCallId &&
		tail.slice(1).every(isInputMessage)
	)
		return undefined;
	return { ...ledger.bound, replay: tail };
}

/**
 * Reuse only a visible prefix the live conversation holds; otherwise fork a recorded turn end or reseed.
 * `recordedLedger` looks up a conversation's ledger, which still vouches for a checkpoint after local elisions
 * changed the visible messages its digest covers.
 * `hasConversation` skips checkpoints whose conversation store is no longer available on disk; it is asked
 * newest candidate first and only until one store answers, so older conversations are never probed needlessly.
 */
export function planTurn(
	messages: readonly Message[],
	ledger: Ledger | undefined,
	recordedLedger?: (conversationId: string) => Ledger | undefined,
	hasConversation?: (conversationId: string) => boolean,
): TurnPlan {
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
	const candidates: { payload: AntigravityCliPayload; checkpoint: AntigravityCliCheckpoint; replayStart: number }[] =
		[];
	const prefixes = new Map<string, LedgerPrefix>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint) continue;
		hash ??= new Bun.CryptoHasher("sha256");
		while (hashed <= index) updateTranscriptHash(hash, messages[hashed++]!);
		if (hash.copy().digest("hex") !== payload.digest) {
			let prefix = prefixes.get(payload.conversationId);
			if (!prefix) {
				prefix = { entries: recordedLedger?.(payload.conversationId)?.entries ?? [], held: 0 };
				prefixes.set(payload.conversationId, prefix);
			}
			if (prefix.entries[index]?.turnDigest !== payload.digest || !holdsThrough(prefix, messages, index)) continue;
		}
		candidates.push({ payload, checkpoint: payload.checkpoint, replayStart: hashed });
	}
	// Store availability is probed from the newest transcript-valid checkpoint backwards and stops at the
	// first store still on disk, so a usable newest checkpoint never lists account directories for every
	// older conversation.
	for (let index = candidates.length - 1; index >= 0; index--) {
		const { payload, checkpoint, replayStart } = candidates[index]!;
		if (hasConversation && !hasConversation(payload.conversationId)) continue;
		return {
			kind: "restore",
			conversationId: payload.conversationId,
			digest: payload.digest,
			checkpoint,
			replay: messages.slice(replayStart),
		};
	}
	return { kind: "fresh", replay: [...messages] };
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

/** A recorded ledger and how many of its leading entries the visible messages are known to match. */
interface LedgerPrefix {
	readonly entries: readonly LedgerEntry[];
	held: number;
}

/** Whether the entries through `end` match, checking only those no earlier checkpoint reached. */
function holdsThrough(prefix: LedgerPrefix, messages: readonly Message[], end: number): boolean {
	while (prefix.held <= end && holds(prefix.entries[prefix.held]!, messages[prefix.held]!)) prefix.held++;
	return prefix.held > end;
}

/**
 * Replay earlier turns as labelled history, then send trailing input directly. A replay without
 * trailing input was rebuilt mid-turn (e.g. by compaction), so it asks agy to resume that turn.
 * Reject oversized replay instead of letting agy silently truncate its tail.
 */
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
		if (split === replay.length) blocks.push({ type: "text", text: prompt.render(resumeTurnTemplate, {}) });
	}
	for (const message of replay.slice(split)) {
		if (isInputMessage(message)) blocks.push(...inputBlocks(message));
	}
	let bytes = 0;
	for (const block of blocks) {
		if (block.type === "text") bytes += Buffer.byteLength(block.text, "utf8") + 2;
	}
	if (bytes > REPLAY_TEXT_LIMIT) {
		throw AIError.attach(
			new Error(
				`Antigravity CLI conversation replay is ${bytes} bytes, above the ${REPLAY_TEXT_LIMIT}-byte limit. Compact the conversation or start a new session; the prompt was not sent.`,
			),
			AIError.create(AIError.Flag.ContextOverflow),
		);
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
