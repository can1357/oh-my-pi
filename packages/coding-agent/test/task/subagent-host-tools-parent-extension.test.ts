/**
 * A parent's `tool_call`/`tool_result` handlers must see a subagent's host-tool call once, through
 * the child's own binding. Forwarding the parent's registry entry instead of its adapter runs the
 * parent's wrapper inside the child, so the same call reaches those handlers twice.
 */
import { expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel, type MockHandler, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const AGENT_ID = "HostProbeParent";
registerMockApi("test/subagent-host-tools-parent-extension");

/** Every `tool_call`/`tool_result` either binding of the extension sees, in order. */
const seen: string[] = [];

const countsHostToolCalls: ExtensionFactory = pi => {
	pi.on("tool_call", event => {
		seen.push(`call:${event.toolName}`);
	});
	pi.on("tool_result", event => {
		seen.push(`result:${event.toolName}`);
	});
};

it("shows a subagent's host-tool call to the extension once", async () => {
	using dir = TempDir.createSync("omp-host-tool-parent-ext-");
	const cwd = dir.path();
	const adapterCalls: string[] = [];
	seen.length = 0;
	const handler: MockHandler = context => {
		const tools = (context.tools ?? []).map(tool => tool.name);
		if (tools.includes("task")) {
			if (context.messages.at(-1)?.role === "toolResult") return { content: ["root done"] };
			return {
				content: [{ type: "toolCall", name: "task", arguments: { agent: "worker", task: "call host_probe" } }],
			};
		}
		if (context.messages.at(-1)?.role === "toolResult") return { content: ["child done"] };
		return { content: [{ type: "toolCall", name: "host_probe", arguments: {} }] };
	};
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const model = createMockModel({ handler });
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		provider === "mock" && id === model.id ? model : find(provider, id),
	);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
	const settings = Settings.isolated({
		"task.isolation.enabled": false,
		"task.agentIdleTtlMs": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"advisor.enabled": false,
		modelRoles: { default: `mock/${model.id}`, task: `mock/${model.id}` },
	});
	const { session } = await createAgentSession({
		cwd,
		hasUI: false,
		authStorage,
		modelRegistry,
		settings,
		sessionManager: SessionManager.inMemory(cwd),
		modelPattern: [`mock/${model.id}`],
		restrictToolNames: true,
		toolNames: ["read", "task"],
		agentId: AGENT_ID,
		preloadedPreparedExtensions: [
			{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: countsHostToolCalls, error: null },
		],
		inheritedSessionAgents: [
			{
				name: "worker",
				description: "Test worker",
				systemPrompt: "Report done.",
				source: "user",
				blocking: true,
				tools: ["read", "host_probe"],
			},
		],
	});
	try {
		await session.refreshRpcHostTools([
			{
				name: "host_probe",
				label: "host_probe",
				description: "Host tool",
				parameters: type({}),
				async execute() {
					adapterCalls.push("host_probe");
					return { content: [{ type: "text" as const, text: "host ok" }] };
				},
			},
		]);
		await session.prompt("Delegate to worker and call host_probe.");
		expect(adapterCalls).toEqual(["host_probe"]);
		expect(seen.filter(event => event.endsWith(":host_probe"))).toEqual(["call:host_probe", "result:host_probe"]);
	} finally {
		await session.dispose();
		authStorage.close();
	}
}, 30_000);
