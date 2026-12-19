import { describe, expect, it } from "bun:test";
import { OUTPUT_FIT_HEADWAY_TOKENS, type StreamFn } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
} from "@oh-my-pi/pi-ai";
import { AuthGatewayTunnel, AuthGatewayTunnelSocket } from "@oh-my-pi/pi-ai/auth-gateway";
import { isContextOverflow } from "@oh-my-pi/pi-ai/error";
import { TUNNEL_SUBPROTOCOL } from "@oh-my-pi/pi-ai/providers/delta-tunnel-frame";
import { configureProviderStoreResponses } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { outputFitHeadway } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { isRecord } from "@oh-my-pi/pi-utils";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgProvidersKimiApiFormat,
	cfgProvidersMuseCodeStoreResponses,
	cfgThinkingBudgetsLow,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import {
	createSettingsAwareStreamFn,
	resolveWebsocketPreference,
} from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";

/** Settings whose global (persisted) layer holds `storeResponses`; a runtime override would outrank the env var. */
function persistedStore(value: boolean | undefined): Settings {
	const settings = Settings.isolated();
	if (value !== undefined) cfgProvidersMuseCodeStoreResponses.set(settings, value);
	return settings;
}

function captureBase(): { fn: StreamFn; calls: Array<{ options?: SimpleStreamOptions }> } {
	const calls: Array<{ options?: SimpleStreamOptions }> = [];
	const fn: StreamFn = (_model, _context, options) => {
		calls.push({ options });
		return new AssistantMessageEventStream();
	};
	return { fn, calls };
}

const stubModel = {} as unknown as Model;
const stubCodexModel = { api: "openai-codex-responses" } as unknown as Model;
const stubResponsesModel = { api: "openai-responses" } as unknown as Model;
const stubContext = { messages: [], tools: [], systemPrompt: [] } as unknown as Context;

function captureOptions(initial: Readonly<Record<string, unknown>> = {}, disableServerSideFallback = false) {
	const { fn, calls } = captureBase();
	const wrapped = createSettingsAwareStreamFn(Settings.isolated(initial), fn, { disableServerSideFallback });
	return (options?: SimpleStreamOptions, model = stubModel, context = stubContext) => {
		wrapped(model, context, options);
		return calls.at(-1)?.options;
	};
}

/** Base64 PNG whose IHDR declares `width`x`height`; the pixel data is irrelevant to sizing. */
function pngWithSize(width: number, height: number): string {
	const bytes = Buffer.alloc(64);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
	bytes.writeUInt32BE(13, 8);
	bytes.write("IHDR", 12, "ascii");
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	bytes[24] = 8;
	bytes[25] = 6;
	return bytes.toString("base64");
}

