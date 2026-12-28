/**
 * A subagent never thinks harder than the session that spawned it: the parent's effective effort caps the
 * child's `auto` level and agent-originated effort changes (including `agent://` writes), also after a revive
 * from its stored session; an explicit user selection can raise it above the cap and that override survives a
 * revive; a parent thinking `off` spawns the child with thinking off; a child model whose floor is above the
 * parent's effort runs at that floor instead of failing.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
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
const lowToMedium = { mode: "effort", efforts: [Effort.Low, Effort.Medium] } as const;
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
	/** The configured `defaultThinkingLevel`. */
	defaultLevel?: Effort;
	thinking?: typeof lowToHigh | typeof highAndMax | typeof aliasedLowHighMax;
	/** What `mock/mock-alt` supports. */
	altThinking?: typeof lowToHigh | typeof lowToMedium;
	/** Model roles besides `default`. */
	roles?: Record<string, string>;
	/** The model selector the spawn names. */
	selector?: string;
}

/**
 * Spawns a kept-alive `task` subagent on `mock/mock-model` under a parent at `parent`. `mock/mock-alt`, which
 * thinks from low to high by default, is there to switch to.
 */
async function spawn(
	id: string,
	{
		parent,
		level,
		defaultLevel,
		thinking = lowToHigh,
		altThinking = lowToHigh,
		roles,
		selector = "mock/mock-model",
	}: Spawn,
) {
	const cwd = workspace.join("home", "work");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage);
	const model = Object.assign(createMockModel({ id: "mock-model", reasoning: true, handler: { content: ["done"] } }), {
		thinking,
	});
	const alt = Object.assign(createMockModel({ id: "mock-alt", reasoning: true, handler: { content: ["done"] } }), {
		thinking: altThinking,
	});
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation(
		(provider, modelId) =>
			[model, alt].find(mock => mock.provider === provider && mock.id === modelId) ?? find(provider, modelId),
	);
	const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
	vi.spyOn(modelRegistry, "hasProvider").mockImplementation(p => p === model.provider || hasProvider(p));
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, alt, ...available(kind)]);
	vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
	const settings = quietWorkerSettings({
		modelRoles: { default: "mock/mock-model", ...roles },
		...(defaultLevel && { defaultThinkingLevel: defaultLevel }),
	});
	const result = await runSubprocess({
		cwd,
		artifactsDir: workspace.join("artifacts"),
		agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
		task: "report done",
		index: 0,
		id,
		modelOverride: selector,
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
		alt,
		live: localSession(ref.session),
		/** Parks `id` and revives it in the same process. */
		async reviveInMemory(): Promise<AgentSession> {
			await AgentLifecycleManager.global().park(id);
			return localSession(await AgentLifecycleManager.global().ensureLive(id));
		},
		/** Parks `id` and revives it as a restarted process does: from its stored session, `rewrite` applied to it. */
		async reviveFromStoredSession(rewrite?: (entry: Record<string, unknown>) => void): Promise<AgentSession> {
			await AgentLifecycleManager.global().park(id);
			const parked = AgentRegistry.global().get(id);
			if (parked?.status !== "parked") throw new Error(`Expected ${id} parked, got ${parked?.status}`);
			if (rewrite) {
				if (!parked.sessionFile) throw new Error(`Expected ${id} to have a session file`);
				const entries = Bun.JSONL.parse(await Bun.file(parked.sessionFile).text()) as Record<string, unknown>[];
				for (const entry of entries) rewrite(entry);
				await Bun.write(parked.sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
			}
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
	run.live.pickThinkingLevel(ThinkingLevel.High);
	expect(run.live.thinkingLevel).toBe(Effort.High);
}, 30_000);

it("keeps the parent's cap after a revive from the stored session", async () => {
	const run = await spawn("Revived", { parent: ThinkingLevel.Low });
	const revived = await run.reviveFromStoredSession();

	const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });

	expect(applied.effort).toBe(Effort.Low);
}, 30_000);

