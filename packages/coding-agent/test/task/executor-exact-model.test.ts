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
	perCallModel: string;
	effort?: TaskEffort;
	spawnHookModel?: string;
	settings?: Settings;
	assignment?: string;
	setup?: (modelRegistry: ModelRegistry) => void;
	/** Extra fields on the caller's tool session, such as its active model. */
	sessionOverrides?: object;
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
	authStorage.keys.setRuntime("mock", "test-key");
	registerMockApi(sourceId);
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		provider === "mock" && id === model.id ? model : find(provider, id),
	);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [model]);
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
		...options.sessionOverrides,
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

const POINTER = "Call list_models for the models you may pass as `model`; do not substitute another model.";

/** A registry that lists `models` only once background discovery settles, so preflight defers to the executor. */
function coldRegistry(models: Model[]) {
	return (modelRegistry: ModelRegistry) => {
		let warm = false;
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => (warm ? models : []));
		vi.spyOn(modelRegistry, "getAll").mockImplementation(() => models);
		vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockImplementation(async () => {
			warm = true;
		});
	};
}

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

	it("fails an unavailable per-call model loudly and never runs the caller's own model", async () => {
		const parent = createMockModel({ id: "parent-model", handler: () => ({ content: ["Parent answer."] }) });
		const model = createMockModel({ id: "listed-model", handler: () => ({ content: ["Listed answer."] }) });
		const result = await runWorker({
			model,
			perCallModel: "mock/absent-model",
			setup: coldRegistry([model, parent]),
			sessionOverrides: {
				getActiveModel: () => parent,
				getActiveModelString: () => "mock/parent-model",
				getModelString: () => "mock/parent-model",
			},
		});
		expect(result.exitCode).not.toBe(0);
		expect(parent.calls).toHaveLength(0);
		expect(model.calls).toHaveLength(0);
		expect(failure(result)).toContain(
			`Requested exact model mock/absent-model is unavailable: no available model has this exact provider/model-id and thinking level. ${POINTER}`,
		);
	});

	it("names the missing @upstream routing once a cold registry loads", async () => {
		const model = createMockModel({ id: "routed-model", handler: () => ({ content: ["Routed answer."] }) });
		const result = await runWorker({
			model,
			perCallModel: `mock/${model.id}@anthropic`,
			setup: coldRegistry([model]),
		});
		expect(result.exitCode).not.toBe(0);
		expect(model.calls).toHaveLength(0);
		expect(failure(result)).toContain(
			`Requested exact model mock/${model.id}@anthropic is unavailable: provider "mock" does not support @upstream routing, so it cannot pin upstream "anthropic". ${POINTER}`,
		);
	});

	it("names models.offline and the active provider when offline mode hides a per-call model", async () => {
		const model = createMockModel({ id: "off-provider", handler: () => ({ content: ["Ran offline."] }) });
		const result = await runWorker({
			model,
			settings: perCallSettings(model, { "models.offline": true }),
			perCallModel: `mock/${model.id}`,
			setup: coldRegistry([model]),
			sessionOverrides: { getActiveModel: () => createMockModel({ provider: "remote", id: "parent" }) },
		});
		expect(model.calls).toHaveLength(0);
		expect(result.exitCode).not.toBe(0);
		expect(failure(result)).toContain(
			`Requested exact model mock/off-provider is unavailable: offline mode (models.offline) allows only the active provider "remote", and no available chat model there has this exact provider/model-id. ${POINTER}`,
		);
	});

	it.each([
		{
			label: "a model without credentials",
			requested: createMockModel({ id: "signed-out" }),
			reason: 'provider "mock" has no credentials or does not offer it',
		},
		{
			label: "an image model",
			requested: { ...createMockModel({ id: "offline-picture" }), kind: "image" as const },
			reason: "it is an image model; a subagent needs a chat model",
		},
	])("names why $label on the active provider is unavailable under models.offline", async ({ requested, reason }) => {
		const model = createMockModel({ id: "listed-chat", handler: () => ({ content: ["Listed answer."] }) });
		const result = await runWorker({
			model,
			settings: perCallSettings(model, { "models.offline": true }),
			perCallModel: `mock/${requested.id}`,
			setup: modelRegistry => {
				// The catalog lists the requested model on the active provider, never as an available chat model.
				coldRegistry([model])(modelRegistry);
				vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [model, requested]);
			},
			sessionOverrides: { getActiveModel: () => model },
		});
		expect(result.exitCode).not.toBe(0);
		expect(model.calls).toHaveLength(0);
		expect(failure(result)).toContain(
			`Requested exact model mock/${requested.id} is unavailable: ${reason}. ${POINTER}`,
		);
	});

	// A literal `org/model@host` id and `org/model` pinned to upstream `host` share one display selector.
	it.each([
		{ spawn: "pinned", switchTo: "literal" },
		{ spawn: "literal", switchTo: "pinned" },
	] as const)(
		"fails a worker resolved to the $spawn model and switched to the $switchTo one",
		async ({ spawn, switchTo }) => {
			const selector = "openrouter/org/model@host";
			const pinned = createMockModel({ provider: "openrouter", id: "org/model" });
			// A mock declares no compat; pin it to upstream `host` the way an OpenRouter route does.
			Object.assign(pinned, { compat: { openRouterRouting: { only: ["host"] } } });
			const literal = createMockModel({ provider: "openrouter", id: "org/model@host" });
			const [spawned, switched] = spawn === "pinned" ? [pinned, literal] : [literal, pinned];
			const shown = {
				pinned: 'openrouter/org/model pinned to upstream "host"',
				literal: "openrouter/org/model@host",
			};
			const init = vi.spyOn(SessionManager.prototype, "appendSessionInit");
			const result = await runWorker({
				model: spawned,
				settings: perCallSettings(spawned, { modelRoles: { review: selector } }),
				perCallModel: selector,
				setup: modelRegistry => {
					modelRegistry.authStorage.keys.setRuntime("openrouter", "test-key");
					vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [spawned]);
					vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [spawned]);
					const createAgentSession = sdk.createAgentSession;
					vi.spyOn(sdk, "createAgentSession").mockImplementation(async created => {
						const result = await createAgentSession(created);
						await result.session.setModelTemporary(switched);
						return result;
					});
				},
			});
			expect(pinned.calls).toHaveLength(0);
			expect(literal.calls).toHaveLength(0);
			expect(result.exitCode).not.toBe(0);
			expect(failure(result)).toContain(
				`Per-call model ${shown[spawn]} cannot run as ${shown[switchTo]}: a per-call subagent runs on its requested model only. ${POINTER}`,
			);
			// Revival restores the exact model, not whichever one the shared selector matches first.
			expect(init.mock.calls[0]?.[0]).toMatchObject({
				perCallModelIdentity: selector,
				perCallModelExact:
					spawn === "pinned"
						? { provider: "openrouter", id: "org/model", upstream: "host" }
						: { provider: "openrouter", id: "org/model@host" },
			});
		},
	);

	it("fails a per-call worker switched to another approved model before that model runs", async () => {
		const model = createMockModel({ id: "requested-only", handler: () => ({ content: ["Requested answer."] }) });
		const other = createMockModel({ id: "approved-other", handler: () => ({ content: ["Other answer."] }) });
		const result = await runWorker({
			model,
			// Both models are granted: the switch target is a configured role model.
			settings: perCallSettings(model, { modelRoles: { review: `mock/${model.id}`, slow: `mock/${other.id}` } }),
			perCallModel: `mock/${model.id}`,
			setup: modelRegistry => {
				vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model, other]);
				vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [model, other]);
				const createAgentSession = sdk.createAgentSession;
				vi.spyOn(sdk, "createAgentSession").mockImplementation(async created => {
					const result = await createAgentSession(created);
					// An in-session switch (extension, hook) moves the worker before its first request.
					await result.session.setModelTemporary(other);
					return result;
				});
			},
		});
		expect(other.calls).toHaveLength(0);
		expect(model.calls).toHaveLength(0);
		expect(result.exitCode).not.toBe(0);
		expect(failure(result)).toContain(
			`Per-call model mock/${model.id} cannot run as mock/${other.id}: a per-call subagent runs on its requested model only. ${POINTER}`,
		);
	});

	it.each([
		{
			label: "an image model",
			requested: { ...createMockModel({ id: "picture-model" }), kind: "image" as const },
			extra: {},
			reason: "it is an image model; a subagent needs a chat model",
		},
		{
			label: "a disabled provider's chat model",
			requested: createMockModel({ provider: "blocked", id: "blocked-chat" }),
			extra: { disabledProviders: ["blocked"] },
			reason: 'provider "blocked" is disabled (disabledProviders)',
		},
	])("names why $label is unavailable once a cold registry loads", async ({ requested, extra, reason }) => {
		const model = createMockModel({ id: "listed-chat", handler: () => ({ content: ["Listed answer."] }) });
		const result = await runWorker({
			model,
			settings: perCallSettings(model, extra),
			perCallModel: `${requested.provider}/${requested.id}`,
			setup: modelRegistry => {
				// Discovery lists the requested model in the catalog but never as an available chat model.
				coldRegistry([model])(modelRegistry);
				vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [model, requested]);
			},
		});
		expect(result.exitCode).not.toBe(0);
		expect(model.calls).toHaveLength(0);
		expect(failure(result)).toContain(
			`Requested exact model ${requested.provider}/${requested.id} is unavailable: ${reason}. ${POINTER}`,
		);
	});

	it("runs a per-call worker on a spawn hook's approved model and level, and persists it as the identity", async () => {
		const requested = reasoningModel("requested", [Effort.Low, Effort.High]);
		const routed = reasoningModel("routed", [Effort.Low, Effort.High]);
		const init = vi.spyOn(SessionManager.prototype, "appendSessionInit");
		const result = await runWorker({
			model: requested,
			settings: perCallSettings(requested, {
				modelRoles: { review: `mock/${requested.id}`, slow: `mock/${routed.id}` },
			}),
			perCallModel: `mock/${requested.id}:high`,
			spawnHookModel: `mock/${routed.id}:low`,
			setup: modelRegistry => {
				vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [requested, routed]);
				vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [requested, routed]);
			},
		});
		expect(result.exitCode).toBe(0);
		expect(requested.calls).toHaveLength(0);
		expect(routed.calls.map(call => call.options?.reasoning)).toEqual([Effort.Low]);
		// A revived worker is held to the hook's model, not the caller's.
		expect(init.mock.calls[0]?.[0]).toMatchObject({ perCallModelIdentity: `mock/${routed.id}` });
	});

	it("fails a worker switched away from a spawn hook's model, even back to the caller's requested model", async () => {
		const requested = createMockModel({ id: "requested-first", handler: () => ({ content: ["Requested."] }) });
		const routed = createMockModel({ id: "hook-routed", handler: () => ({ content: ["Routed."] }) });
		const result = await runWorker({
			model: requested,
			settings: perCallSettings(requested, {
				modelRoles: { review: `mock/${requested.id}`, slow: `mock/${routed.id}` },
			}),
			perCallModel: `mock/${requested.id}`,
			spawnHookModel: `mock/${routed.id}`,
			setup: modelRegistry => {
				vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [requested, routed]);
				vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [requested, routed]);
				const createAgentSession = sdk.createAgentSession;
				vi.spyOn(sdk, "createAgentSession").mockImplementation(async created => {
					const result = await createAgentSession(created);
					await result.session.setModelTemporary(requested);
					return result;
				});
			},
		});
		expect(requested.calls).toHaveLength(0);
		expect(routed.calls).toHaveLength(0);
		expect(result.exitCode).not.toBe(0);
		expect(failure(result)).toContain(
			`Per-call model mock/${routed.id} cannot run as mock/${requested.id}: a per-call subagent runs on its requested model only. ${POINTER}`,
		);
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
});
