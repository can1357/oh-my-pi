/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */
import { type AgentMessage, isExcludedFromContext, toProviderReplayMessage } from "@oh-my-pi/pi-agent-core";
import {
	isUserInterruptAbort,
	isCustomMessageContent,
	type BashExecutionMessage,
	type PythonExecutionMessage,
	type CustomMessage,
	LIVE_DELEGATION_MESSAGE_TYPE,
	LIVE_ENDED_MESSAGE_TYPE,
	type HookMessage,
	type FileMentionMessage,
	isUserInvokedSkillPrompt,
	isUserTurnInitiator,
	type SkillPromptDetails,
} from "./transcript/messages";
export {
	SKILL_PROMPT_MESSAGE_TYPE,
	LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
	BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
	TAN_RESULT_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	DEFAULT_CUSTOM_MESSAGE_TYPE,
	LIVE_DELEGATION_MESSAGE_TYPE,
	LIVE_ENDED_MESSAGE_TYPE,
	type CustomMessageContent,
	type CustomMessagePayload,
	type NormalizedCustomMessagePayload,
	type BackgroundTanDispatchDetails,
	type TanResultDetails,
	type SkillPromptDetails,
	SILENT_ABORT_MARKER,
	isSilentAbort,
	USER_INTERRUPT_LABEL,
	isUserInterruptAbort,
	AGENT_KILL_LABEL,
	type InterruptReason,
	isInterruptReason,
	shouldRenderAbortReason,
	GENERIC_ABORT_SENTINEL,
	resolveAbortLabel,
	isCustomMessageContent,
	normalizeCustomMessagePayload,
	type BashExecutionMessage,
	type PythonExecutionMessage,
	type CustomMessage,
	type HookMessage,
	type FileMentionMessage,
	isUserInvokedSkillPrompt,
	isUserTurnInitiator,
} from "./transcript/messages";
import { calculateContextTokens } from "@oh-my-pi/pi-agent-core/compaction";
import {
	invalidateMessageCache,
	registerMessageCacheInvalidator,
} from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { convertMessageToLlm } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type {
	AssistantMessage,
	ImageContent,
	Message,
	Model,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { copyPerCallContextMessage, isPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import { isEvalStateContext } from "../eval/state";
import { COLLAB_PROMPT_MESSAGE_TYPE, type RichText } from "@oh-my-pi/pi-wire";
import { readerIncludesThinking } from "@oh-my-pi/snapcompact";
import { richTextToLlmText } from "../atoms/format";
import type { SecretObfuscator } from "../secrets/obfuscator";
import liveEndedTemplate from "../live/prompts/live-ended.md" with { type: "text" };
import voiceRequestTemplate from "../live/prompts/voice-request.md" with { type: "text" };
import userInterjectionTemplate from "../prompts/steering/user-interjection.md" with { type: "text" };
import { cleanTinyMessage, formatTitleConversationContext, type TitleConversationTurn } from "../tiny/message-preproc";

export {
	type BranchSummaryMessage,
	type CompactionSummaryMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "@oh-my-pi/pi-agent-core/compaction/messages";

import { formatExitCodeNotice } from "../tools/details/bash";
import { formatOutputNotice } from "../tools/output-meta-format";
import { titleTextFromSkillPrompt } from "./transcript/skill-title-input";

/**
 * Logs provider-error turns so their actual cause is available outside the
 * session transcript. No-op for non-error stop reasons.
 */
export function logProviderTurnError(msg: AssistantMessage): void {
	if (msg.stopReason !== "error") return;
	logger.warn("agent turn ended with provider error", {
		provider: msg.provider,
		model: msg.model,
		errorMessage: msg.errorMessage,
		errorStatus: msg.errorStatus,
		errorId: msg.errorId,
		requestId: msg.requestId,
	});
}

const EPHEMERAL_REPLY_MAX_BYTES = 4096;
const REPLAN_TITLE_CONTEXT_TURN_LIMIT = 6;
/** Max chars kept from each anchored user request in the replan title context. */
const REPLAN_TITLE_ANCHOR_CHARS = 400;
/** Chars of recent conversation the title-drift judge reads; see {@link buildTitleDriftTurns}. */
const TITLE_DRIFT_CONTEXT_CHARS = 3000;
/** Max chars kept from one turn, so one long reply cannot fill the drift window alone. */
const TITLE_DRIFT_TURN_CHARS = 1000;

/**
 * Removes replay-bound provider state before reparenting an assistant message
 * under a different user turn.
 */
export function sanitizeAssistantForReparentedHistory(message: AssistantMessage): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	for (const block of message.content) {
		if (block.type === "redactedThinking" || block.type === "anthropicServerTool") continue;
		if (block.type === "thinking") {
			// Signatures are replay-bound and go; summary and narration state are provenance and stay.
			content.push({
				type: "thinking",
				thinking: block.thinking,
				...(block.summary !== undefined && { summary: block.summary }),
				...(block.narration && { narration: true }),
			});
			continue;
		}
		content.push(block);
	}
	return { ...message, content, providerPayload: undefined };
}

/**
 * Collapses degenerate repeated lines and bounds an ephemeral side-channel
 * reply to `maxBytes` (4 KiB unless the caller reads replies in full).
 */
export function dedupeEphemeralReply(text: string, maxBytes = EPHEMERAL_REPLY_MAX_BYTES): string {
	if (!text) return text;
	const lines = text.split("\n");
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		let j = i + 1;
		while (j < lines.length && lines[j] === lines[i]) j++;
		const runLen = j - i;
		if (runLen > 3) {
			out.push(lines[i], `[…${runLen}×]`);
		} else {
			for (let k = 0; k < runLen; k++) out.push(lines[i]);
		}
		i = j;
	}
	const result = out.join("\n");
	if (Buffer.byteLength(result, "utf8") <= maxBytes) return result;
	const bytes = Buffer.from(result, "utf8");
	const suffix = "\n[…truncated]";
	// Cut on a UTF-8 character boundary: back off continuation bytes (10xxxxxx)
	// so a multi-byte character straddling the budget is dropped whole.
	let cut = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
	while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--;
	return bytes.toString("utf8", 0, cut) + suffix;
}

/**
 * Builds the recent user/assistant context supplied to title regeneration.
 * The session's opening request and the latest user request always lead the
 * context: in a long tool loop the recent window is all assistant notes, and
 * follow-ups ("fix all") rarely restate the goal, so without them title models
 * name the current micro-step (a file or symbol) instead of the session goal.
 */
export function buildReplanTitleContext(messages: AgentMessage[]): string {
	const recent: TitleConversationTurn[] = [];
	let i = messages.length - 1;
	for (; i >= 0 && recent.length < REPLAN_TITLE_CONTEXT_TURN_LIMIT; i--) {
		const message = messages[i];
		if (!message) continue;
		const turn = titleConversationTurnFromMessage(message);
		if (turn) recent.push(turn);
	}
	recent.reverse();
	// Earlier user turns outside the window, oldest first.
	const earlierUsers: TitleConversationTurn[] = [];
	for (let j = 0; j <= i; j++) {
		const message = messages[j];
		const turn = message && titleConversationTurnFromMessage(message);
		if (turn?.role === "user") earlierUsers.push(turn);
	}
	const anchors: TitleConversationTurn[] = [];
	const opening = earlierUsers[0];
	if (opening) anchors.push(opening);
	const latest = earlierUsers.at(-1);
	if (latest && latest !== opening && !recent.some(turn => turn.role === "user")) anchors.push(latest);
	// Bound anchors so a long pasted request cannot crowd the recent turns out
	// of the shared truncation budget.
	const bounded = anchors.map(turn => ({ ...turn, text: turn.text?.slice(0, REPLAN_TITLE_ANCHOR_CHARS) }));
	return formatTitleConversationContext([...bounded, ...recent]);
}

/**
 * Title text of a message the operator wrote: a typed prompt, a writable-collab
 * peer's prompt (a web client's first instruction included), or a `/skill:`
 * invocation as its chip (never the expanded skill body). Images never count.
 * `undefined` for agent-attributed, text-less, and non-user messages, which
 * automatic titles never name.
 */
export function operatorTitleText(message: AgentMessage): string | undefined {
	if (message.role === "custom") {
		if (message.customType !== COLLAB_PROMPT_MESSAGE_TYPE) return titleTextFromSkillPrompt(message);
	} else if (message.role !== "user") {
		return undefined;
	}
	if (message.attribution !== "user") return undefined;
	return textFromContent(message.content) || undefined;
}

/** One turn of the recent conversation the title-drift judge compares with the session title. */
export type TitleDriftTurn = { role: "user" | "assistant"; text: string };

/**
 * The latest conversation, oldest first, that the title-drift judge compares
 * with the session title: operator prompts and assistant reply text (never
 * thinking), newest turns kept until {@link TITLE_DRIFT_CONTEXT_CHARS}. The
 * latest operator prompt leads when the window holds none, since the notes of a
 * long tool loop rarely say what was asked; it displaces the oldest turns it
 * would push past the window.
 */
export function buildTitleDriftTurns(messages: readonly AgentMessage[]): TitleDriftTurn[] {
	const turns: TitleDriftTurn[] = [];
	let chars = 0;
	let i = messages.length - 1;
	for (; i >= 0; i--) {
		const turn = titleDriftTurn(messages[i]);
		if (!turn) continue;
		if (turns.length > 0 && chars + turn.text.length > TITLE_DRIFT_CONTEXT_CHARS) break;
		turns.push(turn);
		chars += turn.text.length;
	}
	turns.reverse();
	if (turns.some(turn => turn.role === "user")) return turns;
	for (; i >= 0; i--) {
		const anchor = titleDriftTurn(messages[i]);
		if (anchor?.role !== "user") continue;
		let start = 0;
		while (start < turns.length - 1 && chars + anchor.text.length > TITLE_DRIFT_CONTEXT_CHARS) {
			chars -= turns[start++]!.text.length;
		}
		return [anchor, ...turns.slice(start)];
	}
	return turns;
}

function titleDriftTurn(message: AgentMessage | undefined): TitleDriftTurn | undefined {
	if (!message) return undefined;
	let role: TitleDriftTurn["role"];
	let raw: string | undefined;
	if (message.role === "assistant") {
		if (message.stopReason === "aborted" || message.stopReason === "error") return undefined;
		role = "assistant";
		raw = textFromContent(message.content);
	} else {
		role = "user";
		raw = operatorTitleText(message);
	}
	const text = raw ? cleanTinyMessage(raw).slice(0, TITLE_DRIFT_TURN_CHARS) : "";
	return text ? { role, text } : undefined;
}

/**
 * Words of thinking plus reply text a settled assistant message contributes to
 * {@link buildReplanTitleContext}. Deferred auto-titling accumulates these and
 * retitles once the assistant has said enough to reveal the task; aborted and
 * errored turns count zero.
 */
export function titleContextWordCount(message: AssistantMessage): number {
	if (message.stopReason === "aborted" || message.stopReason === "error") return 0;
	const text = `${thinkingFromContent(message.content)} ${textFromContent(message.content)}`;
	return text.match(/\S+/g)?.length ?? 0;
}

/**
 * Compares session messages by provider-replay semantics, ignoring runtime-only
 * fields that do not change a restored request.
 */
export function didSessionMessagesChange(previousMessages: AgentMessage[], nextMessages: AgentMessage[]): boolean {
	if (previousMessages.length !== nextMessages.length) return true;
	return previousMessages.some(
		(message, i) =>
			!Bun.deepEquals(
				normalizeSessionMessageForProviderReplay(message),
				normalizeSessionMessageForProviderReplay(nextMessages[i]),
			),
	);
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
		const text = block.text.trim();
		if (text) parts.push(text);
	}
	return parts.join("\n\n");
}

function thinkingFromContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block) || block.type !== "thinking" || typeof block.thinking !== "string") continue;
		const thinking = block.thinking.trim();
		if (thinking) parts.push(thinking);
	}
	return parts.join("\n\n");
}

function titleConversationTurnFromMessage(message: AgentMessage): TitleConversationTurn | undefined {
	if (message.role === "custom") {
		const text = operatorTitleText(message);
		if (!text) return undefined;
		return { role: "user", text };
	}
	if (message.role !== "user" && message.role !== "assistant") return undefined;
	const text = textFromContent(message.content);
	const thinking = message.role === "assistant" ? thinkingFromContent(message.content) : undefined;
	if (!text && !thinking) return undefined;
	return { role: message.role, ...(text ? { text } : {}), ...(thinking ? { thinking } : {}) };
}

function normalizeProviderReplayValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(normalizeProviderReplayValue);
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, entryValue]) => [key, normalizeProviderReplayValue(entryValue)]),
		);
	}
	return value;
}

/** Provider-replay form of a bash or python execution's output meta. */
function normalizeExecutionMetaForProviderReplay(
	meta: BashExecutionMessage["meta"] | PythonExecutionMessage["meta"],
): unknown {
	if (!meta) return undefined;
	return {
		truncation: normalizeProviderReplayValue(meta.truncation),
		artifactError: meta.artifactError,
		limits: normalizeProviderReplayValue(meta.limits),
		diagnostics: meta.diagnostics
			? normalizeProviderReplayValue({ summary: meta.diagnostics.summary, messages: meta.diagnostics.messages })
			: undefined,
	};
}

function normalizeSessionMessageForProviderReplay(message: AgentMessage): unknown {
	switch (message.role) {
		case "user":
		case "developer":
			return {
				role: message.role,
				content: normalizeProviderReplayValue(message.content),
				providerPayload: message.providerPayload,
			};
		case "assistant": {
			const isResponsesFamilyMessage =
				message.api === "openai-responses" || message.api === "openai-codex-responses";
			return {
				role: message.role,
				content:
					isResponsesFamilyMessage && Array.isArray(message.content)
						? message.content.flatMap(block => {
								if (block.type === "thinking") {
									return [];
								}
								if (block.type === "toolCall") {
									return [
										{
											type: block.type,
											id: block.id,
											name: block.name,
											arguments: block.arguments,
										},
									];
								}
								if (block.type === "text") {
									return [{ type: block.type, text: block.text, textSignature: block.textSignature }];
								}
								return [normalizeProviderReplayValue(block)];
							})
						: normalizeProviderReplayValue(message.content),
				api: message.api,
				provider: message.provider,
				model: message.model,
				stopReason: message.stopReason,
				errorMessage: message.errorMessage,
				providerPayload: isResponsesFamilyMessage ? undefined : message.providerPayload,
			};
		}
		case "toolResult":
			return {
				role: message.role,
				toolName: message.toolName,
				toolCallId: message.toolCallId,
				isError: message.isError,
				content: normalizeProviderReplayValue(message.content),
			};
		case "bashExecution":
			return {
				role: message.role,
				command: message.command,
				output: message.output,
				exitCode: message.exitCode,
				cancelled: message.cancelled,
				images: message.images ? normalizeProviderReplayValue(message.images) : undefined,
				meta: normalizeExecutionMetaForProviderReplay(message.meta),
				excludeFromContext: message.excludeFromContext,
			};
		case "pythonExecution":
			return {
				role: message.role,
				code: message.code,
				output: message.output,
				exitCode: message.exitCode,
				cancelled: message.cancelled,
				meta: normalizeExecutionMetaForProviderReplay(message.meta),
				excludeFromContext: message.excludeFromContext,
			};
		case "custom":
		case "hookMessage":
			return {
				role: message.role,
				customType: message.customType,
				content: normalizeProviderReplayValue(message.content),
				excludeFromContext: message.role === "custom" ? message.excludeFromContext : undefined,
			};
		case "branchSummary":
			return { role: message.role, summary: message.summary };
		case "compactionSummary":
			return {
				role: message.role,
				summary: message.summary,
				providerPayload: message.providerPayload,
			};
		case "fileMention":
			return {
				role: message.role,
				files: message.files.map(file => ({
					path: file.path,
					content: file.content,
					image: file.image,
				})),
			};
		default:
			return normalizeProviderReplayValue(message);
	}
}

/** Custom message type for hidden interrupted-thinking continuity context. */
export const INTERRUPTED_THINKING_MESSAGE_TYPE = "interrupted-thinking";

/** Custom message type naming the subagents a restored turn must not spawn again (`omp --restore`). */
export const RESTORED_SUBAGENTS_MESSAGE_TYPE = "restored-subagents";

/** Custom message type for the transient checkpoint-active reminder. */
export const CHECKPOINT_ACTIVE_REMINDER_TYPE = "checkpoint-active-reminder";

/** Custom message type carrying a completed rewind's report into model context. */
export const REWIND_REPORT_MESSAGE_TYPE = "rewind-report";

/** Metadata persisted with a hidden interrupted-thinking continuity message. */
export interface InterruptedThinkingDetails {
	interruptedAt: number;
	provider: AssistantMessage["provider"];
	model: string;
	blockCount: number;
}

/** Pure helper result for persisting interrupted thinking outside the assistant turn. */
export interface DemotedInterruptedThinking {
	reasoning: string;
	strippedContent: AssistantMessage["content"];
	blockCount: number;
}

