import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	disableProvider,
	enableProvider,
	getDisabledProviders,
	isProviderEnabled,
	setDisabledProviders,
} from "@oh-my-pi/pi-coding-agent/capability";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BeforeSubagentSpawnEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import * as planHandoff from "@oh-my-pi/pi-coding-agent/plan-mode/plan-handoff";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";

import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createEvalCustomTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import {
	buildStructuredSubagentRecoveryHint,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { liveAfterGc } from "../helpers/gc";

import { cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgEvalToolsEnabled } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { cfgTaskEnableEffort } from "@oh-my-pi/pi-coding-agent/task/settings";

type Request = Partial<StructuredSubagentRequest>;
type Config = Record<string, unknown>;

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
	tools: ["read", "write", "ast_grep"],
	output: { type: "object", properties: { agent: { type: "boolean" } } },
};
const GPT = "openai/gpt-4o";

interface SessionOptions {
	cwd?: string;
	/** Loaded settings; otherwise isolated settings built from `config`. */
	settings?: Settings;
	config?: Config;
	planMode?: boolean;
	outputSchema?: unknown;
	outputSchemaMode?: "strict";
	sessionAgents?: readonly AgentDefinition[];
	/** The parent's effective thinking level, which caps its subagents. */
	thinkingLevel?: ThinkingLevel;
}

function session(options: SessionOptions = {}): ToolSession {
	return {
		cwd: options.cwd ?? "/tmp",
		hasUI: false,
		outputSchema: options.outputSchema,
		outputSchemaMode: options.outputSchemaMode,
		settings:
			options.settings ??
			Settings.isolated({
				"task.maxRecursionDepth": 2,
				"task.isolation.enabled": false,
				"isolation.backend": "rcopy",
				"task.enableLsp": true,
				...options.config,
			}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => options.sessionAgents ?? [],
		getThinkingLevel: () => options.thinkingLevel,
		getPlanModeState: () => (options.planMode ? { enabled: true } : undefined),
	} as unknown as ToolSession;
}

function request(overrides: Request = {}): StructuredSubagentRequest {
	return {
		session: session(),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
		...overrides,
	};
}

function result(): SingleResult {
	return {
		index: 0,
		id: "Worker",
		agent: "worker",
		agentSource: "bundled",
		task: "Inspect the target.",
		exitCode: 0,
		output: '{"ok":true}',
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
}

function mockDiscovery(agent: AgentDefinition = AGENT): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
}

/** Records every executor dispatch and settles it with `result()` plus `patch`. */
function captureDispatch(patch: Partial<SingleResult> = {}): executorModule.ExecutorOptions[] {
	const dispatched: executorModule.ExecutorOptions[] = [];
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		dispatched.push(options);
		return { ...result(), ...patch };
	});
	return dispatched;
}

const leased: string[] = [];
/** Runs a retained invocation; its artifacts are removed after the test. */
async function settle(overrides: Request = {}) {
	const settled = await runStructuredSubagent(request({ retainArtifacts: true, ...overrides }));
	leased.push(settled.artifactsDir);
	return settled;
}

const isolated = (config: Config = {}): Request => ({
	session: session({ config: { "task.isolation.enabled": true, ...config } }),
	isolation: { requested: true },
});

/** Stubs isolated execution; returns a getter for the artifacts dir the run was given. */
function mockIsolatedRun(patch: Partial<SingleResult>): () => string | undefined {
	let artifactsDir: string | undefined;
	vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" } as never);
	vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async ({ baseOptions }) => {
		artifactsDir = baseOptions.artifactsDir;
		return { ...result(), ...patch };
	});
	return () => artifactsDir;
}

/**
 * Settings loaded from a temp agent dir (initial `config.yml` = `agentConfig`) for a temp project,
 * whose `.omp/config.yml` is `projectConfig` when given.
 */