it("does not take the default level a revive falls back to for the user's own above the cap", async () => {
	const run = await spawn("Unpicked", { parent: ThinkingLevel.Low, level: AUTO_THINKING, defaultLevel: Effort.High });
	const revived = await run.reviveFromStoredSession();
	const saved = revived.sessionManager.getBranch().filter(entry => entry.type === "thinking_level_change");
	expect(saved).toEqual([]);
	expect(revived.requestedThinkingLevel()).toBe(Effort.High);

	expect(revived.thinkingLevelOn(getBundledModel("anthropic", "claude-opus-5-6")!)).toBe(Effort.Low);
	revived.pickThinkingLevel(ThinkingLevel.High);
	expect(revived.thinkingLevelOn(getBundledModel("anthropic", "claude-opus-5-6")!)).toBe(Effort.High);
}, 30_000);

it("keeps a user's effort override above the cap across a revive while still capping agent changes", async () => {
	const run = await spawn("UserRaised", { parent: ThinkingLevel.Low, level: AUTO_THINKING });
	expect(run.live.thinkingLevel).toBe(Effort.Low);
	run.live.pickThinkingLevel(ThinkingLevel.High);
	expect(run.live.thinkingLevel).toBe(Effort.High);

	const revived = await run.reviveFromStoredSession();
	expect(revived.configuredThinkingLevel()).toBe(Effort.High);
	expect(revived.thinkingLevel).toBe(Effort.High);
	// The pick also still holds for the model they switch to next.
	expect(revived.thinkingLevelOn(getBundledModel("anthropic", "claude-opus-5-6")!)).toBe(Effort.High);
	// The parent cap still bounds later agent-originated changes after the revive.
	const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });
	expect(applied.effort).toBe(Effort.Low);
}, 30_000);

it.each(["reviveInMemory", "reviveFromStoredSession"] as const)(
	"keeps the cap on a level written above it after the child moved to another model (%s)",
	async revive => {
		const run = await spawn("Moved", { parent: ThinkingLevel.Low, selector: "mock/mock-model:high" });
		// What an `agent://Moved/model` write calls on the child; the level stays, so only the model is recorded.
		await run.live.applyAgentModelChange({ kind: "task", patterns: ["mock/mock-alt"] });
		expect(run.live.thinkingLevel).toBe(Effort.Low);

		const revived = await run[revive]();

		expect(revived.model?.id).toBe("mock-alt");
		expect(revived.thinkingLevel).toBe(Effort.Low);
		// The written level stays the request, but the user never picked it: their next switch is capped too.
		expect(revived.requestedThinkingLevel()).toBe(Effort.High);
		expect(revived.thinkingLevelOn(run.model)).toBe(Effort.Low);
	},
	30_000,
);

it("keeps the user's pick above the cap across a revive on the model they switched to", async () => {
	const run = await spawn("PickedThenMoved", { parent: ThinkingLevel.Low, selector: "mock/mock-model:medium" });
	run.live.pickThinkingLevel(ThinkingLevel.High);
	await run.live.setModelTemporary(run.alt);

	const revived = await run.reviveFromStoredSession();

	expect(revived.model?.id).toBe("mock-alt");
	expect(revived.thinkingLevel).toBe(Effort.High);
}, 30_000);

it("keeps the cap on an agent's model change after a user's pick across a revive", async () => {
	const run = await spawn("PickedThenRerouted", { parent: ThinkingLevel.Low, selector: "mock/mock-model:medium" });
	run.live.pickThinkingLevel(ThinkingLevel.High);
	await run.live.applyAgentModelChange({ kind: "task", patterns: ["mock/mock-alt"] });
	await run.live.applyAgentModelChange({ kind: "task", patterns: ["mock/mock-model"] });
	expect(run.live.thinkingLevel).toBe(Effort.Low);

	const revived = await run.reviveFromStoredSession();

	expect(revived.model?.id).toBe("mock-model");
	expect(revived.thinkingLevel).toBe(Effort.Low);
	// The pick still holds for the user's own next switch.
	expect(revived.thinkingLevelOn(run.alt)).toBe(Effort.High);
}, 30_000);

