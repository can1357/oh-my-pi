import { afterAll, afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, Usage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentMetricsSummary, AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentCostSnapshot } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub-projection";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const root = path.resolve("sessions", "root.jsonl");
const artifacts = path.resolve("sessions", "root");

function usage(cost: number): Usage {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function assistant(model: Model, cost: number, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Reviewed the implementation" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: usage(cost),
		stopReason: "stop",
		timestamp,
	};
}

function liveSession(manager: SessionManager, model: Model, modelRegistry: ModelRegistry): AgentSession {
	return new AgentSession({
		agent: new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
	});
}

function ref(id: string, overrides: Partial<AgentRef> & { cost?: number } = {}): AgentRef {
	const { cost, ...rest } = overrides;
	const metrics: AgentMetricsSummary | undefined =
		cost === undefined ? undefined : { tokens: 1, requests: 1, tools: 0, cost, durationMs: 0 };
	return {
		id,
		displayName: id,
		kind: "sub",
		status: "parked",
		session: null,
		sessionFile: path.join(artifacts, `${id}.jsonl`),
		generation: 0,
		createdAt: 0,
		lastActivity: 0,
		history: metrics ? { metrics } : undefined,
		...rest,
	};
}

function costFor(refs: AgentRef[], observers?: SessionObserverRegistry, rootSessionId?: string) {
	const args = {
		refs,
		observers,
		rootSessionFile: root,
		rootSessionId,
		sessionCosts: new WeakMap<object, AgentCostSnapshot>(),
	};
	return () => sumSubagentTreeCost(args);
}

function registerWorker(
	registry: AgentRegistry,
	lifecycle: AgentLifecycleManager,
	session: AgentSession,
	revive: () => Promise<AgentSession> = async () => {
		throw new Error("worker should remain parked");
	},
) {
	const worker = registry.register({
		id: "Worker",
		displayName: "Worker",
		kind: "sub",
		session,
		sessionFile: path.join(artifacts, "Worker.jsonl"),
		status: "idle",
	});
	lifecycle.adopt(worker.id, { idleTtlMs: 0, revive }, worker);
	return worker;
}

const ROOT_SESSION_ID = "root-session";

/** {@link ref} whose record names `rootSessionId` as its main session, as the executor writes it at spawn. */
function rooted(id: string, rootSessionId: string, overrides: Partial<AgentRef> & { cost?: number } = {}): AgentRef {
	const base = ref(id, overrides);
	return { ...base, history: { ...base.history, rootSessionId } };
}

/** Observers that saw one progress frame of each `[id, cost]` run, as this session's TUI observer does. */
function observing(runs: readonly (readonly [string, number])[]): SessionObserverRegistry {
	const observers = new SessionObserverRegistry();
	const listeners: ((data: unknown) => void)[] = [];
	observers.subscribeToEventBus(
		{
			on: (channel, listener) => {
				if (channel === "task:subagent:progress") listeners.push(listener);
				return () => {};
			},
		},
		{ on: () => () => {} },
	);
	for (const [id, cost] of runs) {
		const frame = {
			index: 0,
			agent: "task",
			agentSource: "bundled",
			task: "t",
			progress: { id, tokens: 1, requests: 1, toolCount: 0, cost, durationMs: 0 },
		};
		for (const listener of listeners) listener(frame);
	}
	return observers;
}

