import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	FetchImpl,
	Model,
	SimpleStreamOptions,
	Usage,
} from "@oh-my-pi/pi-ai/types";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withEnv } from "../../ai/test/helpers";
import { encodeBedrockFrame as encodeBedrockTestFrame } from "../../ai/test/helpers/bedrock-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	CacheWarmer,
	type CacheWarmerDeps,
	type CacheWarmingRefreshEnd,
	type CacheWarmStream,
} from "../src/session/cache-warmer";

const PROMPT_TOKENS = 100_000;
const CONTEXT: Context = {
	systemPrompt: ["Keep this system prefix."],
	messages: [{ role: "user", content: "Keep this user prefix.", timestamp: 1 }],
};
const encoder = new TextEncoder();

interface WireCapture {
	url?: string;
	payload?: Record<string, unknown>;
	signal?: AbortSignal;
	aborted: boolean;
	bodyCanceled?: boolean;
	terminalMetadataSent: boolean;
}

async function readWireRequest(input: string | URL | Request, init?: RequestInit) {
	const request =
		input instanceof Request
			? new Request(input, init)
			: new Request(input instanceof URL ? input.href : input, init);
	const payload: unknown = await request.json();
	if (!isRecord(payload)) throw new Error("Expected provider request payload object");
	return { request, payload };
}

/** Records the request and resolves `terminalGate` once it is aborted. */
async function captureRequest(
	capture: WireCapture,
	terminalGate: PromiseWithResolvers<void>,
	input: string | URL | Request,
	init?: RequestInit,
): Promise<void> {
	const { request, payload } = await readWireRequest(input, init);
	capture.url = request.url;
	capture.signal = request.signal;
	capture.payload = payload;
	const onAbort = () => {
		capture.aborted = true;
		terminalGate.resolve();
	};
	capture.signal.addEventListener("abort", onAbort, { once: true });
	if (capture.signal.aborted) onAbort();
}

/** A provider body sending `initial`, then — on the consumer's next pull, once the gate opens unaborted — `terminal`. */
function gatedBody(
	capture: WireCapture,
	terminalGate: PromiseWithResolvers<void>,
	initial: Uint8Array[],
	terminal: Uint8Array,
): ReadableStream<Uint8Array> {
	let pulled = false;
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of initial) controller.enqueue(chunk);
		},
		async pull(controller) {
			if (pulled) return;
			pulled = true;
			await terminalGate.promise;
			if (capture.bodyCanceled) return;
			if (!capture.signal?.aborted) {
				controller.enqueue(terminal);
				capture.terminalMetadataSent = true;
			}
			controller.close();
		},
		cancel() {
			capture.bodyCanceled = true;
			terminalGate.resolve();
		},
	});
}

/** Releases `onAdvance` once the consumer asks for the event after the first `eventType`. */
function afterConsumerAdvances(
	source: CacheWarmStream,
	eventType: AssistantMessageEvent["type"],
	onAdvance: () => void,
): CacheWarmStream {
	return {
		async *[Symbol.asyncIterator]() {
			for await (const event of source) {
				yield event;
				// Code after `yield` runs once the consumer asks for the next event.
				if (event.type === eventType) onAdvance();
			}
		},
		result: () => source.result(),
	};
}

