import { describe, expect, it, vi } from "bun:test";
import { type BedrockOptions, streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type { FetchImpl, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withEnv } from "./helpers";
import {
	BEDROCK_TEST_CONTEXT,
	bedrockAnthropicChunkEvent,
	bedrockHappyPathFrames,
	bedrockStreamExceptionFrame,
	bedrockTestModel,
	withSkippedBedrockAuth,
} from "./helpers/bedrock-stream";

type Body = Record<string, unknown>;
interface CapturedRequest {
	url: string;
	headers: Headers;
	body: Body;
}

const EVENTSTREAM_HEADERS = { "content-type": "application/vnd.amazon.eventstream" };
const withPreconnect = (fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
	Object.assign(fn, { preconnect: globalThis.fetch.preconnect }) as FetchImpl;

function captureFetch(response: () => Response): { fetch: FetchImpl; requests: CapturedRequest[] } {
	const requests: CapturedRequest[] = [];
	const fetch = withPreconnect(async (input, init) => {
		const raw = init?.body;
		const text = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : String(raw ?? "");
		requests.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(text) as Body });
		return response();
	});
	return { fetch, requests };
}

/** Event-stream response yielding `chunks` one per read, then closing. */
function streamResponse(chunks: Uint8Array[]): Response {
	let index = 0;
	return new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				if (index < chunks.length) controller.enqueue(chunks[index++]!);
				else controller.close();
			},
		}),
		{ headers: EVENTSTREAM_HEADERS },
	);
}

/**
 * Fetch whose response the test drives: `chunks` are served one per read, then
 * reads stall until the request aborts (unless `abortErrorsBody` is off),
 * the reader cancels, or `resume()` delivers the happy-path stream. With
 * `respond: false` the response headers never arrive.
 */
function gatedFetch(chunks: Uint8Array[] = [], { status = 200, respond = true, abortErrorsBody = true } = {}) {
	const requestSignal = Promise.withResolvers<AbortSignal>();
	const bodyRead = Promise.withResolvers<void>();
	const idleRead = Promise.withResolvers<void>();
	const cancelled = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let resume = (): void => {
		throw new Error("response body has not started");
	};
	const fetch = withPreconnect(async (_input, init) => {
		const signal = init?.signal;
		if (!signal) throw new Error("Expected Bedrock request signal");
		requestSignal.resolve(signal);
		if (!respond) {
			const pending = Promise.withResolvers<Response>();
			if (signal.aborted) pending.reject(signal.reason);
			else signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
			return pending.promise;
		}
		const body = new ReadableStream<Uint8Array>(
			{
				start(controller) {
					const onAbort = () => {
						controller.error(signal.reason);
						gate.resolve();
					};
					if (abortErrorsBody) {
						if (signal.aborted) onAbort();
						else signal.addEventListener("abort", onAbort, { once: true });
					}
					resume = () => {
						for (const frame of bedrockHappyPathFrames()) controller.enqueue(frame);
						signal.removeEventListener("abort", onAbort);
						controller.close();
						gate.resolve();
					};
				},
				pull(controller) {
					bodyRead.resolve();
					const chunk = chunks.shift();
					if (chunk) return controller.enqueue(chunk);
					idleRead.resolve();
					return gate.promise;
				},
				cancel() {
					cancelled.resolve();
					gate.resolve();
				},
			},
			{ highWaterMark: 0 },
		);
		return new Response(body, status === 200 ? { headers: EVENTSTREAM_HEADERS } : { status });
	});
	return {
		fetch,
		requestSignal: requestSignal.promise,
		bodyRead: bodyRead.promise,
		idleRead: idleRead.promise,
		cancelled: cancelled.promise,
		resume: () => resume(),
	};
}

const SIGNED_TOOL_CHANGES: Body[] = [
	{
		type: "tool_addition",
		tool: { type: "tool_reference", name: "search" },
		opaque: { key: "bedrock-signed-add", details: ["opaque", { revision: 4 }] },
	},
	{
		type: "tool_removal",
		tool: { type: "tool_reference", name: "legacy_search" },
		opaque: { key: "bedrock-signed-remove", details: ["opaque", { revision: 9 }] },
	},
];

