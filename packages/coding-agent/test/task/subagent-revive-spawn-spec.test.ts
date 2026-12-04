/**
 * What a revive from the stored session takes from the record, what it holds to the live process, and what it
 * does where the record is old, damaged or names a model the registry no longer serves.
 */
import { afterEach, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEvalToolsEnabled } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createEvalCustomTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import { cfgTaskMaxEffort } from "@oh-my-pi/pi-coding-agent/task/settings";
import { effortCeilingFor } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";
import {
	editSessionRecords,
	editStoredSpawnSpecs,
	fixtureAgent,
	openReviveEnv,
	type ReviveEnv,
	SPAWN_MODEL,
	sessionInitRecords,
	type SpawnOverrides,
} from "./revive-harness";

let env: ReviveEnv | undefined;

afterEach(async () => {
	await env?.close();
	env = undefined;
});

/** Opens a process with `settings`, spawns `id` with `extra` over the task spawn, and parks it. */
async function spawnAndPark(id: string, settings: Readonly<Record<string, unknown>>, extra: SpawnOverrides = {}) {
	const opened = await openReviveEnv(settings);
	env = opened;
	const root = opened.createLiveParent();
	opened.installColdReviver(root);
	const spawned = await opened.spawn(opened.taskSpawn(root, id, extra));
	await opened.park(id);
	return { env: opened, spawned };
}

/** Writes into each `session_init` of `sessionFile` the role a spawn held to its named model `primary` records. */
function holdNamedModel(sessionFile: string, primary: string): Promise<number> {
	return editSessionRecords(sessionFile, record => {
		if (record.type !== "session_init") return false;
		record.retryFallback = { primary, chain: [], exclusive: true };
		return true;
	});
}

it("revives a record with no spawn spec on its record's model and tools, with the live wake limit", async () => {
	const { env, spawned } = await spawnAndPark("OlderRecord", { "task.maxRuntimeMs": 60_000 });
	const [record] = await sessionInitRecords(spawned.sessionFile);
	// A record an older omp wrote holds no spawn spec.
	expect(
		await editSessionRecords(
			spawned.sessionFile,
			record => record.type === "session_init" && delete record.spawnSpec,
		),
	).toBeGreaterThan(0);
	env.dropWarmReviver(spawned.id);

	const cold = await env.revive(spawned.id);

	expect(cold.session.model ? formatModelStringWithRouting(cold.session.model) : undefined).toBe(SPAWN_MODEL);
	expect(cold.build.options.toolNames).toEqual(record?.tools as string[]);
	expect(cold.build.options.cacheWarming).toBe("streaming");
	// The wake turn is held to the live `task.maxRuntimeMs`, as a spawn's is.
	expect(cold.wake?.maxRuntimeMs).toBe(60_000);
});

it("holds a spec whose wake part is malformed to the live wake limit", async () => {
	const { env, spawned } = await spawnAndPark(
		"MalformedWake",
		{ "task.maxRuntimeMs": 60_000 },
		{ maxRuntimeMs: 30_000 },
	);
	await editStoredSpawnSpecs(spawned.sessionFile, spec => {
		(spec.wake as Record<string, unknown>).maxRuntimeMs = "0";
	});
	env.dropWarmReviver(spawned.id);

	const cold = await env.revive(spawned.id);

	expect(cold.wake?.maxRuntimeMs).toBe(60_000);
});

it("keeps the MCP tools of a spec whose policy part is malformed", async () => {
	const opened = await openReviveEnv();
	env = opened;
	opened.mcp.setFixtureTools(["lookup"]);
	const root = opened.createLiveParent();
	opened.installColdReviver(root);
	const spawned = await opened.spawn(opened.taskSpawn(root, "MalformedPolicy"));
	await opened.park(spawned.id);
	await editStoredSpawnSpecs(spawned.sessionFile, spec => {
		spec.policy = "damaged";
	});
	opened.dropWarmReviver(spawned.id);

	const cold = await opened.revive(spawned.id);

	expect(cold.build.options.enableMCP).not.toBe(false);
	expect(cold.build.options.mcpManager).toBe(opened.mcp);
	expect(cold.session.getToolByName("mcp__fixture__lookup")).toBeDefined();
});

