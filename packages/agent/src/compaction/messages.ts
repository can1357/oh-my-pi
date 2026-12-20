import type {
	ImageContent,
	Message,
	MessageAttribution,
	ProviderPayload,
	TextContent,
	ToolResultMessage,
	UserContentBlock,
} from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import { isExcludedFromContext } from "../message-context";
import type { AgentMessage } from "../types";
import type { SessionEntry } from "./entries";
import type { IdleCompactionInfo } from "./idle";
import branchSummaryContextPrompt from "./prompts/branch-summary-context.md" with { type: "text" };
import compactionSummaryContextPrompt from "./prompts/compaction-summary-context.md" with { type: "text" };
import handoffSummaryContextPrompt from "./prompts/handoff-summary-context.md" with { type: "text" };

const SESSION_ENTRY_ID: unique symbol = Symbol("sessionEntryId");
type EntryTagged = { [SESSION_ENTRY_ID]?: string };

/** @internal The session entry a message was recorded as or rebuilt from, if known. */
export function sessionEntryIdOf(message: AgentMessage): string | undefined {
	return (message as EntryTagged)[SESSION_ENTRY_ID];
}

/** @internal Keep the entry identity when persisted custom fields are rebuilt as a new message object. */
export function markSessionEntry(message: AgentMessage, entryId: string): void {
	(message as EntryTagged)[SESSION_ENTRY_ID] = entryId;
}

/**
 * @internal Strict deep equality of two messages, ignoring the session entry each is tagged with: a message shown
 * live and its copy rebuilt from the saved entry hold the same content, though only one of them may carry the tag.
 */
export function equalsIgnoringSessionEntry(a: AgentMessage, b: AgentMessage): boolean {
	if (sessionEntryIdOf(a) === sessionEntryIdOf(b)) return Bun.deepEquals(a, b, true);
	const { [SESSION_ENTRY_ID]: _a, ...untaggedA } = a as AgentMessage & EntryTagged;
	const { [SESSION_ENTRY_ID]: _b, ...untaggedB } = b as AgentMessage & EntryTagged;
	return Bun.deepEquals(untaggedA, untaggedB, true);
}

export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** Rendered and saved, never sent to the model (like `!!` bash rows). */
	excludeFromContext?: boolean;
	timestamp: number;
}

/** Legacy hook message type (pre-extensions). Kept for session migration. */
export interface HookMessage<T = unknown> {
	role: "hookMessage";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	timestamp: number;
}

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string;
	timestamp: number;
}

export interface CompactionSummaryMessage {
	role: "compactionSummary";
	/** Runtime replay state: a spoken delegation was still open at the retained-history boundary. */
	liveVoiceOpen?: true;
	summary: string;
	shortSummary?: string;
	tokensBefore: number;
	/** Estimated context tokens after the rewrite (display metadata). */
	tokensAfter?: number;
	/** Harness compaction method that produced this summary (display metadata). */
	method?: string;
	idle?: IdleCompactionInfo;
	providerPayload?: ProviderPayload;
	/** Runtime-only ordered archive blocks for snapcompact: old text region,
	 *  imaged middle, then new text region. When present, `summary` is already
	 *  the final lead-in text (no legacy wrapper applied). */
	blocks?: (TextContent | ImageContent)[];
	/** User-written prompts of the summarized span, shown before `blocks` (see `retained-prompts.md`). Kept apart
	 *  from `blocks` so a copy of the message still carries them and a text-only reader can swap the archive. */
	retainedPrompts?: TextContent[];
	/** Snapcompact image blocks, kept for display counts / legacy consumers. */
	images?: ImageContent[];
	/** Post-pass dead-end warning attached to this compaction (progress guard). */
	warning?: string;
	/**
	 * Thinking-binding rewrite marker when it must differ from `timestamp`: a
	 * natively replayed summary predates it before the retained tail so that
	 * tail's bound thinking stays valid. `timestamp` remains the commit time,
	 * which is what invalidates the tail's pre-compaction usage reports.
	 */
	historyRewriteAt?: number;
	timestamp: number;
}

