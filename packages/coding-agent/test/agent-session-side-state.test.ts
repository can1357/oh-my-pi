import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl, Message, Model, ProviderInputTransformation, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { logger } from "@oh-my-pi/pi-utils";
import { assistantMessage, messageTexts, stubTool, userMessage, useSessionHarness } from "./helpers/agent-session-8";
import { rejectionOf } from "./helpers/rejection";
import { errorStream, textStream } from "./helpers/retry-fallback-harness";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { oauthCredential } from "./helpers/tcodingagen35-usage";

/** A completed Responses stream that answers `text`. */
function response(id: string, inputTransformations?: ProviderInputTransformation[], text = "Answer"): Response {
	const message = { type: "message", id: `msg_${id}`, role: "assistant" };
	const events = [
		{ type: "response.output_item.added", item: { ...message, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", delta: text },
		{
			type: "response.output_item.done",
			item: { ...message, status: "completed", content: [{ type: "output_text", text }] },
		},
		{
			type: "response.completed",
			response: {
				id,
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
				input_transformations: inputTransformations,
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** The OpenAI Responses request fields these tests inspect. */
const requestBody = type({
	"model?": "string",
	"input?": type({
		"type?": "string",
		"role?": "string",
		"content?": "unknown",
		"reasoning?": { effort: "string" },
	}).array(),
	"reasoning?": { "effort?": "string" },
	"tools?": type({ "strict?": "boolean" }).array(),
	"previous_response_id?": "string",
	"prompt_cache_key?": "string",
});
type RequestBody = typeof requestBody.infer;
const userContent = type({ text: "string" }).array();

/** Provider state the Responses provider keeps per session. */
type ResponsesState = ProviderSessionState & { chains: Map<string, unknown> };

/** Overrides the reply to the `n`th request (1-based); `undefined` answers with a completed stream. */
type Respond = (n: number, init?: RequestInit) => Response | undefined | Promise<Response | undefined>;

it.each([
	[ThinkingLevel.Persistent, false],
	// A `context` handler makes the extension runner clone the history it hands back.
	[ThinkingLevel.Persistent, true],
	[ThinkingLevel.Max, false],
] as const)(
	"keeps the Codex main input prefix on composer predictions at %s effort (context handler: %p)",
	async (thinkingLevel, contextHandler) => {
		const bodies: RequestBody[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname !== "/codex/responses") return new Response(null, { status: 404 });
				bodies.push(requestBody.assert(await request.json()));
				return response(`resp_${bodies.length}`);
			},
		});
		await using kit = new LeanSessionKit("pi-codex-side-", { keys: ["openai-codex"] });
		const session = await kit.start({
			model: { ...getBundledModel("openai-codex", "gpt-6.3-astra"), baseUrl: server.url.href },
			settings: Settings.isolated({ "providers.openaiWebsockets": "off" }),
			thinkingLevel,
			cacheWarming: "off",
			extensions: contextHandler ? [api => api.on("context", () => undefined)] : [],
		});
		await session.agent.prompt("What is the first step?");
		await session.agent.prompt("What is next?");
		const promptText = "Predict the user's next message.";
		await session.runEphemeralTurn({ promptText, minimizeEffort: true });
		await session.agent.prompt("What is the last step?");

		expect(bodies).toHaveLength(4);
		const [, main, prediction, next] = bodies;
		const prefix = main!.input!;
		const text = (input: NonNullable<RequestBody["input"]>, role: string) =>
			input
				.filter(item => item.role === role)
				.flatMap(item => userContent.assert(item.content).map(part => part.text));
		const persistent = thinkingLevel === ThinkingLevel.Persistent;
		expect(text(prefix, "developer").some(part => part.includes("Task deadline:"))).toBe(persistent);
		const mismatch = prefix.findIndex((item, index) => !Bun.deepEquals(item, prediction!.input![index]));
		expect(mismatch === -1 ? prefix.length : mismatch).toBe(prefix.length);
		expect(next!.input!.slice(0, prefix.length)).toEqual(prefix);
		const suffix = prediction!.input!.slice(prefix.length);
		expect(text(suffix, "user")).toContain(promptText);
		const disabled = /Persistent mode is disabled/;
		expect(text(suffix, "developer").filter(part => disabled.test(part))).toHaveLength(persistent ? 1 : 0);
		expect(text(next!.input!, "developer").some(part => disabled.test(part))).toBe(false);
	},
);

it("sends composer predictions the main loop's forced-off reasoning under external thinking", async () => {
	const bodies: RequestBody[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/codex/responses") return new Response(null, { status: 404 });
			bodies.push(requestBody.assert(await request.json()));
			return response(`resp_${bodies.length}`);
		},
	});
	await using kit = new LeanSessionKit("pi-codex-side-think-", { keys: ["openai-codex"] });
	const session = await kit.start({
		model: { ...getBundledModel("openai-codex", "gpt-6.3-astra"), baseUrl: server.url.href },
		settings: Settings.isolated({ "providers.openaiWebsockets": "off", externalThinking: true }),
		thinkingLevel: ThinkingLevel.High,
		cacheWarming: "off",
	});
	await session.agent.prompt("What is the first step?");
	await session.runEphemeralTurn({ promptText: "Predict the user's next message.", minimizeEffort: true });

	expect(bodies).toHaveLength(2);
	const [main, prediction] = bodies;
	expect(main!.reasoning?.effort).not.toBe("high");
	expect(prediction!.reasoning).toEqual(main!.reasoning);
	expect(prediction!.input!.slice(0, main!.input!.length)).toEqual(main!.input!);
});

/** A Codex endpoint that records request bodies; `reply` sees each request's 1-based count and may name its answer. */
function codexServer(reply?: (count: number) => string | void) {
	const bodies: RequestBody[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/codex/responses") return new Response(null, { status: 404 });
			bodies.push(requestBody.assert(await request.json()));
			return response(`resp_${bodies.length}`, undefined, reply?.(bodies.length) || undefined);
		},
	});
	return { bodies, href: server.url.href, [Symbol.dispose]: () => void server.stop(true) };
}