it("revives a subagent whose stored model is gone on the parent's model, unless its spawn held the model", async () => {
	const opened = await openReviveEnv();
	env = opened;
	opened.addModel("mock-named");
	const root = opened.createLiveParent();
	opened.installColdReviver(root);
	const held = await opened.spawn(opened.taskSpawn(root, "HeldNamed", { model: "mock/mock-named" }));
	const free = await opened.spawn(opened.taskSpawn(root, "FreeNamed", { model: "mock/mock-named" }));
	for (const spawned of [held, free]) await opened.park(spawned.id);
	await holdNamedModel(held.sessionFile, "mock/mock-named");
	opened.removeModel("mock/mock-named");
	for (const spawned of [held, free]) opened.dropWarmReviver(spawned.id);
	const warn = vi.spyOn(logger, "warn");

	const builds = opened.builds.length;
	await expect(opened.revive(held.id)).rejects.toThrow("its spawn holds it to that model");
	expect(opened.builds.slice(builds).filter(build => build.options.agentId === held.id)).toEqual([]);

	const revived = await opened.revive(free.id);
	expect(revived.session.model ? formatModelStringWithRouting(revived.session.model) : undefined).toBe(SPAWN_MODEL);
	expect(warn).toHaveBeenCalledWith(expect.stringContaining('Model "mock/mock-named" not found'), {
		subagent: free.id,
		model: SPAWN_MODEL,
	});
});

it("revives an effort-hint record whose stored model is gone on the parent's model, with no effort ceiling, as on main", async () => {
	const opened = await openReviveEnv({ "task.maxEffort": "low" });
	env = opened;
	opened.addModel("mock-thinking", { thinking: true });
	// The parent's model has no effort at or below the spawn's ceiling.
	const parentModel = opened.addModel("mock-high", { thinking: true, efforts: [Effort.Medium, Effort.High] });
	const root = opened.createLiveParent({}, parentModel);
	opened.installColdReviver(root);
	const spawned = await opened.spawn(
		opened.taskSpawn(root, "CeilingMiss", { model: "mock/mock-thinking", effort: "lo" }),
	);
	await opened.park(spawned.id);
	opened.removeModel("mock/mock-thinking");
	opened.dropWarmReviver(spawned.id);

	const cold = await opened.revive(spawned.id);

	expect(cold.session.model ? formatModelStringWithRouting(cold.session.model) : undefined).toBe("mock/mock-high");
	// `main` holds an effort-hint record revived from its stored session to no ceiling: `high` holds.
	expect(cold.build.options.thinkingLevelCeiling).toBeUndefined();
	cold.session.setThinkingLevel(Effort.High);
	expect(cold.session.thinkingLevel).toBe(Effort.High);
	expect((await opened.wake(cold.session, spawned.id)).reasoning).toBe(Effort.High);
});

it("keeps an effort set on the live subagent through both revives", async () => {
	const opened = await openReviveEnv();
	env = opened;
	opened.addModel("mock-thinking", { thinking: true });
	const root = opened.createLiveParent();
	opened.installColdReviver(root);
	const spawned = await opened.spawn(
		opened.taskSpawn(root, "EffortChanged", { agent: fixtureAgent(), model: "mock/mock-thinking" }),
	);
	const live = localSession(AgentRegistry.global().get(spawned.id)?.session);
	expect(live.thinkingLevel).toBe(Effort.Low);
	// What `agent://<id>/effort` does on the live session.
	live.setThinkingLevel(Effort.High);
	await opened.park(spawned.id);

	const warm = await opened.revive(spawned.id);
	expect(warm.session.thinkingLevel).toBe(Effort.High);
	expect((await opened.wake(warm.session, spawned.id)).reasoning).toBe(Effort.High);
	await opened.park(spawned.id);
	opened.dropWarmReviver(spawned.id);

	const cold = await opened.revive(spawned.id);
	expect(cold.session.thinkingLevel).toBe(Effort.High);
	expect((await opened.wake(cold.session, spawned.id)).reasoning).toBe(Effort.High);
});