/** A rebuilt history holding one `producer` turn whose native payload replays 5,000 reasoning tokens. */
function replayedReasoningContext(producer: Model): Context {
	const reasoningItem = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e".repeat(16_000) };
	return {
		messages: [
			// A rewrite marker newer than the turn makes its usage stale, so every
			// request is counted locally (a rebuilt history).
			{ role: "user", content: "summary", historyRewriteAt: 10, timestamp: 10 },
			{
				role: "assistant",
				content: [{ type: "text", text: "Done." }],
				api: producer.api,
				provider: producer.provider,
				model: producer.id,
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: producer.provider,
					dt: true,
					items: [
						reasoningItem,
						{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
					],
				},
				usage: {
					input: 9_000,
					output: 6_000,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15_000,
					reasoningTokens: 5_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			},
		],
	} as unknown as Context;
}

describe("createSettingsAwareStreamFn", () => {
	it("sends configured thinking budgets and Kimi format when the caller omits them", () => {
		// Advisor reviews use this wrapper. Schema defaults must not ride along: an
		// unset effort stays absent so the model keeps its own budget (Gemini 2.5 Pro
		// high is 32,768 in the catalog, 16,384 in the settings default).
		const settings = Settings.isolated({});
		const { fn, calls } = captureBase();
		const wrapped = createSettingsAwareStreamFn(settings, fn);

		wrapped(stubModel, stubContext, { apiKey: "k" });
		expect(calls[0]?.options?.thinkingBudgets).toBeUndefined();
		expect(calls[0]?.options?.kimiApiFormat).toBeUndefined();

		cfgThinkingBudgetsLow.set(settings, 777);
		cfgProvidersKimiApiFormat.set(settings, "openai");
		wrapped(stubModel, stubContext, undefined);
		expect(calls[1]?.options?.thinkingBudgets).toEqual({ low: 777 });
		expect(calls[1]?.options?.kimiApiFormat).toBe("openai");

		// A caller-supplied value replaces the setting, including a zeroed cache-warm budget.
		wrapped(stubModel, stubContext, { thinkingBudgets: { high: 0 }, kimiApiFormat: "anthropic" });
		expect(calls[2]?.options?.thinkingBudgets).toEqual({ high: 0 });
		expect(calls[2]?.options?.kimiApiFormat).toBe("anthropic");

		cfgProvidersKimiApiFormat.set(settings, "auto");
		wrapped(stubModel, stubContext, { thinkingBudgets: undefined });
		expect(calls[3]?.options?.thinkingBudgets).toEqual({ low: 777 });
		expect(calls[3]?.options?.kimiApiFormat).toBeUndefined();
	});

	it("keeps the WebSocket setting exclusive to Codex", () => {
		for (const setting of ["auto", "on", "off"] as const) {
			const settings = Settings.isolated({ "providers.openaiWebsockets": setting });
			expect(resolveWebsocketPreference(settings, stubCodexModel)).toBe(
				setting === "on" ? true : setting === "off" ? false : undefined,
			);
			for (const api of ["openrouter", "anthropic-messages"] as const) {
				expect(resolveWebsocketPreference(settings, { api } as Model)).toBeUndefined();
			}
			expect(resolveWebsocketPreference(settings, stubResponsesModel)).toBe(false);
			expect(resolveWebsocketPreference(settings, undefined)).toBeUndefined();
		}
	});

	it("treats standard Responses settings, model and request false as independent vetoes", () => {
		const enabled = Settings.isolated({ "providers.openaiResponsesWebsockets": true });
		const disabled = Settings.isolated({ "providers.openaiResponsesWebsockets": false });
		expect(resolveWebsocketPreference(disabled, { ...stubResponsesModel, preferWebsockets: true }, true)).toBe(false);
		expect(resolveWebsocketPreference(enabled, { ...stubResponsesModel, preferWebsockets: false }, true)).toBe(false);
		expect(resolveWebsocketPreference(enabled, { ...stubResponsesModel, preferWebsockets: true }, false)).toBe(false);
		expect(resolveWebsocketPreference(enabled, stubResponsesModel)).toBe(true);
	});

	it("adds session transport defaults and merges caller overrides", () => {
		const send = captureOptions({
			"providers.openrouterVariant": "floor",
			"providers.maxInFlightRequests": { openrouter: 4 },
			"model.loopGuard.enabled": true,
			"model.loopGuard.checkAssistantContent": true,
			"providers.streamFirstEventTimeoutSeconds": 600,
			"providers.streamIdleTimeoutSeconds": 300,
			"retry.maxDelayMs": 300_000,
			"providers.cacheRetention": "long",
			"providers.geminiStreamToolArguments": true,
			omitThinking: true,
		});
		expect(send({ apiKey: "k" })).toMatchObject({
			apiKey: "k",
			openrouterVariant: "floor",
			maxInFlightRequests: { openrouter: 4 },
			loopGuard: { enabled: true, checkAssistantContent: true },
			streamFirstEventTimeoutMs: 600_000,
			streamIdleTimeoutMs: 300_000,
			maxRetryDelayMs: 300_000,
			cacheRetention: "long",
			streamFunctionCallArguments: true,
			hideThinkingSummary: true,
		});
		const overrides: SimpleStreamOptions = {
			openrouterVariant: "nitro",
			maxInFlightRequests: { openrouter: 1 },
			loopGuard: { enabled: false },
			streamFirstEventTimeoutMs: 15_000,
			streamIdleTimeoutMs: 10_000,
			maxRetryDelayMs: 5_000,
			cacheRetention: "none",
			streamFunctionCallArguments: false,
			hideThinkingSummary: false,
		};
		expect(send(overrides)).toMatchObject({
			...overrides,
			loopGuard: { enabled: false, checkAssistantContent: true },
		});
	});

	it("leaves automatic cache retention and routing to the provider", () => {
		const options = captureOptions({ "providers.openrouterVariant": "default" })();
		expect(options?.openrouterVariant).toBeUndefined();
		expect(options?.cacheRetention).toBeUndefined();
	});

	it.each([stubCodexModel, stubResponsesModel])(
		"sets text verbosity for $api with caller and session precedence",
		model => {
			expect(captureOptions()(undefined, model)?.textVerbosity).toBe("low");
			const send = captureOptions({ textVerbosity: "medium" });
			expect(send(undefined, model)?.textVerbosity).toBe("medium");
			expect(send({ textVerbosity: "high" }, model)?.textVerbosity).toBe("high");
		},
	);

	it("lowers the output cap so prompt plus output fits the model's context window", () => {
		// The reported DeepSeek /btw 400: a 666k-token prompt plus the model's
		// 384k default output cap exceeded the window. Test-env counts are bytes/4.
		const deepseek: Model = {
			...getBundledModel("deepseek", "deepseek-v4-pro"),
			contextWindow: 1_000_000,
			maxTokens: 384_000,
		};
		const promptTokens = 666_387;
		const context = {
			messages: [{ role: "user", content: "x".repeat(promptTokens * 4), timestamp: 0 }],
		} as unknown as Context;
		const { fn: base, calls } = captureBase();
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);

		wrapped(deepseek, context, { apiKey: "k" });
		wrapped(deepseek, stubContext, { apiKey: "k" });

		const fitted = calls[0]?.options?.maxTokens;
		expect(fitted).toBeGreaterThan(0);
		expect(promptTokens + (fitted ?? Number.POSITIVE_INFINITY)).toBeLessThanOrEqual(1_000_000);
		// A prompt that leaves room keeps the transport's own default.
		expect(calls[1]?.options?.maxTokens).toBeUndefined();
	});

	it("reserves Bedrock Astra framing room and lets an opaque near-window 400 trigger compaction", async () => {
		const model = getBundledModel("amazon-bedrock", "us.openai.gpt-6.3-astra");
		const previous: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "Done." }],
			timestamp: 1,
			stopReason: "stop",
			usage: {
				input: 931_829,
				output: 1_206,
				totalTokens: 933_035,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const realPromptTokens = 937_700;
		const context: Context = {
			messages: [
				{ role: "user", content: "previous turn", timestamp: 0 },
				previous,
				{ role: "user", content: "x".repeat(4_500 * 4), timestamp: 2 },
			],
		};
		const wrapped = createSettingsAwareStreamFn(Settings.isolated());
		const stream = await wrapped(model, context, {
			apiKey: "test-token",
			fetch: async (_url, init) => {
				const body = await new Response(init?.body).json();
				const config = isRecord(body) ? body.inferenceConfig : undefined;
				if (!isRecord(config) || typeof config.maxTokens !== "number") {
					throw new Error("Missing inferenceConfig.maxTokens on the Bedrock request");
				}
				expect(realPromptTokens + config.maxTokens).toBeLessThan(1_048_576);
				return Response.json(
					{ message: "The model returned the following errors: The provided request is not valid" },
					{ status: 400 },
				);
			},
		});
		const result = await stream.result();
		expect(result.errorStatus).toBe(400);
		expect(isContextOverflow(result, model.contextWindow ?? undefined)).toBe(true);
	});

	it("fits the output cap at the called model's prices, not an earlier model's", () => {
		// Gemini bills any image a flat 1,120 tokens; GPT-6.1 bills this one 4,763.
		const gemini = getBundledModel("google", "gemini-3-pro-preview") as Model;
		const codex: Model = { ...getBundledModel("openai-codex", "gpt-6.1-sol"), contextWindow: 10_000 };
		const image = { type: "image", data: pngWithSize(2000, 2000), mimeType: "image/png", detail: "original" };
		const context = { messages: [{ role: "user", content: [image], timestamp: 0 }] } as unknown as Context;
		const { fn: base, calls } = captureBase();
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const fresh = captureBase();

		wrapped(gemini, stubContext, { maxTokens: 8_000 });
		wrapped(codex, context, { maxTokens: 8_000 });
		createSettingsAwareStreamFn(Settings.isolated({}), fresh.fn)(codex, context, { maxTokens: 8_000 });

		const fitted = calls[1]?.options?.maxTokens ?? Number.POSITIVE_INFINITY;
		expect(fitted).toBe(fresh.calls[0]?.options?.maxTokens ?? Number.NaN);
		expect(4_763 + fitted).toBeLessThanOrEqual(10_000);
	});

	it("recounts replayed reasoning for a model it does not replay to", () => {
		// Same encoding, different Responses reader: only the producing model
		// replays the turn's 5,000 reasoning tokens.
		const sol: Model = { ...getBundledModel("openai-codex", "gpt-6.1-sol"), contextWindow: 10_000, maxTokens: 9_000 };
		const other: Model = { ...getBundledModel("openai-codex", "gpt-6-sol"), contextWindow: 10_000, maxTokens: 9_000 };
		const context = replayedReasoningContext(sol);
		const { fn: base, calls } = captureBase();
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);

		wrapped(sol, context, { apiKey: "k" });
		wrapped(other, context, { apiKey: "k" });

		// The producing model's prompt carries the reasoning, so its cap is fitted.
		expect(calls[0]?.options?.maxTokens).toBeLessThan(9_000);
		// The other model's prompt is a few tokens, so it keeps the transport default.
		expect(calls[1]?.options?.maxTokens).toBeUndefined();
	});

	it("does not fit the output cap over reasoning a cold Responses session leaves out", () => {
		const copilot: Model = {
			...getBundledModel("github-copilot", "gpt-5.2"),
			contextWindow: 10_000,
			maxTokens: 9_000,
		};
		const context = replayedReasoningContext(copilot);
		const { fn: base, calls } = captureBase();
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);

		// Fresh session state on a connection-bound host: the first request rebuilds
		// the turn from its text, so its prompt is a few tokens.
		wrapped(copilot, context, { apiKey: "k", providerSessionState: new Map() });
		// Without session state the request replays the reasoning.
		wrapped(copilot, context, { apiKey: "k" });

		expect(calls[0]?.options?.maxTokens).toBeUndefined();
		expect(calls[1]?.options?.maxTokens).toBeLessThan(9_000);
	});

	it("fits a cold request that may wait for a provider slot as replaying", () => {
		const copilot: Model = {
			...getBundledModel("github-copilot", "gpt-5.2"),
			contextWindow: 10_000,
			maxTokens: 9_000,
		};
		const context = replayedReasoningContext(copilot);
		const { fn: base, calls } = captureBase();
		const queued = createSettingsAwareStreamFn(
			Settings.isolated({ "providers.maxInFlightRequests": { "github-copilot": 1 } }),
			base,
		);

		// The request is built when it gets a slot, after a concurrent response may
		// have warmed the session, so the cap leaves room for the replayed reasoning.
		queued(copilot, context, { apiKey: "k", providerSessionState: new Map() });
		// Control: a limit on another provider does not hold this request back.
		const elsewhere = createSettingsAwareStreamFn(
			Settings.isolated({ "providers.maxInFlightRequests": { openrouter: 1 } }),
			base,
		);
		elsewhere(copilot, context, { apiKey: "k", providerSessionState: new Map() });
		// Explicit transport preference cannot change native-history accounting.
		queued(copilot, context, { apiKey: "k", providerSessionState: new Map(), preferWebsockets: true });

		expect(calls[0]?.options?.maxTokens).toBeLessThan(9_000);
		expect(calls[1]?.options?.maxTokens).toBeUndefined();
		expect(calls[2]?.options?.maxTokens).toBeLessThan(9_000);
	});

	// #13059: fallback targets must be among the model's allowed_fallback_models.
	it.each([
		["claude-fable-5", true, false, undefined, "claude-opus-5"],
		["claude-fable-5-1", true, false, undefined, "claude-opus-5"],
		["claude-mythos-5-1", true, false, undefined, "claude-opus-5"],
		["claude-opus-4-8", true, false, undefined, undefined],
		["anthropic.claude-fable-5-1", true, false, undefined, undefined],
		["claude-fable-5", false, false, undefined, undefined],
		["claude-fable-5", true, true, undefined, undefined],
		["claude-fable-5", true, false, "claude-sonnet-5", "claude-sonnet-5"],
		["claude-fable-5", true, true, "claude-sonnet-5", undefined],
	] as const)("fallback: %s, enabled=%p, worker=%p, caller=%p", (id, enabled, disabled, caller, expected) => {
		const bedrock = id.startsWith("anthropic.");
		const model = {
			id,
			api: bedrock ? "bedrock-converse-stream" : "anthropic-messages",
			provider: bedrock ? "amazon-bedrock" : "anthropic",
		} as Model;
		const send = captureOptions(enabled ? { "providers.anthropic.serverSideFallback": true } : {}, disabled);
		const options = send({ apiKey: "k", ...(caller ? { fallbacks: [{ model: caller }] } : {}) }, model);
		expect(options?.fallbacks).toEqual(expected ? [{ model: expected }] : undefined);
	});

	describe("providers.muse-code.storeResponses (opt-in)", () => {
		const museModel = getBundledModel("muse-code", "muse-spark-1.3");
		if (!museModel) throw new Error("Expected bundled muse-code model");
		const museCredential = JSON.stringify({ oauthAccessToken: "meta-access", apiKey: "LLM|key" });
		const message = {
			id: "msg_1",
			type: "message",
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", text: "ok", annotations: [] }],
		};
		// A streamed text item, so the turn completes on the first POST (no empty-completion retry).
		const sseBody = [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { ...message, status: "in_progress", content: [] },
			},
			{ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: "ok" },
			{ type: "response.output_item.done", output_index: 0, item: message },
			{
				type: "response.completed",
				response: {
					id: "resp_store",
					status: "completed",
					output: [message],
					usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
				},
			},
		]
			.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
			.join("");

		const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

		/** Send one real request via `send` with a capturing fetch; return the wire `store` field. */
		async function wireStore(
			env: string | undefined,
			send: (options: SimpleStreamOptions) => Promise<unknown>,
		): Promise<unknown> {
			const previous = process.env.PI_MUSE_STORE_RESPONSES;
			if (env === undefined) delete process.env.PI_MUSE_STORE_RESPONSES;
			else process.env.PI_MUSE_STORE_RESPONSES = env;
			try {
				const bodies: Array<Record<string, unknown>> = [];
				const fetch = (async (_url: unknown, init?: RequestInit) => {
					bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
					return new Response(sseBody, { headers: { "content-type": "text/event-stream" } });
				}) as FetchImpl;
				await send({ apiKey: museCredential, fetch });
				return bodies[0]?.store;
			} finally {
				if (previous === undefined) delete process.env.PI_MUSE_STORE_RESPONSES;
				else process.env.PI_MUSE_STORE_RESPONSES = previous;
			}
		}

		/** A session turn: the settings-aware stream over the real `streamSimple`. */
		const viaSession = (settings: Settings, model: Model) => async (options: SimpleStreamOptions) => {
			const stream = await createSettingsAwareStreamFn(settings)(model, context, options);
			return stream.result();
		};

		it.each([
			["stays off by default", undefined, undefined, false],
			["stores when the setting is on", true, undefined, true],
			["lets PI_MUSE_STORE_RESPONSES=1 override the setting", false, "1", true],
		] as const)("%s", async (_label, stored, env, expected) => {
			expect(await wireStore(env, viaSession(persistedStore(stored), museModel))).toBe(expected);
		});

		it("does not opt other storing hosts into retention", async () => {
			const otherHost = { ...museModel, provider: "custom-store-host" } as Model;
			const settings = Settings.isolated({ "providers.muse-code.storeResponses": true });
			expect(await wireStore(undefined, viaSession(settings, otherHost))).toBe(false);
		});

		it("applies to direct side requests through the bound settings", async () => {
			// Titles, commit messages, and memories call `completeSimple`/`streamSimple`
			// without the settings-aware stream; the process-wide effect covers them.
			const settings = Settings.isolated();
			const release = bindEffects(settings);
			const direct = (options: SimpleStreamOptions) => streamSimple(museModel, context, options).result();
			try {
				expect(await wireStore(undefined, direct)).toBe(false);
				// Turning the setting on mid-process reaches the next direct request.
				cfgProvidersMuseCodeStoreResponses.set(settings, true);
				expect(await wireStore(undefined, direct)).toBe(true);
			} finally {
				release();
				configureProviderStoreResponses(undefined);
			}
		});
	});

	describe("providers.openai-codex.daybreak", () => {
		// Unique: rejection drops are process-wide per (account, model), and other suites reject theirs.
		const accountId = "acct-daybreak-settings-stream-fn";
		const bundled = getBundledModel("openai-codex", "gpt-6-sol");
		if (!bundled) throw new Error("Expected bundled openai-codex model");
		const codexModel = {
			...bundled,
			preferWebsockets: false,
			accountAccess: { [accountId]: { cyberPrograms: ["standard", "daybreak_blue"] } },
		} as Model;
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		).toBase64();
		const completedSse = `data: ${JSON.stringify({
			type: "response.completed",
			response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
		})}\n\n`;

		/** Run one turn through `settings`' stream fn; return the wire `access_programs`. */
		async function wireAccessPrograms(settings: Settings): Promise<unknown> {
			const sent: unknown[] = [];
			const fetch = (async (_url: unknown, init?: RequestInit) => {
				const body = init?.body;
				const text =
					body instanceof Uint8Array ? new TextDecoder().decode(Bun.zstdDecompressSync(body)) : String(body);
				sent.push((JSON.parse(text) as Record<string, unknown>).access_programs);
				return new Response(completedSse, { headers: { "content-type": "text/event-stream" } });
			}) as FetchImpl;
			const stream = await createSettingsAwareStreamFn(settings)(
				codexModel,
				{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				{ apiKey: `aaa.${payload}.bbb`, fetch },
			);
			await stream.result();
			return sent[0];
		}

		it("keeps a session's opt-out when another session drives the process default", async () => {
			const optedOut = Settings.isolated({ "providers.openai-codex.daybreak": false });
			const other = Settings.isolated();
			// The newest session binds effects, so the process-wide default is on.
			const release = bindEffects(other);
			try {
				expect(await wireAccessPrograms(optedOut)).toBeUndefined();
				expect(await wireAccessPrograms(other)).toEqual({ cyber: "daybreak_blue" });
			} finally {
				release();
			}
		});
	});
});

