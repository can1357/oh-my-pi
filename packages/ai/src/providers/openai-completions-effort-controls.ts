import type { OpenAIMidTurnEffortFormat } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { Context, DeveloperMessage, Message, Model, OpenAICompletionsEffortControls } from "../types";
import { completionsSystemControlOf, setCompletionsSystemControl } from "../utils/block-symbols";
import { shouldDropTruncatedThinkingOnlyAssistant } from "./transform-messages";

/**
 * DeepSeek-V4.1 `dsv41_chat_template.jinja` / `sushi` effort-word-to-budget scale (1–100).
 * Matches `sushi/src/dsv41/dsv41_chat.zig` (`low=50, medium=62, high=75, xhigh=87, max=100`).
 * Stored in a `Map` so prototype keys (`"constructor"`, `"__proto__"`) never resolve.
 */
const DEEPSEEK_V41_EFFORT_BUDGETS = new Map<string, number>([
	["minimal", 25],
	["low", 50],
	["medium", 62],
	["high", 75],
	["xhigh", 87],
	["max", 100],
]);

/** Canonical 1–100 integer effort strings (no leading zeros, no whitespace). */
const CANONICAL_NUMERIC_EFFORT_RE = /^(?:[1-9]\d?|100)$/;

/** Resolves a canonical DeepSeek-V4.1 effort label or `"1"`–`"100"` integer string to its 1–100 budget. */
function resolveDeepseekV41EffortBudget(effort: unknown): number | undefined {
	if (typeof effort !== "string") return undefined;
	const mapped = DEEPSEEK_V41_EFFORT_BUDGETS.get(effort);
	if (mapped !== undefined) return mapped;
	if (CANONICAL_NUMERIC_EFFORT_RE.test(effort)) {
		return Number(effort);
	}
	return undefined;
}

/** Validates a persisted `completionsEffortControls` record defensively so tampered transcripts fail closed. */
function readLiveEffortControls(
	message: Message | undefined,
	index: number,
	model: Pick<Model<"openai-completions">, "api" | "provider" | "id">,
): OpenAICompletionsEffortControls | undefined {
	if (message?.role !== "assistant") return undefined;
	if (message.api !== model.api || message.provider !== model.provider || message.model !== model.id) return undefined;
	if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
	if (shouldDropTruncatedThinkingOnlyAssistant(message)) return undefined;
	const controls: unknown = message.completionsEffortControls;
	if (!isRecord(controls) || controls.messageIndex !== index) return undefined;
	const effort = controls.effort;
	if (!isRecord(effort) || typeof effort.topLevel !== "string" || typeof effort.tail !== "string") return undefined;
	if (
		resolveDeepseekV41EffortBudget(effort.topLevel) === undefined ||
		resolveDeepseekV41EffortBudget(effort.tail) === undefined
	) {
		return undefined;
	}
	return { messageIndex: index, effort: { topLevel: effort.topLevel, tail: effort.tail } };
}

/**
 * True when `foldUserMessagesIntoToolResults` folds `message` into a preceding `toolResult`.
 */
function isFoldableUserSideMessage(message: Message | undefined): boolean {
	if (!message) return false;
	if (message.role !== "user" && message.role !== "developer") return false;
	if (message.providerPayload) return false;
	if (message.role === "developer" && (message.additionalTools || completionsSystemControlOf(message) !== undefined)) {
		return false;
	}
	return true;
}

/**
 * Slot for a mid-turn effort control of the request answered at `end`: before its
 * user message, or at `end` inside a tool loop after the latest tool result.
 * When `foldUserAfterToolResult` is enabled, any contiguous run of foldable
 * `user`/`developer` messages after a `toolResult` (or after an unanswered
 * `assistant` `toolCall`, for which `transformMessages` synthesizes a `toolResult`)
 * folds into that `toolResult`, so placing the directive at `end` keeps the run intact.
 */
function effortInsertIndex(messages: readonly Message[], end: number, foldUserAfterToolResult: boolean): number {
	for (let i = end - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") {
			if (shouldDropTruncatedThinkingOnlyAssistant(message)) continue;
			return end;
		}
		if (message?.role === "user") {
			if (foldUserAfterToolResult) {
				let runStart = i;
				while (runStart > 0) {
					const prev = messages[runStart - 1];
					if (isFoldableUserSideMessage(prev)) {
						runStart--;
						continue;
					}
					if (prev?.role === "assistant" && shouldDropTruncatedThinkingOnlyAssistant(prev)) {
						runStart--;
						continue;
					}
					break;
				}
				const before = runStart > 0 ? messages[runStart - 1] : undefined;
				if (
					before?.role === "toolResult" ||
					(before?.role === "assistant" && before.content.some(block => block.type === "toolCall"))
				) {
					return end;
				}
			}
			return i;
		}
	}
	return end;
}

