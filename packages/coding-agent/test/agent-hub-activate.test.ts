/**
 * Hub Enter contract: activating a non-remote agent row delegates to the
 * `focusAgent` dep (session focus proxy) and closes the hub on success; a
 * focus failure keeps the hub open and surfaces the error as a notice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, Usage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import {
	type AgentMetrics,
	aggregateMetrics,
	hubFallbackStatsSession,
	hubRowMetrics,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub-projection";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentRecordLike } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { visitEntriesFromFileStream } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type HubProps, type MountedHub, mountAgentHub } from "./helpers/agent-hub";

const AGENT_ID = "Worker";
const TEST_CWD = path.resolve("agent-hub-cwd");
const CREATED_AT = "2026-07-30T01:13:37.835Z";
const STUB_SESSION = { subscribe: () => () => {} } as unknown as AgentSession;

/** A persisted subagent session file; entries chain parent → child after the header. */
function childJsonl(
	id: string,
	entries: object[] = [{ type: "session_init", systemPrompt: "system", task: "work", tools: ["read"] }],
	timestamp = CREATED_AT,
): string {
	return [
		{ type: "session", version: 3, id, timestamp, cwd: TEST_CWD },
		...entries.map((entry, i) => ({ id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp, ...entry })),
	]
		.map(entry => JSON.stringify(entry))
		.join("\n");
}

function billedUsage(cost: number): Usage {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function assistantTurn(model: Model, cost: number, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "work completed" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: billedUsage(cost),
		stopReason: "stop",
		timestamp,
	};
}

function subAgent(id: string, overrides: Partial<RegisterInput> = {}): RegisterInput {
	return {
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		session: STUB_SESSION,
		sessionFile: null,
		status: "running",
		...overrides,
	};
}

function mount(agents: AgentRegistry, props: Partial<HubProps<AgentRecordLike>> = {}): MountedHub {
	return mountAgentHub({
		...createAgentHubRuntime({ settings: Settings.isolated(), registry: agents, sessionFile: props.sessionFile }),
		registry: agents,
		irc: new IrcBus(agents),
		focusAgent: async () => {},
		...props,
	});
}

/** Mounts a hub over `main.jsonl` whose subagent files (relative to `main/`) are written first. */
async function persistedHub(dir: string, files: Record<string, string>, mtimes: Record<string, Date> = {}) {
	const sessionFile = path.join(dir, "main.jsonl");
	await Bun.write(sessionFile, "");
	for (const name in files) {
		const file = path.join(dir, "main", name);
		await Bun.write(file, files[name]!);
		if (mtimes[name]) await fs.utimes(file, mtimes[name], mtimes[name]);
	}
	const agents = new AgentRegistry();
	const hub = mount(agents, { sessionFile });
	await hub.handle.persistedReady;
	return { hub, agents };
}

const ROSTER_ENTRY_PATTERN = /^(❯| ) (?:(?:(?:│ {3}| {4})*)(?:├── |└── ))?(\S+) (\S+)/u;

function rosterCells(hub: MountedHub): (string | undefined)[] {
	return hub.lines().map(raw => {
		const line = Bun.stripANSI(raw);
		if (!line.startsWith("│ ")) return undefined;
		const divider = line.indexOf("│", Math.max(2, Math.floor(line.length / 3)));
		return divider < 0 ? undefined : line.slice(2, Math.max(2, divider - 1));
	});
}

const rosterId = (cell: string | undefined) => (cell ? ROSTER_ENTRY_PATTERN.exec(cell)?.[3] : undefined);

function renderedRosterEntry(hub: MountedHub, id: string): string {
	const cells = rosterCells(hub);
	const start = cells.findIndex(cell => rosterId(cell) === id);
	expect(start).toBeGreaterThanOrEqual(0);
	const entry: string[] = [];
	for (let i = start; i < cells.length; i++) {
		const cell = cells[i];
		if (cell === undefined || cell.trim().length === 0 || (i > start && ROSTER_ENTRY_PATTERN.test(cell))) break;
		entry.push(cell.trimEnd());
	}
	return entry.join("\n");
}

