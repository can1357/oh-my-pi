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

	it("remaps only the rejected mid-chat update and scopes cached remaps per effort", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const bodies: RequestBody[] = [];
		const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as RequestBody;
			bodies.push(body);
			const items = inputItems(body);
			const updateIndex = items.findIndex(
				item =>
					item.type === "configuration_update" &&
					(item.reasoning as { effort?: string } | undefined)?.effort === "high",
			);
			if (updateIndex !== -1 || requestEffort(body) === "high") {
				return Response.json(
					{
						error: {
							type: "invalid_request_error",
							code: "unsupported_value",
							param: updateIndex !== -1 ? `input[${updateIndex}].reasoning.effort` : "reasoning.effort",
							message:
								"Unsupported value: 'high' is not supported with this model. Supported values are: 'low', 'medium'.",
						},
					},
					{ status: 400 },
				);
			}
			return sse(`resp_${bodies.length}`);
		}) as typeof globalThis.fetch;

		const run = (sessionId: string, messages: Context["messages"], reasoning: "low" | "medium" | "high") =>
			streamOpenAIResponses(
				model,
				{ systemPrompt: ["stable system"], messages },
				{ apiKey: "test-key", fetch, providerSessionState, sessionId, reasoning },
			).result();

		const u1 = { role: "user" as const, content: "turn 1", timestamp: 1 };
		const a1 = await run("chat-1", [u1], "low");
		expect(a1.stopReason).toBe("stop");
		expect(requestEffort(bodies[0])).toBe("low");

		const u2 = { role: "user" as const, content: "turn 2", timestamp: 2 };
		const a2 = await run("chat-1", [u1, a1, u2], "high");
		expect(a2.stopReason).toBe("stop");
		expect(bodies).toHaveLength(3);
		expect(requestEffort(bodies[1])).toBe("low");
		expectUpdate(bodies[1], "high");
		expect(requestEffort(bodies[2])).toBe("low");
		expectUpdate(bodies[2], "medium");

		const lowChat = await run("chat-2", [u1], "low");
		expect(lowChat.stopReason).toBe("stop");
		expect(requestEffort(bodies[3])).toBe("low");

		const highChat = await run("chat-3", [u1], "high");
		expect(highChat.stopReason).toBe("stop");
		expect(bodies).toHaveLength(5);
		expect(requestEffort(bodies[4])).toBe("medium");
	});

	it("scopes remembered effort remaps to the resolved Copilot endpoint", async () => {
		const copilotModel = buildModel({
			...model,
			provider: "github-copilot",
			baseUrl: "https://api.githubcopilot.com",
		} as ModelSpec<"openai-responses">);
		const providerSessionState = new Map<string, ProviderSessionState>();
		const calls: Array<{ host: string; effort: string | undefined }> = [];
		const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const host = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).host;
			const body = JSON.parse(String(init?.body ?? "{}")) as RequestBody;
			const effort = requestEffort(body);
			calls.push({ host, effort });
			if (host === "api.business.githubcopilot.com" && effort === "high") {
				return Response.json(
					{
						error: {
							type: "invalid_request_error",
							code: "unsupported_value",
							param: "reasoning.effort",
							message:
								"Unsupported value: 'high' is not supported with this model. Supported values are: 'low', 'medium'.",
						},
					},
					{ status: 400 },
				);
			}
			return sse(`resp_${calls.length}`);
		}) as typeof globalThis.fetch;

		const businessKey = JSON.stringify({
			token: "test-token",
			apiEndpoint: "https://api.business.githubcopilot.com",
		});
		const u1 = { role: "user" as const, content: "turn 1", timestamp: 1 };
		const run = (sessionId: string, apiKey: string) =>
			streamOpenAIResponses(
				copilotModel,
				{ systemPrompt: ["stable system"], messages: [u1] },
				{ apiKey, fetch, providerSessionState, sessionId, reasoning: "high" },
			).result();

		expect((await run("copilot-business-1", businessKey)).stopReason).toBe("stop");
		expect((await run("copilot-business-2", businessKey)).stopReason).toBe("stop");
		expect((await run("copilot-default-1", "test-token")).stopReason).toBe("stop");
		expect(calls).toEqual([
			{ host: "api.business.githubcopilot.com", effort: "high" },
			{ host: "api.business.githubcopilot.com", effort: "medium" },
			{ host: "api.business.githubcopilot.com", effort: "medium" },
			{ host: "api.githubcopilot.com", effort: "high" },
		]);
	});

	it.each([
		["after a Turn 1 retry failed for another reason", true],
		["after the baseline was accepted on Turn 1 and rejected on Turn 2", false],
	] as const)(
		"remaps the rejected pinned baseline while keeping a valid configuration_update %s",
		async (_label, failRetryWith403) => {
			const providerSessionState = new Map<string, ProviderSessionState>();
			const bodies: RequestBody[] = [];
			const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as RequestBody;
				bodies.push(body);
				const attempt = bodies.length;
				if (failRetryWith403 && attempt === 2) {
					return Response.json({ error: { message: "forbidden", type: "permission_error" } }, { status: 403 });
				}
				if (requestEffort(body) === "high" && (!failRetryWith403 ? attempt > 1 : true)) {
					return Response.json(
						{
							error: {
								type: "invalid_request_error",
								code: "unsupported_value",
								param: "reasoning.effort",
								message:
									"Unsupported value: 'high' is not supported with this model. Supported values are: 'low', 'medium'.",
							},
						},
						{ status: 400 },
					);
				}
				return sse(`resp_${attempt}`);
			}) as typeof globalThis.fetch;

			const run = (sessionId: string, messages: Context["messages"], reasoning: "low" | "high") =>
				streamOpenAIResponses(
					model,
					{ systemPrompt: ["stable system"], messages },
					{ apiKey: "test-key", fetch, providerSessionState, sessionId, reasoning },
				).result();

			const u1 = { role: "user" as const, content: "turn 1", timestamp: 1 };
			const a1 = await run("astra-baseline-rejected", [u1], "high");
			expect(a1.stopReason).toBe(failRetryWith403 ? "error" : "stop");

			const u2 = { role: "user" as const, content: "turn 2", timestamp: 2 };
			const history = failRetryWith403 ? [u1, u2] : [u1, a1, u2];
			const a2 = await run("astra-baseline-rejected", history, "low");
			expect(a2.stopReason).toBe("stop");

			const turn2Bodies = bodies.slice(failRetryWith403 ? 2 : 1);
			expect(turn2Bodies).toHaveLength(2);
			expect(requestEffort(turn2Bodies[0])).toBe("high");
			expectUpdate(turn2Bodies[0]!, "low");
			expect(requestEffort(turn2Bodies[1])).toBe("medium");
			expectUpdate(turn2Bodies[1]!, "low");
		},
	);

	it("targets the update named by param when the error omits the rejected value", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const bodies: RequestBody[] = [];
		const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as RequestBody;
			bodies.push(body);
			if (bodies.length === 3) {
				const highIndex = inputItems(body).findIndex(
					item =>
						item.type === "configuration_update" &&
						(item.reasoning as { effort?: string } | undefined)?.effort === "high",
				);
				expect(highIndex).toBeGreaterThanOrEqual(0);
				return Response.json(
					{
						error: {
							type: "invalid_request_error",
							param: `input[${highIndex}].reasoning.effort`,
							message: 'Invalid option: expected one of "low"|"medium"',
						},
					},
					{ status: 400 },
				);
			}
			return sse(`resp_${bodies.length}`);
		}) as typeof globalThis.fetch;

		const run = (messages: Context["messages"], reasoning: "low" | "high") =>
			streamOpenAIResponses(
				model,
				{ systemPrompt: ["stable system"], messages },
				{
					apiKey: "test-key",
					fetch,
					providerSessionState,
					sessionId: "astra-param-index",
					reasoning,
					statefulResponses: false,
				},
			).result();

		const u1 = { role: "user" as const, content: "turn 1", timestamp: 1 };
		const a1 = await run([u1], "low");
		const u2 = { role: "user" as const, content: "turn 2", timestamp: 2 };
		const a2 = await run([u1, a1, u2], "high");
		const u3 = { role: "user" as const, content: "turn 3", timestamp: 3 };
		const a3 = await run([u1, a1, u2, a2, u3], "low");

		expect(a3.stopReason).toBe("stop");
		expect(bodies).toHaveLength(4);
		expect(requestEffort(bodies[3])).toBe("low");
		expect(
			inputItems(bodies[3])
				.filter(item => item.type === "configuration_update")
				.map(item => (item.reasoning as { effort?: string }).effort),
		).toEqual(["medium", "low"]);
	});

	it("remembers the original effort across a multi-step fallback retry", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const bodies: RequestBody[] = [];
		const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as RequestBody;
			bodies.push(body);
			const effort = requestEffort(body);
			if (effort === "high" || effort === "medium") {
				const supported = effort === "high" ? "'low', 'medium'" : "'low'";
				return Response.json(
					{
						error: {
							type: "invalid_request_error",
							code: "unsupported_value",
							param: "reasoning.effort",
							message: `Unsupported value: '${effort}' is not supported with this model. Supported values are: ${supported}.`,
						},
					},
					{ status: 400 },
				);
			}
			return sse(`resp_${bodies.length}`);
		}) as typeof globalThis.fetch;

		const run = (messages: Context["messages"], reasoning: "low" | "medium" | "high") =>
			streamOpenAIResponses(
				model,
				{ systemPrompt: ["stable system"], messages },
				{ apiKey: "test-key", fetch, providerSessionState, sessionId: "astra-multi-step", reasoning },
			).result();

		const u1 = { role: "user" as const, content: "turn 1", timestamp: 1 };
		const a1 = await run([u1], "high");
		expect(a1.stopReason).toBe("stop");
		expect(bodies.map(requestEffort)).toEqual(["high", "medium", "low"]);

		const u2 = { role: "user" as const, content: "turn 2", timestamp: 2 };
		const a2 = await run([u1, a1, u2], "high");
		expect(a2.stopReason).toBe("stop");
		expect(bodies).toHaveLength(4);
		expect(requestEffort(bodies[3])).toBe("low");
		expect(inputItems(bodies[3]).some(item => item.type === "configuration_update")).toBe(false);

		const u3 = { role: "user" as const, content: "turn 3", timestamp: 3 };
		const a3 = await run([u1, a1, u2, a2, u3], "medium");
		expect(a3.stopReason).toBe("stop");
		expect(bodies).toHaveLength(5);
		expect(requestEffort(bodies[4])).toBe("low");
		expect(inputItems(bodies[4]).some(item => item.type === "configuration_update")).toBe(false);
	});

	const proxy = { provider: "astra-proxy", baseUrl: "https://proxy.example.com/v1" };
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