describe("providers.deltaTunnel", () => {
	const chatReply = [
		{ id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] },
		{ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
	]
		.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`)
		.concat("data: [DONE]\n\n")
		.join("");

	/** A Stencil Cloud stand-in: chat completions over HTTP and, unless `tunnel` is false, through `/v1/tunnel`. */
	function startCloud({ tunnel: serveTunnel = true } = {}) {
		const seen = { http: 0, tunneled: 0, upgradeBearers: [] as (string | null)[] };
		const reply = () => new Response(chatReply, { headers: { "content-type": "text/event-stream" } });
		const tunnel = new AuthGatewayTunnel(async () => {
			seen.tunneled++;
			return reply();
		}, ["/v1/chat/completions"]);
		const server = Bun.serve<AuthGatewayTunnelSocket>({
			port: 0,
			hostname: "127.0.0.1",
			websocket: tunnel.websocket,
			fetch: (req, bunServer) => {
				const url = new URL(req.url);
				if (url.pathname !== "/v1/tunnel") {
					seen.http++;
					return reply();
				}
				seen.upgradeBearers.push(req.headers.get("authorization"));
				if (!serveTunnel) return new Response("404 page not found", { status: 404 });
				const data = new AuthGatewayTunnelSocket({
					peer: "test",
					origin: url.origin,
					headers: {},
					admit: () => ({ release: () => {} }),
				});
				return bunServer.upgrade(req, { data, headers: { "Sec-WebSocket-Protocol": TUNNEL_SUBPROTOCOL } })
					? undefined
					: new Response("upgrade failed", { status: 400 });
			},
		});
		return {
			seen,
			origin: `http://127.0.0.1:${server.port}`,
			stop: () => {
				tunnel.close();
				return server.stop(true);
			},
		};
	}

	function chatModel(origin: string) {
		return buildModel({
			id: "vendor/chat-test",
			name: "chat-test",
			provider: "stencil",
			api: "openai-completions",
			baseUrl: `${origin}/v1`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 1024,
		});
	}

	async function turn(settings: Settings, origin: string, sessionId: string) {
		const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const stream = await createSettingsAwareStreamFn(settings)(chatModel(origin), context, {
			apiKey: "sk-omp-test",
			sessionId,
		});
		return (await stream.result()).content;
	}

	it("tunnels omp pass turns by default and keeps them on HTTP with the setting off", async () => {
		const cloud = startCloud();
		try {
			expect(await turn(Settings.isolated({ "providers.deltaTunnel": false }), cloud.origin, "off")).toEqual([
				{ type: "text", text: "ok" },
			]);
			expect(cloud.seen).toEqual({ http: 1, tunneled: 0, upgradeBearers: [] });

			expect(await turn(Settings.isolated(), cloud.origin, "on")).toEqual([{ type: "text", text: "ok" }]);
			expect(cloud.seen).toEqual({ http: 1, tunneled: 1, upgradeBearers: ["Bearer sk-omp-test"] });
		} finally {
			await cloud.stop();
		}
	});

	it("falls back to HTTP when the server refuses the tunnel", async () => {
		const cloud = startCloud({ tunnel: false });
		try {
			expect(await turn(Settings.isolated(), cloud.origin, "refused")).toEqual([{ type: "text", text: "ok" }]);
			expect(cloud.seen).toEqual({ http: 1, tunneled: 0, upgradeBearers: ["Bearer sk-omp-test"] });
		} finally {
			await cloud.stop();
		}
	});
});