async function liveSettings(agentConfig = "{}\n", projectConfig?: string) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-structured-live-"));
	const projectDir = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const configPath = path.join(agentDir, "config.yml");
	await fs.mkdir(projectDir, { recursive: true });
	await Bun.write(configPath, agentConfig);
	if (projectConfig !== undefined) await Bun.write(path.join(projectDir, ".omp", "config.yml"), projectConfig);
	const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
	return {
		settings,
		projectDir,
		configPath,
		async [Symbol.asyncDispose]() {
			settings.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		},
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	resetRegisteredArtifactDirsForTests();
	await Promise.all(leased.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("structured subagent policy", () => {
	interface PolicyCase {
		agent?: Partial<AgentDefinition>;
		session?: SessionOptions;
		call?: Request;
	}
	const resolvePolicy = ({ agent, session: options, call }: PolicyCase) => {
		mockDiscovery({ ...AGENT, ...agent });
		return resolveEffectiveSubagentPolicy(request({ session: session(options), ...call }));
	};
	const tagged = { sessionAgents: [{ ...AGENT, name: "m1", model: ["a/x"] }] };
	const AX = { agent: { name: "m1" }, modelOverride: ["a/x"] };
	const BY = { name: "m1", model: ["b/y"] };
	const config = (settings: Config): PolicyCase => ({ session: { config: settings } });
	const tier = (overrides: Config) => config({ "task.agentServiceTierOverrides": overrides });
	const threshold = (overrides: Config) => config({ "task.agentCompactionThresholdOverrides": overrides });
	const retention = (overrides: Config) => config({ "task.agentCacheRetentionOverrides": overrides });
	const ROLES = { request: GPT, override: GPT, definition: GPT };
	/** The agent selects `model` (default `@definition`); every role alias resolves to GPT. */
	const roles = (call: Request, settings: Config = {}, model = "@definition"): PolicyCase => ({
		agent: { model: [model] },
		session: { config: { modelRoles: ROLES, ...settings } },
		call,
	});
	const override = (worker: string) => ({ "task.agentModelOverrides": { worker } });
	const EMPTY_ALIAS = { ...override("@empty"), modelRoles: { ...ROLES, empty: "" } };
	const DEFINITION = { modelRole: "definition", modelOverride: [GPT] };
	const NO_APPLY = { "task.isolation.apply": false };
	const effortAgents = [
		{ ...AGENT, name: "m1", model: ["mock/x:high"], thinkingLevel: Effort.High },
		{ ...AGENT, name: "m2", model: ["mock/x"], thinkingLevel: Effort.Medium },
	];
	const effort = (agent: string): PolicyCase => ({
		session: { sessionAgents: effortAgents },
		call: { agent, effort: "hi" },
	});
	const inherited = { outputSchema: { session: true } };
	const callerSchema = { type: "object", properties: { caller: { type: "string" } } };
	const strictCaller = { outputSchema: callerSchema, schemaMode: "strict" } as const;
	const PERCENT_80 = { thresholdPercent: 80, thresholdTokens: -1 };
	const PERMISSIVE_AGENT = { source: "agent", mode: "permissive" };

	it.each<[string, PolicyCase, object]>([
		["a tagged agent (task)", { session: tagged, call: { agent: "m1" } }, AX],
		["a tagged agent (eval)", { session: tagged, call: { agent: "m1", invocationKind: "eval" } }, AX],
		["discovered over tagged", { agent: BY, session: tagged, call: { agent: "m1" } }, { modelOverride: ["b/y"] }],
		["an exact service tier", tier({ worker: "priority" }), { serviceTierOverride: "priority" }],
		["no tier for another case", tier({ Worker: "priority" }), { serviceTierOverride: undefined }],
		["an exact threshold", threshold({ worker: "80%", task: 90000 }), { compactionThresholdOverride: PERCENT_80 }],
		["no threshold for another case", threshold({ Worker: "80%" }), { compactionThresholdOverride: undefined }],
		["no threshold from the task key", threshold({ task: 90000 }), { compactionThresholdOverride: undefined }],
		["an exact cache retention", retention({ worker: "short", task: "none" }), { cacheRetentionOverride: "short" }],
		["no cache retention for another case", retention({ Worker: "short" }), { cacheRetentionOverride: undefined }],
		["role: request alias first", roles({ model: "@request" }, override("@override")), { modelRole: "request" }],
		["role: override alias next", roles({}, override("@override")), { modelRole: "override" }],
		["no role: concrete override", roles({}, override(GPT)), { modelRole: undefined }],
		["no role: explicit selector", roles({ model: GPT }), { modelRole: undefined }],
		["role: definition alias", roles({}), DEFINITION],
		["role: definition past an empty selector", roles({ model: "" }), DEFINITION],
		["role: definition past an empty override", roles({}, override("")), DEFINITION],
		["role: definition past an empty alias", roles({}, EMPTY_ALIAS), DEFINITION],
		["role: suffixed alias", roles({}, {}, "@definition:high"), { modelRole: "definition" }],
		["auto-apply (task)", { call: isolated() }, { applyChanges: true }],
		["capture when apply is off", { call: isolated(NO_APPLY) }, { applyChanges: false }],
		["auto-apply (eval)", { call: { ...isolated(NO_APPLY), invocationKind: "eval" } }, { applyChanges: true }],
		["no effort hint for a level-tagged agent", effort("m1"), { effort: undefined }],
		["the effort hint for others", effort("m2"), { effort: "hi" }],
		[
			"read-only tools without LSP or IRC in plan mode",
			{ session: { planMode: true }, call: { enableLsp: true, enableIrc: true } },
			{
				effectiveAgent: { tools: ["read", "grep", "glob", "web_search", "ast_grep"], spawns: undefined },
				enableLsp: false,
				enableIrc: false,
			},
		],
		[
			"the caller schema first",
			{ session: inherited, call: strictCaller },
			{ schema: { schema: callerSchema, source: "caller", mode: "strict", outputSchemaOverridesAgent: true } },
		],
		["the agent schema next", { session: inherited }, { schema: { source: "agent", schema: AGENT.output } }],
		[
			"the inherited session schema and mode last",
			{ agent: { output: undefined }, session: { ...inherited, outputSchemaMode: "strict" } },
			{ schema: { source: "session", mode: "strict", outputSchemaOverridesAgent: false } },
		],
		["an invalid agent schema permissively", { agent: { output: false } }, { schema: PERMISSIVE_AGENT }],
		["no result contract when the caller opts out", { call: { structured: false } }, { structured: false }],
		[
			"the agent's own contract when it opts in past the caller",
			{ agent: { structured: true }, call: { structured: false } },
			{ structured: true, schema: { source: "agent", schema: AGENT.output } },
		],
	])("resolves %s", async (_name, policyCase, expected) => {
		expect(await resolvePolicy(policyCase)).toMatchObject(expected);
	});

	it.each<[string, PolicyCase, string]>([
		[
			"an untagged pseudonym",
			{ session: tagged, call: { agent: "m9" } },
			'Unknown agent "m9". Available: worker, m1',
		],
		[
			"an invalid schema under inherited strict mode",
			{ agent: { output: undefined }, session: { outputSchema: false, outputSchemaMode: "strict" } },
			"Invalid strict effective output schema: boolean false schema rejects all outputs",
		],
	])("rejects %s", async (_name, policyCase, message) => {
		await expect(resolvePolicy(policyCase)).rejects.toThrow(message);
	});

	it("rescans agents when a plugin provider is disabled while an earlier discovery is in flight", async () => {
		const previouslyDisabled = getDisabledProviders();
		enableProvider("omp-plugins");
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let scans = 0;
		vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async () => {
			const pluginsEnabled = isProviderEnabled("omp-plugins");
			if (++scans === 1) {
				firstEntered.resolve();
				await releaseFirst.promise;
			}
			const agents = pluginsEnabled ? [AGENT, { ...AGENT, name: "plugin-worker" }] : [AGENT];
			return { agents, projectAgentsDir: null };
		});
		try {
			const first = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			await firstEntered.promise;
			disableProvider("omp-plugins");
			const second = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			releaseFirst.resolve();

			expect((await first).agent.name).toBe("plugin-worker");
			await expect(second).rejects.toThrow('Unknown agent "plugin-worker"');
		} finally {
			setDisabledProviders(previouslyDisabled);
		}
	});

	it("rejects recursion, plan-mode isolation controls, and plan-mode eval tools before discovery", async () => {
		const discover = vi.spyOn(discoveryModule, "discoverAgents");
		const previous = Bun.env.PI_BLOCKED_AGENT;
		Bun.env.PI_BLOCKED_AGENT = "worker";
		try {
			for (const invocationKind of ["task", "eval"] as const) {
				const error = await resolveEffectiveSubagentPolicy(request({ invocationKind })).catch((e: unknown) => e);
				expect(error).toBeInstanceOf(StructuredSubagentError);
				expect((error as Error).message).toBe(
					"Cannot spawn worker agent from within itself (recursion prevention). Use a different agent type.",
				);
			}
		} finally {
			if (previous === undefined) delete Bun.env.PI_BLOCKED_AGENT;
			else Bun.env.PI_BLOCKED_AGENT = previous;
		}

		const planSession = session({ planMode: true });
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: planSession, isolation: { requested: false } })),
		).rejects.toThrow("isolation, apply, and merge controls are unavailable in plan mode");
		cfgEvalToolsEnabled.set(planSession.settings, true);
		const parameters = { type: "object", properties: {} };
		const descriptor = { name: "word_count", description: "Count words", parameters, language: "python" as const };
		const customTools = createEvalCustomTools(planSession, [descriptor]);
		await expect(resolveEffectiveSubagentPolicy(request({ session: planSession, customTools }))).rejects.toThrow(
			"Eval-defined tools are unavailable in plan mode.",
		);
		expect(discover).not.toHaveBeenCalled();
	});

	it("reloads project task, retry, and service-tier policy before each launch", async () => {
		await using live = await liveSettings("task:\n  enableEffort: true\nretry:\n  modelFallback: true\n");
		await Bun.write(
			path.join(live.projectDir, ".omp", "config.yml"),
			"task:\n  agentModelOverrides:\n    hot-worker: xai-oauth/grok-4.6:medium\n  enableEffort: false\nretry:\n  modelFallback: false\n",
		);
		await Bun.write(
			path.join(live.projectDir, ".omp", "agents", "hot-worker.md"),
			"---\nname: hot-worker\ndescription: Newly added worker.\nmodel: openai/gpt-4o\n---\n\nInspect the assignment.\n",
		);
		const liveSession = session({ cwd: live.projectDir, settings: live.settings });

		const policy = await resolveEffectiveSubagentPolicy(request({ session: liveSession, agent: "hot-worker" }));

		expect(policy.modelOverride).toEqual(["xai-oauth/grok-4.6:medium"]);
		expect(cfgTaskEnableEffort.get(live.settings)).toBe(false);
		expect(cfgRetryModelFallback.get(live.settings)).toBe(false);
		mockDiscovery();
		for (const tier of ["priority", "none"] as const) {
			await Bun.write(live.configPath, `task:\n  agentServiceTierOverrides:\n    worker: ${tier}\n`);
			const reloaded = await resolveEffectiveSubagentPolicy(request({ session: liveSession }));
			expect(reloaded.serviceTierOverride).toBe(tier);
		}
	});
});

