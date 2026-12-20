import { afterEach, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-effort-above-parent-", "test/effort-above-parent", { jobs: true });
const CHILD = "Deeper";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function spawnHighChildUnderLowParent() {
	const cwd = workspace.join("home", "work");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => authStorage.close());
	const model = Object.assign(createMockModel({ reasoning: true, handler: { content: ["done"] } }), {
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } as const,
	});
	const modelRegistry = new ModelRegistry(authStorage);
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	mockDiscovery([
		{
			name: "task",
			description: "Test task",
			systemPrompt: "Reply directly.",
			source: "bundled",
			thinkingLevel: Effort.High,
		},
	]);
	const settings = quietWorkerSettings({
		"task.batch": true,
		"task.isolation.enabled": false,
		"todo.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	const { session: parent } = await createAgentSession({
		cwd,
		authStorage,
		modelRegistry,
		model,
		thinkingLevel: Effort.Low,
		settings,
		toolNames: ["task"],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
	});
	cleanups.push(() => parent.dispose());
	expect(parent.thinkingLevel).toBe(Effort.Low);

	const tool = parent.getToolByName("task");
	if (!tool) throw new Error("Missing task tool");
	const result = await tool.execute("spawn-above-parent", {
		context: "Verify the child's effort.",
		tasks: [{ agent: "task", name: CHILD, task: "Write a reply." }],
	});
	await parent.asyncJobManager?.waitForAll();
	const ref = AgentRegistry.global().get(CHILD);
	if (!ref?.session || !ref.sessionFile) throw new Error(`Missing live child: ${JSON.stringify(result.content)}`);

	return { parent, model, authStorage, modelRegistry, settings, ref, sessionFile: ref.sessionFile };
}

async function storeParentEffortCap(sessionFile: string, cap: Effort): Promise<number> {
	let inits = 0;
	const lines = (await Bun.file(sessionFile).text()).split("\n").map(line => {
		if (!line.trim()) return line;
		const entry = JSON.parse(line) as Record<string, unknown>;
		if (entry.type !== "session_init") return line;
		inits++;
		return JSON.stringify({ ...entry, parentEffortCeiling: cap });
	});
	await Bun.write(sessionFile, lines.join("\n"));
	return inits;
}

it("runs a subagent at its own configured effort above the parent's", async () => {
	const run = await spawnHighChildUnderLowParent();

	expect(localSession(run.ref.session).thinkingLevel).toBe(Effort.High);
	expect(run.model.calls.at(-1)?.options?.reasoning).toBe(Effort.High);
}, 30_000);

it("lifts the parent cap a 19.8.5 record stored when the subagent revives", async () => {
	const run = await spawnHighChildUnderLowParent();
	await AgentLifecycleManager.global().park(CHILD);
	expect(await storeParentEffortCap(run.sessionFile, Effort.Low)).toBeGreaterThan(0);
	const reviver = await createPersistedSubagentReviverFactory({
		session: run.parent,
		authStorage: run.authStorage,
		modelRegistry: run.modelRegistry,
		settings: run.settings,
		enableLsp: false,
	})(run.ref);
	if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
	const revived = localSession(await reviver(run.ref));
	cleanups.push(() => revived.dispose());

	const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });

	expect(applied.effort).toBe(Effort.High);
}, 30_000);