it.each([ThinkingLevel.Persistent, ThinkingLevel.Max] as const)(
	"keeps the Codex main input prefix and reasoning on handoff at %s effort",
	async thinkingLevel => {
		using server = codexServer(count => (count === 3 ? "## Goal\nContinue from here" : undefined));
		await using kit = new LeanSessionKit("pi-codex-side-handoff-", { keys: ["openai-codex"] });
		const session = await kit.start({
			model: { ...getBundledModel("openai-codex", "gpt-6.3-astra"), baseUrl: server.href },
			// Nothing is kept verbatim, so two short turns are enough to hand off.
			settings: Settings.isolated({ "providers.openaiWebsockets": "off", "compaction.keepRecentTokens": 1 }),
			thinkingLevel,
			cacheWarming: "off",
		});
		await session.sendUserMessage("What is the first step?");
		await session.sendUserMessage("What is next?");
		await session.compact(undefined, { mode: "handoff" });

		const [, main, handoff] = server.bodies;
		const prefix = main!.input!;
		const mismatch = prefix.findIndex((item, index) => !Bun.deepEquals(item, handoff!.input![index]));
		expect(mismatch === -1 ? prefix.length : mismatch).toBe(prefix.length);
		expect(handoff!.reasoning).toEqual(main!.reasoning);
		expect(handoff!.prompt_cache_key).toBe(main!.prompt_cache_key!);
	},
);

it("keeps the Codex main input prefix on the auto-learn capture", async () => {
	// The capture runs in the background after the primary turn ends.
	const captured = Promise.withResolvers<void>();
	using server = codexServer(count => {
		if (count === 2) captured.resolve();
	});
	await using kit = new LeanSessionKit("pi-codex-side-autolearn-", { keys: ["openai-codex"] });
	const session = await kit.start({
		model: { ...getBundledModel("openai-codex", "gpt-6.3-astra"), baseUrl: server.href },
		settings: Settings.isolated({
			"providers.openaiWebsockets": "off",
			"compaction.enabled": false,
			"autolearn.enabled": true,
			"autolearn.autoContinue": true,
			"autolearn.minToolCalls": 0,
		}),
		thinkingLevel: ThinkingLevel.Persistent,
		cacheWarming: "off",
	});
	await session.sendUserMessage("What is the first step?");
	await captured.promise;

	const [main, capture] = server.bodies;
	const prefix = main!.input!;
	const mismatch = prefix.findIndex((item, index) => !Bun.deepEquals(item, capture!.input![index]));
	expect(mismatch === -1 ? prefix.length : mismatch).toBe(prefix.length);
	expect(capture!.input!.length).toBeGreaterThan(prefix.length);
	expect(capture!.reasoning).toEqual(main!.reasoning);
	expect(capture!.prompt_cache_key).toBe(main!.prompt_cache_key!);
});