describe("Agent hub Enter activation", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterEach(() => {
		resetSettingsForTest();
	});

	it.each([
		["a running agent and closes the hub", "running", STUB_SESSION],
		// Focus revives a killed agent instead of opening a read-only transcript.
		["a killed agent", "aborted", null],
	] as const)("Enter focuses %s", async (_case, status, session) => {
		const agents = new AgentRegistry();
		agents.register(subAgent(AGENT_ID, { status, session }));
		const focusAgent = vi.fn(async (_id: string) => {});
		const openTranscript = vi.fn();
		const done = Promise.withResolvers<void>();
		const onDone = vi.fn(() => done.resolve());
		const hub = mount(agents, { focusAgent, openTranscript, onDone });

		hub.press("enter");
		await done.promise; // activation is fire-and-forget async; onDone signals completion

		expect(focusAgent.mock.calls).toEqual([[AGENT_ID]]);
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(openTranscript).not.toHaveBeenCalled();
		hub.dispose();
	});

	it("a focus failure keeps the hub open and shows the error as a notice", async () => {
		const message = 'Agent "X" is aborted and cannot be revived';
		const agents = new AgentRegistry();
		agents.register(subAgent(AGENT_ID));
		const onDone = vi.fn();
		const hub = mount(agents, { focusAgent: () => Promise.reject(new Error(message)), onDone });

		hub.press("enter");
		// The rejection lands after the activation's microtasks: wait for the notice to paint.
		for (let i = 0; i < 20 && !hub.text().includes(message); i++) await Promise.resolve();

		expect(onDone).not.toHaveBeenCalled();
		expect(hub.text()).toContain(message);
		hub.dispose();
	});

	it("lists persisted subagent session files and their nested lineage after restart", async () => {
		using tempDir = TempDir.createSync("@omp-agent-hub-persisted-");
		const { hub, agents } = await persistedHub(tempDir.path(), {
			"Worker.jsonl": childJsonl("worker"),
			"Worker/Child.jsonl": childJsonl("child"),
		});

		expect(renderedRosterEntry(hub, "Worker")).toContain("○ Worker");
		expect(agents.get("Worker")).toMatchObject({
			sessionFile: path.join(tempDir.path(), "main", "Worker.jsonl"),
			parentId: "Main",
		});
		expect(agents.get("Child")?.parentId).toBe("Worker");
		hub.press("t");
		expect(renderedRosterEntry(hub, "Child")).toContain("└── ○ Child");
		hub.dispose();
	});

	it("shows where an external agent runs in its row and inspector", () => {
		const agents = new AgentRegistry();
		agents.register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "external",
			parentId: "Main",
			session: null,
			sessionFile: null,
			status: "running",
			execution: { backend: "queue", jobId: "job-7", machine: "gpu-1" },
		});
		const hub = mountAgentHub({
			...createAgentHubRuntime({ settings: Settings.isolated(), registry: agents }),
			registry: agents,
			irc: new IrcBus(agents),
		});

		expect(renderedRosterEntry(hub, AGENT_ID)).toContain("gpu-1");
		expect(hub.text()).toContain("Runs on queue job job-7 on gpu-1");
		expect(hub.text()).toContain("Outside this workspace · not attributable");
		hub.dispose();
	});

	it("ranks restored subagents by recency rather than readdir order", async () => {
		using tempDir = TempDir.createSync("@omp-agent-hub-persisted-order-");
		// Alphabetical readdir order (Aaa, Bbb, Ccc) is the reverse of recency.
		const ids = ["Aaa", "Bbb", "Ccc"];
		const { hub } = await persistedHub(
			tempDir.path(),
			Object.fromEntries(ids.map(id => [`${id}.jsonl`, childJsonl(id)])),
			Object.fromEntries(ids.map((id, hour) => [`${id}.jsonl`, new Date(Date.UTC(2026, 6, 30, hour + 1))])),
		);

		expect(rosterCells(hub).map(rosterId).filter(Boolean)).toEqual(["Ccc", "Bbb", "Aaa"]);
		hub.dispose();
	});

	it("stops persisted discovery when the Hub is disposed", async () => {
		using tempDir = TempDir.createSync("@omp-agent-hub-disposed-scan-");
		const sessionFile = path.join(tempDir.path(), "main.jsonl");
		await Bun.write(sessionFile, "");
		await Bun.write(path.join(tempDir.path(), "main", "Worker.jsonl"), "");
		const agents = new AgentRegistry();
		const hub = mount(agents, { sessionFile });

		hub.dispose();
		await hub.handle.persistedReady;

		expect(agents.get("Worker")).toBeUndefined();
	});

	it("restores saved task metadata, timestamps, model role, usage, spend, and tool totals", async () => {
		using tempDir = TempDir.createSync("@omp-agent-hub-persisted-metadata-");
		const lastActivity = new Date("2026-07-30T01:15:00.000Z");
		const task =
			"Complete the assignment below, thoroughly:\n\n# Target\nInspect dependency boundaries and report unsafe coupling.\n\n# Change\nRead the implementation.";
		const toolCall = (name: string, args: Record<string, string>) => ({
			type: "toolCall",
			id: `${name}-call`,
			name,
			arguments: args,
		});
		const scout = childJsonl(
			"scout-session",
			[
				// Historical concrete overrides did not persist a model-role field.
				{ type: "model_change", model: "openai-codex/gpt-5.6-luna" },
				{
					type: "session_init",
					systemPrompt: `base prompt\n\nROLE\n====\n${getBundledAgent("scout")?.systemPrompt}`,
					task: "Inspect persisted telemetry.",
					tools: ["read", "grep"],
				},
				{
					type: "message",
					timestamp: lastActivity.toISOString(),
					message: {
						role: "assistant",
						timestamp: lastActivity.getTime(),
						content: [toolCall("read", { path: "src/a.ts" }), toolCall("grep", { pattern: "needle" })],
						usage: {
							input: 100,
							output: 25,
							cacheRead: 200,
							cacheWrite: 10,
							totalTokens: 335,
							cost: { input: 0.01, output: 0.1, cacheRead: 0.01, cacheWrite: 0.003, total: 0.123 },
						},
					},
				},
			],
			"2026-07-30T01:13:30.000Z",
		);
		const { hub, agents } = await persistedHub(
			tempDir.path(),
			{
				"Worker.jsonl": childJsonl("worker-session", [
					{ type: "session_init", systemPrompt: "system", task, tools: ["read"] },
				]),
				"Scout.jsonl": scout,
			},
			{ "Worker.jsonl": lastActivity, "Scout.jsonl": lastActivity },
		);

		expect(agents.get("Worker")).toMatchObject({
			activity: "Inspect dependency boundaries and report unsafe coupling.",
			createdAt: Date.parse(CREATED_AT),
			lastActivity: lastActivity.getTime(),
			status: "parked",
		});
		const workerEntry = renderedRosterEntry(hub, "Worker");
		expect(workerEntry).toContain("Inspect dependency boundaries and report unsafe coupling.");
		expect(workerEntry.replace(/\s+/g, " ")).toContain("usage ·");
		expect(workerEntry).not.toContain("$0.000");
		const scoutEntry = renderedRosterEntry(hub, "Scout").replace(/\s+/g, " ");
		for (const part of ["SMOL", "$0.123", "1m30s", "1 req", "2 tools", "135 tok"]) expect(scoutEntry).toContain(part);
		expect(hub.text()).toContain("Read-only · 0 LoC");
		hub.dispose();
	});

	it("yields to a macrotask at the configured streaming threshold", async () => {
		vi.useFakeTimers();
		using tempDir = TempDir.createSync("@omp-agent-hub-responsive-");
		const sessionFile = path.join(tempDir.path(), "session.jsonl");
		const entry = JSON.stringify({
			type: "message",
			id: "entry",
			parentId: null,
			timestamp: "2026-07-30T01:13:30.000Z",
			message: { role: "user", content: [{ type: "text", text: "small" }] },
		});
		await Bun.write(sessionFile, `${entry}\n`.repeat(3));
		const thresholdVisited = Promise.withResolvers<void>();
		let complete = false;
		let yieldedBeforeComplete = false;
		let visited = 0;
		const visit = visitEntriesFromFileStream(
			sessionFile,
			() => {
				if (++visited !== 2) return;
				setTimeout(() => {
					if (!complete) yieldedBeforeComplete = true;
				}, 0);
				thresholdVisited.resolve();
			},
			{ yieldEveryBytes: 0, yieldEveryEntries: 2 },
		).finally(() => {
			complete = true;
		});
		try {
			await thresholdVisited.promise;
			vi.runOnlyPendingTimers();
			await visit;
			expect(visited).toBe(3);
			expect(yieldedBeforeComplete).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not generically revive active or tombstoned Vibe children copied by a post-exit fork", async () => {
		using tempDir = TempDir.createSync("@omp-agent-hub-vibe-fork-");
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		manager.appendModeChange("vibe");
		const lifecycle = { version: 1, ownerId: "Main", parentSessionId: manager.getSessionId() };
		for (const id of ["ActiveVibe", "KilledVibe"]) {
			manager.appendCustomEntry("vibe-session-lifecycle", {
				...lifecycle,
				action: "spawn",
				id,
				cli: "fast",
				agent: "sonic",
				childSessionFile: `${id}.jsonl`,
				createdAt: Date.now(),
			});
		}
		manager.appendCustomEntry("vibe-session-lifecycle", {
			...lifecycle,
			action: "tombstone",
			id: "KilledVibe",
			reason: "mode-exit",
		});
		manager.appendModeChange("none");
		await manager.ensureOnDisk();
		await manager.flush();
		const sourceArtifacts = manager.getSessionFile()!.slice(0, -6);
		await fs.mkdir(sourceArtifacts, { recursive: true });
		for (const id of ["ActiveVibe", "KilledVibe"])
			await fs.writeFile(path.join(sourceArtifacts, `${id}.jsonl`), "persisted child");
		await fs.writeFile(path.join(sourceArtifacts, "OrdinaryTask.jsonl"), childJsonl("OrdinaryTask"));
		const fork = (await manager.fork())!;
		await fs.cp(sourceArtifacts, fork.newSessionFile.slice(0, -6), { recursive: true });
		await manager.close();

		const agents = new AgentRegistry();
		const hub = mount(agents, { sessionFile: fork.newSessionFile });
		await hub.handle.persistedReady;

		expect(agents.get("ActiveVibe")).toBeUndefined();
		expect(agents.get("KilledVibe")).toBeUndefined();
		expect(agents.get("OrdinaryTask")?.status).toBe("parked");
		hub.dispose();
	});
});

