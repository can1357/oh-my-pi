import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl, Message, Model, ProviderInputTransformation, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { logger } from "@oh-my-pi/pi-utils";
import { userMessage, useSessionHarness } from "./helpers/agent-session-8";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** A completed Responses stream that answers "Answer". */
function response(id: string, inputTransformations?: ProviderInputTransformation[]): Response {
	const message = { type: "message", id: `msg_${id}`, role: "assistant" };
	const events = [
		{ type: "response.output_item.added", item: { ...message, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", delta: "Answer" },
		{
			type: "response.output_item.done",
			item: { ...message, status: "completed", content: [{ type: "output_text", text: "Answer" }] },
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