interface PlanCompletionsEffortControlsInput {
	model: Pick<Model<"openai-completions">, "api" | "provider" | "id">;
	context: Context;
	format: OpenAIMidTurnEffortFormat | undefined;
	enabled: boolean;
	requestedWireEffort: string | undefined;
	minimizedWireEffort?: string;
	foldUserAfterToolResult?: boolean;
}

interface PlanCompletionsEffortControlsResult {
	context: Context;
	/** Pinned top-level wire effort to send instead of `requestedWireEffort`, when active. */
	topLevel: string | undefined;
	record: OpenAICompletionsEffortControls | undefined;
}

/**
 * Keep top-level `reasoning_effort` (and `chat_template_kwargs.reasoning_effort`)
 * byte-stable across a conversation on chat-template engines that inject effort at
 * token 0, carrying later effort changes as mid-conversation `role: "system"`
 * messages replayed from persisted `AssistantMessage.completionsEffortControls`.
 */
export function planCompletionsEffortControls({
	model,
	context,
	format,
	enabled,
	requestedWireEffort,
	minimizedWireEffort,
	foldUserAfterToolResult = false,
}: PlanCompletionsEffortControlsInput): PlanCompletionsEffortControlsResult {
	if (format !== "deepseek-system" || !enabled || requestedWireEffort === undefined) {
		return { context, topLevel: undefined, record: undefined };
	}
	const requestedBudget = resolveDeepseekV41EffortBudget(requestedWireEffort);
	if (requestedBudget === undefined) {
		return { context, topLevel: undefined, record: undefined };
	}

	const messages = context.messages;
	const records: { index: number; controls: OpenAICompletionsEffortControls }[] = [];
	for (let index = 0; index < messages.length; index++) {
		const controls = readLiveEffortControls(messages[index], index, model);
		if (controls) records.push({ index, controls });
	}

	const latest = records.at(-1);
	const topLevel = latest?.controls.effort.topLevel;
	const topLevelBudget = resolveDeepseekV41EffortBudget(topLevel);
	if (!latest || topLevel === undefined || topLevelBudget === undefined) {
		// First turn (or post-compaction / model-switch / malformed-record re-baseline):
		// set the top-level baseline to the requested effort without minimizing it.
		return {
			context,
			topLevel: requestedWireEffort,
			record: {
				messageIndex: messages.length,
				effort: { topLevel: requestedWireEffort, tail: requestedWireEffort },
			},
		};
	}

	const inserts = new Map<number, number>();
	let tail = topLevel;
	let tailBudget = topLevelBudget;
	for (const record of records) {
		const recordedEffort = record.controls.effort.tail;
		const recordedBudget = resolveDeepseekV41EffortBudget(recordedEffort);
		if (recordedBudget !== undefined && recordedBudget !== tailBudget) {
			const slot = effortInsertIndex(messages, record.index, foldUserAfterToolResult);
			if (slot > 0) {
				inserts.set(slot, recordedBudget);
				tail = recordedEffort;
				tailBudget = recordedBudget;
			}
		}
	}

	const minimizedBudget = resolveDeepseekV41EffortBudget(minimizedWireEffort);
	const targetEffort =
		minimizedBudget !== undefined && minimizedWireEffort !== undefined ? minimizedWireEffort : requestedWireEffort;
	const targetBudget = minimizedBudget ?? requestedBudget;
	if (targetBudget !== tailBudget) {
		const slot = effortInsertIndex(messages, messages.length, foldUserAfterToolResult);
		if (slot > 0) {
			inserts.set(slot, targetBudget);
			tail = targetEffort;
		}
	}

	const record: OpenAICompletionsEffortControls = {
		messageIndex: messages.length,
		effort: { topLevel, tail },
	};
	if (inserts.size === 0) {
		return { context, topLevel, record };
	}

	const spliced: Message[] = [];
	const pushControl = (index: number): void => {
		const budget = inserts.get(index);
		if (budget === undefined) return;
		const marker: DeveloperMessage = {
			role: "developer",
			content: "",
			attribution: "agent",
			timestamp: messages[index - 1]?.timestamp ?? 0,
		};
		setCompletionsSystemControl(
			marker,
			`Reasoning Effort: ${budget} (range 1-100, the higher the value, the more thorough the reasoning)`,
		);
		spliced.push(marker);
	};
	for (let index = 0; index < messages.length; index++) {
		pushControl(index);
		spliced.push(messages[index]!);
	}
	pushControl(messages.length);
	return { context: { ...context, messages: spliced }, topLevel, record };
}