/** The Anthropic Messages request fields a prompt cache prefix is made of. */
const anthropicBody = type({
	"system?": "unknown",
	"tools?": "unknown",
	"thinking?": "unknown",
	"tool_choice?": "unknown",
	messages: "unknown[]",
});

/** A completed Anthropic Messages stream that answers "Answer". */
function anthropicResponse(id: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id,
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4-5",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 5, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Answer" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

it("keeps the Anthropic main prefix and thinking parameters on composer predictions", async () => {
	const bodies: (typeof anthropicBody.infer)[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("/v1/messages")) return new Response(null, { status: 404 });
			bodies.push(anthropicBody.assert(await request.json()));
			return anthropicResponse(`msg_${bodies.length}`);
		},
	});
	await using kit = new LeanSessionKit("pi-anthropic-side-", { keys: ["anthropic"] });
	const session = await kit.start({
		// A budget-thinking model: a changed budget or a dropped `thinking` block invalidates the cached messages.
		model: { ...getBundledModel("anthropic", "claude-sonnet-4-5"), baseUrl: server.url.href },
		thinkingLevel: ThinkingLevel.High,
		cacheWarming: "off",
	});
	await session.agent.prompt("What is the first step?");
	await session.agent.prompt("What is next?");
	const promptText = "Predict the user's next message.";
	await session.runEphemeralTurn({ promptText, minimizeEffort: true });

	expect(bodies).toHaveLength(3);
	// Cache breakpoints move with the request's tail; what is left is the bytes the cache is keyed on.
	const [, main, prediction] = bodies.map(body =>
		anthropicBody.assert(
			JSON.parse(JSON.stringify(body, (key, entry) => (key === "cache_control" ? undefined : entry))),
		),
	);
	expect(main!.thinking).toBeDefined();
	expect(prediction!.thinking).toEqual(main!.thinking);
	expect(prediction!.tool_choice).toEqual(main!.tool_choice);
	expect(prediction!.system).toEqual(main!.system);
	expect(prediction!.tools).toEqual(main!.tools);
	expect(prediction!.messages.slice(0, main!.messages.length)).toEqual(main!.messages);
	expect(JSON.stringify(prediction!.messages.slice(main!.messages.length))).toContain(promptText);
});