function makeModel<TApi extends Api>(spec: Partial<ModelSpec<TApi>>): Model<TApi> {
	const model = buildModel({
		id: "anthropic.claude-opus-5-5",
		name: "Claude Opus 5.5",
		input: ["text"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 200_000,
		maxTokens: 128_000,
		...spec,
	} as ModelSpec<TApi>);
	// buildModel reapplies catalog TTLs; reset the short tier for a 1ms timer.
	model.promptCache = { ...model.promptCache, short: 10.001 };
	return model;
}

function makeConverseModel(): Model<"bedrock-converse-stream"> {
	return makeModel<"bedrock-converse-stream">({
		id: "us.anthropic.claude-opus-5-5",
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		reasoning: true,
		thinking: { mode: "anthropic-adaptive", efforts: [Effort.High], supportsDisplay: true },
		compat: {
			promptCacheMode: "explicit",
			supportsLongPromptCacheRetention: false,
			promptCacheMinimumTokens: 0,
			promptCacheMaximumCheckpoints: 2,
		},
	});
}

const warmers = new Set<CacheWarmer>();

function startWarmer(model: Model, stream: CacheWarmerDeps["stream"], options: SimpleStreamOptions) {
	const refreshEnded = Promise.withResolvers<CacheWarmingRefreshEnd>();
	const warmed: AssistantMessage[] = [];
	const warmer = new CacheWarmer({ stream, getPromptTokens: () => PROMPT_TOKENS, getMode: () => "streaming" });
	warmers.add(warmer);
	warmer.onWarmed = message => warmed.push(message);
	warmer.onRefreshEnd = refreshEnded.resolve;
	warmer.start({ model, context: CONTEXT, options }, () => undefined);
	return { warmer, refreshEnded: refreshEnded.promise, warmed };
}

function bedrockFrame(eventType: string, payload: unknown): Uint8Array {
	return encodeBedrockTestFrame(
		{ ":message-type": "event", ":event-type": eventType, ":content-type": "application/json" },
		encoder.encode(JSON.stringify(payload)),
	);
}

function createConverseHarness(usage: Usage, deferTerminal = false) {
	const capture: WireCapture = { aborted: false, terminalMetadataSent: false };
	const terminalAdvanced = Promise.withResolvers<void>();
	const terminal = [
		bedrockFrame("contentBlockStop", { contentBlockIndex: 0 }),
		bedrockFrame("messageStop", { stopReason: "end_turn" }),
		bedrockFrame("metadata", {
			usage: {
				inputTokens: usage.input,
				outputTokens: usage.output,
				cacheReadInputTokens: usage.cacheRead,
				cacheWriteInputTokens: usage.cacheWrite,
				totalTokens: usage.totalTokens,
			},
		}),
	];
	let payloadHooks = 0;
	const h = startWarmer(
		makeConverseModel(),
		(model, context, options) => {
			const terminalGate = Promise.withResolvers<void>();
			const fetch: FetchImpl = async (input, init) => {
				await captureRequest(capture, terminalGate, input, init);
				const initial = [
					bedrockFrame("messageStart", { role: "assistant" }),
					bedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "x" } }),
				];
				const body = gatedBody(capture, terminalGate, initial, Buffer.concat(terminal));
				return new Response(body, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
			};
			return afterConsumerAdvances(streamSimple(model, context, { ...options, fetch }), "text_start", () => {
				terminalAdvanced.resolve();
				if (!deferTerminal) terminalGate.resolve();
			});
		},
		{
			cacheRetention: "long",
			reasoning: Effort.High,
			providerOptions: { bearerToken: "test-bedrock-token" },
			onPayload: payload => {
				payloadHooks++;
				return payload;
			},
		},
	);
	return {
		...h,
		capture,
		terminalAdvanced: terminalAdvanced.promise,
		get payloadHooks() {
			return payloadHooks;
		},
	};
}

async function drain(): Promise<void> {
	for (let i = 0; i < 150; i++) await Promise.resolve();
}

async function advanceWarmTimer(): Promise<void> {
	vi.advanceTimersByTime(1);
	await drain();
}