/** Opens a process whose registry also serves a thinking model, and spawns `id` on it at the agent's `low` level. */
async function spawnThinking(id: string) {
	const opened = await openReviveEnv();
	env = opened;
	opened.addModel("mock-thinking", { thinking: true });
	const root = opened.createLiveParent();
	opened.installColdReviver(root);
	const spawned = await opened.spawn(opened.taskSpawn(root, id, { model: "mock/mock-thinking" }));
	const live = localSession(AgentRegistry.global().get(spawned.id)?.session);
	return { env: opened, spawned, live };
}

it("revives a subagent parked during a retry-fallback hop at its spawn's level, not the hop's", async () => {
	const { env, spawned, live } = await spawnThinking("FallbackHop");
	// What a hop to a `:high` chain entry writes: its `model_change`, with the fallback cause, then its level.
	live.sessionManager.appendModelChange("mock/mock-thinking", "fallback", {
		fallback: { from: "mock/mock-thinking", trigger: "request-error" },
	});
	live.sessionManager.appendThinkingLevelChange(Effort.High);
	await env.park(spawned.id);

	const warm = await env.revive(spawned.id);
	expect(warm.session.thinkingLevel).toBe(Effort.Low);
	await env.park(spawned.id);
	env.dropWarmReviver(spawned.id);
	const cold = await env.revive(spawned.id);
	expect(cold.session.thinkingLevel).toBe(Effort.Low);
});

it("revives on the held model, with a warning naming the cause, where a session-local switch is gone", async () => {
	const { env, spawned, live } = await spawnThinking("SwitchGone");
	// What `agent://<id>/model` writes on the live session.
	live.sessionManager.appendModelChange("mock/gone", "temporary");
	await env.park(spawned.id);
	const warn = vi.spyOn(logger, "warn");

	const warm = await env.revive(spawned.id);

	expect(warm.session.model ? formatModelStringWithRouting(warm.session.model) : undefined).toBe("mock/mock-thinking");
	expect(warn).toHaveBeenCalledWith(expect.stringContaining('Model "mock/gone" not found'), {
		subagent: spawned.id,
		model: "mock/mock-thinking",
	});
});

it("keeps on the revive in memory the eval tools its spawn was given, after eval.tools.enabled is turned off", async () => {
	const opened = await openReviveEnv();
	env = opened;
	const root = opened.createLiveParent();
	opened.installColdReviver(root);
	const enabled = { settings: Settings.isolated({ "eval.tools.enabled": true }) } as unknown as ToolSession;
	const customTools = createEvalCustomTools(enabled, [
		{
			name: "lookup_rows",
			description: "Looks up rows.",
			parameters: { type: "object", properties: {} },
			language: "js",
		},
	]);
	const spawned = await opened.spawn(opened.taskSpawn(root, "EvalOff", { customTools }));
	await opened.park(spawned.id);
	// The setting gates the tools a spawn may be given, not those of a subagent already running, as on main.
	cfgEvalToolsEnabled.override(opened.settings, false);

	const warm = await opened.revive(spawned.id);

	expect(warm.build.options.customTools?.map(tool => tool.name)).toEqual(["lookup_rows"]);
});

/** `provider/id` of the model a session runs on; undefined where it runs on none. */
function modelOf(session: { model?: Model }): string | undefined {
	return session.model ? formatModelStringWithRouting(session.model) : undefined;
}

