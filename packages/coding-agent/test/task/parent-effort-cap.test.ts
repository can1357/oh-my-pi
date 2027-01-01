/**
 * A subagent never thinks harder than the session that spawned it: the parent's effective effort caps the
 * child's `auto` level and agent-originated effort changes (including `agent://` writes), also after a revive
 * from its stored session; an explicit user selection can raise it above the cap and that override survives a
 * revive; a parent thinking `off` spawns the child with thinking off; a child model whose floor is above the
 * parent's effort runs at that floor instead of failing.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-parent-effort-cap-", "test/parent-effort-cap", { headless: true });
const lowToHigh = { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } as const;
const highAndMax = { mode: "effort", efforts: [Effort.High, Effort.Max] } as const;
const aliasedLowHighMax = {
	mode: "effort",
	efforts: [Effort.Low, Effort.High, Effort.Max],
	effortMap: { [Effort.Medium]: Effort.High, [Effort.XHigh]: Effort.Max },
} as const;
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Spawn {
	parent: ThinkingLevel;
	/** The child's selector from its agent definition (`auto` for the bundled `task` agent). */
	level?: typeof AUTO_THINKING | Effort;
	thinking?: typeof lowToHigh | typeof highAndMax | typeof aliasedLowHighMax;
}

/** Spawns a kept-alive `task` subagent on `mock/mock-model` under a parent at `parent`. */
async function spawn(id: string, { parent, level, thinking = lowToHigh }: Spawn) {
	const cwd = workspace.join("home", "work");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
	const model = Object.assign(createMockModel({ id: "mock-model", reasoning: true, handler: { content: ["done"] } }), {
		thinking,
	});
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, modelId) =>
		provider === model.provider && modelId === model.id ? model : find(provider, modelId),
	);
	const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
	vi.spyOn(modelRegistry, "hasProvider").mockImplementation(p => p === model.provider || hasProvider(p));
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
	vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
	const settings = quietWorkerSettings({ modelRoles: { default: "mock/mock-model" } });
	const result = await runSubprocess({
		cwd,
		artifactsDir: workspace.join("artifacts"),
		agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
		task: "report done",
		index: 0,
		id,
		modelOverride: "mock/mock-model",
		...(level !== undefined ? { thinkingLevel: level } : {}),
		parentThinkingLevel: parent,
		authStorage,
		modelRegistry,
		settings,
		enableLsp: false,
		enableMCP: false,
		enableIrc: false,
	});
	expect(result.exitCode, JSON.stringify(result)).toBe(0);
	const ref = AgentRegistry.global().get(id);
	if (!ref?.session) throw new Error("Expected a kept-alive subagent");
	return {
		model,
		live: localSession(ref.session),
		/** Parks `id` and revives it as a restarted process does: from its stored session. */
		async reviveFromStoredSession(): Promise<AgentSession> {
			await AgentLifecycleManager.global().park(id);
			const parked = AgentRegistry.global().get(id);
			if (parked?.status !== "parked") throw new Error(`Expected ${id} parked, got ${parked?.status}`);
			const owner = {
				sessionManager: { getCwd: () => cwd, getArtifactManager: () => undefined, getSessionId: () => "live" },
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
			cleanups.push(() => session.dispose());
			return session;
		},
	};
}

it("caps the child's own level at the parent's effort on agent changes but lets the user raise it", async () => {
	const run = await spawn("Capped", { parent: ThinkingLevel.Medium, level: Effort.High });

	expect(run.live.thinkingLevel).toBe(Effort.Medium);
	// What `agent://Capped/effort` calls on the child.
	const applied = await run.live.applyAgentModelChange({ effort: ThinkingLevel.High });
	expect(applied.effort).toBe(Effort.Medium);
	// The user's explicit selection (effort picker, cycling, `/effort`, set_thinking_level) is not capped.
	expect(run.live.getAvailableEffortSelectors()).toContain(Effort.High);
	run.live.setThinkingLevel(ThinkingLevel.High);
	expect(run.live.thinkingLevel).toBe(Effort.High);
}, 30_000);

it("keeps the parent's cap after a revive from the stored session", async () => {
	const run = await spawn("Revived", { parent: ThinkingLevel.Low });
	const revived = await run.reviveFromStoredSession();

	const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });

	expect(applied.effort).toBe(Effort.Low);
}, 30_000);

it("keeps a user's effort override above the cap across a revive while still capping agent changes", async () => {
	const run = await spawn("UserRaised", { parent: ThinkingLevel.Low, level: AUTO_THINKING });
	expect(run.live.thinkingLevel).toBe(Effort.Low);
	run.live.setThinkingLevel(ThinkingLevel.High);
	expect(run.live.thinkingLevel).toBe(Effort.High);

	const revived = await run.reviveFromStoredSession();
	expect(revived.configuredThinkingLevel()).toBe(Effort.High);
	expect(revived.thinkingLevel).toBe(Effort.High);
	// The parent cap still bounds later agent-originated changes after the revive.
	const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });
	expect(applied.effort).toBe(Effort.Low);
}, 30_000);

it("spawns the child with thinking off under a parent thinking off", async () => {
	const run = await spawn("Silent", { parent: ThinkingLevel.Off, level: AUTO_THINKING });

	expect(run.live.thinkingLevel).toBe(ThinkingLevel.Off);
	expect(run.live.isAutoThinking).toBe(false);
}, 30_000);

it("runs a child model whose floor is above the parent's effort at that floor", async () => {
	const run = await spawn("Floored", { parent: ThinkingLevel.Low, level: AUTO_THINKING, thinking: highAndMax });

	expect(run.live.thinkingLevel).toBe(Effort.High);
	const applied = await run.live.applyAgentModelChange({ effort: ThinkingLevel.Max });
	expect(applied.effort).toBe(Effort.High);
}, 30_000);

it.each([
	["medium", ThinkingLevel.Medium, Effort.High],
	["xhigh", ThinkingLevel.XHigh, Effort.Max],
] as const)(
	"maps a %s parent cap through the child model's effort aliases",
	async (_name, parent, expected) => {
		const run = await spawn("Aliased", {
			parent,
			level: Effort.Max,
			thinking: aliasedLowHighMax,
		});

		expect(run.live.thinkingLevel).toBe(expected);
	},
	30_000,
);
