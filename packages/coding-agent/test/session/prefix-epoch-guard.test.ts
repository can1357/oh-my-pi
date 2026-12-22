import { afterEach, describe, expect, test, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { logger } from "@oh-my-pi/pi-utils";
import { PrefixEpochGuard } from "../../src/session/prefix-epoch-guard";
import { cfgTextVerbosity } from "../../src/session/settings";
import { useSessionHarness } from "../helpers/agent-session-9";

describe("PrefixEpochGuard", () => {
	const baseBody = {
		model: "gpt-6-luna",
		instructions: "base system prompt",
		prompt_cache_key: "sess-1",
		tools: [
			{ type: "function", name: "read", parameters: {} },
			{ type: "function", name: "edit", parameters: {} },
		],
		input: [{ role: "user", content: "turn 1" }],
	};

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function spyDrifts() {
		const spy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		return () =>
			spy.mock.calls
				.filter(call => call[0] === "Unsanctioned wire prefix root mutation within active epoch")
				.map(call => call[1] as Record<string, unknown>);
	}

	test("allows subsequent main turns in the same epoch without mutating or freezing body.input", () => {
		const drifts = spyDrifts();
		const guard = new PrefixEpochGuard();
		const input = [{ role: "user", content: "turn 1" }];

		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, input, store: true, max_output_tokens: 4096 },
			role: "main",
		});
		expect(Object.isFrozen(input)).toBe(false);

		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: {
				...baseBody,
				store: false,
				previous_response_id: "resp_1",
				max_output_tokens: 8192,
				stream_options: { include_obfuscation: false },
				tool_choice: "none",
				access_programs: ["prog-a"],
				reasoning: { effort: "high" },
				input: [{ role: "user", content: "turn 2 delta" }],
			},
			role: "main",
		});
		expect(drifts()).toHaveLength(0);
	});

	test("allows sanctioned per-request tool subsets and defers committing tools on a forced-tool turn 1", () => {
		const drifts = spyDrifts();
		const guard = new PrefixEpochGuard();

		// Turn 1 forces a single tool on a host without named tool_choice.
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, tool_choice: "required", tools: [baseBody.tools[0]] },
			role: "main",
		});
		// Turn 2 sends the full tool roster: commits cleanly without spurious drift.
		guard.observe({ modelKey: "openai:gpt-6-luna", epoch: 1, body: baseBody, role: "main" });
		// `/btw` fork with `tools: false` sends empty tools and `tool_choice: "none"`.
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, tools: [], tool_choice: "none" },
			role: "fork",
		});
		expect(drifts()).toHaveLength(0);

		// Turn 3 mutates the full tool roster without an epoch bump: caught.
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, tools: [{ type: "function", name: "bash", parameters: {} }] },
			role: "main",
		});
		expect(drifts()).toEqual([{ modelKey: "openai:gpt-6-luna", epoch: 1, role: "main", changedKeys: ["tools"] }]);
	});

	test("reports unsanctioned main root mutation once by re-committing, and allows sanctioned epoch bumps", () => {
		const drifts = spyDrifts();
		const guard = new PrefixEpochGuard();

		guard.observe({ modelKey: "openai:gpt-6-luna", epoch: 1, body: baseBody, role: "main" });
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, instructions: "mutated prompt" },
			role: "main",
		});
		// Subsequent turn carrying the already-reported mutated root does not spam duplicate drifts.
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, instructions: "mutated prompt", input: [{ role: "user", content: "turn 3" }] },
			role: "main",
		});
		// A sanctioned epoch transition commits a new root cleanly.
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 2,
			body: { ...baseBody, instructions: "new epoch prompt" },
			role: "main",
		});
		expect(drifts()).toEqual([
			{ modelKey: "openai:gpt-6-luna", epoch: 1, role: "main", changedKeys: ["instructions"] },
		]);
	});

	test("fold-model toolsOnly carry (additional_tools growth within same epoch) does not trigger drift", () => {
		const drifts = spyDrifts();
		const guard = new PrefixEpochGuard();
		const body1 = {
			model: "gpt-6-luna",
			instructions: "system",
			tools: [{ type: "function", name: "read" }],
			additional_tools: [],
			input: [{ role: "user", content: "hi" }],
		};
		guard.observe({ modelKey: "openai-codex:gpt-6-luna", epoch: 1, body: body1, role: "main" });
		guard.observe({
			modelKey: "openai-codex:gpt-6-luna",
			epoch: 1,
			body: { ...body1, additional_tools: [{ type: "function", name: "grep" }] },
			role: "main",
		});
		expect(drifts()).toEqual([]);
	});

	test("fork cursor never commits the main root and catches fork-vs-main root divergence", () => {
		const drifts = spyDrifts();
		const guard = new PrefixEpochGuard();

		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, instructions: "unrelated fork" },
			role: "fork",
		});
		guard.observe({ modelKey: "openai:gpt-6-luna", epoch: 1, body: baseBody, role: "main" });
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, store: false, input: [...baseBody.input, { type: "compaction_trigger" }] },
			role: "fork",
		});
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: {
				model: baseBody.model,
				prompt_cache_key: baseBody.prompt_cache_key,
				tools: baseBody.tools,
				input: [{ role: "developer", content: baseBody.instructions }, ...baseBody.input],
			},
			role: "fork",
		});
		expect(drifts()).toEqual([
			{ modelKey: "openai:gpt-6-luna", epoch: 1, role: "fork", changedKeys: ["instructions"] },
		]);
	});
});

