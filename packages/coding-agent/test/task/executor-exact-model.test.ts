import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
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
import { perCallModelFallbacksEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";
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

/** Runs a bundled `worker` on `perCallModel` through the real executor, with `model` and `extraModels` as the registry. */
async function runWorker(options: {
	model: Model;
	extraModels?: Model[];
	perCallModel: string;
	effort?: TaskEffort;
	spawnHookModel?: string;
	settings?: Settings;
	assignment?: string;
	setup?: (modelRegistry: ModelRegistry) => void;
	/** Providers left without a credential. */
	unkeyedProviders?: string[];
}) {
	const { model } = options;
	const models = [model, ...(options.extraModels ?? [])];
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
	for (const provider of new Set(models.map(entry => entry.provider))) {
		if (options.unkeyedProviders?.includes(provider)) continue;
		authStorage.keys.setRuntime(provider, "test-key");
	}
	registerMockApi(sourceId);
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation(
		(provider, id) => models.find(entry => entry.provider === provider && entry.id === id) ?? find(provider, id),
	);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => models);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(() => models);
	options.setup?.(modelRegistry);
	mockDiscovery([{ ...testAgent("worker"), tools: ["read"] }]);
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
		emitBeforeSubagentSpawn: options.spawnHookModel ? async () => ({ model: options.spawnHookModel }) : undefined,
	});
	const execution = await runStructuredSubagent({
		session,
		invocationKind: "task",
		assignment: options.assignment ?? "Answer the question.",
		agent: "worker",
		perCallModel: options.perCallModel,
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
			perCallOwnFallbackChain: true,
		});
	});
});