const usage = (input_tokens: number, output_tokens: number, iterations?: Body[]) => ({
	input_tokens,
	output_tokens,
	cache_read_input_tokens: 0,
	cache_creation_input_tokens: 0,
	...(iterations ? { iterations } : {}),
});

const DEFAULT_USAGE = usage(1, 0, [
	{ type: "message", input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 2 },
	{
		type: "compaction",
		input_tokens: 20,
		output_tokens: 3,
		cache_read_input_tokens: 4,
		cache_creation_input_tokens: 1,
	},
]);

/** Native Anthropic stream events for one signed compaction block. */
function compactionEvents(usageFields: Body = DEFAULT_USAGE, includeMessageStop = true): Body[] {
	return [
		{
			type: "message_start",
			message: {
				id: "msg_compaction",
				type: "message",
				role: "assistant",
				model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: usageFields.input_tokens, output_tokens: 0 },
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: {
				type: "compaction",
				content: "Signed compacted context",
				signature: "opaque-bedrock-signature",
				tool_changes: SIGNED_TOOL_CHANGES,
			},
		},
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "compaction", stop_sequence: null }, usage: usageFields },
		...(includeMessageStop ? [{ type: "message_stop" }] : []),
	];
}

/** Splits the first EventStream frame across chunks and coalesces the next two into one. */
function compactionResponse(usageFields?: Body, includeMessageStop?: boolean): Response {
	const frames = compactionEvents(usageFields, includeMessageStop).map(bedrockAnthropicChunkEvent);
	return streamResponse([
		frames[0]!.subarray(0, 5),
		Buffer.concat([frames[0]!.subarray(5), frames[1]!, frames[2]!]),
		...frames.slice(3),
	]);
}

const converseResponse = () => streamResponse(bedrockHappyPathFrames());

const compactionModel = (remoteCompaction?: { enabled?: boolean }) =>
	bedrockTestModel({ compat: { supportsServerCompaction: true }, ...(remoteCompaction ? { remoteCompaction } : {}) });

/** A compaction-mode Bedrock stream. */
const compact = (options: BedrockOptions = {}, model: Model<"bedrock-converse-stream"> = compactionModel()) =>
	streamBedrock(model, BEDROCK_TEST_CONTEXT, {
		bearerToken: "bedrock-test-token",
		anthropicCompaction: {},
		...options,
	});

/** First request body of a compaction `completeSimple` call. */
async function compactionBody(
	model: Model<"bedrock-converse-stream">,
	options: SimpleStreamOptions = {},
): Promise<Body> {
	const { fetch, requests } = captureFetch(() => compactionResponse());
	await completeSimple(model, BEDROCK_TEST_CONTEXT, {
		apiKey: "bedrock-test-token",
		anthropicCompaction: {},
		fetch,
		...options,
	});
	return requests[0]!.body;
}

function expectAbortsAfter(signal: AbortSignal, ms: number): void {
	vi.advanceTimersByTime(ms - 1);
	expect(signal.aborted).toBe(false);
	vi.advanceTimersByTime(1);
	expect(signal.aborted).toBe(true);
}

/** Fake timers with every stream-timeout env override cleared. */
async function withFakeTimers(fn: () => Promise<void>): Promise<void> {
	vi.useFakeTimers();
	try {
		await withEnv(
			{
				PI_STREAM_IDLE_TIMEOUT_MS: undefined,
				PI_OPENAI_STREAM_IDLE_TIMEOUT_MS: undefined,
				PI_STREAM_FIRST_EVENT_TIMEOUT_MS: undefined,
			},
			fn,
		);
	} finally {
		vi.useRealTimers();
	}
}

const TASK_BUDGET = { type: "tokens" as const, total: 1024, remaining: 512 };

