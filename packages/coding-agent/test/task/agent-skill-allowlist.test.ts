/**
 * An agent definition's `skills` allowlist decides which parent skills its subagents list in their system prompt, on
 * the task and eval `agent()` spawn paths, while the skills it autoloads still load from the parent's whole list.
 */
import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalAgent } from "@oh-my-pi/pi-coding-agent/eval/agent-bridge";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { extractSessionInit } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-agent-skill-allowlist-", "test/agent-skill-allowlist");

/** The parent session's skills, in its listing order. */
const SKILL_NAMES = ["alpha", "beta", "review-code", "review-docs"];

function agent(name: string, fields: Partial<AgentDefinition> = {}): AgentDefinition {
	return {
		name,
		description: `${name} agent`,
		systemPrompt: "Report done.",
		source: "project",
		tools: ["read"],
		...fields,
	};
}

const AGENTS = [
	agent("inherits"),
	agent("no-skills", { skills: [] }),
	agent("some-skills", { skills: ["alpha", "review-*"] }),
	agent("autoloads", { skills: [], autoloadSkills: ["beta"] }),
];

/** A child's first main-loop request: the skills its system prompt lists and the skills whose bodies it carries. */
interface ChildRequest {
	listed: string[];
	loaded: string[];
}

/** A parent session holding {@link SKILL_NAMES}, and the first main-loop request of each child it spawns. */
interface SkillParent {
	session: ToolSession;
	manager: AsyncJobManager;
	/** Takes the requests children sent since the last call. */
	takeRequests(): ChildRequest[];
	close(): Promise<void>;
}

async function skillParent(): Promise<SkillParent> {
	const skills: Skill[] = [];
	for (const name of SKILL_NAMES) {
		const baseDir = workspace.join("skills", name);
		const filePath = path.join(baseDir, "SKILL.md");
		await Bun.write(filePath, `---\nname: ${name}\ndescription: ${name}-description\n---\n${name}-body\n`);
		skills.push({ name, description: `${name}-description`, filePath, baseDir, source: "user" });
	}
	let requests: ChildRequest[] = [];
	// Answers `done`, through `yield` when the run offers it. Only a child's main loop offers `read`.
	const handler: MockHandler = context => {
		const tools = context.tools ?? [];
		if (tools.some(tool => tool.name === "read")) {
			const systemPrompt = (context.systemPrompt ?? []).join("\n");
			const messages = JSON.stringify(context.messages);
			requests.push({
				listed: SKILL_NAMES.filter(name => systemPrompt.includes(`${name}-description`)),
				loaded: SKILL_NAMES.filter(name => messages.includes(`${name}-body`)),
			});
		}
		if (tools.some(tool => tool.name === "yield")) {
			return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
		}
		return { content: ["done"] };
	};
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const model = createMockModel({ handler });
	const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"), {
		settings: Settings.isolated(),
	});
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		provider === "mock" && id === model.id ? model : find(provider, id),
	);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [model]);
	mockDiscovery(AGENTS);
	const selector = `mock/${model.id}`;
	const manager = new AsyncJobManager({ retentionMs: 0 });
	const session: ToolSession = {
		cwd: workspace.join("home", "work"),
		hasUI: false,
		settings: quietWorkerSettings({
			"task.isolation.enabled": false,
			"todo.enabled": false,
			modelRoles: { default: selector, task: selector },
		}),
		authStorage,
		modelRegistry,
		asyncJobManager: manager,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		getSessionFile: () => workspace.join("parent.jsonl"),
		getSessionSpawns: () => "*",
		getSessionAgents: () => [],
		skills,
		contextFiles: [],
		promptTemplates: [],
		rules: [],
		extensionPaths: [],
		customToolPaths: [],
	};
	return {
		session,
		manager,
		takeRequests: () => {
			const taken = requests;
			requests = [];
			return taken;
		},
		close: async () => {
			await manager.dispose({ timeoutMs: 1_000 });
			authStorage.close();
		},
	};
}

/** Spawns `agentName` through the task path as child `id` and returns its first main-loop request. */
async function spawnTask(parent: SkillParent, agentName: string, id: string): Promise<ChildRequest | undefined> {
	const { result } = await runStructuredSubagent({
		session: parent.session,
		invocationKind: "task",
		assignment: "report done",
		agent: agentName,
		structured: false,
		identity: { id },
	});
	expect(result.exitCode, result.error).toBe(0);
	return parent.takeRequests()[0];
}

/** Spawns `agentName` through eval `agent()` and returns its first main-loop request. */
async function spawnEval(parent: SkillParent, agentName: string): Promise<ChildRequest | undefined> {
	const { id } = await runEvalAgent({ prompt: "report done", agent: agentName }, { session: parent.session });
	const job = parent.manager.getJob(id);
	await job?.promise;
	expect(job?.status, job?.errorText).toBe("completed");
	return parent.takeRequests()[0];
}

