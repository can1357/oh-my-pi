/**
 * A host tool registered with `set_host_tools` reaches a restricted subagent only when its agent
 * definition names it in `tools` and the parent still has it active, and the child's call runs the
 * parent's own adapter rather than the registry entry that adapter is wrapped into.
 */
import { expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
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
}

/**
 * The parent's host tool as `SessionTools` holds it twice: the adapter it forwards and the entry
 * its own registry wraps that adapter into. A child must be handed the adapter, not the entry.
 */
interface HostTool {
	adapter: AgentTool;
	entry: AgentTool;
	/** Calls that reached the adapter. */
	calls: string[];
	/** Calls that reached the registry entry, which a child must never have. */
	entryCalls: string[];
}

function hostTool(active: boolean): HostTool {
	const calls: string[] = [];
	const entryCalls: string[] = [];
	const adapter: AgentTool = {
		name: "host_probe",
		label: "host_probe",
		description: "Host tool",
		parameters: type({}),
		async execute() {
			calls.push("host_probe");
			return { content: [{ type: "text" as const, text: "host ok" }] };
		},
	};
	const entry: AgentTool = {
		...adapter,
		async execute() {
			entryCalls.push("host_probe");
			return { content: [{ type: "text" as const, text: "host ok" }] };
		},
	};
	void active;
	return { adapter, entry, calls, entryCalls };
}

/** A parent whose registry owns `host_probe`, forwarding it only while `active` says so. */
interface Parent {
	session: ToolSession;
	host: HostTool;
	takeRequests(): ChildRequest[];
	close(): Promise<void>;
}

async function hostParent(active: boolean): Promise<Parent> {
	const host = hostTool(active);
	let requests: ChildRequest[] = [];
	const handler: MockHandler = context => {
		const tools = (context.tools ?? []).map(tool => tool.name);
		requests.push({ tools });
		if (context.messages.at(-1)?.role === "toolResult") return { content: ["done"] };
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
		getToolByName: name => (name === host.entry.name ? host.entry : undefined),
		getRpcHostTool: name => (name === host.adapter.name ? host.adapter : undefined),
		isToolActive: name => active && name === host.adapter.name,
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
		host,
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
		expect(parent.host.calls).toEqual(["host_probe"]);
		// The adapter the parent forwards, never the registry entry that wraps it, or the parent's
		// extensions would see the child's call a second time.
		expect(parent.host.entryCalls).toEqual([]);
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
		expect(parent.host.calls).toEqual([]);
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
		expect(parent.host.calls).toEqual([]);
	} finally {
		await parent.close();
	}
});

/** Registers `session` as the main agent, the parent a rebuild looks up. */
function registerMain(session: AgentSessionHandle): void {
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		session,
	});
}

/** Spawns `HostProbe` with the parent's adapter and parks it. */
async function spawnParked(parent: HostTool, parentActive: boolean) {
	const cwd = workspace.join("home", "work");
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
	const result = await runSubprocess({
		cwd,
		artifactsDir: workspace.join("artifacts"),
		agent: { ...AGENT, tools: ["read", "host_probe"] },
		task: "report done",
		index: 0,
		id: "HostProbe",
		parentAgentId: "Main",
		modelOverride: "mock/mock-model",
		restrictToolNames: true,
		hostTools: [parent.adapter],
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
		getRpcHostTool: (name: string) => (name === parent.adapter.name ? parent.adapter : undefined),
		isToolActive: (name: string) => parentActive && name === parent.adapter.name,
	} as unknown as AgentSessionHandle;
	let revived: Awaited<ReturnType<typeof localSession>> | undefined;
	return {
		spawnTools: requests[0] ?? [],
		owner,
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
				session: owner as never,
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

// If this regresses, a parked subagent rebuilt in-process keeps calling a host tool its parent
// no longer offers, while a cold revive would have dropped it.
it("drops a host tool its parent dropped when the lifecycle manager rebuilds a parked agent", async () => {
	const parent = hostTool(true);
	const run = await spawnParked(parent, false);
	try {
		expect(run.spawnTools).toContain("host_probe");
		registerMain(run.owner);
		expect(await run.warmTools()).not.toContain("host_probe");
	} finally {
		await run.close();
	}
}, 30_000);

// If this regresses, a parked subagent rebuilt in-process loses the host tools it was spawned with.
it("re-registers a listed host tool its parent still has active when rebuilding a parked agent", async () => {
	const parent = hostTool(true);
	const run = await spawnParked(parent, true);
	try {
		expect(run.spawnTools).toContain("host_probe");
		registerMain(run.owner);
		expect(await run.warmTools()).toContain("host_probe");
	} finally {
		await run.close();
	}
}, 30_000);

// If this regresses, a revived subagent silently loses the listed host tools its parent still has.
it("re-registers a listed host tool its parent still has active when cold-reviving", async () => {
	const parent = hostTool(true);
	const run = await spawnParked(parent, true);
	try {
		expect(run.spawnTools).toContain("host_probe");
		expect(await run.coldTools()).toContain("host_probe");
	} finally {
		await run.close();
	}
}, 30_000);

// If this regresses, a revive keeps calling a host tool the parent no longer has active.
it("drops a listed host tool its parent no longer has active when cold-reviving", async () => {
	const parent = hostTool(true);
	const run = await spawnParked(parent, false);
	try {
		expect(run.spawnTools).toContain("host_probe");
		expect(await run.coldTools()).not.toContain("host_probe");
	} finally {
		await run.close();
	}
}, 30_000);
