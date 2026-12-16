import { afterEach, describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type {
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	ProviderSessionState,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as utils from "@oh-my-pi/pi-utils";

type Body = Record<string, unknown>;

const model = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
const explicitPromptCacheModel: Model<"openai-responses"> = {
	...model,
	id: "gpt-5.6",
	identity: classifyModel("openai", "gpt-5.6"),
	name: "GPT-5.6",
	compat: resolveModelPolicy({
		id: "gpt-5.6",
		api: "openai-responses",
		name: "GPT-5.6",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	}).compat,
};
const systemPrompt = ["You are a helpful assistant."];
const explicit = { promptCache: { mode: "explicit" as const } };

afterEach(() => {
	vi.restoreAllMocks();
});

/** SSE stream for one response holding one assistant message per entry; empty text sends no delta. */
function sse(responseId: string, messages: Array<{ text: string; phase?: string }>): Response {
	const events: unknown[] = [{ type: "response.created", response: { id: responseId } }];
	for (const [index, { text, phase }] of messages.entries()) {
		const item = { type: "message", id: `msg_${responseId}_${index}`, role: "assistant", ...(phase && { phase }) };
		events.push(
			{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
			{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
			...(text ? [{ type: "response.output_text.delta", delta: text }] : []),
			{
				type: "response.output_item.done",
				item: { ...item, status: "completed", content: [{ type: "output_text", text }] },
			},
		);
	}
	events.push({
		type: "response.completed",
		response: {
			id: responseId,
			status: "completed",
			usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
		},
	});
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** Rejects every chained request (one carrying previous_response_id) with the given API error. */
function rejectChained(status: number, code: string, message: string) {
	return (request: Body) =>
		typeof request.previous_response_id === "string"
			? Response.json({ error: { message, type: "invalid_request_error", code } }, { status })
			: undefined;
}

/** A Responses user message whose text carries an explicit prompt-cache breakpoint. */
function markedUser(text: string) {
	return { role: "user", content: [{ type: "input_text", text, prompt_cache_breakpoint: { mode: "explicit" } }] };
}

interface HarnessSpec extends OpenAIResponsesOptions {
	model?: Model<"openai-responses">;
	/** Custom reply for request `n`; falls back to answering `Answer n` as `resp_n`. */
	respond?: (request: Body, n: number) => Response | undefined;
}

/** Captures every request body; `run` sends one turn, `converse` appends user turns and answers. */
function harness({ model: requestModel = model, respond, ...overrides }: HarnessSpec = {}) {
	const sent: Body[] = [];
	const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
		const request = JSON.parse(String(init?.body)) as Body;
		sent.push(request);
		const n = sent.length;
		return respond?.(request, n) ?? sse(`resp_${n}`, [{ text: `Answer ${n}` }]);
	}) as FetchImpl;
	const options = {
		apiKey: "test-key",
		sessionId: "stateful-session",
		providerSessionState: new Map<string, ProviderSessionState>(),
		statefulResponses: true,
		fetch,
		...overrides,
	};
	const run = (context: Context, extra?: OpenAIResponsesOptions) =>
		streamOpenAIResponses(requestModel, context, { ...options, ...extra }).result();
	const converse = async (
		prompts: string[],
		{ systemPrompt: prompt }: Pick<Context, "systemPrompt"> = { systemPrompt },
	) => {
		const messages: Context["messages"] = [];
		for (const [index, content] of prompts.entries()) {
			messages.push({ role: "user", content, timestamp: 1000 + index });
			const result = await run({ systemPrompt: prompt && [...prompt], messages: [...messages] });
			expect(result.stopReason).toBe("stop");
			messages.push(result);
		}
		return messages;
	};
	return { sent, options, run, converse };
}

describe("openai-responses stateful chaining", () => {
	it.each(["low" as const, undefined])(
		"chains with previous_response_id, a one-item delta and store: true (reasoning=%s)",
		async reasoning => {
			const { sent, converse } = harness({ reasoning });
			await converse(["First question", "Second question"]);

			expect(sent).toHaveLength(2);
			expect(sent[0]).toMatchObject({ input: [{ role: "developer" }, { role: "user" }] });
			expect(sent.map(request => [request.previous_response_id, request.store])).toEqual([
				[undefined, true],
				["resp_1", true],
			]);
			expect(sent[1]?.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "Second question" }] }]);
		},
	);

	it("breaks the response chain when replay sanitization removes an output item", async () => {
		const commentary = "Waiting for the background job.";
		const { sent, converse } = harness({
			reasoning: "low",
			respond: (_request, n) =>
				n === 1
					? sse("resp_1", [
							{ text: commentary, phase: "commentary" },
							{ text: "", phase: "final_answer" },
						])
					: undefined,
		});
		await converse(["First question", "Second question"]);

		expect(sent[1]?.previous_response_id).toBeUndefined();
		const replay = sent[1]?.input as Body[];
		expect(replay).toContainEqual(
			expect.objectContaining({
				role: "assistant",
				phase: "commentary",
				content: [{ type: "output_text", text: commentary }],
			}),
		);
		expect(replay).not.toContainEqual(expect.objectContaining({ role: "assistant", phase: "final_answer" }));
	});

	it.each([false, true])(
		"marks each appended tool output and user turn through append and edited replay, images=%s",
		async images => {
			const { sent, run } = harness({
				...explicit,
				model: { ...explicitPromptCacheModel, input: ["text", "image"] },
			});
			const call: AssistantMessage = {
				role: "assistant",
				content: [{ type: "toolCall", id: "call_read", name: "read", arguments: {} }],
				api: "openai-responses",
				provider: "openai",
				model: explicitPromptCacheModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1,
			};
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				content: [{ type: "text", text: "original file" }],
				isError: false,
				timestamp: 2,
			};
			if (images) result.content.push({ type: "image", data: "aW1hZ2U=", mimeType: "image/png" });
			const context: Context = { messages: [{ role: "user", content: "read files", timestamp: 0 }, call, result] };

			context.messages.push(
				await run(context),
				{ ...call, content: [{ type: "toolCall", id: "call_next", name: "read", arguments: {} }] },
				{ ...result, toolCallId: "call_next", content: [{ type: "text", text: "next file" }] },
			);
			expect(JSON.stringify(sent[0]?.input)).toContain("prompt_cache_breakpoint");
			context.messages.push(await run(context));
			expect(sent[1]?.previous_response_id).toBe("resp_1");
			expect(sent[1]?.input).toEqual([
				expect.objectContaining({ type: "function_call", call_id: "call_next" }),
				{
					type: "function_call_output",
					call_id: "call_next",
					output: [{ type: "input_text", text: "next file", prompt_cache_breakpoint: { mode: "explicit" } }],
				},
			]);

			result.content[0] = { type: "text", text: "edited file" };
			context.messages.push({ role: "user", content: "read edited files", timestamp: 3 });
			context.messages.push(await run(context), { role: "user", content: "continue", timestamp: 4 });
			expect(sent[2]?.previous_response_id).toBeUndefined();
			expect(JSON.stringify(sent[2]?.input)).toContain("edited file");
			expect(JSON.stringify(sent[2]?.input)).toContain("prompt_cache_breakpoint");

			expect((await run(context)).stopReason).toBe("stop");
			expect(sent).toHaveLength(4);
			expect(sent[3]?.previous_response_id).toBe("resp_3");
			expect(sent[3]?.input).toEqual([markedUser("continue")]);
		},
	);

	it.each([
		["with", systemPrompt],
		["without", undefined],
	] as const)("chains explicit-cache turns %s a system prompt, marking each new user turn", async (_label, prompt) => {
		const { sent, converse } = harness({ ...explicit, model: explicitPromptCacheModel });
		await converse(["First question", "Second question", "Third question"], { systemPrompt: prompt && [...prompt] });

		expect(sent.map(request => request.previous_response_id)).toEqual([undefined, "resp_1", "resp_2"]);
		const developer = prompt
			? [
					{
						role: "developer",
						content: [{ type: "input_text", text: prompt[0], prompt_cache_breakpoint: { mode: "explicit" } }],
					},
				]
			: [];
		expect(sent.map(request => request.input)).toEqual([
			[...developer, markedUser("First question")],
			[markedUser("Second question")],
			[markedUser("Third question")],
		]);
	});

	it("re-enables an explicit cache breakpoint after a markerless chained turn", async () => {
		const { sent, run } = harness({ model: explicitPromptCacheModel });
		const messages: Context["messages"] = [{ role: "user", content: "First question", timestamp: 1000 }];
		messages.push(await run({ messages: [...messages] }, { promptCache: { mode: "explicit", breakpoint: "none" } }));
		messages.push({ role: "user", content: "Second question", timestamp: 1001 });
		messages.push(await run({ messages: [...messages] }, explicit));
		messages.push({ role: "user", content: "Third question", timestamp: 1002 });
		await run({ messages }, explicit);

		expect(JSON.stringify(sent[0]?.input)).not.toContain("prompt_cache_breakpoint");
		expect(sent[1]?.previous_response_id).toBeUndefined();
		expect(JSON.stringify(sent[1]?.input)).toContain("prompt_cache_breakpoint");
		expect(sent[2]?.previous_response_id).toBe("resp_2");
		expect(sent[2]?.input).toEqual([markedUser("Third question")]);
	});

	it("recomputes a cache breakpoint when an edited system prompt resets the chain", async () => {
		const { sent, run } = harness({ ...explicit, model: explicitPromptCacheModel });
		const messages: Context["messages"] = [{ role: "user", content: "First question", timestamp: 1000 }];
		messages.push(await run({ systemPrompt: ["Original system prompt"], messages: [...messages] }));
		messages.push({ role: "user", content: "Second question", timestamp: 1001 });
		messages.push(await run({ systemPrompt: ["Edited system prompt"], messages: [...messages] }));
		messages.push({ role: "user", content: "Third question", timestamp: 1002 });
		await run({ systemPrompt: ["Edited system prompt"], messages });

		expect(sent[1]?.previous_response_id).toBeUndefined();
		expect(JSON.stringify(sent[1]?.input)).toContain("Edited system prompt");
		expect(JSON.stringify(sent[1]?.input)).toContain("prompt_cache_breakpoint");
		expect(sent[2]?.previous_response_id).toBe("resp_2");
		expect(sent[2]?.input).toEqual([markedUser("Third question")]);
	});

	it("replays mutated history in full with every user turn marked", async () => {
		const { sent, run } = harness({ ...explicit, model: explicitPromptCacheModel });
		const oldestUser = { role: "user" as const, content: "Oldest stable question", timestamp: 1000 };
		const firstUser = { role: "user" as const, content: "First question", timestamp: 1001 };
		const firstResponse = await run({ messages: [oldestUser, firstUser] });
		const edited = { ...oldestUser, content: "Edited oldest question" };
		await run({
			messages: [edited, firstUser, firstResponse, { role: "user", content: "Second question", timestamp: 1002 }],
		});

		expect(sent).toHaveLength(2);
		expect(sent[1]?.previous_response_id).toBeUndefined();
		const replay = sent[1]?.input as unknown[];
		expect(replay.slice(0, 2)).toEqual([markedUser("Edited oldest question"), markedUser("First question")]);
	});

	it.each([
		["a rejected", rejectChained(404, "previous_response_not_found", "Previous response not found.")],
		["a blocked invalid_prompt", rejectChained(400, "invalid_prompt", "Request blocked.")],
	])("retries %s previous_response_id with the full transcript", async (_name, respond) => {
		const { sent, converse } = harness({ reasoning: "low", respond });
		const messages = await converse(["First question", "Second question"]);

		expect(JSON.stringify(messages[3]?.content)).toContain("Answer 3");
		expect(sent.map(request => request.previous_response_id)).toEqual([undefined, "resp_1", undefined]);
		expect(JSON.stringify(sent[2]?.input)).toContain("First question");
		expect(JSON.stringify(sent[2]?.input)).toContain("Second question");
	});

	it("never replays the full transcript after an explicit prompt-policy refusal of the chained request", async () => {
		const refusal =
			"Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt.";
		const { sent, converse, run } = harness({
			reasoning: "low",
			respond: rejectChained(400, "invalid_prompt", refusal),
		});
		const messages = await converse(["First question"]);
		messages.push({ role: "user", content: "Second question", timestamp: 2000 });
		const result = await run({ systemPrompt: [...systemPrompt], messages });

		expect(sent.map(request => request.previous_response_id)).toEqual([undefined, "resp_1"]);
		expect(result.stopReason).toBe("error");
		expect(result.stopDetails).toEqual({ type: "refusal", category: "provider_policy" });
		expect(AIError.is(result.errorId, AIError.Flag.ContentBlocked)).toBe(true);
	});

	it("disables chaining for the session after repeated stale failures and stops forcing store", async () => {
		const { sent, converse } = harness({
			reasoning: "low",
			respond: rejectChained(404, "previous_response_not_found", "Previous response not found."),
		});
		await converse(["Question 1", "Question 2", "Question 3", "Question 4", "Question 5"]);

		// Turns 2-4 each attempt one delta (rejected) + one full retry; after the
		// third consecutive stale failure chaining is disabled, so turn 5 issues a
		// single full-context request without forcing store.
		expect(sent).toHaveLength(8);
		expect(sent.filter(request => typeof request.previous_response_id === "string")).toHaveLength(3);
		expect(sent[7]?.previous_response_id).toBeUndefined();
		expect(sent[7]?.store).toBe(false);
	});

	it("disables chaining categorically when the org has Zero Data Retention enabled", async () => {
		const { sent, converse } = harness({
			reasoning: "low",
			respond: rejectChained(
				400,
				"zero_data_retention",
				"Previous response cannot be used for this organization due to Zero Data Retention.",
			),
		});
		await converse(["Question 1", "Question 2", "Question 3"]);

		// Turn 2 tries chaining, gets a ZDR 400 and retries once with the full
		// transcript and store: false. Turn 3: chaining is permanently disabled.
		expect(sent.map(request => [request.previous_response_id, request.store])).toEqual([
			[undefined, true],
			["resp_1", true],
			[undefined, false],
			[undefined, false],
		]);
	});

	it.each([
		["chains by default against the official API", "openai", undefined, undefined, undefined, true],
		["stays stateless by default off the official API", "custom", undefined, undefined, undefined, false],
		["opts a custom endpoint into chaining without official-only fields", "custom", true, undefined, undefined, true],
		["opts an official endpoint out of chaining", "openai", false, undefined, undefined, false],
		["lets the env opt-out override model opt-in", "custom", true, "0", undefined, false],
		["lets the env opt-in override model opt-out", "openai", false, "1", undefined, true],
		["lets the call opt-in override env and model opt-outs", "custom", false, "0", true, true],
		["lets the call opt-out override env and model opt-ins", "openai", true, "1", false, false],
		[
			"preserves model opt-in through OpenRouter's Responses dispatch",
			"openrouter",
			true,
			undefined,
			undefined,
			true,
		],
	] as const)("%s", async (_name, provider, compatValue, envValue, callValue, enabled) => {
		const originalFlag = utils.$flag;
		vi.spyOn(utils, "$flag").mockImplementation((name, fallback) =>
			name === "PI_OPENAI_STATEFUL" ? utils.parseFlag(envValue, fallback) : originalFlag(name, fallback),
		);
		const endpointModel = buildModel({
			...model,
			api: provider === "openrouter" ? "openrouter" : "openai-responses",
			provider,
			baseUrl: provider === "openai" ? model.baseUrl : "https://proxy.example.com/v1",
			compat: { statefulResponses: compatValue },
		});
		const { sent, options } = harness({ statefulResponses: callValue, textVerbosity: "medium" });
		const firstUser = { role: "user" as const, content: "First question", timestamp: 1000 };
		const firstResponse = await stream(endpointModel, { systemPrompt, messages: [firstUser] }, options).result();
		const secondUser = { role: "user" as const, content: "Second question", timestamp: 1001 };
		const secondResponse = await stream(
			endpointModel,
			{ systemPrompt, messages: [firstUser, firstResponse, secondUser] },
			options,
		).result();

		expect([firstResponse.stopReason, secondResponse.stopReason]).toEqual(["stop", "stop"]);
		expect(sent.map(request => [request.previous_response_id, request.store])).toEqual([
			[undefined, enabled],
			[enabled ? "resp_1" : undefined, enabled],
		]);
		if (enabled) {
			expect(sent[1]?.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "Second question" }] }]);
		} else {
			expect(JSON.stringify(sent[1]?.input)).toContain("First question");
		}
		if (provider !== "openai") {
			expect(sent[0]?.text).toBeUndefined();
			expect(sent[0]?.stream_options).toBeUndefined();
			expect(sent[0]?.prompt_cache_retention).toBeUndefined();
		}
	});
});