describe("composer predictions on another model", () => {
	const harness = useSessionHarness();
	beforeAll(() => {
		harness.modelRegistry.registerProvider("prediction-fixture", {
			api: "openai-completions",
			apiKey: "prediction-test-key",
			baseUrl: "https://prediction.invalid/v1",
			models: [
				{ id: "small", contextWindow: 8192 },
				{ id: "backup", contextWindow: 8192 },
				{ id: "tiny", contextWindow: 512 },
				{ id: "full", contextWindow: 65 },
			].map(({ id, contextWindow }) => ({
				id,
				name: id,
				input: ["text"],
				reasoning: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens: 2048,
			})),
		});
	});

	it("sends only bounded, masked conversation text under the prediction model's own credentials and limits", async () => {
		const side = createMockModel({
			provider: "prediction-fixture",
			id: "small",
			responses: [{ content: ["Continue"], responseHeaders: { "x-test": "received" } }],
		});
		const excluded = { ...userMessage("private display row"), excludeFromContext: true };
		const billed: string[] = [];
		let responseHeader: string | undefined;
		const { session } = harness.create({
			settings: { "composer.predictionModel": "prediction-fixture/small", "secrets.enabled": "off" },
			agent: { promptCacheKey: "main-cache" },
			tools: [stubTool("private_tool")],
			messages: [
				userMessage(`${"x".repeat(500)} sk-${"z".repeat(60)} private suffix`),
				{
					...userMessage("private expanded attachment"),
					richText: [
						"Look here https://privateUser@example.org/a?token=privateToken",
						{ type: "paste", n: 1, wrapped: true, content: "private paste" },
					],
				},
				{ ...userMessage("private synthetic"), synthetic: true },
				{ ...userMessage("private instruction"), attribution: "agent" },
				excluded,
				{
					role: "toolResult",
					toolCallId: "call",
					toolName: "private_tool",
					content: [{ type: "text", text: "private output" }],
					isError: false,
					timestamp: 1,
				},
				assistantMessage([
					{ type: "thinking", thinking: "private reasoning" },
					{
						type: "text",
						text: `private prefix ${"y".repeat(2048)} https://example.org/b?token=privateValue Continue?`,
						textSignature: "private signature",
					},
				]),
			],
			config: {
				onResponse: response => {
					responseHeader = response.headers["x-test"];
				},
				sideStreamFn: (model, context, options) => {
					expect([model.provider, model.id]).toEqual([side.provider, side.id]);
					return side.stream(model, context, options);
				},
			},
		});
		const result = await session.runEphemeralTurn({
			composerPrediction: true,
			promptText: "Predict.",
			minimizeEffort: true,
			onUsage: message => billed.push(message.model),
		});
		expect(result.replyText).toBe("Continue");
		expect(billed).toEqual(["small"]);
		expect(responseHeader).toBe("received");
		const { context, options } = side.calls[0]!;
		expect(await resolveApiKeyOnce(options?.apiKey)).toBe("prediction-test-key");
		expect(options?.maxTokens).toBe(2048);
		expect(options?.promptCacheKey).toBeUndefined();
		expect(options?.parentSessionId).toBeUndefined();
		expect(options?.providerSessionState).toBeUndefined();
		expect(context.systemPrompt).toBeUndefined();
		expect(context.tools).toEqual([]);
		expect(JSON.stringify(context)).not.toMatch(/private|sk-/);
		expect(messageTexts(context.messages)).toEqual([
			expect.stringMatching(/^x{500}/),
			"Look here https://example.org/a",
			expect.stringMatching(/y+ https:\/\/example\.org\/b Continue\?$/),
			"Predict.",
		]);
	});

	describe("with multiple provider accounts", () => {
		const accounts = useSessionHarness();

		it("honors the session's account pin without sharing conversation lineage", async () => {
			const auth = accounts.authStorage;
			auth.keys.removeRuntime("anthropic");
			await auth.credentials.set("anthropic", [
				oauthCredential("first-fixture", { accountId: "first" }),
				oauthCredential("second-fixture", { accountId: "second" }),
			]);
			const side = createMockModel({ responses: [{ content: ["Continue"] }] });
			const { session } = accounts.create({
				settings: { "composer.predictionModel": "anthropic/claude-haiku-4-5" },
				config: { sideStreamFn: side.stream },
			});
			const second = auth.oauth.accounts("anthropic").find(account => account.accountId === "second")!;
			expect(auth.sessions.pin("anthropic", session.sessionId, second.credentialId)).toBe(true);
			await session.runEphemeralTurn({ composerPrediction: true, promptText: "Predict." });
			const { options } = side.calls[0]!;
			expect(await resolveApiKeyOnce(options?.apiKey)).toBe("second-fixture");
			expect(options?.sessionId).toBeUndefined();
			expect(options?.parentSessionId).toBeUndefined();
		});
	});

	const predictionSettings = {
		"composer.predictionModel": "prediction-fixture/small",
		"retry.enabled": true,
		"retry.fallbackChains": { "prediction-fixture/small": ["prediction-fixture/backup"] },
	};

	it("journals every prediction attempt when only a purpose is supplied", async () => {
		const { session, sessionManager } = harness.create({
			settings: predictionSettings,
			config: {
				sideStreamFn: model =>
					model.id === "small" ? errorStream(model, { errorMessage: "503 unavailable" }) : textStream(model, "Go"),
			},
		});
		await session.runEphemeralTurn({ composerPrediction: true, promptText: "Predict.", purpose: "extension" });
		const entries = sessionManager.getEntries().filter(entry => entry.type === "model_usage");
		expect(entries.map(entry => [entry.purpose, entry.model, entry.stopReason])).toEqual([
			["extension", "small", "error"],
			["extension", "backup", "stop"],
		]);
	});

	it.each(["relaxed trigger", "revoked chain"] as const)("stops a prediction fallback after a %s", async mode => {
		const operator = Settings.isolated({
			...predictionSettings,
			"retry.fallbackOn": mode === "relaxed trigger" ? "usage-limit" : "any",
		});
		const settings = operator.overlay({ "retry.fallbackOn": "any" }, { derived: true });
		const attempted: string[] = [];
		const { session } = harness.create({
			config: {
				settings,
				sideStreamFn(model) {
					attempted.push(model.id);
					if (mode === "revoked chain") cfgRetryFallbackChains.override(operator, {});
					return errorStream(model, { errorMessage: "503 unavailable" });
				},
			},
		});
		const error = await rejectionOf(session.runEphemeralTurn({ composerPrediction: true, promptText: "Predict." }));
		expect(String(error)).toContain("503 unavailable");
		expect(attempted).toEqual(["small"]);
	});

	it("caps the reply at the room a small window leaves", async () => {
		const side = createMockModel({ responses: [{ content: ["Continue"] }] });
		const settings = Settings.isolated({ "composer.predictionModel": "prediction-fixture/tiny" });
		const { session } = harness.create({
			messages: [userMessage("Status?"), assistantMessage("Ready.")],
			config: { settings, sideStreamFn: createSettingsAwareStreamFn(settings, side.stream) },
		});
		await session.runEphemeralTurn({ composerPrediction: true, promptText: "Predict." });
		const cap = side.calls[0]!.options?.maxTokens;
		expect(cap).toBeGreaterThan(256);
		expect(cap).toBeLessThan(512);
	});

	it.each([
		["low", true],
		["high", false],
	] as const)("sends an active-model prediction set to :%s as its own request: %p", async (level, separate) => {
		const side = createMockModel({ responses: [{ content: ["Continue"] }] });
		const model = getBundledModel("anthropic", "claude-sonnet-4-6");
		const { session } = harness.create({
			model,
			settings: { "composer.predictionModel": `anthropic/${model.id}:${level}` },
			messages: [userMessage("Status?"), assistantMessage("Ready.")],
			config: { sideStreamFn: side.stream, thinkingLevel: ThinkingLevel.High },
		});
		expect(session.thinkingLevel).toBe(ThinkingLevel.High);
		await session.runEphemeralTurn({ composerPrediction: true, promptText: "Predict.", minimizeEffort: true });
		const { options } = side.calls[0]!;
		expect(options).toMatchObject({ reasoning: level, minimizeEffort: !separate });
		expect(options?.cacheRetention === "none").toBe(separate);
	});

	it.each([
		["default", ""],
		["floor", ":floor"],
	] as const)("routes OpenRouter excerpts by the operator's %s variant, not a project's", async (variant, suffix) => {
		const requested: (string | undefined)[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				requested.push(requestBody.assert(await request.json()).model);
				return Response.json({ error: { message: "stop here" } }, { status: 400 });
			},
		});
		await using kit = new LeanSessionKit("pi-prediction-variant-", { keys: ["openai", "openrouter"] });
		kit.modelRegistry.registerProvider("openrouter", { baseUrl: server.url.href });
		const operator = Settings.isolated({
			"composer.predictionModel": "openrouter/anthropic/claude-haiku-4.5",
			"providers.openrouterVariant": variant,
			"retry.enabled": false,
		});
		const session = await kit.start({
			settings: operator.overlay({ "providers.openrouterVariant": "nitro" }, { derived: true }),
		});
		await rejectionOf(session.runEphemeralTurn({ composerPrediction: true, promptText: "Predict." }));
		expect(requested[0]).toBe(`anthropic/claude-haiku-4.5${suffix}`);
	});

	it("skips inference when the selected model's window leaves no room for a reply", async () => {
		const side = createMockModel({ responses: [{ content: ["Continue"] }] });
		const { session } = harness.create({
			settings: { "composer.predictionModel": "prediction-fixture/full" },
			messages: [userMessage("Status?"), assistantMessage("Ready.")],
			config: { sideStreamFn: side.stream },
		});
		const error = await rejectionOf(session.runEphemeralTurn({ composerPrediction: true, promptText: "Predict." }));
		expect(String(error)).toContain("context window");
		expect(side.calls).toHaveLength(0);
	});
});

