/**
 * A kept-alive subagent that handed off through prewalk and then parked must revive on
 * the handoff target, not on the model it was spawned with, and must not re-arm the
 * consumed handoff.
 */
import { expect, it, vi } from "bun:test";
import { type Context, Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskPerCallModelFallbacks } from "@oh-my-pi/pi-coding-agent/task/settings";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import {
	mockPrewalkModels,
	prewalkPlanner,
	prewalkTarget,
	prewalkThinking,
	quietWorkerSettings,
	useMockWorkspace,
} from "../helpers/Ucodingagen10";

const AGENT_ID = "HandedOff";
const MOCK_API_SOURCE = "test/parked-subagent-prewalk-revive";
const workspace = useMockWorkspace("omp-prewalk-revive-", MOCK_API_SOURCE, { headless: true });

it.each([false, true])(
	"revives a parked subagent on its prewalk handoff target, keeping its todo list and not re-arming (route-only=%s)",
	async routeOnly => {
		const cwd = workspace.join("home", "work");
		const artifactsDir = workspace.join("artifacts");

		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		if (routeOnly) {
			authStorage.keys.setRuntime("openrouter", "test-key");
			vi.spyOn(globalThis, "fetch").mockRejectedValue(
				new Error("Unexpected network request in routed prewalk fixture"),
			);
		}
		const { requests, sourceSelector, targetSelector, targetModel } = mockPrewalkModels(
			modelRegistry,
			cwd,
			routeOnly,
			"explicit",
		);

		try {
			const result = await runSubprocess({
				outputSchema: {},
				cwd,
				artifactsDir,
				agent: {
					name: "task",
					description: "test",
					systemPrompt: "test",
					tools: ["read", "write", "todo"],
					source: "bundled",
				},
				task: "write out.txt",
				index: 0,
				id: AGENT_ID,
				modelOverride: `${sourceSelector}:medium`,
				authStorage,
				modelRegistry,
				settings: quietWorkerSettings({
					"task.agentPrewalk": { task: `${targetSelector}:${routeOnly ? "medium" : "high"}` },
					modelRoles: { default: sourceSelector },
				}),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect(result.exitCode, JSON.stringify(result)).toBe(0);

			const handle = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!handle) throw new Error("Expected a kept-alive subagent session");
			const live = localSession(handle);
			expect(live.model?.id).toBe(targetModel);
			expect(live.configuredThinkingLevel()).toBe(routeOnly ? Effort.Medium : Effort.High);
			if (routeOnly) {
				expect(requests.map(model => model.compat)).toMatchObject([
					{ openRouterRouting: { only: ["cerebras"] } },
					{ openRouterRouting: { only: ["cerebras"] } },
					{ openRouterRouting: { only: ["sambanova"] } },
				]);
				expect(
					live.sessionManager.getSessionLocalModelChange(),
					JSON.stringify(live.sessionManager.getBranch().filter(entry => entry.type === "model_change")),
				).toMatchObject({
					model: targetSelector,
					role: "prewalk",
				});
			}

			await AgentLifecycleManager.global().park(AGENT_ID);
			const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));

			expect(revived.model?.id).toBe(targetModel);
			expect(revived.configuredThinkingLevel()).toBe(routeOnly ? Effort.Medium : Effort.High);
			if (routeOnly) {
				expect(revived.model?.compat).toMatchObject({ openRouterRouting: { only: ["sambanova"] } });
				expect(revived.sessionManager.getSessionLocalModelChange()).toMatchObject({
					model: targetSelector,
					role: "prewalk",
				});
			}
			expect(revived.getPrewalkState()).toBeUndefined();
			expect(revived.getActiveToolNames()).toContain("todo");
		} finally {
			authStorage.close();
		}
	},
	30_000,
);