describe("output reservation overflow retry", () => {
	const windowTokens = 1_048_576;
	const providerInputTokens = 598_135;
	const providerRequestedTokens = 524_288;
	const metaOverflow =
		"400 The input (598135 tokens) plus the requested output (524288 tokens) exceeds the model's context window of 1048576 tokens. Reduce the input or the maximum output tokens.";
	const model: Model = {
		...getBundledModel("deepseek", "deepseek-v4-pro"),
		contextWindow: windowTokens,
		maxTokens: providerRequestedTokens,
	};
	// Test-env counts are bytes/4, so this reads locally as 500k tokens while
	// the provider in the error above counted 598,135.
	const bigContext = {
		messages: [{ role: "user", content: "x".repeat(500_000 * 4), timestamp: 0 }],
	} as unknown as Context;
	const headway = outputFitHeadway(model) ?? OUTPUT_FIT_HEADWAY_TOKENS;

	function message(stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
		return {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "Done." }],
			timestamp: 1,
			stopReason,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			...(errorMessage !== undefined ? { errorMessage } : {}),
		};
	}

	/** The real transport opens every stream with `start`; a rejection then arrives as `error`. */
	function errorStream(errorMessage: string): AssistantMessageEventStream {
		const stream = new AssistantMessageEventStream();
		stream.push({ type: "start", partial: message("stop") });
		stream.push({ type: "error", reason: "error", error: message("error", errorMessage) });
		return stream;
	}

	function doneStream(): AssistantMessageEventStream {
		const stream = new AssistantMessageEventStream();
		stream.push({ type: "start", partial: message("stop") });
		stream.push({ type: "done", reason: "stop", message: message("stop") });
		return stream;
	}

	/** First call errors with `firstError`; every later call succeeds. */
	function errorThenDone(firstError: string) {
		const calls: Array<{ options?: SimpleStreamOptions }> = [];
		const fn: StreamFn = (_model, _context, options) => {
			calls.push({ options });
			return calls.length === 1 ? errorStream(firstError) : doneStream();
		};
		return { fn, calls };
	}

	function alwaysError(errorMessage: string) {
		const calls: Array<{ options?: SimpleStreamOptions }> = [];
		const fn: StreamFn = (_model, _context, options) => {
			calls.push({ options });
			return errorStream(errorMessage);
		};
		return { fn, calls };
	}

	async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		return events;
	}

	it("retries a first-event reservation overflow once with the exact fitted cap", async () => {
		const { fn: base, calls } = errorThenDone(metaOverflow);
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const retries: Array<{ reason?: string }> = [];
		const streamOrPromise = wrapped(model, bigContext, {
			apiKey: "k",
			onProviderRetry: retry => retries.push(retry),
		});
		// The first provider call happens synchronously, as existing callers expect.
		expect(calls).toHaveLength(1);
		const stream = await streamOrPromise;
		const events = await collect(stream);
		expect(calls).toHaveLength(2);
		expect(events.map(event => event.type)).toEqual(["start", "done"]);
		const fitted = windowTokens - providerInputTokens - headway;
		expect(calls[1]?.options?.maxTokens).toBe(fitted);
		expect(providerInputTokens + (calls[1]?.options?.maxTokens ?? Number.POSITIVE_INFINITY)).toBeLessThanOrEqual(
			windowTokens,
		);
		expect((await stream.result()).stopReason).toBe("stop");
		// The retry is a provider attempt like any other: request traces must see it.
		expect(retries).toHaveLength(1);
		expect(retries[0]?.reason).toContain("598135");
	});

	it("forwards a reservation overflow untouched when the exact fit leaves no room", async () => {
		const noRoomOverflow =
			"400 The input (1048000 tokens) plus the requested output (524288 tokens) exceeds the model's context window of 1048576 tokens.";
		const { fn: base, calls } = alwaysError(noRoomOverflow);
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const stream = await wrapped(model, bigContext, { apiKey: "k" });
		const events = await collect(stream);
		expect(calls).toHaveLength(1);
		expect(events.map(event => event.type)).toEqual(["start", "error"]);
		expect((await stream.result()).errorMessage).toContain("1048000");
	});

	it("forwards an unrelated first-event error untouched", async () => {
		const { fn: base, calls } = alwaysError("provider exploded");
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const stream = await wrapped(model, bigContext, { apiKey: "k" });
		const events = await collect(stream);
		expect(calls).toHaveLength(1);
		expect(events.map(event => event.type)).toEqual(["start", "error"]);
		expect((await stream.result()).errorMessage).toBe("provider exploded");
	});

	it("does not retry a reservation overflow on an aborted request", async () => {
		const controller = new AbortController();
		controller.abort();
		const { fn: base, calls } = alwaysError(metaOverflow);
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const stream = await wrapped(model, bigContext, { apiKey: "k", signal: controller.signal });
		const events = await collect(stream);
		expect(calls).toHaveLength(1);
		expect(events.map(event => event.type)).toEqual(["start", "error"]);
	});

	it("does not retry a reservation overflow that arrives after content", async () => {
		const calls: Array<{ options?: SimpleStreamOptions }> = [];
		const base: StreamFn = (_model, _context, options) => {
			calls.push({ options });
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: message("stop") });
			stream.push({ type: "text_start", contentIndex: 0, partial: message("stop") });
			stream.push({ type: "error", reason: "error", error: message("error", metaOverflow) });
			return stream;
		};
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const events = await collect(await wrapped(model, bigContext, { apiKey: "k" }));
		// Replaying after text reached the consumer would duplicate it: the error is final.
		expect(calls).toHaveLength(1);
		expect(events.map(event => event.type)).toEqual(["start", "text_start", "error"]);
	});

	it("hands over the provider's own result when its stream ends without a terminal event", async () => {
		const base: StreamFn = () => {
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: message("stop") });
			stream.end(message("stop"));
			return stream;
		};
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const stream = await wrapped(model, bigContext, { apiKey: "k" });
		expect((await collect(stream)).map(event => event.type)).toEqual(["start"]);
		expect((await stream.result()).stopReason).toBe("stop");
	});

	it("passes a provider's own repeated start events through untouched", async () => {
		// A server-side fallback re-opens the message with a second `start`; only a retry's duplicate
		// of the `start` already delivered may be dropped.
		const base: StreamFn = () => {
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: message("stop") });
			stream.push({ type: "start", partial: message("stop") });
			stream.push({ type: "done", reason: "stop", message: message("stop") });
			return stream;
		};
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const events = await collect(await wrapped(model, bigContext, { apiKey: "k" }));
		expect(events.map(event => event.type)).toEqual(["start", "start", "done"]);
	});

	it("pays no retry machinery when the fit never ran (model declares no window)", async () => {
		const { fn: base, calls } = alwaysError(metaOverflow);
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const stream = await wrapped({ ...model, contextWindow: 0 }, bigContext, { apiKey: "k" });
		const events = await collect(stream);
		expect(calls).toHaveLength(1);
		expect(events.map(event => event.type)).toEqual(["start", "error"]);
	});
});