describe("structured subagent dispatch", () => {
	it("forwards parent-authorized model agents and exempts a level-tagged one from effort hints and the parent's effort", async () => {
		mockDiscovery();
		const inheritedAgent: AgentDefinition = { ...AGENT, name: "m1", model: ["b/y:high"], thinkingLevel: Effort.High };
		const levelless: AgentDefinition = { ...AGENT, name: "m2", model: ["b/y"], thinkingLevel: "auto" };
		const parent = session({ sessionAgents: [inheritedAgent, levelless], thinkingLevel: ThinkingLevel.Low });
		const dispatched = captureDispatch();
		await settle({ session: parent, agent: "m1", effort: "hi" });
		await settle({ session: parent, agent: "m2" });

		expect(dispatched[0]).toMatchObject({
			inheritedSessionAgents: [inheritedAgent, levelless],
			thinkingLevel: Effort.High,
		});
		expect(dispatched[0]?.effort).toBeUndefined();
		expect(dispatched[0]?.parentThinkingLevel).toBeUndefined();
		// A tag without a level picks only the model: the parent's effort still caps it.
		expect(dispatched[1]?.parentThinkingLevel).toBe(ThinkingLevel.Low);
	});

	it("pins a tagged agent to its model until an operator override or a spawn hook replaces it", async () => {
		mockDiscovery();
		const tagged: AgentDefinition = { ...AGENT, name: "m1", model: ["b/y"] };
		const dispatched = captureDispatch();
		const spawnTagged = (config: Config = {}, reroute?: string) => {
			const parent = session({ sessionAgents: [tagged], config });
			if (reroute) parent.emitBeforeSubagentSpawn = async () => ({ model: reroute });
			return settle({ session: parent, agent: "m1" });
		};

		await spawnTagged();
		await spawnTagged({ "task.agentModelOverrides": { m1: GPT } });
		await spawnTagged({}, GPT);
		await settle();

		expect(dispatched.map(options => options.pinnedModel)).toEqual([true, false, false, false]);
	});

	it("holds the parent on an inline child until it settles, but not on a detached one", async () => {
		mockDiscovery();
		const awaits = AgentRegistry.global().awaits;
		const heldDuringRun: boolean[] = [];
		const childIds: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			childIds.push(options.id);
			heldDuringRun.push(awaits.blocksOn("Main", options.id, Date.now()));
			return result();
		});

		await settle({ detached: false });
		await settle({ detached: true });

		expect(heldDuringRun).toEqual([true, false]);
		expect(awaits.blocksOn("Main", childIds[0]!, 0)).toBe(false);
	});

	it("normalizes a lone step without stepping, steps several, and keeps spawn handles out of the HUD", async () => {
		mockDiscovery();
		const dispatched = captureDispatch();
		await settle({ steps: ["# Target\r\nsrc/a.ts\n"], identity: { id: "AuthLoader", label: "AuthLoader" } });
		await settle({ steps: ["Add the parser.", "Wire it in."] });
		await settle({ invocationKind: "eval", identity: { label: "Refactor the auth flow" } });

		expect(dispatched[0]).toMatchObject({ task: "# Target\nsrc/a.ts", id: "AuthLoader" });
		expect(dispatched[0]?.steps).toBeUndefined();
		expect(dispatched[0]?.description).toBeUndefined();
		expect(dispatched[1]?.steps).toHaveLength(2);
		expect(dispatched[2]?.description).toBe("Refactor the auth flow");
	});

	it("reuses a cached output manager across concurrent allocations and sanitizes artifact ids", async () => {
		mockDiscovery();
		const sharedSession = session();
		const dispatched = captureDispatch();
		const run = () => settle({ session: sharedSession, identity: { label: "../../Worker" } });
		await Promise.all([run(), run()]);
		expect(dispatched.map(options => options.id).sort()).toEqual(["Worker", "Worker-2"]);
	});

	it("rejects an invalid caller schema before executor dispatch in both modes", async () => {
		mockDiscovery();
		const dispatch = vi.spyOn(executorModule, "runSubprocess");
		await expect(runStructuredSubagent(request({ outputSchema: false, schemaMode: "permissive" }))).rejects.toThrow(
			"Invalid caller output schema: boolean false schema rejects all outputs",
		);
		await expect(runStructuredSubagent(request({ outputSchema: false, schemaMode: "strict" }))).rejects.toThrow(
			"Invalid strict caller output schema: boolean false schema rejects all outputs",
		);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("lets before_subagent_spawn reroute a dispatch keeping its role, or block it before leasing", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const OPUS = "anthropic/claude-opus-4-5";
		const childSession = session({ config: { modelRoles: { definition: OPUS } } });
		const events: BeforeSubagentSpawnEvent[] = [];
		childSession.emitBeforeSubagentSpawn = async event => {
			events.push(event);
			return events.length === 1 ? { model: GPT, note: "pool test" } : { block: true, reason: "pool exhausted" };
		};
		const dispatched = captureDispatch();

		// Frontend preflight is side-effect free: stateful routers must not advance.
		await resolveEffectiveSubagentPolicy(request({ session: childSession }));
		expect(events).toEqual([]);

		await runStructuredSubagent(request({ session: childSession }));
		expect(dispatched[0]).toMatchObject({ modelOverride: [GPT], modelRole: "definition", modelRoute: "pool test" });
		expect(events[0]).toEqual({
			type: "before_subagent_spawn",
			agent: "worker",
			invocationKind: "task",
			modelRole: "definition",
			patterns: [OPUS],
		});

		for (const index of [undefined, 2]) {
			const blocked = request({
				session: childSession,
				parentToolCallId: "call_task",
				index,
				identity: { label: "Cheap" },
			});
			const error = await runStructuredSubagent(blocked).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(StructuredSubagentError);
			expect(error).toMatchObject({ kind: "preflight", message: "pool exhausted" });
		}
		expect(
			events
				.slice(1)
				.map(({ spawnKey, parentToolCallId, itemIndex }) => ({ spawnKey, parentToolCallId, itemIndex })),
		).toEqual([
			{ spawnKey: "Cheap", parentToolCallId: "call_task", itemIndex: 0 },
			{ spawnKey: "Cheap", parentToolCallId: "call_task", itemIndex: 2 },
		]);
		expect(dispatched).toHaveLength(1);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("suppresses plan capability sources while preserving non-plan propagation", async () => {
		mockDiscovery();
		const mcpManager = {};
		const extensionPaths = ["/plugins/example.ts"];
		const preparedExtensions = [
			{ path: extensionPaths[0], resolvedPath: extensionPaths[0], factory: () => {}, error: null },
		];
		const customToolPaths = [{ path: "/tools/example.ts", source: "project" }];
		const sources = { mcpManager, extensionPaths, customToolPaths };
		let explicitRoot = "/plugins/explicit";
		const extensionRoots = () => ({
			explicit: [explicitRoot],
			mode: "explicit-only" as const,
			configured: ["/plugins/configured"],
			configuredLevel: "project" as const,
		});
		const getApiKey = async () => "exact-account-key";
		const options = captureDispatch();
		for (const runSession of [
			Object.assign(session({ planMode: true }), sources),
			Object.assign(session(), sources, { preparedExtensions, effectiveExtensionRoots: extensionRoots }),
			Object.assign(session(), { enableMCP: false }),
			Object.assign(session(), sources, { restrictToolNames: true, getApiKey }),
		]) {
			await settle({ session: runSession });
		}

		const suppressed = {
			enableMCP: false,
			restrictToolNames: true,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
		};
		expect(options[0]).toMatchObject(suppressed);
		expect(options[1]).toMatchObject({
			enableMCP: true,
			restrictToolNames: false,
			mcpManager,
			preloadedExtensionPaths: extensionPaths,
			preloadedPreparedExtensions: preparedExtensions,
			preloadedCustomToolPaths: customToolPaths,
		});
		expect(options[1]?.extensionRoots?.()).toEqual(extensionRoots());
		explicitRoot = "/plugins/explicit-after-spawn";
		expect(options[1]?.extensionRoots?.().explicit).toEqual([explicitRoot]);
		expect(options[2]).toMatchObject({ enableMCP: false });
		expect(options[3]).toMatchObject({ ...suppressed, getApiKey });
		for (const index of [0, 2, 3]) expect(options[index]?.mcpManager).toBeUndefined();
	});

	it("forwards a restricted parent's extension-tool opt-in to its children (#20291)", async () => {
		mockDiscovery();
		const preparedExtensions = [{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: () => {}, error: null }];
		const options = captureDispatch();
		for (const runSession of [
			Object.assign(session(), { preparedExtensions, restrictToolNames: true, allowRestrictedExtensionTools: true }),
			Object.assign(session(), { preparedExtensions, restrictToolNames: true }),
		]) {
			await settle({ session: runSession });
		}

		expect(options[0]).toMatchObject({
			restrictToolNames: true,
			allowRestrictedExtensionTools: true,
			preloadedPreparedExtensions: preparedExtensions,
		});
		expect(options[1]?.allowRestrictedExtensionTools).toBeFalsy();
	});

	it("keeps nothing of the spawning session alive in what a parked child retains", async () => {
		// A parked child keeps its spawn options (its revive capture) while revivable. Nothing in them may
		// hold the spawning session: a lead whose lanes spawn reviewers would keep every finished lane alive.
		mockDiscovery();
		const roots = { explicit: [], mode: "merge" as const, configured: [], configuredLevel: "user" as const };
		const extensionRoots = () => roots;
		// createAgentSession gives every tool session its own protocol options; the fallback built from a
		// bare test session would close over that session.
		const localProtocolOptions = { getArtifactsDir: () => null, getSessionId: () => null };
		const parameters = { type: "object", properties: {} };
		const descriptor = {
			name: "review_echo",
			description: "Echo a review note.",
			parameters,
			language: "python" as const,
		};
		// What the executor carries past the run; these four end with it.
		const runScoped = new Set(["onProgress", "onToolResult", "onCleanupDeferred", "signal"]);
		const kept: Array<Partial<executorModule.ExecutorOptions>> = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async executorOptions => {
			kept.push(Object.fromEntries(Object.entries(executorOptions).filter(([key]) => !runScoped.has(key))));
			return result();
		});
		const spawners: WeakRef<ToolSession>[] = [];
		for (let i = 0; i < 3; i++) {
			const parent = session();
			cfgEvalToolsEnabled.set(parent.settings, true);
			Object.assign(parent, { effectiveExtensionRoots: extensionRoots, localProtocolOptions });
			spawners.push(new WeakRef(parent));
			await settle({ session: parent, customTools: createEvalCustomTools(parent, [descriptor]) });
		}
		// The spy's call log holds each run's whole options; keep only `kept`.
		vi.restoreAllMocks();

		// A leak pins every spawner; the conservative stack scan may pin the last one dropped (see liveAfterGc).
		expect(await liveAfterGc(spawners)).toBeLessThanOrEqual(1);
		expect(kept).toHaveLength(3);
		for (const options of kept) {
			expect(options.extensionRoots?.()).toBe(roots);
			expect(options.customTools?.map(tool => tool.name)).toEqual(["review_echo"]);
		}
		// With its spawner gone, the child's kernel-defined tool reports itself unavailable.
		const outcome = await kept[0]!.customTools![0]!.execute("call-1", {}, undefined, undefined as never, undefined);
		expect(outcome.content).toEqual([
			{
				type: "text",
				text: expect.stringContaining('The session whose python kernel defined "review_echo" has ended.'),
			},
		]);
	});
});