it("revives a parked per-call worker on its exact model, not on a session-local switch", async () => {
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const [exact, switched] = [prewalkPlanner, prewalkTarget].map(id =>
		Object.assign(
			createMockModel({
				id,
				reasoning: true,
				handler: context =>
					(context.tools ?? []).some(tool => tool.name === "yield")
						? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
						: { content: ["label"] },
			}),
			{ thinking: prewalkThinking },
		),
	);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [exact, switched, ...catalogAvailable(kind)]);
	vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
	// Both models are operator-approved, so only the revive's model choice can move the worker.
	const settings = quietWorkerSettings({
		"task.perCallModel": "on",
		modelRoles: {
			default: `mock/${prewalkPlanner}`,
			review: `mock/${prewalkPlanner}`,
			smol: `mock/${prewalkTarget}`,
		},
	});

	try {
		const result = await runSubprocess({
			outputSchema: {},
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "answer",
			index: 0,
			id: AGENT_ID,
			modelOverride: `mock/${prewalkPlanner}:medium`,
			perCallModelGrants: { settings, agentName: "task", agentSource: "bundled" },
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode).toBe(0);

		const handle = AgentRegistry.global().get(AGENT_ID)?.session;
		if (!handle) throw new Error("Expected a kept-alive subagent session");
		const live = localSession(handle);
		expect(live.model?.id).toBe(prewalkPlanner);
		// A focused worker can still be switched by hand; that persists a session-local model change.
		await live.setModelTemporary(switched);
		expect(live.sessionManager.getSessionLocalModelChange()?.model).toBe(`mock/${prewalkTarget}`);

		await AgentLifecycleManager.global().park(AGENT_ID);
		const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));

		expect(revived.model?.id).toBe(prewalkPlanner);
		expect(revived.configuredThinkingLevel()).toBe(Effort.Medium);
	} finally {
		authStorage.close();
	}
}, 30_000);

it("revives a parked per-call worker on its spawn model and effort after a runtime fallback, even once the backup is gone", async () => {
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let primaryFails = true;
	const answer = (context: Context) =>
		(context.tools ?? []).some(tool => tool.name === "yield")
			? { content: [{ type: "toolCall" as const, name: "yield", arguments: { type: "result", data: "done" } }] }
			: { content: ["label"] };
	const thinking = { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } as const;
	const primary = Object.assign(
		createMockModel({
			id: "primary",
			reasoning: true,
			handler: context =>
				primaryFails ? { throw: "overloaded_error: provider returned error 503" } : answer(context),
		}),
		{ thinking },
	);
	const backup = Object.assign(createMockModel({ id: "backup", reasoning: true, handler: answer }), { thinking });
	let backupListed = true;
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [
		primary,
		...(backupListed ? [backup] : []),
		...catalogAvailable(kind),
	]);
	vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
	const settings = quietWorkerSettings({
		"task.perCallModel": "on",
		"task.perCallModelFallbacks": "runtime",
		"retry.enabled": true,
		"retry.baseDelayMs": 1,
		"retry.maxRetries": 1,
		"retry.fallbackChains": { "mock/primary": ["mock/backup:low"] },
		modelRoles: { default: "mock/primary", review: "mock/primary", smol: "mock/backup" },
	});

	try {
		const result = await runSubprocess({
			outputSchema: {},
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "answer",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/primary",
			perCallModelGrants: { settings, agentName: "task", agentSource: "bundled" },
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode, JSON.stringify(result)).toBe(0);

		const handle = AgentRegistry.global().get(AGENT_ID)?.session;
		if (!handle) throw new Error("Expected a kept-alive subagent session");
		const live = localSession(handle);
		expect(live.model?.id).toBe("backup");
		expect(live.configuredThinkingLevel()).toBe(Effort.Low);
		// A worker-local opt-out outlives the park while the operator setting stays `runtime`.
		cfgTaskPerCallModelFallbacks.override(live.settings, "off");

		await AgentLifecycleManager.global().park(AGENT_ID);
		// The backup leaves the catalog while the spawn model is available and approved again.
		backupListed = false;
		primaryFails = false;
		const revive = vi.spyOn(sdk, "createAgentSession");
		const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));

		expect(revived.model?.id).toBe("primary");
		// The fallback's `low` must not carry onto the spawn model.
		expect(revived.configuredThinkingLevel()).toBe(Effort.High);
		expect(revive.mock.calls.at(-1)?.[0]?.disableModelFallback).toBe(true);
	} finally {
		vi.restoreAllMocks();
		authStorage.close();
	}
}, 30_000);
