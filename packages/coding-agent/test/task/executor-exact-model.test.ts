import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { type OAuthAccountPools, SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { TaskEffort } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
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

/** Runs a bundled `worker` through the real executor against the supplied catalog. */
async function runWorker(options: {
	model: Model;
	models?: Model[];
	/** Omit for an ordinary spawn on the agent's configured routing. */
	perCallModel?: string | string[];
	effort?: TaskEffort;
	spawnHookModel?: string;
	settings?: Settings;
	assignment?: string;
	setup?: (modelRegistry: ModelRegistry) => void | Promise<void>;
	/** Omit the session registry so preflight defers and the executor builds its own. */
	withoutSessionRegistry?: boolean;
	/** Run the parent session inside these OAuth account pools. */
	parentAccountPools?: OAuthAccountPools;
	/** Further session members, such as an SDK host's `getApiKey`. */
	session?: Partial<ToolSession>;
	signal?: AbortSignal;
}) {
	const { model } = options;
	const models = options.models ?? [model];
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
	authStorage.keys.setRuntime("mock", "test-key");
	registerMockApi(sourceId);
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	// Without a session registry, the executor's own instance must see the same catalog.
	const target = options.withoutSessionRegistry ? ModelRegistry.prototype : modelRegistry;
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(target, "find").mockImplementation(
		(provider, id) =>
			models.find(candidate => candidate.provider === provider && candidate.id === id) ?? find(provider, id),
	);
	vi.spyOn(target, "getAvailable").mockImplementation(() => models);
	vi.spyOn(target, "getAll").mockImplementation(() => models);
	if (options.withoutSessionRegistry) {
		vi.spyOn(target, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(target, "awaitBackgroundRefresh").mockResolvedValue(undefined);
	}
	await options.setup?.(modelRegistry);
	mockDiscovery([{ ...testAgent("worker"), tools: ["read"] }]);
	const session = taskSession(undefined, {
		cwd,
		settings: options.settings ?? perCallSettings(model),
		authStorage,
		modelRegistry: options.withoutSessionRegistry
			? undefined
			: options.parentAccountPools
				? new SessionAccountPoolScope(authStorage, options.parentAccountPools, sourceId).registry(modelRegistry)
				: modelRegistry,
		restrictToolNames: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		getSessionAgents: () => [],
		emitBeforeSubagentSpawn: options.spawnHookModel ? async () => ({ model: options.spawnHookModel }) : undefined,
		...options.session,
	});
	const execution = await runStructuredSubagent({
		session,
		invocationKind: "task",
		assignment: options.assignment ?? "Answer the question.",
		agent: "worker",
		perCallModel: options.perCallModel,
		signal: options.signal,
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

	it("probes credentials inside the child's own account pool, not the parent's", async () => {
		const model = createMockModel({ id: "pooled-model", handler: () => ({ content: ["Pooled answer."] }) });
		const result = await runWorker({
			model,
			perCallModel: `mock/${model.id}`,
			// The parent may use no `mock` account; the worker's own pool admits one.
			parentAccountPools: { mock: [] },
			settings: perCallSettings(model, { "task.agentAccountPools": { worker: { mock: ["account:child"] } } }),
			setup: modelRegistry =>
				modelRegistry.authStorage.credentials.set("mock", [
					{
						type: "oauth",
						access: "child-access",
						refresh: "child-refresh",
						expires: Date.now() + 60 * 60_000,
						accountId: "child",
					},
				]),
		});
		expect(failure(result)).not.toMatch(/restricted/);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("Pooled answer.");
	});

	it("keeps an ordinary spawn on its configured primary when only the host callback has no key for it", async () => {
		const primary = createMockModel({ id: "primary", handler: () => ({ content: ["Primary answer."] }) });
		const second = createMockModel({ id: "second", handler: () => ({ content: ["Second answer."] }) });
		const result = await runWorker({
			model: primary,
			models: [primary, second],
			settings: perCallSettings(primary, {
				"task.agentModelOverrides": { worker: "mock/primary, mock/second" },
			}),
			session: {
				getActiveModelString: () => "mock/second",
				getApiKey: model => (model.id === second.id ? "host-key" : undefined),
			},
		});
		expect(result.output).toBe("Primary answer.");
		expect(second.calls).toHaveLength(0);
	});

	it("probes no further candidate once the spawn is canceled", async () => {
		const first = createMockModel({ id: "first" });
		const second = createMockModel({ id: "second" });
		const probing = Promise.withResolvers<void>();
		const firstKey = Promise.withResolvers<undefined>();
		const probed: string[] = [];
		const controller = new AbortController();
		const pending = runWorker({
			model: first,
			models: [first, second],
			perCallModel: ["mock/first", "mock/second"],
			settings: perCallSettings(first, { modelRoles: { review: "mock/first", smol: "mock/second" } }),
			signal: controller.signal,
			session: {
				getApiKey: model => {
					probed.push(model.id);
					probing.resolve();
					return firstKey.promise;
				},
			},
		});
		await probing.promise;
		controller.abort();
		expect((await pending).aborted).toBe(true);
		firstKey.resolve(undefined);
		await Bun.sleep(0);
		expect(probed).toEqual(["first"]);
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

	it.each([false, true])(
		"holds every listed literal to approval when preflight has no registry (unapproved later: %s)",
		async withUnapproved => {
			const approved = createMockModel({ id: "approved", handler: () => ({ content: ["Approved answer."] }) });
			const unapproved = createMockModel({
				id: "unapproved",
				handler: () => ({ content: ["Unapproved answer."] }),
			});
			const result = await runWorker({
				model: approved,
				models: [approved, unapproved],
				perCallModel: withUnapproved ? [`mock/${approved.id}`, `mock/${unapproved.id}`] : [`mock/${approved.id}`],
				withoutSessionRegistry: true,
			});
			expect(unapproved.calls).toHaveLength(0);
			if (withUnapproved) {
				expect(approved.calls).toHaveLength(0);
				expect(result.exitCode).not.toBe(0);
				expect(failure(result)).toMatch(/mock\/unapproved is not approved/);
			} else {
				expect(result.exitCode).toBe(0);
				expect(result.output).toBe("Approved answer.");
			}
		},
	);

	it("refuses an unapproved first candidate before any credential lookup when preflight has no registry", async () => {
		const approved = createMockModel({ id: "approved", handler: () => ({ content: ["Approved answer."] }) });
		const unapproved = createMockModel({ id: "unapproved" });
		const probed: string[] = [];
		const result = await runWorker({
			model: approved,
			models: [approved, unapproved],
			perCallModel: ["mock/unapproved", "mock/approved"],
			withoutSessionRegistry: true,
			session: {
				getApiKey: model => {
					probed.push(model.id);
					return "host-key";
				},
			},
		});
		expect(failure(result)).toMatch(/mock\/unapproved is not approved/);
		expect(probed).toEqual([]);
	});

	it("still refuses an unapproved literal that a spawn hook replaced before deferred approval", async () => {
		const approved = createMockModel({ id: "approved", handler: () => ({ content: ["Approved answer."] }) });
		const unapproved = createMockModel({ id: "unapproved" });
		const result = await runWorker({
			model: approved,
			models: [approved, unapproved],
			perCallModel: "mock/unapproved",
			withoutSessionRegistry: true,
			spawnHookModel: "mock/approved",
		});
		expect(failure(result)).toMatch(/mock\/unapproved is not approved/);
		expect(approved.calls).toHaveLength(0);
	});

	it("skips an unavailable literal candidate instead of running its base when preflight has no registry", async () => {
		const worker = reasoningModel("worker", [Effort.Low, Effort.High]);
		const other = createMockModel({ id: "other", handler: () => ({ content: ["Other answer."] }) });
		const unavailable = createMockModel({ id: "worker:low" });
		const result = await runWorker({
			model: worker,
			models: [worker, other],
			perCallModel: ["mock/worker:low", "mock/other"],
			withoutSessionRegistry: true,
			settings: perCallSettings(worker, { modelRoles: { review: "mock/worker", smol: "mock/other" } }),
			setup: () => {
				vi.spyOn(ModelRegistry.prototype, "getAll").mockReturnValue([worker, unavailable, other]);
			},
		});
		expect(result.output).toBe("Other answer.");
		expect(worker.calls).toHaveLength(0);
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
		{ perCallModel: "@review:medium", roleSuffix: "", effort: "hi", reasoning: Effort.Medium },
		{ perCallModel: "@review", roleSuffix: ":low", effort: "hi", reasoning: Effort.High },
		{ perCallModel: "@review", roleSuffix: ":low", effort: undefined, reasoning: Effort.Low },
		{ perCallModel: ["mock/hinted:medium"], roleSuffix: "", effort: "hi", reasoning: Effort.Medium },
	] satisfies { perCallModel: string | string[]; roleSuffix: string; effort?: TaskEffort; reasoning: Effort }[])(
		"resolves $perCallModel (role suffix '$roleSuffix') against effort $effort",
		async ({ perCallModel, roleSuffix, effort, reasoning }) => {
			const model = Object.assign(
				createMockModel({ id: "hinted", reasoning: true, handler: () => ({ content: ["Hinted answer."] }) }),
				{
					thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } satisfies ThinkingConfig,
				},
			);
			const result = await runWorker({
				model,
				settings: perCallSettings(model, { modelRoles: { review: `mock/${model.id}${roleSuffix}` } }),
				perCallModel,
				effort,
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

	it.each([false, true])("skips uncredentialed candidates without runtime fallback (failure: %s)", async fails => {
		const locked = createMockModel({ provider: "nokey", id: "locked" });
		const open = Object.assign(
			createMockModel({
				id: "open",
				reasoning: true,
				handler: () =>
					fails
						? { stopReason: "error", errorMessage: "503 overloaded: Candidate request failed." }
						: { content: ["Open answer."] },
			}),
			{ thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] } satisfies ThinkingConfig },
		);
		const tail = createMockModel({ id: "tail", handler: () => ({ content: ["Wrong runtime fallback."] }) });
		const backup = createMockModel({ id: "backup" });
		const init = vi.spyOn(SessionManager.prototype, "appendSessionInit");
		const result = await runWorker({
			model: open,
			models: [locked, open, tail, backup],
			perCallModel: ["nokey/locked", "@review", "mock/tail"],
			settings: perCallSettings(open, {
				"task.maxEffort": "high",
				"retry.enabled": true,
				"retry.modelFallback": true,
				"retry.maxRetries": 1,
				"retry.baseDelayMs": 1,
				modelRoles: { locked: "nokey/locked", review: "mock/open:high", tail: "mock/tail" },
				"retry.fallbackChains": { default: ["mock/tail", "mock/backup"], review: ["mock/backup"] },
			}),
		});
		expect(locked.calls).toHaveLength(0);
		expect(open.calls.length).toBeGreaterThan(0);
		expect(tail.calls).toHaveLength(0);
		expect(backup.calls).toHaveLength(0);
		expect(open.calls.every(call => call.options?.reasoning === Effort.High)).toBe(true);
		expect(init.mock.calls[0]?.[0]).toMatchObject({
			perCallModel: true,
			perCallModelIdentity: "mock/open",
			perCallThinkingLevel: Effort.High,
		});
		if (fails) {
			expect(result.exitCode).not.toBe(0);
			expect(failure(result)).toContain("Candidate request failed.");
		} else {
			expect(result.exitCode).toBe(0);
			expect(open.calls).toHaveLength(1);
			expect(result.output).toBe("Open answer.");
		}
	});
});