describe("AgentSession.prepareConversationRequest PrefixEpochGuard wiring", () => {
	const h = useSessionHarness({ openai: "test-key" });

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function createResponsesSession() {
		const model = buildModel({
			id: "gpt-6-luna",
			name: "gpt-6-luna",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://responses.example/v1",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		});
		const created = h.create({
			model,
			systemPrompt: ["base system prompt"],
			settings: { "compaction.enabled": false, "todo.enabled": false },
		});
		return { ...created, model };
	}

	test("observes main and fork wire payloads against sentFormEpochFor without freezing input or breaking upstream onPayload", async () => {
		const { session, model } = createResponsesSession();
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const driftCalls = () =>
			warnSpy.mock.calls.filter(call => call[0] === "Unsanctioned wire prefix root mutation within active epoch");

		const mainInput = [{ role: "user", content: "turn 1" }];
		const basePayload = {
			model: model.id,
			instructions: "base system prompt",
			prompt_cache_key: session.getPromptCacheKeyForModel(model),
			tools: [{ type: "function", name: "read", parameters: {} }],
			input: mainInput,
		};

		const replacementPayload = { ...basePayload, store: false };
		const turn1 = session.prepareConversationRequest(
			model,
			{ messages: [] },
			{
				sessionId: session.sessionId,
				onPayload: () => replacementPayload,
			},
		);
		expect(await turn1.options.onPayload?.(basePayload, model)).toBe(replacementPayload);
		expect(Object.isFrozen(mainInput)).toBe(false);
		expect(driftCalls()).toHaveLength(0);

		const turn2 = session.prepareConversationRequest(model, { messages: [] }, { sessionId: session.sessionId });
		expect(
			await turn2.options.onPayload?.({ ...basePayload, input: [{ role: "user", content: "turn 2" }] }, model),
		).toBeUndefined();
		expect(driftCalls()).toHaveLength(0);

		const btwFork = session.prepareConversationRequest(
			model,
			{ messages: [] },
			{ sessionId: `${session.sessionId}:btw`, parentSessionId: session.sessionId },
		);
		await btwFork.options.onPayload?.({ ...basePayload, tools: [], tool_choice: "none" }, model);
		expect(driftCalls()).toHaveLength(0);

		const badFork = session.prepareConversationRequest(
			model,
			{ messages: [] },
			{ sessionId: `${session.sessionId}:fork-bad`, parentSessionId: session.sessionId },
		);
		await badFork.options.onPayload?.(
			{
				model: model.id,
				prompt_cache_key: basePayload.prompt_cache_key,
				tools: basePayload.tools,
				input: [{ role: "developer", content: "base system prompt" }, ...mainInput],
			},
			model,
		);
		expect(driftCalls()).toHaveLength(1);
		expect(driftCalls()[0]?.[1]).toMatchObject({ role: "fork", changedKeys: ["instructions"] });

		const turn3 = session.prepareConversationRequest(model, { messages: [] }, { sessionId: session.sessionId });
		await turn3.options.onPayload?.(basePayload, model);
		expect(driftCalls()).toHaveLength(1);

		const turn4 = session.prepareConversationRequest(model, { messages: [] }, { sessionId: session.sessionId });
		await turn4.options.onPayload?.({ ...basePayload, instructions: "mutated mid-epoch" }, model);
		expect(driftCalls()).toHaveLength(2);
		expect(driftCalls()[1]?.[1]).toMatchObject({ role: "main", changedKeys: ["instructions"] });
		await turn4.options.onPayload?.({ ...basePayload, instructions: "mutated mid-epoch" }, model);
		expect(driftCalls()).toHaveLength(2);

		session.noteProviderLatch({
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			name: "additional-tools",
		});
		const turn5 = session.prepareConversationRequest(model, { messages: [] }, { sessionId: session.sessionId });
		await turn5.options.onPayload?.({ ...basePayload, instructions: "sanctioned new epoch prompt" }, model);
		expect(driftCalls()).toHaveLength(2);

		// Changing textVerbosity mid-epoch holds the pinned verbosity until a sanctioned epoch move.
		const beforeVerbosity = turn5.options.textVerbosity;
		expect(beforeVerbosity).toBe("low");
		cfgTextVerbosity.set(session.settings, "high");
		const turn6SameEpoch = session.prepareConversationRequest(
			model,
			{ messages: [] },
			{ sessionId: session.sessionId },
		);
		expect(turn6SameEpoch.options.textVerbosity).toBe("low");

		session.noteProviderLatch({
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			name: "verbosity-fold",
		});
		const turn7NewEpoch = session.prepareConversationRequest(
			model,
			{ messages: [] },
			{ sessionId: session.sessionId },
		);
		expect(turn7NewEpoch.options.textVerbosity).toBe("high");
	});

	test("handles forced-tool turn 1 with early fork, tool-less to tooled drift, and forced-tool drift without clobbering baseline tools", () => {
		const guard = new PrefixEpochGuard();
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const fullTools = [
			{ type: "function", name: "read", parameters: {} },
			{ type: "function", name: "bash", parameters: {} },
		];

		// 1. Forced-tool turn 1 followed by a full-roster fork before any unforced turn: no false warning.
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: {
				model: "gpt-6-luna",
				instructions: "sys",
				tools: [fullTools[1]],
				tool_choice: { type: "function", name: "bash" },
			},
			role: "main",
		});
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { model: "gpt-6-luna", instructions: "sys", tools: fullTools },
			role: "fork",
		});
		expect(warnSpy).not.toHaveBeenCalled();

		// 2. Unforced turn adopts fullTools; a later forced-tool turn drifting on instructions keeps fullTools in baseline.
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { model: "gpt-6-luna", instructions: "sys", tools: fullTools },
			role: "main",
		});
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: {
				model: "gpt-6-luna",
				instructions: "mutated",
				tools: [fullTools[1]],
				tool_choice: { type: "function", name: "bash" },
			},
			role: "main",
		});
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({ changedKeys: ["instructions"] });
		// Next normal turn with fullTools and "mutated" produces zero extra warning.
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { model: "gpt-6-luna", instructions: "mutated", tools: fullTools },
			role: "main",
		});
		expect(warnSpy).toHaveBeenCalledTimes(1);

		// 3. Genuinely tool-less unforced turn 1 followed by a tooled turn 2 warns on `tools`.
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 2,
			body: { model: "gpt-6-luna", instructions: "sys" },
			role: "main",
		});
		guard.observe({
			modelKey: "openai:gpt-6-luna",
			epoch: 2,
			body: { model: "gpt-6-luna", instructions: "sys", tools: fullTools },
			role: "main",
		});
		expect(warnSpy).toHaveBeenCalledTimes(2);
		expect(warnSpy.mock.calls[1]?.[1]).toMatchObject({ changedKeys: ["tools"] });
	});
});
