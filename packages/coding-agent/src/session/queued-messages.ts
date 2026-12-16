import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { expandUnwrappedPastes, legacyTextToRichText, richTextToPlainCopy } from "../atoms";
import { MAGIC_KEYWORDS } from "../modes/magic-keywords";
import type { RestoredQueuedMessage } from "./agent-session-types";
import { type CustomMessage, readQueueChipText, SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "./messages";

function queuedTextContent(message: AgentMessage): string | undefined {
	if (!("content" in message)) return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	for (const part of content) {
		if (part.type === "text") return part.text;
	}
	return undefined;
}

function queuedImageContent(message: AgentMessage): ImageContent[] | undefined {
	if (!("content" in message) || typeof message.content === "string") return undefined;
	const images: ImageContent[] = [];
	for (const part of message.content) {
		if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
			images.push(part);
		}
	}
	return images.length > 0 ? images : undefined;
}

/** Whether a queued message should render in the queue UI. */
export function isDisplayableQueuedMessage(message: AgentMessage): boolean {
	return !(message.role === "custom" && message.display === false);
}

/** Whether a queued message is an advisor card. */
export function isAdvisorCard(message: AgentMessage): message is CustomMessage {
	return message.role === "custom" && message.customType === "advisor";
}

/** Whether a message is a terminal assistant answer containing text and no tools. */
export function isTerminalTextAssistantAnswer(message: AgentMessage | undefined): message is AssistantMessage {
	if (message?.role !== "assistant" || message.stopReason !== "stop") return false;
	let hasText = false;
	for (const part of message.content) {
		if (part.type === "toolCall") return false;
		if (part.type === "text") {
			if (part.text.trim().length > 0) hasText = true;
			continue;
		}
		if (
			part.type === "thinking" ||
			part.type === "redactedThinking" ||
			part.type === "fallback" ||
			part.type === "anthropicServerTool"
		)
			continue;
		return false;
	}
	return hasText;
}

/** Whether a queued message is a user prompt: any user-role turn, or a visible user-attributed custom prompt. */
export function isUserQueuedMessage(message: AgentMessage): boolean {
	if (message.role === "user") return true;
	return message.role === "custom" && message.attribution === "user" && message.display !== false;
}

/**
 * Whether a queued user prompt was authored by the user rather than handed off by an
 * agent. Queue editing (chips, removal, promotion, editor restore) only touches these.
 */
export function isUserAuthoredQueuedMessage(message: AgentMessage): boolean {
	return isUserQueuedMessage(message) && !("attribution" in message && message.attribution === "agent");
}

/**
 * Query text of the user's own submission in a queued batch about to be delivered: its prompts' text, joined.
 * `""` when the submission carries no text (an image alone); `undefined` when the batch holds no user-authored
 * prompt, so it owes no cold-resume or model-switch compaction pass.
 */
export function queuedSubmissionQuery(messages: readonly AgentMessage[]): string | undefined {
	const texts: string[] = [];
	let submitted = false;
	for (const message of messages) {
		if (!isUserAuthoredQueuedMessage(message)) continue;
		submitted = true;
		const text = queuedTextContent(message);
		if (text) texts.push(text);
	}
	return submitted ? texts.join("\n\n") : undefined;
}

/** Hidden magic-keyword notice types (`<id>-notice`) queued alongside a user prompt. */
const MAGIC_KEYWORD_NOTICE_TYPES: ReadonlySet<string> = new Set(MAGIC_KEYWORDS.map(keyword => `${keyword.id}-notice`));

/**
 * Hidden companion that carried vision descriptions for a text-only model in older transcripts. Descriptions
 * are now made per request (`ImageDescriptions.transform`); recorded ones still group with their prompt and
 * stay in text transcripts, but no longer reach the model.
 */
export const IMAGE_ATTACHMENT_DESCRIPTION_TYPE = "image-attachment-description";

/** Whether `message` is a vision-description companion recorded by an older version. */
export function isLegacyImageDescription(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === IMAGE_ATTACHMENT_DESCRIPTION_TYPE;
}

/** Hidden companion carrying the source path of a video contact sheet. */
export const VIDEO_ATTACHMENT_TYPE = "video-attachment";

/** Hidden companion carrying the source path of an audio recording attachment. */
export const AUDIO_ATTACHMENT_TYPE = "audio-attachment";

/** Hidden companion carrying the source path of a pasted or dropped image. */
export const IMAGE_ATTACHMENT_TYPE = "image-attachment";

/**
 * Hidden notice announcing model agents the user tagged with a `^` mention.
 * Agent-attributed so providers keep its system authority, yet queued only
 * ahead of the prompt that tagged the model, so it is a companion by type.
 */