export type CoreCompactionMessage = CustomMessage | HookMessage | BranchSummaryMessage | CompactionSummaryMessage;

declare module "../types" {
	interface CustomAgentMessages {
		custom: CustomMessage;
		hookMessage: HookMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
	}
}
export type ConvertToLlm = (messages: AgentMessage[]) => Message[];

function getPrunedToolResultContent(message: ToolResultMessage): UserContentBlock[] {
	if (message.prunedAt === undefined) {
		return message.content;
	}
	const textBlocks = message.content.filter((content): content is TextContent => content.type === "text");
	const text = textBlocks.map(block => block.text).join("") || "[Output truncated]";
	const firstTextIndex = message.content.findIndex(content => content.type === "text");
	if (firstTextIndex < 0) return [{ type: "text", text }, ...message.content];

	const content: UserContentBlock[] = [];
	for (let index = 0; index < message.content.length; index++) {
		const block = message.content[index];
		if (block.type !== "text") content.push(block);
		else if (index === firstTextIndex) content.push({ type: "text", text });
	}
	return content;
}

export function renderBranchSummaryContext(summary: string): string {
	return prompt.render(branchSummaryContextPrompt, { summary });
}

export function renderCompactionSummaryContext(summary: string): string {
	return prompt.render(compactionSummaryContextPrompt, { summary });
}
/**
 * Wrap a handoff document for injection into the successor context. Unlike the
 * generic compaction wrapper, this names the mechanism and pins authorship —
 * the document was written by a prior instance in its own voice, so without
 * this framing the successor misreads first-person "Next Steps" as fresh user
 * instructions (or tries to write the handoff again).
 */
export function renderHandoffSummaryContext(summary: string): string {
	return prompt.render(handoffSummaryContextPrompt, { summary });
}

export function createBranchSummaryMessage(summary: string, fromId: string, timestamp: string): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: new Date(timestamp).getTime(),
	};
}

/** Optional metadata for {@link createCompactionSummaryMessage}. */
export interface CompactionSummaryMessageOptions {
	shortSummary?: string;
	providerPayload?: ProviderPayload;
	images?: ImageContent[];
	blocks?: (TextContent | ImageContent)[];
	retainedPrompts?: TextContent[];
	warning?: string;
	/** Harness compaction method that produced this summary (e.g. "remote", "soft", "handoff"). */
	method?: string;
	idle?: IdleCompactionInfo;
	/** Estimated context tokens after the rewrite, for display alongside `tokensBefore`. */
	tokensAfter?: number;
	/** See {@link CompactionSummaryMessage.historyRewriteAt}. */
	historyRewriteAt?: number;
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string,
	options: CompactionSummaryMessageOptions = {},
): CompactionSummaryMessage {
	const {
		shortSummary,
		providerPayload,
		images,
		blocks,
		retainedPrompts,
		warning,
		method,
		idle,
		tokensAfter,
		historyRewriteAt,
	} = options;
	const imageBlocks =
		blocks?.filter((block): block is ImageContent => block.type === "image") ??
		(images && images.length > 0 ? images : undefined);
	return {
		role: "compactionSummary",
		summary,
		shortSummary,
		tokensBefore,
		tokensAfter,
		method,
		idle,
		providerPayload,
		blocks: blocks && blocks.length > 0 ? blocks : undefined,
		retainedPrompts: retainedPrompts && retainedPrompts.length > 0 ? retainedPrompts : undefined,
		images: imageBlocks && imageBlocks.length > 0 ? imageBlocks : undefined,
		warning,
		historyRewriteAt,
		timestamp: new Date(timestamp).getTime(),
	};
}

export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string,
	attribution?: MessageAttribution,
	excludeFromContext?: boolean,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		details,
		attribution,
		...(excludeFromContext ? { excludeFromContext: true } : {}),
		timestamp: new Date(timestamp).getTime(),
	};
}

