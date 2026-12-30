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
import { kTransientControl } from "../../utils/block-symbols";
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
/**
 * A transient developer row the live conversation holds, placed after `afterIndex` durable rows
 * (the rows {@link ledgerEntries} counts, durable developers included).
 * Only transient rows are recorded here: durable developers carry ledger entries, so a changed or
 * inserted durable row already fails the prefix walk. A recorded continuation row absent from a rebuilt
 * transcript is tolerated (agy already holds it); a dropped plan, vibe, or prewalk row forces a fresh
 * reseed (see {@link midPrefixDevelopers}); every other mismatch reseeds.
 */
export interface LedgerDeveloper {
	afterIndex: number;
	digest: string;
	/** Content parts, so a shaken developer note still matches the row agy holds (as {@link holds} allows for held entries). */
	parts: LedgerPart[];
	transient: NonNullable<DeveloperMessage[typeof kTransientControl]>;
}
/** The leading transcript represented by the live conversation, one entry per durable message. */
export interface Ledger {
	entries: LedgerEntry[];
	/** Transient developer rows held mid-prefix. */
	developers: LedgerDeveloper[];
	pendingToolCallId?: string;
	/** Owning omp session id recorded when the ledger was written; only that session may resume in place. */
	ownerSessionId?: string;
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

function transientControl(message: Message | undefined): DeveloperMessage[typeof kTransientControl] {
	return message?.role === "developer" ? message[kTransientControl] : undefined;
}

/**
 * Length of the durable prefix `entries` holds, walking raw messages and skipping transient
 * developers (they stay in the resume tail when new, and are tolerated mid-prefix only when
 * recorded — see {@link midPrefixDevelopers}). `-1` when an entry does not hold.
 */
function prefixLength(messages: readonly Message[], entries: readonly LedgerEntry[]): number {
	let index = 0;
	for (const entry of entries) {
		while (transientControl(messages[index])) index++;
		const message = messages[index++];
		if (!message || !holds(entry, message)) return -1;
	}
	return index;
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
	if (ledger) {
		// Agy holds exactly the ledger: durable entries in order, plus the transient
		// developers recorded mid-prefix. A rebuilt transcript that drops a recorded
		// continuation row resumes (agy already got it); one that drops a recorded plan,
		// vibe, or prewalk row (mode exited) reseeds fresh, bypassing checkpoint restore,
		// whose native history still holds the stale directive; one that inserts, reorders,
		// or changes a transient row mid-prefix, or touches any durable row, reseeds.
		const end = prefixLength(messages, ledger.entries);
		const developers = midPrefixDevelopers(messages, ledger);
		// A superseded plan/vibe/prewalk row forces fresh even when the walk also mismatches:
		// falling through could restore or resume a native history that still holds the stale
		// directive while the replacement never reaches it.
		if (developers === "dropped-mode-context" || developers === "mismatch-after-dropped-mode")
			return { kind: "fresh", replay: [...messages] };
		if (end >= 0 && end < messages.length && developers === "match") {
			const tail = messages.slice(end);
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
	}

	// Hash only through the last checkpoint. Finalize copies so later prefixes retain the earlier bytes.
	let hash: Bun.CryptoHasher | undefined;
	let legacy: Bun.CryptoHasher | undefined;
	let hashed = 0;
	const candidates: { payload: AntigravityCliPayload; checkpoint: AntigravityCliCheckpoint; replayStart: number }[] =
		[];
	const prefixes = new Map<string, LedgerPrefix>();
	let durable = 0;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		const durableIndex = durable;
		if (!transientControl(message)) durable++;
		if (message.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint) continue;
		hash ??= new Bun.CryptoHasher("sha256");
		for (; hashed <= index; hashed++) {
			const row = messages[hashed]!;
			const continuation = transientControl(row) === "continuation";
			// The legacy (raw) hash only differs from the first continuation row on.
			if (continuation) legacy ??= hash.copy();
			else updateTranscriptHash(hash, row);
			if (legacy) updateTranscriptHash(legacy, row);
		}
		// New digests count mode directives and exclude only continuation rows; legacy digests
		// (pre-transient-marking) included every row. Accept either so old checkpoints still
		// fork. A legacy match cannot resurrect a dropped or swapped directive: its digest
		// counted the mode rows as recorded.
		if (hash.copy().digest("hex") !== payload.digest && legacy?.copy().digest("hex") !== payload.digest) {
			let prefix = prefixes.get(payload.conversationId);
			if (!prefix) {
				const recorded = recordedLedger?.(payload.conversationId);
				prefix = {
					entries: recorded?.entries ?? [],
					developers: recorded?.developers ?? [],
					held: 0,
					scanned: 0,
				};
				prefixes.set(payload.conversationId, prefix);
			}
			if (prefix.entries[durableIndex]?.turnDigest !== payload.digest || !holdsThrough(prefix, messages, index)) continue;
			// Local elision tolerance must not bypass the transient-row check: a dropped plan, vibe,
			// or prewalk row still reseeds fresh, and a changed or inserted one mismatches.
			const throughCheckpoint: Ledger = {
				entries: prefix.entries.slice(0, durableIndex + 1),
				developers: prefix.developers.filter(row => row.afterIndex <= durableIndex),
			};
			if (midPrefixDevelopers(messages, throughCheckpoint) !== "match") continue;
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

/**
 * Fingerprint ordered content reproducible from the saved transcript. Mode directives
 * (plan/vibe/prewalk) count: they are not persisted, so a rebuilt slice that dropped or
 * swapped one hashes differently and cannot validate the checkpoint recorded under it,
 * even with no ledger after a session reload. Continuation rows alone are skipped (never
 * persisted and never change the mode already in the native history); durable developer
 * rows count as before. A continuation-only slice digests to the empty hash.
 */
export function transcriptDigest(messages: readonly Message[]): string {
	const hash = new Bun.SHA256();
	for (const message of messages) {
		if (transientControl(message) !== "continuation") updateTranscriptHash(hash, message);
	}
	return hash.digest("hex");
}

/**
 * Raw single-message digest, developer rows included (the pre-#22793 per-message digest).
 * Session maintenance keys replayed-message lookups by this so a developer note agy holds
 * matches for every role; {@link transcriptDigest} skips transient-marked rows, so it alone
 * cannot key a single transient developer row.
 */
export function messageDigest(message: Message): string {
	const hash = new Bun.SHA256();
	updateTranscriptHash(hash, message);
	return hash.digest("hex");
}

/** Transient developer rows in `messages`, each placed after the count of preceding durable rows. */
export function ledgerDevelopers(messages: readonly Message[]): LedgerDeveloper[] {
	const developers: LedgerDeveloper[] = [];
	let afterIndex = 0;
	for (const message of messages) {
		// Count every durable row, durable developers included, so `afterIndex` shares the
		// ledger-entry unit {@link midPrefixDevelopers} compares it against.
		const transient = transientControl(message);
		if (transient)
			developers.push({ afterIndex, digest: messageDigest(message), parts: ledgerParts(message), transient });
		else afterIndex++;
	}
	return developers;
}

/** Outcome of matching current mid-prefix transient rows against the recorded rows. */
type MidPrefixDevelopers =
	| "match"
	/** A recorded plan, vibe, or prewalk row was dropped (mode exited): reseed fresh, never restore. */
	| "dropped-mode-context"
	/** A mode row was dropped while trying to match a replaced one: dropped wins over mismatch, reseed fresh. */
	| "mismatch-after-dropped-mode"
	| "mismatch";

/**
 * Current mid-prefix transient rows must match the recorded rows as an ordered subsequence
 * (same afterIndex, kind, digest or shaken parts). Recorded rows the walk never consumes were
 * dropped from the rebuilt transcript: a dropped continuation is tolerated (agy already holds
 * it), while a dropped plan, vibe, or prewalk row yields `"dropped-mode-context"` so the caller
 * reseeds fresh instead of resuming or restoring a checkpoint whose native history still holds
 * the stale directive. Durable developers hold entries, so they never appear here.
 */
function midPrefixDevelopers(messages: readonly Message[], ledger: Ledger): MidPrefixDevelopers {
	const recorded = ledger.developers.filter(row => row.afterIndex < ledger.entries.length);
	let cursor = 0;
	let droppedModeContext = false;
	const noteUnconsumed = (row: LedgerDeveloper): void => {
		if (row.transient === "plan" || row.transient === "vibe" || row.transient === "prewalk")
			droppedModeContext = true;
	};
	for (const row of ledgerDevelopers(messages).filter(row => row.afterIndex < ledger.entries.length)) {
		let matched = false;
		while (cursor < recorded.length) {
			const candidate = recorded[cursor++]!;
			if (
				candidate.afterIndex === row.afterIndex &&
				candidate.transient === row.transient &&
				(candidate.digest === row.digest ||
					matchesParts(row.parts, candidate.parts, { allowTextElision: true }) === 0)
			) {
				matched = true;
				break;
			}
			noteUnconsumed(candidate);
		}
		if (!matched) return droppedModeContext ? "mismatch-after-dropped-mode" : "mismatch";
	}
	while (cursor < recorded.length) noteUnconsumed(recorded[cursor++]!);
	if (!recorded.every(row => row.transient !== undefined)) return "mismatch";
	return droppedModeContext ? "dropped-mode-context" : "match";
}

/** Record `messages` as the transcript the live conversation now holds. Transient controls hold no entry (see {@link transcriptDigest}). */
export function ledgerEntries(messages: readonly Message[]): LedgerEntry[] {
	const entries: LedgerEntry[] = [];
	for (const message of messages) {
		if (transientControl(message)) continue;
		entries.push({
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
		});
	}
	return entries;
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

/** A recorded ledger and how many of its leading durable entries the visible messages are known to match. */
interface LedgerPrefix {
	readonly entries: readonly LedgerEntry[];
	readonly developers: readonly LedgerDeveloper[];
	held: number;
	/** Raw message index up to which the messages matched the entries. */
	scanned: number;
}

/** Whether the durable entries through `end` match, checking only those no earlier checkpoint reached. */
function holdsThrough(prefix: LedgerPrefix, messages: readonly Message[], end: number): boolean {
	while (prefix.scanned <= end) {
		const message = messages[prefix.scanned]!;
		if (!transientControl(message)) {
			const entry = prefix.entries[prefix.held];
			if (!entry || !holds(entry, message)) return false;
			prefix.held++;
		}
		prefix.scanned++;
	}
	return true;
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