/**
 * Demote a trailing run of *incomplete* interrupted-thinking from an assistant
 * message — reasoning that was still streaming when the user aborted.
 *
 * A block joins the run only when it is a non-empty `thinking` block with no
 * `thinkingSignature`. A signed/complete thinking block (Anthropic signature,
 * OpenAI reasoning item id) is safely replayable, so it ends the run and stays
 * in place — as do `redactedThinking` encrypted blobs, text, tool calls,
 * empty-thinking blocks, and trailing empty text placeholders.
 */
export function demoteInterruptedThinking(
	message: Pick<AssistantMessage, "content">,
): DemotedInterruptedThinking | undefined {
	const content = message.content;
	let scanEnd = content.length;
	while (scanEnd > 0) {
		const block = content[scanEnd - 1]!;
		if (block.type !== "text" || block.text.trim().length > 0) {
			break;
		}
		scanEnd--;
	}

	let runStart = scanEnd;
	while (runStart > 0) {
		const block = content[runStart - 1]!;
		if (block.type !== "thinking" || block.thinking.trim().length === 0 || block.thinkingSignature) {
			break;
		}
		runStart--;
	}

	const blockCount = scanEnd - runStart;
	if (blockCount === 0) {
		return undefined;
	}

	const reasoningBlocks: string[] = [];
	for (let index = runStart; index < scanEnd; index++) {
		const block = content[index]!;
		if (block.type === "thinking") {
			reasoningBlocks.push(block.thinking.trim());
		}
	}

	return {
		reasoning: reasoningBlocks.join("\n\n"),
		strippedContent: content.slice(0, runStart),
		blockCount,
	};
}

/** Drop an incomplete trailing thinking run from an interrupted assistant in the LLM view. */
function stripDemotedThinkingForLlm(message: AssistantMessage): AssistantMessage {
	const demoted = demoteInterruptedThinking(message);
	return demoted ? { ...message, content: demoted.strippedContent } : message;
}

/** A provider-rejection turn carrying nothing but the error flag: stopReason
 *  "error" with no text, thinking, or tool calls — e.g. a request the provider
 *  rejected before any output (an oversized 413 payload). Persisting it writes an
 *  empty assistant turn that replays on reload and re-sends the rejected context;
 *  the error is surfaced live (pinned) instead. A turn that streamed partial text,
 *  reasoning, or tool calls is NOT empty and stays in history. */
export function isEmptyErrorTurn(message: Pick<AssistantMessage, "stopReason" | "content">): boolean {
	if (message.stopReason !== "error") return false;
	return !message.content.some(block => {
		switch (block.type) {
			case "text":
				return block.text.trim().length > 0;
			case "thinking":
				return block.thinking.trim().length > 0 || (block.thinkingSignature?.trim().length ?? 0) > 0;
			case "redactedThinking":
				return block.data.trim().length > 0;
			case "toolCall":
				return true;
			case "fallback":
				return false;
			// Unknown/new block kinds count as content: never silently discard a turn.
			default:
				return true;
		}
	});
}

/** Non-whitespace text. Tolerates malformed blocks: transcripts replayed off
 *  disk predate current shapes, and a missing field must not throw. */
function hasText(content: { text?: unknown }): boolean {
	return typeof content.text === "string" && content.text.trim().length > 0;
}

/**
 * A block that is real output from the model.
 *
 * Everything the assistant can emit counts except two: unsigned thinking, which
 * is not provider-authenticated and not actionable, and Anthropic's `fallback`
 * marker, which records that the request was routed elsewhere rather than
 * carrying any output. A native image response often arrives with no text and
 * no tool call at all, so recognising only those would call it nothing.
 */
function isActionableContent(content: AssistantMessage["content"][number] | undefined): boolean {
	switch (content?.type) {
		case "toolCall":
		case "image":
		case "redactedThinking":
		case "anthropicServerTool":
			return true;
		case "text":
			return hasText(content);
		case "thinking":
			return typeof content.thinkingSignature === "string" && content.thinkingSignature.trim().length > 0;
		default:
			return false;
	}
}

/** Output the user or the agent loop can act on: reasoning alone does not count. */
function isDeliverableContent(content: AssistantMessage["content"][number] | undefined): boolean {
	return content?.type === "toolCall" || content?.type === "image" || (content?.type === "text" && hasText(content));
}

/** A `stop`/`toolUse` turn that produced nothing actionable. Any other stop
 *  reason is not an "empty stop": an `error`/`aborted` turn is a failure rather
 *  than an empty completion, and a `length` stop was cut off mid-output. */
export function isEmptyAssistantStop(message: Pick<AssistantMessage, "stopReason" | "content">): boolean {
	switch (message.stopReason) {
		case "stop":
			return !message.content.some(isActionableContent);
		case "toolUse":
			// An orphaned toolUse stop (no tool_use block) corrupts Anthropic history:
			// a later tool_result has nothing to anchor to. Thinking alone cannot anchor
			// a tool_result, so it does not rescue a toolUse stop here.
			return !message.content.some(
				content => content?.type === "toolCall" || (content?.type === "text" && hasText(content)),
			);
		default:
			return false;
	}
}

/**
 * True when this assistant turn actually produced output, making its model the
 * one that served the run.
 *
 * Attribution asks this from two places that MUST reach the same verdict: the
 * live session, which flips a fallback to "served", and the offline walk
 * replaying a transcript. `error` and `aborted` are both failures — a stalled or
 * dropped stream is finalized as `aborted` with its partial block still
 * attached, so a stop reason alone is not proof.
 *
 * Actionable content is required on top of the empty-stop rule, which only
 * inspects `stop`/`toolUse`. A `length` stop burns the whole output budget
 * without necessarily emitting anything usable, and every other stop reason
 * bypasses that rule entirely.
 */
export function assistantTurnProducedOutput(message: Pick<AssistantMessage, "stopReason" | "content">): boolean {
	if (message.stopReason === "error" || message.stopReason === "aborted") return false;
	return !isEmptyAssistantStop(message) && message.content.some(isActionableContent);
}

/**
 * True when the turn emitted text, a tool call, or an image. Stricter than
 * {@link assistantTurnProducedOutput}: signed reasoning is replay-worthy but
 * delivers nothing, so length-stop recovery in `checkCompaction` treats a
 * reasoning-only truncation as budget burned (retry) rather than a truncated
 * deliverable (keep), and only a delivered turn resets its retry cap.
 */
export function assistantTurnDelivered(message: Pick<AssistantMessage, "content">): boolean {
	return message.content.some(isDeliverableContent);
}

/**
 * Occupied context tokens carried by a usage record, using the same accounting
 * as session compaction ({@link calculateContextTokens}): a provider-reported
 * `contextTokens` wins; otherwise the billable `totalTokens` (or the bucket
 * sum when no total is reported) minus provider-side orchestration tokens.
 * Live `message.usage` payloads and persisted transcript records are loosely
 * typed, so numeric fields are validated here. Returns 0 when the record
 * carries no usage signal.
 */
export function usageContextTokens(raw: unknown): number {
	if (!isRecord(raw)) return 0;
	const field = (record: Record<string, unknown>, key: string): number => {
		const value = record[key];
		return typeof value === "number" && Number.isFinite(value) ? value : 0;
	};
	const contextTokens = raw.contextTokens;
	const orchestration = isRecord(raw.orchestration) ? raw.orchestration : undefined;
	return calculateContextTokens({
		input: field(raw, "input"),
		output: field(raw, "output"),
		cacheRead: field(raw, "cacheRead"),
		cacheWrite: field(raw, "cacheWrite"),
		totalTokens: field(raw, "totalTokens"),
		...(typeof contextTokens === "number" && Number.isFinite(contextTokens) ? { contextTokens } : {}),
		...(orchestration
			? {
					orchestration: {
						input: field(orchestration, "input"),
						cacheRead: field(orchestration, "cacheRead"),
						output: field(orchestration, "output"),
					},
				}
			: {}),
	});
}

/** Extract the optional `__queueChipText` field from a CustomMessage's
 *  `details` blob. Safe over `unknown`; returns undefined when the field is
 *  absent or non-string. */
export function readQueueChipText(details: unknown): string | undefined {
	if (typeof details !== "object" || details === null) return undefined;
	const candidate = (details as { __queueChipText?: unknown }).__queueChipText;
	return typeof candidate === "string" ? candidate : undefined;
}

/** Explicit allowlist of `details` field names that are AgentSession-internal
 *  transient bookkeeping and MUST be removed before SessionManager persists
 *  the CustomMessageEntry to disk. Scoped intentionally narrow: only fields
 *  declared here are stripped. Adding a new entry is a deliberate, reviewed
 *  change — unrelated future payload fields are never silently dropped. */
