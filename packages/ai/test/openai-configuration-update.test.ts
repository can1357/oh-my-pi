import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import {
	createOpenAIEffortControlState,
	planStableOpenAIEffort,
} from "@oh-my-pi/pi-ai/providers/openai-configuration-update";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, FetchImpl, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createCodexModel } from "./helpers";
import { assistant as testAssistant, sseResponse } from "./helpers/uai5";

/** Loose wire item for planner tests: replayed items carry output-only `status`/`id`. */
interface TestItem {
	type?: string;
	role?: string;
	id?: string;
	status?: string;
	[key: string]: unknown;
}

const user = (text: string): TestItem => ({ role: "user", content: [{ type: "input_text", text }] });
const assistant = (id: string, text: string): TestItem => ({
	type: "message",
	id,
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text }],
});
const update = (effort: string) => ({ type: "configuration_update", reasoning: { effort } });

describe("planStableOpenAIEffort", () => {
	it("pins the request-level effort to the baseline and carries changes as configuration_update items", () => {
		const state = createOpenAIEffortControlState<string>("session");

		const first = [user("one")];
		expect(planStableOpenAIEffort(state, first, "low")).toBe("low");
		expect(first).toEqual([user("one")]);

		// Same effort next turn: nothing is inserted.
		const second = [user("one"), assistant("msg_1", "a"), user("two")];
		expect(planStableOpenAIEffort(state, second, "low")).toBe("low");
		expect(second).toHaveLength(3);

		// Effort changes on a new user turn: request-level stays "low", the
		// update lands before the user message it applies to.
		const third = [user("one"), assistant("msg_1", "a"), user("two"), assistant("msg_2", "b"), user("three")];
		expect(planStableOpenAIEffort(state, third, "high")).toBe("low");
		expect(third.map(item => item.type ?? item.role)).toEqual([
			"user",
			"message",
			"user",
			"message",
			"configuration_update",
			"user",
		]);
		expect(third[4]).toEqual(update("high"));

		// Replayed in position on the next request; the live response item's
		// output-only `status` does not disturb the anchor.
		const fourth = [
			user("one"),
			assistant("msg_1", "a"),
			user("two"),
			{ ...assistant("msg_2", "b"), status: "in_progress" },
			user("three"),
			assistant("msg_3", "c"),
			user("four"),
		];
		expect(planStableOpenAIEffort(state, fourth, "high")).toBe("low");
		expect(fourth[4]).toEqual(update("high"));
		expect(fourth.filter(item => item.type === "configuration_update")).toHaveLength(1);
	});

	it("appends the update after the latest tool result when the level changes inside a tool loop", () => {
		const state = createOpenAIEffortControlState<string>("session");
		planStableOpenAIEffort(state, [user("one")], "medium");

		const loop: TestItem[] = [
			user("one"),
			{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_1", output: "contents" },
		];
		expect(planStableOpenAIEffort(state, loop, "xhigh")).toBe("medium");
		expect(loop.at(-1)).toEqual(update("xhigh"));

		// A later change at a different position stays separate — never adjacent.
		const next: TestItem[] = [
			user("one"),
			{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_1", output: "contents" },
			assistant("msg_1", "done"),
			user("two"),
		];
		expect(planStableOpenAIEffort(state, next, "low")).toBe("medium");
		expect(next.map(item => item.type ?? item.role)).toEqual([
			"user",
			"function_call",
			"function_call_output",
			"configuration_update",
			"message",
			"configuration_update",
			"user",
		]);
	});

	it("drops a change that returns to the effort already in force at that position", () => {
		const state = createOpenAIEffortControlState<string>("session");
		planStableOpenAIEffort(state, [user("one")], "low");
		const turn = [user("one"), assistant("msg_1", "a"), user("two")];
		planStableOpenAIEffort(state, turn, "high");
		expect(turn).toHaveLength(4);

		// Toggled back before the request went out: the redundant item is gone.
		const again = [user("one"), assistant("msg_1", "a"), user("two")];
		expect(planStableOpenAIEffort(state, again, "low")).toBe("low");
		expect(again).toHaveLength(3);
	});

	it("re-baselines from the requested effort when the history under a transition is rewritten", () => {
		const state = createOpenAIEffortControlState<string>("session");
		planStableOpenAIEffort(state, [user("one")], "low");
		planStableOpenAIEffort(state, [user("one"), assistant("msg_1", "a"), user("two")], "high");

		// Compaction replaced the transcript: no stale update is replayed and the
		// request-level effort becomes the live one.
		const compacted = [user("summary"), user("three")];
		expect(planStableOpenAIEffort(state, compacted, "high")).toBe("high");
		expect(compacted).toHaveLength(2);
		expect(state.baseEffort).toBe("high");
	});
});

describe("openai-codex configuration_update", () => {
	const TEST_INSTALLATION_ID = "00000000-0000-4000-8000-000000000001";

	beforeEach(() => {
		vi.spyOn(piUtils, "getInstallId").mockReturnValue(TEST_INSTALLATION_ID);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function turnContext(messages: Context["messages"]): Context {
		return { systemPrompt: ["You are a helpful assistant."], messages };
	}

	const firstUser = { role: "user" as const, content: "one", timestamp: 1 };
	const firstAssistant = testAssistant([{ type: "text", text: "a" }], {
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-6-astra",
		timestamp: 2,
	});
	const secondUser = { role: "user" as const, content: "two", timestamp: 3 };
	const secondAssistant = { ...firstAssistant, content: [{ type: "text" as const, text: "b" }], timestamp: 4 };

	/** User turns and `configuration_update` items, in wire order. */
	const shape = (input: readonly { type?: string | null; role?: string | null }[] | undefined) =>
		(input ?? []).flatMap<unknown>(item =>
			item.type === "configuration_update" ? [item] : item.role === "user" ? ["user"] : [],
		);

	it("replays persistent as disabled between ordinary efforts without changing the baseline", async () => {
		const model = createCodexModel("gpt-6.3-astra", {
			compat: { supportsConfigurationUpdate: true },
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.High, Effort.Persistent],
				effortMap: { persistent: "disabled" },
			},
		});
		const session = {
			apiKey: "token",
			sessionId: "persistent",
			providerSessionState: new Map<string, ProviderSessionState>(),
		};
		const history: Context["messages"] = [firstUser];
		await buildTransformedCodexRequestBody(model, turnContext(history), { ...session, reasoning: "high" });
		history.push(firstAssistant, secondUser);
		const persistent = await buildTransformedCodexRequestBody(model, turnContext(history), {
			...session,
			reasoning: "persistent",
		});
		expect(persistent.reasoning?.effort).toBe("high");
		expect(shape(persistent.input)).toEqual(["user", update("disabled"), "user"]);

		history.push(secondAssistant, { role: "user", content: "three", timestamp: 5 });
		const resumed = await buildTransformedCodexRequestBody(model, turnContext(history), {
			...session,
			reasoning: "high",
		});
		expect(resumed.reasoning?.effort).toBe("high");
		expect(shape(resumed.input)).toEqual(["user", update("disabled"), "user", update("high"), "user"]);
	});

	it("plans side requests against a copy of the parent's updates", async () => {
		const model = createCodexModel("gpt-6-astra");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const parent = { apiKey: "token", sessionId: "astra-parent", providerSessionState };
		const side = { ...parent, sessionId: "astra-parent:side:1", parentSessionId: "astra-parent" };
		const history = [firstUser, firstAssistant, secondUser, secondAssistant];
		const sidePrompt = { role: "user" as const, content: "side", timestamp: 5 };

		await buildTransformedCodexRequestBody(model, turnContext([firstUser]), { ...parent, reasoning: "high" });
		const parentFollowUp = await buildTransformedCodexRequestBody(
			model,
			turnContext([firstUser, firstAssistant, secondUser]),
			{ ...parent, reasoning: "medium" },
		);
		const plain = await buildTransformedCodexRequestBody(model, turnContext([...history, sidePrompt]), {
			...side,
			reasoning: "medium",
		});
		const minimized = await buildTransformedCodexRequestBody(model, turnContext([...history, sidePrompt]), {
			...side,
			reasoning: "medium",
			minimizeEffort: true,
		});
		const parentNext = await buildTransformedCodexRequestBody(
			model,
			turnContext([...history, { role: "user", content: "three", timestamp: 6 }]),
			{ ...parent, reasoning: "medium" },
		);

		for (const body of [parentFollowUp, plain, minimized, parentNext]) expect(body.reasoning?.effort).toBe("high");
		expect(shape(parentFollowUp.input)).toEqual(["user", update("medium"), "user"]);
		expect(shape(plain.input)).toEqual(["user", update("medium"), "user", "user"]);
		expect(shape(minimized.input)).toEqual(["user", update("medium"), "user", update("low"), "user"]);
		// Neither side request recorded its effort in the parent's state.
		expect(shape(parentNext.input)).toEqual(["user", update("medium"), "user", "user"]);
	});

	it("reads the parent's updates from its own provider state when the side request keeps a separate one", async () => {
		const model = createCodexModel("gpt-6-astra");
		const parentState = new Map<string, ProviderSessionState>();
		const parent = { apiKey: "token", sessionId: "astra-parent", providerSessionState: parentState };
		await buildTransformedCodexRequestBody(model, turnContext([firstUser]), { ...parent, reasoning: "high" });
		await buildTransformedCodexRequestBody(model, turnContext([firstUser, firstAssistant, secondUser]), {
			...parent,
			reasoning: "medium",
		});
		const sidePrompt = { role: "user" as const, content: "side", timestamp: 5 };
		const history = [firstUser, firstAssistant, secondUser, secondAssistant, sidePrompt];
		const side = {
			apiKey: "token",
			sessionId: "capture",
			parentSessionId: "astra-parent",
			providerSessionState: new Map<string, ProviderSessionState>(),
			reasoning: "medium" as const,
		};
		const detached = await buildTransformedCodexRequestBody(model, turnContext(history), side);
		const linked = await buildTransformedCodexRequestBody(model, turnContext(history), {
			...side,
			parentProviderSessionState: parentState,
		});
		// Without the parent's state the request baselines at its own effort, diverging from the cached prefix.
		expect(detached.reasoning?.effort).toBe("medium");
		expect(linked.reasoning?.effort).toBe("high");
		expect(shape(linked.input)).toEqual(["user", update("medium"), "user", "user"]);
	});

	it("keeps a minimized side request at the requested effort when the parent has no baseline", async () => {
		// Lowering the request-level effort would forfeit the cached prefix.
		const body = await buildTransformedCodexRequestBody(createCodexModel("gpt-6-astra"), turnContext([firstUser]), {
			apiKey: "token",
			sessionId: "fresh:side:1",
			parentSessionId: "fresh",
			providerSessionState: new Map<string, ProviderSessionState>(),
			reasoning: "high",
			minimizeEffort: true,
		});
		expect(body.reasoning?.effort).toBe("high");
		expect(shape(body.input)).toEqual(["user"]);
	});

	it.each([
		["gpt-6-astra", {}, true],
		["gpt-5.6-sol", {}, false],
		[
			"gpt-6-astra",
			{
				provider: "cc-switch",
				baseUrl: "http://127.0.0.1:8080/v1",
				compat: { supportsConfigurationUpdate: false },
			},
			false,
		],
	] as const)("applies Codex effort changes for %s with overrides %j", async (id, spec, insertsUpdate) => {
		const model = createCodexModel(id, spec);
		const options = {
			apiKey: "token",
			sessionId: "codex",
			providerSessionState: new Map<string, ProviderSessionState>(),
		};
		const first = await buildTransformedCodexRequestBody(model, turnContext([firstUser]), {
			...options,
			reasoning: "low",
		});
		const second = await buildTransformedCodexRequestBody(
			model,
			turnContext([firstUser, firstAssistant, secondUser]),
			{
				...options,
				reasoning: "high",
			},
		);
		expect(first.reasoning?.effort).toBe("low");
		expect(second.reasoning?.effort).toBe(insertsUpdate ? "low" : "high");
		expect(shape(second.input)).toEqual(insertsUpdate ? ["user", update("high"), "user"] : ["user", "user"]);
	});
});

describe("openai-responses configuration_update", () => {
	const model: Model<"openai-responses"> = buildModel({
		id: "gpt-6-astra",
		name: "GPT-6 Astra",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
	});

	function sse(id: string): Response {
		return sseResponse([
			{ type: "response.created", response: { id, status: "in_progress" } },
			{ type: "response.output_item.done", item: assistant(`msg_${id}`, "Hello") },
			{
				type: "response.completed",
				response: { id, status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } },
			},
		]);
	}

	type RequestBody = Record<string, unknown>;

	function inputItems(body: RequestBody | undefined): TestItem[] {
		const input = body?.input;
		if (!Array.isArray(input)) throw new Error("expected input array");
		return input as TestItem[];
	}

	function requestEffort(body: RequestBody | undefined): string | undefined {
		const reasoning = body?.reasoning as { effort?: string } | undefined;
		return reasoning?.effort;
	}

	async function effortChange(model: Model<"openai-responses">, second: "low" | "high", strict = true) {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const bodies: RequestBody[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			const body = JSON.parse(String(init?.body)) as RequestBody;
			bodies.push(body);
			const index = inputItems(body).findIndex(item => item.type === "configuration_update");
			if (strict && index !== -1)
				return Response.json(
					{
						error: {
							message: "Invalid value: 'configuration_update'",
							type: "invalid_request_error",
							param: `input[${index}].type`,
							code: "invalid_value",
						},
					},
					{ status: 400 },
				);
			return sse(`resp_${bodies.length}`);
		};
		const run = (messages: Context["messages"], reasoning: "medium" | "low" | "high") =>
			streamOpenAIResponses(
				model,
				{
					systemPrompt: ["stable system"],
					messages,
				},
				{ apiKey: "test-key", fetch, providerSessionState, sessionId: "astra-responses-session", reasoning },
			).result();
		const firstUser = { role: "user" as const, content: "first", timestamp: 1 };
		const firstResponse = await run([firstUser], strict ? "medium" : "low");
		const response = await run([firstUser, firstResponse, { role: "user", content: "second", timestamp: 2 }], second);
		expect(bodies).toHaveLength(2);
		return { first: bodies[0], next: bodies[1], response };
	}

	function expectUpdate(body: RequestBody, effort: string) {
		const items = inputItems(body);
		const index = items.findIndex(item => item.type === "configuration_update");
		expect(items[index]).toEqual(update(effort));
		expect(items[index + 1]?.role).toBe("user");
	}

	it("pins effort and replays the update on platform Responses", async () => {
		const { first, next } = await effortChange(model, "high", false);
		expect(first.reasoning).toEqual({ effort: "low", summary: "auto" });
		expect(next.reasoning).toEqual(first.reasoning);
		expectUpdate(next, "high");
	});

	it("syncs the pinned effort baseline after a Turn 1 reasoning-effort fallback retry", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const bodies: RequestBody[] = [];
		const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as RequestBody;
			bodies.push(body);
			if (requestEffort(body) === "high") {
				return new Response(
					JSON.stringify({
						error: {
							type: "invalid_request_error",
							code: "unsupported_value",
							param: "reasoning.effort",
							message:
								"Unsupported value: 'high' is not supported with this model. Supported values are: 'low', 'medium'.",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			return sse(`resp_${bodies.length}`);
		}) as typeof globalThis.fetch;

		const run = (messages: Context["messages"], reasoning: "low" | "medium" | "high") =>
			streamOpenAIResponses(
				model,
				{ systemPrompt: ["stable system"], messages },
				{ apiKey: "test-key", fetch, providerSessionState, sessionId: "astra-fallback-session", reasoning },
			).result();

		const u1 = { role: "user" as const, content: "turn 1", timestamp: 1 };
		const a1 = await run([u1], "high");
		expect(a1.stopReason).toBe("stop");
		expect(bodies).toHaveLength(2);
		expect(requestEffort(bodies[0])).toBe("high");
		expect(requestEffort(bodies[1])).toBe("medium");

		// Turn 2 with the same requested effort reuses accepted "medium" directly without 400 retry or spurious update.
		const u2 = { role: "user" as const, content: "turn 2", timestamp: 2 };
		const a2 = await run([u1, a1, u2], "high");
		expect(a2.stopReason).toBe("stop");
		expect(bodies).toHaveLength(3);
		expect(requestEffort(bodies[2])).toBe("medium");
		expect(inputItems(bodies[2]).some(item => item.type === "configuration_update")).toBe(false);

		// Turn 3 lowering to "low" keeps baseline "medium" and carries "low" as a configuration_update item.
		const u3 = { role: "user" as const, content: "turn 3", timestamp: 3 };
		const a3 = await run([u1, a1, u2, a2, u3], "low");
		expect(a3.stopReason).toBe("stop");
		expect(bodies).toHaveLength(4);
		expect(requestEffort(bodies[3])).toBe("medium");
		expectUpdate(bodies[3], "low");
	});

	const proxy = { provider: "astra-proxy", baseUrl: "https://proxy.example.com/v1" };

	it("uses request-level effort throughout a session that can switch to Persistent", async () => {
		const persistentModel = buildModel({
			...model,
			...proxy,
			supportsPersistentThinking: true,
			compat: { supportsConfigurationUpdate: true },
		} satisfies ModelSpec<"openai-responses">);
		const providerSessionState = new Map<string, ProviderSessionState>();
		const bodies: RequestBody[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)) as RequestBody);
			return sse(`resp_${bodies.length}`);
		};
		const messages: Context["messages"] = [];
		for (const [index, reasoning] of (["high", "low", "persistent", "high"] as const).entries()) {
			messages.push({ role: "user", content: `turn ${index + 1}`, timestamp: index });
			const result = await streamOpenAIResponses(
				persistentModel,
				{ messages },
				{ apiKey: "test-key", fetch, providerSessionState, sessionId: "persistent-effort-session", reasoning },
			).result();
			expect(result.stopReason).toBe("stop");
			messages.push(result);
		}

		expect(bodies.map(requestEffort)).toEqual(["high", "low", "disabled", "high"]);
		expect(
			bodies.map(body =>
				inputItems(body).map(item => (item.type === "configuration_update" ? item.type : item.role)),
			),
		).toEqual([
			["user"],
			["user", "assistant", "user"],
			["user", "assistant", "user", "assistant", "user"],
			["user", "assistant", "user", "assistant", "user", "assistant", "user"],
		]);
	});

	it.each([
		["disabled", { supportsConfigurationUpdate: false }, false, false],
		["pro mode", undefined, true, false],
		["default", undefined, false, true],
		["explicitly enabled", { supportsConfigurationUpdate: true }, false, true],
	] as const)("uses the correct proxy effort transport when %s", async (_name, compat, pro, emitsUpdate) => {
		const proxyModel = buildModel({ ...model, ...proxy, compat } as ModelSpec<"openai-responses">);
		const { first, next, response } = await effortChange(
			pro ? { ...proxyModel, reasoningMode: "pro" } : proxyModel,
			emitsUpdate ? "low" : "high",
		);
		expect(requestEffort(first)).toBe("medium");
		expect(requestEffort(next)).toBe(emitsUpdate ? "medium" : "high");
		if (emitsUpdate) {
			expectUpdate(next, "low");
			expect(response.stopReason).toBe("error");
			expect(response.errorMessage).toContain("configuration_update");
		} else {
			expect(inputItems(next).some(item => item.type === "configuration_update")).toBe(false);
			expect(response.stopReason).toBe("stop");
		}
	});
});