it("fails closed on a stored policy that lacks the spawn allowlist its spawn always writes", async () => {
	// The fixture agent names no spawns, so its spawn allows none ("").
	const { env, spawned } = await spawnAndPark("NoAllowlist", {});
	expect(
		await editStoredSpawnSpecs(spawned.sessionFile, spec => {
			delete (spec.policy as Record<string, unknown>).spawns;
		}),
	).toBeGreaterThan(0);
	env.dropWarmReviver(spawned.id);

	const cold = await env.revive(spawned.id);

	// An absent allowlist is one the SDK reads as "*": every agent.
	expect(cold.session.evalToolSession?.getSessionSpawns?.()).toBe("");
	expect(cold.build.options.spawns).toBe("");
});

it.each([
	{ presentation: "a tool command", commands: true },
	{ presentation: "a top-level tool", commands: false },
])(
	"keeps the stored tools on a cold revive after an MCP server gained $presentation while the subagent was parked",
	async ({ commands }) => {
		const opened = await openReviveEnv({ "tools.commands": commands });
		env = opened;
		opened.mcp.setFixtureTools(["lookup"]);
		const root = opened.createLiveParent();
		opened.installColdReviver(root);
		const spawned = await opened.spawn(opened.taskSpawn(root, "ToolInstalled"));
		await opened.park(spawned.id);
		opened.mcp.setFixtureTools(["lookup", "installed"]);
		opened.dropWarmReviver(spawned.id);

		const cold = await opened.revive(spawned.id);
		const request = await opened.wake(cold.session, spawned.id);

		expect(cold.session.getEnabledToolNames()).not.toContain("mcp__fixture__installed");
		expect(cold.session.getEnabledToolNames()).toContain("mcp__fixture__lookup");
		expect(request.tools).toBe(spawned.lastRequest.tools);
	},
);

it("restores the effort an effort-hint subagent set live, with no ceiling, after task.maxEffort is lowered, as on main", async () => {
	const opened = await openReviveEnv({ "task.maxEffort": "high" });
	env = opened;
	opened.addModel("mock-thinking", { thinking: true });
	const parentModel = opened.addModel("mock-high", { thinking: true, efforts: [Effort.Medium, Effort.High] });
	const root = opened.createLiveParent({}, parentModel);
	opened.installColdReviver(root);
	const spawned = await opened.spawn(
		opened.taskSpawn(root, "SavedHigh", { model: "mock/mock-thinking", effort: "lo" }),
	);
	// What `agent://<id>/effort` writes on the live session, under the ceiling of the time.
	localSession(AgentRegistry.global().get(spawned.id)?.session).setThinkingLevel(Effort.High);
	await opened.park(spawned.id);
	cfgTaskMaxEffort.override(opened.settings, Effort.Low);
	opened.removeModel("mock/mock-thinking");
	opened.dropWarmReviver(spawned.id);

	const cold = await opened.revive(spawned.id);

	// As on `main`, the lowered `task.maxEffort` does not hold an effort-hint record revived from its stored session.
	expect(modelOf(cold.session)).toBe("mock/mock-high");
	expect(cold.build.options.thinkingLevelCeiling).toBeUndefined();
	expect(cold.session.thinkingLevel).toBe(Effort.High);
	expect((await opened.wake(cold.session, spawned.id)).reasoning).toBe(Effort.High);
});

