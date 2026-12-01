import { afterEach, describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Type } from "@oh-my-pi/omptype/typebox";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	BeforeAgentStartEvent,
	Extension,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import * as memoryBackend from "@oh-my-pi/pi-coding-agent/memory-backend";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { cfgMnemopiInjectionTokenLimit } from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import {
	getMnemopiSessionState,
	loadMnemopi,
	loadMnemopiCore,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { until } from "./helpers/tcodingagen21";

const BASE = ["base identity", "base tools"];
const BACKENDS = ["mnemopi", "hindsight"] as const;
const PNG: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
};

function extension(name: string, handler: (event: BeforeAgentStartEvent) => Promise<unknown>): Extension {
	return {
		path: name,
		resolvedPath: name,
		handlers: new Map([
			["before_agent_start", [async (...args: unknown[]) => handler(args[0] as BeforeAgentStartEvent)]],
		]),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

function tool(name: string, run: () => Promise<void> = async () => {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async () => {
			await run();
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	};
}

const makeTools = () => [tool("old_tool"), tool("new_tool")];

/** A pause point: `pause` signals `started` and blocks until `release` resolves. */
function gate() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		started,
		release,
		pause: async () => {
			started.resolve();
			await release.promise;
		},
	};
}

const queued = (text: string) => ({ content: [{ type: "text" as const, text }] });
const userOrCustom = (messages: AgentMessage[]) =>
	messages.filter(message => message.role === "user" || message.role === "custom");
const customOf = (messages: AgentMessage[], type: string) =>
	messages.filter(message => message.role === "custom" && message.customType === type);

/**
 * Whether `promise` settles within `turns` macrotask turns. Every session here is in memory, so work that waits on
 * nothing the test holds settles within them; work that waits on a held handler does not settle at all.
 */
async function settlesWithin(promise: Promise<unknown>, turns = 200): Promise<boolean> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let turn = 0; turn < turns && !settled; turn++) await setImmediate();
	return settled;
}

/** Whether `predicate` holds within `turns` macrotask turns, by the rule of {@link settlesWithin}. */
async function holdsWithin(predicate: () => boolean, turns = 200): Promise<boolean> {
	for (let turn = 0; turn < turns && !predicate(); turn++) await setImmediate();
	return predicate();
}

