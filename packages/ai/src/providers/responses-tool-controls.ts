import type { AssistantMessage, Context, Message, ResponsesToolControls, Tool, ToolChoice } from "../types";
import type { CapturedHttpErrorResponse } from "../utils/http-inspector";
import { isOpenAIRequestValidationError } from "./openai-request-error";
import type { OpenAIStrictToolsScope } from "./openai-shared";

/** Session-latch key for a model scope whose endpoint rejected `additional_tools` items. */
export function additionalToolsScopeKey(scope: OpenAIStrictToolsScope): string {
	return `${scope.provider}:${scope.baseUrl ?? ""}:${scope.modelId}`;
}

/**
 * Whether a request carrying `additional_tools` items failed validation on one of them. `input` is
 * the input actually sent. Validators name an item by its position (`input[3].tools[0].description`)
 * or only by its type: a named position counts only when it holds a carried item, never
 * `leadingItem` (the Responses Lite declaration item, which carries no tool change).
 */
export function isAdditionalToolsRejection(
	error: unknown,
	captured: CapturedHttpErrorResponse | undefined,
	input: ReadonlyArray<{ type?: unknown }> | undefined,
	leadingItem?: unknown,
): boolean {
	const isCarried = (item: { type?: unknown } | undefined): boolean =>
		item?.type === "additional_tools" &&
		(leadingItem === undefined || (item !== leadingItem && !Bun.deepEquals(item, leadingItem)));
	if (!input?.some(isCarried)) return false;
	if (!isOpenAIRequestValidationError(error, captured)) return false;
	const text = `${error instanceof Error ? error.message : ""}\n${captured?.bodyText ?? ""}`;
	let namesPosition = false;
	for (const match of text.matchAll(/\binput\[(\d+)\]/gi)) {
		namesPosition = true;
		if (isCarried(input[Number(match[1])])) return true;
	}
	return !namesPosition && /additional_tools/i.test(text);
}

/** Records the tool declaration the request sent on its response, for later requests to replay. */
export function recordResponsesToolControls(
	output: AssistantMessage,
	controls: ResponsesToolControls | undefined,
): void {
	if (controls) output.responsesToolControls = controls;
	else delete output.responsesToolControls;
}

/**
 * Keep top-level `tools` byte-stable across a transcript (`supportsAdditionalTools`): the
 * declaration the transcript's newest live record made stays, every tool enabled since rides a
 * developer `additional_tools` item at the position it was first sent (replayed there on every
 * later request), and tools no longer enabled stay declared (the host refuses their calls).
 * Without a live record (first request, rewritten history) the request declares its tools as-is.
 */
export function planResponsesToolControls(
	context: Context,
	enabled: boolean,
): { context: Context; record: ResponsesToolControls | undefined } {
	if (!enabled || !context.tools) return { context, record: undefined };
	const definitions = new Map<string, Tool>();
	for (const tool of context.tools) definitions.set(tool.name, tool);
	for (const tool of context.inactiveTools ?? []) {
		if (!definitions.has(tool.name)) definitions.set(tool.name, tool);
	}
	const active = context.tools.map(tool => tool.name);
	const records: { index: number; controls: ResponsesToolControls }[] = [];
	context.messages.forEach((message, index) => {
		if (message.role === "assistant" && message.responsesToolControls?.messageIndex === index) {
			records.push({ index, controls: message.responsesToolControls });
		}
	});
	// A recorded name without a definition cannot be re-sent: accepted cache miss (e.g. after a resume).
	const declared =
		records.length > 0 ? records.at(-1)!.controls.declared.filter(name => definitions.has(name)) : active;
	const available = new Set(declared);
	const inserts = new Map<number, string[]>();
	for (const { index, controls } of records) {
		const names = controls.added.filter(name => definitions.has(name) && !available.has(name));
		for (const name of names) available.add(name);
		if (names.length > 0) inserts.set(index, names);
	}
	const added = active.filter(name => !available.has(name));
	if (added.length > 0) inserts.set(context.messages.length, added);
	const record: ResponsesToolControls = { messageIndex: context.messages.length, declared, added };
	const tools = declared.map(name => definitions.get(name)!);
	if (inserts.size === 0) return { context: { ...context, tools }, record };
	const messages: Message[] = [];
	const insertAt = (index: number): void => {
		const names = inserts.get(index);
		if (!names) return;
		messages.push({
			role: "developer",
			content: "",
			additionalTools: names.map(name => definitions.get(name)!),
			timestamp: 0,
		});
	};
	context.messages.forEach((message, index) => {
		insertAt(index);
		messages.push(message);
	});
	insertAt(context.messages.length);
	return { context: { ...context, tools, messages }, record };
}

/**
 * Plan a request's tool declaration ({@link planResponsesToolControls}) under a forced named
 * `tool_choice`. A choice the planned declaration cannot honor (`keepsForcedChoice`) declares the
 * tools as-is for that request instead.
 */
export function planResponsesRequestTools(
	context: Context,
	enabled: boolean,
	toolChoice: ToolChoice | undefined,
	keepsForcedChoice: (planned: Context) => boolean,
): { context: Context; record: ResponsesToolControls | undefined } {
	const plan = planResponsesToolControls(context, enabled);
	if (plan.record && typeof toolChoice === "object" && !keepsForcedChoice(plan.context)) {
		return { context, record: undefined };
	}
	return plan;
}
