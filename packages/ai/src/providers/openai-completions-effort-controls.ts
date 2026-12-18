import type { OpenAIMidTurnEffortFormat } from "@oh-my-pi/pi-catalog/types";
import type {
	AssistantMessage,
	Context,
	DeveloperMessage,
	Message,
	Model,
	OpenAICompletionsEffortControls,
} from "../types";

const COMPLETIONS_SYSTEM_CONTROL = Symbol("completionsSystemControl");

type CompletionsSystemControlCarrier = DeveloperMessage & { [COMPLETIONS_SYSTEM_CONTROL]?: string };

/**
 * DeepSeek-V4.1 `dsv41_chat_template.jinja` / `sushi` effort-word-to-budget scale (1–100).
 * Matches `sushi/src/dsv41/dsv41_chat.zig` (`low=50, medium=62, high=75, xhigh=87, max=100`).
 */
const DEEPSEEK_V41_EFFORT_BUDGETS: Readonly<Record<string, number>> = {
	minimal: 25,
	low: 50,
	medium: 62,
	high: 75,
	xhigh: 87,
	max: 100,
};

/** Returns the synthetic mid-conversation system control text attached to `message`, if any. */
export function completionsSystemControlOf(message: Message): string | undefined {
	if (message.role !== "developer") return undefined;
	return (message as CompletionsSystemControlCarrier)[COMPLETIONS_SYSTEM_CONTROL];
}

/** Records the pinned top-level and tail effort on the response so later requests replay byte-identically. */
export function recordCompletionsEffortControls(
	output: AssistantMessage,
	controls: OpenAICompletionsEffortControls | undefined,
): void {
	if (controls) output.completionsEffortControls = controls;
	else delete output.completionsEffortControls;
}

/** Resolves a DeepSeek-V4.1 effort label or numeric string (`"1"`–`"100"`) to its integer 1–100 budget. */
export function resolveDeepseekV41EffortBudget(effort: string | undefined): number | undefined {
	if (effort === undefined) return undefined;
	const normalized = effort.trim().toLowerCase();
	const mapped = DEEPSEEK_V41_EFFORT_BUDGETS[normalized];
	if (mapped !== undefined) return mapped;
	if (/^\d+$/.test(normalized)) {
		const numeric = Number(normalized);
		if (numeric >= 1 && numeric <= 100) return numeric;
	}
	return undefined;
}

/** Exact DeepSeek-V4.1 `dsv41_chat_template.jinja` reasoning-effort directive text. */
export function formatDeepseekSystemEffortMessage(budget: number): string {
	return `Reasoning Effort: ${budget} (range 1-100, the higher the value, the more thorough the reasoning)`;
}

/**
 * Slot for a mid-turn effort control of the request answered at `end`: before its
 * user message, or at `end` inside a tool loop after the latest tool result.
 * Mirrors `anthropicEffortInsertIndex`.
 */
function effortInsertIndex(messages: readonly Message[], end: number): number {
	for (let i = end - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") return end;
		if (message?.role === "user") return i;
	}
	return end;
}

export interface PlanCompletionsEffortControlsInput {
	model: Pick<Model<"openai-completions">, "api" | "provider" | "id">;
	context: Context;
	format: OpenAIMidTurnEffortFormat | undefined;
	enabled: boolean;
	requestedWireEffort: string | undefined;
	minimizedWireEffort?: string;
}

export interface PlanCompletionsEffortControlsResult {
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
		const message = messages[index];
		if (
			message?.role === "assistant" &&
			message.completionsEffortControls?.messageIndex === index &&
			message.api === model.api &&
			message.provider === model.provider &&
			message.model === model.id
		) {
			records.push({ index, controls: message.completionsEffortControls });
		}
	}

	const latest = records.at(-1);
	if (!latest) {
		// First turn (or post-compaction / model-switch re-baseline): set the
		// top-level baseline to the requested effort without minimizing it.
		return {
			context,
			topLevel: requestedWireEffort,
			record: {
				messageIndex: messages.length,
				effort: { topLevel: requestedWireEffort, tail: requestedWireEffort },
			},
		};
	}

	const topLevel = latest.controls.effort.topLevel;
	const topLevelBudget = resolveDeepseekV41EffortBudget(topLevel);
	if (topLevelBudget === undefined) {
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
			const slot = effortInsertIndex(messages, record.index);
			if (slot > 0) inserts.set(slot, recordedBudget);
			tail = recordedEffort;
			tailBudget = recordedBudget;
		}
	}

	const minimizedBudget =
		minimizedWireEffort !== undefined ? resolveDeepseekV41EffortBudget(minimizedWireEffort) : undefined;
	const targetEffort = minimizedBudget !== undefined ? minimizedWireEffort! : requestedWireEffort;
	const targetBudget = minimizedBudget ?? requestedBudget;
	if (targetBudget !== tailBudget) {
		const slot = effortInsertIndex(messages, messages.length);
		if (slot > 0) inserts.set(slot, targetBudget);
		tail = targetEffort;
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
		const marker: CompletionsSystemControlCarrier = {
			role: "developer",
			content: "",
			attribution: "agent",
			timestamp: messages[index - 1]?.timestamp ?? 0,
			[COMPLETIONS_SYSTEM_CONTROL]: formatDeepseekSystemEffortMessage(budget),
		};
		spliced.push(marker);
	};
	for (let index = 0; index < messages.length; index++) {
		pushControl(index);
		spliced.push(messages[index]!);
	}
	pushControl(messages.length);
	return { context: { ...context, messages: spliced }, topLevel, record };
}