function isCoreCompactionMessage(message: AgentMessage): message is AgentMessage & CoreCompactionMessage {
	return (
		message.role === "custom" ||
		message.role === "hookMessage" ||
		message.role === "branchSummary" ||
		message.role === "compactionSummary"
	);
}

/**
 * Transform a single core-domain agent message to its LLM form; `undefined`
 * drops it from the provider request.
 *
 * Single source of truth for the core roles (user/developer/assistant/
 * toolResult) and the compaction messages owned by this package. Embedders
 * with their own app messages (e.g. the coding agent) handle their custom
 * roles and delegate every core role here — duplicating these cases is how
 * snapcompact frames once silently fell off the provider request.
 */
export function convertMessageToLlm(message: AgentMessage): Message | undefined {
	if (isCoreCompactionMessage(message)) {
		switch (message.role) {
			case "custom":
			case "hookMessage": {
				if (message.role === "custom" && message.excludeFromContext) return undefined;
				const content =
					typeof message.content === "string"
						? [{ type: "text" as const, text: message.content }]
						: message.content;
				return {
					role: "developer",
					content,
					attribution: message.attribution,
					timestamp: message.timestamp,
				};
			}
			case "branchSummary":
				return {
					role: "user",
					content: [
						{
							type: "text" as const,
							text: renderBranchSummaryContext(message.summary),
						},
					],
					attribution: "agent",
					historyRewriteAt: message.timestamp,
					timestamp: message.timestamp,
				};
			case "compactionSummary":
				return {
					role: "user",
					content:
						message.blocks !== undefined || message.retainedPrompts !== undefined
							? [
									{ type: "text" as const, text: message.summary },
									...(message.retainedPrompts ?? []),
									...(message.blocks ?? []),
								]
							: [
									{
										type: "text" as const,
										text:
											message.method === "handoff"
												? renderHandoffSummaryContext(message.summary)
												: renderCompactionSummaryContext(message.summary),
									},
									...(message.images ?? []),
								],
					attribution: "agent",
					historyRewriteAt: message.historyRewriteAt ?? message.timestamp,
					providerPayload: message.providerPayload,
					timestamp: message.timestamp,
				};
		}
	}

	switch (message.role) {
		case "user": {
			const { richText: _richText, ...user } = message;
			return { ...user, attribution: user.attribution ?? "user" };
		}
		case "developer":
			return { ...message, attribution: message.attribution ?? "agent" };
		case "assistant":
			return message;
		case "toolResult": {
			const toolResult = message as ToolResultMessage;
			if (toolResult.collapsedAt !== undefined) return undefined;
			return {
				...toolResult,
				content: getPrunedToolResultContent(toolResult),
				attribution: toolResult.attribution ?? "agent",
			};
		}
		default:
			return undefined;
	}
}

/**
 * Default compaction-domain transformer.
 *
 * Embedders with their own app messages should pass a richer transformer through
 * `SummaryOptions.convertToLlm`; this default intentionally preserves only the
 * core LLM roles and the compaction messages owned by this package.
 */
export function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.map(convertMessageToLlm).filter(message => message !== undefined);
}

/**
 * The context message a session entry contributes, or `undefined` for entries
 * that don't reach the LLM (compaction markers, labels, model changes, rows
 * kept out of context, ...).
 */
export function getMessageFromEntry(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		if (isExcludedFromContext(entry.message)) return undefined;
		markSessionEntry(entry.message, entry.id);
		return entry.message;
	}
	if (entry.type === "custom_message" && !entry.excludeFromContext) {
		const message = createCustomMessage(
			entry.customType,
			entry.content,
			entry.display,
			entry.details,
			entry.timestamp,
			entry.attribution,
		);
		markSessionEntry(message, entry.id);
		return message;
	}
	if (entry.type === "branch_summary") {
		return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
	}
	return undefined;
}
