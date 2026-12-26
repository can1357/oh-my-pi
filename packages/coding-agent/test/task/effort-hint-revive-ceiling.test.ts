/**
 * An effort-hint subagent spawned under `task.maxEffort` keeps that ceiling on a later effort change,
 * before any revive, after a revive in memory, and after a revive from its stored session. A revive from
 * the stored session onto a model with no effort at or below the live ceiling fails, as the spawn does.
 */
import { expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { cfgTaskMaxEffort } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { TaskEffort } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const MOCK_API_SOURCE = "test/effort-hint-revive-ceiling";
const OVERLOADED = "overloaded_error: provider returned error 503";
const workspace = useMockWorkspace("omp-effort-ceiling-revive-", MOCK_API_SOURCE, { headless: true });
const lowToHigh = { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } as const;

/** Which session a test changes: the spawned one, or the one a revive rebuilt. */
const REVIVES = ["before any revive", "after a revive in memory", "after a revive from the stored session"] as const;
type Revive = (typeof REVIVES)[number];

/**
 * Spawns `id` with the effort hint `effort` (none when undefined) under `task.maxEffort=low` on `mock/mock-model`
 * and keeps it alive. After `fail()` the primary fails every request with a retryable error; `mock/mock-alt`
 * always answers.
 */
async function spawnSubagent(id: string, effort: TaskEffort | undefined, overrides: Record<string, unknown> = {}) {
	const cwd = workspace.join("home", "work");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
	let failing = false;
	const primary = Object.assign(
		createMockModel({
			id: "mock-model",
			reasoning: true,
			handler: () => (failing ? { throw: OVERLOADED } : { content: ["done"] }),
		}),
		{ thinking: lowToHigh },
	);
	const alt = Object.assign(
		createMockModel({ id: "mock-alt", reasoning: true, handler: { content: ["recovered"] } }),
		{ thinking: lowToHigh },
	);
	const mocks = [primary, alt];
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation(
		(provider, modelId) => mocks.find(m => m.provider === provider && m.id === modelId) ?? find(provider, modelId),
	);
	const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
	vi.spyOn(modelRegistry, "hasProvider").mockImplementation(
		provider => mocks.some(m => m.provider === provider) || hasProvider(provider),
	);
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...available(kind)]);
	vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
	const settings = quietWorkerSettings({
		"task.maxEffort": "low",
		modelRoles: { default: "mock/mock-model" },
		...overrides,
	});
	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir: workspace.join("artifacts"),
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report done",
			index: 0,
			id,
			modelOverride: "mock/mock-model",
			effort,
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode, JSON.stringify(result)).toBe(0);
	} catch (error) {
		authStorage.close();
		throw error;
	}
	const ref = AgentRegistry.global().get(id);
	if (!ref?.session || !ref.sessionFile) throw new Error("Expected a kept-alive subagent with a stored session");
	const live = localSession(ref.session);
	const coldRevived: AgentSession[] = [];
	const park = () => AgentLifecycleManager.global().park(id);
	/** Revives the parked `id` as a restarted process does: from its stored session, not the in-memory reviver. */
	const reviveFromStoredSession = async (): Promise<AgentSession> => {
		const parked = AgentRegistry.global().get(id);
		if (parked?.status !== "parked") throw new Error(`Expected ${id} parked, got ${parked?.status}`);
		const owner = {
			sessionManager: {
				getCwd: () => cwd,
				getArtifactManager: () => undefined,
				getSessionId: () => "live-session",
			},
			effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
		} as unknown as AgentSession;
		const reviver = await createPersistedSubagentReviverFactory({
			session: owner,
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
		})(parked);
		if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
		const session = localSession(await reviver(parked));
		coldRevived.push(session);
		return session;
	};
	return {
		alt,
		live,
		sessionFile: ref.sessionFile,
		settings,
		fail: () => {
			failing = true;
		},
		park,
		reviveFromStoredSession,
		/** The session `when` names; a revive parks `id` first. */
		async revive(when: Revive): Promise<AgentSession> {
			if (when === "before any revive") return live;
			await park();
			if (when === "after a revive in memory") {
				return localSession(await AgentLifecycleManager.global().ensureLive(id));
			}
			return reviveFromStoredSession();
		},
		async close() {
			for (const session of coldRevived.splice(0)) await session.dispose();
			authStorage.close();
		},
	};
}