describe("per-call runtime fallbacks", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	const OVERLOADED = "overloaded_error: provider returned error 503";
	const failing = () => createMockModel({ id: "failing", handler: () => ({ throw: OVERLOADED }) });
	const backup = () => createMockModel({ id: "backup", handler: () => ({ content: ["Backup answer."] }) });
	const unapproved = () => createMockModel({ id: "unapproved", handler: () => ({ content: ["Unapproved answer."] }) });
	const fallbackSettings = (primary: Model, extra: Record<string, unknown>) =>
		perCallSettings(primary, {
			"retry.baseDelayMs": 1,
			"retry.maxRetries": 1,
			modelRoles: { review: "mock/failing", backup: "mock/backup" },
			...extra,
		});

	it.each(["off", "runtime"] as const)("walks the worker's own chain only when set to %s", async mode => {
		const primary = failing();
		const fallback = backup();
		const result = await runWorker({
			model: primary,
			extraModels: [fallback],
			perCallModel: "mock/failing",
			settings: fallbackSettings(primary, {
				"task.perCallModelFallbacks": mode,
				"retry.fallbackChains": { "mock/failing": ["mock/backup"] },
			}),
		});
		expect(primary.calls.length).toBeGreaterThan(0);
		if (mode === "runtime") {
			expect(result.exitCode).toBe(0);
			expect(result.output).toBe("Backup answer.");
			expect(result.resolvedModelIsFallback).toBe(true);
		} else {
			expect(fallback.calls).toHaveLength(0);
			expect(result.exitCode).not.toBe(0);
			expect(failure(result)).toContain(OVERLOADED);
		}
	});

	it("skips chain entries the per-call grants do not approve", async () => {
		const primary = failing();
		const blocked = unapproved();
		const fallback = backup();
		const modelChanges = vi.spyOn(SessionManager.prototype, "appendModelChange");
		const result = await runWorker({
			model: primary,
			extraModels: [blocked, fallback],
			perCallModel: "mock/failing",
			settings: fallbackSettings(primary, {
				"task.perCallModelFallbacks": "runtime",
				"retry.fallbackChains": { "mock/failing": ["mock/unapproved", "mock/backup"] },
			}),
		});
		expect(blocked.calls).toHaveLength(0);
		// Revival restores the last recorded switch, so the transcript must never name the refused model.
		expect(modelChanges.mock.calls.map(([model]) => model)).not.toContain("mock/unapproved");
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("Backup answer.");
	});

	it.each([
		{ label: "fails when its chain does not name", chain: undefined },
		{ label: "switches only through its chain to", chain: ["fireworks/foo"] },
	])("a Fireworks Fast worker $label the Standard model", async ({ chain }) => {
		const ROUTER = "upstream connect error or disconnect/reset before headers";
		const fast = createMockModel({ provider: "fireworks", id: "foo-fast", handler: () => ({ throw: ROUTER }) });
		const base = createMockModel({
			provider: "fireworks",
			id: "foo",
			handler: () => ({ content: ["Base answer."] }),
		});
		const result = await runWorker({
			model: fast,
			extraModels: [base],
			perCallModel: "fireworks/foo-fast",
			settings: perCallSettings(fast, {
				"retry.baseDelayMs": 1,
				"retry.maxRetries": 1,
				"task.perCallModelFallbacks": "runtime",
				// Both tiers are approved per-call models; only a chain may move the worker between them.
				modelRoles: { review: "fireworks/foo-fast", backup: "fireworks/foo" },
				...(chain ? { "retry.fallbackChains": { "fireworks/foo-fast": chain } } : {}),
			}),
		});
		expect(fast.calls.length).toBeGreaterThan(0);
		if (chain) {
			expect(result.exitCode).toBe(0);
			expect(result.output).toBe("Base answer.");
		} else {
			expect(base.calls).toHaveLength(0);
			expect(result.exitCode).not.toBe(0);
			expect(failure(result)).toContain(ROUTER);
		}
	});

	it.each([
		{ label: "the selector's level", perCallModel: "mock/failing:high", key: "mock/failing:high", walks: true },
		{
			label: "the caller's effort",
			perCallModel: "mock/failing",
			effort: "hi",
			key: "mock/failing:high",
			walks: true,
		},
		{ label: "another level", perCallModel: "mock/failing:low", key: "mock/failing:high", walks: false },
	] as const)(
		"matches an effort-qualified chain key against $label",
		async ({ perCallModel, key, walks, ...rest }) => {
			const primary = Object.assign(
				createMockModel({ id: "failing", reasoning: true, handler: () => ({ throw: OVERLOADED }) }),
				{ thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] } satisfies ThinkingConfig },
			);
			const fallback = backup();
			const result = await runWorker({
				model: primary,
				extraModels: [fallback],
				perCallModel,
				effort: "effort" in rest ? rest.effort : undefined,
				settings: fallbackSettings(primary, {
					"task.maxEffort": "high",
					"task.perCallModelFallbacks": "runtime",
					"retry.fallbackChains": { [key]: ["mock/backup"] },
				}),
			});
			expect(primary.calls.length).toBeGreaterThan(0);
			expect(fallback.calls.length > 0).toBe(walks);
			expect(result.exitCode === 0).toBe(walks);
		},
	);

	it("never adopts the main loop's default chain", async () => {
		const primary = failing();
		const fallback = backup();
		const result = await runWorker({
			model: primary,
			extraModels: [fallback],
			perCallModel: "mock/failing",
			settings: fallbackSettings(primary, {
				"task.perCallModelFallbacks": "runtime",
				// `backup` is approved, but only the main loop's catch-all chain names it.
				"retry.fallbackChains": { default: ["mock/backup"] },
			}),
		});
		expect(fallback.calls).toHaveLength(0);
		expect(result.exitCode).not.toBe(0);
		expect(failure(result)).toContain(OVERLOADED);
	});

	it("never adopts a parent's synthetic subagent chain", async () => {
		const primary = failing();
		const fallback = backup();
		const result = await runWorker({
			model: primary,
			extraModels: [fallback],
			perCallModel: "mock/failing",
			// A nested worker inherits its parent's `subagent:<id>` role; the operator keyed no chain to this model.
			settings: fallbackSettings(primary, {
				"task.perCallModelFallbacks": "runtime",
				modelRoles: { review: "mock/failing", backup: "mock/backup", "subagent:Parent": "mock/failing" },
				"retry.fallbackChains": { "subagent:Parent": ["mock/backup"] },
			}),
		});
		expect(fallback.calls).toHaveLength(0);
		expect(result.exitCode).not.toBe(0);
		expect(failure(result)).toContain(OVERLOADED);
	});

	it("lets subagent-injected settings turn runtime fallbacks off but never on", () => {
		const operatorOff = Settings.isolated({});
		expect(
			perCallModelFallbacksEnabled(
				operatorOff.overlay({ "task.perCallModelFallbacks": "runtime" }, { derived: true }),
			),
		).toBe(false);
		const operatorOn = Settings.isolated({ "task.perCallModelFallbacks": "runtime" });
		expect(perCallModelFallbacksEnabled(operatorOn)).toBe(true);
		expect(
			perCallModelFallbacksEnabled(operatorOn.overlay({ "task.perCallModelFallbacks": "off" }, { derived: true })),
		).toBe(false);
	});

	it("never leaves the spawn model before a request fails, on depleted usage or a missing credential", async () => {
		const runOn = async (primary: Model, setup?: (modelRegistry: ModelRegistry) => void) => {
			const fallback = backup();
			const result = await runWorker({
				model: primary,
				extraModels: [fallback],
				perCallModel: `${primary.provider}/${primary.id}`,
				unkeyedProviders: primary.provider === "mock" ? [] : [primary.provider],
				settings: perCallSettings(primary, {
					"retry.baseDelayMs": 1,
					"retry.maxRetries": 1,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"task.perCallModelFallbacks": "runtime",
					modelRoles: { review: `${primary.provider}/${primary.id}`, backup: "mock/backup" },
					"retry.fallbackChains": { [`${primary.provider}/${primary.id}`]: ["mock/backup"] },
				}),
				setup,
			});
			expect(fallback.calls).toHaveLength(0);
			return result;
		};

		// Usage preflight reports the primary depleted: the request still goes to it.
		const depleted = createMockModel({ id: "depleted", handler: () => ({ content: ["Primary answer."] }) });
		const usage = await runOn(depleted, modelRegistry => {
			vi.spyOn(modelRegistry.authStorage.health, "model").mockImplementation(async (_provider, options) =>
				options?.modelId === "depleted" ? { state: "depleted", accounts: [] } : { state: "healthy", accounts: [] },
			);
		});
		expect(depleted.calls.length).toBeGreaterThan(0);
		expect(usage.output).toBe("Primary answer.");

		// No credential for the primary: the worker fails rather than running on the backup.
		const unkeyed = createMockModel({
			provider: "unkeyed",
			id: "primary",
			handler: () => ({ content: ["Primary answer."] }),
		});
		const missing = await runOn(unkeyed);
		expect(unkeyed.calls).toHaveLength(0);
		expect(missing.exitCode).not.toBe(0);
	});
});
