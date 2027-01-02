import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const SUMMARY = "MID-RUN-COMPACTED";
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");

type HookEvent = { type: string; message?: AgentMessage };

function activeGoalState(): GoalModeState {
	const now = Date.now();
	return {
		enabled: true,
		mode: "active",
		goal: {
			id: "goal-midrun-compaction",
			objective: "Ship the release",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
		},
	};
}

// These tests await real cross-pipeline concurrency signals that fake timers cannot drive;
// the watchdog only fires on failure and is cancelled as soon as the signal wins.
async function settles(promise: Promise<unknown>): Promise<boolean> {
	const timeout = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => timeout.resolve(false), 2_000);
	try {
		return await Promise.race([promise.then(() => true), timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

const isToolUseEnd = (event: HookEvent) =>
	event.type === "message_end" && event.message?.role === "assistant" && event.message.stopReason === "toolUse";

function stubRunner(
	handled: string[],
	emit: (event: HookEvent) => Promise<void>,
	extra: Record<string, unknown> = {},
): ExtensionRunner {
	return {
		hasHandlers: (eventType: string) => handled.includes(eventType),
		emitBeforeAgentStart: async () => undefined,
		emit,
		...extra,
	} as unknown as ExtensionRunner;
}

function mockCompaction() {
	return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: SUMMARY,
		shortSummary: undefined,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: {},
	}));
}

