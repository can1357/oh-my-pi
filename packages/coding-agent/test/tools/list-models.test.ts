import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { formatModelString } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { loadBundledAgents, parseAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { taskEffortCeiling } from "@oh-my-pi/pi-coding-agent/task/settings";
import {
	resolveEffectiveSubagentPolicy,
	StructuredSubagentError,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { assertModelFitsTaskEffortCeiling } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { resolveBuiltinToolPlan, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ListModelsTool, type ListModelsToolDetails } from "@oh-my-pi/pi-coding-agent/tools/list-models";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { headlessToolSession as toolSession } from "../helpers/ucodingagen7";

const fast = createMockModel({ id: "fast" });
const strong = createMockModel({ id: "strong" });
const haiku = createMockModel({ id: "claude-haiku-4-5" });
const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
const chat = [strong, fast, haiku];

/** `catalogOnly` models are known but not available, as the registry lists a disabled provider's models. */
function mockRegistry(models: readonly (typeof strong)[], catalogOnly: readonly (typeof strong)[] = []) {
	return {
		getAll: () => [...models, painter, ...catalogOnly],
		getAvailable: (kind?: string) => (kind === "chat" ? [...models] : [...models, painter]),
		hasConfiguredAuth: () => true,
		isKeylessProvider: () => false,
		// Listing judges configured auth; resolving a credential could run a `!cmd` key or refresh OAuth.
		getApiKey: async (): Promise<string | undefined> => {
			throw new Error("list_models must not resolve credentials");
		},
		getError: () => undefined,
		isBackgroundRefreshPending: () => false,
		awaitBackgroundRefresh: async () => {},
	};
}

const registry = mockRegistry(chat);

/** A mock reasoning model whose supported thinking efforts are exactly `efforts`. */
function reasoningModel(id: string, efforts: readonly Effort[]) {
	return Object.assign(createMockModel({ id, reasoning: true }), {
		thinking: { mode: "effort", efforts: [...efforts] } satisfies ThinkingConfig,
	});
}

function agentFile(filePath: string, name: string, model: string, source: "user" | "project") {
	return parseAgent(
		filePath,
		["---", `name: ${name}`, `description: ${name}`, `model: ${model}`, "---", "Work."].join("\n"),
		source,
	);
}

const userAgents = [
	agentFile("/home/u/.omp/agent/agents/helper.md", "helper", "mock/strong", "user"),
	agentFile("/home/u/.omp/agent/agents/hidden.md", "hidden", "mock/fast", "user"),
];
const projectAgents = [agentFile("/repo/.omp/agents/local.md", "local", "mock/missing-model", "project")];

/** The output above its trailing `Model facts:` section. */
function withoutModelFacts(text: string): string {
	const facts = text.indexOf("\nModel facts:\n");
	return facts < 0 ? text : text.slice(0, facts);
}

const ENABLE_PER_CALL =
	"An operator enables it with `task.perCallModel: on` (or `eval` for eval calls only) in the user config (~/.omp/agent/config.yml); project settings cannot.";

async function listModels(
	settings: Settings,
	options: { registry?: typeof registry; session?: Partial<ToolSession> } = {},
) {
	const session = toolSession({
		settings,
		modelRegistry: (options.registry ?? registry) as unknown as ToolSession["modelRegistry"],
		getActiveModel: () => strong,
		getActiveModelString: () => "mock/strong",
		...options.session,
	});
	const result = await new ListModelsTool(session).execute("call", {});
	const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	return { text, details: result.details!, session };
}

/** Whether the spawn preflight accepts `model` as a per-call `model` for `agent`. */
async function preflightAccepts(session: ToolSession, agent: string, model: string): Promise<boolean> {
	try {
		await resolveEffectiveSubagentPolicy({
			session,
			invocationKind: "task",
			assignment: "Work.",
			agent,
			perCallModel: model,
		});
		return true;
	} catch (error) {
		if (error instanceof StructuredSubagentError) return false;
		throw error;
	}
}

/**
 * For each listed agent and each available model that no role or the caller's model approves,
 * preflight accepts the model exactly when list_models lists it as that agent's own model.
 */
async function expectAgentGrantsMatchPreflight(session: ToolSession, details: ListModelsToolDetails) {
	const shared = new Set([
		...details.approved.flatMap(grant => grant.patterns),
		...(details.parentModel ? [details.parentModel] : []),
	]);
	for (const { name } of details.agents) {
		const listed = details.agentGrants.find(grant => grant.agent === name)?.patterns ?? [];
		for (const model of chat) {
			const selector = formatModelString(model);
			if (shared.has(selector)) continue;
			expect({ agent: name, selector, approved: await preflightAccepts(session, name, selector) }).toEqual({
				agent: name,
				selector,
				approved: listed.includes(selector),
			});
		}
	}
}

/** The caller runs on haiku so the caller's own-model grant never covers an agent's frontmatter model. */
const onHaiku: Partial<ToolSession> = {
	getActiveModel: () => haiku,
	getActiveModelString: () => "mock/claude-haiku-4-5",
};

describe("list_models registration", () => {
	it.each<[string, Record<string, unknown>, boolean]>([
		["per-call model is off", { "task.perCallModel": "off" }, false],
		["per-call model is on", { "task.perCallModel": "on" }, true],
		["per-call model is on for eval calls only", { "task.perCallModel": "eval" }, true],
		["the session cannot spawn subagents", { "task.perCallModel": "on", "task.maxRecursionDepth": 0 }, false],
	])("offers the tool only when usable: %s", async (_name, config, offered) => {
		const plan = await resolveBuiltinToolPlan(toolSession({ settings: Settings.isolated(config) }));
		expect(plan.names.includes("list_models")).toBe(offered);
		expect(plan.isAllowed("list_models")).toBe(offered);
	});
});

describe("list_models", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function discover() {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [...loadBundledAgents(), ...userAgents, ...projectAgents],
			projectAgentsDir: "/repo/.omp/agents",
		});
	}

	it("lists each spawnable agent with the model it resolves to now", async () => {
		discover();
		const settings = Settings.isolated({ modelRoles: { smol: "mock/fast" }, "task.disabledAgents": ["hidden"] });
		const { text, details } = await listModels(settings);
		const lines = text.split("\n");
		expect(lines[0]).toBe("Your model: mock/strong");
		expect(lines).toContain("  task: your model");
		expect(lines).toContain("  scout: mock/fast (@smol)");
		expect(lines).toContain("  helper [user]: mock/strong");
		// Nothing available matches its configured model, so the spawn falls back to the caller's.
		expect(lines).toContain("  local [project]: your model (its configured model is unavailable)");
		expect(details.agents.map(agent => agent.name)).not.toContain("hidden");
		expect(details.agents.find(agent => agent.name === "local")).toEqual({
			name: "local",
			source: "project",
			unavailable: true,
		});
	});

	it("resolves an agent's role alias through the role's built-in default when it is unconfigured", async () => {
		discover();
		const { text } = await listModels(Settings.isolated());
		expect(text.split("\n")).toContain("  scout: mock/claude-haiku-4-5 (@smol)");
	});

	it("lists each chat model role, configured or by default", async () => {
		discover();
		const settings = Settings.isolated({ modelRoles: { slow: "mock/strong", reviewer: "mock/fast" } });
		const { text, details } = await listModels(settings);
		const lines = text.split("\n");
		expect(lines).toContain("  @slow: mock/strong (configured)");
		expect(lines).toContain("  @smol: mock/claude-haiku-4-5 (default)");
		// Unconfigured, it follows the configured @slow.
		expect(lines).toContain("  @advisor: mock/strong (default)");
		expect(lines).toContain("  @reviewer: mock/fast (configured)");
		// No kind roles: a subagent needs a chat model.
		expect(details.roles.map(role => role.role)).not.toContain("image");
		expect(details.roles.find(role => role.role === "slow")).toEqual({
			role: "slow",
			model: "mock/strong",
			configured: true,
		});
	});

	it("keeps the explicit thinking level a role's selector sets", async () => {
		discover();
		const settings = Settings.isolated({ modelRoles: { slow: "mock/fast:high" } });
		const { text, details } = await listModels(settings);
		expect(text.split("\n")).toContain("  @slow: mock/fast:high (configured)");
		expect(details.roles.find(role => role.role === "slow")).toEqual({
			role: "slow",
			model: "mock/fast:high",
			configured: true,
		});
	});

	it("lists exactly the approved per-call selectors and nothing merely available", async () => {
		discover();
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			modelRoles: { smol: "mock/fast" },
		});
		const { text, details } = await listModels(settings);
		expect(withoutModelFacts(text)).toEndWith(
			[
				"Per-call model: task on, eval on (task.perCallModel: on)",
				"Approved per-call `model` values:",
				"  mock/fast (@smol)",
				"  mock/strong (your model)",
				"  mock/strong (helper's own model; only when spawning helper)",
				"  mock/fast (hidden's own model; only when spawning hidden)",
			].join("\n"),
		);
		// Available, but no operator setting grants it.
		expect(text).not.toContain("mock/claude-haiku-4-5 (@");
		expect(details).toMatchObject({
			perCallModel: { task: true, eval: true, setting: "on" },
			approved: [{ role: "smol", patterns: ["mock/fast"] }],
			parentModel: "mock/strong",
			unavailable: {},
			allowlist: [],
		});
	});

	it("marks an approved selector whose provider is disabled as unavailable, as preflight refuses it", async () => {
		discover();
		const big = createMockModel({ id: "big", provider: "other" });
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			disabledProviders: ["other"],
			modelRoles: { review: "other/big", smol: "mock/fast" },
		});
		const { text, details, session } = await listModels(settings, { registry: mockRegistry(chat, [big]) });
		const lines = text.split("\n");
		const reason = 'provider "other" is disabled (disabledProviders)';
		expect(lines).toContain(`  other/big (@review; unavailable: ${reason})`);
		expect(lines).toContain("  mock/fast (@smol)");
		expect(lines).toContain("  mock/strong (your model)");
		expect(details.unavailable).toEqual({ "other/big": reason });
		expect(await preflightAccepts(session, "task", "other/big")).toBe(false);
		expect(await preflightAccepts(session, "task", "mock/fast")).toBe(true);
	});

	it("marks approved selectors off the caller's provider as unavailable under models.offline", async () => {
		discover();
		const parent = createMockModel({ id: "parent", provider: "remote" });
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			"models.offline": true,
			modelRoles: { review: "mock/fast" },
		});
		const { text, details } = await listModels(settings, {
			registry: mockRegistry([...chat, parent]),
			session: { getActiveModel: () => parent, getActiveModelString: () => "remote/parent" },
		});
		const lines = text.split("\n");
		const reason =
			'offline mode (models.offline) allows only the active provider "remote", and no available chat model there has this exact provider/model-id';
		expect(lines).toContain(`  mock/fast (@review; unavailable: ${reason})`);
		expect(lines).toContain(`  mock/strong (helper's own model; only when spawning helper; unavailable: ${reason})`);
		expect(lines).toContain("  remote/parent (your model)");
		expect(details.unavailable).toEqual({ "mock/fast": reason, "mock/strong": reason });
	});

	it("refuses a selector whose literal catalog model is not approved, as preflight does", async () => {
		discover();
		// `mock/fast:low` is a literal catalog id, so the selector names that model, not `mock/fast` at low effort.
		const fastLow = createMockModel({ id: "fast:low" });
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			"task.perCallModelAllow": ["mock/fast"],
			modelRoles: { smol: "mock/fast:low", slow: "mock/fast" },
		});
		const { text, details, session } = await listModels(settings, { registry: mockRegistry([...chat, fastLow]) });
		const reason =
			"it names the catalog model mock/fast:low, which a spawn does not approve: task.perCallModelAllow must list that exact model and an operator setting must name it";
		const lines = text.split("\n");
		expect(lines).toContain(`  mock/fast:low (@smol; unavailable: ${reason})`);
		expect(lines).toContain("  mock/fast (@slow)");
		expect(details.unavailable).toEqual({ "mock/fast:low": reason });
		const listed = [
			...details.approved.flatMap(grant => grant.patterns),
			...details.agentGrants.flatMap(grant => grant.patterns),
		];
		expect(listed).toContain("mock/fast:low");
		for (const selector of new Set(listed)) {
			expect({ selector, accepted: await preflightAccepts(session, "task", selector) }).toEqual({
				selector,
				accepted: !Object.hasOwn(details.unavailable, selector),
			});
		}
	});

	it("lists an agent offline mode leaves without a model as a failed spawn, never the caller's model", async () => {
		discover();
		// The caller's provider is signed out: its model is in the catalog but not available.
		const parent = createMockModel({ id: "parent", provider: "remote" });
		const { text, details } = await listModels(Settings.isolated({ "models.offline": true }), {
			registry: mockRegistry(chat, [parent]),
			session: { getActiveModel: () => parent, getActiveModelString: () => "remote/parent" },
		});
		const reason =
			'offline mode (models.offline) allows only the active provider "remote", and no model this agent would run on (its configured model or your model) is available there';
		const lines = text.split("\n");
		expect(lines).toContain(`  helper [user]: no model (unavailable: ${reason}, spawn fails)`);
		expect(lines).toContain(`  scout: no model (@smol; unavailable: ${reason}, spawn fails)`);
		// It follows the caller's model, which is not available either.
		expect(lines).toContain(`  task: no model (unavailable: ${reason}, spawn fails)`);
		// No spawn runs on the caller's model.
		expect(details.agents.filter(agent => agent.unavailableReason !== reason)).toEqual([]);
		expect(details.agents.find(agent => agent.name === "helper")).toEqual({
			name: "helper",
			source: "user",
			unavailable: true,
			unavailableReason: reason,
		});
	});

	it("approves no role or caller's-model value when no listed agent accepts a per-call model", async () => {
		discover();
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			"task.agentModelOverrides": { helper: "mock/fast" },
			modelRoles: { smol: "mock/fast" },
		});
		const { text, details, session } = await listModels(settings, { session: { getSessionSpawns: () => "helper" } });
		expect(details.agents.map(agent => agent.name)).toEqual(["helper"]);
		expect(details).toMatchObject({ approved: [], agentGrants: [], unavailable: {} });
		expect(details.parentModel).toBeUndefined();
		expect(withoutModelFacts(text)).toEndWith(
			[
				"Approved per-call `model` values:",
				"  (none: no listed agent accepts a per-call `model`; each has a `task.agentModelOverrides` entry or is pinned by the user's `^model:level` tag)",
			].join("\n"),
		);
		expect(await preflightAccepts(session, "helper", "mock/fast")).toBe(false);
		expect(await preflightAccepts(session, "helper", "mock/strong")).toBe(false);
	});

	it("refuses a model whose lowest effort is above task.maxEffort and notes a capped :level, as the executor does", async () => {
		discover();
		const deep = reasoningModel("deep", [Effort.High]);
		const laddered = reasoningModel("laddered", [Effort.Low, Effort.Medium, Effort.High]);
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			"task.maxEffort": "low",
			modelRoles: { slow: "mock/deep", smol: "mock/laddered:high" },
		});
		const { text, details } = await listModels(settings, { registry: mockRegistry([...chat, deep, laddered]) });
		const reason = "mock/deep has no supported thinking effort at or below task.maxEffort=low";
		// The executor's own check refuses the spawn with this reason.
		expect(() => assertModelFitsTaskEffortCeiling(deep, taskEffortCeiling(settings))).toThrow(reason);
		expect(() => assertModelFitsTaskEffortCeiling(laddered, taskEffortCeiling(settings))).not.toThrow();
		const lines = text.split("\n");
		expect(lines).toContain(`  mock/deep (@slow; unavailable: ${reason})`);
		// The executor clamps an explicit `:level` above the ceiling rather than refusing the spawn.
		expect(lines).toContain("  mock/laddered:high (@smol; effort capped at low by task.maxEffort)");
		expect(details.unavailable).toEqual({ "mock/deep": reason });
		expect(details.notes).toEqual({ "mock/laddered:high": "effort capped at low by task.maxEffort" });
	});

	it("lists an agent's own model only when preflight approves it for that agent", async () => {
		const projectAgent = agentFile("/repo/.omp/agents/proj.md", "proj", "mock/fast", "project");
		const agents = [...loadBundledAgents(), ...userAgents, ...projectAgents, projectAgent];
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: "/repo/.omp/agents",
		});
		const settings = Settings.isolated({ "task.perCallModel": "on", "task.disabledAgents": ["hidden"] });
		const { text, details, session } = await listModels(settings, { session: onHaiku });
		expect(text).not.toContain("the selected bundled or user agent's own model");
		expect(text.split("\n")).toContain("  mock/strong (helper's own model; only when spawning helper)");
		// `scout` names an unconfigured role, a project agent's frontmatter never grants, and `hidden` is disabled.
		expect(details.agentGrants).toEqual([{ agent: "helper", patterns: ["mock/strong"] }]);
		await expectAgentGrantsMatchPreflight(session, details);
	});

	it("lists no own model for an agent whose every per-call model preflight refuses", async () => {
		discover();
		const task = loadBundledAgents().find(agent => agent.name === "task")!;
		// Model-mention session agents are the bundled `task` agent pinned to the tagged model.
		const tagged: AgentDefinition = {
			...task,
			name: "tagged",
			model: ["mock/fast:high"],
			thinkingLevel: Effort.High,
		};
		const untagged: AgentDefinition = { ...task, name: "untagged", model: ["mock/fast"], thinkingLevel: undefined };
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			"task.agentModelOverrides": { helper: "mock/fast" },
		});
		const { details, session } = await listModels(settings, {
			session: { ...onHaiku, getSessionAgents: () => [tagged, untagged] },
		});
		expect(details.agentGrants).toEqual([
			{ agent: "hidden", patterns: ["mock/fast"] },
			{ agent: "untagged", patterns: ["mock/fast"] },
		]);
		expect(await preflightAccepts(session, "helper", "mock/strong")).toBe(false);
		expect(await preflightAccepts(session, "tagged", "mock/fast")).toBe(false);
		await expectAgentGrantsMatchPreflight(session, details);
	});

	it("resolves role lines within the providers a spawn may use", async () => {
		discover();
		const big = createMockModel({ id: "big", provider: "other" });
		const withOther = mockRegistry([...chat, big]);
		for (const confinement of [{ "models.offline": true }, { disabledProviders: ["other"] }]) {
			const settings = Settings.isolated({ ...confinement, modelRoles: { slow: "other/big" } });
			const { text, details } = await listModels(settings, { registry: withOther });
			const lines = text.split("\n");
			expect(text).not.toContain("other/big");
			expect(details.roles.find(role => role.role === "slow")).toEqual({ role: "slow", configured: false });
			expect(lines.find(line => line.startsWith("  @") && line.endsWith(": your model"))).toContain("@slow");
			// Same as an agent naming the role.
			expect(lines).toContain("  reviewer: your model (@slow has no usable model)");
		}
	});

	it("lists a name once, with the definition a spawn of that name uses", async () => {
		discover();
		const shadowed: AgentDefinition = { ...userAgents[0], model: ["mock/fast"] };
		const { text, details } = await listModels(Settings.isolated(), {
			session: { getSessionAgents: () => [shadowed] },
		});
		expect(text.split("\n").filter(line => line.startsWith("  helper"))).toEqual(["  helper [user]: mock/strong"]);
		expect(details.agents.filter(agent => agent.name === "helper")).toHaveLength(1);
	});

	it("lists a session agent tagged after the prompt was built, as a spawn finds it", async () => {
		discover();
		const task = loadBundledAgents().find(agent => agent.name === "task")!;
		const tagged: AgentDefinition = { ...task, name: "tagged-now", model: ["mock/fast"], thinkingLevel: undefined };
		const { text } = await listModels(Settings.isolated(), {
			session: { getSessionAgents: () => [tagged], advertisedSessionAgents: () => [] },
		});
		expect(text.split("\n")).toContain("  tagged-now: mock/fast");
	});

	it("lists a user-tagged agent whose model cannot run as a failed spawn, never the caller's model", async () => {
		discover();
		const task = loadBundledAgents().find(agent => agent.name === "task")!;
		const tag = (name: string, model: string): AgentDefinition => ({
			...task,
			name,
			model: [model],
			thinkingLevel: undefined,
		});
		const signedOut = createMockModel({ id: "big", provider: "other" });
		const getApiKey = vi.fn(async (): Promise<string | undefined> => "key");
		const withSignedOut = {
			...mockRegistry([...chat, signedOut]),
			hasConfiguredAuth: (model: typeof strong) => model.provider !== "other",
			getApiKey,
		};
		const { text, details } = await listModels(
			// An operator override replaces the tag's selector and lifts the pin, so `m3` and `m5` fall back as before.
			Settings.isolated({ "task.agentModelOverrides": { m3: "mock/missing-model", m5: "other/big" } }),
			{
				registry: withSignedOut as unknown as typeof registry,
				session: {
					getSessionAgents: () => [
						tag("m1", "mock/missing-model"),
						tag("m2", "other/big"),
						tag("m3", "other/big"),
						tag("m4", "mock/fast"),
						tag("m5", "mock/fast"),
					],
				},
			},
		);
		const lines = text.split("\n");
		expect(lines).toContain(
			"  m1: mock/missing-model (pinned; unavailable: not an available model; its provider may be signed out or disabled, spawn fails)",
		);
		expect(lines).toContain(
			'  m2: other/big (pinned; unavailable: no credentials are configured for provider "other"; `/login other` signs the provider in again, spawn fails)',
		);
		expect(lines).toContain("  m3: your model (its configured model is unavailable)");
		expect(lines).toContain("  m4: mock/fast");
		// Not pinned, and its provider has no configured credentials: the spawn falls back to the caller's model.
		expect(lines).toContain("  m5: your model (its configured model is unavailable)");
		// Credentials are judged as configured; none is resolved, so no `!cmd` key runs and no OAuth token refreshes.
		expect(getApiKey).not.toHaveBeenCalled();
		expect(details.agents.find(agent => agent.name === "m2")).toMatchObject({
			pinnedModel: "other/big",
			unavailable: true,
		});
		expect(details.agents.find(agent => agent.name === "m2")?.model).toBeUndefined();
	});

	it("omits the agent a spawn refuses as recursion (PI_BLOCKED_AGENT)", async () => {
		discover();
		const previous = Bun.env.PI_BLOCKED_AGENT;
		Bun.env.PI_BLOCKED_AGENT = "helper";
		try {
			const { details, session } = await listModels(Settings.isolated());
			const names = details.agents.map(agent => agent.name);
			expect(names).not.toContain("helper");
			expect(names).toContain("hidden");
			await expect(
				resolveEffectiveSubagentPolicy({ session, invocationKind: "task", assignment: "Work.", agent: "helper" }),
			).rejects.toBeInstanceOf(StructuredSubagentError);
		} finally {
			if (previous === undefined) delete Bun.env.PI_BLOCKED_AGENT;
			else Bun.env.PI_BLOCKED_AGENT = previous;
		}
	});

	it("lists an agent file's model as edited mid-session", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-list-models-cwd-"));
		const file = path.join(cwd, ".omp", "agents", "lm-edited.md");
		const writeAgent = (model: string) =>
			Bun.write(
				file,
				["---", "name: lm-edited", "description: Edited.", `model: ${model}`, "---", "Work."].join("\n"),
			);
		const agentLine = async () =>
			(await listModels(Settings.isolated(), { session: { cwd } })).text
				.split("\n")
				.find(line => line.startsWith("  lm-edited"));
		try {
			await writeAgent("mock/fast");
			expect(await agentLine()).toBe("  lm-edited [project]: mock/fast");
			await writeAgent("mock/strong");
			expect(await agentLine()).toBe("  lm-edited [project]: mock/strong");
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("names the allowlist and withholds the caller's model when the allowlist omits it", async () => {
		discover();
		const settings = Settings.isolated({
			"task.perCallModel": "eval",
			"task.perCallModelAllow": ["mock/fast"],
			modelRoles: { smol: "mock/fast" },
		});
		const { text, details } = await listModels(settings);
		expect(text).toContain("Per-call model: task off, eval on (task.perCallModel: eval)\n");
		expect(withoutModelFacts(text)).toEndWith("\nAllowlist (task.perCallModelAllow): mock/fast");
		expect(text).not.toContain("(your model)");
		expect(details.parentModel).toBeUndefined();
	});

	it("ends with each listed model's catalog facts once, omitting facts the catalog lacks", async () => {
		discover();
		const rich = Object.assign(
			createMockModel({
				id: "rich",
				cost: { input: 0.3, output: 1.2, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400_000,
			}),
			{ int: 48.4, tps: 210.4 },
		);
		const partial = Object.assign(createMockModel({ id: "partial", contextWindow: 32_000 }), { int: 31.6 });
		const bare = createMockModel({ id: "bare", contextWindow: 0 });
		// Approved but on a disabled provider: named only as an approved selector.
		const remote = Object.assign(createMockModel({ id: "remote", provider: "other", contextWindow: 1_000_000 }), {
			tps: 8.04,
		});
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			disabledProviders: ["other"],
			modelRoles: { smol: "mock/rich", slow: "mock/partial", reviewer: "mock/bare", review: "other/remote" },
		});
		const { text, details } = await listModels(settings, {
			registry: mockRegistry([...chat, rich, partial, bare], [remote]),
		});
		const lines = text.split("\n");
		expect(lines).toContain("  @smol: mock/rich (configured)");
		expect(lines).toContain("  @reviewer: mock/bare (configured)");
		expect(lines).toContain("  mock/rich (@smol)");
		const facts = text.slice(text.indexOf("\nModel facts:\n") + 1).split("\n");
		expect(facts[0]).toBe("Model facts:");
		expect(facts).toContain("  mock/rich: intelligence 48, ~210 tok/s, $0.3/$1.2 per 1M in/out, 400k context");
		expect(facts).toContain("  mock/partial: intelligence 32, 32k context");
		expect(facts).toContain("  other/remote: ~8.0 tok/s, 1m context");
		expect(facts).toContain("  mock/strong: 200k context");
		expect(facts.filter(line => line.startsWith("  mock/rich:"))).toHaveLength(1);
		expect(facts.join("\n")).not.toContain("mock/bare");
		expect(details.models["mock/rich"]).toStrictEqual({
			intelligence: 48.4,
			tps: 210.4,
			cost: { input: 0.3, output: 1.2 },
			contextWindow: 400_000,
		});
		expect(details.models["mock/partial"]).toStrictEqual({ intelligence: 31.6, contextWindow: 32_000 });
		expect(details.models["other/remote"]).toStrictEqual({ tps: 8.04, contextWindow: 1_000_000 });
		expect(Object.hasOwn(details.models, "mock/bare")).toBe(false);
		expect(Object.keys(details.models)).toHaveLength(facts.length - 1);
	});

	it("says per-call model is off and how an operator enables it", async () => {
		discover();
		const { text, details } = await listModels(Settings.isolated());
		expect(withoutModelFacts(text)).toEndWith(
			`Per-call model: task off, eval off (task.perCallModel: off)\n${ENABLE_PER_CALL}`,
		);
		expect(text).not.toContain("Approved per-call");
		expect(details.perCallModel).toEqual({ task: false, eval: false, setting: "off" });
	});

	it("lists the user config as edited on disk after the session started", async () => {
		discover();
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-list-models-"));
		const agentDir = path.join(root, "agent");
		const configFile = path.join(agentDir, "config.yml");
		await Bun.write(configFile, "modelRoles:\n  slow: mock/strong\n");
		const persisted = await Settings.loadIsolated({ cwd: path.join(root, "project"), agentDir });
		try {
			// A host's overlay reads through to the persisted settings, whose operator layers grant per-call models.
			const settings = persisted.overlay();
			expect((await listModels(settings)).text.split("\n")).toContain("  @slow: mock/strong (configured)");
			await Bun.write(configFile, 'modelRoles:\n  slow: mock/fast\ntask:\n  perCallModel: "on"\n');
			const { text, details } = await listModels(settings);
			expect(text.split("\n")).toContain("  @slow: mock/fast (configured)");
			expect(details.perCallModel).toEqual({ task: true, eval: true, setting: "on" });
			expect(details.approved).toContainEqual({ role: "slow", patterns: ["mock/fast"] });
		} finally {
			persisted.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.closePath(getAgentDbPath(agentDir));
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("ignores a project that turns task.perCallModel on", async () => {
		discover();
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-list-models-"));
		const projectDir = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await Bun.write(path.join(agentDir, "config.yml"), 'task:\n  perCallModel: "off"\n');
		await Bun.write(path.join(projectDir, ".omp", "config.yml"), 'task:\n  perCallModel: "on"\n');
		const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		try {
			const { text, details } = await listModels(settings);
			expect(details.perCallModel).toEqual({ task: false, eval: false, setting: "off, project: on" });
			expect(withoutModelFacts(text)).toEndWith(
				`Per-call model: task off, eval off (task.perCallModel: off, project: on)\n${ENABLE_PER_CALL}`,
			);
		} finally {
			settings.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.closePath(getAgentDbPath(agentDir));
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