describe("structured subagent artifacts and results", () => {
	// PR #10625 review: a failed run stays interrogable via agent://<id> when it yielded schema-valid
	// data (even past its runtime limit) or ran detached; other failed handles are cleaned.
	it.each<[string, Partial<SingleResult>, Request, boolean]>([
		["retains a successful run", {}, {}, true],
		[
			"retains a failed run that yielded schema-valid output",
			{
				exitCode: 1,
				structuredOutput: { source: "agent", mode: "permissive", status: "valid", data: { ok: true } },
			},
			{},
			true,
		],
		["retains a failed detached run without valid output", { exitCode: 1 }, { detached: true }, true],
		["cleans a failed nonisolated eval handle", { exitCode: 1 }, { invocationKind: "eval" }, false],
	])("leases temporary artifacts for agent URLs and %s", async (_name, patch, overrides, retained) => {
		mockDiscovery();
		let existedDuringRun = false;
		let artifactsDir = "";
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir ?? "";
			existedDuringRun = (await fs.stat(artifactsDir)).isDirectory();
			return { ...result(), error: patch.exitCode ? "agent failed" : undefined, ...patch };
		});

		const settled = await settle(overrides);

		expect(existedDuringRun).toBe(true);
		expect(settled).toMatchObject({ artifactsDir, temporaryArtifacts: true });
		expect(path.basename(artifactsDir)).toMatch(/^omp-(task|eval-agent)-/);
		expect(settled.result.structuredOutput).toMatchObject({ source: "agent", mode: "permissive" });
		if (retained) {
			expect(artifactsDirsFromRegistry()).toContain(artifactsDir);
			await expect(fs.stat(artifactsDir)).resolves.toBeDefined();
		} else {
			expect(artifactsDirsFromRegistry()).toEqual([]);
			await expect(fs.stat(artifactsDir)).rejects.toThrow();
		}
		if (!patch.exitCode) expect(settled.result.structuredOutput?.data).toEqual({ ok: true });
	});

	it("keeps a parked agent's transcript in a temporary lease until its lifecycle releases it", async () => {
		// `--no-session` runs lease a temp dir that also holds the child's transcript. The async job's
		// cleanup used to delete it once the result was delivered, so a message to the parked agent
		// failed to revive it (ENOENT on `<id>.jsonl`).
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		try {
			mockDiscovery();
			let transcript = "";
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				// What the executor does for a kept-alive child: transcript in the lease, then lifecycle adoption.
				transcript = path.join(options.artifactsDir!, `${options.id}.jsonl`);
				await Bun.write(transcript, "{}\n");
				const ref = AgentRegistry.global().register({
					id: options.id,
					displayName: "worker",
					kind: "sub",
					session: null,
					sessionFile: transcript,
					status: "parked",
				});
				AgentLifecycleManager.global().adopt(options.id, { idleTtlMs: 0, onRelease: options.onRelease }, ref);
				return { ...result(), id: options.id };
			});
			const retained: Array<() => Promise<void>> = [];

			const settled = await settle({ detached: true, onArtifactsRetained: cleanup => retained.push(cleanup) });
			expect(retained).toHaveLength(1);
			await retained[0]!();

			expect(await Bun.file(transcript).exists()).toBe(true);
			expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
			expect(await AgentLifecycleManager.global().release(settled.result.id)).toBe(true);
			await expect(fs.stat(settled.artifactsDir)).rejects.toThrow();
			expect(artifactsDirsFromRegistry()).toEqual([]);
		} finally {
			await AgentLifecycleManager.global().dispose();
			AgentRegistry.resetGlobalForTests();
		}
	});

	it("reports a run that failed before yielding as unavailable, not schema-invalid", async () => {
		// Production 2026-09-21: a stream that died mid-prose was delivered as "schema invalid" with its
		// half-streamed text as payload. Nothing was validated: status is "unavailable", the error is the
		// provider's, and the partial prose is not presented as data.
		mockDiscovery();
		const error = "Anthropic stream envelope error: stream ended before message_stop";
		captureDispatch({ exitCode: 1, output: "I'll systematically investigate the codebase", stderr: error, error });

		const settled = await settle({ retainArtifacts: false });

		expect(settled.result.structuredOutput).toEqual({
			source: "agent",
			mode: "permissive",
			status: "unavailable",
			error,
		});
	});

	it("does not return unavailable structured metadata without an effective schema", async () => {
		mockDiscovery({ ...AGENT, output: undefined });
		captureDispatch({ structuredOutput: { source: "none", mode: "permissive", status: "unavailable" } });
		expect((await settle()).result).not.toHaveProperty("structuredOutput");
	});

	it("unregisters and removes a temporary lease when output ID allocation or plan loading fails", async () => {
		mockDiscovery();
		const remove = vi.spyOn(fs, "rm");
		const expectLeaseRemoved = async (run: Promise<unknown>, message: string) => {
			remove.mockClear();
			await expect(run).rejects.toThrow(`Subagent execution failed: ${message}`);
			const artifactsDir = remove.mock.calls[0]?.[0];
			expect(typeof artifactsDir).toBe("string");
			expect(artifactsDirsFromRegistry()).toEqual([]);
			await expect(fs.stat(artifactsDir as string)).rejects.toThrow();
		};

		const failingSession = session();
		failingSession.agentOutputManager = {
			allocate: async () => {
				throw new Error("allocate failed");
			},
		} as unknown as ToolSession["agentOutputManager"];
		await expectLeaseRemoved(runStructuredSubagent(request({ session: failingSession })), "allocate failed");

		vi.spyOn(planHandoff, "loadOverallPlanReference").mockRejectedValue(new Error("plan unavailable"));
		await expectLeaseRemoved(runStructuredSubagent(request()), "plan unavailable");
	});

	it("persists nested patch text in the recovery hint, or names why it could not", async () => {
		using dir = TempDir.createSync("omp-structured-subagent-");
		const nestedPatches = [{ relativePath: "sub/nested", patch: "diff --git a/file b/file\n" }];
		const completed = {
			...result(),
			patchPath: "/recovery/Worker.patch",
			branchName: "omp/task/Worker",
			nestedPatches,
		};

		const hint = await buildStructuredSubagentRecoveryHint(completed, dir.join("ok"));
		const nestedPath = dir.join("ok", "Worker.nested-0-sub_nested.patch");

		expect(hint).toContain("Captured patch preserved at /recovery/Worker.patch.");
		expect(hint).toContain(`Captured nested patch preserved at ${nestedPath}.`);
		expect(hint).toContain("Captured branch preserved as omp/task/Worker.");
		expect(await Bun.file(nestedPath).text()).toBe("diff --git a/file b/file\n");

		// `Bun.write` creates missing parents; a regular file in place of the directory makes it fail.
		await Bun.write(dir.join("file"), "");
		const failed = await buildStructuredSubagentRecoveryHint({ ...result(), nestedPatches }, dir.join("file"));
		expect(failed).toMatch(/Nested patches could not be written: .*(ENOTDIR|EEXIST)/);
		expect(failed).not.toContain("Captured nested patch preserved");
	});

	it("cleans ephemeral artifacts when isolation setup fails without recovery", async () => {
		mockDiscovery();
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockRejectedValue(new Error("not a repository"));
		await expect(runStructuredSubagent(request(isolated()))).rejects.toThrow(
			"Isolated subagent execution could not be prepared: not a repository",
		);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("names the preserved branch when nested persistence fails after a branch commit", async () => {
		mockDiscovery();
		mockIsolatedRun({
			branchName: "omp/task/Worker",
			branchBaseSha: "base",
			nestedPatches: [{ relativePath: "inner", patch: "diff --git a/b.txt b/b.txt\n" }],
			error: "Nested patch capture failed: ENOSPC. Isolation workspace retained at /wt/abc.",
		});
		expect((await settle(isolated())).mergeSummary).toContain("omp/task/Worker");
	});

	it.each<[string, Partial<SingleResult>, Config, RegExp]>([
		["a failed run for recovery", { exitCode: 1, error: "agent failed" }, {}, /^$/],
		[
			"a successful task run when auto-apply is disabled",
			{},
			{ "task.isolation.apply": false },
			/\/recovery\/Worker\.patch/,
		],
	])("retains isolated artifacts of %s", async (_name, patch, config, summary) => {
		mockDiscovery();
		const artifactsDir = mockIsolatedRun({ patchPath: "/recovery/Worker.patch", ...patch });
		const merge = vi.spyOn(isolationRunner, "mergeIsolatedChanges");

		const settled = await settle(isolated(config));

		expect(merge).not.toHaveBeenCalled();
		expect(settled.changesApplied).toBeNull();
		expect(settled.mergeSummary).toMatch(summary);
		expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
		await expect(fs.stat(artifactsDir() ?? "")).resolves.toBeDefined();
	});
});