export const INTERNAL_DETAILS_FIELDS = ["__queueChipText"] as const;

/** Return a `details` copy with every key in `INTERNAL_DETAILS_FIELDS`
 *  removed. Returns the input unchanged when there is nothing to strip
 *  (null/non-object, or no listed fields present) so callers don't pay a
 *  clone cost on the common path. */
export function stripInternalDetailsFields<T>(details: T | undefined): T | undefined {
	if (details == null || typeof details !== "object") return details;
	const obj = details as Record<string, unknown>;
	let hit = false;
	for (const key of INTERNAL_DETAILS_FIELDS) {
		if (key in obj) {
			hit = true;
			break;
		}
	}
	if (!hit) return details;
	const cleaned: Record<string, unknown> = { ...obj };
	for (const key of INTERNAL_DETAILS_FIELDS) {
		delete cleaned[key];
	}
	return cleaned as T;
}

type SteeringUserMessage =
	| (UserMessage & { steering: true })
	| (CustomMessage & {
			customType: typeof COLLAB_PROMPT_MESSAGE_TYPE;
			attribution: "user";
	  });

function isSteeringUserMessage(message: AgentMessage | undefined): message is SteeringUserMessage {
	if (message?.role === "user") return message.steering === true;
	return (
		message?.role === "custom" && message.customType === COLLAB_PROMPT_MESSAGE_TYPE && message.attribution === "user"
	);
}

function userMessageWithoutSteering(message: UserMessage): UserMessage {
	const { steering, ...rest } = message;
	void steering;
	return rest;
}

function renderSteeringEnvelope(message: string): string {
	return prompt.render(userInterjectionTemplate, { message });
}

function getArrayContentText(content: (TextContent | ImageContent)[]): string {
	let firstText: string | undefined;
	let textParts: string[] | undefined;
	for (const part of content) {
		if (part.type !== "text") continue;
		if (firstText === undefined) {
			firstText = part.text;
			continue;
		}
		if (textParts === undefined) {
			textParts = [firstText];
		}
		textParts.push(part.text);
	}
	return textParts === undefined ? (firstText ?? "") : textParts.join("\n");
}

function getArrayContentImages(content: (TextContent | ImageContent)[]): ImageContent[] {
	let images: ImageContent[] | undefined;
	for (const part of content) {
		if (part.type !== "image") continue;
		if (images === undefined) images = [];
		images.push(part);
	}
	return images ?? [];
}

const richSteeringEnvelopes = new WeakSet<UserMessage>();

function wrapSteeringUserMessage(message: SteeringUserMessage): UserMessage {
	const userMessage: UserMessage =
		message.role === "user"
			? userMessageWithoutSteering(message)
			: {
					role: "user",
					content: message.content,
					...(isRecord(message.details) && message.details.duringLiveCall === true
						? { duringLiveCall: true as const }
						: {}),
					attribution: "user",
					timestamp: message.timestamp,
				};
	copyPerCallContextMessage(userMessage, message);
	copyLeftOutTurns(userMessage, message);
	if (userMessage.richText) {
		richSteeringEnvelopes.add(userMessage);
		return userMessage;
	}
	if (typeof message.content === "string") {
		if (message.content.length === 0) return message.role === "user" ? message : userMessage;
		return { ...userMessage, content: renderSteeringEnvelope(message.content) };
	}

	const text = getArrayContentText(message.content);
	if (text.length === 0) return message.role === "user" ? message : userMessage;
	const content: (TextContent | ImageContent)[] = [{ type: "text", text: renderSteeringEnvelope(text) }];
	content.push(...getArrayContentImages(message.content));
	return { ...userMessage, content };
}

// One wrapper per steering message. Per-request transforms key on identity (the
// date/cwd reminder treats an unseen user turn as new), so a fresh wrapper each
// request would read as a never-sent turn. Owner edits evict it below.
const steeringWrapperCache = new WeakMap<AgentMessage, UserMessage>();

export function wrapSteeringForModel(messages: AgentMessage[]): AgentMessage[] {
	// Wrap EVERY steering message, not just a trailing run. The wire bytes of a
	// steering message must be a pure function of the message itself, independent
	// of its position in the array. When only the trailing steer was wrapped, the
	// same persisted message was sent enveloped while it was the tail and raw once
	// the assistant's reply buried it — rewriting already-cached prefix bytes and
	// busting the provider prompt cache from that message onward on the next turn.
	let wrappedMessages: AgentMessage[] | undefined;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (!isSteeringUserMessage(message)) continue;
		let wrappedMessage = steeringWrapperCache.get(message);
		if (wrappedMessage === undefined) {
			wrappedMessage = wrapSteeringUserMessage(message);
			steeringWrapperCache.set(message, wrappedMessage);
		}
		if (wrappedMessage === message) continue;
		if (wrappedMessages === undefined) {
			wrappedMessages = messages.slice();
		}
		wrappedMessages[i] = wrappedMessage;
	}
	return wrappedMessages ?? messages;
}

/** Result of filtering image blocks out of a `(TextContent | ImageContent)[]` array. */
interface StripContentResult {
	content: (TextContent | ImageContent)[];
	removed: number;
}

function stripImagesFromArrayContent(content: (TextContent | ImageContent)[]): StripContentResult {
	let removed = 0;
	const kept: (TextContent | ImageContent)[] = [];
	for (const part of content) {
		if (part.type === "image") {
			removed++;
		} else {
			kept.push(part);
		}
	}
	if (removed === 0) {
		return { content, removed };
	}
	// Avoid emitting an empty `content` array — providers reject zero-block user/tool
	// messages and the LLM still needs to see *something* where the image used to be.
	if (kept.length === 0) {
		kept.push({ type: "text", text: "[image removed]" });
	}
	return { content: kept, removed };
}

/**
 * Strip image content blocks from `message` in place. Returns the count of
 * images removed across `content` (every role that carries `ImageContent`),
 * manual Bash `images`, and any tool-result `details.images` payload. Callers MUST rewrite session
 * entries (`SessionManager.rewriteEntries`) and replay them through
 * `Agent.replaceMessages` afterwards so persisted state and provider-side
 * caches stay aligned with the mutated tree — `stripImagesFromMessage` is a
 * pure local mutation and intentionally does neither.
 */
export function stripImagesFromMessage(message: AgentMessage): number {
	const removed = stripImagesFromMessageContent(message);
	// The mutated message keeps its identity across context rebuilds, so drop its
	// cached estimate/convert before the next pass counts/converts the new shape.
	if (removed > 0) invalidateMessageCache(message);
	return removed;
}

function stripImagesFromMessageContent(message: AgentMessage): number {
	switch (message.role) {
		case "bashExecution": {
			const removed = message.images?.length ?? 0;
			if (removed > 0) message.images = undefined;
			return removed;
		}
		case "user":
		case "developer":
		case "custom":
		case "hookMessage": {
			if (typeof message.content === "string") return 0;
			const { content, removed } = stripImagesFromArrayContent(message.content);
			if (removed > 0) {
				// All four roles type `content` as `string | (TextContent | ImageContent)[]`;
				// TypeScript can't narrow the assignment across the union, so cast once.
				(message as { content: typeof content }).content = content;
			}
			return removed;
		}
		case "toolResult": {
			let removed = 0;
			const { content, removed: contentRemoved } = stripImagesFromArrayContent(message.content);
			if (contentRemoved > 0) {
				message.content = content;
				removed += contentRemoved;
			}
			const details = message.details as { images?: unknown } | null | undefined;
			if (details && Array.isArray(details.images)) {
				const original = details.images as unknown[];
				const kept: unknown[] = [];
				for (const candidate of original) {
					const looksLikeImageBlock =
						!!candidate && typeof candidate === "object" && (candidate as { type?: unknown }).type === "image";
					if (looksLikeImageBlock) {
						removed++;
					} else {
						kept.push(candidate);
					}
				}
				if (kept.length !== original.length) {
					details.images = kept;
				}
			}
			return removed;
		}
		case "fileMention": {
			let removed = 0;
			for (const file of message.files) {
				if (file.image) {
					file.image = undefined;
					removed++;
				}
			}
			return removed;
		}
		default:
			return 0;
	}
}

/**
 * Replace every `ImageContent` block in already-converted LLM {@link Message}s
 * with a text placeholder, returning a new array only when something changed.
 *
 * Unlike {@link stripImagesFromMessage} (which mutates persisted `AgentMessage`s
 * in place), this operates on the ephemeral provider-request view produced by
 * {@link convertToLlm}, so history on disk keeps its images while the outbound
 * request is scrubbed. Used to keep image blocks off the wire when the active
 * model has no vision support (or `images.blockImages` is set) — e.g. after
 * switching from a vision model to a text-only one mid-session (#5400).
 *
 * Consecutive placeholder texts collapse into one so a message that was nothing
 * but images does not balloon into a run of identical notes.
 */