it("holds a per-call record to the live task.maxEffort, ignoring a level an earlier build stored", async () => {
	const opened = await openReviveEnv({
		"task.perCallModel": "on",
		"task.maxEffort": "high",
		modelRoles: { default: SPAWN_MODEL, review: "mock/mock-thinking" },
	});
	env = opened;
	opened.addModel("mock-thinking", { thinking: true });
	const root = opened.createLiveParent();
	opened.installColdReviver(root);
	const spawned = await opened.spawn(
		opened.taskSpawn(root, "PerCallNoCeiling", { perCallModel: "mock/mock-thinking:high" }),
	);
	await opened.park(spawned.id);
	// The stored level is below the live task.maxEffort: used as a cap it would hold the worker at low.
	expect(
		await editStoredSpawnSpecs(spawned.sessionFile, spec => {
			spec.thinkingLevelCeiling = Effort.Low;
		}),
	).toBeGreaterThan(0);
	opened.dropWarmReviver(spawned.id);

	const cold = await opened.revive(spawned.id);

	expect(cold.build.options.thinkingLevelCeiling).toBe(Effort.High);
	expect(cold.session.thinkingLevel).toBe(Effort.High);
	expect((await opened.wake(cold.session, spawned.id)).reasoning).toBe(Effort.High);
});

it.each(["at its spawn", "after a revive in memory", "after a revive from the stored session"] as const)(
	"holds a subagent to main's task.maxEffortByModel ceiling %s",
	async stage => {
		// The entry caps the subagent's model, mock/mock-thinking, at low; every other model keeps task.maxEffort.
		const opened = await openReviveEnv({ "task.maxEffortByModel": { "mock-thinking": "low" } });
		env = opened;
		const capped = opened.addModel("mock-thinking", { thinking: true });
		const root = opened.createLiveParent();
		opened.installColdReviver(root);
		// An effort hint asks for more than the subagent's model may run at.
		const spawned = await opened.spawn(
			opened.taskSpawn(root, "PerModelCeiling", { model: "mock/mock-thinking", effort: "hi" }),
		);
		let session = localSession(AgentRegistry.global().get(spawned.id)?.session);
		let build = opened.builds.findLast(candidate => candidate.options.agentId === spawned.id);
		let reasoning = spawned.lastRequest.reasoning;
		if (stage !== "at its spawn") {
			await opened.park(spawned.id);
			if (stage === "after a revive from the stored session") opened.dropWarmReviver(spawned.id);
			({ session, build } = await opened.revive(spawned.id));
		}
		session.setThinkingLevel(Effort.High);
		if (stage !== "at its spawn") reasoning = (await opened.wake(session, spawned.id)).reasoning;

		expect(modelOf(session)).toBe("mock/mock-thinking");
		if (stage === "after a revive from the stored session") {
			// As on `main`: an effort-hint record revived from its stored session has no ceiling.
			expect(build?.options.thinkingLevelCeiling).toBeUndefined();
			expect(session.thinkingLevel).toBe(Effort.High);
			expect(reasoning).toBe(Effort.High);
		} else {
			expect(session.thinkingLevel).toBe(Effort.Low);
			expect(reasoning).toBe(Effort.Low);
			// The session keeps the ceiling per model: a fallback onto another model gets task.maxEffort.
			expect(effortCeilingFor(build?.options.thinkingLevelCeiling, capped)).toBe(Effort.Low);
			expect(effortCeilingFor(build?.options.thinkingLevelCeiling, opened.spawnModel)).toBe(
				cfgTaskMaxEffort.get(opened.settings),
			);
		}
		// The spawn spec stores no ceiling: no revive reads one.
		const [record] = await sessionInitRecords(spawned.sessionFile);
		expect((record?.spawnSpec as Record<string, unknown> | undefined)?.thinkingLevelCeiling).toBeUndefined();
	},
);

