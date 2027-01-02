import { afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { computeNonMessageTokens, estimateToolSchemaTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionStatsTracker } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function usage(input: number, output = 0, extra: Partial<Usage> = {}): Usage {
	return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: zeroCost, ...extra };
}

function reply(text: string, extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return { ...createAssistantMessage(text), model: sonnet().id, timestamp: 1, ...extra };
}

const resultBase = { role: "toolResult" as const, toolName: "read", isError: false, timestamp: 3 };

function toolResult(toolCallId: string, text: string, extra: Partial<ToolResultMessage> = {}): ToolResultMessage {
	return { ...resultBase, toolCallId, content: [{ type: "text", text }], ...extra };
}

function seeded(messages: Message[]): SessionManager {
	const manager = SessionManager.inMemory();
	for (const message of messages) manager.appendMessage(message);
	return manager;
}

function appendUsage(manager: SessionManager, input: number, cost = input, extra: Partial<Usage> = {}): void {
	const { api, provider, model, stopReason } = reply("");
	const spent = usage(input, 0, { cost: { ...zeroCost, total: cost }, ...extra });
	const context = { sessionId: manager.getSessionId(), parentId: manager.getLeafId() };
	manager.appendModelUsage(
		{ purpose: "auto-thinking", role: "smol", api, provider, model, stopReason, usage: spent },
		context,
	);
}

