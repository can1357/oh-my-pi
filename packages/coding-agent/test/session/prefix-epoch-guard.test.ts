import { afterEach, describe, expect, test, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { logger } from "@oh-my-pi/pi-utils";
import { PrefixEpochGuard } from "../../src/session/prefix-epoch-guard";
import { cfgTextVerbosity } from "../../src/session/settings";
import { useSessionHarness } from "../helpers/agent-session-9";
import { compact, type CompactionPreparation } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";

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
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, input, store: true, max_output_tokens: 4096 },
			role: "main",
		});
		expect(Object.isFrozen(input)).toBe(false);

		guard.observe({
			api: "openai-responses",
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

	test("guards top-level OpenAI reasoning when reasoningStable is enabled", () => {
		const drifts = spyDrifts();
		const guard = new PrefixEpochGuard();

		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, reasoning: { effort: "low", summary: "auto" } },
			role: "main",
			reasoningStable: true,
		});
		// Same pinned top-level reasoning with growing input (e.g. configuration_update appended) is clean.
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: {
				...baseBody,
				reasoning: { effort: "low", summary: "auto" },
				input: [
					{ role: "user", content: "turn 1" },
					{ type: "configuration_update", reasoning: { effort: "high" } },
					{ role: "user", content: "turn 2" },
				],
			},
			role: "main",
			reasoningStable: true,
		});
		expect(drifts()).toHaveLength(0);

		// Mutating top-level reasoning mid-epoch when configuration_update should have pinned it is caught.
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, reasoning: { effort: "high", summary: "auto" } },
			role: "main",
			reasoningStable: true,
		});
		expect(drifts()).toEqual([{ modelKey: "openai:gpt-6-luna", epoch: 1, role: "main", changedKeys: ["reasoning"] }]);
	});

	test("allows sanctioned per-request tool subsets and defers committing tools on a forced-tool turn 1", () => {
		const drifts = spyDrifts();
		const guard = new PrefixEpochGuard();

		// Turn 1 forces a single tool on a host without named tool_choice.
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, tool_choice: "required", tools: [baseBody.tools[0]] },
			role: "main",
		});
		// Turn 2 sends the full tool roster: commits cleanly without spurious drift.
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: baseBody,
			role: "main",
		});
		// `/btw` fork with `tools: false` sends empty tools and `tool_choice: "none"`.
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, tools: [], tool_choice: "none" },
			role: "fork",
		});
		expect(drifts()).toHaveLength(0);

		// Turn 3 mutates the full tool roster without an epoch bump: caught.
		guard.observe({
			api: "openai-responses",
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

		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: baseBody,
			role: "main",
		});
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, instructions: "mutated prompt" },
			role: "main",
		});
		// Subsequent turn carrying the already-reported mutated root does not spam duplicate drifts.
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, instructions: "mutated prompt", input: [{ role: "user", content: "turn 3" }] },
			role: "main",
		});
		// A sanctioned epoch transition commits a new root cleanly.
		guard.observe({
			api: "openai-responses",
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
		guard.observe({
			api: "openai-codex-responses",
			modelKey: "openai-codex:gpt-6-luna",
			epoch: 1,
			body: body1,
			role: "main",
		});
		guard.observe({
			api: "openai-codex-responses",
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
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, instructions: "unrelated fork" },
			role: "fork",
		});
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: baseBody,
			role: "main",
		});
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { ...baseBody, store: false, input: [...baseBody.input, { type: "compaction_trigger" }] },
			role: "fork",
		});
		guard.observe({
			api: "openai-responses",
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

	test("guards anthropic-messages roots: allows transient fields, forced-tool deferral, and /btw omitted tools; catches system/tools/thinking drift", () => {
		const drifts = spyDrifts();
		const guard = new PrefixEpochGuard();
		const messages = [{ role: "user", content: "turn 1" }];
		const fullTools = [
			{ name: "read", input_schema: { type: "object" } },
			{ name: "bash", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } },
		];
		const billing = (turn: string) => ({
			type: "text",
			text: `x-anthropic-billing-header: cc_version=2.1.0; cc_entrypoint=cli; cch=${turn};`,
		});
		const baseAnthropic = {
			model: "claude-sonnet-4-6",
			system: [billing("00001"), { type: "text", text: "sys v1", cache_control: { type: "ephemeral" } }],
			tools: fullTools,
			thinking: { type: "adaptive" },
			tool_choice: { type: "auto" },
			max_tokens: 8192,
			metadata: { user_id: "u1" },
			output_config: { effort: "high", task_budget: { total: 50000, remaining: 49000 } },
			messages,
			stream: true,
		};

		// Turn 1 forced-tool turn suppresses thinking and narrows tools: defers baseline commit cleanly.
		guard.observe({
			api: "anthropic-messages",
			modelKey: "anthropic:claude-sonnet-4-6",
			epoch: 1,
			body: {
				...baseAnthropic,
				tools: [fullTools[1]],
				thinking: undefined,
				tool_choice: { type: "tool", name: "bash" },
			},
			role: "main",
		});
		expect(Object.isFrozen(messages)).toBe(false);

		// Turn 2 unforced main turn commits full tools and thinking; varying transient fields produce zero drift.
		guard.observe({
			api: "anthropic-messages",
			modelKey: "anthropic:claude-sonnet-4-6",
			epoch: 1,
			body: baseAnthropic,
			role: "main",
		});
		guard.observe({
			api: "anthropic-messages",
			modelKey: "anthropic:claude-sonnet-4-6",
			epoch: 1,
			body: {
				...baseAnthropic,
				system: [billing("00002"), { type: "text", text: "sys v1", cache_control: { type: "ephemeral" } }],
				max_tokens: 16384,
				metadata: { user_id: "u2" },
				output_config: { effort: "medium", task_budget: { total: 50000, remaining: 42000 } },
				context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
				compaction: { type: "summarize" },
				anthropic_beta: ["compact-2026-01-12"],
				messages: [...messages, { role: "assistant", content: "ok" }],
			},
			role: "main",
		});
		// `/btw` fork omits `tools` entirely on Anthropic: exempt on tools, still checked on system/thinking.
		guard.observe({
			api: "anthropic-messages",
			modelKey: "anthropic:claude-sonnet-4-6",
			epoch: 1,
			body: {
				model: baseAnthropic.model,
				system: baseAnthropic.system,
				thinking: baseAnthropic.thinking,
				messages,
				stream: true,
			},
			role: "fork",
		});
		// Mid-epoch forced-tool turn suppresses thinking and narrows tools without clobbering baseline.
		guard.observe({
			api: "anthropic-messages",
			modelKey: "anthropic:claude-sonnet-4-6",
			epoch: 1,
			body: {
				...baseAnthropic,
				tools: [fullTools[0]],
				thinking: undefined,
				tool_choice: { type: "any" },
			},
			role: "main",
		});
		expect(drifts()).toHaveLength(0);

		// Unsanctioned mid-epoch drift on tools with `{ type: "auto" }` (must NOT be treated as forced tool_choice!).
		guard.observe({
			api: "anthropic-messages",
			modelKey: "anthropic:claude-sonnet-4-6",
			epoch: 1,
			body: { ...baseAnthropic, tools: [fullTools[0]], tool_choice: { type: "auto" } },
			role: "main",
		});
		// Unsanctioned mid-epoch drift on system and thinking.
		guard.observe({
			api: "anthropic-messages",
			modelKey: "anthropic:claude-sonnet-4-6",
			epoch: 1,
			body: {
				...baseAnthropic,
				tools: [fullTools[0]],
				system: [{ type: "text", text: "sys mutated", cache_control: { type: "ephemeral" } }],
				thinking: { type: "disabled" },
			},
			role: "main",
		});
		// Sanctioned epoch bump commits a fresh Anthropic root cleanly.
		guard.observe({
			api: "anthropic-messages",
			modelKey: "anthropic:claude-sonnet-4-6",
			epoch: 2,
			body: {
				...baseAnthropic,
				system: [{ type: "text", text: "sys epoch 2", cache_control: { type: "ephemeral" } }],
			},
			role: "main",
		});
		expect(drifts()).toEqual([
			{ modelKey: "anthropic:claude-sonnet-4-6", epoch: 1, role: "main", changedKeys: ["tools"] },
			{ modelKey: "anthropic:claude-sonnet-4-6", epoch: 1, role: "main", changedKeys: ["system", "thinking"] },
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

	test("end-to-end AgentSession epoch lifecycle: main -> compact -> forceHeadFold -> main -> compact inherits each epoch root", async () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { session, model: baseModel } = createResponsesSession();
		cfgTextVerbosity.set(session.settings, "low");
		const captured: Array<Record<string, unknown>> = [];
		const sseBody = (events: Array<{ type: string }>) =>
			events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
		const fetchImpl: ai.FetchImpl = async (_url, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			captured.push(body);
			const lastInput = Array.isArray(body.input) ? body.input.at(-1) : undefined;
			const isCompact =
				lastInput !== null &&
				typeof lastInput === "object" &&
				"type" in lastInput &&
				lastInput.type === "compaction_trigger";
			const events = isCompact
				? [
						{
							type: "response.output_item.done",
							output_index: 0,
							item: { type: "compaction", encrypted_content: `enc-${captured.length}` },
						},
						{
							type: "response.completed",
							response: {
								id: `resp_c_${captured.length}`,
								status: "completed",
								output: [{ type: "compaction", encrypted_content: `enc-${captured.length}` }],
							},
						},
					]
				: [
						{
							type: "response.output_item.done",
							output_index: 0,
							item: {
								type: "message",
								id: `msg_${captured.length}`,
								role: "assistant",
								status: "completed",
								content: [{ type: "output_text", text: "ok", annotations: [] }],
							},
						},
						{
							type: "response.completed",
							response: { id: `resp_${captured.length}`, status: "completed", output: [] },
						},
					];
			return new Response(sseBody(events), { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const model: ai.Model<"openai-responses"> = {
			...baseModel,
			preferWebsockets: false,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
			compat: { ...baseModel.compat, officialEndpoint: true },
		};
		const messages: ai.Message[] = [{ role: "user", content: "hello", timestamp: 1 }];
		const makePrep = (): CompactionPreparation => ({
			messagesToSummarize: messages,
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 1000,
			firstKeptEntryId: "1",
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		});

		// Epoch 1: main turn pins verbosity=low and commits liveRoot.
		const req1 = session.prepareConversationRequest(
			model,
			{ systemPrompt: ["epoch-1 prompt"], messages },
			{
				apiKey: "test-key",
				fetch: fetchImpl,
				sessionId: session.sessionId,
				providerSessionState: session.providerSessionState,
			},
		);
		const r1 = await ai.streamSimple(model, req1.context, req1.options).result();
		expect(r1.stopReason).toBe("stop");

		// Mid-epoch setting toggle holds verbosity=low; V2 compaction inherits Epoch 1 root.
		cfgTextVerbosity.set(session.settings, "high");
		await compact(makePrep(), model, "test-key", undefined, undefined, {
			fetch: fetchImpl,
			sessionId: session.sessionId,
			promptCacheKey: session.getPromptCacheKeyForModel(model),
			providerSessionState: session.providerSessionState,
			preferWebsockets: false,
			textVerbosity: session.conversationTextVerbosity(model),
			remoteSystemPrompt: ["cold mismatch"],
		});
		const c1 = captured.at(-1)!;
		expect(c1.instructions).toBe("epoch-1 prompt");
		expect(c1.text).toMatchObject({ verbosity: "low" });

		// Sanctioned fold advances epoch -> main turn commits Epoch 2 root (verbosity=high).
		await session.forceHeadFold();
		const req2 = session.prepareConversationRequest(
			model,
			{ systemPrompt: ["epoch-2 prompt"], messages },
			{
				apiKey: "test-key",
				fetch: fetchImpl,
				sessionId: session.sessionId,
				providerSessionState: session.providerSessionState,
			},
		);
		const r2 = await ai.streamSimple(model, req2.context, req2.options).result();
		expect(r2.stopReason).toBe("stop");

		await compact(makePrep(), model, "test-key", undefined, undefined, {
			fetch: fetchImpl,
			sessionId: session.sessionId,
			promptCacheKey: session.getPromptCacheKeyForModel(model),
			providerSessionState: session.providerSessionState,
			preferWebsockets: false,
			textVerbosity: session.conversationTextVerbosity(model),
			remoteSystemPrompt: ["cold mismatch"],
		});
		const c2 = captured.at(-1)!;
		expect(c2.instructions).toBe("epoch-2 prompt");
		expect(c2.text).toMatchObject({ verbosity: "high" });

		const driftWarnings = warnSpy.mock.calls.filter(c =>
			String(c[0]).includes("Unsanctioned wire prefix root mutation"),
		);
		expect(driftWarnings).toHaveLength(0);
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
			api: "openai-responses",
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
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { model: "gpt-6-luna", instructions: "sys", tools: fullTools },
			role: "fork",
		});
		expect(warnSpy).not.toHaveBeenCalled();

		// 2. Unforced turn adopts fullTools; a later forced-tool turn drifting on instructions keeps fullTools in baseline.
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { model: "gpt-6-luna", instructions: "sys", tools: fullTools },
			role: "main",
		});
		guard.observe({
			api: "openai-responses",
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
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 1,
			body: { model: "gpt-6-luna", instructions: "mutated", tools: fullTools },
			role: "main",
		});
		expect(warnSpy).toHaveBeenCalledTimes(1);

		// 3. Genuinely tool-less unforced turn 1 followed by a tooled turn 2 warns on `tools`.
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 2,
			body: { model: "gpt-6-luna", instructions: "sys" },
			role: "main",
		});
		guard.observe({
			api: "openai-responses",
			modelKey: "openai:gpt-6-luna",
			epoch: 2,
			body: { model: "gpt-6-luna", instructions: "sys", tools: fullTools },
			role: "main",
		});
		expect(warnSpy).toHaveBeenCalledTimes(2);
		expect(warnSpy.mock.calls[1]?.[1]).toMatchObject({ changedKeys: ["tools"] });
	});

	test("prepareConversationRequest wires PrefixEpochGuard for anthropic-messages models", async () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const model = buildModel({
			id: "claude-sonnet-4-6",
			name: "Claude Sonnet 4.6",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});
		const { session } = h.create({
			model,
			systemPrompt: ["base system prompt"],
			settings: { "compaction.enabled": false, "todo.enabled": false },
		});
		const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 1 }] };
		const system = [{ type: "text", text: "sys v1", cache_control: { type: "ephemeral" } }];
		const tools = [{ name: "read", input_schema: { type: "object" } }];

		const main = session.prepareConversationRequest(model, context, { sessionId: session.sessionId });
		expect(main.options.cursorRole).toBe("main");
		expect(main.options.onPayload).toBeDefined();

		await main.options.onPayload?.(
			{
				model: model.id,
				system,
				tools,
				thinking: { type: "adaptive" },
				tool_choice: { type: "auto" },
				max_tokens: 8192,
				messages: [{ role: "user", content: "turn 1" }],
				stream: true,
			},
			model,
		);
		// Fork (/btw) omitting tools does not warn or overwrite main root.
		const fork = session.prepareConversationRequest(model, context, {
			sessionId: `${session.sessionId}:btw`,
			parentSessionId: session.sessionId,
		});
		expect(fork.options.cursorRole).toBe("fork");
		await fork.options.onPayload?.(
			{
				model: model.id,
				system,
				thinking: { type: "adaptive" },
				max_tokens: 4096,
				messages: [{ role: "user", content: "btw" }],
				stream: true,
			},
			model,
		);
		expect(warnSpy).not.toHaveBeenCalled();

		// Unsanctioned mid-epoch system mutation warns once.
		await main.options.onPayload?.(
			{
				model: model.id,
				system: [{ type: "text", text: "sys drifted", cache_control: { type: "ephemeral" } }],
				tools,
				thinking: { type: "adaptive" },
				tool_choice: { type: "auto" },
				max_tokens: 8192,
				messages: [{ role: "user", content: "turn 2" }],
				stream: true,
			},
			model,
		);
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({
			role: "main",
			changedKeys: ["system"],
		});

		// Sanctioned epoch bump accepts a new system prompt with zero warning.
		session.noteProviderLatch({ provider: model.provider, modelId: model.id, api: model.api, name: "test-fold" });
		await main.options.onPayload?.(
			{
				model: model.id,
				system: [{ type: "text", text: "sys epoch 2", cache_control: { type: "ephemeral" } }],
				tools,
				thinking: { type: "adaptive" },
				tool_choice: { type: "auto" },
				max_tokens: 8192,
				messages: [{ role: "user", content: "turn 3" }],
				stream: true,
			},
			model,
		);
		expect(warnSpy).toHaveBeenCalledTimes(1);
	});
});
