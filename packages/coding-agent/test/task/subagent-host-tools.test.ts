/**
 * A host tool registered with `set_host_tools` reaches a restricted subagent only when its agent
 * definition names it in `tools` and the parent still has it active, and the child's call runs the
 * parent's own adapter.
 */
import { expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { hostToolView } from "@oh-my-pi/pi-coding-agent/task/host-tools";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-subagent-host-tools-", "test/subagent-host-tools");

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Report done.",
	source: "bundled",
	tools: ["read", "host_probe"],
};

/** What a child's model saw, one entry per request. */
interface ChildRequest {
	tools: string[];
	final: string;
}

/** A parent whose registry owns `host_probe`, active only while `active` says so. */
interface Parent {
	session: ToolSession;
	/** Tool calls the parent's adapter served, whichever child made them. */
	calls: string[];
	takeRequests(): ChildRequest[];
	close(): Promise<void>;
}

async function hostParent(active: boolean): Promise<Parent> {
	const calls: string[] = [];
	const hostProbe: AgentTool = {
		name: "host_probe",
		label: "host_probe",
		description: "Host tool",
		parameters: type({}),
		async execute() {
			calls.push("host_probe");
			return { content: [{ type: "text" as const, text: "host ok" }] };
		},
	};
	const hostTools = new Map([[hostProbe.name, hostProbe]]);
	let requests: ChildRequest[] = [];
	const handler: MockHandler = context => {
		const tools = (context.tools ?? []).map(tool => tool.name);
		const toolResult = context.messages.at(-1)?.role === "toolResult";
		requests.push({ tools, final: "" });
		if (toolResult) return { content: ["done"] };
		if (tools.includes("host_probe")) {
			return { content: [{ type: "toolCall", name: "host_probe", arguments: {} }] };
		}
		return { content: ["no host tool"] };
	};
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const model = createMockModel({ handler });
	const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		provider === "mock" && id === model.id ? model : find(provider, id),
	);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [model]);
	mockDiscovery([AGENT]);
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
		restrictToolNames: true,
		getToolByName: name => hostTools.get(name),
		hasRpcHostTool: name => hostTools.has(name),
		isToolActive: name => active && hostTools.has(name),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => [],
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		rules: [],
		extensionPaths: [],
		customToolPaths: [],
	};
	return {
		session,
		calls,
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

/** Spawns `agent` through the task path and returns what its model saw. */
async function spawn(parent: Parent, agent: Partial<AgentDefinition> = {}, id = "Worker"): Promise<ChildRequest[]> {
	mockDiscovery([{ ...AGENT, ...agent }]);
	const { result } = await runStructuredSubagent({
		session: parent.session,
		invocationKind: "task",
		assignment: "report done",
		agent: AGENT.name,
		structured: false,
		identity: { id },
	});
	expect(result.exitCode, result.error).toBe(0);
	return parent.takeRequests();
}

// If this regresses, a host tool an agent definition lists is dropped again and the child can
// only see the built-in tools its restricted session admits.
it("gives a restricted subagent each host tool its agent lists, called through the parent's adapter", async () => {
	const parent = await hostParent(true);
	try {
		const requests = await spawn(parent);
		expect(requests[0]?.tools).toContain("host_probe");
		expect(parent.calls).toEqual(["host_probe"]);
	} finally {
		await parent.close();
	}
});

// If this regresses, host tools leak into children that never asked for them.
it("withholds a host tool the agent does not list", async () => {
	const parent = await hostParent(true);
	try {
		const requests = await spawn(parent, { tools: ["read"] });
		expect(requests[0]?.tools).toEqual(["read"]);
		expect(parent.calls).toEqual([]);
	} finally {
		await parent.close();
	}
});

// If this regresses, a listed host tool the parent stopped selecting still reaches its children.
it("withholds a listed host tool the parent no longer has active", async () => {
	const parent = await hostParent(false);
	try {
		const requests = await spawn(parent);
		expect(requests[0]?.tools).not.toContain("host_probe");
		expect(parent.calls).toEqual([]);
	} finally {
		await parent.close();
	}
});

/** The parent's adapter as a spawn captures it. */
function probe(calls: string[]): AgentTool {
	return hostToolView({
		name: "host_probe",
		label: "host_probe",
		description: "Host tool",
		parameters: type({}),
		async execute() {
			calls.push("host_probe");
			return { content: [{ type: "text" as const, text: "host ok" }] };
		},
	});
}

/**
 * Spawns `HostProbe` with the parent's adapter and parks it. The root it belonged to may have
 * dropped the tool since, which a cold revive must notice and a warm one must not.
 */
async function spawnParked(keepActive: boolean) {
	const cwd = workspace.join("home", "work");
	const calls: string[] = [];
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const requests: string[][] = [];
	const mock = createMockModel({
		handler: context => {
			requests.push((context.tools ?? []).map(tool => tool.name));
			return { content: ["done"] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	const settings = quietWorkerSettings({ "todo.enabled": false, modelRoles: { default: "mock/mock-model" } });
	const probeTool = probe(calls);
	const result = await runSubprocess({
		cwd,
		artifactsDir: workspace.join("artifacts"),
		agent: { ...AGENT, tools: ["read", "host_probe"] },
		task: "report done",
		index: 0,
		id: "HostProbe",
		// A root's child records the root as its parent, which is the session a revive asks for tools.
		parentAgentId: "Main",
		modelOverride: "mock/mock-model",
		restrictToolNames: true,
		hostTools: [probeTool],
		authStorage,
		modelRegistry,
		settings,
		enableLsp: false,
		enableMCP: false,
	});
	expect(result.exitCode, result.error).toBe(0);
	await AgentLifecycleManager.global().park("HostProbe");
	const owner = {
		sessionManager: { getCwd: () => cwd, getArtifactManager: () => undefined, getSessionId: () => "root-session" },
		effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
		preparedExtensions: [],
		getToolByName: (name: string) => (name === probeTool.name ? probeTool : undefined),
		hasRpcHostTool: (name: string) => name === probeTool.name,
		isToolActive: (name: string) => keepActive && name === probeTool.name,
	} as unknown as AgentSession;
	let revived: AgentSession | undefined;
	return {
		spawnTools: requests[0] ?? [],
		/** The park-then-wake path: the lifecycle manager rebuilds the agent in this process. */
		async warmTools(): Promise<string[]> {
			const at = requests.length;
			const warm = localSession(await AgentLifecycleManager.global().ensureLive("HostProbe"));
			await warm.prompt("one more");
			return requests[at] ?? [];
		},
		/** A restarted process rebuilds the agent from its transcript against this root. */
		async coldTools(): Promise<string[]> {
			const ref = AgentRegistry.global().get("HostProbe");
			if (!ref) throw new Error("HostProbe is not registered");
			const reviver = await createPersistedSubagentReviverFactory({
				session: owner,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
			})(ref);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			const at = requests.length;
			revived = localSession(await reviver(ref));
			await revived.prompt("one more");
			return requests[at] ?? [];
		},
		close: async () => {
			await revived?.dispose();
			authStorage.close();
		},
	};
}

// If this regresses, a parked subagent rebuilt in-process loses the host tools it was spawned with.
it("re-registers a captured host tool when the lifecycle manager rebuilds a parked agent", async () => {
	const run = await spawnParked(true);
	try {
		expect(run.spawnTools).toContain("host_probe");
		expect(await run.warmTools()).toContain("host_probe");
	} finally {
		await run.close();
	}
}, 30_000);

// If this regresses, a revived subagent silently loses the listed host tools its parent still has.
it("re-registers a listed host tool its parent still has active when cold-reviving", async () => {
	const run = await spawnParked(true);
	try {
		expect(run.spawnTools).toContain("host_probe");
		expect(await run.coldTools()).toContain("host_probe");
	} finally {
		await run.close();
	}
}, 30_000);

// If this regresses, a revive keeps calling a host tool its parent no longer offers.
it("drops a listed host tool its parent no longer has active when cold-reviving", async () => {
	const run = await spawnParked(false);
	try {
		expect(run.spawnTools).toContain("host_probe");
		expect(await run.coldTools()).not.toContain("host_probe");
	} finally {
		await run.close();
	}
}, 30_000);