describe("one-shot side request state", () => {
	const harness = useSessionHarness();
	beforeAll(() => {
		harness.authStorage.keys.setRuntime("openai", "test-key");
	});

	/** A session whose side requests and `main` turns share one recording Responses `fetch`. */
	function rig(respond?: Respond, model = getBundledModel("openai", "gpt-5-mini"), statefulResponses = true) {
		const responsesModel = model as Model<"openai-responses">;
		const bodies: RequestBody[] = [];
		const fetch: FetchImpl = async (_url, init) => {
			bodies.push(requestBody.assert(JSON.parse(String(init?.body))));
			return (await respond?.(bodies.length, init)) ?? response(`resp_${bodies.length}`);
		};
		const streamOptions = { apiKey: "test-key", statefulResponses, fetch };
		const { session } = harness.create({
			model,
			messages: [userMessage("Main question")],
			agent: { promptCacheKey: "main-cache" },
			config: {
				sideStreamFn: (_model, context, options) =>
					streamOpenAIResponses(responsesModel, context, { ...options, ...streamOptions }),
			},
		});
		const { sessionId, providerSessionState } = session;
		const main = (messages: Message[], reasoning?: "high" | "medium") =>
			streamOpenAIResponses(
				responsesModel,
				{ systemPrompt: ["system prompt"], messages },
				{ ...streamOptions, sessionId, providerSessionState, reasoning },
			).result();
		const chains = () => (session.providerSessionState.get("openai-responses:openai") as ResponsesState).chains.size;
		return { session, bodies, main, chains };
	}

	it("attributes an ephemeral provider warning to the child session, not the caller", async () => {
		const { session: parent } = harness.create();
		const removed = { type: "remove", id: "rs_completion_probe", reason: "prefix_mismatch" };
		const { session: child } = rig(() => response("resp_probe", [removed]));
		const warnings: logger.LogEvent[] = [];
		const unregister = logger.registerLogSink(event => {
			if (event.level === "warn" && event.message.includes("API removed reasoning items")) warnings.push(event);
		});
		try {
			await logger.withContext({ sessionId: parent.sessionId }, () =>
				child.runEphemeralTurn({ promptText: "How far along is the task?", purpose: "task-completion-probe" }),
			);
		} finally {
			unregister();
		}
		expect(warnings).toMatchObject([{ context: { sessionId: child.sessionId, transformations: [removed] } }]);
	});

	it("releases completed one-shot histories while preserving main and reusable side response chains", async () => {
		const { session, bodies, main, chains } = rig();
		const mainQuestion = session.messages as Message[];
		const mainReply = await main(mainQuestion);
		const sideReply = await session.runEphemeralTurn({ promptText: "Side question", conversationKey: "topic" });
		expect(chains()).toBe(2);
		expect((await session.runEphemeralTurn({ promptText: "One-shot question" })).replyText).toBe("Answer");
		expect(chains()).toBe(2);
		await session.runEphemeralTurn({
			promptText: "Side follow-up",
			conversationKey: "topic",
			history: [{ ...userMessage("Side question"), attribution: "agent" }, sideReply.assistantMessage],
		});
		await main([...mainQuestion, mainReply, userMessage("Main follow-up")]);
		expect(bodies[2].previous_response_id).toBeUndefined();
		expect(bodies[2].prompt_cache_key).toBe("main-cache");
		expect(bodies[3].previous_response_id).toBe("resp_2");
		expect(bodies[4].previous_response_id).toBe("resp_1");
	});

	it("keeps an overlapping one-shot request alive when another finishes", async () => {
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { session, chains } = rig(async n => {
			if (n > 1) return undefined;
			entered.resolve();
			await finish.promise;
		});
		const pending = session.runEphemeralTurn({ promptText: "Pending question" });
		await entered.promise;
		expect((await session.runEphemeralTurn({ promptText: "Fast question" })).replyText).toBe("Answer");
		expect(chains()).toBe(1);
		finish.resolve();
		expect((await pending).replyText).toBe("Answer");
		expect(chains()).toBe(0);
	});

	it("preserves learned strict-tool fallback across completed one-shot requests", async () => {
		const message =
			"The compiled grammar is too large. Simplify your tool schemas or reduce the number of strict tools.";
		const { session, bodies, chains } = rig(n =>
			n === 1 ? Response.json({ error: { type: "invalid_request_error", message } }, { status: 400 }) : undefined,
		);
		session.agent.setTools([
			{
				name: "lookup",
				label: "Lookup",
				description: "Look up a value",
				parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
				execute: async () => ({ content: [], details: {} }),
			},
		]);
		// Out-of-band tools reach the wire at the next fold; the empty transcript allows one now.
		await session.proposeHeadRefresh();
		for (const promptText of ["First question", "Second question"]) {
			expect((await session.runEphemeralTurn({ promptText })).replyText).toBe("Answer");
		}
		expect(bodies.map(body => body.tools?.[0]?.strict)).toEqual([true, undefined, undefined]);
		expect(chains()).toBe(0);
	});

	it.each([
		["transport error", "Invalid side request"],
		["abort", /abort/i],
		["delivery error", "Delivery failed"],
	] as const)("releases one-shot history after %s", async (failure, error) => {
		const entered = Promise.withResolvers<void>();
		const abort = new AbortController();
		const { session, chains } = rig((_n, init) => {
			if (failure === "transport error") {
				return Response.json({ error: { message: "Invalid side request" } }, { status: 400 });
			}
			if (failure === "delivery error") return undefined;
			const pending = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => pending.reject(init.signal?.reason), { once: true });
			entered.resolve();
			return pending.promise;
		});
		const turn = session.runEphemeralTurn({
			promptText: "One-shot question",
			signal: abort.signal,
			onTextDelta: () => {
				if (failure === "delivery error") throw new Error("Delivery failed");
			},
		});
		if (failure === "abort") {
			await entered.promise;
			abort.abort();
		}
		await expect(turn).rejects.toThrow(error);
		expect(chains()).toBe(0);
	});

	it("replays the main conversation's effort updates on side requests and minimizes effort as one more update", async () => {
		const { session, bodies, main } = rig(undefined, getBundledModel("openai", "gpt-6-astra"), false);
		const first = userMessage("Main question");
		const firstReply = await main([first], "high");
		const second = userMessage("Follow-up");
		const history = [first, firstReply, second, await main([first, firstReply, second], "medium")];
		session.agent.replaceMessages(history);
		session.setThinkingLevel(ThinkingLevel.Medium);

		await session.runEphemeralTurn({ promptText: "Side question" });
		await session.runEphemeralTurn({ promptText: "Predict.", minimizeEffort: true });
		await main([...history, userMessage("Third")], "medium");

		// Updates and user turns, in wire order; assistant output is irrelevant here.
		const shape = (body: RequestBody | undefined) =>
			(body?.input ?? []).flatMap(item => {
				if (item.type === "configuration_update") return [`update:${item.reasoning?.effort}`];
				return item.role === "user" ? [`user:${userContent.assert(item.content)[0]?.text}`] : [];
			});
		const [, mainFollowUp, side, minimized, mainNext] = bodies;
		const prefix = shape(mainFollowUp);
		expect(prefix).toContain("update:medium");
		// Side requests keep the main request-level effort and its update, so they reuse its cached prefix.
		for (const body of [side, minimized, mainNext]) {
			expect(body?.reasoning?.effort).toBe("high");
			expect(shape(body).slice(0, prefix.length)).toEqual(prefix);
		}
		// Each side request appends its no-tools reminder, then the prompt.
		expect(shape(side).slice(prefix.length)).toEqual([expect.any(String), "user:Side question"]);
		expect(shape(minimized).slice(prefix.length)).toEqual([expect.any(String), "update:low", "user:Predict."]);
		// The minimized side request's update never reaches the main conversation.
		expect(shape(mainNext).slice(prefix.length)).toEqual(["user:Third"]);
	});

	it("cleans up a rejected stream factory without masking its error when another provider cleanup throws", async () => {
		const retained = new Set<string>();
		const { session } = harness.create({
			config: {
				sideStreamFn: async (_model, _context, options) => {
					retained.add(options!.sessionId!);
					throw new Error("Factory failed");
				},
			},
		});
		session.providerSessionState.set("throwing", {
			close() {},
			releaseSession() {
				throw new Error("Cleanup failed");
			},
		});
		session.providerSessionState.set("retaining", { close() {}, releaseSession: id => retained.delete(id) });
		await expect(session.runEphemeralTurn({ promptText: "Question" })).rejects.toThrow("Factory failed");
		expect(retained.size).toBe(0);
	});
});