describe("per-call model preflight", () => {
	const target = createMockModel({ id: "target" });
	const other = createMockModel({ id: "other" });
	const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
	interface PerCallCase {
		config?: Config;
		agent?: AgentDefinition;
		sessionAgents?: AgentDefinition[];
		/** Registry has no available models yet. */
		cold?: boolean;
		/** Background model discovery is still running. */
		refreshing?: boolean;
		call: Request;
	}
	function perCallSession({ config, sessionAgents = [], cold, refreshing }: Omit<PerCallCase, "call">): ToolSession {
		return Object.assign(session({ config: { "task.perCallModel": "on", ...config }, sessionAgents }), {
			getActiveModelString: () => "mock/parent",
			modelRegistry: {
				getAll: () => [target, other, painter],
				getAvailable: (kind?: string) => (cold ? [] : kind === "chat" ? [target, other] : [target, other, painter]),
				awaitBackgroundRefresh: async () => {},
				isBackgroundRefreshPending: () => refreshing === true,
			},
		});
	}
	const resolvePerCall = ({ agent, call, ...rest }: PerCallCase) => {
		mockDiscovery(agent);
		return resolveEffectiveSubagentPolicy(request({ session: perCallSession(rest), ...call }));
	};
	const OWN = { ...AGENT, model: ["mock/agent-own"] };
	const REVIEW = { modelRoles: { review: "mock/target" } };
	const TAGGED: AgentDefinition = { ...AGENT, name: "m1", model: ["mock/target:high"], thinkingLevel: Effort.High };
	/** A call requesting `perCallModel`; `mock/target` is an approved review role unless `extra.config` replaces it. */
	const pick = (perCallModel: string | string[], extra: Partial<PerCallCase> = {}): PerCallCase => ({
		config: REVIEW,
		...extra,
		call: { perCallModel, ...extra.call },
	});
	const mode = (perCallModel: string) => ({ ...REVIEW, "task.perCallModel": perCallModel });
	const ROUTED = { modelOverride: ["mock/target:high"], parentActiveModelPattern: undefined };
	const deferred = (model: string) => ({ modelOverride: [model], perCallModelGrants: expect.anything() });
	const LOW = { modelOverride: ["mock/target:low"] };
	const discoveredM1 = { ...AGENT, name: "m1", source: "project" as const, thinkingLevel: Effort.High };
	const untaggedM1 = { ...AGENT, name: "m1", model: ["mock/target"], thinkingLevel: "auto" as const };
	/** `model` requested for an agent with its own model while the `review` role is set to `value`. */
	const role = (value: string, model = "@review") =>
		pick(model, { agent: OWN, config: { modelRoles: { review: value } } });
	const expanded = (model: string) => ({
		modelOverride: [model],
		modelRole: "review",
		parentActiveModelPattern: undefined,
	});

	it.each<[string, PerCallCase, object]>([
		["routes an approved model above the agent's own (on, task)", pick("mock/target:high", { agent: OWN }), ROUTED],
		[
			"routes an approved model above the agent's own (eval, eval)",
			pick("mock/target:high", { agent: OWN, config: mode("eval"), call: { invocationKind: "eval" } }),
			ROUTED,
		],
		[
			"defers an unloaded model while discovery runs",
			pick("mock/missing", { refreshing: true }),
			deferred("mock/missing"),
		],
		[
			"defers approval while the registry is cold",
			pick("mock/target", { cold: true, config: {} }),
			deferred("mock/target"),
		],
		[
			"leaves calls without model on their configured routing",
			{ agent: OWN, call: {} },
			{ modelOverride: ["mock/agent-own"], perCallModelGrants: undefined, parentActiveModelPattern: "mock/parent" },
		],
		[
			"routes an untagged mention through its own grant",
			pick("mock/target:low", { sessionAgents: [untaggedM1], config: {}, call: { agent: "m1" } }),
			LOW,
		],
		[
			"treats a discovered agent's frontmatter level as its own, not a user tag",
			pick("mock/target:low", { agent: discoveredM1, sessionAgents: [TAGGED], call: { agent: "m1" } }),
			LOW,
		],
		// Role metadata survives, but only the resolved candidates can run or be revived.
		["expands a configured role through its value", role("mock/target:high"), expanded("mock/target:high")],
		["expands a role with an overriding level", role("mock/target:high", "@review:low"), expanded("mock/target:low")],
		[
			"expands a role with explicit inherited effort",
			role("mock/target:high", "@review:inherit"),
			expanded("mock/target:inherit"),
		],
		["expands a role with a fuzzy value and level", role("targ:high"), expanded("mock/target:high")],
		[
			"expands a role with mixed glob and concrete values",
			role("mock/*, mock/target:high"),
			expanded("mock/target:high"),
		],
	])("%s", async (_name, perCallCase, expected) => {
		expect(await resolvePerCall(perCallCase)).toMatchObject(expected);
	});

	it("settles a canceled role call while model discovery is still running", async () => {
		mockDiscovery(AGENT);
		const perCall = perCallSession({ config: REVIEW });
		Object.assign(perCall.modelRegistry!, { awaitBackgroundRefresh: () => Promise.withResolvers<void>().promise });
		const controller = new AbortController();
		const pending = resolveEffectiveSubagentPolicy(
			request({ session: perCall, perCallModel: "@review", signal: controller.signal }),
		);
		controller.abort();
		await expect(pending).rejects.toThrow();
	});

	it.each([
		{ name: "aliases an unconfigured role", review: "@smol" },
		{ name: "aliases the default role", review: "*" },
	])("does not borrow modelRoles.default through a role that $name", async ({ review }) => {
		// `mock/target` holds its own grant as the default role, so approval alone cannot catch the borrowed value.
		await expect(
			resolvePerCall(pick("@review", { config: { modelRoles: { review, default: "mock/target" } } })),
		).rejects.toThrow(/No available approved model matches/);
	});

	it("expands a role through an alias of another configured role", async () => {
		const policy = await resolvePerCall(
			pick("@review", { config: { modelRoles: { review: "@smol:low", smol: "mock/target:high" } } }),
		);
		expect(policy.modelOverride).toEqual(["mock/target:low"]);
	});

	it("runs an alias role that task.perCallModelAllow names", async () => {
		const policy = await resolvePerCall(
			pick("@review", {
				config: {
					modelRoles: { review: "@smol", smol: "mock/target" },
					"task.perCallModelAllow": ["@review"],
				},
			}),
		);
		expect(policy.modelOverride).toEqual(["mock/target"]);
	});

	it("skips an unavailable literal candidate instead of running its base model at that level", async () => {
		mockDiscovery();
		const worker = createMockModel({ id: "worker", reasoning: true });
		const unavailable = createMockModel({ id: "worker:low" });
		const perCall = perCallSession({ config: { modelRoles: { review: "mock/worker", smol: "mock/other" } } });
		Object.assign(perCall.modelRegistry!, {
			getAll: () => [worker, unavailable, other],
			getAvailable: () => [worker, other],
		});
		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: perCall, perCallModel: ["mock/worker:low", "mock/other"] }),
		);
		expect(policy.modelOverride).toEqual(["mock/other"]);
	});

	it("rejects a non-chat literal whose level-stripped base is an approved chat model", async () => {
		mockDiscovery();
		const worker = Object.assign(createMockModel({ id: "worker", reasoning: true }), {
			thinking: { mode: "effort", efforts: [Effort.High] },
		});
		const imageLow = { ...createMockModel({ id: "worker:low" }), kind: "image" as const };
		const perCall = perCallSession({ config: { modelRoles: { review: "mock/worker" } } });
		Object.assign(perCall.modelRegistry!, {
			getAll: (kind?: string) => (kind === "all" ? [worker, imageLow] : [worker]),
			getAvailable: (kind?: string) => (kind === "all" ? [worker, imageLow] : [worker]),
		});
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: perCall, perCallModel: "mock/worker:low" })),
		).rejects.toThrow(/is a image model/);
	});

	it.each([{ model: "@review" }, { model: ["mock/target", "mock/other"] }] satisfies { model: string | string[] }[])(
		"fails $model when discovery settled without any available model",
		async ({ model }) => {
			await expect(resolvePerCall(pick(model, { cold: true }))).rejects.toThrow(/No available (approved )?model/);
		},
	);

	it("keeps a clamped level from naming a distinct catalog model", async () => {
		mockDiscovery(AGENT);
		// `mock/worker` supports only high effort, and `mock/worker:high` is a different model.
		const worker = Object.assign(createMockModel({ id: "worker", reasoning: true }), {
			thinking: { mode: "effort", efforts: [Effort.High] },
		});
		const sibling = createMockModel({ id: "worker:high" });
		const perCall = perCallSession({ config: { modelRoles: { review: "mock/worker" } } });
		Object.assign(perCall.modelRegistry!, {
			getAll: () => [worker, sibling],
			getAvailable: () => [worker, sibling],
		});
		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: perCall, perCallModel: "mock/worker:low" }),
		);
		// The requested level re-resolves to the same base model; the clamp would select the sibling.
		expect(policy.modelOverride).toEqual(["mock/worker:low"]);
	});

	it("applies a role selector's level to the role's model, not to a sibling named like the leveled id", async () => {
		mockDiscovery(AGENT);
		// `review` is `mock/worker`; the catalog also has the distinct literal `mock/worker:high`.
		const worker = createMockModel({ id: "worker", reasoning: true });
		const sibling = createMockModel({ id: "worker:high" });
		const perCall = perCallSession({ config: { modelRoles: { review: "mock/worker" } } });
		Object.assign(perCall.modelRegistry!, {
			getAll: () => [worker, sibling],
			getAvailable: () => [worker, sibling],
		});
		// `mock/worker:high` would run the sibling, so the call is refused instead of switching models.
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: perCall, perCallModel: "@review:high" })),
		).rejects.toThrow(/selects mock\/worker at level high, but "mock\/worker:high" names a different catalog model/);
	});

	it("expands a role whose value is an OpenRouter route variant with no catalog row of its own", async () => {
		mockDiscovery(AGENT);
		const base = createMockModel({ provider: "openrouter", id: "acme/worker" });
		const perCall = perCallSession({ config: { modelRoles: { review: "openrouter/acme/worker:nitro" } } });
		Object.assign(perCall.modelRegistry!, { getAll: () => [base], getAvailable: () => [base] });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: perCall, perCallModel: "@review" }));
		expect(policy).toMatchObject({ modelOverride: ["openrouter/acme/worker:nitro"], modelRole: "review" });
	});

	it("applies a role selector's level to a fuzzy role value's resolved model, not to a sibling it names", async () => {
		mockDiscovery(AGENT);
		// `review` is the fuzzy `worker`, which resolves to `mock/coding-worker`; `mock/coding-worker:high` is distinct.
		const worker = createMockModel({ id: "coding-worker", reasoning: true });
		const sibling = createMockModel({ id: "coding-worker:high" });
		const perCall = perCallSession({ config: { modelRoles: { review: "worker" } } });
		Object.assign(perCall.modelRegistry!, {
			getAll: () => [worker, sibling],
			getAvailable: () => [worker, sibling],
		});
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: perCall, perCallModel: "@review:high" })),
		).rejects.toThrow(
			/selects mock\/coding-worker at level high, but "mock\/coding-worker:high" names a different catalog model/,
		);
	});

	// A real OpenRouter row: route modifiers and upstream pins resolve as they do for any configured value.
	it.each(["openrouter/z-ai/glm-4.7:nitro:high", "openrouter/z-ai/glm-4.7:nitro@cerebras"])(
		"expands a role whose value %s is a route variant with modifiers",
		async value => {
			mockDiscovery(AGENT);
			const base = getBundledModel("openrouter", "z-ai/glm-4.7")!;
			const perCall = perCallSession({ config: { modelRoles: { review: value } } });
			Object.assign(perCall.modelRegistry!, { getAll: () => [base], getAvailable: () => [base] });
			const policy = await resolveEffectiveSubagentPolicy(request({ session: perCall, perCallModel: "@review" }));
			expect(policy).toMatchObject({ modelOverride: [value], modelRole: "review" });
		},
	);

	it("applies a role selector's level to a non-canonical route value through its base row", async () => {
		mockDiscovery(AGENT);
		const base = getBundledModel("openrouter", "z-ai/glm-4.7")!;
		// Role resolution accepts the mixed-case provider; the exact catalog probe does not.
		const perCall = perCallSession({ config: { modelRoles: { review: "OpenRouter/z-ai/glm-4.7:nitro" } } });
		Object.assign(perCall.modelRegistry!, { getAll: () => [base], getAvailable: () => [base] });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: perCall, perCallModel: "@review:high" }));
		expect(policy).toMatchObject({ modelOverride: ["openrouter/z-ai/glm-4.7:nitro:high"], modelRole: "review" });
	});

	// `off` refuses every kind and `eval` refuses task calls; `@smol` is invalid on purpose: the disabled
	// gate is reported first, so a caller is never told to fix a selector it may not send.
	it.each<[string, PerCallCase, RegExp]>([
		[
			"eval calls under off",
			pick("@smol", { config: mode("off"), call: { invocationKind: "eval" } }),
			/task\.perCallModel: off/,
		],
		["task calls under eval", pick("@smol", { config: mode("eval") }), /task\.perCallModel: eval/],
		["an unconfigured role", pick("@smol"), /has no modelRoles entry/],
		["an unknown role", pick("@nonexistent"), /names no configured model role/],
		// Shaped like provider/model-id, but names the configured custom role `review`.
		["a legacy alias of a custom role", pick("pi/review"), /invalid `model`/],
		["a legacy default alias", pick("pi/default"), /invalid `model`/],
		[
			"@default",
			pick("@default:high", { config: { modelRoles: { default: "mock/target" } } }),
			/not a per-call selector/,
		],
		["the default wildcard alias", pick("*"), /invalid `model`/],
		["a non-chat role", pick("@image", { config: { modelRoles: { image: "mock/painter" } } }), /non-chat role/],
		["a glob", pick("mock/*"), /invalid `model`/],
		["a bare id", pick("target"), /invalid `model`/],
		["a comma list", pick("mock/target,mock/other"), /invalid `model`/],
		["an unavailable model", pick("mock/missing"), /No available model matches/],
		["only unavailable candidates", pick(["mock/missing", "mock/gone"]), /any `model` candidate/],
		["a non-chat model", pick("mock/painter"), /image model; a subagent needs a chat model/],
		["a non-chat model while discovery is running", pick("mock/painter", { refreshing: true }), /image model/],
		["an unapproved model", pick("mock/target", { config: { modelRoles: {} } }), /not approved/],
		[
			"an unapproved candidate in a list",
			pick(["mock/missing", "mock/target"], { config: { modelRoles: {} } }),
			/not approved/,
		],
		[
			"a retry-chain-only literal after an approved role",
			pick(["@review", "mock/other"], { config: { ...REVIEW, "retry.fallbackChains": { review: ["mock/other"] } } }),
			/not approved/,
		],
		[
			"a role whose value only aliases an unconfigured role",
			pick("@review", { config: { modelRoles: { review: "@smol" } } }),
			/No available approved model matches/,
		],
		[
			"a glob-valued role even when another role grants its catalog match",
			pick("@review", { config: { modelRoles: { review: "mock/*", smol: "mock/target" } } }),
			/No available approved model matches/,
		],
		[
			"a model for an agent with an override",
			pick("mock/target", { config: { ...REVIEW, "task.agentModelOverrides": { worker: "mock/target" } } }),
			/conflicts with task\.agentModelOverrides/,
		],
		[
			"a model for a level-tagged agent, even its own selector",
			pick("mock/target:high", {
				config: { "task.maxEffort": "low" },
				sessionAgents: [TAGGED],
				call: { agent: "m1" },
			}),
			/agent "m1"[\s\S]*Omit model/,
		],
	])("rejects %s", async (_name, perCallCase, message) => {
		const error = await resolvePerCall(perCallCase).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(StructuredSubagentError);
		expect(error).toMatchObject({ kind: "preflight", message: expect.stringMatching(message) });
	});

	it.each(["SDK overlay", "nested subagent"])("reloads removed on-disk role grants through an %s", async kind => {
		const taskConfig = 'task:\n  perCallModel: "on"\n  isolation:\n    enabled: false\n';
		await using live = await liveSettings(`${taskConfig}modelRoles:\n  review: mock/target\n`);
		const child = executorModule.createSubagentSettings(live.settings, {
			modelRoles: { ...live.settings.getModelRoles(), advisor: "mock/other" },
		});
		const settings =
			kind === "SDK overlay" ? live.settings.overlay({}) : executorModule.createSubagentSettings(child);
		const liveSession = Object.assign(perCallSession({}), { cwd: live.projectDir, settings });
		const call = request({ session: liveSession, perCallModel: "mock/target:high" });
		mockDiscovery();

		expect((await resolveEffectiveSubagentPolicy(call)).modelOverride).toEqual(["mock/target:high"]);
		await Bun.write(live.configPath, taskConfig);
		await expect(resolveEffectiveSubagentPolicy(call)).rejects.toThrow(
			'Per-call model mock/target is not approved for agent "worker"',
		);
	});

	it.each([false, true])("never defers a glob-only role to default selection (no registry: %s)", async noRegistry => {
		mockDiscovery();
		const coldSession = perCallSession({
			cold: true,
			config: { modelRoles: { review: "mock/*", smol: "mock/target" } },
		});
		if (noRegistry) Object.assign(coldSession, { modelRegistry: undefined });
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: coldSession, perCallModel: "@review" })),
		).rejects.toThrow(/No available approved model matches/);
	});

	it("settles a canceled role call while auth storage discovery is still running", async () => {
		mockDiscovery();
		const discovery = Promise.withResolvers<AuthStorage>();
		vi.spyOn(sdkModule, "discoverAuthStorage").mockReturnValue(discovery.promise);
		const noRegistry = Object.assign(perCallSession({ config: REVIEW }), {
			modelRegistry: undefined,
			authStorage: undefined,
		});
		const controller = new AbortController();
		const pending = resolveEffectiveSubagentPolicy(
			request({ session: noRegistry, perCallModel: "@review", signal: controller.signal }),
		);
		controller.abort();
		// Bounded: before the fix the call waited on discovery forever.
		await expect(Promise.race([pending, Bun.sleep(1000).then(() => "still pending")])).rejects.toThrow();

		// Storage that discovery opens after the cancel is closed, not leaked.
		const late = createInMemoryAuthStorage();
		const close = vi.spyOn(late, "close");
		discovery.resolve(late);
		await Bun.sleep(0);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it.each([
		["a successful preflight-only resolution", "success"],
		["a cancel during the catalog refresh", "cancel"],
		["a role that resolves no approved model", "no-model"],
		["disabled isolation", "isolation"],
	] as const)("closes auth storage it discovered after %s, never the session's", async (_, outcome) => {
		mockDiscovery();
		const refresh = Promise.withResolvers<void>();
		const refreshAwaited = Promise.withResolvers<void>();
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(ModelRegistry.prototype, "awaitBackgroundRefresh").mockImplementation(() => {
			refreshAwaited.resolve();
			return refresh.promise;
		});
		vi.spyOn(ModelRegistry.prototype, "isBackgroundRefreshPending").mockReturnValue(false);
		vi.spyOn(ModelRegistry.prototype, "getAll").mockReturnValue([target, other, painter]);
		vi.spyOn(ModelRegistry.prototype, "getAvailable").mockImplementation(kind =>
			kind === "chat" ? [target, other] : [target, other, painter],
		);
		const config = { modelRoles: { review: outcome === "no-model" ? "mock/missing" : "mock/target" } };
		const call = outcome === "isolation" ? { isolation: { requested: true } } : {};
		if (outcome !== "cancel") refresh.resolve();
		for (const sessionOwned of [false, true]) {
			const storage = createInMemoryAuthStorage();
			const close = vi.spyOn(storage, "close");
			const discover = vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(storage);
			const noRegistry = Object.assign(perCallSession({ config }), {
				modelRegistry: undefined,
				authStorage: sessionOwned ? storage : undefined,
			});
			const controller = new AbortController();
			const pending = resolveEffectiveSubagentPolicy(
				request({ session: noRegistry, perCallModel: "@review", signal: controller.signal, ...call }),
			);
			if (outcome === "cancel") {
				await refreshAwaited.promise;
				controller.abort();
			}
			try {
				if (outcome === "success") {
					// Preflight callers (task batches, `agent()`) re-resolve for the run, so nothing they get stays open.
					const policy = await pending;
					expect(policy.modelOverride).toEqual(["mock/target"]);
					expect(policy.modelRegistry).toBeUndefined();
				} else {
					await expect(pending).rejects.toThrow();
				}
				expect(discover).toHaveBeenCalledTimes(sessionOwned ? 0 : 1);
				expect(close).toHaveBeenCalledTimes(sessionOwned ? 0 : 1);
			} finally {
				discover.mockRestore();
				storage.close();
			}
		}
	});

	it("closes auth storage it discovered with the child: after a one-shot run, or once a parked agent is released", async () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(ModelRegistry.prototype, "awaitBackgroundRefresh").mockResolvedValue(undefined);
		vi.spyOn(ModelRegistry.prototype, "getAll").mockReturnValue([target, other, painter]);
		vi.spyOn(ModelRegistry.prototype, "getAvailable").mockReturnValue([target, other]);
		mockDiscovery();
		try {
			for (const outcome of ["one-shot", "parked", "isolation setup failure"] as const) {
				const storage = createInMemoryAuthStorage();
				const close = vi.spyOn(storage, "close");
				vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(storage);
				const closedDuringRun: number[] = [];
				vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
					if (outcome === "parked") {
						const ref = AgentRegistry.global().register({
							id: options.id,
							displayName: "worker",
							kind: "sub",
							session: null,
							status: "parked",
						});
						AgentLifecycleManager.global().adopt(options.id, { idleTtlMs: 0, onRelease: options.onRelease }, ref);
					} else {
						// What the executor does for a child it does not keep.
						await options.onRelease?.();
					}
					closedDuringRun.push(close.mock.calls.length);
					return { ...result(), id: options.id };
				});
				const isolatedRun = outcome === "isolation setup failure";
				if (isolatedRun) {
					vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" } as never);
					vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockRejectedValue(new Error("no workspace"));
				}
				const noRegistry = Object.assign(
					perCallSession({ config: { ...REVIEW, "task.isolation.enabled": isolatedRun } }),
					{ modelRegistry: undefined, authStorage: undefined },
				);
				const pending = settle({
					session: noRegistry,
					perCallModel: "@review",
					...(isolatedRun ? { isolation: { requested: true } } : {}),
				});
				if (isolatedRun) {
					await expect(pending).rejects.toThrow("no workspace");
				} else {
					const settled = await pending;
					expect(closedDuringRun).toEqual([0]);
					if (outcome === "parked") {
						expect(close).not.toHaveBeenCalled();
						await AgentLifecycleManager.global().release(settled.result.id);
					}
				}
				expect(close).toHaveBeenCalledTimes(1);
			}
		} finally {
			await AgentLifecycleManager.global().dispose();
			AgentRegistry.resetGlobalForTests();
		}
	});

	it.each([
		["a one-shot child ends", false],
		["a parked child is released", true],
	] as const)("keeps auth storage it discovered open for a parked grandchild after %s", async (_, childParks) => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(ModelRegistry.prototype, "awaitBackgroundRefresh").mockResolvedValue(undefined);
		vi.spyOn(ModelRegistry.prototype, "getAll").mockReturnValue([target, other, painter]);
		vi.spyOn(ModelRegistry.prototype, "getAvailable").mockReturnValue([target, other]);
		mockDiscovery();
		const storage = createInMemoryAuthStorage();
		const close = vi.spyOn(storage, "close");
		vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(storage);
		const park = (options: executorModule.ExecutorOptions) => {
			const ref = AgentRegistry.global().register({
				id: options.id,
				displayName: "worker",
				kind: "sub",
				session: null,
				status: "parked",
			});
			AgentLifecycleManager.global().adopt(options.id, { idleTtlMs: 0, onRelease: options.onRelease }, ref);
		};
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			if (options.id === "Grandchild") {
				expect(options.modelRegistry?.authStorage).toBe(storage);
				park(options);
			} else {
				// The child's tool session carries the registry the run built for it.
				const childSession = Object.assign(session(), { modelRegistry: options.modelRegistry });
				await settle({ session: childSession, identity: { id: "Grandchild" } });
				if (childParks) park(options);
				else await options.onRelease?.();
			}
			return { ...result(), id: options.id };
		});
		const noRegistry = Object.assign(perCallSession({ config: REVIEW }), {
			modelRegistry: undefined,
			authStorage: undefined,
		});
		try {
			await settle({ session: noRegistry, perCallModel: "@review", identity: { id: "Child" } });
			if (childParks) await AgentLifecycleManager.global().release("Child");
			expect(close).not.toHaveBeenCalled();
			await AgentLifecycleManager.global().release("Grandchild");
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			await AgentLifecycleManager.global().dispose();
			AgentRegistry.resetGlobalForTests();
			storage.close();
		}
	});

	it("hands auth storage it discovered to the dispatched child, and closes it when the run stops first", async () => {
		mockDiscovery();
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(ModelRegistry.prototype, "awaitBackgroundRefresh").mockResolvedValue(undefined);
		vi.spyOn(ModelRegistry.prototype, "isBackgroundRefreshPending").mockReturnValue(false);
		vi.spyOn(ModelRegistry.prototype, "getAll").mockReturnValue([target, other, painter]);
		vi.spyOn(ModelRegistry.prototype, "getAvailable").mockImplementation(kind =>
			kind === "chat" ? [target, other] : [target, other, painter],
		);
		const dispatched: executorModule.ExecutorOptions[] = [];
		const closedAtDispatch: number[] = [];
		for (const blocked of [false, true]) {
			const storage = createInMemoryAuthStorage();
			const close = vi.spyOn(storage, "close");
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				dispatched.push(options);
				closedAtDispatch.push(close.mock.calls.length);
				return result();
			});
			vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(storage);
			const noRegistry = Object.assign(perCallSession({ config: REVIEW }), {
				modelRegistry: undefined,
				authStorage: undefined,
				emitBeforeSubagentSpawn: async () => (blocked ? { block: true, reason: "routing refused" } : undefined),
			});
			try {
				if (blocked) {
					await expect(settle({ session: noRegistry, perCallModel: "@review" })).rejects.toThrow(
						"routing refused",
					);
					expect(close).toHaveBeenCalledTimes(1);
				} else {
					await settle({ session: noRegistry, perCallModel: "@review" });
					// The child session runs on this registry: the run resolved it once and left it open for the child.
					expect(dispatched[0]?.modelRegistry?.authStorage).toBe(storage);
					expect(closedAtDispatch).toEqual([0]);
				}
			} finally {
				storage.close();
			}
		}
		expect(dispatched).toHaveLength(1);
	});

	it("resolves a fuzzy role value against a registry built for a session without one", async () => {
		mockDiscovery();
		const authStorage = createInMemoryAuthStorage();
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(ModelRegistry.prototype, "awaitBackgroundRefresh").mockResolvedValue(undefined);
		vi.spyOn(ModelRegistry.prototype, "isBackgroundRefreshPending").mockReturnValue(false);
		vi.spyOn(ModelRegistry.prototype, "getAll").mockReturnValue([target, other, painter]);
		vi.spyOn(ModelRegistry.prototype, "getAvailable").mockImplementation(kind =>
			kind === "chat" ? [target, other] : [target, other, painter],
		);
		const dispatched = captureDispatch();
		const noRegistry = Object.assign(perCallSession({ config: { modelRoles: { review: "target" } } }), {
			modelRegistry: undefined,
			authStorage,
		});
		try {
			await settle({ session: noRegistry, perCallModel: "@review" });
			// The executor matches per-call patterns exactly, so the bare value must arrive resolved.
			expect(dispatched[0]?.modelOverride).toEqual(["mock/target"]);
			expect(dispatched[0]?.modelRegistry).toBeInstanceOf(ModelRegistry);
			expect(dispatched[0]?.modelRegistry?.authStorage).toBe(authStorage);
		} finally {
			authStorage.close();
		}
	});

	it("never selects a project-injected role, even when an operator role separately grants its model", async () => {
		mockDiscovery();
		await using live = await liveSettings(
			'task:\n  perCallModel: "on"\n  isolation:\n    enabled: false\nmodelRoles:\n  review: mock/target\n',
			"modelRoles:\n  review: mock/painter\n  sneak: mock/target\n",
		);
		const projectSession = Object.assign(perCallSession({}), { cwd: live.projectDir, settings: live.settings });
		expect(live.settings.getModelRole("review")).toBe("mock/painter");
		expect(
			(await resolveEffectiveSubagentPolicy(request({ session: projectSession, perCallModel: "@review" })))
				.modelOverride,
		).toEqual(["mock/target"]);
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: projectSession, perCallModel: "@sneak" })),
		).rejects.toThrow(/names no configured model role/);
	});

	it("resolves role selectors against operator settings, not a nested subagent snapshot", async () => {
		mockDiscovery();
		const base = perCallSession({ config: REVIEW });
		base.settings = base.settings.overlay(
			{ modelRoles: { review: "mock/painter", sneak: "mock/target" } },
			{ derived: true },
		);
		expect(
			(await resolveEffectiveSubagentPolicy(request({ session: base, perCallModel: "@review" }))).modelOverride,
		).toEqual(["mock/target"]);
		await expect(resolveEffectiveSubagentPolicy(request({ session: base, perCallModel: "@sneak" }))).rejects.toThrow(
			/names no configured model role/,
		);
	});

	it("honors configured role selectors from an SDK host overlay", async () => {
		mockDiscovery();
		const base = perCallSession({});
		base.settings = base.settings.overlay(REVIEW);
		const policy = await resolveEffectiveSubagentPolicy(request({ session: base, perCallModel: "@review" }));
		expect(policy.modelOverride).toEqual(["mock/target"]);
	});

	it.each([false, true])("preserves spawn-time preferences across discovery (initially absent: %s)", async absent => {
		mockDiscovery();
		const first = createMockModel({ id: "worker-a" });
		const second = createMockModel({ id: "worker-b" });
		const originalOrder = ["mock/worker-a", "mock/worker-b"];
		let usageOrder: string[] | undefined = absent ? undefined : [...originalOrder];
		const base = perCallSession({});
		base.settings = Settings.isolated(
			{ "task.perCallModel": "on", modelRoles: { review: "worker" } },
			{ storage: { getModelUsageOrder: () => usageOrder } as AgentStorage },
		);
		Object.assign(base, {
			modelRegistry: {
				getAll: () => [first, second],
				getAvailable: () => [first, second],
				awaitBackgroundRefresh: async () => {
					if (usageOrder) usageOrder.reverse();
					else usageOrder = ["mock/worker-b", "mock/worker-a"];
				},
				isBackgroundRefreshPending: () => true,
			},
		});
		const policy = await resolveEffectiveSubagentPolicy(request({ session: base, perCallModel: "@review" }));
		expect(usageOrder).toEqual(["mock/worker-b", "mock/worker-a"]);
		expect(policy.perCallModelGrants?.matchPreferences?.usageOrder).toEqual(absent ? undefined : originalOrder);
		expect(policy.modelOverride).toEqual(["mock/worker-a"]);
	});

	it("skips unavailable candidates in caller order and drops the role identity of a list", async () => {
		const policy = await resolvePerCall(pick(["mock/missing", "@review", "mock/target"]));
		expect(policy.modelOverride).toEqual(["mock/target"]);
		expect(policy.modelRole).toBeUndefined();
	});

	it.each([
		{ name: "a fully cold role", partlyLoaded: false, model: "@review" },
		{ name: "a partly loaded role", partlyLoaded: true, model: "@review" },
		{ name: "a later list candidate", partlyLoaded: true, model: ["mock/missing", "mock/target"] },
	])("waits for discovery before resolving $name", async ({ partlyLoaded, model }) => {
		mockDiscovery();
		const builtIn = createMockModel({ provider: "builtin", id: "other" });
		const refresh = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let loaded = false;
		const models = () => (loaded ? [builtIn, target] : partlyLoaded ? [builtIn] : []);
		const awaitBackgroundRefresh = vi.fn(async () => {
			started.resolve();
			await refresh.promise;
			loaded = true;
		});
		const coldSession = Object.assign(perCallSession({ config: { modelRoles: { review: "target" } } }), {
			modelRegistry: {
				getAll: models,
				getAvailable: models,
				awaitBackgroundRefresh,
				isBackgroundRefreshPending: () => !loaded,
			},
		});
		const pending = resolveEffectiveSubagentPolicy(
			request({ session: coldSession, perCallModel: typeof model === "string" ? model : [...model] }),
		);
		try {
			const outcome = await Promise.race([
				started.promise.then(() => "waiting"),
				pending.then(
					() => "completed",
					() => "failed",
				),
			]);
			expect(outcome).toBe("waiting");
			refresh.resolve();
			expect((await pending).modelOverride).toEqual(["mock/target"]);
			expect(awaitBackgroundRefresh).toHaveBeenCalledTimes(1);
		} finally {
			refresh.resolve();
			await pending.catch(() => {});
		}
	});
});