export const SESSION_AGENT_NOTICE_TYPE = "session-agent-notice";

/** Whether a hidden queued message is a companion of an adjacent user prompt. */
export function isHiddenUserCompanion(message: AgentMessage): boolean {
	return message.role === "custom" && isUserCompanionNotice(message);
}

/** Shared by the pending queue and its on-disk representation. Visibility alone isn't ownership. */
export function isUserCompanionNotice(message: Pick<CustomMessage, "customType" | "display" | "attribution">): boolean {
	if (message.display !== false) return false;
	if (message.customType === SESSION_AGENT_NOTICE_TYPE) return true;
	return (
		message.attribution === "user" &&
		(MAGIC_KEYWORD_NOTICE_TYPES.has(message.customType) ||
			message.customType === IMAGE_ATTACHMENT_DESCRIPTION_TYPE ||
			message.customType === VIDEO_ATTACHMENT_TYPE ||
			message.customType === AUDIO_ATTACHMENT_TYPE ||
			message.customType === IMAGE_ATTACHMENT_TYPE)
	);
}

/**
 * Whether an interrupt or a close records `message` in the transcript instead of dropping it: a message shown to the
 * user, as opposed to hidden context and the synthetic directives the next prompt builds again.
 */
export function isRecordableQueuedMessage(message: AgentMessage): boolean {
	return message.role !== "developer" && isDisplayableQueuedMessage(message);
}

/**
 * The messages of `queues` to record without a turn (an interrupt, a closing session): those `recordable` accepts, each
 * with the hidden companions queued right before it (keyword notices, attachment sources), as a normal delivery would
 * carry them. Every other message is left out.
 */
export function selectQueuedMessagesToRecord(
	queues: readonly (readonly AgentMessage[])[],
	recordable: (message: AgentMessage) => boolean,
): Set<AgentMessage> {
	const recorded = new Set<AgentMessage>();
	for (const queue of queues) {
		let companionOfRecorded = false;
		for (let i = queue.length - 1; i >= 0; i--) {
			const message = queue[i]!;
			if (recordable(message)) {
				recorded.add(message);
				companionOfRecorded = true;
			} else if (companionOfRecorded && isHiddenUserCompanion(message)) {
				recorded.add(message);
			} else {
				companionOfRecorded = false;
			}
		}
	}
	return recorded;
}

/** Read an authored document without interpreting older text encodings. */
export function readMessageRichText(message: AgentMessage): readonly RichTextPart[] | undefined {
	if (message.role === "user") return message.richText;
	if (
		message.role !== "custom" ||
		message.customType !== SKILL_PROMPT_MESSAGE_TYPE ||
		message.attribution !== "user"
	) {
		return undefined;
	}
	const details = message.details;
	return details && typeof details === "object" && "richText" in details && Array.isArray(details.richText)
		? details.richText
		: undefined;
}

/** Structured contents of a queued chip; only messages from older sessions need marker parsing. */
export function queueChipRichText(message: AgentMessage): readonly RichTextPart[] {
	const skill =
		message.role === "custom" && message.customType === SKILL_PROMPT_MESSAGE_TYPE
			? (message.details as Partial<SkillPromptDetails> | undefined)
			: undefined;
	const structured = readMessageRichText(message);
	if (structured?.length) return expandUnwrappedPastes(structured);
	if (structured === undefined) {
		const label = message.role === "custom" ? readQueueChipText(message.details) : undefined;
		const text = label ?? skill?.prompt ?? queuedTextContent(message);
		if (text) {
			return legacyTextToRichText(
				text,
				skill && { skillPath: name => (name === skill.name ? skill.path : undefined) },
			);
		}
	}
	const images = queuedImageContent(message);
	if (!images) return [];
	const richText: RichTextPart[] = [];
	for (let i = 0; i < images.length; i++) {
		if (i > 0) richText.push(" ");
		richText.push({ type: "image", n: i + 1 });
	}
	return richText;
}

/** Human-readable text shown for a queued-message chip. */
export function queueChipText(message: AgentMessage): string {
	const rich = readMessageRichText(message);
	if (rich) return richTextToPlainCopy(rich).trim();
	const customText = message.role === "custom" ? readQueueChipText(message.details) : undefined;
	return customText ?? queuedTextContent(message) ?? (queuedImageContent(message) ? "[Image]" : "");
}

/** Converts a queued user message to editor-restorable content. */
export function toRestoredQueuedMessage(message: AgentMessage): RestoredQueuedMessage {
	const richText = queueChipRichText(message);
	const text = readMessageRichText(message) ? richTextToPlainCopy(richText) : queueChipText(message);
	return { text, richText, images: queuedImageContent(message) };
}