describe("queued user delivery policy", () => {
	let session: AgentSession;
	const tempDirs: TempDir[] = [];

	afterEach(async () => {
		await session?.dispose();
		for (const dir of tempDirs.splice(0)) dir.removeSync();
		vi.restoreAllMocks();
	});

	function setup(
		responses: MockResponseSource = Array.from({ length: 8 }, () => ({ content: ["done"] })),
		rebuildSystemPrompt?: AgentSessionConfig["rebuildSystemPrompt"],
		options: { settings?: Settings; tools?: AgentTool[]; policy?: boolean } = {},
	) {
		const mock = createMockModel({ responses });
		const requests: Context[] = [];
		const events: BeforeAgentStartEvent[] = [];
		const delivered: AgentMessage[] = [];
		const manager = SessionManager.inMemory();
		// Only credential lookup is needed, and a model list for a manual compaction to read; requests use the local
		// scripted provider.
		const registry = { getApiKey: async () => "test-key", getAvailable: () => [] } as unknown as ModelRegistry;
		let beforePrepare: (() => Promise<void>) | undefined;
		const extensions = [
			extension("policy", async event => {
				events.push(structuredClone(event));
				await beforePrepare?.();
				if (options.policy === false) return undefined;
				const mode = manager
					.getBranch()
					.findLast(entry => entry.type === "custom" && entry.customType === "policy-mode");
				const data = mode?.type === "custom" ? mode.data : undefined;
				const enabled = !data || typeof data !== "object" || !("enabled" in data) || data.enabled !== false;
				return {
					systemPrompt: enabled ? [...event.systemPrompt, `policy:${event.prompt}`] : event.systemPrompt,
					message: { customType: "prepared-context", content: `context:${event.prompt}`, display: false },
				};
			}),
			extension("independent", async event =>
				options.policy === false ? undefined : { systemPrompt: [...event.systemPrompt, "independent policy"] },
			),
		];
		const runner = new ExtensionRunner(extensions, new ExtensionRuntime(), manager.getCwd(), manager, registry);
		const model = buildModel({
			id: "mock",
			name: "mock",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		});
		const agent = new Agent({
			initialState: { model, systemPrompt: BASE, tools: options.tools ?? [], messages: [] },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: (model, context, options) => {
				requests.push({
					systemPrompt: [...(context.systemPrompt ?? [])],
					messages: structuredClone(context.messages),
					tools: context.tools ? [...context.tools] : undefined,
				});
				return mock.stream(model, context, options);
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			modelRegistry: registry,
			extensionRunner: runner,
			settings: options.settings ?? Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			toolRegistry: new Map(options.tools?.map(tool => [tool.name, tool])),
			builtInToolNames: options.tools?.map(tool => tool.name),
			rebuildSystemPrompt,
		});
		session.subscribe(event => {
			if (event.type === "message_end") delivered.push(event.message);
		});
		/** Joined system prompt of the request at `index` (negative counts from the end). */
		const prompt = (index: number) => requests.at(index)?.systemPrompt?.join("\n") ?? "";
		return {
			agent,
			requests,
			events,
			delivered,
			manager,
			extensions,
			prompt,
			/** Asserts the request at `index` carries `present` and not `absent`. */
			expectPrompt: (index: number, present: string, absent: string | RegExp) => {
				expect(prompt(index)).toContain(present);
				expect(prompt(index)).not.toMatch(absent);
			},
			toolsAt: (index: number) => requests.at(index)?.tools?.map(tool => tool.name),
			pausePreparation: (fn?: () => Promise<void>) => {
				beforePrepare = fn;
			},
			/** Holds preparation at the policy hook, runs `stop` there, then releases it. */
			interrupt: async (start: () => Promise<unknown>, stop: () => Promise<unknown> = () => session.abort()) => {
				const held = gate();
				beforePrepare = held.pause;
				const run = start();
				await held.started.promise;
				const stopped = stop();
				held.release.resolve();
				await Promise.all([run, stopped]);
				beforePrepare = undefined;
			},
		};
	}

	/** Real memory backend whose recall returns `recall(attempt)`; attempts count from 1. */
	async function setupMemory(
		backendId: "mnemopi" | "hindsight",
		recall: (attempt: number) => Promise<string | undefined> | string | undefined,
		policy = false,
	) {
		const dir = TempDir.createSync("@pi-queued-memory-");
		tempDirs.push(dir);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"tools.commands": false,
			"memory.backend": backendId,
			"mnemopi.dbPath": dir.join("memory.db"),
			"mnemopi.scoping": "global",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.autoRetain": false,
			"mnemopi.autoRecall": true,
			"hindsight.apiUrl": "http://unused.invalid",
			"hindsight.autoRetain": false,
			"hindsight.autoRecall": true,
			"hindsight.mentalModelsEnabled": false,
		});
		const backend = await memoryBackend.resolveMemoryBackend(settings);
		let recalls = 0;
		const nextRecall = () => recall(++recalls);
		const fixture = setup(
			undefined,
			async toolNames => ({
				systemPrompt: [
					...BASE,
					`tools:${toolNames.join(",")}`,
					(await backend.buildDeveloperInstructions(dir.path(), dir.path(), settings, session)) ?? "",
				],
			}),
			{ settings, tools: makeTools(), policy },
		);
		if (backendId === "mnemopi") {
			await Promise.all([loadMnemopi(), loadMnemopiCore()]);
			const state = new MnemopiSessionState({
				sessionId: session.sessionId,
				session,
				config: loadMnemopiConfig(settings, dir.path()),
			});
			setMnemopiSessionState(session, state);
			state.attachSessionListeners();
			vi.spyOn(state.memory, "recallEnhanced").mockImplementation(async () => {
				const content = await nextRecall();
				return content ? [{ id: "recalled", content, source: null, timestamp: null, score: 1 }] : [];
			});
		} else {
			const client = new HindsightApi({ baseUrl: "http://unused.invalid" });
			session.setHindsightSessionState(
				new HindsightSessionState({
					sessionId: session.sessionId,
					session,
					config: loadHindsightConfig(settings),
					client,
					bankId: "test-bank",
					banksSet: new Set(["test-bank"]),
				}),
			);
			vi.spyOn(client, "recall").mockImplementation(async () => {
				const text = await nextRecall();
				return { results: text ? [{ id: "recalled", text }] : [] };
			});
		}
		await session.setActiveToolsByName(["old_tool"]);
		return { ...fixture, recalls: () => recalls };
	}

	it.each(BACKENDS.flatMap(backend => [[backend, "recall-"] as const, [backend, ""] as const]))(
		"retries cancelled real %s recall %p and commits it once across later turns",
		async (backendId, recalled) => {
			// An empty successful recall must likewise be consumed only when delivery commits.
			const fx = await setupMemory(backendId, attempt => (recalled ? `${recalled}${attempt}` : undefined));
			await fx.interrupt(() => session.steer("remember the project"));
			expect(fx.requests).toEqual([]);
			expect(session.systemPrompt.join("\n")).not.toContain("recall-1");

			await session.prompt("resume");
			await session.waitForIdle();
			expect(fx.recalls()).toBe(2);
			expect(fx.prompt(0)).not.toContain("recall-1");
			if (recalled) expect(fx.prompt(0)).toContain("recall-2");
			for (const next of ["continue", "after canonical rebuild"]) {
				if (next !== "continue") await session.refreshBaseSystemPrompt();
				await session.prompt(next);
				expect(fx.recalls()).toBe(2);
				if (recalled) expect(fx.prompt(-1).match(/recall-2/g)).toHaveLength(1);
			}
		},
	);

	it("retries failed real mnemopi recall on the next committed turn", async () => {
		const fx = await setupMemory("mnemopi", attempt => {
			if (attempt === 1) throw new Error("recall unavailable");
			return "recovered recall";
		});
		await session.prompt("lookup unavailable");
		expect(fx.prompt(0)).not.toContain("recovered recall");
		await session.prompt("lookup recovered");
		expect(fx.prompt(1)).toContain("recovered recall");
		await session.prompt("already recalled");
		expect(fx.recalls()).toBe(2);
	});

	it("does not retry failed real hindsight recall once its turn is delivered (#21424)", async () => {
		const fx = await setupMemory("hindsight", attempt => {
			if (attempt === 1) throw new Error("recall unavailable");
			return "recovered recall";
		});
		await session.prompt("lookup unavailable");
		await session.prompt("lookup recovered");
		// The first request went out without the recall; inserting it now would rewrite its cached prefix.
		expect(fx.prompt(1)).not.toContain("recovered recall");
		expect(fx.prompt(1)).toEqual(fx.prompt(0));
		expect(fx.recalls()).toBe(1);
	});

	it.each(BACKENDS)("discards late real %s recall after the queue is replaced", async backendId => {
		const held = gate();
		const fx = await setupMemory(backendId, async attempt => {
			if (attempt > 1) return "current recall";
			await held.pause();
			return "discarded recall";
		});
		await session.steer("discarded task");
		await held.started.promise;
		fx.agent.replaceQueues([], []);
		held.release.resolve();
		await session.waitForIdle();
		expect(fx.requests).toEqual([]);
		await session.prompt("replacement task");
		expect(fx.recalls()).toBe(2);
		fx.expectPrompt(0, "current recall", "discarded recall");
	});

	it.each(BACKENDS)("does not carry pending real %s recall into a replacement session", async backendId => {
		const fx = await setupMemory(backendId, attempt => `session-recall-${attempt}`);
		await fx.interrupt(
			() => session.steer("old session task"),
			() => session.newSession(),
		);
		expect(fx.requests).toEqual([]);
		expect(fx.agent.peekSteeringQueue()).toEqual([]);
		await session.prompt("new session task");
		fx.expectPrompt(0, "session-recall-2", "session-recall-1");
	});

	it.each(BACKENDS.flatMap(backend => (["reset", "rekey"] as const).map(change => [backend, change] as const)))(
		"declines real %s delivery when its memory state is invalidated by %s in the hook",
		async (backendId, change) => {
			const fx = await setupMemory(backendId, attempt => `owned-recall-${attempt}`, true);
			const state = backendId === "mnemopi" ? getMnemopiSessionState(session) : session.getHindsightSessionState();
			if (!state) throw new Error("Real memory state was not installed");
			const basePrompt = session.systemPrompt;
			fx.pausePreparation(async () => {
				if (change === "reset") state.resetConversationTracking();
				else state.setSessionId("rekeyed-memory-session");
			});
			await session.steer("retain rejected delivery");
			await session.waitForIdle();
			expect(fx.requests).toEqual([]);
			expect(fx.delivered).toEqual([]);
			expect(session.systemPrompt).toEqual(basePrompt);
			expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("retain rejected delivery")]);

			fx.pausePreparation();
			await session.prompt("resume valid delivery");
			await session.waitForIdle();
			expect(fx.recalls()).toBe(2);
			fx.expectPrompt(0, "owned-recall-2", "owned-recall-1");
		},
	);

	it("discards older real mnemopi background recall when a tool-tail user preparation takes ownership", async () => {
		const background = gate();
		const fx = await setupMemory("mnemopi", async attempt => {
			if (attempt === 1) await background.pause();
			return `overlap-recall-${attempt}`;
		});
		const previousUser: AgentMessage = { role: "user", ...queued("previous unfinished task"), timestamp: 1 };
		const toolTail = createAssistantMessage("");
		toolTail.content = [{ type: "toolCall", id: "unfinished", name: "old_tool", arguments: {} }];
		toolTail.stopReason = "toolUse";
		fx.manager.appendMessage(previousUser);
		fx.manager.appendMessage(toolTail);
		fx.agent.replaceMessages([previousUser, toolTail]);

		const removeDequeueGate = fx.agent.addBeforeQueuedMessageDequeueHook(() => background.started.promise);
		const policy = gate();
		fx.pausePreparation(policy.pause);
		await session.steer("new task supersedes background recall");
		await policy.started.promise;
		expect(fx.recalls()).toBe(2);
		background.release.resolve();
		// Drain the fulfilled lookup's promise chain without waiting for elapsed wall-clock time.
		await setImmediate();
		session.clearQueue({ forInterrupt: true });
		const abort = session.abort();
		policy.release.resolve();
		await abort;
		removeDequeueGate();
		expect(fx.requests).toEqual([]);
		fx.pausePreparation();
		await session.prompt("resume user delivery");
		await session.waitForIdle();
		expect(fx.recalls()).toBe(3);
		fx.expectPrompt(0, "overlap-recall-3", /overlap-recall-[12]/);
	});

	it.each([64, 512])("bounds real mnemopi staged recall at an injection limit of %s", async limit => {
		const fx = await setupMemory("mnemopi", () => `recall prefix ${"memory detail ".repeat(500)}recall overflow`);
		cfgMnemopiInjectionTokenLimit.set(session.settings, limit);
		await session.refreshBaseSystemPrompt();
		await session.prompt("bounded first recall");
		// The fixture's base/tool blocks precede the backend-owned instruction blocks.
		const memoryPrompt = fx.requests[0].systemPrompt?.slice(BASE.length + 1).join("\n\n") ?? "";
		expect(memoryPrompt.length).toBeLessThanOrEqual(limit * 4);
		expect(memoryPrompt).not.toContain("recall overflow");
		expect(memoryPrompt.includes("recall prefix")).toBe(limit !== 64);

		cfgMnemopiInjectionTokenLimit.set(session.settings, 6000);
		await session.refreshBaseSystemPrompt();
		await session.prompt("use the committed full recall");
		expect(fx.recalls()).toBe(1);
		expect(fx.prompt(1)).toContain("recall overflow");
	});

	it("prepares idle steer and follow-up from saved policy, never for synthetic continuations", async () => {
		const held = gate();
		const { requests, manager, events, delivered } = setup([
			{ content: ["done"] },
			{ content: ["done"] },
			async () => {
				await held.pause();
				return { content: ["done"] };
			},
			{ content: ["done"] },
		]);
		await session.steer("first queued task");
		await session.waitForIdle();
		manager.appendCustomEntry("policy-mode", { enabled: false });
		await session.steer("off steer");
		await session.waitForIdle();
		manager.appendCustomEntry("policy-mode", { enabled: true });
		await session.followUp("on follow-up");
		await held.started.promise;
		// Queued while the prepared run is going, so that run continues with it. A batch that starts a run of its own
		// after the run ended is prepared for that run (see the next test).
		await session.followUp("internal continuation", undefined, { synthetic: true });
		held.release.resolve();
		await session.waitForIdle();
		const on = [...BASE, "policy:on follow-up", "independent policy"];
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:first queued task", "independent policy"],
			[...BASE, "independent policy"],
			on,
			on,
		]);
		expect(events.map(event => event.prompt)).toEqual(["first queued task", "off steer", "on follow-up"]);
		expect(customOf(delivered, "prepared-context")).toMatchObject([
			{ content: "context:first queued task", attribution: "user" },
			{ content: "context:off steer" },
			{ content: "context:on follow-up" },
		]);
	});

	it("prepares a run that agent messages start with the handlers' current answer, after the run before it ended and after /new", async () => {
		const live = Promise.withResolvers<void>();
		const { requests, events, manager } = setup([
			{ content: ["done"] },
			{ content: ["done"] },
			() => {
				live.resolve();
				return { content: ["working"], delayMs: 60_000 };
			},
			{ content: ["done"] },
		]);
		await session.prompt("original");
		// The handler answers otherwise from here on.
		manager.appendCustomEntry("policy-mode", { enabled: false });
		await session.followUp("internal continuation", undefined, { synthetic: true });
		await session.waitForIdle();
		// A prepared run is still going when /new replaces the session.
		const running = session.prompt("in flight");
		await live.promise;
		expect(await session.newSession()).toBe(true);
		await running.catch(() => {});
		// The new transcript is empty, so an agent's steer, not a follow-up, starts its first run.
		await session.steer("carry on", undefined, { attribution: "agent" });
		await session.waitForIdle();

		expect(events.map(event => event.reason)).toEqual(["prompt", "wake", "prompt", "wake"]);
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:original", "independent policy"],
			// The handler's answer when the batch started its run, not the override the run before committed.
			[...BASE, "independent policy"],
			[...BASE, "independent policy"],
			// The new session's transcript holds no policy entry, so the handler applies its policy again.
			[...BASE, "policy:", "independent policy"],
		]);
	});

	it("prepares the batch a manual compaction drains with the handlers' current answer, not the answer of the run it aborted", async () => {
		const live = Promise.withResolvers<void>();
		const { requests, events, manager, extensions } = setup(
			[
				{ content: ["done"] },
				() => {
					live.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
				{ content: ["done"] },
			],
			undefined,
			{
				settings: Settings.isolated({
					"compaction.enabled": false,
					"compaction.autoContinue": false,
					"compaction.keepRecentTokens": 1,
					"todo.enabled": false,
				}),
			},
		);
		// The summary comes from the hook, so the compaction sends no request of its own.
		extensions[0]!.handlers.set("session_before_compact", [
			async (...args: unknown[]): Promise<SessionBeforeCompactResult> => {
				const { preparation } = args[0] as SessionBeforeCompactEvent;
				return {
					compaction: {
						summary: "compacted",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
					},
				};
			},
		]);
		await session.prompt("original");
		// A prepared run is going, under the handler's override, when an agent steer is queued behind it.
		const running = session.prompt("in flight");
		await live.promise;
		await session.steer("carry on", undefined, { attribution: "agent" });
		// The handler answers otherwise from here on.
		manager.appendCustomEntry("policy-mode", { enabled: false });
		// /compact aborts the run while the session is disconnected from the agent, and drains the steer afterwards.
		await session.compact();
		await running.catch(() => {});
		await session.waitForIdle();

		expect(events.map(event => event.reason)).toEqual(["prompt", "prompt", "wake"]);
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:original", "independent policy"],
			[...BASE, "policy:in flight", "independent policy"],
			// The handler's answer when the steer started its run, not the override of the run /compact aborted.
			[...BASE, "independent policy"],
		]);
	});

	it("prepares the run agent messages start with the handlers' current answer after a prompt that committed its preparation and ended before its run went live", async () => {
		const { requests, events, manager } = setup();
		await session.prompt("original");
		// The next prompt commits its preparation, then waits in pre-prompt maintenance before its run goes live.
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const maintain = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		let calls = 0;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			messages,
		) {
			if (calls++ === 0) {
				reached.resolve();
				await release.promise;
			}
			return maintain.call(this, messages);
		});
		const dropped = session.prompt("dropped", { throwOnDrop: true });
		await reached.promise;
		// A /tree move to the first prompt invalidates the waiting prompt's setup with no abort: the prompt ends there.
		const first = manager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
		if (!first) throw new Error("Expected the first prompt's entry");
		await session.navigateTree(first.id);
		release.resolve();
		await expect(dropped).rejects.toBeInstanceOf(PromptDroppedError);
		// The handler answers otherwise from here on.
		manager.appendCustomEntry("policy-mode", { enabled: false });
		// The move left the transcript empty, so an agent's steer starts the next run.
		await session.steer("carry on", undefined, { attribution: "agent" });
		await session.waitForIdle();

		expect(events.map(event => event.reason)).toEqual(["prompt", "prompt", "wake"]);
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:original", "independent policy"],
			// The handler's answer when the steer started its run, not the override the dropped prompt committed.
			[...BASE, "independent policy"],
		]);
	});

	it("refreshes policy for live queued work without preparing tool-free iterations again", async () => {
		const held = gate();
		const { requests, manager, events } = setup([
			async () => {
				await held.pause();
				return { content: ["first response"] };
			},
			{ content: ["queued response"] },
		]);
		const prompt = session.prompt("running");
		await held.started.promise;
		manager.appendCustomEntry("policy-mode", { enabled: false });
		await session.steer("live steer");
		held.release.resolve();
		await prompt;
		await session.waitForIdle();
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:running", "independent policy"],
			[...BASE, "independent policy"],
		]);
		expect(events.map(event => event.prompt)).toEqual(["running", "live steer"]);
	});

	it("prepares all actual user bodies in a batch and preserves skill identity and companions", async () => {
		const { agent, requests, delivered, events } = setup();
		agent.setSteeringMode("all");
		const companion: AgentMessage = {
			role: "custom",
			customType: "workflow-notice",
			content: "hidden notice",
			display: false,
			attribution: "user",
			timestamp: 1,
		};
		const skill: AgentMessage = {
			role: "custom",
			customType: "skill-prompt",
			content: [{ type: "text", text: "expanded " }, { type: "text", text: "skill body" }, PNG],
			display: true,
			attribution: "user",
			details: { name: "review", args: "focus", __queueChipText: "/skill:review focus" },
			timestamp: 2,
		};
		agent.steer(companion);
		agent.steer(skill);
		await session.steer("second task");
		await session.waitForIdle();
		expect(events.map(event => event.prompt)).toEqual(["expanded skill body\n\nsecond task"]);
		expect(events[0].images).toEqual([PNG]);
		expect(requests[0].systemPrompt).toEqual([
			...BASE,
			"policy:expanded skill body\n\nsecond task",
			"independent policy",
		]);
		expect(customOf(delivered, "skill-prompt")).toEqual([skill]);
		expect(customOf(delivered, "workflow-notice")).toEqual([companion]);
	});

	it.each<[string, string[], boolean, string[]]>([
		["uses a changed", [...BASE, "updated tool policy"], false, [...BASE, "updated tool policy"]],
		["does not re-enter handlers for a no-op", [...BASE], true, [...BASE, "policy:first", "independent policy"]],
	])("%s base refreshed by a handler in the same request", async (_, rebuilt, policy, expected) => {
		const { requests, events, pausePreparation } = setup(undefined, async () => ({ systemPrompt: rebuilt }), {
			policy,
		});
		pausePreparation(() => session.refreshBaseSystemPrompt());
		await session.steer("first");
		await session.waitForIdle();
		expect(events).toHaveLength(1);
		expect(requests.map(request => request.systemPrompt)).toEqual([expected]);
	});

	it.each(["ordinary", "queued"] as const)(
		"rederives %s overrides from current tools and publishes only the successful context and recall",
		async delivery => {
			const fx = await setupMemory("hindsight", attempt => `override-memory-${attempt}`, true);
			let attempts = 0;
			fx.extensions.push(
				extension("attempt-context", async () => ({
					message: { customType: "attempt-context", content: `attempt-context-${++attempts}`, display: false },
				})),
			);
			// Repeating the same tool selection on retry must converge, not invalidate it again.
			fx.pausePreparation(() => session.setActiveToolsByName(["new_tool"]));
			if (delivery === "ordinary") await session.prompt("first");
			else await session.steer("first");
			await session.waitForIdle();
			expect(fx.requests.map(request => request.tools?.map(tool => tool.name))).toEqual([["new_tool"]]);
			for (const part of ["policy:first", "independent policy"]) expect(fx.prompt(0)).toContain(part);
			fx.expectPrompt(0, "tools:new_tool", "tools:old_tool");
			expect(fx.prompt(0).match(/override-memory-2/g)).toHaveLength(1);
			expect(fx.prompt(0)).not.toContain("override-memory-1");
			const context = JSON.stringify(fx.requests[0].messages);
			expect(context.match(/attempt-context-2/g)).toHaveLength(1);
			expect(context).not.toContain("attempt-context-1");
			expect(context.match(/context:first/g)).toHaveLength(1);
			expect(fx.delivered.filter(message => message.role === "user")).toMatchObject([queued("first")]);

			await session.prompt("next turn");
			expect(fx.recalls()).toBe(2);
			fx.expectPrompt(1, "override-memory-2", "override-memory-1");
		},
	);

	it("preserves absolute overrides and their downstream chain after a source-base retry", async () => {
		const fx = await setupMemory("hindsight", () => "hidden memory", true);
		// An absolute policy can intentionally mention old/base text. Never infer a patch from it.
		const absolute = "tools:old_tool is a historical example; use only this absolute policy";
		fx.extensions.push(
			extension("absolute", async () => ({ systemPrompt: absolute })),
			extension("after-absolute", async event => ({ systemPrompt: [...event.systemPrompt, "absolute follower"] })),
		);
		fx.pausePreparation(() => session.setActiveToolsByName(["new_tool"]));
		await session.steer("absolute policy");
		await session.waitForIdle();
		expect(fx.toolsAt(0)).toEqual(["new_tool"]);
		expect(fx.requests[0].systemPrompt).toEqual([absolute, "absolute follower"]);
	});

	it("retries a base change during returned-image normalization before publishing the request", async () => {
		const fx = await setupMemory("hindsight", () => "image memory", true);
		fx.extensions.push(
			extension("image-context", async () => ({
				message: { customType: "image-context", content: [PNG], display: false },
			})),
		);
		const normalizeImages = SessionProviderBoundary.prototype.normalizeImagesForModel;
		let changed = false;
		vi.spyOn(SessionProviderBoundary.prototype, "normalizeImagesForModel").mockImplementation(async function (
			this: SessionProviderBoundary,
			images,
		) {
			const normalized = await normalizeImages.call(this, images);
			if (!changed) {
				changed = true;
				await session.setActiveToolsByName(["new_tool"]);
			}
			return normalized;
		});
		await session.steer("image policy");
		await session.waitForIdle();
		expect(fx.requests.map(request => request.tools?.map(tool => tool.name))).toEqual([["new_tool"]]);
		fx.expectPrompt(0, "tools:new_tool", "tools:old_tool");
		expect(fx.prompt(0)).toContain("policy:image policy");
		expect(JSON.stringify(fx.requests[0].messages).match(/"type":"image"/g)).toHaveLength(1);
	});

	it.each(["ordinary", "queued"] as const)(
		"bounds repeated %s source-base churn and retains the original without publishing staged work",
		async delivery => {
			const fx = await setupMemory("hindsight", attempt => `churn-memory-${attempt}`, true);
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			let attempts = 0;
			fx.pausePreparation(() => session.setActiveToolsByName([++attempts % 2 === 1 ? "new_tool" : "old_tool"]));
			if (delivery === "ordinary") {
				await expect(session.prompt("retain original")).rejects.toThrow("System prompt changed");
				expect(dropped).toEqual(["retain original"]);
			} else {
				// Use the real queue transaction without the session's idle scheduler swallowing its error.
				fx.agent.steer({ role: "user", ...queued("retain original"), timestamp: 1 });
				await expect(fx.agent.continue()).rejects.toThrow("System prompt changed");
				expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("retain original")]);
			}
			expect(fx.events).toHaveLength(3);
			expect(fx.requests).toEqual([]);
			expect(userOrCustom(fx.delivered)).toEqual([]);
			expect(session.systemPrompt.join("\n")).not.toMatch(/churn-memory-|policy:retain original/);

			fx.pausePreparation();
			await session.prompt("resumed original");
			await session.waitForIdle();
			fx.expectPrompt(0, "churn-memory-4", /churn-memory-[123]/);
		},
	);

	it("pauses automatic draining after live queued policy exhaustion until an explicit retry", async () => {
		const held = gate();
		const { agent, requests, delivered, extensions } = setup(
			[
				{ content: ["existing turn"] },
				async () => {
					await held.pause();
					return { content: ["running turn"] };
				},
				{ content: ["queued response"] },
				{ content: ["explicit resume response"] },
			],
			async toolNames => ({ systemPrompt: [...BASE, `tools:${toolNames.join(",")}`] }),
			{ tools: makeTools() },
		);
		await session.setActiveToolsByName(["old_tool"]);
		let attempts = 0;
		extensions.push(
			extension("churn", async event => {
				if (event.prompt === "retain original" && ++attempts <= 3) {
					// Stabilize after three changes so a broken scheduler retries once more, not forever.
					await session.setActiveToolsByName([attempts % 2 === 1 ? "new_tool" : "old_tool"]);
				}
			}),
		);
		await session.prompt("existing work");
		await session.steer("running work");
		await held.started.promise;
		await session.steer("retain original");
		held.release.resolve();
		await session.waitForIdle();

		const errors = () => delivered.filter(message => message.role === "assistant" && message.stopReason === "error");
		expect(attempts).toBe(3);
		expect(requests).toHaveLength(2);
		expect(agent.peekSteeringQueue()).toMatchObject([
			{ role: "user", ...queued("retain original"), attribution: "user" },
		]);
		const [error, ...extraErrors] = errors();
		expect(extraErrors).toEqual([]);
		expect(error?.role === "assistant" && error.errorMessage).toContain("System prompt changed");
		expect(customOf(delivered, "prepared-context")).toMatchObject([
			{ content: "context:existing work" },
			{ content: "context:running work" },
		]);

		await session.followUp("resume paused queue");
		await session.waitForIdle();
		expect(attempts).toBe(4);
		expect(requests).toHaveLength(4);
		expect(requests[2].tools?.map(tool => tool.name)).toEqual(["new_tool"]);
		expect(requests[2].systemPrompt).toContain("policy:retain original");
		expect(delivered.filter(message => message.role === "user")).toMatchObject(
			["existing work", "running work", "retain original", "resume paused queue"].map(queued),
		);
		expect(errors()).toHaveLength(1);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("lets cancellation during retry retain the queued original without consuming recall", async () => {
		const fx = await setupMemory("hindsight", attempt => `retry-memory-${attempt}`, true);
		const retry = gate();
		let attempts = 0;
		fx.pausePreparation(async () => {
			await session.setActiveToolsByName(["new_tool"]);
			if (++attempts === 2) await retry.pause();
		});
		await session.steer("cancel retry");
		await retry.started.promise;
		const abort = session.abort();
		retry.release.resolve();
		await abort;
		expect(fx.requests).toEqual([]);
		expect(userOrCustom(fx.delivered)).toEqual([]);
		expect(session.systemPrompt.join("\n")).not.toContain("retry-memory-");
		expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("cancel retry")]);

		fx.pausePreparation();
		await session.prompt("resume cancelled retry");
		await session.waitForIdle();
		fx.expectPrompt(0, "retry-memory-3", /retry-memory-[12]/);
	});

	it("declines a source-base change after preparation without partially committing memory or context", async () => {
		const fx = await setupMemory("hindsight", attempt => `commit-memory-${attempt}`, true);
		const prepare = fx.agent.prepareQueuedMessages;
		if (!prepare) throw new Error("Session queue preparation was not installed");
		fx.agent.prepareQueuedMessages = async (messages, signal, queue) => {
			const preparation = await prepare(messages, signal, queue);
			await session.setActiveToolsByName(["new_tool"]);
			return preparation;
		};
		await session.steer("changed before commit");
		await session.waitForIdle();
		expect(fx.requests).toEqual([]);
		expect(userOrCustom(fx.delivered)).toEqual([]);
		expect(session.systemPrompt.join("\n")).not.toMatch(/commit-memory-|policy:changed before commit/);
		expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("changed before commit")]);

		fx.agent.prepareQueuedMessages = prepare;
		await session.prompt("resume commit");
		await session.waitForIdle();
		expect(fx.toolsAt(0)).toEqual(["new_tool"]);
		fx.expectPrompt(0, "commit-memory-2", "commit-memory-1");
	});

	it.each(["memory lookup", "prompt rebuild", "extension hook", "extension hook after rebuild"] as const)(
		"does not apply late policy or context after abort during %s",
		async phase => {
			const held = gate();
			const { agent, requests, delivered, pausePreparation } = setup(
				undefined,
				phase === "prompt rebuild" || phase === "extension hook after rebuild"
					? async () => {
							if (phase === "prompt rebuild") await held.pause();
							return { systemPrompt: [...BASE, "rebuilt cancelled memory"] };
						}
					: undefined,
			);
			if (phase === "extension hook" || phase === "extension hook after rebuild") pausePreparation(held.pause);
			const backend: MemoryBackend = {
				id: "mnemopi",
				async start() {},
				async buildDeveloperInstructions() {
					return "";
				},
				async clear() {},
				async enqueue() {},
				async beforeAgentStartPrompt() {
					if (phase === "memory lookup") await held.pause();
					return { context: "memory from cancelled work", commit: () => true };
				},
			};
			vi.spyOn(memoryBackend, "resolveMemoryBackend").mockResolvedValue(backend);
			await session.steer("cancel memory preparation");
			await held.started.promise;
			const abort = session.abort();
			held.release.resolve();
			await abort;
			expect(requests).toEqual([]);
			expect(userOrCustom(delivered)).toEqual([]);
			expect(session.systemPrompt).toEqual(BASE);
			expect(agent.peekSteeringQueue()).toMatchObject([queued("cancel memory preparation")]);
		},
	);

	it("does not commit an ordinary prompt's stale policy after abort during preparation", async () => {
		const { requests, interrupt } = setup();
		await interrupt(() => session.prompt("cancel ordinary"));
		expect(requests).toEqual([]);
		expect(session.systemPrompt).toEqual(BASE);
	});

	it("prepares a steer after a running tool settles, not on subsequent tool iterations", async () => {
		const held = gate();
		const { agent, requests, events, delivered } = setup([
			{ content: [{ type: "toolCall", name: "work", arguments: {} }] },
			{ content: [{ type: "toolCall", name: "work", arguments: {} }] },
			{ content: ["finished"] },
		]);
		let calls = 0;
		agent.setTools([
			tool("work", async () => {
				if (calls++ === 0) await held.pause();
			}),
		]);
		const prompt = session.prompt("initial work");
		await held.started.promise;
		await session.steer("changed work");
		held.release.resolve();
		await prompt;
		await session.waitForIdle();
		expect(events.map(event => event.prompt)).toEqual(["initial work", "changed work"]);
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:initial work", "independent policy"],
			[...BASE, "policy:changed work", "independent policy"],
			[...BASE, "policy:changed work", "independent policy"],
		]);
		expect(customOf(delivered, "prepared-context")).toMatchObject([
			{ content: "context:initial work" },
			{ content: "context:changed work" },
		]);
	});

	/** Holds every model call after the first; `onFirstCall` runs inside the first call's hook. */
	function holdSecondModelCall(agent: Agent, onFirstCall: () => Promise<void> = async () => {}) {
		const held = gate();
		let calls = 0;
		const remove = agent.addBeforeModelCallHook(async () => {
			if (calls++ === 0) return onFirstCall();
			if (calls === 2) held.started.resolve();
			await held.release.promise;
		});
		return { ...held, remove };
	}

	it.each(["steering", "followUp"] as const)(
		"withdraws %s input already dequeued for the next model call when interrupted",
		async queue => {
			const { agent, delivered } = setup();
			const image: ImageContent = { type: "image", mimeType: "image/png", data: "AAAA" };
			const enqueue = (text: string) =>
				queue === "steering" ? session.steer(text, [image]) : session.followUp(text, [image]);
			// Queued during the first call, dequeued when it ends, held before the transcript records it.
			const held = holdSecondModelCall(agent, () => enqueue("dequeued input"));
			const ends: AgentMessage[][] = [];
			session.subscribe(event => {
				if (event.type === "agent_end") ends.push(event.messages);
			});
			const run = session.prompt("first task");
			await held.started.promise;
			expect([...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()]).toEqual([]);
			await enqueue("queued after");

			const restored = session.clearQueue({ forInterrupt: true });
			const abort = session.abort();
			held.release.resolve();
			await abort;
			await run;
			held.remove();

			// Neither the aborted turn, a requeue, nor the run's agent_end records it or its context.
			expect(ends).not.toEqual([]);
			expect(
				[...delivered, ...ends.flat()].filter(message =>
					/dequeued input|queued after/.test(JSON.stringify(message)),
				),
			).toEqual([]);
			// The input dequeued first is restored first.
			expect(restored).toEqual({
				steering: [],
				followUp: [],
				[queue]: [
					{ text: "dequeued input", images: [image], richText: ["dequeued input"] },
					{ text: "queued after", images: [image], richText: ["queued after"] },
				],
			});
			expect(agent.hasQueuedMessages()).toBe(false);
			expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
		},
	);

	it("withdraws dequeued steering and follow-up into their own queues when interrupted", async () => {
		const { agent, delivered } = setup();
		const held = holdSecondModelCall(agent);
		// Queued as the first response yields, so one yield-point drain dequeues both.
		agent.setOnBeforeYield(async () => {
			agent.setOnBeforeYield(undefined);
			await session.steer("dequeued steer");
			await session.followUp("dequeued follow-up");
		});
		const run = session.prompt("first task");
		await held.started.promise;
		expect([...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()]).toEqual([]);

		const restored = session.clearQueue({ forInterrupt: true });
		const abort = session.abort();
		held.release.resolve();
		await abort;
		await run;
		held.remove();

		expect(delivered.filter(message => JSON.stringify(message).includes("dequeued"))).toEqual([]);
		expect(restored).toEqual({
			steering: [{ text: "dequeued steer", images: undefined, richText: ["dequeued steer"] }],
			followUp: [{ text: "dequeued follow-up", images: undefined, richText: ["dequeued follow-up"] }],
		});
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("leaves input dequeued for the next model call to the continuing run on a plain queue clear", async () => {
		const { agent, delivered } = setup();
		const held = holdSecondModelCall(agent, () => session.steer("dequeued input"));
		const run = session.prompt("first task");
		await held.started.promise;

		// Alt+Up only takes back what is still queued; the run keeps the batch it already took.
		expect(session.clearQueue()).toEqual({ steering: [], followUp: [] });
		held.release.resolve();
		await run;
		held.remove();

		expect(delivered.filter(message => message.role === "user")).toMatchObject(
			["first task", "dequeued input"].map(queued),
		);
	});

	it.each([
		{
			label: "an IRC wake's",
			reason: "wake",
			start: () =>
				session.deliverIrcMessage({ id: "irc-1", from: "Peer", to: MAIN_AGENT_ID, body: "ping", ts: Date.now() }),
		},
		{
			label: "a turn-triggering custom message's",
			reason: "wake",
			// An extension's `sendMessage` does not await the send.
			start: () =>
				session.sendCustomMessage(
					{ customType: "card", content: "card text", display: true, attribution: "agent" },
					{ triggerTurn: true },
				),
		},
		{ label: "a typed prompt's", reason: "prompt", start: () => session.prompt("task") },
	])(
		"cancels both a hidden next-turn prompt's setup and $label setup when they run at once",
		async ({ reason, start }) => {
			const { events, pausePreparation } = setup();
			const firstEntered = Promise.withResolvers<void>();
			const bothEntered = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			// The first two preparations are held; anything after the abort runs through.
			pausePreparation(() => {
				if (events.length === 1) firstEntered.resolve();
				if (events.length === 2) bothEntered.resolve();
				return events.length > 2 ? Promise.resolve() : held.promise;
			});
			const started = start();
			// A build that prepares no turn for the message sends it at once. An IRC wake starts its turn once the idle
			// delivery window closes, which waitForIdle() waits out, as it waits out such a build's turn.
			await Promise.race([firstEntered.promise, started.then(() => session.waitForIdle())]);
			// While that turn is prepared, a hidden next-turn message starts a prompt of its own, whose setup runs as well.
			await session.sendCustomMessage(
				{ customType: "nudge", content: "carry on", display: false, attribution: "agent" },
				{ deliverAs: "nextTurn", triggerTurn: true },
			);
			const bothPreparing = await settlesWithin(bothEntered.promise);

			const abortSettled = await settlesWithin(session.abort());
			// A prompt still in setup is not a run waitForIdle() waits for, so the call that started it is asked too.
			const startSettled = await settlesWithin(started);
			// An IRC message the abort hands back wakes a turn of its own once the idle delivery window closes, on a timer
			// no count of macrotask turns covers: wait for that window first.
			if (await holdsWithin(() => session.ircWakesPending)) {
				await until(() => !session.ircWakesPending, "the handed-back message's delivery window to close");
			}
			const idleSettled = await settlesWithin(session.waitForIdle());
			held.resolve();
			await started;
			await session.waitForIdle();

			expect(events.slice(0, 2).map(event => event.reason)).toEqual([reason, "prompt"]);
			expect({ bothPreparing, abortSettled, startSettled, idleSettled }).toEqual({
				bothPreparing: true,
				abortSettled: true,
				startSettled: true,
				idleSettled: true,
			});
		},
		15_000,
	);

	it.each([false, true])("gives an admitted prompt the turn during wake preparation (IRC: %s)", async irc => {
		const { requests, delivered, pausePreparation } = setup(undefined, undefined, { policy: false });
		const held = gate();
		// Only the wake is held, not the prompt that takes its delivery.
		pausePreparation(async () => {
			pausePreparation();
			await held.pause();
		});
		const body = "background result";
		session.yieldQueue.register<string>("held-result", {
			build: ([content]) => ({
				role: "custom",
				customType: "held-result",
				content,
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		if (irc) {
			await session.deliverIrcMessage({
				id: "irc-1",
				from: "Peer",
				to: MAIN_AGENT_ID,
				body: "ping",
				ts: Date.now(),
			});
			await held.started.promise;
		}
		let settlements = 0;
		const receipt = session.yieldQueue.enqueueWithReceipt("held-result", body).finally(() => settlements++);
		await held.started.promise;
		const prompted = session.prompt("client prompt");
		const admitted = session.hasAdmittedSubmission;
		held.release.resolve();

		expect(await prompted).toBe(true);
		await receipt;
		await session.waitForIdle();
		expect(admitted).toBe(true);
		expect(requests).toHaveLength(1);
		expect(settlements).toBe(1);
		expect(
			delivered.flatMap(message =>
				message.role === "custom" && (message.customType === "irc:incoming" || message.customType === "held-result")
					? [message.customType]
					: message.role === "user" && message.attribution !== "agent"
						? ["client"]
						: [],
			),
		).toEqual(irc ? ["irc:incoming", "held-result", "client"] : ["held-result", "client"]);
	});

	it("ends an IRC wake's setup at an abort during its work-pool wait without waiting out MCP discovery, and keeps the message", async () => {
		const { events, delivered } = setup();
		const yieldSettled = Promise.withResolvers<void>();
		// A pooled-turn yield transition is in flight when the message lands.
		const yieldWait = vi.spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => yieldSettled.promise);
		// MCP discovery is still running for the wake's turn, and done for any turn after it.
		const discovery = Promise.withResolvers<void>();
		vi.spyOn(session, "startPendingMCPDiscovery").mockReturnValueOnce(discovery.promise).mockReturnValue(undefined);
		try {
			await session.deliverIrcMessage({
				id: "irc-1",
				from: "Peer",
				to: MAIN_AGENT_ID,
				body: "ping",
				ts: Date.now(),
			});
			await until(
				() => yieldWait.mock.calls.length > 0,
				"the wake to reach its work-pool wait after the delivery window",
			);

			const aborted = session.abort();
			yieldSettled.resolve();
			const abortSettled = await settlesWithin(aborted);
			// A setup the abort missed waits for discovery, up to its turn wait, before it finds itself superseded and
			// hands the message back; one the abort ended hands it back at once, for a wake of its own once the idle
			// delivery window closes.
			const handedBack = await holdsWithin(() => session.ircWakesPending);
			expect({ abortSettled, handedBack }).toEqual({ abortSettled: true, handedBack: true });
		} finally {
			discovery.resolve();
		}
		await session.waitForIdle();

		// The cancelled wake never reached the handlers; the message woke a turn of its own after the abort.
		expect(events.map(event => event.reason)).toEqual(["wake"]);
		expect(customOf(delivered, "irc:incoming")).toHaveLength(1);
	});
});
