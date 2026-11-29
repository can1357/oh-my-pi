import { buildParams, type OpenAIResponsesOptions } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	ImageContent,
	Message,
	Model,
	ModelSpec,
	SimpleStreamOptions,
	TextContent,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { sse, textEvents } from "../fixtures/openai-responses-server";

export type WireItem = Record<string, unknown>;

export const ZERO_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A GPT-5 `openai-responses` model on api.openai.com; `spec` overrides any field. */
export function responsesModel<TApi extends Api = "openai-responses">(
	spec: Partial<ModelSpec<TApi>> = {},
): Model<TApi> {
	return buildModel({
		id: "gpt-5",
		name: spec.id ?? "GPT-5",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_000,
		...spec,
	} as ModelSpec<TApi>);
}

export function assistantMessage(
	model: Model,
	content: AssistantMessage["content"],
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp: 1,
		...extra,
	};
}

export function toolResult(
	toolCallId: string,
	toolName: string,
	content: string | (TextContent | ImageContent)[],
	extra: Partial<ToolResultMessage> = {},
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		isError: false,
		timestamp: 2,
		...extra,
	};
}

/** The replayed `input` list `buildParams` builds for `messages`. */
export function replayInput(
	model: Model<"openai-responses">,
	messages: Message[],
	options?: OpenAIResponsesOptions,
): WireItem[] {
	return buildParams(model, { messages }, options, undefined).params.input as unknown as WireItem[];
}

/** Streams one turn through `streamSimple` against a stub answering "ok"; returns the request body. */
export async function captureRequest(
	model: Model,
	context: Context,
	options: SimpleStreamOptions = {},
): Promise<WireItem> {
	let body: WireItem | undefined;
	const fetch: FetchImpl = async (_input, init) => {
		body = JSON.parse(String(init?.body)) as WireItem;
		return sse(textEvents("ok", "resp_capture"));
	};
	await streamSimple(model, context, { apiKey: "test-key", ...options, fetch }).result();
	if (!body) throw new Error("expected a request");
	return body;
}

/** Fetch serving `responses` in order (the last repeats), logging each request body (`{}` when bodiless). */
export function scriptedFetch(...responses: Array<() => Response>): { fetch: FetchImpl; bodies: WireItem[] } {
	const bodies: WireItem[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		bodies.push(init?.body ? (JSON.parse(String(init.body)) as WireItem) : {});
		return responses[Math.min(bodies.length, responses.length) - 1]();
	};
	return { fetch, bodies };
}
