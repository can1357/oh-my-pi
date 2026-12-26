import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	AnthropicFallbackCreditHandle,
	Api,
	Context,
	FetchImpl,
	Model,
	OpenAIResponseInclude,
	RawSseEvent,
} from "@oh-my-pi/pi-ai/types";
import { clearGitLabDuoDirectAccessCache, getGitLabDuoModels } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createCodexTestToken } from "./helpers/tai5";
import { sseResponse } from "./helpers/uai5";

const LOOPBACK_ORIGIN = "http://127.0.0.1:1";
const ISOLATED_ENV_KEYS = [
	"AZURE_OPENAI_BASE_URL",
	"AZURE_OPENAI_RESOURCE_NAME",
	"CLAUDE_CODE_USE_FOUNDRY",
	"FOUNDRY_BASE_URL",
	"PI_CODEX_WEBSOCKET",
	"PI_OPENROUTER_RESPONSES",
] as const;

const context: Context = {
	messages: [{ role: "user", content: "Say hello", timestamp: 0 }],
};

function anthropicSseResponse(text: string): Response {
	const events = [
		["message_start", { message: { id: "msg_test", usage: { input_tokens: 4, output_tokens: 0 } } }],
		["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { index: 0, delta: { type: "text_delta", text } }],
		["content_block_stop", { index: 0 }],
		["message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
		["message_stop", {}],
	] as const;
	const body = events
		.map(([event, fields]) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...fields })}\n\n`)
		.join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function expectTerminalDrain(
	model: Model<Api>,
	body: string,
	isTerminal: (event: RawSseEvent) => boolean,
	tail = "",
): Promise<void> {
	const terminalSeen = Promise.withResolvers<void>();
	const releaseTail = Promise.withResolvers<void>();
	const encoder = new TextEncoder();
	const fetch: FetchImpl = async () => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(body));
				void releaseTail.promise.then(() => {
					if (tail) controller.enqueue(encoder.encode(tail));
					controller.close();
				});
			},
		});
		return new Response(stream, { headers: { "content-type": "text/event-stream" } });
	};
	const completion = completeSimple(model, context, {
		apiKey: "test-key",
		fetch,
		waitForTerminalDrain: true,
		onSseEvent: event => {
			if (isTerminal(event)) terminalSeen.resolve();
		},
	});
	await terminalSeen.promise;
	try {
		const state = await Promise.race([completion.then(() => "settled"), Bun.sleep(20).then(() => "draining")]);
		expect(state).toBe("draining");
	} finally {
		releaseTail.resolve();
	}
	expect((await completion).stopReason).toBe("stop");
}

function completionsSseBody(text: string): string {
	const chunk = (choices: unknown[], usage?: object) =>
		`data: ${JSON.stringify({ id: "chat_test", object: "chat.completion.chunk", choices, usage })}\n\n`;
	return (
		chunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]) +
		chunk([{ index: 0, delta: {}, finish_reason: "stop" }], {
			prompt_tokens: 3,
			completion_tokens: 1,
			total_tokens: 4,
		})
	);
}

function responsesSseResponse(text = "ok"): Response {
	const item = {
		id: "msg_1",
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return sseResponse([
		{ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				output: [item],
				usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
			},
		},
	]);
}

describe("mapOptionsForApi option forwarding", () => {
	let savedEnv: Record<string, string | undefined>;

	beforeEach(() => {
		savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map(key => [key, Bun.env[key]]));
		Bun.env.AZURE_OPENAI_BASE_URL = `${LOOPBACK_ORIGIN}/openai/v1`;
		delete Bun.env.AZURE_OPENAI_RESOURCE_NAME;
		Bun.env.CLAUDE_CODE_USE_FOUNDRY = "0";
		delete Bun.env.FOUNDRY_BASE_URL;
		Bun.env.PI_CODEX_WEBSOCKET = "0";
		Bun.env.PI_OPENROUTER_RESPONSES = "1";
	});

	afterEach(() => {
		clearGitLabDuoDirectAccessCache();
		for (const key of ISOLATED_ENV_KEYS) {
			const previous = savedEnv[key];
			if (previous === undefined) delete Bun.env[key];
			else Bun.env[key] = previous;
		}
	});

	it("forwards fallbackCreditRedemption through completeSimple to Anthropic requests", async () => {
		const model = buildModel({
			id: "claude-opus-4-8",
			name: "Claude Opus 4.8",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: LOOPBACK_ORIGIN,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});
		const fallbackCreditRedemption: AnthropicFallbackCreditHandle = {
			token: "test-credit-token",
			prefillClaim: false,
			params: {
				model: "claude-fable-5",
				messages: [{ role: "user", content: "Frozen prompt" }],
				max_tokens: 1024,
				stream: true,
			},
			betas: ["fallback-credit-2026-06-01"],
			expiresAt: Date.now() + 60_000,
		};

		let capturedBody: Record<string, unknown> | undefined;
		let capturedHeaders: Headers | undefined;
		const fetch: FetchImpl = async (_input, init) => {
			capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			capturedHeaders = new Headers(init?.headers);
			return anthropicSseResponse("Resumed on fallback");
		};

		const result = await completeSimple(model, context, {
			apiKey: "test-key",
			fetch,
			fallbackCreditRedemption,
		});

		expect(result.stopReason).toBe("stop");
		expect(capturedBody).toMatchObject({
			model: "claude-opus-4-8",
			fallback_credit_token: "test-credit-token",
			messages: [{ role: "user", content: "Frozen prompt" }],
		});
		expect(capturedHeaders?.get("anthropic-beta")).toContain("fallback-credit-2026-06-01");
		expect(result.content).toEqual([{ type: "text", text: "Resumed on fallback" }]);
	});

	it("honors waitForTerminalDrain through completeSimple on Anthropic", async () => {
		const model = buildModel({
			id: "claude-opus-4-8",
			name: "Claude Opus 4.8",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: LOOPBACK_ORIGIN,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});
		await expectTerminalDrain(
			model,
			await anthropicSseResponse("ok").text(),
			event => event.event === "message_stop",
		);
	});

	it("honors waitForTerminalDrain through completeSimple on OpenAI Completions", async () => {
		const model = buildModel({
			id: "gpt-4o-mini",
			name: "GPT-4o Mini",
			api: "openai-completions",
			provider: "openai",
			baseUrl: `${LOOPBACK_ORIGIN}/v1`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		await expectTerminalDrain(
			model,
			completionsSseBody("ok"),
			event => event.data.includes('"finish_reason":"stop"'),
			"data: [DONE]\n\n",
		);
	});

	it.each([
		{
			label: "openai-responses",
			apiKey: "test-key",
			model: buildModel({
				id: "gpt-5",
				name: "GPT-5",
				api: "openai-responses",
				provider: "openai",
				baseUrl: `${LOOPBACK_ORIGIN}/v1`,
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400_000,
				maxTokens: 128_000,
			}),
		},
		{
			label: "azure-openai-responses",
			apiKey: "test-key",
			model: buildModel({
				id: "gpt-5-mini",
				name: "GPT-5 Mini",
				api: "azure-openai-responses",
				provider: "azure",
				baseUrl: `${LOOPBACK_ORIGIN}/openai/v1`,
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400_000,
				maxTokens: 128_000,
			}),
		},
		{
			label: "openai-codex-responses",
			apiKey: createCodexTestToken("acc_test"),
			model: buildModel({
				id: "gpt-5.3-codex-spark",
				name: "GPT-5.3 Codex Spark",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: LOOPBACK_ORIGIN,
				reasoning: true,
				preferWebsockets: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 128_000,
			}),
		},
		{
			label: "openrouter responses",
			apiKey: "test-key",
			model: buildModel({
				id: "openai/gpt-5",
				name: "GPT-5",
				api: "openrouter",
				provider: "openrouter",
				baseUrl: `${LOOPBACK_ORIGIN}/api/v1`,
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400_000,
				maxTokens: 128_000,
			}),
		},
	] satisfies Array<{ label: string; apiKey: string; model: Model<Api> }>)(
		"forwards include through completeSimple for $label",
		async ({ model, apiKey }) => {
			const requestedInclude: OpenAIResponseInclude[] = [
				"reasoning.encrypted_content",
				"web_search_call.action.sources",
			];
			let capturedBody: Record<string, unknown> | undefined;
			const fetch: FetchImpl = async (_input, init) => {
				capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				return responsesSseResponse();
			};

			const result = await completeSimple(model, context, {
				apiKey,
				fetch,
				preferWebsockets: false,
				include: requestedInclude,
			});

			expect(result.stopReason).toBe("stop");
			expect(capturedBody?.include).toEqual(expect.arrayContaining(requestedInclude));
		},
	);

	it("forwards include through completeSimple to the GitLab Duo Responses gateway", async () => {
		clearGitLabDuoDirectAccessCache();
		const duo = getGitLabDuoModels().find(candidate => candidate.id === "duo-chat-gpt-5-codex");
		if (!duo) throw new Error("Expected GitLab Duo Responses model");
		const model: Model<Api> = { ...duo, preferWebsockets: false };
		const requestedInclude: OpenAIResponseInclude[] = [
			"reasoning.encrypted_content",
			"web_search_call.action.sources",
		];
		let capturedBody: Record<string, unknown> | undefined;
		const fetch: FetchImpl = async (input, init) => {
			const url = input instanceof Request ? input.url : input.toString();
			if (url.includes("/direct_access")) {
				return Response.json({ token: "test-token", headers: {} });
			}
			capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			return responsesSseResponse();
		};

		const result = await completeSimple(model, context, {
			apiKey: "test-key",
			fetch,
			include: requestedInclude,
		});

		expect(result.stopReason).toBe("stop");
		expect(capturedBody?.include).toEqual(expect.arrayContaining(requestedInclude));
	});

	it("forwards providerRetryWait through completeSimple on transient provider retries", async () => {
		const model = buildModel({
			id: "claude-opus-4-8",
			name: "Claude Opus 4.8",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: LOOPBACK_ORIGIN,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});
		const waits: number[] = [];
		const retryStarted = Promise.withResolvers<void>();
		const releaseRetry = Promise.withResolvers<void>();
		let attempts = 0;
		const fetch: FetchImpl = async () => {
			attempts++;
			if (attempts === 1) {
				return new Response(
					JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
					{ status: 529, headers: { "content-type": "application/json", "retry-after-ms": "25" } },
				);
			}
			return anthropicSseResponse("Recovered");
		};

		const completion = completeSimple(model, context, {
			apiKey: "test-key",
			fetch,
			providerRetryWait: async delayMs => {
				waits.push(delayMs);
				retryStarted.resolve();
				await releaseRetry.promise;
			},
		});
		await retryStarted.promise;
		await Bun.sleep(10);
		try {
			expect(attempts).toBe(1);
		} finally {
			releaseRetry.resolve();
		}
		const result = await completion;

		expect(result.stopReason).toBe("stop");
		expect(attempts).toBe(2);
		expect(waits).toHaveLength(1);
		expect(waits[0]).toBeGreaterThanOrEqual(25);
	});
});