describe("Bedrock native compaction transport", () => {
	it("uses authenticated InvokeModelWithResponseStream and returns signed summary usage", async () => {
		const { fetch, requests } = captureFetch(() => compactionResponse());
		const model = compactionModel();
		let hookPayload: unknown;
		let hookModel: unknown;
		const result = await completeSimple(model, BEDROCK_TEST_CONTEXT, {
			apiKey: "bedrock-test-token",
			anthropicCompaction: { instructions: "Keep only verified findings." },
			requestMetadata: { run: "compaction" },
			onPayload: (payload, sourceModel) => {
				hookPayload = payload;
				hookModel = sourceModel;
				return payload;
			},
			fetch,
		});

		const [request] = requests;
		expect(request?.url).toBe(
			"https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20241022-v2%3A0/invoke-with-response-stream",
		);
		expect(hookModel).toBe(model);
		expect(hookPayload).toMatchObject({ anthropic_version: "bedrock-2023-05-31", messages: [{ role: "user" }] });
		expect(Object.fromEntries(request!.headers)).toMatchObject({
			authorization: "Bearer bedrock-test-token",
			"x-amzn-bedrock-request-metadata": '{"run":"compaction"}',
			accept: "application/vnd.amazon.eventstream",
			"x-amzn-bedrock-accept": "application/json",
			"content-type": "application/json",
		});
		expect(request?.body).toMatchObject({
			anthropic_version: "bedrock-2023-05-31",
			anthropic_beta: ["compact-2026-09-04"],
			compaction: { type: "summarize", instructions: "Keep only verified findings." },
			messages: [{ role: "user" }],
		});
		expect(request?.body.messages).toHaveLength(1);
		expect(JSON.stringify(request?.body.messages)).toContain('"hi"');
		expect(request?.body.model).toBeUndefined();
		expect(request?.body.stream).toBeUndefined();
		expect(result.stopDetails).toEqual({ type: "compaction" });
		expect(result.providerPayload).toEqual(
			expect.objectContaining({
				type: "anthropicCompaction",
				provider: "amazon-bedrock",
				content: "Signed compacted context",
				signature: "opaque-bedrock-signature",
				toolChanges: SIGNED_TOOL_CHANGES,
			}),
		);
		expect(result.usage).toMatchObject({ input: 32, output: 4, cacheRead: 6, cacheWrite: 1, totalTokens: 43 });
	});

	it("uses KDL-resolved Opus 5.5 effort and all Anthropic wire-control betas", async () => {
		const model = bedrockTestModel({
			id: "global.anthropic.claude-opus-5-5",
			reasoning: true,
			compat: { supportsServerCompaction: true },
		});
		const body = await compactionBody(model, { reasoning: Effort.Low, taskBudget: TASK_BUDGET });
		expect(body.thinking).toMatchObject({
			type: "adaptive",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
		expect(body.output_config).toEqual({ effort: "low", task_budget: { type: "tokens", total: 1024 } });
		expect(body.anthropic_beta).toEqual(
			expect.arrayContaining([
				"compact-2026-09-04",
				"thinking-binding-controls-2026-08-01",
				"effort-2025-11-24",
				"task-budgets-2026-03-13",
			]),
		);
	});

	it.each([
		[undefined, 16_384],
		[{ [Effort.High]: 1_234 }, 1_234],
	])("uses Haiku 4.5 High budget defaults unless thinkingBudgets overrides (%o)", async (thinkingBudgets, budget) => {
		const model = bedrockTestModel({
			id: "anthropic.claude-haiku-4-5-20251001-v1:0",
			reasoning: true,
			maxTokens: 64_000,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.Medium, Effort.High], defaultLevel: Effort.High },
			compat: { supportsServerCompaction: true },
		});
		const body = await compactionBody(model, { reasoning: Effort.High, thinkingBudgets });
		expect(body.thinking).toMatchObject({ type: "enabled", budget_tokens: budget });
	});

	it.each([{}, { disableReasoning: true, reasoning: Effort.High }])(
		"emits the Haiku 5.5 KDL disabled-thinking form without binding controls (%o)",
		async options => {
			const model = getBundledModel<"bedrock-converse-stream">(
				"amazon-bedrock",
				"global.anthropic.claude-haiku-5-5",
			);
			expect(model.compat.disabledThinking).toBe("disabled");
			const body = await compactionBody(model, { ...options, taskBudget: TASK_BUDGET });
			expect(body.thinking).toEqual({ type: "disabled" });
			expect(body.output_config).toEqual({ effort: "low", task_budget: { type: "tokens", total: 1024 } });
			expect(body.anthropic_beta).toContain("effort-2025-11-24");
			expect(body.anthropic_beta).not.toContain("thinking-binding-controls-2026-08-01");
		},
	);

	it("keeps the off fields omitted for Bedrock models without a disabled-thinking policy", async () => {
		const model = getBundledModel<"bedrock-converse-stream">("amazon-bedrock", "global.anthropic.claude-opus-5-5");
		expect(model.compat.disabledThinking).toBeUndefined();
		const body = await compactionBody(model);
		expect(body.thinking).toBeUndefined();
		expect(body.output_config).toBeUndefined();
		expect(body.anthropic_beta).not.toContain("effort-2025-11-24");
		expect(body.anthropic_beta).not.toContain("thinking-binding-controls-2026-08-01");
	});

	it.each([
		["an ordinary request", compactionModel(), {}],
		[
			"an unsupported model",
			bedrockTestModel({ compat: { supportsServerCompaction: false } }),
			{ anthropicCompaction: {} },
		],
		["disabled remote compaction", compactionModel({ enabled: false }), { anthropicCompaction: {} }],
		[
			"an un-opted gateway",
			bedrockTestModel({
				baseUrl: "https://llm-gateway.example.com/bedrock",
				compat: { supportsServerCompaction: true },
			}),
			{ anthropicCompaction: {} },
		],
	])("keeps %s on Converse without the compaction beta", async (_, model, options) => {
		const { fetch, requests } = captureFetch(converseResponse);
		await streamBedrock(model, BEDROCK_TEST_CONTEXT, {
			bearerToken: "bedrock-test-token",
			...options,
			fetch,
		}).result();
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toEndWith("/converse-stream");
		expect(requests[0]?.headers.get("accept")).toBe("application/vnd.amazon.eventstream");
		expect(requests[0]?.body.compaction).toBeUndefined();
		expect(requests[0]?.body.anthropic_beta).toBeUndefined();
	});

	it("replays signed state natively on later Bedrock compactions and keeps ordinary Converse summaries textual", async () => {
		const payload = (await compact({ fetch: captureFetch(() => compactionResponse()).fetch }).result())
			.providerPayload;
		if (payload?.type !== "anthropicCompaction") throw new Error("expected a signed compaction payload");
		const context = {
			messages: [
				{
					role: "user" as const,
					content: "<summary>Signed compacted context</summary>",
					providerPayload: payload,
					timestamp: 1,
				},
				{ role: "user" as const, content: "Continue", timestamp: 2 },
			],
		};
		const replay = async (model: Model<"bedrock-converse-stream">, compaction: boolean) => {
			const { fetch, requests } = captureFetch(compaction ? () => compactionResponse() : converseResponse);
			await streamBedrock(model, context, {
				bearerToken: "bedrock-test-token",
				...(compaction ? { anthropicCompaction: {} } : {}),
				fetch,
			}).result();
			return requests[0]!;
		};

		const same = await replay(compactionModel(), true);
		expect(same.body.messages).toMatchObject([
			{
				role: "assistant",
				content: [
					{
						type: "compaction",
						content: "Signed compacted context",
						signature: "opaque-bedrock-signature",
						tool_changes: SIGNED_TOOL_CHANGES,
					},
				],
			},
			{ role: "user" },
		]);
		expect(JSON.stringify(same.body.messages)).toContain("Continue");

		// Like the Anthropic path, another model of the same provider adopts the block.
		const other = bedrockTestModel({
			id: "anthropic.other-bedrock-model",
			compat: { supportsServerCompaction: true },
		});
		expect(JSON.stringify((await replay(other, true)).body.messages)).toContain("opaque-bedrock-signature");

		const portable = await replay(compactionModel(), false);
		expect(portable.url).toEndWith("/converse-stream");
		const portableMessages = JSON.stringify(portable.body.messages);
		expect(portableMessages).toContain("Signed compacted context");
		for (const leaked of [
			"opaque-bedrock-signature",
			"tool_changes",
			"bedrock-signed-add",
			"bedrock-signed-remove",
			'"type":"compaction"',
		]) {
			expect(portableMessages).not.toContain(leaked);
		}
	});

	it("preserves HTTP failure status, signs with SigV4 without a bearer token, and honors caller cancellation", async () => {
		const failed = captureFetch(() => new Response("Access denied", { status: 403 }));
		const failure = await compact({ fetch: failed.fetch }).result();
		expect(failure.stopReason).toBe("error");
		expect(failure.errorStatus).toBe(403);
		expect(failed.requests[0]?.url).toEndWith("/invoke-with-response-stream");

		const signed = captureFetch(() => compactionResponse());
		await withSkippedBedrockAuth(async () => {
			await compact({ bearerToken: undefined, fetch: signed.fetch }).result();
		});
		expect(signed.requests[0]?.headers.get("authorization")).toContain("AWS4-HMAC-SHA256");
		expect(signed.requests[0]?.headers.get("x-amz-date")).toBeTruthy();

		const controller = new AbortController();
		const hanging = gatedFetch([], { respond: false });
		const pending = compact({ fetch: hanging.fetch, signal: controller.signal });
		await hanging.requestSignal;
		controller.abort();
		expect((await pending.result()).stopReason).toBe("aborted");
	});

	it.each([
		["throttlingException", 429],
		["validationException", 400],
	])("maps the native EventStream %s to status %d", async (exceptionType, status) => {
		const { fetch, requests } = captureFetch(() =>
			streamResponse([bedrockStreamExceptionFrame(exceptionType, `Bedrock ${exceptionType}`)]),
		);
		const result = await compact({ fetch }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(status);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toEndWith("/invoke-with-response-stream");
	});

	it("rejects a finite native stream that ends without message_stop", async () => {
		const { fetch, requests } = captureFetch(() => compactionResponse(DEFAULT_USAGE, false));
		expect((await compact({ fetch }).result()).stopReason).toBe("error");
		expect(requests).toHaveLength(1);
	});

	it("cancels the actual EventStream reader after message_stop and stream exceptions", async () => {
		const noTimeouts = { streamFirstEventTimeoutMs: 0, streamIdleTimeoutMs: 0 };
		const completed = gatedFetch([Buffer.concat(compactionEvents().map(bedrockAnthropicChunkEvent))], {
			abortErrorsBody: false,
		});
		const completedResult = compact({ ...noTimeouts, fetch: completed.fetch }).result();
		await completed.bodyRead;
		expect((await completedResult).stopDetails).toEqual({ type: "compaction" });
		await completed.cancelled;

		const failed = gatedFetch([bedrockStreamExceptionFrame("throttlingException", "temporarily unavailable")], {
			abortErrorsBody: false,
		});
		const failedResult = compact({ ...noTimeouts, fetch: failed.fetch }).result();
		await failed.bodyRead;
		expect((await failedResult).errorStatus).toBe(429);
		await failed.cancelled;
	});

	it("prices usage per iteration and falls back to aggregate pricing without iterations", async () => {
		const model = bedrockTestModel({
			compat: { supportsServerCompaction: true },
			cost: {
				input: 1,
				output: 2,
				cacheRead: 3,
				cacheWrite: 4,
				longContext: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, inputThreshold: 50_000 },
			},
		});
		const run = async (usageFields: Body) =>
			(
				await completeSimple(model, BEDROCK_TEST_CONTEXT, {
					apiKey: "bedrock-test-token",
					anthropicCompaction: {},
					fetch: captureFetch(() => compactionResponse(usageFields)).fetch,
				})
			).usage;

		// Each iteration stays under the long-context threshold.
		const multiple = await run(
			usage(1, 0, [
				{ type: "message", input_tokens: 30_000, output_tokens: 1 },
				{ type: "compaction", input_tokens: 30_000, output_tokens: 1 },
			]),
		);
		expect(multiple).toMatchObject({ input: 60_000, output: 2, totalTokens: 60_002 });
		expect(multiple.cost.input).toBeCloseTo(0.06, 12);
		expect(multiple.cost.output).toBeCloseTo(0.000004, 12);
		expect(multiple.cost.total).toBeCloseTo(0.060004, 12);

		for (const usageFields of [
			usage(60_000, 1, [{ type: "compaction", input_tokens: 60_000, output_tokens: 1 }]),
			usage(60_000, 1),
		]) {
			const single = await run(usageFields);
			expect(single).toMatchObject({ input: 60_000, output: 1, totalTokens: 60_001 });
			expect(single.cost.total).toBeCloseTo(0.60002, 12);
		}
	});

	it("preserves HTTP 403 when the pre-header deadline interrupts a stalled error-body read", () =>
		withFakeTimers(async () => {
			const stalled = gatedFetch([new TextEncoder().encode("Access denied")], { status: 403 });
			const pending = compact({ fetch: stalled.fetch, streamFirstEventTimeoutMs: 20, streamIdleTimeoutMs: 0 });
			const signal = await stalled.requestSignal;
			await stalled.idleRead;
			expectAbortsAfter(signal, 20);
			const result = await pending.result();
			expect(result.stopReason).toBe("error");
			expect(result.errorStatus).toBe(403);
		}));

	it("resolves pre-header deadlines from model and per-call settings, honoring explicit timeout precedence", () =>
		withFakeTimers(async () => {
			const model = bedrockTestModel({ compat: { supportsServerCompaction: true, streamIdleTimeoutMs: 1_200_000 } });
			const expectTimeout = async (options: BedrockOptions, timeoutMs: number) => {
				const { fetch, requestSignal } = gatedFetch([], { respond: false });
				const pending = streamBedrock(model, BEDROCK_TEST_CONTEXT, {
					bearerToken: "bedrock-test-token",
					fetch,
					...options,
				});
				expectAbortsAfter(await requestSignal, timeoutMs);
				expect((await pending.result()).stopReason).toBe("error");
			};

			await expectTimeout({ anthropicCompaction: {} }, 1_200_000);
			// Ordinary Converse turns keep the global pre-header default, not the model idle window.
			await expectTimeout({}, 900_000);
			await expectTimeout({ anthropicCompaction: {}, streamIdleTimeoutMs: 1_500_000 }, 1_500_000);
			await withEnv({ PI_STREAM_FIRST_EVENT_TIMEOUT_MS: "5" }, async () => {
				await expectTimeout(
					{ anthropicCompaction: {}, streamIdleTimeoutMs: 1_500_000, streamFirstEventTimeoutMs: 20 },
					20,
				);

				const controller = new AbortController();
				const { fetch, requestSignal } = gatedFetch([], { respond: false });
				const pending = compact({ fetch, signal: controller.signal, streamFirstEventTimeoutMs: 0 }, model);
				const signal = await requestSignal;
				vi.advanceTimersByTime(100);
				expect(signal.aborted).toBe(false);
				controller.abort();
				expect((await pending.result()).stopReason).toBe("aborted");
			});
		}));

	it.each([
		["first-event", [], { streamFirstEventTimeoutMs: 20, streamIdleTimeoutMs: 0 }],
		[
			"idle",
			[bedrockAnthropicChunkEvent(compactionEvents()[0]!)],
			{ streamFirstEventTimeoutMs: 0, streamIdleTimeoutMs: 20 },
		],
	])("applies the %s deadline while waiting for native EventStream chunks", (_, chunks, timeouts) =>
		withFakeTimers(async () => {
			const stalled = gatedFetch(chunks);
			const pending = compact({ fetch: stalled.fetch, ...timeouts });
			const signal = await stalled.requestSignal;
			await stalled.idleRead;
			vi.advanceTimersByTime(19);
			expect(signal.aborted).toBe(false);
			vi.advanceTimersByTime(1);
			expect((await pending.result()).stopReason).toBe("error");
			expect(signal.aborted).toBe(true);
		}),
	);

	it("keeps caller cancellation active while a native EventStream read is stalled", async () => {
		const controller = new AbortController();
		const stalled = gatedFetch();
		const pending = compact({ fetch: stalled.fetch, signal: controller.signal, streamFirstEventTimeoutMs: 0 });
		const signal = await stalled.requestSignal;
		await stalled.bodyRead;
		controller.abort();
		expect(signal.aborted).toBe(true);
		expect((await pending.result()).stopReason).toBe("aborted");
	});

	it("continues an ordinary Converse stream beyond its first-event deadline", async () => {
		vi.useFakeTimers();
		try {
			const paused = gatedFetch();
			const pending = streamBedrock(compactionModel(), BEDROCK_TEST_CONTEXT, {
				bearerToken: "bedrock-test-token",
				fetch: paused.fetch,
				streamFirstEventTimeoutMs: 20,
			});
			const signal = await paused.requestSignal;
			await paused.bodyRead;
			vi.advanceTimersByTime(100);
			expect(signal.aborted).toBe(false);
			paused.resume();
			expect((await pending.result()).stopReason).toBe("stop");
		} finally {
			vi.useRealTimers();
		}
	});
});