describe("AgentSession session stats", () => {
	afterEach(disposeTestSessions);

	it("includes non-transcript model usage without inflating message counts", () => {
		const sessionManager = SessionManager.inMemory();
		appendUsage(sessionManager, 11, 6, { output: 2, cacheRead: 3, totalTokens: 16, reasoningTokens: 1 });

		const stats = createTestSession({ sessionManager }).session.getSessionStats();

		expect(stats.tokens).toEqual({ input: 11, output: 2, reasoning: 1, cacheRead: 3, cacheWrite: 0, total: 16 });
		expect(stats).toMatchObject({ cost: 6, totalMessages: 0, assistantMessages: 0 });
	});

	it("keeps mixed peak and off-peak charges in session and footer totals after resume", async () => {
		const model = getBundledModel("deepseek", "deepseek-v4-flash")!;
		const target = { api: model.api, provider: model.provider, model: model.id };
		const cwd = harnessDir().path();
		const manager = SessionManager.create(cwd, cwd);
		manager.appendMessage({ role: "user", content: "First request", timestamp: 1 });
		for (const [timestamp, input, output] of [
			[Date.parse("2026-09-10T03:59:59Z"), 0.3, 1.2],
			[Date.parse("2026-09-10T04:00:00Z"), 0.15, 0.6],
		]) {
			const cost = { ...zeroCost, input, output, total: input + output };
			manager.appendMessage(reply("Recorded response", { ...target, timestamp, usage: usage(1e6, 1e6, { cost }) }));
		}
		const { session } = createTestSession({ model, sessionManager: manager });
		expect(session.getSessionStats().cost).toBeCloseTo(2.25, 8);
		// The production status line's cumulative usage aggregator.
		expect(manager.getUsageStatistics().cost).toBeCloseTo(2.25, 8);
		await manager.flush();
		await session.dispose();
		await manager.close();

		const options = { initialCwd: cwd, suppressBreadcrumb: true };
		const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, undefined, options);
		onDispose(() => resumed.close());
		expect(createTestSession({ model, sessionManager: resumed }).session.getSessionStats().cost).toBeCloseTo(2.25, 8);
		expect(resumed.getUsageStatistics()).toMatchObject({ input: 2e6, output: 2e6, cost: 2.25 });
	});

	it.each([
		["reset", (manager: SessionManager) => manager.appendResetBoundary()],
		[
			"compaction",
			(manager: SessionManager) => {
				manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
				const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
				manager.appendCompaction("summary", undefined, kept, 100);
			},
		],
	] as const)("excludes model usage outside the latest %s window", (_name, boundary) => {
		const sessionManager = SessionManager.inMemory();
		appendUsage(sessionManager, 100);
		boundary(sessionManager);
		appendUsage(sessionManager, 7);

		const { session } = createTestSession({ sessionManager });

		expect(session.getSessionStats()).toMatchObject({ tokens: { total: 7 }, cost: 7 });
	});

	it("preserves authoritative provider occupancy above the local transcript estimate", () => {
		const { session } = createTestSession({
			messages: [{ role: "user", content: "Hello", timestamp: 1 }, reply("ok", { usage: usage(120_000, 2) })],
		});
		const contextWindow = sonnet().contextWindow!;

		const directUsage = session.getContextUsage();

		expect(directUsage).toEqual({ tokens: 120_000, contextWindow, percent: (120_000 / contextWindow) * 100 });
		expect(session.getSessionStats().contextUsage).toEqual(directUsage);
	});

	it("does not deduct rewritten history from the provider's occupied context", () => {
		const model = sonnet();
		const message = reply("Answer", {
			usage: usage(400_000, 0, { contextTokens: 55_000, contextTokensSource: "server" }),
			contextSnapshot: { promptTokens: 55_000, nonMessageTokens: 10_000, historyRewriteTokensRemoved: 40_000 },
		});
		const sessionManager = seeded([message]);
		const { session, agent, modelRegistry } = createTestSession({ model, sessionManager });
		const tracker = new SessionStatsTracker({ session, agent, modelRegistry, sessionManager, model: () => model });
		expect(tracker.getServerManagedOccupancy(model)?.tokens).toBe(55_000);

		tracker.rebaseAfterCompaction();
		expect(tracker.getServerManagedOccupancy(model)).toBeUndefined();
	});

	it("charges only post-anchor messages and pending input above a server report", () => {
		const model = sonnet();
		const anchor = reply("Answer", { usage: usage(0, 0, { contextTokens: 50_000 }) });
		const tail: Message = { role: "user", content: "Remember the next task", timestamp: 2 };
		const pending: Message = { role: "user", content: "Start it now", timestamp: 3 };
		const sessionManager = seeded([anchor, tail]);
		const { session, agent, modelRegistry } = createTestSession({ model, sessionManager });
		const tracker = new SessionStatsTracker({ session, agent, modelRegistry, sessionManager, model: () => model });

		expect(tracker.getServerManagedOccupancy(model, [pending])?.tokens).toBe(
			50_000 + agent.tokenizer.countMessage(tail) + agent.tokenizer.countMessage(pending),
		);
	});

	it.each(["aborted", "error"] as const)("keeps the last server report across an %s turn", stopReason => {
		const model = sonnet();
		const anchor = reply("Answer", { usage: usage(0, 0, { contextTokens: 50_000 }) });
		const prompt: Message = { role: "user", content: "Keep going", timestamp: 2 };
		const cut = reply("Partial answer", { timestamp: 3, stopReason, usage: usage(0) });
		const sessionManager = seeded([anchor, prompt, cut]);
		const { session, agent, modelRegistry } = createTestSession({ model, sessionManager });
		const tracker = new SessionStatsTracker({ session, agent, modelRegistry, sessionManager, model: () => model });

		// The rebuilt context leaves the cut turn out, so only the prompt is new to the server.
		expect(tracker.getServerManagedOccupancy(model)?.tokens).toBe(50_000 + agent.tokenizer.countMessage(prompt));
	});

	it.each([
		"estimate",
		"billing only",
		"foreign model",
		"compaction demand",
		"compaction",
		"reset",
		"pending snapshot",
	] as const)("rejects %s as server occupancy rather than reusing older usage", mode => {
		const model = sonnet();
		const anchor = reply("Earlier server response", {
			usage: usage(50_000, 0, { contextTokens: 50_000 }),
		});
		const sessionManager = seeded(mode === "pending snapshot" ? [] : [anchor]);
		switch (mode) {
			case "estimate":
				sessionManager.appendMessage(
					reply("Estimated", {
						timestamp: 2,
						usage: usage(1_000, 0, { contextTokens: 1_000, contextTokensSource: "estimate" }),
					}),
				);
				break;
			case "billing only":
				sessionManager.appendMessage(reply("Billed", { timestamp: 2, usage: usage(1_000) }));
				break;
			case "foreign model":
				sessionManager.appendMessage({ ...anchor, model: "other-model", timestamp: 2 });
				break;
			case "compaction demand":
				sessionManager.appendMessage(
					reply("", { timestamp: 2, stopReason: "error", errorRequiresCompaction: true, usage: usage(0) }),
				);
				break;
			case "compaction":
				sessionManager.appendCompaction("Summary", undefined, sessionManager.getLeafId()!, 50_000);
				break;
			case "reset":
				sessionManager.appendResetBoundary();
				break;
		}
		const { session, agent, modelRegistry } = createTestSession({ model, sessionManager });
		const tracker = new SessionStatsTracker({ session, agent, modelRegistry, sessionManager, model: () => model });
		if (mode === "pending snapshot") {
			tracker.setPendingSnapshot({ promptTokens: 10_000, nonMessageTokens: 0, cutoffCount: 0 });
		}
		expect(tracker.getServerManagedOccupancy(model)).toBeUndefined();
	});

	it("treats legacy assistant messages without usage as zero-cost history", async () => {
		// Written before assistant messages carried usage (or provider/model).
		const legacy = { role: "assistant", content: [], timestamp: 2 } as unknown as AssistantMessage;
		const sessionManager = seeded([{ role: "user", content: "Q", timestamp: 1 }, legacy]);
		const { session, agent } = createTestSession({ sessionManager });

		const stats = session.getSessionStats();
		expect(stats.assistantMessages).toBe(1);
		expect(stats.tokens).toEqual({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
		expect(stats.cost).toBe(0);
		expect(session.lastPromptTokens()).toBe(0);
		expect(session.bridgeContextTokens()).toBe(0);

		// Lifecycle events still flow over the usage-less history.
		const lifecycleEvents: string[] = [];
		const agentEnd = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "turn_start" || event.type === "agent_end") lifecycleEvents.push(event.type);
			if (event.type === "agent_end") agentEnd.resolve();
		});
		agent.emitExternalEvent({ type: "turn_start" });
		agent.emitExternalEvent({ type: "agent_end", messages: [] });
		await agentEnd.promise;
		expect(lifecycleEvents).toEqual(["turn_start", "agent_end"]);
	});

	it.each([true, false])("reconstructs tool-loop context without provider prompt usage (persisted: %p)", persisted => {
		const outputOnly = usage(0, 29);
		const messages: Message[] = [
			{ role: "user", content: "Map the repository architecture.", timestamp: 1 },
			reply("", {
				content: [{ type: "toolCall", id: "read-1", name: "read", arguments: {} }],
				usage: outputOnly,
				stopReason: "toolUse",
				timestamp: 2,
			}),
			toolResult("read-1", "architecture findings\n".repeat(2_000)),
			reply("Done.", {
				usage: outputOnly,
				contextSnapshot: { promptTokens: 29, nonMessageTokens: 0 },
				timestamp: 4,
			}),
		];
		const sessionManager = persisted ? seeded(messages) : SessionManager.inMemory();

		const { session } = createTestSession({ sessionManager, messages });

		expect(session.getContextUsage()?.tokens).toBeGreaterThan(1_000);
	});

	it("aggregates provider credits and concrete routed models", () => {
		const routed = (upstreamModel: string, credits?: Usage["credits"]) =>
			reply("x", { upstreamModel, usage: usage(1, 1, { credits }) });
		const { session } = createTestSession({
			messages: [
				routed("claude-opus-4-6", { cost: 2.5, committedCost: 2, acuCost: 0.25 }),
				routed("claude-opus-4-6", { cost: 1.5, committedCost: 1, acuCost: 0.75 }),
				routed("swe-1-7-medium"),
			],
		});

		const stats = session.getSessionStats();

		expect(stats.credits).toEqual({ cost: 4, committedCost: 3, acuCost: 1 });
		expect(stats.routedModels).toEqual({ "claude-opus-4-6": 2, "swe-1-7-medium": 1 });
	});

	it("counts failed edits by the kind the engine recorded", () => {
		const results: Array<[toolName: string, isError: boolean, details?: object]> = [
			["edit", true, { diff: "", errorKind: "unseen_lines" }],
			["edit", true, { diff: "", errorKind: "stale_tag" }],
			["edit", true, { diff: "", errorKind: "unseen_lines" }],
			// Written before edits recorded a kind.
			["edit", true],
			["edit", false, { diff: "+1|x" }],
			["bash", true, { errorKind: "parse" }],
		];
		const { session } = createTestSession({
			messages: results.map(([toolName, isError, details], i) =>
				toolResult(`call-${i}`, "result", { toolName, isError, details, timestamp: i }),
			),
		});

		expect(session.getSessionStats().editRejections).toEqual({ unseen_lines: 2, stale_tag: 1 });
	});

	it("drops anchored tool schemas after switching to a model that defers them", () => {
		const inlineModel: Model = { ...sonnet(), toolSchemasInContext: true };
		const tool: AgentTool = {
			name: "mcp__catalog__search",
			label: "Search",
			description: "Search account records with detailed filters. ".repeat(2_000),
			parameters: type("object"),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
		const { session, agent, sessionManager } = createTestSession({ model: inlineModel, tools: [tool] });
		agent.intentTracing = true;
		agent.commitWireTools();
		const schemaTokens = estimateToolSchemaTokens(agent.normalizedTools(), agent.tokenizer);
		const promptTokens = schemaTokens + 1_000;
		const messages: Message[] = [
			{ role: "user", content: "Look up the account.", timestamp: 1 },
			reply("Found it.", {
				usage: usage(promptTokens),
				contextSnapshot: { promptTokens, nonMessageTokens: schemaTokens, toolSchemaTokens: schemaTokens },
				timestamp: 2,
			}),
		];
		for (const message of messages) sessionManager.appendMessage(message);
		agent.replaceMessages(messages);
		const inlineTokens = session.getContextUsage()?.tokens ?? 0;

		agent.setModel({ ...inlineModel, toolSchemasInContext: false });

		expect(inlineTokens).toBeGreaterThanOrEqual(promptTokens);
		expect(session.getContextUsage()?.tokens).toBe(inlineTokens - schemaTokens);
	});

	it("stops anchoring on usage billed under another tokenizer after a model switch", () => {
		const gpt = getBundledModel("openai", "gpt-5")!;
		const { session, agent, sessionManager, settings } = createTestSession({ model: gpt });
		const promptTokens = 500_000;
		const messages: Message[] = [
			{ role: "user", content: "Summarize the benchmark logs.", timestamp: 1 },
			reply("Done.", {
				api: gpt.api,
				provider: gpt.provider,
				model: gpt.id,
				usage: usage(promptTokens),
				timestamp: 2,
			}),
		];
		for (const message of messages) sessionManager.appendMessage(message);
		agent.replaceMessages(messages);

		// Same o200k encoding: the provider count still measures this history.
		agent.setModel(getBundledModel("openai", "gpt-5-mini")!);
		expect(session.getContextUsage()?.tokens).toBe(promptTokens);

		// Claude's encoding counts the same history in other units: the meter recounts it locally.
		agent.setModel(getBundledModel("anthropic", "claude-opus-5-5")!);
		const local =
			computeNonMessageTokens(session, agent.tokenizer, settings.revision) +
			agent.tokenizer.countMessages(agent.state.messages);
		expect(session.getContextUsage()?.tokens).toBe(local);
	});

	it("does not recount tool results a rebuilt Cursor turn's usage already holds (#20510)", () => {
		// Cursor ran the turn's tools server-side, so its reported context holds the results the host stored after it.
		const ids = Array.from({ length: 37 }, (_, i) => `t${i}`);
		const calls = ids.map(id => ({ type: "toolCall" as const, id, name: "bash", arguments: {} }));
		const sessionManager = seeded([
			{ role: "user", content: "go", timestamp: 999 },
			reply("", {
				content: [...calls, { type: "text", text: "done" }],
				api: "cursor-agent",
				provider: "cursor",
				model: "gemini-4-neon",
				usage: usage(0, 0, { contextTokens: 183_384 }),
				timestamp: 1_000,
				completedAt: 100_000,
			}),
			...calls.map(call => toolResult(call.id, "x".repeat(13_558), { toolName: "bash", timestamp: 2_000 })),
		]);

		const model = getBundledModel("cursor", "gemini-4-neon")!;
		expect(createTestSession({ model, sessionManager }).session.getContextUsage()?.tokens).toBe(183_384);
	});
});
