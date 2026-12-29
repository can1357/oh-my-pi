import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import type { ServiceTierInheritSettingValue } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { TaskEffort } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession, testAgent } from "../helpers/Ucodingagen10";

const perCallSettings = (model: Model, extra: Record<string, unknown> = {}) =>
	Settings.isolated({
		"task.maxRecursionDepth": 2,
		"task.perCallModel": "on",
		"task.isolation.enabled": false,
		"compaction.enabled": false,
		modelRoles: { review: `mock/${model.id}` },
		...extra,
	});

const cleanups: (() => Promise<void>)[] = [];
let runs = 0;

/** Runs a bundled `worker` on `perCallModel` through the real executor, with `model` as the only registry entry. */
async function runWorker(options: {
	model: Model;
	perCallModel?: string;
	serviceTier?: ServiceTierInheritSettingValue;
	parentServiceTier?: ServiceTierByFamily;
	effort?: TaskEffort;
	spawnHookModel?: string;
	settings?: Settings;
	assignment?: string;
	setup?: (modelRegistry: ModelRegistry) => void;
}) {
	const { model } = options;
	const run = ++runs;
	const sourceId = `executor-exact-model-${run}`;
	const agentId = `ExactModel${run}`;
	const dir = await TempDir.create("omp-executor-exact-model-");
	const cwd = dir.path();
	const authStorage = await AuthStorage.create(":memory:");
	cleanups.push(async () => {
		await AgentRegistry.global().get(agentId)?.session?.dispose();
		AgentRegistry.global().unregister(agentId);
		unregisterCustomApis(sourceId);
		authStorage.close();
		await dir.remove();
	});
	authStorage.keys.setRuntime(model.provider, "test-key");
	registerMockApi(sourceId);
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		provider === model.provider && id === model.id ? model : find(provider, id),
	);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [model]);
	options.setup?.(modelRegistry);
	mockDiscovery([
		{
			...testAgent("worker"),
			...(options.perCallModel === undefined ? { model: [`${model.provider}/${model.id}`] } : {}),
			tools: ["read"],
		},
	]);
	const session = taskSession(undefined, {
		cwd,
		settings: options.settings ?? perCallSettings(model),
		authStorage,
		modelRegistry,
		restrictToolNames: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		getSessionAgents: () => [],
		...(options.parentServiceTier ? { getServiceTier: () => options.parentServiceTier as ServiceTierByFamily } : {}),
		emitBeforeSubagentSpawn: options.spawnHookModel ? async () => ({ model: options.spawnHookModel }) : undefined,
	});
	const execution = await runStructuredSubagent({
		session,
		invocationKind: "task",
		assignment: options.assignment ?? "Answer the question.",
		agent: "worker",
		...(options.perCallModel !== undefined ? { perCallModel: options.perCallModel } : {}),
		...(options.serviceTier !== undefined ? { serviceTier: options.serviceTier } : {}),
		effort: options.effort,
		structured: false,
		identity: { id: agentId },
		keepAlive: false,
	});
	return execution.result;
}

function reasoningModel(id: string, efforts: readonly Effort[]) {
	return Object.assign(createMockModel({ id, reasoning: true, handler: () => ({ content: ["Answer."] }) }), {
		thinking: { mode: "effort", efforts: [...efforts] } satisfies ThinkingConfig,
	});
}

const failure = (result: { error?: string; stderr: string; output: string }) =>
	`${result.error ?? ""}${result.stderr}${result.output}`;

