import type { AssistantMessage, Context, Message, Model, ResponsesToolControls, ToolChoice } from "../types";
import type { CapturedHttpErrorResponse } from "../utils/http-inspector";
import { isOpenAIRequestValidationError } from "./openai-request-error";
import type { OpenAIStrictToolsScope } from "./openai-shared";
import { responsesToolControlsOf } from "../utils/tool-carry";
import { declaredToolDefinitions, planToolChanges, type ToolTurn } from "../utils/tool-changes";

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
 * declaration `model`'s newest live record in the transcript made stays, every tool enabled since rides a
 * developer `additional_tools` item at the position it was first sent (replayed there on every
 * later request), and tools no longer enabled stay declared (the host refuses their calls). A tool
 * added that way and redefined since keeps its first definition there (`context.supersededTools`)
 * and is defined again by a later item (see `redefinableTools`).
 * Without a live record (the model's first request, rewritten history) the request declares its tools as-is.
 */
export function planResponsesToolControls(
	context: Context,
	model: Model,
	enabled: boolean,
): { context: Context; record: ResponsesToolControls | undefined } {
	if (!enabled || !context.tools) return { context, record: undefined };
	const turns: ToolTurn[] = [];
	let latest: ResponsesToolControls | undefined;
	context.messages.forEach((message, index) => {
		const controls = responsesToolControlsOf(message, model);
		if (controls?.messageIndex !== index) return;
		latest = controls;
		turns.push({ index, added: controls.added, redefined: controls.redefined });
	});
	// Only a tool an item added can be redefined by another: a top-level one moves with the declaration.
	const topLevel = new Set(latest?.declared);
	const definitions = declaredToolDefinitions(context, name => latest !== undefined && !topLevel.has(name));
	// A recorded name without a definition cannot be re-sent: accepted cache miss (e.g. after a resume).
	const declared = (latest?.declared ?? context.tools.map(tool => tool.name)).filter(name => definitions.has(name));
	const end = context.messages.length;
	const plan = planToolChanges({
		definitions,
		offered: declared,
		turns,
		redefines: true,
		live: { index: end, tools: context.tools, withdraws: false },
	});
	const own = plan.steps.at(-1)?.index === end ? plan.steps.at(-1) : undefined;
	const record: ResponsesToolControls = {
		messageIndex: end,
		declared,
		added: own?.added.flatMap(({ name, definition }) => (definition ? [] : [name])) ?? [],
		...(plan.redefined ? { redefined: plan.redefined } : {}),
	};
	const tools = declared.map(name => definitions.get(name)!);
	if (plan.steps.length === 0) return { context: { ...context, tools }, record };
	const messages: Message[] = [];
	let sent = 0;
	for (const { index, added } of plan.steps) {
		for (; sent < index; sent++) messages.push(context.messages[sent]!);
		messages.push({
			role: "developer",
			content: "",
			additionalTools: added.map(({ name, definition }) => definition ?? definitions.get(name)!),
			timestamp: 0,
		});
	}
	for (; sent < end; sent++) messages.push(context.messages[sent]!);
	return { context: { ...context, tools, messages }, record };
}

/**
 * Plan a request's tool declaration ({@link planResponsesToolControls}) under a forced named
 * `tool_choice`. A choice the planned declaration cannot honor (`keepsForcedChoice`) declares the
 * tools as-is for that request instead.
 */
export function planResponsesRequestTools(
	context: Context,
	model: Model,
	enabled: boolean,
	toolChoice: ToolChoice | undefined,
	keepsForcedChoice: (planned: Context) => boolean,
): { context: Context; record: ResponsesToolControls | undefined } {
	const plan = planResponsesToolControls(context, model, enabled);
	if (plan.record && typeof toolChoice === "object" && !keepsForcedChoice(plan.context)) {
		return { context, record: undefined };
	}
	return plan;
}
