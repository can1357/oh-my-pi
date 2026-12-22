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
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { __providerInFlightForTesting, streamSimple } from "@oh-my-pi/pi-ai/stream";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { withEnv } from "../../ai/test/helpers";
import { encodeBedrockFrame as encodeBedrockTestFrame } from "../../ai/test/helpers/bedrock-stream";
import { GW_TOKEN, startMockGateway } from "../../ai/test/helpers/tai7";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import { Settings } from "../src/config/settings";
import {
	CacheWarmer,
	type CacheWarmerDeps,
	type CacheWarmingRefreshEnd,
	type CacheWarmStream,
} from "../src/session/cache-warmer";
import { createSettingsAwareStreamFn } from "../src/session/settings-stream-fn";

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

beforeEach(() => vi.useFakeTimers());

afterEach(async () => {
	for (const warmer of warmers) warmer.cancel();
	warmers.clear();
	await drain();
	vi.useRealTimers();
});

describe("cache warmer provider replay behavior", () => {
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
});

describe("cache warmer expiry check at the send", () => {
	const BEDROCK_AUTH = { providerOptions: { bearerToken: "test-bedrock-token" } };
	const LATE_REASON = "cache expiry safety margin reached";

	afterEach(() => {
		__providerInFlightForTesting.setWaitObserver(undefined);
		vi.restoreAllMocks();
	});

	test.each([
		{ freedAt: 0, sent: true },
		{ freedAt: 10_002, sent: false },
	])(
		"a refresh through the Bedrock compaction transport whose provider slot frees $freedAt ms after the touch is sent: $sent",
		async ({ freedAt, sent }) => {
			// `anthropicCompaction` routes the request through the Anthropic stream's Bedrock wrapping transport.
			const model = makeConverseModel();
			model.compat.supportsServerCompaction = true;
			const slot = { maxInFlightRequests: { "amazon-bedrock": 1 } };
			const holderSent = Promise.withResolvers<void>();
			const releaseHolder = Promise.withResolvers<void>();
			const holder = streamSimple(model, CONTEXT, {
				...BEDROCK_AUTH,
				...slot,
				fetch: async () => {
					holderSent.resolve();
					await releaseHolder.promise;
					return new Response("{}", { status: 400 });
				},
			}).result();
			await holderSent.promise;
			const queued = Promise.withResolvers<void>();
			__providerInFlightForTesting.setWaitObserver(provider => {
				if (provider === "amazon-bedrock") queued.resolve();
			});
			const urls: string[] = [];
			const sessionOnPayload = vi.fn();
			const touchedAt = Date.now();
			const h = startWarmer(model, streamSimple, {
				...BEDROCK_AUTH,
				...slot,
				anthropicCompaction: {},
				onPayload: sessionOnPayload,
				fetch: async input => {
					urls.push(input instanceof Request ? input.url : String(input));
					return new Response("{}", { status: 400 });
				},
			});
			await advanceWarmTimer();
			await queued.promise;
			vi.spyOn(Date, "now").mockReturnValue(touchedAt + freedAt);
			releaseHolder.resolve();
			await holder;
			await h.refreshEnded;
			if (sent) {
				expect(urls).toHaveLength(1);
				expect(urls[0]).toEndWith("/invoke-with-response-stream");
				expect(sessionOnPayload).toHaveBeenCalledTimes(1);
			} else {
				expect(urls).toEqual([]);
				expect(sessionOnPayload).not.toHaveBeenCalled();
				expect(h.warmer.status).toMatchObject({ state: "inactive", reason: LATE_REASON });
			}
		},
	);

	test.each([
		{ caller: "a plain fetch", stamped: false },
		{ caller: "a fetch transportFetch already built", stamped: true },
	])(
		"Converse does not resend a refresh once its entry reached the expiry floor, for $caller",
		async ({ stamped }) => {
			const model = makeConverseModel();
			const touchedAt = Date.now();
			const attempts: number[] = [];
			const send: FetchImpl = async () => {
				attempts.push(Date.now());
				// Answered after the entry reached its floor, with the error Converse resends on without the payload hook.
				vi.spyOn(Date, "now").mockReturnValue(touchedAt + 10_002);
				return Response.json(
					{ message: "Invalid signature in thinking block: it is bound to a different conversation prefix" },
					{ status: 400 },
				);
			};
			const h = startWarmer(model, streamSimple, {
				...BEDROCK_AUTH,
				fetch: stamped ? transportFetch(model, send) : send,
			});
			await advanceWarmTimer();
			await h.refreshEnded;
			expect(attempts).toHaveLength(1);
			expect(h.warmer.status).toMatchObject({ state: "inactive", reason: LATE_REASON });
		},
	);

	test("a refresh behind an auth gateway rides the session's default delta tunnel when the request leaves it unset", async () => {
		const provider = "r38-gateway";
		setRuntimeProviderRule(provider, { "prompt-cache-refresh": "replay" });
		// The gateway and its tunnel run on the real clock; only the warmer's schedule is faked below.
		vi.useRealTimers();
		await using gw = await startMockGateway({ provider: "openrouter", id: "r38-gateway-model" });
		vi.useFakeTimers();
		try {
			const model = makeModel<"openai-completions">({
				id: "r38-gateway-model",
				api: "openai-completions",
				provider,
				baseUrl: gw.url,
				transport: "pi-native",
			});
			// Over the ten-second margin this unchecked route keeps: due 108 s in, with 12 s left.
			model.promptCache = { short: 120 };
			let httpPosts = 0;
			const http: FetchImpl = (input, init) => {
				httpPosts++;
				return fetch(input, init);
			};
			gw.mock.push({ content: ["warm"], usage: { input: 1, output: 1 } });
			const touchedAt = Date.now();
			const h = startWarmer(model, createSettingsAwareStreamFn(Settings.isolated()), {
				apiKey: GW_TOKEN,
				sessionId: "r38-gateway",
				fetch: http,
			});
			const clock = vi.spyOn(Date, "now").mockReturnValue(touchedAt + 108_000);
			vi.advanceTimersByTime(108_000);
			// The decision has run; the refresh's socket and HTTP traffic need the real clock.
			clock.mockRestore();
			vi.useRealTimers();
			await h.refreshEnded;
			expect(gw.mock.calls).toHaveLength(1);
			expect(httpPosts).toBe(0);
		} finally {
			setRuntimeProviderRule(provider, undefined);
		}
	});

	const UNCHECKED_PROVIDER = "r38-unchecked-route";
	const UNCHECKED_SOURCE = "test://r38-unchecked-route";
	const uncheckedModel = (api: Api) =>
		({
			...makeModel({ api: "openai-responses", provider: UNCHECKED_PROVIDER, baseUrl: "https://example.invalid/v1" }),
			api,
		}) as Model;
	const routeStream = () => {
		throw new Error("the route's own stream is not called here");
	};
	const uncheckedRoutes = [
		{
			route: "an auth gateway",
			arrange: (): Model => {
				const model = makeConverseModel();
				model.transport = "pi-native";
				model.baseUrl = "https://gateway.example.invalid";
				return model;
			},
		},
		{
			route: "an extension's provider stream",
			arrange: (): Model => {
				setProviderHooks(UNCHECKED_PROVIDER, { stream: routeStream });
				return uncheckedModel("openai-responses");
			},
		},
		{
			route: "an extension's custom API",
			arrange: (): Model => {
				registerCustomApi("r38-unchecked-api", routeStream, UNCHECKED_SOURCE);
				return uncheckedModel("r38-unchecked-api");
			},
		},
	];
	test.each([
		...uncheckedRoutes.flatMap(route => [
			{ ...route, late: 4_000, sent: true },
			{ ...route, late: 6_000, sent: false },
		]),
		{ route: "pi-ai's Converse adapter", arrange: makeConverseModel, late: 6_000, sent: true },
	])(
		"a 150-second entry's refresh through $route whose timer fires $late ms late is sent: $sent",
		async ({ arrange, late, sent }) => {
			setRuntimeProviderRule(UNCHECKED_PROVIDER, { "prompt-cache-refresh": "replay" });
			try {
				const model = arrange();
				// Due 15 s before expiry: 6 s late leaves 9 s, under the ten-second margin but over the 7.5 s floor
				// that applies where the refresh is checked again as it is sent.
				model.promptCache = { short: 150 };
				const stream = vi.fn((): CacheWarmStream => ({
					async *[Symbol.asyncIterator]() {},
					result: () => Promise.reject(new Error("no reply")),
				}));
				const touchedAt = Date.now();
				const { warmer } = startWarmer(model, stream, {});
				vi.spyOn(Date, "now").mockReturnValue(touchedAt + 135_000 + late);
				vi.advanceTimersByTime(135_000);
				await drain();
				expect(stream).toHaveBeenCalledTimes(sent ? 1 : 0);
				if (!sent) expect(warmer.status).toMatchObject({ state: "inactive", reason: LATE_REASON });
			} finally {
				setRuntimeProviderRule(UNCHECKED_PROVIDER, undefined);
				setProviderHooks(UNCHECKED_PROVIDER, undefined);
				unregisterCustomApis(UNCHECKED_SOURCE);
			}
		},
	);
});