describe("sumSubagentTreeCost", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});
	it("sums the root's subagent tree and nothing outside it", () => {
		const main = (id: string) => ref(id, { kind: "main", sessionFile: root, cost: 10 });
		const advisor = (parentId: string, cost: number, folder = artifacts) =>
			ref(`${parentId}/advisor`, {
				kind: "advisor",
				parentId,
				sessionFile: path.join(folder, "__advisor.jsonl"),
				cost,
			});
		const cost = costFor([
			main("Main"),
			main("acp:root"),
			ref("A", { cost: 0.1 }),
			ref("A.B", { parentId: "A", sessionFile: path.join(artifacts, "A", "A.B.jsonl"), cost: 0.02 }),
			advisor("A", 0.003, path.join(artifacts, "A")),
			advisor("Main", 5),
			advisor("acp:root", 5),
			ref("Old", { sessionFile: path.resolve("sessions", "old", "Old.jsonl"), cost: 7 }),
			ref("Stray", { sessionFile: null, cost: 9 }),
		]);
		expect(cost().cost).toBeCloseTo(0.123, 10);
	});

	it("prefers live observer progress over persisted history", () => {
		const observers = new SessionObserverRegistry();
		const bus = new EventTarget();
		observers.subscribeToEventBus(
			{
				on: (channel, listener) => {
					const handler = (event: Event) => listener((event as CustomEvent).detail);
					bus.addEventListener(channel, handler);
					return () => bus.removeEventListener(channel, handler);
				},
			},
			{ on: () => () => {} },
		);
		bus.dispatchEvent(
			new CustomEvent("task:subagent:progress", {
				detail: {
					index: 0,
					agent: "task",
					agentSource: "bundled",
					task: "t",
					progress: { id: "A", tokens: 5, requests: 2, toolCount: 1, cost: 0.25, durationMs: 100 },
				},
			}),
		);
		const cost = costFor([ref("A", { status: "running", cost: 0.1 })], observers);
		expect(cost().cost).toBeCloseTo(0.25);
	});

	it("counts a parked subagent by the main session its record names, with no observer row and no transcript", () => {
		// Regression: a subagent that ran without a transcript leaves the subagent tree's cost once nothing observes it
		// (RPC and ACP never do, the TUI only while its row lasts); or an agent of another main session counts because
		// this session's observer saw it run.
		const cost = costFor(
			[
				// The record names this main session: it counts with no observer row, whatever its transcript is (none,
				// as here, or a temporary lease in a `--no-session` run).
				rooted("InMemory", ROOT_SESSION_ID, { sessionFile: null, cost: 0.5 }),
				// The record names another main session: it stays out, though this session's observer saw it.
				rooted("Elsewhere", "previous-session", { sessionFile: null, cost: 4 }),
				// Records with no main session (restored from transcripts written before records named one): the
				// transcript decides, inside the root's tree or not.
				ref("Restored", { cost: 0.1 }),
				ref("Stray", { sessionFile: path.resolve("sessions", "old", "Stray.jsonl"), cost: 8 }),
				// No main session and no transcript: it counts while this session's observer tracks it.
				ref("Unnamed", { sessionFile: null }),
			],
			observing([
				["Elsewhere", 4],
				["Unnamed", 0.025],
			]),
			ROOT_SESSION_ID,
		);
		expect(cost().cost).toBeCloseTo(0.625, 10);
	});

	it("counts a main-kind helper session that names this root, and its subagents, outside the transcript tree", () => {
		// Regression (#21715): a security scan runs as a `main` session whose tree sits in the security store.
		const scanDir = path.resolve("security", "sessions");
		const cost = costFor(
			[
				ref("Main", { kind: "main", sessionFile: root, cost: 10 }),
				rooted("Security-scan", ROOT_SESSION_ID, {
					kind: "main",
					sessionFile: path.join(scanDir, "scan.jsonl"),
					cost: 0.5,
				}),
				rooted("Reviewer", ROOT_SESSION_ID, {
					parentId: "Security-scan",
					sessionFile: path.join(scanDir, "scan", "Reviewer.jsonl"),
					cost: 0.25,
				}),
				// Another session's scan stays a separate root.
				rooted("Security-old", "previous-session", {
					kind: "main",
					sessionFile: path.join(scanDir, "old.jsonl"),
					cost: 3,
				}),
			],
			undefined,
			ROOT_SESSION_ID,
		);
		expect(cost().cost).toBeCloseTo(0.75, 10);
	});

	it("keeps cumulative direct billing across changing tails and compaction without scanning session statistics", async () => {
		const auth = await AuthStorage.create(":memory:");
		const sessions: AgentSession[] = [];
		try {
			const models = new ModelRegistry(auth, undefined, { cacheDbPath: ":memory:" });
			const model = models.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
			if (!model) throw new Error("Expected a bundled model");
			const parentManager = SessionManager.inMemory();
			parentManager.appendMessage({ role: "user", content: "review", timestamp: 1 });
			const ownerParent = parentManager.appendMessage(assistant(model, 0.6, 2));
			const parent = liveSession(parentManager, model, models);
			const childManager = SessionManager.inMemory();
			childManager.appendMessage(assistant(model, 0.2, 2));
			const child = liveSession(childManager, model, models);
			sessions.push(parent, child);
			const statsReads = sessions.map(session => spyOn(session, "getSessionStats"));
			const cost = costFor(
				[
					ref("Parent", { session: parent, status: "running" }),
					ref("Child", { parentId: "Parent", session: child, status: "running" }),
					ref("ChildAlias", { session: child, status: "running" }),
				],
				new SessionObserverRegistry(),
			);
			expect(cost().cost).toBeCloseTo(0.8);
			const tail = assistant(model, 0, 3);
			parent.agent.appendMessage(tail);
			for (let i = 0; i < 3; i++) {
				tail.usage.output++;
				expect(cost().cost).toBeCloseTo(0.8);
			}
			parentManager.appendMessage({
				...assistant(model, 0, 3),
				content: [{ type: "toolCall", id: "nested-task", name: "task", arguments: {} }],
				stopReason: "toolUse",
			});
			parentManager.appendMessage({
				role: "toolResult",
				toolCallId: "nested-task",
				toolName: "task",
				content: [{ type: "text", text: "child result" }],
				details: { usage: usage(99) },
				isError: false,
				timestamp: 4,
			});
			const retained = parentManager.appendMessage(assistant(model, 0.4, 5));
			parentManager.appendCompaction("Earlier work", undefined, retained, 100, { tokensAfter: 15 });
			parent.agent.replaceMessages(parentManager.buildSessionContext().messages);
			expect(cost().cost).toBeCloseTo(1.2);
			parentManager.appendModelUsage(
				{
					purpose: "task-completion-probe",
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: usage(0.05),
					stopReason: "stop",
				},
				{ sessionId: parentManager.getSessionId(), parentId: ownerParent },
			);
			expect(parentManager.getBranch().some(entry => entry.type === "model_usage")).toBe(false);
			expect(cost().cost).toBeCloseTo(1.25);
			for (const reads of statsReads) expect(reads).not.toHaveBeenCalled();
		} finally {
			await Promise.all(sessions.map(session => session.dispose()));
			auth.close();
		}
	});

	it("uses the final parked charge and replaces it when the same agent resumes", async () => {
		const auth = await AuthStorage.create(":memory:");
		const registry = new AgentRegistry();
		const lifecycle = new AgentLifecycleManager(registry);
		let resumed: AgentSession | undefined;
		try {
			const models = new ModelRegistry(auth, undefined, { cacheDbPath: ":memory:" });
			const model = models.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
			if (!model) throw new Error("Expected a bundled model");
			const manager = SessionManager.inMemory();
			manager.appendMessage(assistant(model, 0.6, 1));
			const session = liveSession(manager, model, models);
			const worker = registerWorker(registry, lifecycle, session, async () => {
				const resumedManager = SessionManager.inMemory();
				resumedManager.appendMessage(assistant(model, 1.3, 3));
				resumed = liveSession(resumedManager, model, models);
				return resumed;
			});
			const cost = costFor([worker]);
			expect(cost().cost).toBeCloseTo(0.6);
			manager.appendMessage(assistant(model, 0.4, 2));
			await lifecycle.park(worker.id);
			expect(worker.session).toBeNull();
			expect(worker.history?.metrics).toBeUndefined();
			expect(worker.history?.directCost).toBe(1);
			expect(cost().cost).toBeCloseTo(1);

			await lifecycle.ensureLive(worker.id);
			expect(worker.status).toBe("idle");
			expect(cost().cost).toBeCloseTo(1.3);
		} finally {
			await lifecycle.dispose();
			await resumed?.dispose();
			auth.close();
		}
	});

	it("rolls AI credits up from live and parked children, leaving the root out", async () => {
		const auth = await AuthStorage.create(":memory:");
		const registry = new AgentRegistry();
		const lifecycle = new AgentLifecycleManager(registry);
		try {
			const models = new ModelRegistry(auth, undefined, { cacheDbPath: ":memory:" });
			const model = models
				.getAll()
				.find(candidate => candidate.provider === "github-copilot" && candidate.api === "anthropic-messages");
			if (!model) throw new Error("Expected a bundled Copilot Messages model");
			const billed = (nano?: number): AssistantMessage => ({
				...assistant(model, 0.1, 1),
				usage: { ...usage(0.1), ...(nano === undefined ? { aiuMissing: true } : { aiu: { nano } }) },
			});
			const manager = SessionManager.inMemory();
			manager.appendMessage(billed(2_000_000_000));
			// No billing frame arrived: the tree's credits become a lower bound.
			manager.appendMessage(billed());
			const worker = registerWorker(registry, lifecycle, liveSession(manager, model, models));
			const cost = costFor([
				worker,
				ref("Earlier", { history: { directAiu: { nano: 500_000_000, unknownCalls: 0 } } }),
				ref("Main", { kind: "main", sessionFile: root, history: { directAiu: { nano: 9e9, unknownCalls: 3 } } }),
			]);
			const expected = { nano: 2_500_000_000, unknownCalls: 1 };
			expect(cost().aiu).toEqual(expected);
			// Parking disposes the live session; the park-time snapshot keeps its credits.
			await lifecycle.park(worker.id);
			expect(worker.session).toBeNull();
			expect(cost().aiu).toEqual(expected);
		} finally {
			await lifecycle.dispose();
			auth.close();
		}
	});
});
