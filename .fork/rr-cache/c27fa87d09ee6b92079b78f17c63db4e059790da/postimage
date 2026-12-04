import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Context, FetchImpl, Message, Model, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings, resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as path from "node:path";

import { userMessage, useSessionHarness } from "./helpers/agent-session-8";

/** A completed Responses stream that answers "Answer". */
function response(id: string): Response {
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
			response: { id, status: "completed", usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } },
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

describe("ephemeral fallback context and thrown provider failures", () => {
	async function createFallbackSession(sideStreamFn: StreamFn, candidateContextWindow = 128_000) {
		const dir = TempDir.createSync("omp-side-fallback-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		auth.keys.setRuntime("openai", "fixture");
		const registry = new ModelRegistry(auth);
		const primary = registry.find("openai", "gpt-4o-mini")! as Model<"openai-responses">;
		registry.registerProvider("fixture", {
			api: "openai-responses",
			baseUrl: "https://fixture.invalid/v1",
			apiKey: "fixture",
			models: [{ ...primary, id: "backup", contextWindow: candidateContextWindow, maxTokens: 4096 }],
		});
		const backup = registry.find("fixture", "backup")! as Model<"openai-responses">;
		const session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: primary,
					systemPrompt: ["system prompt"],
					messages: [{ role: "user", content: "Main question", timestamp: 1 }],
					tools: [],
				},
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.modelFallback": true,
				"retry.fallbackChains": { "openai/gpt-4o-mini": ["fixture/backup"] },
			}),
			modelRegistry: registry,
			sideStreamFn,
		});
		return {
			session,
			primary,
			backup,
			cleanup: async () => {
				try {
					await session.dispose();
				} finally {
					try {
						auth.close();
					} finally {
						try {
							dir.removeSync();
						} finally {
							resetSettingsForTest();
						}
					}
				}
			},
		};
	}

	it("falls back when the stream factory rejects instead of resolving an error event", async () => {
		const attempts: string[] = [];
		const mock = createMockModel();
		const { session, primary, backup, cleanup } = await createFallbackSession(
			async (requestModel, context, options) => {
				attempts.push(`${requestModel.provider}/${requestModel.id}`);
				if (requestModel.provider === primary.provider && requestModel.id === primary.id) {
					throw new Error("429 rate_limit_error: rate limit exceeded");
				}
				mock.push({ content: ["Answer"] });
				return mock.stream(requestModel, context, options);
			},
		);
		try {
			const result = await session.runEphemeralTurn({ promptText: "Question" });
			expect(result.replyText).toBe("Answer");
			expect(attempts).toEqual([`${primary.provider}/${primary.id}`, `${backup.provider}/${backup.id}`]);
			expect(session.model).toBe(primary);
		} finally {
			await cleanup();
		}
	});

	it("rejects a fallback whose window cannot hold the frozen side request", async () => {
		const attempts: string[] = [];
		const mock = createMockModel();
		const { session, primary, cleanup } = await createFallbackSession(async (requestModel, context, options) => {
			attempts.push(`${requestModel.provider}/${requestModel.id}`);
			if (requestModel.provider === primary.provider && requestModel.id === primary.id) {
				mock.push({ content: [], stopReason: "error", errorMessage: "429 rate limit exceeded" });
			} else {
				mock.push({ content: ["Answer"] });
			}
			return mock.stream(requestModel, context, options);
		}, 1024);
		try {
			// The live parent context is tiny and fits the candidate; the frozen side
			// request (reminder + this prompt) does not. Eligibility must judge the latter.
			await expect(session.runEphemeralTurn({ promptText: "word ".repeat(4000) })).rejects.toThrow(
				"No eligible fallback",
			);
			expect(attempts).toEqual([`${primary.provider}/${primary.id}`]);
			expect(session.model).toBe(primary);
		} finally {
			await cleanup();
		}
	});

	it("rebuilds the side request for the fallback from the captured snapshot", async () => {
		const attempts: string[] = [];
		const contexts: Context[] = [];
		const mock = createMockModel();
		const { session, primary, backup, cleanup } = await createFallbackSession(
			async (requestModel, context, options) => {
				attempts.push(`${requestModel.provider}/${requestModel.id}`);
				contexts.push(context);
				if (requestModel.provider === primary.provider && requestModel.id === primary.id) {
					mock.push({ content: [], stopReason: "error", errorMessage: "429 rate limit exceeded" });
				} else {
					mock.push({ content: ["Answer"] });
				}
				return mock.stream(requestModel, context, options);
			},
		);
		const parentMessages = structuredClone(session.messages);
		try {
			expect((await session.runEphemeralTurn({ promptText: "Question" })).replyText).toBe("Answer");
			expect(attempts).toEqual([`${primary.provider}/${primary.id}`, `${backup.provider}/${backup.id}`]);
			// Each route gets its own request built from the captured snapshot: the
			// fallback never resends the primary's context object, and the parent's
			// model and messages are untouched.
			expect(contexts).toHaveLength(2);
			expect(contexts[1]).not.toBe(contexts[0]);
			expect(contexts[1]?.messages).toEqual(contexts[0]?.messages);
			expect(JSON.stringify(contexts[1]?.messages)).toContain("Question");
			expect(session.model).toBe(primary);
			expect(session.messages).toEqual(parentMessages);
		} finally {
			await cleanup();
		}
	});

	it("falls back when the stream iterator rejects mid-consumption", async () => {
		const attempts: string[] = [];
		const mock = createMockModel();
		const { session, primary, backup, cleanup } = await createFallbackSession(
			async (requestModel, context, options) => {
				attempts.push(`${requestModel.provider}/${requestModel.id}`);
				if (requestModel.provider === primary.provider && requestModel.id === primary.id) {
					let emitted = false;
					return {
						[Symbol.asyncIterator]() {
							return {
								next: async () => {
									if (!emitted) {
										emitted = true;
										return { done: false as const, value: { type: "text_delta" as const, delta: "" } };
									}
									throw new Error("upstream stream failed");
								},
								return: async () => ({ done: true as const, value: undefined }),
							};
						},
					} as never;
				}
				mock.push({ content: ["Answer"] });
				return mock.stream(requestModel, context, options);
			},
		);
		try {
			expect((await session.runEphemeralTurn({ promptText: "Question" })).replyText).toBe("Answer");
			expect(attempts).toEqual([`${primary.provider}/${primary.id}`, `${backup.provider}/${backup.id}`]);
			expect(session.model).toBe(primary);
		} finally {
			await cleanup();
		}
	});

	it("does not fall back when the consumer rejects a text delta", async () => {
		const attempts: string[] = [];
		const mock = createMockModel();
		const { session, primary, cleanup } = await createFallbackSession(async (requestModel, context, options) => {
			attempts.push(`${requestModel.provider}/${requestModel.id}`);
			mock.push({ content: ["Answer"] });
			return mock.stream(requestModel, context, options);
		});
		try {
			await expect(
				session.runEphemeralTurn({
					promptText: "Question",
					onTextDelta: () => {
						throw new Error("consumer failed");
					},
				}),
			).rejects.toThrow("consumer failed");
			expect(attempts).toEqual([`${primary.provider}/${primary.id}`]);
		} finally {
			await cleanup();
		}
	});
});