/** Rewrites each `session_init` of `sessionFile` without `taskEffortCeiling`, as a file written before it; returns their count. */
async function asOlderRecord(sessionFile: string): Promise<number> {
	let inits = 0;
	const lines = (await Bun.file(sessionFile).text()).split("\n").map(line => {
		if (!line.trim()) return line;
		const entry = JSON.parse(line) as Record<string, unknown>;
		if (entry.type !== "session_init") return line;
		inits++;
		delete entry.taskEffortCeiling;
		return JSON.stringify(entry);
	});
	await Bun.write(sessionFile, lines.join("\n"));
	return inits;
}

it("stores the effort hint clamped to task.maxEffort at the spawn", async () => {
	const run = await spawnSubagent("Hinted", "hi");
	try {
		expect(run.live.configuredThinkingLevel()).toBe(Effort.Low);
		await run.park();
		const stored = await SessionManager.peekSessionInit(run.sessionFile);
		expect(stored?.init?.resolvedModel).toBe("mock/mock-model:low");
	} finally {
		await run.close();
	}
}, 30_000);

it.each(REVIVES)(
	"holds a live effort change to task.maxEffort %s",
	async when => {
		const run = await spawnSubagent("Hinted", "hi");
		try {
			const session = await run.revive(when);
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);

			// What `agent://Hinted/effort` calls on the target session.
			const applied = await session.applyAgentModelChange({ effort: ThinkingLevel.High });

			expect(applied.effort).toBe(Effort.Low);
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		} finally {
			await run.close();
		}
	},
	30_000,
);

it.each(REVIVES)(
	"holds a retry fallback's explicit level to task.maxEffort (%s)",
	async when => {
		const run = await spawnSubagent("Hinted", "hi", {
			"retry.enabled": true,
			"retry.baseDelayMs": 1,
			"retry.maxRetries": 1,
			"retry.fallbackChains": { default: ["mock/mock-alt:high"] },
		});
		try {
			const session = await run.revive(when);
			run.fail();

			await session.prompt("Continue");
			await session.waitForIdle();

			expect(session.model?.id).toBe("mock-alt");
			expect(run.alt.calls.at(-1)?.options?.reasoning).toBe(Effort.Low);
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		} finally {
			await run.close();
		}
	},
	30_000,
);

it("refuses a revive from the stored session onto a model with no effort at or below a lowered task.maxEffort", async () => {
	const run = await spawnSubagent("Hinted", "hi");
	try {
		await run.park();
		// Before the restart the operator lowers the ceiling below the model's lowest effort, low.
		cfgTaskMaxEffort.override(run.settings, Effort.Minimal);

		// Nothing at or below `minimal` exists to clamp to, so a revive would send its first request at low.
		await expect(run.reviveFromStoredSession()).rejects.toThrow(
			"mock/mock-model has no supported thinking effort at or below task.maxEffort=minimal",
		);
	} finally {
		await run.close();
	}
}, 30_000);

it("lets a raised level through after a revive from the stored session of a record written before the ceiling was kept", async () => {
	const run = await spawnSubagent("Hinted", "hi");
	try {
		await run.park();
		expect(await asOlderRecord(run.sessionFile)).toBeGreaterThan(0);
		const revived = await run.reviveFromStoredSession();
		expect(revived.configuredThinkingLevel()).toBe(Effort.Low);

		// Nothing in such a record says its spawn held it to a ceiling, so the revive applies none.
		const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });

		expect(applied.effort).toBe(Effort.High);
	} finally {
		await run.close();
	}
}, 30_000);

it("lets a subagent spawned with no effort ceiling take a raised level after a revive from the stored session", async () => {
	const run = await spawnSubagent("Unhinted", undefined);
	try {
		const revived = await run.revive("after a revive from the stored session");
		expect((await SessionManager.peekSessionInit(run.sessionFile))?.init?.taskEffortCeiling).toBeUndefined();

		const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });

		expect(applied.effort).toBe(Effort.High);
	} finally {
		await run.close();
	}
}, 30_000);