it("does not take the floor of the child's model for the user's own level after a revive", async () => {
	const run = await spawn("FlooredThenRevived", {
		parent: ThinkingLevel.Low,
		selector: "mock/mock-model:high",
		thinking: highAndMax,
	});
	const revived = await run.reviveFromStoredSession();
	expect(revived.thinkingLevel).toBe(Effort.High);

	await revived.setModelTemporary(run.alt);

	expect(revived.thinkingLevel).toBe(Effort.Low);
}, 30_000);

const roleMoves = [
	[
		"a role switch",
		async (session: AgentSession, model: Model) => {
			await session.setModelTemporary(model, ThinkingLevel.High, { fromRole: true });
		},
	],
	["a role cycle", (session: AgentSession) => session.cycleRoleModels(["default", "slow"])],
] as const;

it.each(roleMoves)(
	"does not raise the effort cap for %s or carry the role's level across a revive",
	async (_name, apply) => {
		const run = await spawn("RoleThenRevived", {
			parent: ThinkingLevel.Low,
			level: Effort.Low,
			roles: { slow: "mock/mock-model:high" },
		});
		await apply(run.live, run.model);
		expect(run.live.thinkingLevel).toBe(Effort.Low);
		expect(run.live.userThinkingLevel).toBeUndefined();
		await run.live.setModelTemporary(run.alt);
		expect(run.live.thinkingLevel).toBe(Effort.Low);
		const revived = await run.reviveFromStoredSession();
		expect(revived.userThinkingLevel).toBeUndefined();
		await revived.setModelTemporary(run.model);
		expect(revived.thinkingLevel).toBe(Effort.Low);
	},
	30_000,
);

const raisingMoves = [
	["a typed level", (session: AgentSession, model: Model) => session.setModelTemporary(model, ThinkingLevel.High)],
	["an effort pick", async (session: AgentSession) => session.pickThinkingLevel(ThinkingLevel.High)],
] as const;

it.each(raisingMoves)(
	"keeps the level the user set by %s across a revive on a model with fewer levels",
	async (_name, raise) => {
		const run = await spawn("RaisedThenShortened", {
			parent: ThinkingLevel.Low,
			altThinking: lowToMedium,
			roles: { slow: "mock/mock-model:high" },
		});
		await raise(run.live, run.model);
		expect(run.live.thinkingLevel).toBe(Effort.High);
		await run.live.setModelTemporary(run.alt);
		expect(run.live.thinkingLevel).toBe(Effort.Medium);
		expect(run.live.userThinkingLevel).toBe(Effort.High);
		expect(run.live.thinkingLevelOn(run.model)).toBe(Effort.High);

		const revived = await run.reviveFromStoredSession();

		expect(revived.thinkingLevel).toBe(Effort.Medium);
		expect(revived.userThinkingLevel).toBe(Effort.High);
		await revived.setModelTemporary(run.model);
		expect(revived.thinkingLevel).toBe(Effort.High);
	},
	30_000,
);

it("does not mistake a role at the model floor for a user pick on revive", async () => {
	const run = await spawn("RoleAtFloor", {
		parent: ThinkingLevel.Low,
		selector: "mock/mock-model:high",
		thinking: highAndMax,
	});
	expect(run.live.thinkingLevel).toBe(Effort.High);
	expect(run.live.userThinkingLevel).toBeUndefined();
	await run.live.setModelTemporary(run.model, ThinkingLevel.High, { fromRole: true });
	expect(run.live.thinkingLevelOn(run.alt)).toBe(Effort.Low);

	const revived = await run.reviveFromStoredSession();

	expect(revived.thinkingLevelOn(run.alt)).toBe(Effort.Low);
}, 30_000);

it("infers the user's level from a transcript that does not carry it", async () => {
	const run = await spawn("OlderTranscript", {
		parent: ThinkingLevel.Low,
		altThinking: lowToMedium,
	});
	await run.live.setModelTemporary(run.model, ThinkingLevel.High, { requestedThinkingLevel: ThinkingLevel.High });
	await run.live.setModelTemporary(run.alt);

	const revived = await run.reviveFromStoredSession(entry => delete entry.userThinkingLevel);

	expect(revived.thinkingLevel).toBe(Effort.Medium);
	expect(revived.requestedThinkingLevel()).toBe(Effort.High);
	expect(revived.userThinkingLevel).toBe(Effort.Medium);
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