// If this regresses, a subagent whose agent declares `skills` still carries every parent skill description in its
// system prompt, or a subagent whose agent omits the field loses skills it inherits today.
it.each([
	["task", (parent: SkillParent, agentName: string) => spawnTask(parent, agentName, `Task-${agentName}`)],
	["eval agent()", spawnEval],
])(
	"lists only the parent skills the agent's allowlist admits through %s",
	async (_path, spawn) => {
		const parent = await skillParent();
		try {
			const inherits = await spawn(parent, "inherits");
			const none = await spawn(parent, "no-skills");
			const some = await spawn(parent, "some-skills");
			expect({ inherits: inherits?.listed, none: none?.listed, some: some?.listed }).toEqual({
				inherits: SKILL_NAMES,
				none: [],
				some: ["alpha", "review-code", "review-docs"],
			});
		} finally {
			await parent.close();
		}
	},
	60_000,
);

// If this regresses, an agent that autoloads a skill its allowlist leaves out loses that skill's body, lists the skill
// in its prompt anyway, or cannot resolve the skill's own `skill://` resources.
it("loads an autoloaded skill the allowlist leaves out, unlisted but still resolvable", async () => {
	const parent = await skillParent();
	try {
		const request = await spawnTask(parent, "autoloads", "Autoloads");
		const registry = localSession(AgentRegistry.global().get("Autoloads")?.session).skills.map(skill => ({
			name: skill.name,
			hidden: skill.hide === true,
		}));
		expect({ listed: request?.listed, loaded: request?.loaded, registry }).toEqual({
			listed: [],
			loaded: ["beta"],
			registry: [{ name: "beta", hidden: true }],
		});
	} finally {
		await parent.close();
	}
}, 60_000);

// If this regresses, `/reload tree` hands a subagent skills its agent's allowlist leaves out, or a subagent parked
// after the reload comes back with the skills of its spawn.
it("narrows skills handed down by a reload to the allowlist and keeps them through a warm revive", async () => {
	const parent = await skillParent();
	try {
		const child = (id: string) => localSession(AgentRegistry.global().get(id)?.session);
		const held = (id: string) =>
			child(id).skills.map(({ name, description, hide }) => (hide ? `${name} hidden` : `${name}: ${description}`));
		const skills = ["alpha", "beta", "review-added"].map(name => ({
			...parent.session.skills![0]!,
			name,
			description: "edited",
		}));
		await spawnTask(parent, "some-skills", "Reloaded");
		await spawnTask(parent, "autoloads", "ReloadedAutoload");
		const rules = [{ name: "added", path: "added.md", content: "Added.", alwaysApply: true }];
		const contextFiles = [{ path: workspace.join("CLAUDE.md"), content: "Added context." }];
		const parentSession = { inheritableContext: async () => ({ skills, rules, contextFiles }) };
		const get = AgentRegistry.prototype.get;
		vi.spyOn(AgentRegistry.global(), "get").mockImplementation(function (this: AgentRegistry, id: string) {
			const ref = get.call(this, id);
			// The spawning ToolSession is a stub without a registered session, so its answer is supplied here.
			if (id.startsWith("Reloaded")) return ref && Object.assign(ref, { parentId: "Parent" });
			return id === "Parent" ? ({ id, session: parentSession } as unknown as AgentRef) : ref;
		});
		await child("Reloaded").reloadContext();
		await child("ReloadedAutoload").reloadContext();
		const narrowed = ["alpha: edited", "review-added: edited"];
		expect(held("Reloaded")).toEqual(narrowed);
		expect(held("ReloadedAutoload")).toEqual(["beta hidden"]);

		await AgentLifecycleManager.global().park("Reloaded");
		await AgentLifecycleManager.global().ensureLive("Reloaded");
		expect(held("Reloaded")).toEqual(narrowed);
		const revived = await child("Reloaded").inheritableContext();
		expect(revived.rules?.map(rule => rule.name)).toEqual(["added"]);
		expect(revived.contextFiles).toEqual(contextFiles);
	} finally {
		await parent.close();
	}
}, 60_000);

// If this regresses, cold revival of a child whose agent declares `skills` rediscovers every skill instead of restoring
// the narrowed list, or a child whose agent omits the field records one that pins its revival to a fixed list.
it("records a narrowed skill list in the child's session_init for cold revival", async () => {
	const parent = await skillParent();
	try {
		const recorded = async (agentName: string) => {
			const id = `Recorded-${agentName}`;
			await spawnTask(parent, agentName, id);
			const entries = localSession(AgentRegistry.global().get(id)?.session).sessionManager.getEntries();
			const init = extractSessionInit(entries);
			return { skills: init?.skills, hiddenSkills: init?.hiddenSkills };
		};
		expect({
			inherits: await recorded("inherits"),
			none: await recorded("no-skills"),
			some: await recorded("some-skills"),
			autoloads: await recorded("autoloads"),
		}).toEqual({
			inherits: { skills: undefined, hiddenSkills: undefined },
			none: { skills: [], hiddenSkills: undefined },
			some: { skills: ["alpha", "review-code", "review-docs"], hiddenSkills: undefined },
			autoloads: { skills: ["beta"], hiddenSkills: ["beta"] },
		});
	} finally {
		await parent.close();
	}
}, 60_000);