it.each(["after a revive in memory", "after a revive from the stored session"] as const)(
	"holds a per-call worker to its model's task.maxEffortByModel ceiling %s",
	async stage => {
		// The entry caps the per-call model, mock/mock-thinking, at low, below task.maxEffort.
		const opened = await openReviveEnv({
			"task.perCallModel": "on",
			"task.maxEffortByModel": { "mock-thinking": "low" },
			modelRoles: { default: SPAWN_MODEL, review: "mock/mock-thinking" },
		});
		env = opened;
		const capped = opened.addModel("mock-thinking", { thinking: true });
		const root = opened.createLiveParent();
		opened.installColdReviver(root);
		const spawned = await opened.spawn(
			opened.taskSpawn(root, "PerCallPerModel", { perCallModel: "mock/mock-thinking:high" }),
		);
		await opened.park(spawned.id);
		if (stage === "after a revive from the stored session") opened.dropWarmReviver(spawned.id);

		const { session, build } = await opened.revive(spawned.id);
		expect(session.thinkingLevel).toBe(Effort.Low);
		// What `agent://<id>/effort` writes on the live session: held to the ceiling of the session's model.
		session.setThinkingLevel(Effort.High);
		const { reasoning } = await opened.wake(session, spawned.id);

		expect(modelOf(session)).toBe("mock/mock-thinking");
		expect(session.thinkingLevel).toBe(Effort.Low);
		expect(reasoning).toBe(Effort.Low);
		expect(effortCeilingFor(build.options.thinkingLevelCeiling, capped)).toBe(Effort.Low);
	},
);

/** Spawns `task.maxEffort` caps, each under `low`: an effort hint, and a per-call model the review role approves. */
const LOW_CEILING_SPAWNS = {
	"an effort hint": {
		settings: { "task.maxEffort": "low" },
		spawn: { model: "mock/mock-thinking", effort: "hi" },
	},
	"a per-call model": {
		settings: {
			"task.perCallModel": "on",
			"task.maxEffort": "low",
			modelRoles: { default: SPAWN_MODEL, review: "mock/mock-thinking" },
		},
		spawn: { perCallModel: "mock/mock-thinking:high" },
	},
} as const;

it.each([
	{ kind: "an effort hint", stage: "in memory", ceiling: Effort.Low, level: Effort.Low },
	{ kind: "an effort hint", stage: "from the stored session", ceiling: undefined, level: Effort.High },
	{ kind: "a per-call model", stage: "in memory", ceiling: Effort.Low, level: Effort.Low },
	{ kind: "a per-call model", stage: "from the stored session", ceiling: Effort.High, level: Effort.High },
] as const)(
	"holds a subagent spawned with $kind to main's ceiling after task.maxEffort is raised, on a revive $stage",
	async ({ kind, stage, ceiling, level }) => {
		const opened = await openReviveEnv(LOW_CEILING_SPAWNS[kind].settings);
		env = opened;
		opened.addModel("mock-thinking", { thinking: true });
		const root = opened.createLiveParent();
		opened.installColdReviver(root);
		const spawned = await opened.spawn(opened.taskSpawn(root, "RaisedCeiling", LOW_CEILING_SPAWNS[kind].spawn));
		await opened.park(spawned.id);
		// The user raises task.maxEffort after the spawn.
		cfgTaskMaxEffort.override(opened.settings, Effort.High);
		if (stage === "from the stored session") opened.dropWarmReviver(spawned.id);

		const { session, build } = await opened.revive(spawned.id);
		// What `agent://<id>/effort` writes on the live session: held to the session's ceiling.
		session.setThinkingLevel(Effort.High);
		const { reasoning } = await opened.wake(session, spawned.id);

		// As on `main`: the revive in memory keeps the spawn's ceiling, low; from the stored session a per-call worker
		// takes the live one, high, and an effort-hint record gets none.
		expect(modelOf(session)).toBe("mock/mock-thinking");
		expect(build.options.thinkingLevelCeiling).toBe(ceiling);
		expect(session.thinkingLevel).toBe(level);
		expect(reasoning).toBe(level);
	},
);