describe("per-call exact selection after background discovery", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	it.each([false, true])("holds exact selection through cold discovery (%s)", async exact => {
		const model = createMockModel({
			id: "requested-model-complete",
			handler: () => ({ content: ["Exact answer."] }),
		});
		let options: sdk.CreateAgentSessionOptions | undefined;
		const result = await runWorker({
			model,
			perCallModel: exact ? `mock/${model.id}` : "mock/requested-model",
			setup: modelRegistry => {
				let warm = false;
				vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => (warm ? [model] : []));
				vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockImplementation(async () => {
					warm = true;
				});
				const createAgentSession = sdk.createAgentSession;
				vi.spyOn(sdk, "createAgentSession").mockImplementation(created => {
					warm = true;
					options ??= created;
					return createAgentSession(created);
				});
			},
		});
		if (exact) {
			expect(result.exitCode).toBe(0);
			expect(result.output).toBe("Exact answer.");
			expect(model.calls).toHaveLength(1);
			// The worker never switches models.
			expect(options?.disableModelFallback).toBe(true);
			expect(options?.disableServerSideFallback).toBe(true);
			expect(options?.prewalk).toBeUndefined();
		} else {
			expect(model.calls).toHaveLength(0);
			expect(result.exitCode).not.toBe(0);
			expect(failure(result)).toMatch(/exact model|unavailable/);
		}
	});

	it("refuses the next request once the operator revokes the grant mid-run", async () => {
		const settings = perCallSettings(createMockModel({ id: "revoked-model" }), { "retry.enabled": false });
		const model = createMockModel({
			id: "revoked-model",
			responses: [
				() => {
					// The operator points the only granting role elsewhere while the worker is running.
					settings.setModelRole("review", "mock/other-model");
					return { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }] };
				},
			],
			handler: () => ({ content: ["Answer after revocation."] }),
		});
		const result = await runWorker({
			model,
			settings,
			perCallModel: `mock/${model.id}`,
			assignment: "Read notes.txt, then answer.",
		});
		// Only the request admitted before the revocation reached the model.
		expect(model.calls).toHaveLength(1);
		expect(result.output).not.toContain("Answer after revocation.");
		expect(failure(result)).toMatch(/not approved/);
	});

	it.each([
		{ label: "clamps a :high selector to task.maxEffort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
		{ label: "fails a model whose lowest effort is above task.maxEffort", efforts: [Effort.High] },
	])("$label on the running worker", async ({ efforts }) => {
		const model = reasoningModel("laddered", efforts);
		const result = await runWorker({
			model,
			settings: perCallSettings(model, { "task.maxEffort": "low" }),
			perCallModel: `mock/${model.id}:high`,
		});
		if (efforts.length > 1) {
			expect(result.exitCode).toBe(0);
			// The request the provider receives runs at the ceiling, not the requested `:high`.
			expect(model.calls.map(call => call.options?.reasoning)).toEqual([Effort.Low]);
		} else {
			expect(model.calls).toHaveLength(0);
			expect(result.exitCode).not.toBe(0);
			expect(failure(result)).toMatch(/no supported thinking effort at or below task\.maxEffort=low/);
		}
	});

	it.each([
		{ suffix: ":medium", reasoning: Effort.Medium },
		{ suffix: "", hookSuffix: ":low", reasoning: Effort.High },
		{ suffix: "", reasoning: Effort.High },
		{ suffix: ":auto", reasoning: Effort.High },
	])(
		"resolves caller suffix '$suffix' and effort: hi against routing hooks",
		async ({ suffix, hookSuffix, reasoning }) => {
			const model = reasoningModel("hinted", [Effort.Low, Effort.Medium, Effort.High]);
			const result = await runWorker({
				model,
				perCallModel: `mock/${model.id}${suffix}`,
				spawnHookModel: hookSuffix ? `mock/${model.id}${hookSuffix}` : undefined,
				effort: "hi",
			});
			expect(result.exitCode).toBe(0);
			expect(model.calls.map(call => call.options?.reasoning)).toEqual([reasoning]);
		},
	);

	it.each([
		{ id: "coding-router", selector: "mock/coding-router:low", identity: "mock/coding-router", level: Effort.Low },
		{
			id: "coding-router:low",
			selector: "mock/coding-router:low:high",
			identity: "mock/coding-router:low",
			level: Effort.High,
		},
	])("persists $selector as separate identity and thinking fields", async ({ id, selector, identity, level }) => {
		const model = Object.assign(
			createMockModel({ id, reasoning: true, handler: () => ({ content: ["Persisted."] }) }),
			{ thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] } satisfies ThinkingConfig },
		);
		const init = vi.spyOn(SessionManager.prototype, "appendSessionInit");
		const result = await runWorker({
			model,
			settings: perCallSettings(model, { "task.maxEffort": "high" }),
			perCallModel: selector,
		});
		expect(result.exitCode).toBe(0);
		expect(init.mock.calls[0]?.[0]).toMatchObject({
			perCallModel: true,
			perCallModelIdentity: identity,
			perCallThinkingLevel: level,
		});
	});

	it("delivers per-spawn serviceTier on the spawned child's outbound model request", async () => {
		const ultrafastModel = createMockModel({
			provider: "openai",
			id: "gpt-test-ultrafast",
			handler: () => ({ content: ["Fast reply."] }),
		});
		const fastResult = await runWorker({
			model: ultrafastModel,
			serviceTier: "ultrafast",
			settings: Settings.isolated({
				"task.maxRecursionDepth": 2,
				"task.perCallServiceTier": "on",
				"task.isolation.enabled": false,
				"compaction.enabled": false,
				"tier.openai": "none",
			}),
		});
		expect(fastResult.exitCode).toBe(0);
		expect(ultrafastModel.calls).toHaveLength(1);
		expect(ultrafastModel.calls[0]?.options?.serviceTier).toBe("ultrafast");

		const standardModel = createMockModel({
			provider: "openai",
			id: "gpt-test-standard",
			handler: () => ({ content: ["Standard reply."] }),
		});
		const standardResult = await runWorker({
			model: standardModel,
			serviceTier: "none",
			parentServiceTier: { openai: "priority" },
			settings: Settings.isolated({
				"task.maxRecursionDepth": 2,
				"task.perCallServiceTier": "on",
				"task.isolation.enabled": false,
				"compaction.enabled": false,
				"tier.openai": "priority",
				"tier.subagent": "inherit",
			}),
		});
		expect(standardResult.exitCode).toBe(0);
		expect(standardModel.calls).toHaveLength(1);
		expect(standardModel.calls[0]?.options?.serviceTier).toBeUndefined();
	});
});