describe("Agent hub data refresh coalescing", () => {
	const cleanups: (() => Promise<void> | void)[] = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.useRealTimers();
		vi.restoreAllMocks();
		IrcBus.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	function mounted(agents: AgentRegistry, props: Partial<HubProps<AgentRecordLike>> = {}): MountedHub {
		const hub = mount(agents, props);
		cleanups.push(() => hub.dispose());
		return hub;
	}

	it("coalesces a synchronous registry burst into one refresh of the rows", async () => {
		vi.useFakeTimers();
		const agents = new AgentRegistry();
		const observers = new SessionObserverRegistry();
		const hub = mounted(agents, { observers });
		await hub.handle.persistedReady;
		// Each refresh reads the observers' sessions once, and nothing else does. Registry reads do not count
		// refreshes: the first paint after registrations also reads the records once, to hand out name colours.
		const refreshes = vi.spyOn(observers, "getSessions");

		for (const id of ["BurstA", "BurstB", "BurstC"]) agents.register(subAgent(id));
		expect(hub.text()).not.toContain("BurstA");
		vi.advanceTimersByTime(99);
		expect(refreshes).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		const burstRefreshes = refreshes.mock.calls.length;
		expect(burstRefreshes).toBeGreaterThan(0);
		// Three registrations cost what one does: a single refresh.
		agents.register(subAgent("Single"));
		vi.advanceTimersByTime(100);
		expect(refreshes.mock.calls.length).toBe(burstRefreshes * 2);
		for (const id of ["BurstA", "BurstB", "BurstC"]) expect(hub.text()).toContain(id);
	});

	it("refreshes direct-session fallback stats on the age cadence, not paints or heartbeats", async () => {
		vi.useFakeTimers();
		const agents = new AgentRegistry();
		let inputTokens = 100;
		let assistantMessages = 1;
		const getSessionStats = vi.fn(() => ({
			sessionId: "sdk-agent",
			userMessages: 1,
			assistantMessages,
			toolCalls: 2,
			toolResults: 2,
			totalMessages: 6,
			tokens: {
				input: inputTokens,
				output: 50,
				reasoning: 0,
				cacheRead: 20,
				cacheWrite: 0,
				total: inputTokens + 70,
			},
			premiumRequests: 0,
			cost: 0.1,
		}));
		agents.register(
			subAgent("SdkAgent", {
				displayName: "SDK agent",
				session: { getSessionStats, subscribe: () => () => {} } as unknown as AgentSession,
			}),
		);
		const hub = mounted(agents);
		await hub.handle.persistedReady;
		for (let i = 0; i < 4; i++) hub.lines();
		expect(getSessionStats).toHaveBeenCalledTimes(1);
		expect(hub.text()).toContain("150 tok");

		inputTokens = 400;
		assistantMessages = 2;
		agents.setActivity("SdkAgent", "heartbeat");
		vi.advanceTimersByTime(4_999);
		expect(getSessionStats).toHaveBeenCalledTimes(1);
		expect(hub.text()).toContain("150 tok");
		vi.advanceTimersByTime(1);
		expect(getSessionStats).toHaveBeenCalledTimes(2);
		for (const part of ["450 tok", "2 req", "1/1", "measured"]) expect(hub.text()).toContain(part);
		expect(getSessionStats).toHaveBeenCalledTimes(2);
	});

	it("counts shared fallback session usage once across parent and descendant rows", () => {
		const agents = new AgentRegistry();
		const getSessionStats = vi.fn(() => ({
			tokens: { input: 100, output: 40, cacheRead: 10, cacheWrite: 10, total: 160 },
			assistantMessages: 1,
			toolCalls: 2,
			cost: 0.1,
			contextUsage: undefined,
		}));
		const session = { getSessionStats } as unknown as AgentSession;
		agents.register(subAgent("Parent", { parentId: undefined, session, status: "idle" }));
		agents.register(subAgent("Child", { parentId: "Parent", session, status: "idle" }));

		const rendered = mounted(agents).text();

		for (const part of ["150 tok", "1/2", "measured"]) expect(rendered).toContain(part);
		expect(getSessionStats).toHaveBeenCalledTimes(1);
	});

	async function billingModel() {
		const authStorage = await AuthStorage.create(":memory:");
		cleanups.push(() => authStorage.close());
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0)!;
		/** Live session over a manager seeded with a user turn and a billed assistant turn. */
		const liveSession = (manager: SessionManager, firstCost: number) => {
			manager.appendMessage({ role: "user", content: "task", timestamp: 1 });
			const assistantId = manager.appendMessage(assistantTurn(model, firstCost, 2));
			const session = new AgentSession({
				agent: new Agent({
					initialState: {
						model,
						systemPrompt: ["Test"],
						tools: [],
						messages: manager.buildSessionContext().messages,
					},
				}),
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
			});
			cleanups.push(() => session.dispose());
			return { session, assistantId };
		};
		const probeUsage = (manager: SessionManager, parentId: string | null) =>
			manager.appendModelUsage(
				{
					purpose: "task-completion-probe",
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: billedUsage(0.05),
					stopReason: "stop",
				},
				{ sessionId: manager.getSessionId(), parentId },
			);
		return { model, liveSession, probeUsage };
	}

	function metricsAggregator<T extends AgentRecordLike>(rows: readonly T[]) {
		const sessionMetrics = new WeakMap<object, { metrics: AgentMetrics | undefined }>();
		const aggregate = (refreshFallback: boolean) =>
			aggregateMetrics({
				rows,
				observedById: new Map(),
				metricsFor: (row, observed) => hubRowMetrics(row, observed, sessionMetrics),
				fallbackStatsSession: hubFallbackStatsSession,
				sessionMetrics,
				refreshFallback,
			}).metrics;
		return { aggregate, sessionMetrics };
	}

	it("keeps cumulative direct billing through compaction without charging nested task results twice", async () => {
		const { model, liveSession, probeUsage } = await billingModel();
		const parentManager = SessionManager.inMemory();
		const parent = liveSession(parentManager, 0.6).session;
		const child = liveSession(SessionManager.inMemory(), 0.2).session;
		const agents = new AgentRegistry();
		const { aggregate } = metricsAggregator([
			agents.register(
				subAgent("UsageParent", {
					session: parent,
				}),
			),
			agents.register(
				subAgent("UsageParent/UsageChild", {
					parentId: "UsageParent",
					session: child,
				}),
			),
		]);
		expect(aggregate(true).cost).toBeCloseTo(0.8);

		parentManager.appendMessage({
			...assistantTurn(model, 0, 3),
			content: [{ type: "toolCall", id: "nested-task", name: "task", arguments: {} }],
			stopReason: "toolUse",
		});
		parentManager.appendMessage({
			role: "toolResult",
			toolCallId: "nested-task",
			toolName: "task",
			content: [{ type: "text", text: "child result" }],
			details: { usage: billedUsage(99) },
			isError: false,
			timestamp: 4,
		});
		const finalAssistantEntryId = parentManager.appendMessage(assistantTurn(model, 0.4, 5));
		probeUsage(parentManager, parentManager.getLeafId());
		parentManager.appendCompaction("Work before the retained turn", undefined, finalAssistantEntryId, 100, {
			tokensAfter: 15,
		});
		parent.agent.replaceMessages(parentManager.buildSessionContext().messages);

		expect(parentManager.getUsageStatistics().cost).toBeCloseTo(100.05);
		expect(parentManager.getUsageStatistics().subagentCost).toBeCloseTo(99);
		expect(aggregate(true).cost).toBeCloseTo(1.25);
	});

	it("captures the final assistant charge before parking without replacing history metrics", async () => {
		const { model, liveSession } = await billingModel();
		const manager = SessionManager.inMemory();
		const { session } = liveSession(manager, 0.6);
		const registry = new AgentRegistry();
		const history = { tokens: 52, requests: 4, tools: 2, cost: 0.6, durationMs: 1200, durationKind: "span" as const };
		const ref = registry.register(
			subAgent("ParkingWorker", {
				session,
				status: "idle",
				history: { metrics: history },
			}),
		);
		const { aggregate, sessionMetrics } = metricsAggregator([ref]);
		expect(aggregate(true).cost).toBeCloseTo(0.6);

		manager.appendMessage(assistantTurn(model, 0.4, 3));
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		const lifecycle = new AgentLifecycleManager(registry);
		cleanups.push(() => lifecycle.dispose());
		lifecycle.adopt(ref.id, { idleTtlMs: 0 }, ref);
		// No Hub aggregation occurs between the final .40 assistant message and
		// detach; parking itself must snapshot the authoritative cumulative 1.00.
		await lifecycle.park(ref.id);

		expect(ref.session).toBeNull();
		expect(ref.history?.directCost).toBeCloseTo(1);
		expect(hubRowMetrics(ref, undefined, sessionMetrics)).toMatchObject({ ...history, cost: 1 });
		expect(aggregate(false)).toMatchObject({ tokens: 52, requests: 4, tools: 2, cost: 1 });
	});

	it("refreshes live cost for a late off-branch model_usage entry without a message change", async () => {
		const { liveSession, probeUsage } = await billingModel();
		const manager = SessionManager.inMemory();
		const { session, assistantId } = liveSession(manager, 0.6);
		const activeLeaf = manager.appendMessage({ role: "user", content: "successor turn", timestamp: 3 });
		const registry = new AgentRegistry();
		const { aggregate } = metricsAggregator([registry.register(subAgent("LateProbe", { session }))]);
		expect(aggregate(false).cost).toBeCloseTo(0.6);

		probeUsage(manager, assistantId);

		expect(manager.getLeafId()).toBe(activeLeaf);
		expect(manager.getBranch().some(entry => entry.type === "model_usage")).toBe(false);
		expect(manager.getUsageStatistics().cost).toBeCloseTo(0.65);
		expect(aggregate(false).cost).toBeCloseTo(0.65);
	});
});