export function replaceLlmImagesWithText(messages: Message[], placeholder: string): Message[] {
	let out: Message[] | undefined;
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role !== "user" && msg.role !== "developer" && msg.role !== "toolResult") continue;
		const content = msg.content;
		if (!Array.isArray(content) || !content.some(part => part.type === "image")) continue;
		const replaced: (TextContent | ImageContent)[] = [];
		for (const part of content) {
			if (part.type !== "image") {
				replaced.push(part);
				continue;
			}
			const prev = replaced[replaced.length - 1];
			if (prev?.type === "text" && prev.text === placeholder) continue;
			replaced.push({ type: "text", text: placeholder });
		}
		if (out === undefined) out = messages.slice();
		out[i] = { ...msg, content: replaced } as Message;
	}
	return out ?? messages;
}

/**
 * Convert a BashExecutionMessage to user message text for LLM context.
 */
export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\n${formatExitCodeNotice(msg.exitCode)}`;
	}
	text += formatOutputNotice(msg.meta);
	return text;
}

/**
 * Convert a PythonExecutionMessage to user message text for LLM context.
 */
export function pythonExecutionToText(msg: PythonExecutionMessage): string {
	let text = `Ran Python:\n\`\`\`python\n${msg.code}\n\`\`\`\n`;
	if (msg.output) {
		text += `Output:\n\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(execution cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nExecution failed with code ${msg.exitCode}`;
	}
	text += formatOutputNotice(msg.meta);
	return text;
}

export function sanitizeRehydratedOpenAIResponsesAssistantMessage(message: AssistantMessage): AssistantMessage {
	if (message.providerPayload?.type !== "openaiResponsesHistory") {
		return message;
	}
	// Only GitHub Copilot rejects replayed assistant-side native history on a
	// warmed (resumed) session with HTTP 401 — that is the sole reason this strip
	// exists. For every other Responses-family provider (OpenAI, OpenAI-Codex,
	// Azure) the encrypted reasoning and native response items are self-contained
	// and MUST survive rehydration: remote compaction replays them to rebuild
	// faithful native history (user + assistant turns + encrypted reasoning), and
	// same-model live turns reuse them for prompt-cache continuity. Stripping them
	// for all providers is what left resumed sessions compacting tool-call-only
	// history with no reasoning and no assistant prose.
	if (message.provider !== "github-copilot") {
		return message;
	}

	let didSanitizeContent = false;
	const sanitizedContent = message.content.map(block => {
		if (block.type !== "thinking" || block.thinkingSignature === undefined) {
			return block;
		}
		didSanitizeContent = true;
		return { ...block, thinkingSignature: undefined };
	});

	// Strip the assistant-side native replay payload entirely. After rehydration
	// it belongs to a previous live Copilot connection and replaying it on a
	// warmed session causes 401 rejections. User/developer payloads are preserved
	// separately by the caller.
	return {
		...message,
		...(didSanitizeContent ? { content: sanitizedContent } : {}),
		providerPayload: undefined,
	};
}