it("keeps a per-call worker's unset effort where it resumes on a reasoning parent's model", async () => {
	const opened = await openReviveEnv({
		"task.perCallModel": "on",
		modelRoles: { default: SPAWN_MODEL, review: "mock/plain" },
	});
	env = opened;
	opened.addModel("plain");
	const parentModel = opened.addModel("parent-thinking", { thinking: true });
	const root = opened.createLiveParent({}, parentModel);
	opened.installColdReviver(root);
	// A model without thinking and no level: the spawn stores the unset selector, null.
	const spawned = await opened.spawn(
		opened.taskSpawn(root, "PerCallUnset", {
			agent: fixtureAgent({ thinkingLevel: undefined }),
			perCallModel: "mock/plain",
		}),
	);
	const [record] = await sessionInitRecords(spawned.sessionFile);
	expect((record?.spawnSpec as Record<string, unknown> | undefined)?.thinkingLevel).toBeNull();
	await opened.park(spawned.id);
	opened.removeModel("mock/plain");
	opened.dropWarmReviver(spawned.id);

	const cold = await opened.revive(spawned.id);

	expect(modelOf(cold.session)).toBe("mock/parent-thinking");
	expect(cold.session.configuredThinkingLevel()).toBeUndefined();
});

/** Opens a process whose registry also serves `remote/remote-model`, a model of another provider with a credential. */
async function openWithRemoteModel() {
	const opened = await openReviveEnv();
	env = opened;
	opened.authStorage.keys.setRuntime("remote", "test-key");
	opened.addModel("remote-model", { provider: "remote" });
	const root = opened.createLiveParent();
	opened.installColdReviver(root);
	return { env: opened, root };
}

it("revives an offline subagent on the parent's provider where its stored model is on another, unless its spawn held the model", async () => {
	const { env, root } = await openWithRemoteModel();
	const free = await env.spawn(env.taskSpawn(root, "OfflineFree", { model: "remote/remote-model" }));
	const held = await env.spawn(env.taskSpawn(root, "OfflineHeld", { model: "remote/remote-model" }));
	for (const spawned of [free, held]) await env.park(spawned.id);
	await holdNamedModel(held.sessionFile, "remote/remote-model");
	// Offline mode now holds every subagent request to the parent's provider, `mock`.
	cfgOffline.override(env.settings, true);
	for (const spawned of [free, held]) env.dropWarmReviver(spawned.id);

	const revived = await env.revive(free.id);
	expect(modelOf(revived.session)).toBe(SPAWN_MODEL);
	expect((await env.wake(revived.session, free.id)).model).toBe(SPAWN_MODEL);

	const builds = env.builds.length;
	await expect(env.revive(held.id)).rejects.toThrow("Offline mode");
	expect(env.builds.slice(builds).filter(build => build.options.agentId === held.id)).toEqual([]);
});

it("revives an offline subagent on its held model where a session-local switch is on another provider", async () => {
	const { env, root } = await openWithRemoteModel();
	const spawned = await env.spawn(env.taskSpawn(root, "OfflineSwitch"));
	// What `agent://<id>/model` writes on the live session.
	localSession(AgentRegistry.global().get(spawned.id)?.session).sessionManager.appendModelChange(
		"remote/remote-model",
		"temporary",
	);
	await env.park(spawned.id);
	cfgOffline.override(env.settings, true);
	env.dropWarmReviver(spawned.id);

	const cold = await env.revive(spawned.id);

	expect(modelOf(cold.session)).toBe(SPAWN_MODEL);
	expect((await env.wake(cold.session, spawned.id)).model).toBe(SPAWN_MODEL);
});

it("refuses an offline revive of a record with no spawn spec whose model is on another provider", async () => {
	const { env, root } = await openWithRemoteModel();
	const spawned = await env.spawn(env.taskSpawn(root, "OfflineOlder", { model: "remote/remote-model" }));
	await env.park(spawned.id);
	await editSessionRecords(spawned.sessionFile, record => record.type === "session_init" && delete record.spawnSpec);
	cfgOffline.override(env.settings, true);
	env.dropWarmReviver(spawned.id);

	await expect(env.revive(spawned.id)).rejects.toThrow("Offline mode");
	expect(AgentRegistry.global().get(spawned.id)?.session ?? undefined).toBeUndefined();
});