function makeUsage(cacheRead: number, cacheWrite: number): Usage {
	return {
		input: 5,
		output: 1,
		cacheRead,
		cacheWrite,
		totalTokens: 100_006,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Arms the warmer on a bundled Copilot Claude model and returns the request headers its refresh sent, if any. */
async function prewarmCopilot(apiKey: SimpleStreamOptions["apiKey"]) {
	const bundled = getBundledModel("github-copilot", "claude-sonnet-4.6") as Model<"anthropic-messages">;
	const model = { ...bundled, promptCache: { ...bundled.promptCache, short: 10.001 } };
	const sent: Request[] = [];
	const h = startWarmer(model, streamSimple, {
		apiKey,
		fetch: async (input, init) => {
			sent.push((await readWireRequest(input, init)).request);
			return Response.json({
				id: "msg_prewarm",
				type: "message",
				role: "assistant",
				model: model.id,
				content: [],
				stop_reason: "max_tokens",
				usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: PROMPT_TOKENS },
			});
		},
	});
	await advanceWarmTimer();
	const refresh = await h.refreshEnded;
	return { sent, refresh };
}

beforeEach(() => vi.useFakeTimers());

afterEach(async () => {
	for (const warmer of warmers) warmer.cancel();
	warmers.clear();
	await drain();
	vi.useRealTimers();
});

describe("cache warmer provider replay behavior", () => {
	test("a Copilot pre-warm of a transcript ending in a user message is sent as agent-initiated", async () => {
		const { sent, refresh } = await prewarmCopilot("ghu_test");
		expect(sent.map(request => request.headers.get("x-initiator"))).toEqual(["agent"]);
		expect(refresh.outcome).toBe("hit");
	});

	for (const plan of ["individual", "business", "enterprise"]) {
		test(`a Copilot ${plan} plan endpoint is pre-warmed`, async () => {
			const apiEndpoint = `https://api.${plan}.githubcopilot.com`;
			const { sent } = await prewarmCopilot(JSON.stringify({ token: "ghu_test", apiEndpoint }));
			expect(sent.map(request => new URL(request.url).origin)).toEqual([apiEndpoint]);
		});
	}

	for (const [source, credential] of [
		["apiEndpoint", { apiEndpoint: "https://copilot-api.acme.ghe.com" }],
		["enterpriseUrl", { enterpriseUrl: "acme.ghe.com" }],
	] as const) {
		test(`no Copilot pre-warm leaves for a tenant host named by the token's ${source}`, async () => {
			const key = JSON.stringify({ token: "ghu_test", ...credential });
			const { sent } = await prewarmCopilot(async () => key);
			expect(sent.map(request => request.url)).toEqual([]);
		});
	}

	for (const api of ["anthropic-messages", "openai-responses", "azure-openai-responses"] as const) {
		test(`${api} replays at the wire minimum without changing the prompt or effort`, async () => {
			const provider = `replay-test-${api}`;
			setRuntimeProviderRule(provider, { "prompt-cache-refresh": "replay" });
			try {
				const messages = api === "anthropic-messages";
				const model = makeModel({
					api,
					provider,
					baseUrl: "https://example.invalid/v1",
					id: messages ? "claude-sonnet-4-6" : "gpt-5.4",
					reasoning: true,
					thinking: { mode: messages ? "anthropic-adaptive" : "effort", efforts: [Effort.High] },
				});
				const bodies: Record<string, unknown>[] = [];
				const options: SimpleStreamOptions = {
					apiKey: "test-key",
					reasoning: Effort.High,
					maxTokens: 4096,
					fetch: async (input, init) => {
						bodies.push((await readWireRequest(input, init)).payload);
						if (bodies.length === 1 || messages) return new Response("{}", { status: 400 });
						const usage = {
							input_tokens: PROMPT_TOKENS,
							input_tokens_details: { cached_tokens: PROMPT_TOKENS },
							output_tokens: 0,
						};
						const event = { type: "response.completed", response: { status: "completed", output: [], usage } };
						return new Response(`data: ${JSON.stringify(event)}\n\n`, {
							headers: { "content-type": "text/event-stream" },
						});
					},
				};
				await streamSimple(model, CONTEXT, options).result();
				const h = startWarmer(model, streamSimple, options);
				await advanceWarmTimer();
				const refresh = await h.refreshEnded;
				expect(bodies).toHaveLength(2);
				const [turn, replay] = bodies;
				if (messages) {
					expect(turn?.max_tokens).toBeGreaterThan(4096);
					expect(replay).toMatchObject({
						max_tokens: 1,
						thinking: { type: "adaptive" },
						output_config: { effort: "high" },
						messages: turn?.messages,
					});
				} else {
					expect(refresh.outcome).toBe("hit");
					expect(h.warmed[0]?.usage).toMatchObject({ cacheRead: PROMPT_TOKENS, output: 0 });
					expect(turn?.max_output_tokens).toBe(4096);
					expect(replay).toMatchObject({
						max_output_tokens: 16,
						reasoning: { effort: "high" },
						input: turn?.input,
					});
				}
			} finally {
				setRuntimeProviderRule(provider, undefined);
			}
		});
	}

	for (const responses of [true, false]) {
		test(`OpenRouter uses the ${responses ? "Responses" : "Chat Completions"} replay cap`, async () => {
			const provider = "replay-test-openrouter";
			setRuntimeProviderRule(provider, { "prompt-cache-refresh": "replay" });
			try {
				await withEnv({ PI_OPENROUTER_RESPONSES: responses ? "1" : "0" }, async () => {
					const model = makeModel({
						api: "openrouter",
						provider,
						baseUrl: "https://openrouter.ai/api/v1",
						id: "openai/gpt-5.4",
						reasoning: false,
					});
					let body: Record<string, unknown> = {};
					const h = startWarmer(model, streamSimple, {
						apiKey: "test-key",
						fetch: async (input, init) => {
							body = (await readWireRequest(input, init)).payload;
							return new Response("{}", { status: 400 });
						},
					});
					await advanceWarmTimer();
					await h.refreshEnded;
					if (responses) expect(body.max_output_tokens).toBe(16);
					else expect(body.max_completion_tokens ?? body.max_tokens).toBe(1);
				});
			} finally {
				setRuntimeProviderRule(provider, undefined);
			}
		});
	}

	test("Converse waits for terminal cache usage with a one-token adaptive request and unchanged prefix/effort", async () => {
		const h = createConverseHarness(makeUsage(PROMPT_TOKENS, 0));
		await advanceWarmTimer();
		expect((await h.refreshEnded).outcome).toBe("hit");
		expect(h.warmer.status.state).toBe("scheduled");
		expect(h.capture).toMatchObject({ terminalMetadataSent: true, aborted: false });
		const payload = h.capture.payload;
		expect(payload?.inferenceConfig).toMatchObject({ maxTokens: 1 });
		expect(payload?.additionalModelRequestFields).toMatchObject({
			thinking: { type: "adaptive" },
			output_config: { effort: "high" },
		});
		const requestText = JSON.stringify(payload);
		expect(requestText).toContain("Keep this system prefix.");
		expect(requestText).toContain("Keep this user prefix.");
		expect(requestText).toContain('"cachePoint":{"type":"default"}');
		expect(requestText).not.toContain('"ttl":"1h"');
		expect(requestText).not.toContain("budget_tokens");
		expect(h.warmed[0]?.usage.output).toBe(1);
		// onPayload passes through the warmer's option clone instead of being replaced by the adaptive override.
		expect(h.payloadHooks).toBe(1);
	});

	test("Converse terminal cache writes stop warming after a miss", async () => {
		const h = createConverseHarness(makeUsage(0, PROMPT_TOKENS));
		await advanceWarmTimer();
		expect((await h.refreshEnded).outcome).toBe("miss");
		expect(h.capture.terminalMetadataSent).toBe(true);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "refresh missed the cache" });
	});

	test("Converse run cancellation aborts while terminal usage is pending", async () => {
		const h = createConverseHarness(makeUsage(PROMPT_TOKENS, 0), true);
		await advanceWarmTimer();
		const reachedTerminalWait = await Promise.race([
			h.terminalAdvanced.then(() => true),
			h.refreshEnded.then(() => false),
		]);
		expect(reachedTerminalWait).toBe(true);
		expect(h.capture.signal?.aborted).toBe(false);
		h.warmer.cancel();
		expect((await h.refreshEnded).outcome).toBe("aborted");
		await drain();
		expect(h.capture.signal?.aborted).toBe(true);
		expect(h.capture.terminalMetadataSent).toBe(false);
	});

	test("budget-based mandatory Converse reasoning is refused before a provider request", () => {
		const model = makeConverseModel();
		model.thinking = { mode: "budget", efforts: [Effort.High], requiresEffort: true };
		const stream = vi.fn((): CacheWarmStream => {
			throw new Error("unsafe budget-based replay was sent");
		});
		const { warmer } = startWarmer(model, stream, { reasoning: Effort.High });
		expect(warmer.status).toMatchObject({ state: "inactive", reason: "request cannot be refreshed" });
		expect(stream).not.toHaveBeenCalled();
	});

	test("aborted Anthropic Fast-mode refresh preserves the provider-computed 2x cost", async () => {
		const base = getBundledModel("anthropic", "claude-opus-5-6") as Model<"anthropic-messages">;
		const model: Model<"anthropic-messages"> = {
			...base,
			promptCache: { ...base.promptCache, short: 10.001 },
		};
		const sse = (event: string, data: unknown) =>
			encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		const capture: WireCapture = { aborted: false, terminalMetadataSent: false };
		const textStarted = Promise.withResolvers<void>();
		setRuntimeProviderRule("anthropic", { "prompt-cache-refresh": "replay" });
		try {
			await withEnv({ ANTHROPIC_BASE_URL: undefined }, async () => {
				const h = startWarmer(
					model,
					(target, context, options) => {
						const terminalGate = Promise.withResolvers<void>();
						const fetch: FetchImpl = async (input, init) => {
							await captureRequest(capture, terminalGate, input, init);
							const initial = [
								sse("message_start", {
									type: "message_start",
									message: {
										id: "msg_fast_abort",
										type: "message",
										role: "assistant",
										model: target.id,
										content: [],
										stop_reason: null,
										stop_sequence: null,
										usage: {
											input_tokens: 0,
											output_tokens: 0,
											cache_read_input_tokens: PROMPT_TOKENS,
											cache_creation_input_tokens: 0,
											speed: "fast",
										},
									},
								}),
								sse("content_block_start", {
									type: "content_block_start",
									index: 0,
									content_block: { type: "text", text: "" },
								}),
							];
							const terminal = sse("message_stop", { type: "message_stop" });
							const body = gatedBody(capture, terminalGate, initial, terminal);
							return new Response(body, { headers: { "content-type": "text/event-stream" } });
						};
						return afterConsumerAdvances(
							streamSimple(target, context, { ...options, fetch }),
							"text_start",
							() => {
								textStarted.resolve();
							},
						);
					},
					{ apiKey: "sk-ant-test", serviceTier: "priority" },
				);
				await advanceWarmTimer();
				const reachedStream = await Promise.race([
					textStarted.promise.then(() => true),
					h.refreshEnded.then(() => false),
				]);
				expect(reachedStream).toBe(true);
				h.warmer.cancel();
				const ended = await h.refreshEnded;
				expect(ended.outcome).toBe("aborted");
				const expectedFastCacheReadCost = (PROMPT_TOKENS / 1_000_000) * model.cost.cacheRead * 2;
				expect(h.warmed).toHaveLength(1);
				expect(h.warmed[0]?.serviceTier).toBe("priority");
				expect(h.warmed[0]?.usage.premiumRequests).toBe(1);
				expect(h.warmed[0]?.usage.cost.cacheRead).toBeCloseTo(expectedFastCacheReadCost, 6);
				expect(h.warmed[0]?.usage.cost.total).toBeCloseTo(expectedFastCacheReadCost, 6);
				expect(ended.usage?.cost.total).toBeCloseTo(expectedFastCacheReadCost, 6);
			});
		} finally {
			setRuntimeProviderRule("anthropic", undefined);
		}
	});
});