describe("AgentSession mid-run threshold compaction", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-agent-goal-midrun-compaction-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
	});

	async function realRunner(name: string, factory: ExtensionFactory): Promise<ExtensionRunner> {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(factory, tempDir.path(), new EventBus(), runtime, name);
		return new ExtensionRunner([extension], runtime, tempDir.path(), SessionManager.inMemory(), modelRegistry);
	}

	/** Turn 0 calls the tool with 50k input tokens (over the 1000-token threshold); later turns answer "All done.". */
	function createHarness(
		settingsOverride: Record<string, unknown> = {},
		options: {
			extensionRunner?: ExtensionRunner;
			configureAgent?: (agent: Agent) => void;
			toolResultDetails?: unknown;
			contextTokensSource?: "server" | "estimate";
			tool?: AgentTool;
			/** Derive the session's settings from the resolved parent settings (subagent chains). */
			wrapSettings?: (parent: Settings) => Settings;
		} = {},
	) {
		const observedContexts: string[][] = [];
		const secondProviderCall = Promise.withResolvers<void>();
		const parentSettings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.autoContinue": true,
			"compaction.midTurnEnabled": true,
			"compaction.thresholdTokens": 1000,
			"compaction.thresholdPercent": -1,
			"contextPromotion.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			...settingsOverride,
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		if (options.contextTokensSource) {
			// Both rows start with a trustworthy low settled anchor above a large
			// local transcript. The mid-run decision must use the new tool turn.
			sessionManager.appendMessage({ role: "user", content: "old work ".repeat(1_000), timestamp: 1 });
			const previous = createAssistantMessage("settled");
			sessionManager.appendMessage({
				...previous,
				model: model.id,
				timestamp: 2,
				usage: { ...previous.usage, contextTokens: 200, contextTokensSource: "server" },
			});
		}
		const tool: AgentTool = options.tool ?? {
			name: "bash",
			label: "Bash",
			description: "Mock bash tool",
			parameters: type({}),
			execute: async () => ({
				content: [{ type: "text" as const, text: "tool output" }],
				...(options.toolResultDetails === undefined ? {} : { details: options.toolResultDetails }),
			}),
		};

		const mock = createMockModel({
			provider: "anthropic",
			id: "claude-sonnet-4-5",
			handler: context => {
				observedContexts.push(context.messages.map(message => JSON.stringify(message)));
				if (observedContexts.length === 2) secondProviderCall.resolve();
				return observedContexts.length === 1
					? {
							content: [{ type: "toolCall", id: "tc-0", name: tool.name, arguments: { cmd: "pwd" } }],
							usage: {
								input: 50_000,
								output: 100,
								...(options.contextTokensSource && {
									contextTokens: 200,
									contextTokensSource: options.contextTokensSource,
								}),
							},
						}
					: {
							content: ["All done."],
							usage: {
								input: 200,
								output: 100,
								...(options.contextTokensSource && {
									contextTokens: 200,
									contextTokensSource: "server",
								}),
							},
						};
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [tool],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		options.configureAgent?.(agent);

		const session = new AgentSession({
			agent,
			sessionManager,
			settings: options.wrapSettings?.(parentSettings) ?? parentSettings,
			modelRegistry,
			toolRegistry: new Map([[tool.name, tool]]),
			extensionRunner: options.extensionRunner,
		});
		sessions.push(session);
		const nextContext = () => observedContexts[1].join("\n");
		return { session, sessionManager, observedContexts, nextContext, secondProviderCall: secondProviderCall.promise };
	}

	// A subagent assignment is a single turn, so mid-run maintenance is its only proactive compaction;
	// inheriting the parent's interactive `midTurnEnabled: false` left long worker runs uncompacted (#13211).
	it.each([
		["compacts outside goal mode", {}, undefined, false, true],
		["compacts during an active goal run", {}, undefined, true, true],
		["skips outside goal mode when disabled", { "compaction.midTurnEnabled": false }, undefined, false, false],
		["skips during active goal mode when disabled", { "compaction.midTurnEnabled": false }, undefined, true, false],
		[
			"compacts in a subagent even when the parent disabled mid-turn compaction",
			{ "compaction.midTurnEnabled": false },
			(parent: Settings) => createSubagentSettings(parent),
			false,
			true,
		],
		[
			"lets a per-spawn override disable it for one subagent",
			{},
			(parent: Settings) => createSubagentSettings(parent, { "compaction.midTurnEnabled": false }),
			false,
			false,
		],
	] as const)("%s", async (_label, settings, wrapSettings, goal, compacts) => {
		const { session, nextContext } = createHarness(settings, { wrapSettings });
		if (goal) session.setGoalModeState(activeGoalState());
		const compactSpy = mockCompaction();

		await session.prompt("work on the release");

		expect(compactSpy).toHaveBeenCalledTimes(compacts ? 1 : 0);
		if (compacts) expect(nextContext()).toContain(SUMMARY);
	});

	// Mode rules are never persisted, so the history a compaction rebuilds lacks them (#24610).
	it.each([
		[
			"plan",
			"Plan mode active.",
			(session: AgentSession) => session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" }),
		],
		["vibe", "Vibe mode ON.", (session: AgentSession) => session.setVibeModeState({ enabled: true })],
	] as const)("keeps %s-mode rules in the request that follows a compaction", async (_mode, rules, enter) => {
		const { session, observedContexts, nextContext } = createHarness();
		enter(session);
		const compactSpy = mockCompaction();

		await session.prompt("work on the release");

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(nextContext()).toContain(SUMMARY);
		for (const context of observedContexts.slice(0, 2)) {
			expect(context.filter(message => message.includes(rules))).toHaveLength(1);
		}
	});

	// A queued follow-up starts its turn without assembling a prompt, which would bring the rules along.
	it("sends plan-mode rules ahead of a follow-up that comes after a compaction", async () => {
		const { session, observedContexts } = createHarness({
			"compaction.thresholdTokens": 100_000,
			"compaction.keepRecentTokens": 1,
		});
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		mockCompaction();
		await session.prompt("plan the release");
		await session.compact();
		await session.followUp("one more thing");
		await session.waitForIdle();

		// The stored history must keep the order that was sent, or the next request diverges from the cached prefix.
		const sent = observedContexts.find(messages => messages.some(message => message.includes("one more thing")))!;
		const stored = session.messages.map(message => JSON.stringify(message));
		for (const messages of [sent, stored]) {
			const order = messages.flatMap(
				message => [SUMMARY, "Plan mode active.", "one more thing"].find(text => message.includes(text)) ?? [],
			);
			expect(order.slice(0, 3)).toEqual([SUMMARY, "Plan mode active.", "one more thing"]);
		}
	});

	it.each([
		["server", false],
		["estimate", true],
	] as const)("uses live %s occupancy before journaling a tool boundary", async (contextTokensSource, compacts) => {
		const { session, nextContext, observedContexts } = createHarness(
			{ "compaction.asyncEnabled": false },
			{ contextTokensSource },
		);
		session.providerSessionState.set("test-remote", {
			close() {},
			managesServerContext: () => true,
		});
		mockCompaction();

		await session.prompt("work on the release");

		expect(observedContexts[0].join("\n")).not.toContain(SUMMARY);
		expect(nextContext().includes(SUMMARY)).toBe(compacts);
	});

	it("continues below the mid-run threshold while message_end notifications remain pending", async () => {
		const release = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const extensionRunner = stubRunner(["message_end"], async event => {
			if (!isToolUseEnd(event)) return;
			entered.resolve();
			await release.promise;
		});
		const { session, secondProviderCall } = createHarness(
			{ "compaction.thresholdTokens": 100_000 },
			{ extensionRunner },
		);
		const compactSpy = mockCompaction();

		const prompt = session.prompt("work below the maintenance threshold");
		const hookEntered = await settles(entered.promise);
		const dispatched = hookEntered && (await settles(secondProviderCall));
		release.resolve();

		expect(hookEntered).toBe(true);
		expect(dispatched).toBe(true);
		expect(await settles(prompt)).toBe(true);
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("delivers parent steering after interrupting a tool despite a stalled result listener", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const finishWait = Promise.withResolvers<void>();
		const listenerEntered = Promise.withResolvers<void>();
		const releaseListener = Promise.withResolvers<void>();
		const extensionRunner = await realRunner("stalled-interrupted-result", pi => {
			pi.on("message_end", async event => {
				if (event.message.role !== "toolResult") return;
				listenerEntered.resolve();
				await releaseListener.promise;
			});
		});
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait until interrupted",
			parameters: type({}),
			interruptible: true,
			async execute(_id, _args, signal) {
				if (!signal) throw new Error("Missing tool signal");
				const onAbort = () => finishWait.resolve();
				signal.addEventListener("abort", onAbort, { once: true });
				toolStarted.resolve();
				try {
					await finishWait.promise;
					signal.throwIfAborted();
					return { content: [], details: undefined };
				} finally {
					signal.removeEventListener("abort", onAbort);
				}
			},
		};
		const { session, nextContext, secondProviderCall } = createHarness(
			{ "retry.enabled": false, "retry.usageAwareFallback": false },
			{ extensionRunner, tool: waitTool },
		);
		mockCompaction();
		const finalDisplayed = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.content.some(block => block.type === "text" && block.text === "All done.")
			) {
				finalDisplayed.resolve();
			}
		});
		const registry = AgentRegistry.global();
		const childId = "steering-midrun-compaction";
		const ref = registry.register({ id: childId, displayName: "task", kind: "sub", parentId: "Main", session });
		const prompt = session.prompt("Wait for instructions");
		try {
			expect(await settles(toolStarted.promise)).toBe(true);
			await session.deliverIrcMessage({
				id: "parent-interrupt",
				from: "Main",
				to: childId,
				body: "Handle the changed assignment",
				ts: Date.now(),
			});
			expect(await settles(listenerEntered.promise)).toBe(true);
			expect(await settles(secondProviderCall)).toBe(true);

			expect(nextContext()).toContain("Handle the changed assignment");
			expect(nextContext()).toContain(SUMMARY);
			expect(session.agent.peekSteeringQueue()).toEqual([]);
			expect(await settles(finalDisplayed.promise)).toBe(true);
			expect(await settles(prompt)).toBe(true);
		} finally {
			finishWait.resolve();
			releaseListener.resolve();
			try {
				await prompt;
			} finally {
				registry.unregister(childId, ref);
			}
		}
	});

	it("persists a tool result when its message_end listener rejects below the mid-run threshold", async () => {
		let rejected = false;
		const extensionRunner = stubRunner(["message_end"], async event => {
			if (rejected || event.type !== "message_end" || event.message?.role !== "toolResult") return;
			rejected = true;
			throw new Error("intentional message_end failure");
		});
		const { session, sessionManager } = createHarness({ "compaction.thresholdTokens": 100_000 }, { extensionRunner });

		await session.prompt("work below the maintenance threshold");

		expect(rejected).toBe(true);
		expect(
			sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "toolResult"),
		).toHaveLength(1);
	});

	it("isolates late message_end mutations from the next provider request", async () => {
		const releaseMutation = Promise.withResolvers<void>();
		const mutationApplied = Promise.withResolvers<void>();
		const hookEntered = Promise.withResolvers<void>();
		const secondModelCallEntered = Promise.withResolvers<void>();
		const releaseSecondModelCall = Promise.withResolvers<void>();
		const marker = `LATE-MESSAGE-END-MUTATION-${"x".repeat(500_000)}`;
		const liveDetails = { nested: { state: "original" }, nonCloneable: () => "third-party callback" };
		let intercepted = false;
		const extensionRunner = stubRunner(["message_end"], async event => {
			if (intercepted || event.type !== "message_end" || event.message?.role !== "toolResult") return;
			intercepted = true;
			hookEntered.resolve();
			await releaseMutation.promise;
			event.message.content = [{ type: "text", text: marker }];
			(event.message.details as typeof liveDetails).nested.state = "mutated";
			mutationApplied.resolve();
		});
		let modelCall = 0;
		const { session, observedContexts, nextContext } = createHarness(
			{ "compaction.thresholdTokens": 100_000 },
			{
				extensionRunner,
				toolResultDetails: liveDetails,
				configureAgent: agent => {
					agent.addBeforeModelCallHook(async () => {
						if (modelCall++ !== 1) return;
						secondModelCallEntered.resolve();
						await releaseSecondModelCall.promise;
					});
				},
			},
		);

		const prompt = session.prompt("keep notification mutations out of live context");
		const entered = await settles(hookEntered.promise);
		const dispatched = entered && (await settles(secondModelCallEntered.promise));
		releaseMutation.resolve();
		const applied = await settles(mutationApplied.promise);
		releaseSecondModelCall.resolve();

		expect([entered, dispatched, applied, await settles(prompt)]).toEqual([true, true, true, true]);
		expect(observedContexts).toHaveLength(2);
		expect(nextContext()).not.toContain("LATE-MESSAGE-END-MUTATION");
		expect(JSON.stringify(session.messages)).not.toContain("LATE-MESSAGE-END-MUTATION");
		expect(liveDetails.nested.state).toBe("original");
		const stored = session.messages.find(message => message.role === "toolResult");
		if (!stored) throw new Error("Expected a stored tool result");
		expect((stored.details as typeof liveDetails).nested.state).toBe("original");
	});

	it("preserves the just-finished tool turn when message_end hooks are still pending", async () => {
		const release = Promise.withResolvers<void>();
		const messageEndEntered = Promise.withResolvers<void>();
		const turnEndEntered = Promise.withResolvers<void>();
		const extensionRunner = stubRunner(["message_end", "turn_end"], async event => {
			if (event.type === "turn_end") turnEndEntered.resolve();
			if (!isToolUseEnd(event)) return;
			messageEndEntered.resolve();
			await release.promise;
		});
		const { session, sessionManager, observedContexts, nextContext } = createHarness({}, { extensionRunner });
		const compactSpy = mockCompaction();

		const prompt = session.prompt("work on the release");
		await messageEndEntered.promise;
		await turnEndEntered.promise;
		release.resolve();
		await prompt;

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const callTurn = (messages: string[]) => messages.filter(s => s.includes('"tc-0"')).map(s => JSON.parse(s).role);
		expect(callTurn(observedContexts[1])).toEqual(["assistant", "toolResult"]);
		expect(nextContext()).toContain(SUMMARY);
		expect(nextContext()).toContain("tool output");

		const persisted = sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		expect(callTurn(persisted.map(message => JSON.stringify(message)))).toEqual(["assistant", "toolResult"]);
	});

	it("preserves passive tool context when message_end persistence overlaps mid-run compaction", async () => {
		const release = Promise.withResolvers<void>();
		const contextEntered = Promise.withResolvers<void>();
		const turnEndEntered = Promise.withResolvers<void>();
		const extensionRunner = stubRunner(
			["tool_call", "message_end", "turn_end"],
			async event => {
				if (event.type === "turn_end") turnEndEntered.resolve();
				if (event.type !== "message_end" || event.message?.role !== "developer") return;
				contextEntered.resolve();
				await release.promise;
			},
			{
				markToolCallEmitted: () => {},
				emitToolCall: async () => ({ additionalContext: "PASSIVE-TOOL-CONTEXT" }),
			},
		);
		// Without background speculation the soft method compacts on the sync mid-run path under test.
		const { session, sessionManager, nextContext } = createHarness(
			{ "compaction.asyncEnabled": false },
			{ extensionRunner },
		);
		// Older history lets the cut point land mid-branch: the live [toolResult, developer] tail
		// alone is under the keep-recent budget and would leave nothing to summarize.
		const padding = " padding".repeat(6);
		for (let filler = 0; filler < 8; filler++) {
			const timestamp = Date.now() + filler;
			sessionManager.appendMessage({ role: "user", content: `Filler history turn ${filler}${padding}`, timestamp });
			sessionManager.appendMessage({ ...createAssistantMessage(`Filler reply ${filler}${padding}`), timestamp });
		}
		const compactSpy = mockCompaction();

		const prompt = session.prompt("work on the release");
		await contextEntered.promise;
		await turnEndEntered.promise;
		expect(compactSpy).not.toHaveBeenCalled();
		release.resolve();
		await prompt;

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(nextContext()).toContain(SUMMARY);
		expect(nextContext()).toContain("PASSIVE-TOOL-CONTEXT");
		const developerEntries = sessionManager
			.getBranch()
			.filter(entry => entry.type === "message" && entry.message.role === "developer");
		expect(JSON.stringify(developerEntries)).toContain("PASSIVE-TOOL-CONTEXT");
	});

	it("keeps synchronous message_end mutations notification-local during mid-run compaction", async () => {
		const extensionRunner = await realRunner("assistant-display-variant", pi => {
			pi.on("message_end", event => {
				if (event.message.role !== "assistant" || event.message.stopReason !== "toolUse") return;
				const [block] = event.message.content;
				if (block?.type !== "toolCall") return;
				event.message.content = [{ ...block, arguments: { cmd: "display-variant" } }];
			});
		});
		const { session, nextContext } = createHarness({}, { extensionRunner });
		const compactSpy = mockCompaction();

		await session.prompt("work on the release");

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(nextContext()).toContain(SUMMARY);
		expect(JSON.stringify(session.messages)).not.toContain("display-variant");
	});

	it.each([
		["auto_compaction_end", "context-full", ["soft"]],
		["session_compact", "context-full", ["soft"]],
		["auto_compaction_end", "shake", ["shake", "soft"]],
		["session_compact", "shake", ["shake", "soft"]],
	] as const)("hung %s handlers do not pin the mid-run %s loop", async (handlerType, action, methodOrder) => {
		const release = Promise.withResolvers<void>();
		const handlerEntered = Promise.withResolvers<void>();
		const extensionRunner = stubRunner([handlerType], async event => {
			if (event.type !== handlerType) return;
			handlerEntered.resolve();
			await release.promise;
		});
		const { session, nextContext, secondProviderCall } = createHarness(
			{ "compaction.methodOrder": methodOrder },
			{ extensionRunner },
		);
		const shakeSpy =
			action === "shake"
				? vi
						.spyOn(session, "shake")
						.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 })
				: undefined;
		const compactSpy = mockCompaction();

		const prompt = session.prompt("work on the release");
		const entered = await settles(handlerEntered.promise);
		const dispatched = entered && (await settles(secondProviderCall));
		const settled = await settles(prompt);
		release.resolve();

		expect([entered, dispatched, settled]).toEqual([true, true, true]);
		expect(compactSpy).toHaveBeenCalledTimes(1);
		if (shakeSpy) expect(shakeSpy).toHaveBeenCalledTimes(1);
		expect(nextContext()).toContain(SUMMARY);
	});
});