function customMessageContentToLlmContent(content: CustomMessage["content"]): (TextContent | ImageContent)[] {
	return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/** Read only the optional presentation and projection fields from a saved skill. */
export function readSkillPromptDetails(details: unknown): Partial<SkillPromptDetails> | undefined {
	if (!isRecord(details)) return undefined;
	return {
		args: typeof details.args === "string" ? details.args : undefined,
		richText: Array.isArray(details.richText) ? details.richText : undefined,
		argsRichText: Array.isArray(details.argsRichText) ? details.argsRichText : undefined,
		bodyRichText: Array.isArray(details.bodyRichText) ? details.bodyRichText : undefined,
		steering: details.steering === true ? true : undefined,
	};
}

/** Recompose the expanded skill without exposing any model-only strings to the transcript. */
export function skillPromptModelRichText(
	contentText: string,
	details?: Partial<SkillPromptDetails>,
): RichText | undefined {
	const body = details?.bodyRichText;
	const args = details?.argsRichText;
	return args === undefined ? body : [body ?? contentText, args];
}

/** Provider/notice text for a skill; never use as a draft or write it to the transcript. */
export function projectSkillPromptText(
	content: CustomMessage["content"],
	details?: Partial<SkillPromptDetails>,
	obfuscator?: SecretObfuscator,
): string {
	const text = typeof content === "string" ? content : getArrayContentText(content);
	const model = skillPromptModelRichText(text, details);
	return model === undefined ? text : richTextToLlmText(model, { obfuscator });
}

function convertImageBearingCustomMessage(message: CustomMessage | HookMessage): Message[] | undefined {
	if (!isCustomMessageContent(message.content)) return undefined;
	if (typeof message.content === "string") return undefined;
	const textBlocks = message.content.filter((content): content is TextContent => content.type === "text");
	const imageBlocks = message.content.filter((content): content is ImageContent => content.type === "image");
	if (imageBlocks.length === 0) return undefined;

	const converted: Message[] = [];
	if (textBlocks.length > 0) {
		converted.push({
			role: "developer",
			content: textBlocks,
			attribution: message.attribution,
			timestamp: message.timestamp,
		});
	}
	converted.push({
		role: "user",
		content: [{ type: "text", text: `Images attached to ${message.customType}.` }, ...imageBlocks],
		attribution: message.attribution,
		timestamp: message.timestamp,
	});
	return converted;
}

/**
 * Per-message conversion result, keyed by message identity. `interruptedNext`
 * records the neighbor state the fragment was built against so an assistant
 * whose following {@link INTERRUPTED_THINKING_MESSAGE_TYPE} marker appears or
 * disappears is recomputed (its LLM view strips the trailing thinking run only
 * while that marker follows).
 *
 * WeakMap (not a symbol tag) is deliberate: `wrapSteeringForModel` and
 * `deobfuscateAgentMessages` spread messages into fresh variants with different
 * content; a symbol-keyed fragment would ride that spread and mis-convert the
 * copy. Identity keying keeps the cache off spread copies.
 */
interface ConvertMemoEntry {
	interruptedNext: boolean;
	projection?: object;
	fragment: Message[];
}
const convertCache = new WeakMap<AgentMessage, ConvertMemoEntry>();

// Array-level shortcuts over the per-message memo. The live agent mutates one
// `AgentMessage[]` identity across a turn: appending new messages and swapping
// the streaming tail (`context.messages[len-1] = partial → trailing`). Between
// owner invalidations (prune/shake/strip bump `convertGeneration`) and for a
// given array identity, only the last index is ever swapped and the array only
// grows — interior prefix messages are immutable. While the reader's policy is
// unchanged, that invariant lets two shortcuts skip the O(N) re-walk:
//   - exact-repeat: same array, same length, same generation, same tail identity
//     → hand back the same outer array.
//   - slice-on-growth: same array, same generation, length grew → copy the
//     unchanged prefix output and reconvert only the neighbor-sensitive boundary
//     message plus the appended suffix.
// The tail-identity guard on exact-repeat catches the streaming snapshot swap
// (partial → trailing is a fresh identity), so a settled tail is never served
// from a stale mid-stream fragment.
interface ConvertArrayMemo {
	generation: number;
	projection?: object;
	includeInterruptedThinking: boolean;
	length: number;
	output: Message[];
	tail: AgentMessage | undefined;
	prefixOutputLen: number;
	/** {@link VoiceScope} state before the tail, so growth resumes the scan at the old tail. */
	prefixVoiceOpen: boolean;
	/**
	 * Turns a rebuild left out after a message before the tail wait on what follows them: only non-boundary rows do
	 * ({@link leftOutTurnsAt}). Growth may put them back, which slice-on-growth would not see.
	 */
	leftOutOpen: boolean;
}

let convertGeneration = 0;
const convertArrayCache = new WeakMap<AgentMessage[], ConvertArrayMemo>();

/** Drop the outer-array shortcut when an owner replaces a live history in place. */
export function invalidateConvertToLlmArrayCache(messages: AgentMessage[]): void {
	convertArrayCache.delete(messages);
}

/**
 * Swap a running loop's live history for `replacement` in place. The loop reads
 * this array (not `Agent.state.messages`) before its next model call, so a
 * mid-run rewrite of the agent state alone would still send the old history.
 */
export function replaceLiveMessages(live: AgentMessage[], replacement: AgentMessage[]): void {
	live.splice(0, live.length, ...replacement);
	invalidateConvertToLlmArrayCache(live);
}

registerMessageCacheInvalidator(message => {
	steeringWrapperCache.delete(message);
	withoutLeftOutTurnsCache.delete(message);
	convertCache.delete(message);
	convertGeneration++;
});

/** Convert one message to its LLM fragment. `interruptedNext` is true only for an
 *  assistant turn immediately followed by its interrupted-thinking marker. */
function convertOne(m: AgentMessage, interruptedNext: boolean, obfuscator?: SecretObfuscator): Message[] {
	switch (m.role) {
		case "bashExecution":
			if (m.excludeFromContext) {
				return [];
			}
			return [
				{
					role: "user",
					content: [{ type: "text", text: bashExecutionToText(m) }, ...(m.images ?? [])],
					attribution: "user",
					timestamp: m.timestamp,
				},
			];
		case "pythonExecution":
			if (m.excludeFromContext) {
				return [];
			}
			return [
				{
					role: "user",
					content: [{ type: "text", text: pythonExecutionToText(m) }],
					attribution: "user",
					timestamp: m.timestamp,
				},
			];
		case "fileMention": {
			// One `fileMention` can mix `@notes.md` (text) and `@screenshot.png` (image)
			// in the same turn (`generateFileMentionMessages` packs every `@…` into a
			// single message). Splitting by image presence keeps text-only mentions on
			// the higher-priority `developer` slot while routing image attachments
			// through `user`, the only Responses content slot that legitimately accepts
			// `input_image` (Codex chatgpt.com /codex/responses rejects everything else
			// with `Invalid value: 'input_image'`, #3443).
			const wrap = (file: FileMentionMessage["files"][number]): string => {
				const inner = file.content ? `\n${file.content}\n` : "\n";
				return `<file path="${file.path}">${inner}</file>`;
			};
			const textFiles = m.files.filter(file => !file.image);
			const imageFiles = m.files.filter(file => file.image);
			const out: Message[] = [];
			if (textFiles.length > 0) {
				out.push({
					role: "developer",
					content: [{ type: "text" as const, text: textFiles.map(wrap).join("\n") }],
					attribution: "user",
					timestamp: m.timestamp,
				});
			}
			if (imageFiles.length > 0) {
				const content: (TextContent | ImageContent)[] = [
					{ type: "text" as const, text: imageFiles.map(wrap).join("\n") },
				];
				for (const file of imageFiles) {
					if (file.image) content.push(file.image);
				}
				out.push({
					role: "user",
					content,
					attribution: "user",
					timestamp: m.timestamp,
				});
			}
			return out;
		}
		case "custom": {
			if (m.excludeFromContext || !isCustomMessageContent(m.content)) return [];
			if (isSteeringUserMessage(m)) {
				const converted = convertMessageToLlm(wrapSteeringUserMessage(m));
				return converted ? [converted] : [];
			}
			// A user-invoked skill is the user's own turn. An agent message is a user turn
			// authored by that agent: never tool output, never developer or system authority.
			const ircIncoming = m.customType === "irc:incoming";
			if (ircIncoming || isUserInvokedSkillPrompt(m)) {
				const details = ircIncoming ? undefined : (m as CustomMessage<SkillPromptDetails>).details;
				let content: (TextContent | ImageContent)[];
				if (
					details &&
					(details.argsRichText !== undefined || details.bodyRichText !== undefined || details.steering)
				) {
					const projected = projectSkillPromptText(m.content, details, obfuscator);
					// Queue identity and original draft stay intact until after atom projection.
					const text = details.steering && projected ? renderSteeringEnvelope(projected) : projected;
					content = [{ type: "text", text }];
					if (typeof m.content !== "string") content.push(...getArrayContentImages(m.content));
				} else {
					content = customMessageContentToLlmContent(m.content);
				}
				return [
					{
						role: "user",
						content,
						attribution: ircIncoming ? "agent" : "user",
						timestamp: m.timestamp,
					},
				];
			}
			// A spoken request: the model sees how its answer will reach the user; transcripts keep the request alone.
			if (m.customType === LIVE_DELEGATION_MESSAGE_TYPE && typeof m.content === "string") {
				const converted = convertMessageToLlm({
					...m,
					content: prompt.render(voiceRequestTemplate, { request: m.content }),
				});
				return converted ? [converted] : [];
			}
			const split = convertImageBearingCustomMessage(m);
			if (split) return split;
			const converted = convertMessageToLlm(m);
			return converted ? [converted] : [];
		}
		case "hookMessage": {
			if (!isCustomMessageContent(m.content)) return [];
			const split = convertImageBearingCustomMessage(m);
			if (split) return split;
			const converted = convertMessageToLlm(m);
			return converted ? [converted] : [];
		}
		case "assistant": {
			// Persisted/displayed messages retain interrupted thinking. Signed or
			// encrypted blocks replay natively; incomplete unsigned runs are
			// stripped whether or not they were long enough for a continuity note.
			const userInterrupted = m.stopReason === "aborted" && isUserInterruptAbort(m);
			const source = interruptedNext || userInterrupted ? stripDemotedThinkingForLlm(m) : m;
			// An empty interrupted response still carries the controls its request
			// sent (e.g. an Anthropic `tool_removal`); later requests replay them from it.
			if (userInterrupted && !interruptedNext && source.content.length === 0 && m.requestControls === undefined) {
				return [];
			}
			const converted = convertMessageToLlm(source);
			return converted ? [converted] : [];
		}
		case "user": {
			if (!m.richText) {
				const converted = convertMessageToLlm(m);
				return converted ? [converted] : [];
			}
			const { richText, steering: _steering, ...user } = m;
			const projected = richTextToLlmText(richText, { obfuscator });
			const text = richSteeringEnvelopes.has(m) && projected ? renderSteeringEnvelope(projected) : projected;
			const content =
				typeof user.content === "string"
					? text
					: [{ type: "text" as const, text }, ...getArrayContentImages(user.content)];
			const converted = convertMessageToLlm({ ...user, content });
			return converted ? [converted] : [];
		}
		case "branchSummary":
		case "compactionSummary":
		case "developer":
		case "toolResult": {
			// Core roles share one transformer with agent-core —
			// duplicating them here is how snapcompact frames once
			// silently fell off the provider request.
			const converted = convertMessageToLlm(m);
			return converted ? [converted] : [];
		}
		default:
			m satisfies never;
			return [];
	}
}

const NO_LLM_MESSAGES: readonly Message[] = [];

/** Spoken-request state carried through one history conversion by {@link convertMessageAt}. */
interface VoiceScope {
	/** A converted spoken request (`live-delegation`) no live-ended notice has closed yet. */
	open: boolean;
}

/** A prompt the user wrote: typed, a `/skill:` invocation, or a collab peer's prompt; never agent-sent or synthetic. */
export function isUserWrittenPrompt(m: AgentMessage): boolean {
	if (m.role === "user") return m.attribution !== "agent" && m.synthetic !== true;
	return m.role === "custom" && !m.excludeFromContext && isUserTurnInitiator(m);
}

/** Stamp new written input at admission, not during conversion: replay cannot consult a live controller. */
export function markDuringLiveCall(m: AgentMessage): void {
	if (!isUserWrittenPrompt(m)) return;
	if (m.role === "user") m.duringLiveCall = true;
	else if (m.role === "custom") m.details = { ...(isRecord(m.details) ? m.details : {}), duringLiveCall: true };
}

/** Change to the spoken-answer scope; `undefined` leaves the preceding scope intact. */
export function liveVoiceScopeChange(m: AgentMessage): boolean | undefined {
	if (m.role === "compactionSummary") return m.liveVoiceOpen;
	if (m.role === "custom" && !m.excludeFromContext) {
		if (m.customType === LIVE_DELEGATION_MESSAGE_TYPE) return true;
		if (m.customType === LIVE_ENDED_MESSAGE_TYPE) return false;
	}
	if (!isUserWrittenPrompt(m)) return undefined;
	const inCall =
		m.role === "user"
			? m.duringLiveCall
			: m.role === "custom" && isRecord(m.details) && m.details.duringLiveCall === true;
	return inCall ? undefined : false;
}

/** The notice that the live voice call is over, placed right before the user's prompt `next`. */
function liveEndedNotice(next: AgentMessage): Message | undefined {
	const notice = convertMessageToLlm({
		role: "custom",
		customType: LIVE_ENDED_MESSAGE_TYPE,
		content: prompt.render(liveEndedTemplate),
		display: false,
		attribution: "agent",
		timestamp: next.timestamp,
	});
	if (notice) copyPerCallContextMessage(notice, next);
	return notice;
}

/**
 * Converts `messages[index]` with its neighbor-sensitive state.
 * {@link convertToLlm} and {@link convertMessagesForContextView} both go
 * through here so the viewer cannot drift from the per-message conversion that
 * gets sent; a filter or reorder added outside this helper must be mirrored in
 * both.
 */
function convertMessageAt(
	messages: AgentMessage[],
	index: number,
	includeInterruptedThinking: boolean,
	voice: VoiceScope,
	convert: (m: AgentMessage, interruptedNext: boolean) => Message[],
): readonly Message[] {
	const m = messages[index];
	// Check the assistant's original neighbor even when the reader cannot see
	// the quote: that marker still requires stripping the incomplete run.
	if (m.role === "assistant") {
		const next = messages[index + 1];
		return convert(m, next?.role === "custom" && next.customType === INTERRUPTED_THINKING_MESSAGE_TYPE);
	}
	if (!includeInterruptedThinking && m.role === "custom" && m.customType === INTERRUPTED_THINKING_MESSAGE_TYPE) {
		return NO_LLM_MESSAGES;
	}
	const change = liveVoiceScopeChange(m);
	if (change !== undefined) {
		const wasOpen = voice.open;
		voice.open = change;
		if (m.role === "custom" && m.customType === LIVE_ENDED_MESSAGE_TYPE) {
			// A saved notice with no open scope would repeat one already sent.
			if (!wasOpen) return NO_LLM_MESSAGES;
		} else if (wasOpen && !change) {
			const notice = liveEndedNotice(m);
			if (notice) return [notice, ...convert(m, false)];
		}
	}
	return convert(m, false);
}

/**
 * Custom session entry type durably recording `{ entryId }` of a failed assistant turn that Retry or resume replaced,
 * or `{ entryId, dropped: true }` when the live context dropped the turn without a Retry replacing it. A rebuild
 * leaves the turn out either way; a manual Retry may still select a `dropped: true` turn until Retry's own entry marks
 * it replaced.
 */
export const RETRY_REPLACED_TURN_ENTRY_TYPE = "retry-replaced-turn";

/**
 * Custom session entry type durably recording `{ entryId }` of a failed assistant turn that an auto-retry kept: the
 * continuation was sent with the turn and its tool results, so a rebuild keeps it where an assistant answered it,
 * whatever its `retryRecovery` says.
 */
export const RETRY_KEPT_TURN_ENTRY_TYPE = "retry-kept-turn";

/** A turn a session rebuild left out of model context: a failed assistant turn, or a tool result paired with its call. */
export type LeftOutTurn = AssistantMessage | ToolResultMessage;
/**
 * The turns a session rebuild left out of model context right after a message, oldest first: error and aborted
 * assistant turns, each with the tool results paired with its calls.
 *
 * The live context keeps such a turn until a retry drops it, so each request it sends meanwhile holds the turn: its
 * text and tool calls, where it has any, and its request controls (`AssistantMessage.requestControls`). The turns stay
 * out of `Agent.state.messages` and are restored into the request history before extension `context` hooks run
 * ({@link restoreLeftOutTurns}), so hooks and `structuredClone` receive them as ordinary messages rather than relying
 * on a symbol-keyed property across the hook. Symbol-keyed so the turns never persist or reach the provider wire with
 * the carrier message.
 */
const kLeftOutTurns = Symbol("agent.message.leftOutTurns");

/** Carries the turns left out after a message without exposing a string-keyed property. */
export type LeftOutTurnsCarrier = object & { [kLeftOutTurns]?: readonly LeftOutTurn[] };

/**
 * The id of the session entry that stores an assistant message. A live reply gets it when it is persisted. A
 * model-context rebuild hands out a reply that failed, was stopped or was cut off as a copy that has it, and every
 * other reply as stored; a display transcript hands out every reply as stored. A later Retry, resume or drop then finds
 * the entry by id: the content a rebuild hands out can differ from the stored content (it strips tool calls whose
 * results are off the path), and a content match would then miss.
 */
export const kPersistedSessionEntryId = Symbol("persistedSessionEntryId");

/** An assistant message that knows the session entry storing it ({@link kPersistedSessionEntryId}). */
export type PersistedAssistantMessage = AssistantMessage & { [kPersistedSessionEntryId]?: string };

/** Cached carrier copies with {@link kLeftOutTurns} stripped, keeping message identity stable across requests. */
const withoutLeftOutTurnsCache = new WeakMap<AgentMessage, AgentMessage>();

/** The turns a session rebuild left out right after `message`, oldest first. */
export function getLeftOutTurns(message: LeftOutTurnsCarrier | null | undefined): readonly LeftOutTurn[] | undefined {
	return message?.[kLeftOutTurns];
}

/** Records the turns a session rebuild left out right after `message`. */
export function setLeftOutTurns(message: LeftOutTurnsCarrier, turns: readonly LeftOutTurn[]): void {
	message[kLeftOutTurns] = turns;
}

/** Copies the turns left out after `source` to its projected message. */
export function copyLeftOutTurns(target: LeftOutTurnsCarrier, source: LeftOutTurnsCarrier): void {
	const turns = source[kLeftOutTurns];
	if (turns !== undefined) target[kLeftOutTurns] = turns;
}

/**
 * `message` without any carried {@link kLeftOutTurns}, cached by identity so per-request hook projection tracking
 * (`ExtensionRunner.#contextProjections`) and conversion caches see the same carrier identity across requests.
 */
export function withoutLeftOutTurns<T extends AgentMessage>(message: T): T {
	if (getLeftOutTurns(message) === undefined) return message;
	const cached = withoutLeftOutTurnsCache.get(message);
	if (cached !== undefined) return cached as T;
	const bare: T & LeftOutTurnsCarrier = { ...message };
	delete bare[kLeftOutTurns];
	withoutLeftOutTurnsCache.set(message, bare);
	return bare;
}

/**
 * The first real continuation boundary after `messages[index]`; undefined when none follows.
 * Skips per-call context messages, rows excluded from model context (`excludeFromContext`), eval runtime snapshots
 * (which reach the model as runtime context but are not conversation turns), custom or hook rows with malformed
 * content, and non-user `custom` messages that carry no durable `startedTurn: true` evidence (including
 * `triggerTurn: false` notes and legacy custom rows written by older builds where it is ambiguous whether the row
 * started a turn). If a skipped row itself carries a failed assistant turn (e.g. a Retry past a custom note that
 * failed again), that assistant turn is returned so the earlier failure on `messages[index]` is not restored.
 * The live context still held the turns left out after `messages[index]` ({@link getLeftOutTurns}) when it sent that
 * boundary, unless it is an assistant turn: a retry drops a failed turn before asking again, and the retry's answer
 * comes next.
 */
export function messageAfterLeftOutTurns(messages: readonly AgentMessage[], index: number): AgentMessage | undefined {
	for (let next = index + 1; next < messages.length; next++) {
		const message = messages[next];
		if (
			isPerCallContextMessage(message) ||
			isExcludedFromContext(message) ||
			((message.role === "custom" || message.role === "hookMessage") && !isCustomMessageContent(message.content)) ||
			(message.role === "custom" && !isUserAuthoredMessage(message) && message.startedTurn !== true) ||
			isEvalStateContext(message)
		) {
			const interveningAssistant = getLeftOutTurns(message)?.find(turn => turn.role === "assistant");
			if (interveningAssistant) return interveningAssistant;
			continue;
		}
		return message;
	}
	return undefined;
}

/**
 * The turns a session rebuild left out right after `messages[index]` ({@link getLeftOutTurns}), and whether they go
 * back into the request history after it: the live context held them until a retry dropped them, so they go back
 * where a real continuation boundary other than an assistant turn follows ({@link messageAfterLeftOutTurns}). `open`
 * when only non-boundary rows follow them: a message appended later decides. Undefined when none were left out there.
 */
function leftOutTurnsAt(
	messages: readonly AgentMessage[],
	index: number,
): { turns: readonly LeftOutTurn[]; back: boolean; open: boolean } | undefined {
	const turns = getLeftOutTurns(messages[index]);
	if (!turns?.length) return undefined;
	const next = messageAfterLeftOutTurns(messages, index);
	return { turns, back: next !== undefined && next.role !== "assistant", open: next === undefined };
}

/**
 * Restores left-out failed turns ({@link getLeftOutTurns}) into a request-history copy before extension `context`
 * hooks run, without mutating `Agent.state.messages`. Each carrier is replaced with its cached
 * {@link withoutLeftOutTurns} copy so neither `emitContext` (which runs `structuredClone`, dropping symbol properties)
 * nor `convertToLlm` relies on the carrier symbol afterwards or revives an uncontinued tail after a hook appends
 * per-call messages.
 */
export function restoreLeftOutTurns(messages: AgentMessage[]): AgentMessage[] {
	let hasCarrier = false;
	for (let i = 0; i < messages.length; i++) {
		if (getLeftOutTurns(messages[i]) !== undefined) {
			hasCarrier = true;
			break;
		}
	}
	if (!hasCarrier) return messages;
	const restored: AgentMessage[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		const leftOut = leftOutTurnsAt(messages, i);
		if (leftOut) {
			restored.push(withoutLeftOutTurns(message));
			if (leftOut.back) restored.push(...leftOut.turns);
		} else {
			restored.push(getLeftOutTurns(message) !== undefined ? withoutLeftOutTurns(message) : message);
		}
	}
	return restored;
}

/** A converted viewer message and its position in the source and converted histories. */
export interface ContextViewMessage {
	message: Message;
	sourceIndex: number;
	/** The source message this converted message came from (the restored turn itself for left-out turns). */
	sourceMessage: AgentMessage;
	convertedIndex: number;
}

/**
 * Convert history for inspection without reading or populating the per-message
 * and array conversion caches. Steering messages show the envelope
 * {@link wrapSteeringForModel} sends (sharing its wrapper cache); it maps
 * one-to-one, so source indices hold. Mirrors the {@link convertToLlm} loop
 * through {@link convertMessageAt}, then applies the send path's replay policy
 * (`toProviderReplayMessage`): provider refusals are dropped and provider-error
 * tool placeholders lose the provider's error text.
 *
 * Kept separate from `convertToLlm` because the viewer needs source indices:
 * reporting them from `convertToLlm` would add a per-message callback and
 * disable its cache shortcuts, a cost every request would pay even when
 * `/context` is never opened.
 */
export function convertMessagesForContextView(messages: AgentMessage[], model?: Model): ContextViewMessage[] {
	const modelMessages = wrapSteeringForModel(messages);
	const includeInterruptedThinking = model !== undefined && readerIncludesThinking(model);
	const result: ContextViewMessage[] = [];
	const add = (fragment: readonly Message[], sourceIndex: number, sourceMessage: AgentMessage) => {
		for (const message of fragment) {
			const replay = toProviderReplayMessage(message);
			if (replay) result.push({ message: replay, sourceIndex, sourceMessage, convertedIndex: result.length });
		}
	};
	const voice: VoiceScope = { open: false };
	for (let sourceIndex = 0; sourceIndex < modelMessages.length; sourceIndex++) {
		add(
			convertMessageAt(modelMessages, sourceIndex, includeInterruptedThinking, voice, convertOne),
			sourceIndex,
			messages[sourceIndex],
		);
		const leftOut = leftOutTurnsAt(modelMessages, sourceIndex);
		if (!leftOut?.back) continue;
		for (const turn of leftOut.turns) add(convertOne(turn, false), sourceIndex, turn);
	}
	return result;
}

/** Cached per-message conversion. Reuses the stored fragment while identity and
 *  `interruptedNext` neighbor state hold; recomputes on a neighbor flip. */
function convertOneCached(
	m: AgentMessage,
	interruptedNext: boolean,
	obfuscator: SecretObfuscator | undefined,
	projection: object | undefined,
): Message[] {
	let key: object | undefined;
	if (projection) {
		if (m.role === "user" && m.richText) {
			key = projection;
		} else if (m.role === "custom" && isUserInvokedSkillPrompt(m)) {
			const details = (m as CustomMessage<SkillPromptDetails>).details;
			if (details?.bodyRichText !== undefined || details?.argsRichText !== undefined) key = projection;
		}
	}
	const cached = convertCache.get(m);
	if (cached !== undefined && cached.interruptedNext === interruptedNext && cached.projection === key) {
		return cached.fragment;
	}
	const fragment = convertOne(m, interruptedNext, obfuscator);
	for (const message of fragment) copyPerCallContextMessage(message, m);
	convertCache.set(m, { interruptedNext, projection: key, fragment });
	return fragment;
}

/**
 * Appends the fragments of `turns`, put back after a message ({@link leftOutTurnsAt}), to `out`, each converted as
 * {@link convertToLlm} converts a message: none is followed by its interrupted-thinking marker, which a rebuild keeps
 * with the turn instead of leaving it out.
 */
function pushLeftOutTurns(
	out: Message[],
	turns: readonly LeftOutTurn[],
	convert: (m: AgentMessage, interruptedNext: boolean) => readonly Message[],
): void {
	for (const turn of turns) {
		for (const msg of convert(turn, false)) out.push(msg);
	}
}

/** A turn the user wrote: a user message, or a user-initiated custom prompt (`/skill:`, collab). */
export function isUserAuthoredMessage(message: AgentMessage): boolean {
	return message.role === "user" || (message.role === "custom" && isUserTurnInitiator(message));
}

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 * A saved interrupted-thinking quote replays only for a known, eligible reader.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Compaction's generateSummary (for summarization)
 * - Custom extensions and tools
 *
 * Settled history converts once and is reused per message identity: an
 * append-only turn on the same array re-pays only the new suffix, and an
 * unchanged re-convert of the same array hands back the same outer `Message[]`.
 * Owner mutations (prune/shake/strip-images) invalidate the affected message
 * through the shared registry before the next pass.
 *
 * {@link convertMessagesForContextView} mirrors this loop through
 * {@link convertMessageAt}; it stays separate so the index mapping `/context`
 * needs adds no cost here.
 */
export function convertToLlm(messages: AgentMessage[], model?: Model, obfuscator?: SecretObfuscator): Message[] {
	const projection = obfuscator?.projectionKey;
	const len = messages.length;
	const includeInterruptedThinking = model !== undefined && readerIncludesThinking(model);
	const memo = convertArrayCache.get(messages);
	const reusable =
		memo !== undefined &&
		memo.generation === convertGeneration &&
		memo.projection === projection &&
		memo.includeInterruptedThinking === includeInterruptedThinking;
	const tail = len > 0 ? messages[len - 1] : undefined;

	// Exact-repeat: same array, same length, same trailing identity → reuse the
	// outer array. The tail-identity check rejects the streaming snapshot swap
	// (partial → settled trailing keeps array identity/length but mints a fresh
	// tail), so a settled tail never reads a stale mid-stream fragment.
	if (reusable && memo.length === len && tail === memo.tail) {
		return memo.output;
	}

	// Slice-on-growth: same array grew by append. Every interior message is
	// immutable under one array identity, so copy the unchanged prefix output
	// (messages[0 .. lastLen-1)) and reconvert only the old boundary message
	// (neighbor-sensitive: a following interrupted-thinking marker may now exist,
	// or a message after the turns a rebuild left out after it) plus the
	// appended suffix. The boundary-identity check (old tail still sits at its
	// old index) rejects an in-place interior splice-replace that grew the array
	// while swapping earlier identities, forcing a full rebuild; so does a
	// prefix whose left-out turns wait on what comes after it.
	let out: Message[];
	let start: number;
	const voice: VoiceScope = { open: false };
	if (
		reusable &&
		len > memo.length &&
		memo.length > 0 &&
		messages[memo.length - 1] === memo.tail &&
		memo.prefixOutputLen <= memo.output.length &&
		!memo.leftOutOpen
	) {
		out = memo.output.slice(0, memo.prefixOutputLen);
		start = memo.length - 1;
		voice.open = memo.prefixVoiceOpen;
	} else {
		out = [];
		start = 0;
	}

	// Output length contributed by messages[0 .. len-1), captured when the loop
	// reaches the final index so the next growth can reuse this prefix.
	let prefixOutputLen = 0;
	let prefixVoiceOpen = false;
	const convert = (m: AgentMessage, interruptedNext: boolean) =>
		convertOneCached(m, interruptedNext, obfuscator, projection);
	let leftOutOpen = false;
	for (let i = start; i < len; i++) {
		if (i === len - 1) {
			prefixOutputLen = out.length;
			prefixVoiceOpen = voice.open;
		}
		const fragment = convertMessageAt(messages, i, includeInterruptedThinking, voice, convert);
		for (const msg of fragment) out.push(msg);
		const leftOut = leftOutTurnsAt(messages, i);
		if (leftOut?.back) pushLeftOutTurns(out, leftOut.turns, convert);
		else if (leftOut?.open && i < len - 1) leftOutOpen = true;
	}
	if (len === 0) prefixOutputLen = 0;

	// Record for the next call's shortcuts. `out` is a fresh array (slice or new),
	// so a prior caller holding the previous memo output never sees it grow.
	convertArrayCache.set(messages, {
		generation: convertGeneration,
		projection,
		includeInterruptedThinking,
		length: len,
		output: out,
		tail,
		prefixOutputLen,
		prefixVoiceOpen,
		leftOutOpen,
	});
	return out;
}
