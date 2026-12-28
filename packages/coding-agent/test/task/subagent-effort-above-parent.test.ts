import { afterEach, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-effort-above-parent-", "test/effort-above-parent", { jobs: true });
const CHILD = "Deeper";
const HIGH_BY_DEFINITION = { thinkingLevel: Effort.High } as const;
const HIGH_BY_TASK_ROLE = { taskRole: "mock/mock-model:high" } as const;
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Spawn {
	parent: ThinkingLevel;
	thinkingLevel?: AgentDefinition["thinkingLevel"];
	taskRole?: string;
}

async function spawnTaskAgent({ parent: parentLevel, thinkingLevel, taskRole }: Spawn) {
	const cwd = workspace.join("home", "work");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => authStorage.close());
	const model = Object.assign(createMockModel({ reasoning: true, handler: { content: ["done"] } }), {
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } as const,
	});
	const modelRegistry = new ModelRegistry(authStorage);
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	const bundledTask = getBundledAgent("task");
	if (!bundledTask) throw new Error("Missing bundled task agent");
	mockDiscovery([thinkingLevel === undefined ? bundledTask : { ...bundledTask, thinkingLevel }]);
	const settings = quietWorkerSettings({
		"task.batch": true,
		"task.isolation.enabled": false,
		"todo.enabled": false,
		"task.capEffortAtParent": false,
		modelRoles: { default: "mock/mock-model", ...(taskRole ? { task: taskRole } : {}) },
	});
	const { session: parent } = await createAgentSession({
		cwd,
		authStorage,
		modelRegistry,
		model,
		thinkingLevel: parentLevel,
		settings,
		toolNames: ["task"],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
	});
	cleanups.push(() => parent.dispose());
	expect(parent.thinkingLevel).toBe(parentLevel);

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

async function rewriteAsStoredUnderParentCap(sessionFile: string, cap: Effort): Promise<string[]> {
	const entries: unknown[] = Bun.JSONL.parse(await Bun.file(sessionFile).text());
	const rewrittenTypes: string[] = [];
	const rewritten = entries.map(entry => {
		if (!isRecord(entry)) return entry;
		if (entry.type === "session_init") {
			rewrittenTypes.push(entry.type);
			return { ...entry, resolvedModel: `mock/mock-model:${cap}`, parentEffortCeiling: cap };
		}
		if (entry.type === "thinking_level_change") {
			rewrittenTypes.push(entry.type);
			return { ...entry, thinkingLevel: cap };
		}
		return entry;
	});
	await Bun.write(sessionFile, `${rewritten.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return rewrittenTypes;
}

it.each([
	["its agent definition's level under a parent at low", { parent: ThinkingLevel.Low, ...HIGH_BY_DEFINITION }],
	["its task role selector's level under a parent at low", { parent: ThinkingLevel.Low, ...HIGH_BY_TASK_ROLE }],
	["its agent definition's level under a parent thinking off", { parent: ThinkingLevel.Off, ...HIGH_BY_DEFINITION }],
] as const)(
	"sends a subagent's requests at %s",
	async (_case, spawn) => {
		const run = await spawnTaskAgent(spawn);

		expect(localSession(run.ref.session).thinkingLevel).toBe(Effort.High);
		// Parent and child share the mock model; the parent runs `task` directly and never calls it, so the last call is the child's.
		expect(run.model.calls.at(-1)?.options?.reasoning).toBe(Effort.High);
	},
	30_000,
);

it("revives a subagent stored under the parent cap at its saved level and lets it be raised once the cap is off", async () => {
	const run = await spawnTaskAgent({ parent: ThinkingLevel.Low, ...HIGH_BY_TASK_ROLE });
	await AgentLifecycleManager.global().park(CHILD);
	const rewritten = await rewriteAsStoredUnderParentCap(run.sessionFile, Effort.Low);
	expect(rewritten).toEqual(expect.arrayContaining(["session_init", "thinking_level_change"]));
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
	expect(revived.thinkingLevel).toBe(Effort.Low);

	const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });

	expect(applied.effort).toBe(Effort.High);
}, 30_000);

it.each([
	["a role", { taskRole: "mock/mock-model:max" }],
	["an agent definition", { thinkingLevel: Effort.Max }],
] as const)("keeps %s's level as written for the child's later model switches", async (_source, written) => {
	const { ref } = await spawnTaskAgent({ parent: Effort.High, ...written });
	const child = localSession(ref.session);
	expect(child.configuredThinkingLevel()).toBe(Effort.High);
	expect(child.requestedThinkingLevel()).toBe(Effort.Max);
	expect(child.thinkingLevelOn(getBundledModel("anthropic", "claude-opus-5-6")!)).toBe(Effort.Max);
});