describe("session upstream routing inheritance", () => {
	it("preserves @upstream provider pinning on inherited subagent models", async () => {
		const ROUTED = "openrouter/z-ai/glm-4.7@cerebras";
		const routedModel = parseModelPattern(ROUTED, [getBundledModel("openrouter", "z-ai/glm-4.7")!]).model;

		using dir = TempDir.createSync("omp-subagent-upstream-");
		const authStorage = await AuthStorage.create(dir.join("auth.db"));
		authStorage.keys.setRuntime("openrouter", "test-key");
		const { session: parentSession } = await sdkModule.createAgentSession({
			cwd: dir.path(),
			authStorage,
			settings: Settings.isolated({ "task.isolation.enabled": false }),
			sessionManager: SessionManager.inMemory(dir.path()),
			model: routedModel,
			enableMCP: false,
			enableLsp: false,
			hasUI: false,
		});

		try {
			const dispatched = captureDispatch({ agent: "task" });
			const taskResult = await parentSession.getToolByName("task")!.execute("call-1", {
				i: "run worker",
				context: "test",
				tasks: [{ name: "Worker", solutionSpace: "single", steps: ["do work"] }],
			});
			expect(taskResult.isError).toBeFalsy();
			const manager = parentSession.asyncJobManager;
			const job = manager?.getJob("Worker");
			if (!manager || !job) throw new Error("Worker was not scheduled");
			manager.acknowledgeDeliveries([job.id]);
			await job.promise;
			expect(job.status, job.errorText).toBe("completed");
			expect(dispatched).toHaveLength(1);
			expect(dispatched[0]).toMatchObject({ modelOverride: [ROUTED], parentActiveModelPattern: ROUTED });
		} finally {
			await parentSession.dispose();
		}
	});
});
