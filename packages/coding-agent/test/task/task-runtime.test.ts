import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import {
	cancelAgentRegistration,
	runningAgentsOutsideJobs,
	stopAgentRun,
} from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import {
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AGENT_KILL_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createExternalAgentControl } from "@oh-my-pi/pi-coding-agent/task/runtime/agent-control";
import { runExternalSubagent } from "@oh-my-pi/pi-coding-agent/task/runtime/external-runner";
import {
	disposeLiveExternalAgentsForSession,
	getLiveExternalAgent,
	registerLiveExternalAgent,
	resetLiveExternalAgentsForTests,
	setLiveExternalAgentArtifactCleanup,
} from "@oh-my-pi/pi-coding-agent/task/runtime/live-handles";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { TaskRuntimeRegistry } from "@oh-my-pi/pi-coding-agent/task/runtime/registry";
import {
	readAgentArtifactsOwner,
	writeAgentArtifactsOwner,
} from "@oh-my-pi/pi-coding-agent/task/runtime/output-owners";
import { resolveTaskRuntimeSelection } from "@oh-my-pi/pi-coding-agent/task/runtime/selection";
import * as selectionModule from "@oh-my-pi/pi-coding-agent/task/runtime/selection";
import {
	EXTERNAL_TASK_RUNTIME_DEFAULTS,
	type TaskRuntime,
	type TaskRuntimeAgentDeliveryResult,
	type TaskRuntimeCapabilities,
	type TaskRuntimeEvent,
	type TaskRuntimeHandle,
	type TaskRuntimeHandleStatus,
	type TaskRuntimeSpawnRequest,
	type TaskRuntimeTurnResult,
} from "@oh-my-pi/pi-coding-agent/task/runtime/types";
import {
	invalidModelSelectorReason,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import * as identityModule from "@oh-my-pi/pi-coding-agent/thread/identity";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const EXTERNAL_AGENT: AgentDefinition = {
	name: "remote",
	description: "External test agent",
	systemPrompt: "unused",
	source: "user",
	runtime: "fake",
};

const NATIVE_AGENT: AgentDefinition = {
	name: "worker",
	description: "Native test agent",
	systemPrompt: "Do the assigned work.",
	source: "user",
};

function capabilities(overrides: Partial<TaskRuntimeCapabilities> = {}): TaskRuntimeCapabilities {
	return {
		...EXTERNAL_TASK_RUNTIME_DEFAULTS,
		streamingProgress: true,
		toolActivity: true,
		cancellation: true,
		usageReporting: "full",
		modelSelection: "runtime-selector",
		...overrides,
	};
}

function fakeRuntime(
	options: {
		id?: string;
		caps?: TaskRuntimeCapabilities;
		onRun?: (
			emit: (event: TaskRuntimeEvent) => void,
			signal: AbortSignal,
			request: TaskRuntimeSpawnRequest,
		) => Promise<TaskRuntimeTurnResult>;
		onSpawn?: (request: TaskRuntimeSpawnRequest) => void;
		onDeliver?: (
			message: { from: string; body: string; replyTo?: string; progress?: boolean },
			mode: "steer" | "aside" | "followUp",
			request: TaskRuntimeSpawnRequest,
		) => Promise<TaskRuntimeAgentDeliveryResult>;
		status?: () => TaskRuntimeHandleStatus;
		onCancel?: (reason?: string) => void | Promise<void>;
		onDispose?: () => void;
	} = {},
): TaskRuntime {
	const id = options.id ?? "fake";
	const caps = options.caps ?? capabilities();
	return {
		id,
		label: `Fake ${id}`,
		kind: "external",
		capabilities: caps,
		async spawn(request) {
			options.onSpawn?.(request);
			const deliver = options.onDeliver;
			let running = true;
			const handle: TaskRuntimeHandle = {
				runtimeId: id,
				capabilities: caps,
				get status() {
					return options.status?.() ?? (running ? "running" : "idle");
				},
				get isRunning() {
					return running;
				},
				async runTurn(input) {
					try {
						return options.onRun
							? await options.onRun(event => request.host.emit(event), input.signal, request)
							: { outcome: "completed", output: "done" };
					} finally {
						running = false;
					}
				},
				...(deliver ? { deliverMessage: (message, mode) => deliver(message, mode, request) } : {}),
				async cancel(reason?: string) {
					await options.onCancel?.(reason);
				},
				async dispose() {
					options.onDispose?.();
				},
			};
			return handle;
		},
	};
}

function session(
	config: Record<string, unknown> = {},
	sessionAgents: AgentDefinition[] = [EXTERNAL_AGENT],
): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({ "task.maxRecursionDepth": 2, ...config }),
		getSessionFile: () => null,
		getSessionId: () => "session-test",
		getSessionSpawns: () => "*",
		getSessionAgents: () => sessionAgents,
		getPlanModeState: () => undefined,
	} as unknown as ToolSession;
}

function request(overrides: Partial<StructuredSubagentRequest> = {}): StructuredSubagentRequest {
	return {
		session: session(),
		invocationKind: "task" as const,
		assignment: "Do the external work.",
		agent: "remote",
		...overrides,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	resetLiveExternalAgentsForTests();
	resetRegisteredArtifactDirsForTests();
	TaskRuntimeRegistry.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

describe("task runtime registry", () => {
	it("registers external runtimes and keeps the native id reserved", () => {
		const registry = TaskRuntimeRegistry.global();
		registry.register(fakeRuntime({ id: "custom" }), "ext");
		expect(registry.get("custom")?.kind).toBe("external");
		expect(() => registry.register(fakeRuntime({ id: "omp" }), "ext")).toThrow(/reserved/);
		expect(registry.get("omp")?.kind).toBe("native");
	});

	it("registers through the extension API and rolls back a failed factory", async () => {
		const runtime = new ExtensionRuntime();
		await loadExtensionFromFactory(
			(pi: ExtensionAPI) => {
				pi.registerTaskRuntime(fakeRuntime({ id: "plugin-runtime" }));
			},
			"/tmp",
			new EventBus(),
			runtime,
		);
		expect(runtime.taskRuntimeRegistry.get("plugin-runtime")?.kind).toBe("external");
		expect(TaskRuntimeRegistry.global().get("plugin-runtime")).toBeUndefined();
		await expect(
			loadExtensionFromFactory(
				(pi: ExtensionAPI) => {
					pi.registerTaskRuntime(fakeRuntime({ id: "rolled-back" }));
					throw new Error("factory failed");
				},
				"/tmp",
				new EventBus(),
				runtime,
			),
		).rejects.toThrow(/factory failed/);
		expect(runtime.taskRuntimeRegistry.get("rolled-back")).toBeUndefined();
		expect(runtime.taskRuntimeRegistry.get("plugin-runtime")?.kind).toBe("external");
	});

	it("isolates extension runtimes per session and rejects a second owner", async () => {
		const sessionA = new ExtensionRuntime();
		const sessionB = new ExtensionRuntime();
		await loadExtensionFromFactory(
			(pi: ExtensionAPI) => pi.registerTaskRuntime(fakeRuntime({ id: "owned-a" })),
			"/tmp",
			new EventBus(),
			sessionA,
			"extension-a",
		);
		await loadExtensionFromFactory(
			(pi: ExtensionAPI) => pi.registerTaskRuntime(fakeRuntime({ id: "owned-b" })),
			"/tmp",
			new EventBus(),
			sessionB,
			"extension-b",
		);
		expect(sessionA.taskRuntimeRegistry.get("owned-a")?.kind).toBe("external");
		expect(sessionA.taskRuntimeRegistry.get("owned-b")).toBeUndefined();
		expect(sessionB.taskRuntimeRegistry.get("owned-b")?.kind).toBe("external");
		expect(sessionB.taskRuntimeRegistry.get("owned-a")).toBeUndefined();

		const ownedAgent: AgentDefinition = { ...NATIVE_AGENT, name: "owned-agent", runtime: "owned-a" };
		const policySessionA = session({}, [ownedAgent]);
		policySessionA.taskRuntimeRegistry = sessionA.taskRuntimeRegistry;
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: policySessionA, agent: "owned-agent" })),
		).resolves.toMatchObject({ external: true });
		const policySessionB = session({}, [ownedAgent]);
		policySessionB.taskRuntimeRegistry = sessionB.taskRuntimeRegistry;
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: policySessionB, agent: "owned-agent" })),
		).rejects.toThrow(/Unknown task runtime "owned-a"/);
		await expect(
			loadExtensionFromFactory(
				(pi: ExtensionAPI) => pi.registerTaskRuntime(fakeRuntime({ id: "owned-a" })),
				"/tmp",
				new EventBus(),
				sessionA,
				"extension-c",
			),
		).rejects.toThrow(/already registered/);
		expect(sessionA.taskRuntimeRegistry.get("owned-a")?.label).toBe("Fake owned-a");
	});

	it("unregisters, re-registers on late load, and disposes session runtimes", async () => {
		const runtime = new ExtensionRuntime();
		const disposed: string[] = [];
		let api: ExtensionAPI | undefined;
		await loadExtensionFromFactory(
			pi => {
				api = pi;
				pi.registerTaskRuntime(
					fakeRuntime({
						id: "unload-me",
						onDispose: () => disposed.push("unload-me"),
					}),
				);
			},
			"/tmp",
			new EventBus(),
			runtime,
			"extension-unload",
		);
		expect(runtime.taskRuntimeRegistry.get("unload-me")).toBeDefined();
		api?.unregisterTaskRuntime("unload-me");
		expect(runtime.taskRuntimeRegistry.get("unload-me")).toBeUndefined();
		const lateRuntime = {
			...fakeRuntime({ id: "late-runtime" }),
			dispose: async () => {
				disposed.push("late-runtime");
			},
		};
		await loadExtensionFromFactory(
			(pi: ExtensionAPI) => pi.registerTaskRuntime(lateRuntime),
			"/tmp",
			new EventBus(),
			runtime,
			"extension-late",
		);
		expect(runtime.taskRuntimeRegistry.get("late-runtime")).toBeDefined();
		runtime.syncTaskRuntimes(new Set(["extension-late"]));
		expect(runtime.taskRuntimeRegistry.get("unload-me")).toBeUndefined();
		expect(runtime.taskRuntimeRegistry.get("late-runtime")).toBeDefined();
		runtime.disposeTaskRuntimes();
		expect(runtime.taskRuntimeRegistry.get("late-runtime")).toBeUndefined();
		expect(runtime.taskRuntimeRegistry.get("omp")?.kind).toBe("native");
		expect(disposed).toEqual(["late-runtime"]);
	});

	it("retains a suspended session runtime for teardown and disposes it exactly once", async () => {
		const runtime = new ExtensionRuntime();
		let disposeCalls = 0;
		const suspended = {
			...fakeRuntime({ id: "suspend-me" }),
			dispose: async () => {
				disposeCalls += 1;
			},
		};
		await loadExtensionFromFactory(
			(pi: ExtensionAPI) => pi.registerTaskRuntime(suspended),
			"/tmp",
			new EventBus(),
			runtime,
			"extension-suspend",
		);
		runtime.syncTaskRuntimes(new Set());
		expect(runtime.taskRuntimeRegistry.get("suspend-me")).toBeUndefined();
		expect(disposeCalls).toBe(0);
		runtime.syncTaskRuntimes(new Set(["extension-suspend"]));
		expect(runtime.taskRuntimeRegistry.get("suspend-me")).toBeDefined();
		runtime.disposeTaskRuntimes();
		expect(disposeCalls).toBe(1);
		runtime.disposeTaskRuntimes();
		expect(disposeCalls).toBe(1);
		expect(runtime.taskRuntimeRegistry.ids()).toEqual(["omp"]);
	});

	it("restores exact suspended/active rows when a later factory fails", async () => {
		const runtime = new ExtensionRuntime();
		await loadExtensionFromFactory(
			pi => pi.registerTaskRuntime(fakeRuntime({ id: "suspended" })),
			"/tmp",
			new EventBus(),
			runtime,
			"ext-suspended",
		);
		await loadExtensionFromFactory(
			pi => pi.registerTaskRuntime(fakeRuntime({ id: "active" })),
			"/tmp",
			new EventBus(),
			runtime,
			"ext-active",
		);
		runtime.syncTaskRuntimes(new Set(["ext-active"]));
		const before = runtime.taskRuntimeRegistry.checkpoint();
		const suspended = before.entries.find(entry => entry.id === "suspended");
		const active = before.entries.find(entry => entry.id === "active");
		if (!suspended || !active) throw new Error("both runtimes must register");
		expect(suspended.active).toBe(false);
		expect(active.active).toBe(true);
		const activeSignal = active.lifetime.signal;

		await expect(
			loadExtensionFromFactory(
				pi => {
					pi.registerTaskRuntime(fakeRuntime({ id: "added-by-failed-factory" }));
					throw new Error("late factory failed");
				},
				"/tmp",
				new EventBus(),
				runtime,
				"ext-late",
			),
		).rejects.toThrow(/late factory failed/);

		const after = runtime.taskRuntimeRegistry.checkpoint();
		const suspendedAfter = after.entries.find(entry => entry.id === "suspended");
		const activeAfter = after.entries.find(entry => entry.id === "active");
		expect(suspendedAfter).toMatchObject({
			active: false,
			generation: suspended.generation,
			lifetime: suspended.lifetime,
			owner: "ext-suspended",
		});
		expect(activeAfter).toMatchObject({
			active: true,
			generation: active.generation,
			lifetime: active.lifetime,
			owner: "ext-active",
		});
		expect(activeSignal.aborted).toBe(false);
		expect(after.entries.some(entry => entry.id === "added-by-failed-factory")).toBe(false);
		expect(runtime.taskRuntimeRegistry.get("suspended")).toBeUndefined();
		expect(runtime.taskRuntimeRegistry.get("active")).toBeDefined();
		expect(runtime.taskRuntimeRegistrations.map(entry => entry.runtime.id)).toEqual(["suspended", "active"]);
	});

	it("keeps an active runtime and its live handle when a same-id factory fails", async () => {
		const activeAgent: AgentDefinition = { ...EXTERNAL_AGENT, runtime: "active-runtime" };
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [activeAgent],
			projectAgentsDir: null,
		});
		const extension = new ExtensionRuntime();
		const started = Promise.withResolvers<{ agentId: string; signal: AbortSignal }>();
		const release = Promise.withResolvers<void>();
		const activeRuntime = fakeRuntime({
			id: "active-runtime",
			onSpawn: request => started.resolve({ agentId: request.agentId, signal: request.signal }),
			onRun: async () => {
				await release.promise;
				return { outcome: "completed", output: "done" };
			},
			onDeliver: async () => ({ outcome: "injected" }),
		});
		await loadExtensionFromFactory(
			pi => pi.registerTaskRuntime(activeRuntime),
			"/tmp",
			new EventBus(),
			extension,
			"ext-active",
		);
		const before = extension.taskRuntimeRegistry.binding("active-runtime");
		if (!before) throw new Error("active runtime must register");
		const sess = Object.assign(session({}, [activeAgent]), {
			getSessionId: () => "session-active",
			getAgentId: () => "Main",
			taskRuntimeRegistry: extension.taskRuntimeRegistry,
		});
		const running = runStructuredSubagent({
			session: sess,
			invocationKind: "task",
			assignment: "stay active",
			agent: "remote",
			keepAlive: false,
		});
		const run = await started.promise;
		let replacementDisposals = 0;
		const replacement = {
			...fakeRuntime({ id: "active-runtime" }),
			dispose: async () => {
				replacementDisposals += 1;
			},
		};
		try {
			await expect(
				loadExtensionFromFactory(
					pi => {
						pi.registerTaskRuntime(replacement);
						throw new Error("late replacement failed");
					},
					"/tmp",
					new EventBus(),
					extension,
					"ext-active",
				),
			).rejects.toThrow(/late replacement failed/);
			expect(run.signal.aborted).toBe(false);
			expect(replacementDisposals).toBe(1);
			const after = extension.taskRuntimeRegistry.binding("active-runtime");
			expect(after).toMatchObject({
				runtime: activeRuntime,
				generation: before.generation,
				signal: before.signal,
			});
			const live = getLiveExternalAgent(run.agentId);
			if (!live) throw new Error("live handle must exist");
			await expect(live.deliver({ from: "Main", body: "still there" }, "steer")).resolves.toEqual({
				outcome: "injected",
			});
			release.resolve();
			await running;
		} finally {
			release.resolve();
			await running;
		}
	});

	it("aborts a replaced runtime exactly once when the factory commits", async () => {
		const extension = new ExtensionRuntime();
		await loadExtensionFromFactory(
			pi => pi.registerTaskRuntime(fakeRuntime({ id: "replace-me" })),
			"/tmp",
			new EventBus(),
			extension,
			"ext-replace",
		);
		const before = extension.taskRuntimeRegistry.binding("replace-me");
		if (!before) throw new Error("runtime must register");
		let aborts = 0;
		before.signal.addEventListener("abort", () => {
			aborts += 1;
		});
		const replacement = fakeRuntime({ id: "replace-me" });
		await loadExtensionFromFactory(
			pi => pi.registerTaskRuntime(replacement),
			"/tmp",
			new EventBus(),
			extension,
			"ext-replace",
		);
		expect(aborts).toBe(1);
		expect(before.signal.aborted).toBe(true);
		const after = extension.taskRuntimeRegistry.binding("replace-me");
		expect(after?.runtime).toBe(replacement);
		expect(after?.generation).toBeGreaterThan(before.generation);
		expect(after?.signal.aborted).toBe(false);
		if (!after) throw new Error("replacement must stay registered");
		let replacementAborts = 0;
		after.signal.addEventListener("abort", () => {
			replacementAborts += 1;
		});
		extension.syncTaskRuntimes(new Set(["ext-replace"]));
		expect(replacementAborts).toBe(0);
		expect(after.signal.aborted).toBe(false);
		expect(extension.taskRuntimeRegistry.binding("replace-me")?.runtime).toBe(replacement);
		expect(aborts).toBe(1);
	});

	it("keeps a runtime and its live handle when a factory unregisters it and fails", async () => {
		const activeAgent: AgentDefinition = { ...EXTERNAL_AGENT, runtime: "active-unregister" };
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [activeAgent],
			projectAgentsDir: null,
		});
		const extension = new ExtensionRuntime();
		const started = Promise.withResolvers<{ agentId: string; signal: AbortSignal }>();
		const release = Promise.withResolvers<void>();
		const activeRuntime = fakeRuntime({
			id: "active-unregister",
			onSpawn: request => started.resolve({ agentId: request.agentId, signal: request.signal }),
			onRun: async () => {
				await release.promise;
				return { outcome: "completed", output: "done" };
			},
			onDeliver: async () => ({ outcome: "injected" }),
		});
		await loadExtensionFromFactory(
			pi => pi.registerTaskRuntime(activeRuntime),
			"/tmp",
			new EventBus(),
			extension,
			"ext-unregister",
		);
		const before = extension.taskRuntimeRegistry.binding("active-unregister");
		if (!before) throw new Error("runtime must register");
		const sess = Object.assign(session({}, [activeAgent]), {
			getSessionId: () => "session-unregister",
			getAgentId: () => "Main",
			taskRuntimeRegistry: extension.taskRuntimeRegistry,
		});
		const running = runStructuredSubagent({
			session: sess,
			invocationKind: "task",
			assignment: "stay active",
			agent: "remote",
			keepAlive: false,
		});
		const run = await started.promise;
		try {
			await expect(
				loadExtensionFromFactory(
					pi => {
						pi.unregisterTaskRuntime("active-unregister");
						throw new Error("late unregister failed");
					},
					"/tmp",
					new EventBus(),
					extension,
					"ext-unregister",
				),
			).rejects.toThrow(/late unregister failed/);
			expect(run.signal.aborted).toBe(false);
			expect(extension.taskRuntimeRegistry.binding("active-unregister")).toMatchObject({
				runtime: activeRuntime,
				generation: before.generation,
				signal: before.signal,
			});
			const live = getLiveExternalAgent(run.agentId);
			if (!live) throw new Error("live handle must exist");
			await expect(live.deliver({ from: "Main", body: "still there" }, "steer")).resolves.toEqual({
				outcome: "injected",
			});
			release.resolve();
			await running;
		} finally {
			release.resolve();
			await running;
		}
	});

	it("aborts and disposes an unregistered runtime once when the factory commits", async () => {
		const extension = new ExtensionRuntime();
		let disposals = 0;
		const target = {
			...fakeRuntime({ id: "remove-me" }),
			dispose: async () => {
				disposals += 1;
			},
		};
		await loadExtensionFromFactory(
			pi => pi.registerTaskRuntime(target),
			"/tmp",
			new EventBus(),
			extension,
			"ext-remove",
		);
		const before = extension.taskRuntimeRegistry.binding("remove-me");
		if (!before) throw new Error("runtime must register");
		let aborts = 0;
		before.signal.addEventListener("abort", () => {
			aborts += 1;
		});
		await loadExtensionFromFactory(
			pi => pi.unregisterTaskRuntime("remove-me"),
			"/tmp",
			new EventBus(),
			extension,
			"ext-remove",
		);
		expect(aborts).toBe(1);
		expect(before.signal.aborted).toBe(true);
		expect(disposals).toBe(1);
		expect(extension.taskRuntimeRegistry.get("remove-me")).toBeUndefined();
		extension.disposeTaskRuntimes();
		expect(disposals).toBe(1);
	});

	it("disposes an unloaded session runtime once and not again at teardown", async () => {
		const runtime = new ExtensionRuntime();
		let disposeCalls = 0;
		let api: ExtensionAPI | undefined;
		const unloaded = {
			...fakeRuntime({ id: "unload-once" }),
			dispose: async () => {
				disposeCalls += 1;
			},
		};
		await loadExtensionFromFactory(
			pi => {
				api = pi;
				pi.registerTaskRuntime(unloaded);
			},
			"/tmp",
			new EventBus(),
			runtime,
			"extension-unload-once",
		);
		api?.unregisterTaskRuntime("unload-once");
		expect(runtime.taskRuntimeRegistry.get("unload-once")).toBeUndefined();
		expect(disposeCalls).toBe(1);
		runtime.disposeTaskRuntimes();
		expect(disposeCalls).toBe(1);
	});

	it("leaves a caller-owned runtime untouched by suspension and teardown", async () => {
		const runtime = new ExtensionRuntime();
		runtime.setTaskRuntimeOwnership("caller");
		let disposeCalls = 0;
		const callerOwned = {
			...fakeRuntime({ id: "caller-owned" }),
			dispose: async () => {
				disposeCalls += 1;
			},
		};
		await loadExtensionFromFactory(
			(pi: ExtensionAPI) => pi.registerTaskRuntime(callerOwned),
			"/tmp",
			new EventBus(),
			runtime,
			"caller-extension",
		);
		runtime.syncTaskRuntimes(new Set());
		expect(runtime.taskRuntimeRegistry.get("caller-owned")).toBeUndefined();
		runtime.disposeTaskRuntimes();
		expect(disposeCalls).toBe(0);
		runtime.syncTaskRuntimes(new Set(["caller-extension"]));
		expect(runtime.taskRuntimeRegistry.get("caller-owned")).toBeDefined();
	});

	it("rejects external runtimes that would pretend to be native", () => {
		const registry = TaskRuntimeRegistry.global();
		expect(() =>
			registry.register(fakeRuntime({ id: "a", caps: capabilities({ promptOwnership: "omp" }) }), "ext"),
		).toThrow(/promptOwnership "remote"/);
		expect(() =>
			registry.register(fakeRuntime({ id: "b", caps: capabilities({ modelSelection: "omp-registry" }) }), "ext"),
		).toThrow(/OMP registry/);
		expect(() =>
			registry.register(fakeRuntime({ id: "c", caps: capabilities({ nativeRevival: true }) }), "ext"),
		).toThrow(/nativeRevival false/);
		expect(() =>
			registry.register(fakeRuntime({ id: "d", caps: capabilities({ speculativeLaunch: true }) }), "ext"),
		).toThrow(/speculativeLaunch false/);
	});
});

describe("task runtime selection", () => {
	it("fails closed on an unknown runtime instead of falling back to omp", () => {
		const registry = TaskRuntimeRegistry.global();
		expect(() =>
			resolveTaskRuntimeSelection(Settings.isolated(), { ...EXTERNAL_AGENT, runtime: "missing" }, registry),
		).toThrow(/Unknown task runtime "missing"/);
	});

	it("resolves a task.runtimes profile and an override without touching the OMP registry", () => {
		TaskRuntimeRegistry.global().register(fakeRuntime({ id: "fake" }), "ext");
		const settings = Settings.isolated({
			"task.runtimes": { agy: { type: "fake", defaultModel: "vendor/model-a" } },
		});
		const selection = resolveTaskRuntimeSelection(settings, { ...EXTERNAL_AGENT, runtime: "agy" });
		expect(selection.runtimeId).toBe("fake");
		expect(selection.external).toBe(true);
		expect(selection.profile?.id).toBe("agy");
		expect(selection.runtimeModel).toBeUndefined();
	});
});

describe("external runtime policy", () => {
	it("accepts a remote selector verbatim and does not resolve an OMP model", async () => {
		TaskRuntimeRegistry.global().register(fakeRuntime({ id: "fake" }), "ext");
		const policy = await resolveEffectiveSubagentPolicy(request({ perCallModel: "vendor/model-a" }));
		expect(policy.external).toBe(true);
		expect(policy.modelOverride).toBeUndefined();
		expect(policy.runtimeId).toBe("fake");
		expect(policy.runtimeModel).toBe("vendor/model-a");
	});

	it("lets a remote runtime accept an opaque model id outside OMP grammar", () => {
		const settings = Settings.isolated({ "task.perCallModel": "on" });
		expect(
			invalidModelSelectorReason("gemini-3-flash", "Task", {
				settings,
				invocationKind: "task",
				opaqueSelector: true,
			}),
		).toBeUndefined();
		expect(
			invalidModelSelectorReason("gemini-3-flash", "Task", {
				settings,
				invocationKind: "task",
				opaqueSelector: false,
			}),
		).toMatch(/invalid `model` value/);
	});

	it("rejects an external runtime hosted on a subagent worker thread", async () => {
		TaskRuntimeRegistry.global().register(fakeRuntime({ id: "fake" }), "ext");
		const main = vi.spyOn(identityModule, "isMainThread").mockReturnValue(false);
		try {
			await expect(resolveEffectiveSubagentPolicy(request())).rejects.toThrow(/worker thread/);
		} finally {
			main.mockReturnValue(true);
		}
		await expect(resolveEffectiveSubagentPolicy(request())).resolves.toMatchObject({ external: true });
	});

	it("fails loud when the runtime declares modelSelection none", async () => {
		TaskRuntimeRegistry.global().register(
			fakeRuntime({ id: "fake", caps: capabilities({ modelSelection: "none" }) }),
			"ext",
		);
		await expect(resolveEffectiveSubagentPolicy(request({ perCallModel: "vendor/model" }))).rejects.toThrow(
			/does not support model selection/,
		);
	});

	it("fails closed for OMP-only features", async () => {
		TaskRuntimeRegistry.global().register(fakeRuntime({ id: "fake" }), "ext");
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: session({}, [{ ...EXTERNAL_AGENT, tools: ["read"] }]) })),
		).rejects.toThrow(/declares OMP tools/);
		await expect(resolveEffectiveSubagentPolicy(request({ outputSchema: { type: "object" } }))).rejects.toThrow(
			/structuredOutput "none"/,
		);
		await expect(
			resolveEffectiveSubagentPolicy(
				request({
					session: session({ "task.isolation.enabled": true }),
					isolation: { requested: true },
				}),
			),
		).rejects.toThrow(/isolated worktrees/);
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: session({ "task.enableEffort": true }), effort: "hi" })),
		).rejects.toThrow(/does not accept OMP `effort`/);
	});

	it("counts a remote caller's absolute depth in the native spawn guard", async () => {
		const nativeSession = () => session({}, [NATIVE_AGENT]);
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: nativeSession(), agent: "worker", taskDepth: 2 })),
		).rejects.toThrow(/depth/);
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: nativeSession(), agent: "worker", taskDepth: 1 })),
		).resolves.toMatchObject({ external: false });
	});

	it("rejects project frontmatter and ignores project overrides/profiles", async () => {
		TaskRuntimeRegistry.global().register(fakeRuntime({ id: "fake" }), "ext");
		await expect(
			resolveEffectiveSubagentPolicy(
				request({
					session: session({}, [{ ...EXTERNAL_AGENT, source: "project" }]),
					agent: "remote",
				}),
			),
		).rejects.toThrow(/Project agent .* cannot declare external runtime/);

		// Real layer provenance: a repository settings file must not route a
		// native agent to an executable external runtime.
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-project-runtime-"));
		try {
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });
			await fs.writeFile(
				path.join(cwd, ".omp", "config.yml"),
				"task:\n  agentRuntimeOverrides:\n    worker: fake\n  runtimes:\n    project-only:\n      type: fake\n",
			);
			const layered = await Settings.loadIsolated({ cwd, agentDir });
			const projectSession = session({}, [NATIVE_AGENT]);
			projectSession.settings = layered;
			const policy = await resolveEffectiveSubagentPolicy(request({ session: projectSession, agent: "worker" }));
			expect(policy.external).toBe(false);
			expect(policy.runtimeId).toBe("omp");

			const profileAgent: AgentDefinition = { ...NATIVE_AGENT, name: "profile-agent", runtime: "project-only" };
			const profileSession = session({}, [profileAgent]);
			profileSession.settings = layered;
			await expect(
				resolveEffectiveSubagentPolicy(request({ session: profileSession, agent: "profile-agent" })),
			).rejects.toThrow(/Unknown task runtime "project-only"/);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}

		const userPolicy = await resolveEffectiveSubagentPolicy(
			request({
				session: session({ "task.agentRuntimeOverrides": { remote: "fake" } }),
				agent: "remote",
			}),
		);
		expect(userPolicy.external).toBe(true);
	});

	it("cancels a stalled external preflight with the parent signal", async () => {
		let spawned = false;
		const runtime = fakeRuntime({
			onSpawn: () => {
				spawned = true;
			},
		});
		runtime.preflight = () => new Promise(() => {});
		TaskRuntimeRegistry.global().register(runtime, "ext");
		const parent = new AbortController();
		const pending = runStructuredSubagent({
			session: session(),
			invocationKind: "task",
			assignment: "stalled preflight",
			agent: "remote",
			signal: parent.signal,
		});
		await Bun.sleep(5);
		parent.abort();
		await expect(pending).rejects.toThrow(/preflight was cancelled/);
		expect(spawned).toBe(false);
	});

	it("cancels a stalled external preflight when its runtime is unloaded", async () => {
		const started = Promise.withResolvers<void>();
		let spawned = false;
		const runtime = fakeRuntime({
			onSpawn: () => {
				spawned = true;
			},
		});
		runtime.preflight = () => {
			started.resolve();
			return new Promise(() => {});
		};
		const registry = TaskRuntimeRegistry.global();
		registry.register(runtime, "ext");
		const pending = runStructuredSubagent({
			session: session(),
			invocationKind: "task",
			assignment: "stalled preflight",
			agent: "remote",
		});
		await started.promise;
		expect(registry.unregister("fake", "ext")).toBe(true);
		await expect(pending).rejects.toThrow(/preflight was cancelled/);
		expect(spawned).toBe(false);
	});

	it("refuses an external runtime at the speculative launch boundary", async () => {
		let spawned = false;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: () => {
					spawned = true;
				},
			}),
			"ext",
		);
		await expect(
			resolveEffectiveSubagentPolicy(request()).then(() =>
				runStructuredSubagent({
					session: session(),
					invocationKind: "task",
					assignment: "speculative external",
					agent: "remote",
					speculative: true,
				}),
			),
		).rejects.toThrow(/cannot be launched speculatively/);
		expect(spawned).toBe(false);
	});

	it("rejects an agent already in the carried ancestry", async () => {
		await expect(
			resolveEffectiveSubagentPolicy(
				request({ session: session({}, [NATIVE_AGENT]), agent: "worker", agentAncestry: ["worker"] }),
			),
		).rejects.toThrow(/agent chain/);
	});
});

describe("external runtime driver", () => {
	it("maps progress, usage, result, and the artifact", async () => {
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onRun: async emit => {
					emit({ type: "thinking", text: "Considering the fix" });
					emit({ type: "tool_start", toolCallId: "t1", title: "read", input: "src/a.ts" });
					emit({ type: "tool_end", toolCallId: "t1", title: "read", status: "completed", output: "ok" });
					emit({ type: "text", text: "Final answer." });
					emit({ type: "usage", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, costUsd: 0.02 } });
					return { outcome: "completed", output: "Final answer.", resolvedModel: "vendor/model" };
				},
			}),
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-test-"));
		const progress: AgentProgress[] = [];
		const result = await runExternalSubagent({
			request: request({ onProgress: (update: AgentProgress) => progress.push(update) }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(result.output).toBe("Final answer.");
		expect(result.exitCode).toBe(0);
		expect(result.resolvedModel).toBe("vendor/model");
		expect(result.usage?.output).toBe(4);
		expect(result.outputPath).toBe(path.join(artifactsDir, "Remote.md"));
		expect(await Bun.file(result.outputPath!).text()).toBe("Final answer.");
		expect(progress.some(update => update.currentTool === "read")).toBe(true);
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("drains parked same-session mail into a retained external handle", async () => {
		const delivered = Promise.withResolvers<string>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onDeliver: async (message, mode) => {
					delivered.resolve(`${mode}:${message.body}`);
					return { outcome: "injected" };
				},
			}),
			"ext",
		);
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			sessionKey: "session-test",
			session: null,
		});
		IrcBus.global().park({ from: "Parent", to: "Remote", body: "parked follow-up" });
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-park-"));
		await runExternalSubagent({
			request: request(),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(await delivered.promise).toBe("followUp:parked follow-up");
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("lets a follow-up publication win over the initial artifact", async () => {
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onDeliver: async (_message, _mode, request) => {
					const dir = request.host.artifactsDir;
					if (!dir) throw new Error("external host must expose its artifacts dir");
					await Bun.write(path.join(dir, `${request.agentId}.md`), "follow-up answer");
					return { outcome: "injected" };
				},
			}),
			"ext",
		);
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			sessionKey: "session-test",
			session: null,
		});
		IrcBus.global().park({ from: "Parent", to: "Remote", body: "queued follow-up" });
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-artifact-order-"));
		try {
			const result = await runExternalSubagent({
				request: request(),
				policy,
				id: "Remote",
				artifactsDir,
				maxRuntimeMs: 0,
				agentControl: {
					grant: () => ({
						version: 1,
						operations: [],
						scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
					}),
					list: async () => [],
					task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
					send: async () => ({ outcome: "rejected" as const }),
					wait: async () => ({ timedOut: true }),
					cancel: async () => ({ status: "not_found", message: "" }),
					status: async () => undefined,
				},
			});
			expect(result.exitCode).toBe(0);
			expect(await Bun.file(path.join(artifactsDir, "Remote.md")).text()).toBe("follow-up answer");
		} finally {
			await fs.rm(artifactsDir, { recursive: true, force: true });
		}
	});

	it("settles when the parent aborts during parked delivery", async () => {
		const started = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onDeliver: async () => {
					started.resolve();
					return new Promise(() => {});
				},
			}),
			"ext",
		);
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			sessionKey: "session-test",
			session: null,
		});
		IrcBus.global().park({ from: "Parent", to: "Remote", body: "stuck follow-up" });
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-drain-abort-"));
		const parent = new AbortController();
		try {
			const running = runExternalSubagent({
				request: request({ signal: parent.signal }),
				policy,
				id: "Remote",
				artifactsDir,
				maxRuntimeMs: 0,
				agentControl: {
					grant: () => ({
						version: 1,
						operations: [],
						scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
					}),
					list: async () => [],
					task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
					send: async () => ({ outcome: "rejected" as const }),
					wait: async () => ({ timedOut: true }),
					cancel: async () => ({ status: "not_found", message: "" }),
					status: async () => undefined,
				},
			});
			await started.promise;
			parent.abort();
			const settled = await Promise.race([running.then(() => true), Bun.sleep(50).then(() => false)]);
			expect(settled).toBe(true);
		} finally {
			await fs.rm(artifactsDir, { recursive: true, force: true });
		}
	});

	it("renders the external prompt from the template", async () => {
		let seen: string | undefined;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: request => {
					seen = request.prompt;
				},
			}),
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request({ context: "Shared context." }));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-prompt-"));
		await runExternalSubagent({
			request: request({ context: "Shared context." }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(seen).toBe("Context:\nShared context.\n\nTask:\nDo the external work.");
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("cancels a running turn and disposes the handle", async () => {
		const cancelled = Promise.withResolvers<void>();
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onCancel: () => cancelled.resolve(),
				onDispose: () => disposed.resolve(),
				onRun: async (_emit, signal) =>
					new Promise<TaskRuntimeTurnResult>(resolve => {
						if (signal.aborted) return resolve({ outcome: "cancelled", output: "" });
						signal.addEventListener("abort", () => resolve({ outcome: "cancelled", output: "" }), {
							once: true,
						});
					}),
			}),
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-cancel-"));
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 10);
		const result = await runExternalSubagent({
			request: request({ signal: controller.signal }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		await cancelled.promise;
		await disposed.promise;
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("settles a stalled startup at the deadline and disposes the late handle", async () => {
		const spawned = Promise.withResolvers<void>();
		const retired = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			{
				id: "fake",
				label: "Fake fake",
				kind: "external",
				capabilities: capabilities(),
				async spawn() {
					// Integration timing: a real late spawn is what maxRuntimeMs must cut through.
					await Bun.sleep(30);
					spawned.resolve();
					return {
						runtimeId: "fake",
						capabilities: capabilities(),
						status: "running",
						isRunning: true,
						async runTurn() {
							return { outcome: "completed", output: "late" };
						},
						async cancel() {},
						async dispose() {
							retired.resolve();
						},
					};
				},
			},
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-late-spawn-"));
		const result = await runExternalSubagent({
			request: request(),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 5,
			cancelGraceMs: 5,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		await spawned.promise;
		// The handle that arrived after the deadline must be cancelled and disposed.
		await retired.promise;
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("settles a turn that ignores cancellation and closes the control plane with it", async () => {
		const cancelled = Promise.withResolvers<void>();
		const disposed = Promise.withResolvers<void>();
		const lifetime = new AbortController();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onRun: async () => new Promise<TaskRuntimeTurnResult>(() => {}),
				onCancel: () => cancelled.resolve(),
				onDispose: () => disposed.resolve(),
			}),
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const control = createExternalAgentControl({
			session: session(),
			selfId: "Remote",
			parentAgentId: "Main",
			selfDepth: 1,
			runtimeId: "fake",
			signal: lifetime.signal,
			spawnNativeAgent: async spawn => ({ id: "Child", agent: spawn.agent }),
		});
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-stalled-turn-"));
		const result = await runExternalSubagent({
			request: request(),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 5,
			cancelGraceMs: 5,
			agentControl: control,
			lifetime,
		});
		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		await cancelled.promise;
		await disposed.promise;
		await expect(control.list()).rejects.toThrow(/no longer live/);
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("suspends the idle TTL during a follow-up and re-arms it on idle", async () => {
		let handleStatus: TaskRuntimeHandleStatus = "running";
		let host: TaskRuntimeSpawnRequest["host"] | undefined;
		let deliveryMode: string | undefined;
		let disposedFlag = false;
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				status: () => handleStatus,
				onSpawn: request => {
					host = request.host;
				},
				onDeliver: async (_message, mode) => {
					deliveryMode = mode;
					return { outcome: "queued" };
				},
				onDispose: () => {
					disposedFlag = true;
					disposed.resolve();
				},
			}),
			"ext",
		);
		const sess = session({ "task.agentIdleTtlMs": 40 });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: sess }));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-idle-ttl-"));
		await runExternalSubagent({
			request: request({ session: sess }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		const receipt = await IrcBus.global().send({
			from: "Parent",
			to: "Remote",
			body: "follow up",
			callerSessionKey: "session-test",
		});
		expect(receipt.outcome).toBe("injected");
		// The reconciled handle is already running its queued follow-up, so the
		// bus delivers this message as an aside, not a fresh follow-up turn.
		expect(deliveryMode).toBe("aside");
		// Real-timer check: the TTL must not fire while the follow-up is busy.
		await Bun.sleep(80);
		expect(disposedFlag).toBe(false);
		handleStatus = "idle";
		host?.emit({ type: "status", status: "idle" });
		await disposed.promise;
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("retires a failed follow-up handle instead of waiting for the idle TTL", async () => {
		let handleStatus: TaskRuntimeHandleStatus = "running";
		let host: TaskRuntimeSpawnRequest["host"] | undefined;
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				status: () => handleStatus,
				onSpawn: request => {
					host = request.host;
				},
				onDeliver: async () => ({ outcome: "queued" }),
				onDispose: () => disposed.resolve(),
			}),
			"ext",
		);
		const sess = session({ "task.agentIdleTtlMs": 60_000 });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: sess }));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-failed-handle-"));
		await runExternalSubagent({
			request: request({ session: sess }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		await IrcBus.global().send({
			from: "Parent",
			to: "Remote",
			body: "follow up",
			callerSessionKey: "session-test",
		});
		handleStatus = "failed";
		host?.emit({ type: "status", status: "running" });
		await disposed.promise;
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("detaches and disposes despite a cancel that never settles", async () => {
		const disposed = Promise.withResolvers<void>();
		let disposedSettled = false;
		TaskRuntimeRegistry.global().register(
			{
				id: "fake",
				label: "Fake fake",
				kind: "external",
				capabilities: capabilities(),
				async spawn() {
					return {
						runtimeId: "fake",
						capabilities: capabilities(),
						status: "running",
						isRunning: true,
						async runTurn() {
							return { outcome: "completed" as const, output: "done" };
						},
						async cancel() {
							return new Promise<void>(() => {});
						},
						async dispose() {
							disposedSettled = true;
							disposed.resolve();
						},
					};
				},
			},
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-hung-cancel-"));
		const result = await runExternalSubagent({
			request: request({ keepAlive: false }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			cleanupTimeoutMs: 20,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(result.exitCode).toBe(0);
		// Host-owned state is detached before cleanup, so a hung cancel cannot
		// block the result or leave a stale registration.
		expect(AgentRegistry.global().get("Remote")).toBeUndefined();
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		expect(disposedSettled).toBe(false);
		await disposed.promise;
		expect(disposedSettled).toBe(true);
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("settles an in-flight turn when the runtime registration is suspended", async () => {
		const started = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: () => started.resolve(),
				onRun: async (_emit, signal) => {
					await new Promise<void>(resolve => {
						if (signal.aborted) resolve();
						else signal.addEventListener("abort", () => resolve(), { once: true });
					});
					return { outcome: "cancelled", output: "", error: "suspended by test" };
				},
			}),
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-suspend-"));
		const running = runExternalSubagent({
			request: request({ keepAlive: false }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			cancelGraceMs: 5,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		await started.promise;
		TaskRuntimeRegistry.global().setActiveForOwners(() => false);
		const settled = await running;
		expect(settled.aborted).toBe(true);
		expect(settled.exitCode).toBe(1);
		expect(settled.abortReason).toMatch(/suspended|unloaded/);
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("does not reap a follow-up that is already running when the initial turn settles", async () => {
		let handleStatus: TaskRuntimeHandleStatus = "running";
		let host: TaskRuntimeSpawnRequest["host"] | undefined;
		let disposedFlag = false;
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				status: () => handleStatus,
				onSpawn: request => {
					host = request.host;
				},
				onDispose: () => {
					disposedFlag = true;
					disposed.resolve();
				},
			}),
			"ext",
		);
		const sess = session({ "task.agentIdleTtlMs": 20 });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: sess }));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-queued-followup-"));
		await runExternalSubagent({
			request: request({ session: sess }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		// Real timer: the TTL must stay suspended while the adaptor's queued
		// follow-up is running with no idle edge.
		await Bun.sleep(60);
		expect(disposedFlag).toBe(false);
		handleStatus = "idle";
		host?.emit({ type: "status", status: "idle" });
		await disposed.promise;
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("retires a handle that already failed when the initial turn settles", async () => {
		const disposed = Promise.withResolvers<void>();
		let disposedFlag = false;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				status: () => "failed",
				onDispose: () => {
					disposedFlag = true;
					disposed.resolve();
				},
			}),
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-failed-settle-"));
		await runExternalSubagent({
			request: request(),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		await disposed.promise;
		expect(disposedFlag).toBe(true);
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("disposes a kept-alive handle when the parent aborts", async () => {
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onDispose: () => disposed.resolve(),
			}),
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-parent-abort-"));
		const parent = new AbortController();
		await runExternalSubagent({
			request: request({ signal: parent.signal }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(getLiveExternalAgent("Remote")).toBeDefined();
		parent.abort();
		await disposed.promise;
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it.each([
		["a busy handle", "running", 30],
		["an idle handle with the TTL disabled", "idle", 0],
	] as const)(
		"preserves a completed result without retaining a handle after parent abort (%s)",
		async (_label, status, idleTtlMs) => {
			const runStarted = Promise.withResolvers<void>();
			const disposed = Promise.withResolvers<void>();
			TaskRuntimeRegistry.global().register(
				fakeRuntime({
					status: () => status,
					onRun: async (_emit, signal) => {
						runStarted.resolve();
						return new Promise<TaskRuntimeTurnResult>(resolve => {
							if (signal.aborted) return resolve({ outcome: "completed", output: "finished" });
							signal.addEventListener("abort", () => resolve({ outcome: "completed", output: "finished" }), {
								once: true,
							});
						});
					},
					onDispose: () => disposed.resolve(),
				}),
				"ext",
			);
			const sess = session({ "task.agentIdleTtlMs": idleTtlMs });
			const policy = await resolveEffectiveSubagentPolicy(request({ session: sess }));
			const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-aborted-complete-"));
			const parent = new AbortController();
			const running = runExternalSubagent({
				request: request({ session: sess, signal: parent.signal }),
				policy,
				id: "Remote",
				artifactsDir,
				maxRuntimeMs: 0,
				cancelGraceMs: 50,
				agentControl: {
					grant: () => ({
						version: 1,
						operations: [],
						scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
					}),
					list: async () => [],
					task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
					send: async () => ({ outcome: "rejected" as const }),
					wait: async () => ({ timedOut: true }),
					cancel: async () => ({ status: "not_found", message: "" }),
					status: async () => undefined,
				},
			});
			await runStarted.promise;
			parent.abort();
			const result = await running;
			expect(result.exitCode).toBe(0);
			expect(result.aborted).toBe(false);
			expect(getLiveExternalAgent("Remote")).toBeUndefined();
			await disposed.promise;
			await fs.rm(artifactsDir, { recursive: true, force: true });
		},
	);

	it("keeps a newer idle edge when a delivery receipt resolves afterwards", async () => {
		let host: TaskRuntimeSpawnRequest["host"] | undefined;
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				status: () => "idle",
				onSpawn: request => {
					host = request.host;
				},
				onDeliver: async () => {
					host?.emit({ type: "status", status: "idle" });
					await Promise.resolve();
					return { outcome: "queued" };
				},
				onDispose: () => disposed.resolve(),
			}),
			"ext",
		);
		const sess = session({ "task.agentIdleTtlMs": 30 });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: sess }));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-idle-receipt-"));
		await runExternalSubagent({
			request: request({ session: sess }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		const receipt = await IrcBus.global().send({
			from: "Parent",
			to: "Remote",
			body: "queued follow-up",
			callerSessionKey: "session-test",
		});
		expect(receipt.outcome).toBe("injected");
		// The idle edge raised during the hand-off re-armed the reaper; the
		// later receipt must not clear it, so the TTL still retires the handle.
		await disposed.promise;
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("survives synchronous cancel and dispose throws", async () => {
		const cancelled = Promise.withResolvers<void>();
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			{
				id: "fake",
				label: "Fake fake",
				kind: "external",
				capabilities: capabilities(),
				async spawn() {
					return {
						runtimeId: "fake",
						capabilities: capabilities(),
						status: "running",
						isRunning: true,
						async runTurn() {
							return { outcome: "completed" as const, output: "done" };
						},
						cancel() {
							cancelled.resolve();
							throw new Error("sync cancel");
						},
						dispose() {
							disposed.resolve();
							throw new Error("sync dispose");
						},
					};
				},
			},
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-sync-throw-"));
		const result = await runExternalSubagent({
			request: request({ keepAlive: false }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(result.exitCode).toBe(0);
		await cancelled.promise;
		await disposed.promise;
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		expect(AgentRegistry.global().get("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("disposes an idle kept-alive handle when the runtime requests cancel", async () => {
		let host: TaskRuntimeSpawnRequest["host"] | undefined;
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: request => {
					host = request.host;
				},
				onDispose: () => disposed.resolve(),
			}),
			"ext",
		);
		const sess = session({ "task.agentIdleTtlMs": 0 });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: sess }));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-request-cancel-idle-"));
		await runExternalSubagent({
			request: request({ session: sess }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(getLiveExternalAgent("Remote")).toBeDefined();
		host?.requestCancel("done");
		await disposed.promise;
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		expect(AgentRegistry.global().get("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("disposes a busy handle whose cancel never settles when it requests cancel", async () => {
		let host: TaskRuntimeSpawnRequest["host"] | undefined;
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				status: () => "running",
				onSpawn: request => {
					host = request.host;
				},
				onCancel: () => new Promise<void>(() => {}),
				onDispose: () => disposed.resolve(),
			}),
			"ext",
		);
		const sess = session({ "task.agentIdleTtlMs": 0 });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: sess }));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-request-cancel-busy-"));
		await runExternalSubagent({
			request: request({ session: sess }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			cleanupTimeoutMs: 20,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		expect(getLiveExternalAgent("Remote")).toBeDefined();
		host?.requestCancel("stop");
		// Detached immediately even though the runtime's cancel never settles.
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		expect(AgentRegistry.global().get("Remote")).toBeUndefined();
		await disposed.promise;
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("keeps the initial-turn cancel grace when the runtime requests cancel", async () => {
		const runStarted = Promise.withResolvers<void>();
		let host: TaskRuntimeSpawnRequest["host"] | undefined;
		let disposedSettled = false;
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: request => {
					host = request.host;
				},
				onRun: async () => {
					runStarted.resolve();
					return new Promise<TaskRuntimeTurnResult>(() => {});
				},
				onCancel: () => {
					disposedSettled = true;
				},
				onDispose: () => disposed.resolve(),
			}),
			"ext",
		);
		const policy = await resolveEffectiveSubagentPolicy(request());
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-request-cancel-initial-"));
		const running = runExternalSubagent({
			request: request({ keepAlive: false }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			cancelGraceMs: 20,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		await runStarted.promise;
		host?.requestCancel("stop");
		await Promise.resolve();
		// The initial turn owns settlement: nothing may be disposed before grace.
		expect(disposedSettled).toBe(false);
		const result = await running;
		expect(result.aborted).toBe(true);
		await disposed.promise;
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("does not reap a handle that started work without emitting running before the TTL expires", async () => {
		let handleStatus: TaskRuntimeHandleStatus = "idle";
		let host: TaskRuntimeSpawnRequest["host"] | undefined;
		let disposedFlag = false;
		const disposed = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				status: () => handleStatus,
				onSpawn: request => {
					host = request.host;
				},
				onDispose: () => {
					disposedFlag = true;
					disposed.resolve();
				},
			}),
			"ext",
		);
		const sess = session({ "task.agentIdleTtlMs": 20 });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: sess }));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-ttl-recheck-"));
		await runExternalSubagent({
			request: request({ session: sess }),
			policy,
			id: "Remote",
			artifactsDir,
			maxRuntimeMs: 0,
			agentControl: {
				grant: () => ({
					version: 1,
					operations: [],
					scope: { rootAgentId: "Main", visibility: "task-tree", maxDepth: 4 },
				}),
				list: async () => [],
				task: async () => ({ id: "x", agent: "task", status: "spawned" as const }),
				send: async () => ({ outcome: "rejected" as const }),
				wait: async () => ({ timedOut: true }),
				cancel: async () => ({ status: "not_found", message: "" }),
				status: async () => undefined,
			},
		});
		// The runtime starts work during a slow hand-off without a running edge.
		handleStatus = "running";
		await Bun.sleep(40);
		expect(disposedFlag).toBe(false);
		expect(getLiveExternalAgent("Remote")).toBeDefined();
		handleStatus = "idle";
		host?.emit({ type: "status", status: "idle" });
		await disposed.promise;
		expect(getLiveExternalAgent("Remote")).toBeUndefined();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});
});

describe("remote native dispatch", () => {
	it("carries the caller's parentage and absolute depth into the native child", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [NATIVE_AGENT, EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		const dispatched = Promise.withResolvers<executorModule.ExecutorOptions>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.resolve(options);
			// The real executor admits the child after registering its ref.
			options.onAgentRegistered?.();
			return {
				index: 0,
				id: "Child",
				agent: "worker",
				agentSource: "user",
				task: "child work",
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 0,
			};
		});
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onRun: async (_emit, _signal, spawnRequest) => {
					const child = await spawnRequest.host.agents.task({ agent: "worker", task: "child work" });
					return { outcome: "completed", output: child.id };
				},
			}),
			"ext",
		);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-nested-"));
		const sess = Object.assign(session({}, [NATIVE_AGENT, EXTERNAL_AGENT]), {
			getSessionFile: () => path.join(root, "session.jsonl"),
		});
		try {
			const settled = await runStructuredSubagent({
				session: sess,
				invocationKind: "task",
				assignment: "Do remote work.",
				agent: "remote",
				keepAlive: false,
			});
			expect(settled.result.exitCode).toBe(0);
			expect(settled.result.output.length).toBeGreaterThan(0);
			const options = await dispatched.promise;
			expect(options.parentAgentId).toBe(settled.result.id);
			expect(options.taskDepth).toBe(1);
			expect(options.externalOrigin).toBe(true);
			expect(options.agentAncestry).toContain("remote");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("holds spawned until the executor registers the native child", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [NATIVE_AGENT, EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		const dispatched = Promise.withResolvers<executorModule.ExecutorOptions>();
		let registered: (() => void) | undefined;
		const executorResult = Promise.withResolvers<Awaited<ReturnType<typeof runStructuredSubagent>>["result"]>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(options => {
			dispatched.resolve(options);
			registered = options.onAgentRegistered;
			return executorResult.promise;
		});
		let childResolved = false;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onRun: async (_emit, _signal, spawnRequest) => {
					await spawnRequest.host.agents.task({ agent: "worker", task: "child work" }).then(() => {
						childResolved = true;
					});
					return { outcome: "completed", output: "done" };
				},
			}),
			"ext",
		);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-admission-"));
		const sess = Object.assign(session({}, [NATIVE_AGENT, EXTERNAL_AGENT]), {
			getSessionFile: () => path.join(root, "session.jsonl"),
		});
		try {
			const running = runStructuredSubagent({
				session: sess,
				invocationKind: "task",
				assignment: "Do remote work.",
				agent: "remote",
				keepAlive: false,
			});
			await dispatched.promise;
			await Bun.sleep(10);
			expect(childResolved).toBe(false);
			expect(registered).toBeDefined();
			registered?.();
			await Bun.sleep(10);
			expect(childResolved).toBe(true);
			executorResult.resolve({
				index: 0,
				id: "Child",
				agent: "worker",
				agentSource: "user",
				task: "child work",
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 0,
			});
			const settled = await running;
			expect(settled.result.exitCode).toBe(0);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("reports spawned only after the native child passes admission", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [NATIVE_AGENT, EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async () => {
			throw new Error("a rejected child must never dispatch");
		});
		let rejection: unknown;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onRun: async (_emit, _signal, spawnRequest) => {
					try {
						await spawnRequest.host.agents.task({ agent: "worker", task: "child work" });
					} catch (error) {
						rejection = error;
					}
					return { outcome: "completed", output: "done" };
				},
			}),
			"ext",
		);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-denied-"));
		const sess = Object.assign(session({ "task.maxRecursionDepth": 1 }, [NATIVE_AGENT, EXTERNAL_AGENT]), {
			getSessionFile: () => path.join(root, "session.jsonl"),
		});
		try {
			const settled = await runStructuredSubagent({
				session: sess,
				invocationKind: "task",
				assignment: "Do remote work.",
				agent: "remote",
				keepAlive: false,
			});
			expect(settled.result.exitCode).toBe(0);
			expect(rejection).toBeInstanceOf(Error);
			if (!(rejection instanceof Error)) throw new Error("a blocked child must reject task()");
			expect(rejection.message).toMatch(/depth/);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ label: "failed", aborted: false, error: "child failed before admission" },
		{ label: "cancelled", aborted: true, error: undefined },
	])("rejects a $label native child that never reached admission", async ({ label, aborted, error }) => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [NATIVE_AGENT, EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		const dispatched = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async () => {
			dispatched.resolve();
			return {
				index: 0,
				id: "Child",
				agent: "worker",
				agentSource: "user",
				task: "child work",
				exitCode: 1,
				output: "",
				stderr: error ?? "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 0,
				aborted,
				...(error ? { error } : {}),
			} as Awaited<ReturnType<typeof executorModule.runSubprocess>>;
		});
		let rejection: unknown;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onRun: async (_emit, _signal, spawnRequest) => {
					try {
						await spawnRequest.host.agents.task({ agent: "worker", task: "child work" });
					} catch (spawnError) {
						rejection = spawnError;
					}
					return { outcome: "completed", output: "done" };
				},
			}),
			"ext",
		);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), `omp-runtime-${label}-`));
		const sess = Object.assign(session({}, [NATIVE_AGENT, EXTERNAL_AGENT]), {
			getSessionFile: () => path.join(root, "session.jsonl"),
		});
		try {
			const settled = await runStructuredSubagent({
				session: sess,
				invocationKind: "task",
				assignment: "Do remote work.",
				agent: "remote",
				keepAlive: false,
			});
			expect(settled.result.exitCode).toBe(0);
			await dispatched.promise;
			expect(rejection).toBeInstanceOf(Error);
			if (!(rejection instanceof Error)) throw new Error("child admission must reject");
			expect(rejection.message).toMatch(/without being admitted/);
			expect(rejection.message).not.toContain("spawned");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("refuses external runtimes below an external origin at policy resolution", async () => {
		TaskRuntimeRegistry.global().register(fakeRuntime({ id: "fake" }), "ext");
		await expect(
			resolveEffectiveSubagentPolicy(
				request({ session: session({}, [EXTERNAL_AGENT]), agent: "remote", externalOrigin: true }),
			),
		).rejects.toThrow(/below an external runtime/);
		await expect(
			resolveEffectiveSubagentPolicy(
				request({
					session: Object.assign(session({}, [EXTERNAL_AGENT]), { externalOrigin: true }),
					agent: "remote",
				}),
			),
		).rejects.toThrow(/below an external runtime/);
	});

	it("closes the check/use gap when runtime selection changes before dispatch", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [NATIVE_AGENT, EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		let dispatchedCalled = false;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async () => {
			dispatchedCalled = true;
			throw new Error("an external child must never dispatch");
		});
		const realSelection = selectionModule.resolveTaskRuntimeSelection;
		let workerChecks = 0;
		vi.spyOn(selectionModule, "resolveTaskRuntimeSelection").mockImplementation((settings, agent, registry) => {
			if (agent.name === "worker" && ++workerChecks === 1) {
				// The gateway check sees a native agent; the child's own policy
				// resolution (below) reloads settings and sees the external override.
				const native = TaskRuntimeRegistry.global().require("omp");
				const binding = TaskRuntimeRegistry.global().binding(native.id);
				if (!binding) throw new Error("the native runtime must stay registered");
				return {
					runtime: native,
					runtimeId: native.id,
					external: false,
					capabilities: native.capabilities,
					runtimeGeneration: binding.generation,
					runtimeSignal: binding.signal,
				};
			}
			return realSelection(settings, agent, registry);
		});
		let rejection: unknown;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onRun: async (_emit, _signal, spawnRequest) => {
					try {
						await spawnRequest.host.agents.task({ agent: "worker", task: "child work" });
					} catch (error) {
						rejection = error;
					}
					return { outcome: "completed", output: "done" };
				},
			}),
			"ext",
		);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-origin-race-"));
		const sess = Object.assign(
			session({ "task.agentRuntimeOverrides": { worker: "fake" } }, [NATIVE_AGENT, EXTERNAL_AGENT]),
			{ getSessionFile: () => path.join(root, "session.jsonl") },
		);
		try {
			const settled = await runStructuredSubagent({
				session: sess,
				invocationKind: "task",
				assignment: "Do remote work.",
				agent: "remote",
				keepAlive: false,
			});
			expect(settled.result.exitCode).toBe(0);
			expect(rejection).toBeInstanceOf(Error);
			if (!(rejection instanceof Error)) throw new Error("the changed external selection must reject task()");
			expect(rejection.message).toMatch(/below an external runtime/);
			expect(dispatchedCalled).toBe(false);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("rejects admission when cancellation crosses a pending spawn hook", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [NATIVE_AGENT, EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		let dispatchedCalled = false;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async () => {
			dispatchedCalled = true;
			throw new Error("a cancelled child must never dispatch");
		});
		const hookStarted = Promise.withResolvers<void>();
		let admissionError: unknown;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onRun: async (_emit, _signal, spawnRequest) => {
					try {
						await spawnRequest.host.agents.task({ agent: "worker", task: "child work" });
					} catch (error) {
						admissionError = error;
					}
					return { outcome: "completed", output: "done" };
				},
			}),
			"ext",
		);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-admission-cancel-"));
		const sess = Object.assign(session({}, [NATIVE_AGENT, EXTERNAL_AGENT]), {
			getSessionFile: () => path.join(root, "session.jsonl"),
			emitBeforeSubagentSpawn: (event: { agent: string }, signal?: AbortSignal) => {
				// Only the nested native child blocks; the top-level external spawn
				// hook runs before the child exists and must not be held open.
				if (event.agent !== "worker") return Promise.resolve(undefined);
				hookStarted.resolve();
				return new Promise<{ block: boolean; reason: string }>(resolve => {
					if (signal?.aborted) return resolve({ block: true, reason: "cancelled" });
					signal?.addEventListener("abort", () => resolve({ block: true, reason: "cancelled" }), {
						once: true,
					});
				});
			},
		});
		const parent = new AbortController();
		try {
			const running = runStructuredSubagent({
				session: sess,
				invocationKind: "task",
				assignment: "Do remote work.",
				agent: "remote",
				keepAlive: false,
				signal: parent.signal,
			});
			await hookStarted.promise;
			parent.abort();
			await running;
			expect(admissionError).toBeInstanceOf(Error);
			if (!(admissionError instanceof Error)) throw new Error("cancelled admission must reject task()");
			expect(admissionError.message).toMatch(/cancelled|before .*admitted|no longer live/i);
			expect(dispatchedCalled).toBe(false);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe("cross-session external runs", () => {
	it("each real external run sees only its own top-level session", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		const started = new Map<string, { host: TaskRuntimeSpawnRequest["host"]; release: PromiseWithResolvers<void> }>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: request => {
					started.set(request.agentId, {
						host: request.host,
						release: Promise.withResolvers<void>(),
					});
				},
				onRun: async (_emit, _signal, request) => {
					await started.get(request.agentId)?.release.promise;
					return { outcome: "completed", output: "done" };
				},
			}),
			"ext",
		);
		const makeSession = (sessionId: string) =>
			Object.assign(session({}, [EXTERNAL_AGENT]), {
				getSessionId: () => sessionId,
				getAgentId: () => "Main",
			});
		const runA = runStructuredSubagent({
			session: makeSession("session-a"),
			invocationKind: "task",
			assignment: "A",
			agent: "remote",
			keepAlive: false,
		});
		const runB = runStructuredSubagent({
			session: makeSession("session-b"),
			invocationKind: "task",
			assignment: "B",
			agent: "remote",
			keepAlive: false,
		});
		try {
			for (let i = 0; i < 200 && started.size < 2; i++) await Bun.sleep(5);
			expect(started.size).toBe(2);
			const runs = [...started];
			const [idA, entryA] = runs[0];
			const [idB, entryB] = runs[1];
			expect(idA).not.toBe(idB);
			const idsA = (await entryA.host.agents.list()).map(row => row.id);
			const idsB = (await entryB.host.agents.list()).map(row => row.id);
			expect(idsA).toContain(idA);
			expect(idsA).not.toContain(idB);
			expect(idsB).toContain(idB);
			expect(idsB).not.toContain(idA);

			await expect(entryA.host.agents.status({ agentId: idB })).rejects.toThrow(/outside/);
			await expect(entryA.host.agents.cancel({ agentId: idB })).rejects.toThrow(/outside/);
			await expect(entryA.host.agents.send({ agentId: idB, message: "cross" })).resolves.toMatchObject({
				outcome: "rejected",
			});
			IrcBus.global().park({ from: idB, to: idA, body: "cross-session" });
			expect(await entryA.host.agents.wait({ timeoutMs: 25 })).toEqual({ timedOut: true });
		} finally {
			for (const entry of started.values()) entry.release.resolve();
			await Promise.allSettled([runA, runB]);
		}
	});
});

describe("agent-control plane", () => {
	function controlFor(selfId: string, parentAgentId: string, selfDepth = 1, sessionKey?: string) {
		const spawns: string[] = [];
		const control = createExternalAgentControl({
			session: Object.assign(session(), {
				agentRegistry: AgentRegistry.global(),
				getSessionId: () => sessionKey ?? null,
			}),
			selfId,
			parentAgentId,
			selfDepth,
			sessionKey,
			runtimeId: "fake",
			signal: new AbortController().signal,
			spawnNativeAgent: async (request: { agent: string; task: string }) => {
				spawns.push(request.agent);
				return { id: "Child", agent: request.agent };
			},
		});
		return { control, spawns };
	}

	it("scopes the task tree, authorizes each semantic operation, and stays transport-agnostic", async () => {
		const sessionKey = "session-control";
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			sessionKey,
			session: null,
		});
		AgentRegistry.global().register({
			id: "Sibling",
			displayName: "Sibling",
			kind: "sub",
			parentId: "Parent",
			sessionKey,
			session: null,
		});
		AgentRegistry.global().register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			parentId: "Parent",
			sessionKey,
			session: null,
		});
		AgentRegistry.global().register({
			id: "Other",
			displayName: "Other",
			kind: "main",
			sessionKey: "session-other",
			session: null,
		});

		// Two differently shaped adaptor transports over the same core semantics.
		const transportA = controlFor("Remote", "Parent", 1, sessionKey);
		const transportB = controlFor("Remote", "Parent", 1, sessionKey);
		const shapeA = {
			listAgents: () => transportA.control.list(),
			agentTask: (request: { agent: string; task: string }) => transportA.control.task(request),
		};
		const shapeB = {
			op: async (name: string, payload?: { agent: string; task: string }): Promise<unknown> => {
				if (name === "list") return transportB.control.list();
				if (name === "task" && payload) return transportB.control.task(payload);
				throw new Error(`unsupported ${name}`);
			},
		};

		const [rowsA, rowsB] = await Promise.all([shapeA.listAgents(), shapeB.op("list")]);
		const idsA = rowsA.map(row => row.id).sort();
		const idsB = (rowsB as typeof rowsA).map(row => row.id).sort();
		expect(idsA).toEqual(["Parent", "Remote", "Sibling"]);
		expect(idsB).toEqual(idsA);
		expect((await shapeA.agentTask({ agent: "task", task: "work" })).agent).toBe("task");
		expect(((await shapeB.op("task", { agent: "task", task: "work" })) as { agent: string }).agent).toBe("task");

		const grant = transportA.control.grant();
		expect(grant.operations).toEqual(["list", "task", "send", "wait", "cancel", "status"]);
		expect(grant.scope.rootAgentId).toBe("Parent");

		await expect(transportA.control.status({ agentId: "Other" })).rejects.toThrow(/outside/);
		await expect(transportA.control.cancel({ agentId: "Remote" })).rejects.toThrow(/yourself/);
		expect(await transportA.control.send({ agentId: "Other", message: "hi" })).toMatchObject({
			outcome: "rejected",
		});
		const siblingRef = AgentRegistry.global().get("Sibling");
		if (!siblingRef) throw new Error("sibling must register");
		const releaseSibling = registerLiveExternalAgent({
			agentId: "Sibling",
			runtimeId: "fake",
			sessionKey,
			refGeneration: siblingRef.generation,
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {},
		});
		await expect(transportA.control.send({ agentId: "Sibling", message: "hi" })).resolves.toMatchObject({
			outcome: "injected",
		});
		releaseSibling();
	});

	it("forwards a requested delivery mode and keeps a cancel reason in its result", async () => {
		const sessionKey = "session-mode";
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			sessionKey,
			session: null,
		});
		AgentRegistry.global().register({
			id: "Sibling",
			displayName: "Sibling",
			kind: "sub",
			parentId: "Parent",
			sessionKey,
			session: null,
		});
		AgentRegistry.global().register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			parentId: "Parent",
			sessionKey,
			session: null,
		});
		AgentRegistry.global().register({
			id: "Child",
			displayName: "Child",
			kind: "sub",
			parentId: "Remote",
			sessionKey,
			session: null,
		});
		const siblingRef = AgentRegistry.global().get("Sibling");
		const childRef = AgentRegistry.global().get("Child");
		if (!siblingRef || !childRef) throw new Error("control test refs must register");
		const modes: string[] = [];
		const releaseSibling = registerLiveExternalAgent({
			agentId: "Sibling",
			runtimeId: "fake",
			sessionKey,
			refGeneration: siblingRef.generation,
			handle: {} as never,
			deliver: async (_message, mode) => {
				modes.push(mode);
				return { outcome: "injected" };
			},
			dispose: async () => {},
		});
		const disposeReasons: (string | undefined)[] = [];
		const releaseChild = registerLiveExternalAgent({
			agentId: "Child",
			runtimeId: "fake",
			sessionKey,
			refGeneration: childRef.generation,
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async reason => {
				disposeReasons.push(reason);
			},
		});
		const { control } = controlFor("Remote", "Parent", 1, sessionKey);
		await expect(control.send({ agentId: "Sibling", message: "hi", mode: "steer" })).resolves.toMatchObject({
			outcome: "injected",
		});
		expect(modes).toEqual(["steer"]);
		await expect(control.send({ agentId: "Sibling", message: "hi", mode: "bogus" as never })).resolves.toMatchObject({
			outcome: "rejected",
		});
		const cancelled = await control.cancel({ agentId: "Child", reason: "operator stop" });
		expect(cancelled.message).toContain("operator stop");
		expect(disposeReasons).toHaveLength(1);
		releaseSibling();
		releaseChild();
	});

	it("does not let a caller widen scope by naming another runtime", async () => {
		AgentRegistry.global().register({ id: "Parent", displayName: "Parent", kind: "sub", session: null });
		AgentRegistry.global().register({ id: "Other", displayName: "Other", kind: "main", session: null });
		const { control } = controlFor("Remote", "Parent");
		await expect(control.wait({ agentId: "Other", timeoutMs: 1 })).rejects.toThrow(/own mailbox/);
		await expect(control.cancel({ agentId: "Other" })).rejects.toThrow(/outside/);
	});

	it("binds wait to the caller's mailbox and rejects out-of-scope senders", async () => {
		AgentRegistry.global().register({ id: "Parent", displayName: "Parent", kind: "sub", session: null });
		AgentRegistry.global().register({
			id: "Sibling",
			displayName: "Sibling",
			kind: "sub",
			parentId: "Parent",
			session: null,
		});
		AgentRegistry.global().register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			parentId: "Parent",
			session: null,
		});
		AgentRegistry.global().register({ id: "Other", displayName: "Other", kind: "main", session: null });
		const { control } = controlFor("Remote", "Parent");

		await expect(control.wait({ agentId: "Sibling", timeoutMs: 1 })).rejects.toThrow(/own mailbox/);
		await expect(control.wait({ from: "Other", timeoutMs: 1 })).rejects.toThrow(/outside/);

		// A parked message from outside the tree must not satisfy the wait.
		IrcBus.global().park({ from: "Other", to: "Remote", body: "outside the tree" });
		expect(await control.wait({ timeoutMs: 25 })).toEqual({ timedOut: true });

		// In-scope mail is still consumed from the caller's own mailbox.
		IrcBus.global().park({ from: "Parent", to: "Remote", body: "inside the tree" });
		expect(await control.wait({ timeoutMs: 25 })).toMatchObject({
			timedOut: false,
			message: { from: "Parent", body: "inside the tree" },
		});
	});

	it("keeps independent top-level sessions out of each other's control plane", async () => {
		const registry = AgentRegistry.global();
		registry.register({ id: "Main", displayName: "Main A", kind: "main", sessionKey: "session-a", session: null });
		registry.register({
			id: "ExternalA",
			displayName: "External A",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-a",
			session: null,
		});
		registry.register({
			id: "SiblingA",
			displayName: "Sibling A",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-a",
			session: null,
		});
		registry.register({
			id: "ExternalB",
			displayName: "External B",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-b",
			session: null,
		});
		const refA = registry.get("SiblingA");
		const refB = registry.get("ExternalB");
		if (!refA || !refB) throw new Error("test refs must register");
		const a = controlFor("ExternalA", "Main", 1, "session-a");
		const b = controlFor("ExternalB", "Main", 1, "session-b");

		const idsA = (await a.control.list()).map(row => row.id);
		expect(idsA).toEqual(expect.arrayContaining(["ExternalA", "SiblingA"]));
		expect(idsA).not.toContain("ExternalB");
		// "Main" is owned by session-a after the second top-level registration,
		// so session-b's control plane fails closed rather than borrowing it.
		await expect(b.control.list()).rejects.toThrow(/belongs to another session/);

		await expect(a.control.status({ agentId: "SiblingA" })).resolves.toMatchObject({ id: "SiblingA" });
		await expect(a.control.status({ agentId: "ExternalB" })).rejects.toThrow(/outside/);
		await expect(a.control.cancel({ agentId: "ExternalB" })).rejects.toThrow(/outside/);

		let mode: string | undefined;
		const release = registerLiveExternalAgent({
			agentId: "SiblingA",
			runtimeId: "fake",
			sessionKey: "session-a",
			refGeneration: refA.generation,
			handle: {} as never,
			deliver: async (_message, requested) => {
				mode = requested;
				return { outcome: "injected" };
			},
			dispose: async () => {},
		});
		await expect(a.control.send({ agentId: "SiblingA", message: "hello", mode: "steer" })).resolves.toMatchObject({
			outcome: "injected",
		});
		expect(mode).toBe("steer");
		await expect(a.control.send({ agentId: "ExternalB", message: "cross" })).resolves.toMatchObject({
			outcome: "rejected",
		});

		IrcBus.global().park({ from: "ExternalB", to: "ExternalA", body: "cross-session" });
		expect(await a.control.wait({ timeoutMs: 25 })).toEqual({ timedOut: true });
		IrcBus.global().park({ from: "SiblingA", to: "ExternalA", body: "same session" });
		expect(await a.control.wait({ timeoutMs: 25 })).toMatchObject({
			timedOut: false,
			message: { from: "SiblingA", body: "same session" },
		});

		registry.register({
			id: "ChildA",
			displayName: "Child A",
			kind: "sub",
			parentId: "ExternalA",
			sessionKey: "session-a",
			session: null,
		});
		const child = registry.get("ChildA");
		if (!child) throw new Error("child must register");
		let disposed = false;
		const releaseChild = registerLiveExternalAgent({
			agentId: "ChildA",
			runtimeId: "fake",
			sessionKey: "session-a",
			refGeneration: child.generation,
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {
				disposed = true;
			},
		});
		await expect(a.control.cancel({ agentId: "ChildA" })).resolves.toMatchObject({ status: "cancelled" });
		expect(disposed).toBe(true);
		expect(a.control.grant().scope.sessionKey).toBe("session-a");
		expect(b.control.grant().scope.sessionKey).toBe("session-b");

		const refExternalA = registry.get("ExternalA");
		if (!refExternalA) throw new Error("external A must register");
		const releaseExternalA = registerLiveExternalAgent({
			agentId: "ExternalA",
			runtimeId: "fake",
			sessionKey: "session-a",
			refGeneration: refExternalA.generation,
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {},
		});
		const pendingWait = a.control.wait({ timeoutMs: 25 });
		await Bun.sleep(5);
		IrcBus.global().park({
			from: "Main",
			to: "ExternalA",
			body: "parked typed main from B",
			fromSessionKey: "session-b",
		});
		expect(
			await IrcBus.global().send({
				from: "Main",
				to: "ExternalA",
				body: "typed main from B",
				callerSessionKey: "session-b",
			}),
		).toMatchObject({ outcome: "failed" });
		expect(await pendingWait).toEqual({ timedOut: true });

		let bDisposed = false;
		const releaseB = registerLiveExternalAgent({
			agentId: "ExternalB",
			runtimeId: "fake",
			sessionKey: "session-b",
			refGeneration: refB.generation,
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {
				bDisposed = true;
			},
		});
		expect(await IrcBus.global().send({ from: "ExternalA", to: "ExternalB", body: "cross-session" })).toMatchObject({
			outcome: "failed",
		});
		expect(await IrcBus.global().send({ from: "Main", to: "ExternalB", body: "ambiguous main" })).toMatchObject({
			outcome: "failed",
		});
		expect(await IrcBus.global().send({ from: "Anonymous", to: "ExternalB", body: "caller-less" })).toMatchObject({
			outcome: "failed",
		});
		expect(await IrcBus.global().send({ from: "ExternalA", to: "SiblingA", body: "same session" })).toMatchObject({
			outcome: "injected",
		});
		await expect(
			cancelAgentRegistration(
				{ agentRegistry: registry, getSessionId: () => "session-a" },
				"Main",
				"ExternalB",
				AGENT_KILL_LABEL,
			),
		).resolves.toMatchObject({ status: "not_found" });
		expect(bDisposed).toBe(false);

		release();
		releaseChild();
		releaseB();
		releaseExternalA();
	});

	it("fails closed when the scope root belongs to another session", async () => {
		const registry = AgentRegistry.global();
		registry.register({ id: "Main", displayName: "Main", kind: "main", sessionKey: "session-b", session: null });
		registry.register({
			id: "ExternalA",
			displayName: "ExternalA",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-a",
			session: null,
		});
		const control = controlFor("ExternalA", "Main", 1, "session-a").control;
		await expect(control.list()).rejects.toThrow(/belongs to another session/);
		await expect(control.status({ agentId: "Main" })).rejects.toThrow(/belongs to another session/);
		await expect(control.status({ agentId: "ExternalA" })).rejects.toThrow(/belongs to another session/);
		await expect(control.send({ agentId: "Main", message: "cross" })).resolves.toMatchObject({
			outcome: "rejected",
		});
		await expect(control.send({ agentId: "ExternalA", message: "self" })).resolves.toMatchObject({
			outcome: "rejected",
		});
		await expect(control.wait({ timeoutMs: 1 })).rejects.toThrow(/belongs to another session/);
		await expect(control.cancel({ agentId: "Main" })).rejects.toThrow(/belongs to another session/);
		await expect(control.task({ agent: "worker", task: "work" })).rejects.toThrow(/belongs to another session/);
		expect(control.grant().operations).toEqual([]);
		expect(control.grant().scope.maxDepth).toBe(0);
	});

	it("keeps nested external agents to their own parent subtree", async () => {
		const registry = AgentRegistry.global();
		registry.register({ id: "Main", displayName: "Main", kind: "main", sessionKey: "session-a", session: null });
		for (const [id, parentId] of [
			["ParentA", "Main"],
			["ParentB", "Main"],
			["ExternalA", "ParentA"],
			["ExternalB", "ParentB"],
			["ChildA", "ExternalA"],
		] as const) {
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				parentId,
				sessionKey: "session-a",
				session: null,
			});
		}
		const a = controlFor("ExternalA", "ParentA", 2, "session-a");
		const ids = (await a.control.list()).map(row => row.id);
		expect(ids).toEqual(expect.arrayContaining(["ParentA", "ExternalA", "ChildA"]));
		expect(ids).not.toContain("ParentB");
		expect(ids).not.toContain("ExternalB");
		await expect(a.control.status({ agentId: "ParentA" })).resolves.toMatchObject({ id: "ParentA" });
		await expect(a.control.status({ agentId: "ChildA" })).resolves.toMatchObject({ id: "ChildA" });
		await expect(a.control.status({ agentId: "ExternalB" })).rejects.toThrow(/outside/);
		await expect(a.control.send({ agentId: "ExternalB", message: "cross" })).resolves.toMatchObject({
			outcome: "rejected",
		});
		IrcBus.global().park({ from: "ExternalB", to: "ExternalA", body: "cross-subtree" });
		expect(await a.control.wait({ timeoutMs: 25 })).toEqual({ timedOut: true });
		await expect(a.control.cancel({ agentId: "ExternalB" })).rejects.toThrow(/outside/);
	});

	it("rejects a pending wait when its scope root changes session", async () => {
		const sessionKey = "session-wait";
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			sessionKey,
			session: null,
		});
		AgentRegistry.global().register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			parentId: "Parent",
			sessionKey,
			session: null,
		});
		const { control } = controlFor("Remote", "Parent", 1, sessionKey);
		const pending = control.wait({ timeoutMs: 1_000 });
		await Bun.sleep(5);
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			sessionKey: "session-other",
			session: null,
		});
		await expect(pending).rejects.toThrow(/scope closed/);
	});

	it("enforces the advertised absolute depth cap", async () => {
		AgentRegistry.global().register({ id: "Parent", displayName: "Parent", kind: "sub", session: null });
		AgentRegistry.global().register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			parentId: "Parent",
			session: null,
		});
		const deep = controlFor("Remote", "Parent", 4);
		await expect(deep.control.task({ agent: "worker", task: "too deep" })).rejects.toThrow(
			/depth limit reached \(4, absolute\)/,
		);
		expect(deep.spawns).toHaveLength(0);
		const shallow = controlFor("Remote", "Parent", 3);
		await expect(shallow.control.task({ agent: "worker", task: "allowed" })).resolves.toMatchObject({
			status: "spawned",
		});
		expect(shallow.spawns).toEqual(["worker"]);
	});

	it("does not point an external kill at a nonexistent transcript", async () => {
		const sessionKey = "session-kill";
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			sessionKey,
			session: null,
		});
		AgentRegistry.global().register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			parentId: "Parent",
			sessionKey,
			session: null,
		});
		AgentRegistry.global().register({
			id: "Child",
			displayName: "Child",
			kind: "sub",
			parentId: "Remote",
			sessionKey,
			session: null,
		});
		const childRef = AgentRegistry.global().get("Child");
		if (!childRef) throw new Error("child must register");
		const release = registerLiveExternalAgent({
			agentId: "Child",
			runtimeId: "fake",
			sessionKey,
			refGeneration: childRef.generation,
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {},
		});
		const { control } = controlFor("Remote", "Parent", 1, sessionKey);
		const result = await control.cancel({ agentId: "Child" });
		expect(result.status).toBe("cancelled");
		expect(result.message).not.toContain("history://");
		release();
	});

	it("evaluates the sender scope live at delivery", async () => {
		AgentRegistry.global().register({ id: "Parent", displayName: "Parent", kind: "sub", session: null });
		AgentRegistry.global().register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			parentId: "Parent",
			session: null,
		});
		AgentRegistry.global().register({ id: "Other", displayName: "Other", kind: "main", session: null });
		const { control } = controlFor("Remote", "Parent");

		// A descendant admitted after the wait starts is accepted at delivery.
		const pending = control.wait({ timeoutMs: 200 });
		AgentRegistry.global().register({
			id: "Child",
			displayName: "Child",
			kind: "sub",
			parentId: "Remote",
			session: null,
		});
		await IrcBus.global().send({ from: "Child", to: "Remote", body: "fresh child" });
		expect(await pending).toMatchObject({
			timedOut: false,
			message: { from: "Child", body: "fresh child" },
		});

		// A sender removed before delivery no longer matches the live scope.
		IrcBus.global().park({ from: "Gone", to: "Remote", body: "stale" });
		const gone = AgentRegistry.global().register({
			id: "Gone",
			displayName: "Gone",
			kind: "sub",
			parentId: "Remote",
			session: null,
		});
		AgentRegistry.global().unregister("Gone", gone);
		expect(await control.wait({ timeoutMs: 25 })).toEqual({ timedOut: true });
	});
});

describe("agent output ownership", () => {
	it("does not resolve another session's published artifact", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agent-output-owner-"));
		const artifact = path.join(root, "Foreign.md");
		await Bun.write(artifact, "foreign answer");
		try {
			AgentRegistry.global().register({
				id: "Foreign",
				displayName: "Foreign",
				kind: "sub",
				sessionKey: "session-b",
				sessionFile: path.join(root, "Foreign.jsonl"),
				session: null,
			});
			const handler = new AgentProtocolHandler();
			await expect(
				handler.locate(new URL("agent://Foreign") as never, {
					rootSessionId: "session-a",
					agentRegistry: AgentRegistry.global(),
				}),
			).resolves.toBeNull();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe("external handle ownership cleanup", () => {
	it("keeps native idle kill working without session identity in the scope", async () => {
		const registry = AgentRegistry.global();
		registry.register({
			id: "NativeChild",
			displayName: "NativeChild",
			kind: "sub",
			parentId: "Main",
			session: null,
		});
		const outcome = await stopAgentRun({ agentRegistry: registry }, undefined, "NativeChild", AGENT_KILL_LABEL);
		expect(outcome.status).toBe("cancelled");
		expect(registry.get("NativeChild")).toBeUndefined();
	});

	it("disposes only the closing owner session's handles", async () => {
		const disposed: string[] = [];
		const releaseA = registerLiveExternalAgent({
			agentId: "OwnedA",
			runtimeId: "fake",
			ownerSessionKey: "owner-a",
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {
				disposed.push("A");
			},
		});
		const releaseB = registerLiveExternalAgent({
			agentId: "OwnedB",
			runtimeId: "fake",
			ownerSessionKey: "owner-b",
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {
				disposed.push("B");
			},
		});
		await disposeLiveExternalAgentsForSession("owner-a");
		expect(disposed).toEqual(["A"]);
		expect(getLiveExternalAgent("OwnedA")).toBeUndefined();
		expect(getLiveExternalAgent("OwnedB")).toBeDefined();
		releaseA();
		releaseB();
	});
});

describe("OMP -> external delivery", () => {
	it("routes write agent://<id> to a live external handle", async () => {
		const sessionKey = "session-delivery";
		const remote = AgentRegistry.global().register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			sessionKey,
			session: null,
		});
		const delivered: Array<{ body: string; mode: string }> = [];
		const release = registerLiveExternalAgent({
			agentId: "Remote",
			runtimeId: "fake",
			sessionKey,
			refGeneration: remote.generation,
			handle: {} as never,
			deliver: async (message, mode) => {
				delivered.push({ body: message.body, mode });
				return { outcome: "injected" };
			},
			dispose: async () => {},
		});
		const receipt = await IrcBus.global().send({
			from: "Main",
			to: "Remote",
			body: "status?",
			callerSessionKey: sessionKey,
		});
		expect(receipt.outcome).toBe("injected");
		expect(delivered).toEqual([{ body: "status?", mode: "aside" }]);
		release();
	});
});

describe("task tool external model validation", () => {
	it("dispatches an opaque remote model id instead of rejecting it as an OMP selector", async () => {
		let dispatchedModel: string | undefined;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: spawn => {
					dispatchedModel = spawn.runtimeModel;
				},
			}),
			"ext",
		);
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		const tool = await TaskTool.create(session({ "task.perCallModel": "on" }, [EXTERNAL_AGENT]));
		const result = await tool.execute(
			"tc-external-model",
			{ agent: "remote", task: "Do the remote work.", model: "gemini-3-flash" },
			new AbortController().signal,
		);
		expect(dispatchedModel).toBe("gemini-3-flash");
		expect(result.content.some(part => part.type === "text" && /invalid `model`/.test(part.text))).toBe(false);
	});

	it("propagates TaskTool cancellation into a stalled external preflight", async () => {
		const started = Promise.withResolvers<void>();
		const runtime = fakeRuntime();
		runtime.preflight = () => {
			started.resolve();
			return new Promise(() => {});
		};
		TaskRuntimeRegistry.global().register(runtime, "ext");
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		const tool = await TaskTool.create(session({}, [EXTERNAL_AGENT]));
		const parent = new AbortController();
		const pending = tool.execute(
			"tc-abort-preflight",
			{ agent: "remote", task: "Stalled preflight." },
			parent.signal,
		);
		await started.promise;
		parent.abort();
		const result = await pending;
		expect(result.content.some(part => part.type === "text" && /preflight was cancelled/i.test(part.text))).toBe(
			true,
		);
	});

	it("does not admit a detached job aborted during the queued identity recheck", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: () => {} });
		const started = Promise.withResolvers<void>();
		let preflightCalls = 0;
		let spawned = false;
		const runtime = fakeRuntime({
			onSpawn: () => {
				spawned = true;
			},
		});
		runtime.preflight = () => {
			preflightCalls += 1;
			if (preflightCalls < 2) return;
			started.resolve();
			return new Promise(() => {});
		};
		TaskRuntimeRegistry.global().register(runtime, "ext");
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		const sess = Object.assign(session({ "async.enabled": true }, [EXTERNAL_AGENT]), {
			asyncJobManager: manager,
			agentRegistry: AgentRegistry.global(),
			getSessionId: () => "session-abort-admission",
			getAgentId: () => "Main",
		});
		try {
			const tool = await TaskTool.create(sess);
			const parent = new AbortController();
			const pending = tool.execute(
				"tc-abort-admission",
				{ agent: "remote", task: "Stalled queued identity." },
				parent.signal,
			);
			await started.promise;
			parent.abort();
			const result = await pending;
			expect(result.details?.async?.jobId).toBeUndefined();
			expect(manager.getRunningJobs()).toHaveLength(0);
			expect(spawned).toBe(false);
		} finally {
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});
});

describe("task tool external identity", () => {
	it("publishes the reserved suffixed id for jobs, IRC, kill, and the live ref", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: () => {} });
		const spawned = Promise.withResolvers<string>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: request => spawned.resolve(request.agentId),
				onDeliver: async () => ({ outcome: "injected" }),
			}),
			"ext",
		);
		// Force the global external id reservation to suffix: a pre-existing ref
		// owns the base name the session-local allocator will hand out.
		AgentRegistry.global().register({
			id: "Alpha",
			displayName: "Alpha",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-collision",
			session: null,
		});
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		const sess = Object.assign(session({ "async.enabled": true }, [EXTERNAL_AGENT]), {
			asyncJobManager: manager,
			agentRegistry: AgentRegistry.global(),
			getSessionId: () => "session-collision",
			getAgentId: () => "Main",
		});
		try {
			const tool = await TaskTool.create(sess);
			const result = await tool.execute(
				"tc-external-collision",
				{ agent: "remote", task: "do the work", name: "Alpha" },
				new AbortController().signal,
			);
			const jobId = result.details?.async?.jobId;
			const progressId = result.details?.progress?.[0]?.id;
			expect(jobId).toBe("Alpha-2");
			expect(progressId).toBe("Alpha-2");
			expect(result.content.some(part => part.type === "text" && part.text.includes("Alpha-2"))).toBe(true);
			const spawnedId = await spawned.promise;
			expect(`spawned:${spawnedId}`).toBe("spawned:Alpha-2");
			expect(AgentRegistry.global().get(spawnedId)).toMatchObject({
				id: "Alpha-2",
				kind: "sub",
				parentId: "Main",
			});
			for (let i = 0; i < 100 && !getLiveExternalAgent("Alpha-2"); i++) await Bun.sleep(1);
			expect(getLiveExternalAgent("Alpha-2")).toBeDefined();
			const receipt = await IrcBus.global().send({
				from: "Main",
				to: "Alpha-2",
				body: "ping",
				callerSessionKey: "session-collision",
			});
			expect(receipt.outcome).toBe("injected");
			await manager.getJob(jobId!)?.promise;
			expect(getLiveExternalAgent("Alpha-2")).toBeDefined();
			expect(AgentRegistry.global().get("Alpha")).toBeDefined();
			await expect(cancelAgentRegistration(sess, "Main", "Alpha-2", AGENT_KILL_LABEL)).resolves.toMatchObject({
				status: "cancelled",
			});
			expect(AgentRegistry.global().get("Alpha-2")).toBeUndefined();
		} finally {
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});

	it("fails closed when external selection appears after the task id was allocated", async () => {
		let spawned = false;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: () => {
					spawned = true;
				},
			}),
			"ext",
		);
		await expect(
			runStructuredSubagent({
				session: session(),
				invocationKind: "task",
				assignment: "Runtime changed after publication.",
				agent: "remote",
				identity: { id: "PublishedId" },
			}),
		).rejects.toThrow(/runtime changed to external after task identity/);
		expect(spawned).toBe(false);
	});

	it("publishes one id when an existing job owns the base name", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: 3, onJobComplete: () => {} });
		const dummyGate = Promise.withResolvers<void>();
		manager.register(
			"task",
			"Alpha",
			async () => {
				await dummyGate.promise;
				return "dummy";
			},
			{ id: "Alpha", agentId: "Alpha" },
		);
		const spawned: string[] = [];
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: request => {
					spawned.push(request.agentId);
				},
				onDeliver: async () => ({ outcome: "injected" }),
			}),
			"ext",
		);
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [EXTERNAL_AGENT],
			projectAgentsDir: null,
		});
		const sess = Object.assign(session({ "async.enabled": true }, [EXTERNAL_AGENT]), {
			asyncJobManager: manager,
			agentRegistry: AgentRegistry.global(),
			getSessionId: () => "session-job-collision",
			getAgentId: () => "Main",
		});
		try {
			const tool = await TaskTool.create(sess);
			const result = await tool.execute(
				"tc-external-job-collision",
				{ agent: "remote", task: "do the work", name: "Alpha" },
				new AbortController().signal,
			);
			expect(result.details?.async?.jobId).toBe("Alpha-2");
			expect(result.details?.progress?.[0]?.id).toBe("Alpha-2");
			const job = manager.getJob("Alpha-2");
			if (!job) throw new Error("task job must register");
			for (let i = 0; i < 100 && !getLiveExternalAgent("Alpha-2"); i++) await Bun.sleep(1);
			expect(spawned).toEqual(["Alpha-2"]);
			await job.promise;
			expect(AgentRegistry.global().get("Alpha-2")).toMatchObject({ id: "Alpha-2", parentId: "Main" });
			expect(
				await IrcBus.global().send({
					from: "Main",
					to: "Alpha-2",
					body: "ping",
					callerSessionKey: "session-job-collision",
				}),
			).toMatchObject({ outcome: "injected" });
			await expect(
				cancelAgentRegistration(
					{ agentRegistry: AgentRegistry.global(), getSessionId: () => "session-job-collision" },
					"Main",
					"Alpha-2",
					AGENT_KILL_LABEL,
				),
			).resolves.toMatchObject({ status: "cancelled" });
		} finally {
			dummyGate.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});

	it("carries the reserved id through the mixed-sync launch and releases it", async () => {
		const blockingAgent: AgentDefinition = {
			...EXTERNAL_AGENT,
			name: "remote-blocking",
			blocking: true,
		};
		const asyncAgent: AgentDefinition = { ...EXTERNAL_AGENT, name: "remote-async" };
		const manager = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: () => {} });
		const spawned: string[] = [];
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: request => {
					spawned.push(request.agentId);
				},
				onDeliver: async () => ({ outcome: "injected" }),
			}),
			"ext",
		);
		AgentRegistry.global().register({
			id: "Alpha",
			displayName: "Alpha",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-mixed",
			session: null,
		});
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [blockingAgent, asyncAgent],
			projectAgentsDir: null,
		});
		const sess = Object.assign(session({ "async.enabled": true, "task.batch": true }, [blockingAgent, asyncAgent]), {
			asyncJobManager: manager,
			agentRegistry: AgentRegistry.global(),
			getSessionId: () => "session-mixed",
			getAgentId: () => "Main",
		});
		try {
			const tool = await TaskTool.create(sess);
			const result = await tool.execute(
				"tc-external-mixed-collision",
				{
					context: "shared",
					tasks: [
						{ name: "Alpha", agent: "remote-blocking", task: "sync work" },
						{ name: "Beta", agent: "remote-async", task: "async work" },
					],
				},
				new AbortController().signal,
			);
			const progressIds = result.details?.progress?.map(row => row.id) ?? [];
			expect(progressIds).toContain("Alpha-2");
			expect(progressIds).not.toContain("Alpha");
			expect(spawned).toContain("Alpha-2");
			expect(spawned).not.toContain("Alpha");
			expect(AgentRegistry.global().get("Alpha-2")).toMatchObject({
				id: "Alpha-2",
				parentId: "Main",
			});
			expect(getLiveExternalAgent("Alpha-2")).toBeDefined();
			const asyncJobId = result.details?.async?.jobId;
			if (!asyncJobId) throw new Error("mixed call must publish an async job id");
			await manager.getJob(asyncJobId)?.promise;
			await expect(cancelAgentRegistration(sess, "Main", "Alpha-2", AGENT_KILL_LABEL)).resolves.toMatchObject({
				status: "cancelled",
			});
			expect(AgentRegistry.global().get("Alpha-2")).toBeUndefined();
			const released = AgentRegistry.global().reserveLaunch("Alpha-2");
			expect(released).toBeDefined();
			if (released) AgentRegistry.global().releaseLaunch("Alpha-2", released);
		} finally {
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});
});

describe("task description runtime badge", () => {
	it("derives the external badge from the resolved selection", async () => {
		TaskRuntimeRegistry.global().register(fakeRuntime({ id: "fake" }), "ext");
		const agents: AgentDefinition[] = [
			{ ...NATIVE_AGENT, name: "direct", runtime: "fake" },
			{ ...NATIVE_AGENT, name: "native-profile", runtime: "native-profile" },
			{ ...NATIVE_AGENT, name: "overridden" },
		];
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents, projectAgentsDir: null });
		const settings = Settings.isolated({
			"task.runtimes": { "native-profile": { type: "omp" } },
			"task.agentRuntimeOverrides": { overridden: "fake" },
		});
		const tool = await TaskTool.create({
			cwd: "/tmp/omp-task-runtime-badge",
			hasUI: false,
			settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [],
		} as unknown as ToolSession);
		const description = tool.description;
		expect(description).toContain("`direct` (external runtime: fake;");
		expect(description).not.toContain("`native-profile` (external runtime:");
		expect(description).toContain("`overridden` (external runtime: fake;");
	});
});

describe("agent output ownership", () => {
	it("reads owner markers beside artifacts and filters a foreign root", async () => {
		const dirA = await fs.mkdtemp(path.join(os.tmpdir(), "omp-owner-a-"));
		const dirB = await fs.mkdtemp(path.join(os.tmpdir(), "omp-owner-b-"));
		const releaseA = registerArtifactsDir(dirA);
		const releaseB = registerArtifactsDir(dirB);
		try {
			await writeAgentArtifactsOwner(dirA, "session-a");
			await writeAgentArtifactsOwner(dirB, "session-b");
			expect(await readAgentArtifactsOwner(dirA)).toEqual({ rootSessionKey: "session-a" });
			await fs.writeFile(path.join(dirA, "ReviewReused.md"), "A result");
			const handler = new AgentProtocolHandler();
			const url = parseInternalUrl("agent://ReviewReused");
			const own = await handler.resolve(url, { agentRegistry: new AgentRegistry(), rootSessionId: "session-a" });
			expect(own.content).toContain("A result");
			await expect(
				handler.resolve(url, { agentRegistry: new AgentRegistry(), rootSessionId: "session-b" }),
			).rejects.toThrow();
			await fs.writeFile(path.join(dirB, "ReviewReused.md"), "B result");
			const scoped = await handler.resolve(url, {
				agentRegistry: new AgentRegistry(),
				rootSessionId: "session-b",
			});
			expect(scoped.content).toContain("B result");
		} finally {
			releaseA();
			releaseB();
			await fs.rm(dirA, { recursive: true, force: true });
			await fs.rm(dirB, { recursive: true, force: true });
		}
	});

	it("releases retained external artifacts when the live handle retires", async () => {
		const ref = AgentRegistry.global().register({
			id: "IdleArtifacts",
			displayName: "IdleArtifacts",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-a",
			status: "idle",
			session: null,
		});
		if (!ref) throw new Error("IdleArtifacts must register");
		const cleaned = Promise.withResolvers<void>();
		const release = registerLiveExternalAgent({
			agentId: "IdleArtifacts",
			runtimeId: "fake",
			sessionKey: "session-a",
			refGeneration: ref.generation,
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {},
		});
		setLiveExternalAgentArtifactCleanup("IdleArtifacts", async () => {
			cleaned.resolve();
		});
		release();
		await cleaned.promise;
	});

	it("queues non-steer deliveries until the initial artifact attempt", async () => {
		const started = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const deliveredNow = Promise.withResolvers<void>();
		let delivered = false;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: request => started.resolve(request.agentId),
				onRun: async () => {
					await release.promise;
					return { outcome: "completed", output: "initial" };
				},
				onDeliver: async () => {
					delivered = true;
					deliveredNow.resolve();
					return { outcome: "injected" };
				},
			}),
			"ext",
		);
		const running = runStructuredSubagent({
			session: session(),
			invocationKind: "task",
			assignment: "delivery barrier",
			agent: "remote",
			keepAlive: true,
		});
		const id = await started.promise;
		let live = getLiveExternalAgent(id);
		for (let i = 0; i < 100 && !live; i++) {
			await Promise.resolve();
			live = getLiveExternalAgent(id);
		}
		if (!live) throw new Error("live handle must exist");
		await expect(live.deliver({ from: "Main", body: "later" }, "aside")).resolves.toEqual({
			outcome: "queued",
		});
		expect(delivered).toBe(false);
		release.resolve();
		await running;
		await deliveredNow.promise;
		expect(delivered).toBe(true);
		await live.dispose("done");
	});

	it("rejects a queued delivery when the runtime cannot deliver", async () => {
		const started = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onSpawn: request => started.resolve(request.agentId),
				onRun: async () => {
					await release.promise;
					return { outcome: "completed", output: "initial" };
				},
			}),
			"ext",
		);
		const running = runStructuredSubagent({
			session: session(),
			invocationKind: "task",
			assignment: "no delivery channel",
			agent: "remote",
			keepAlive: true,
		});
		const id = await started.promise;
		let live = getLiveExternalAgent(id);
		for (let i = 0; i < 100 && !live; i++) {
			await Promise.resolve();
			live = getLiveExternalAgent(id);
		}
		if (!live) throw new Error("live handle must exist");
		await expect(live.deliver({ from: "Main", body: "later" }, "aside")).resolves.toMatchObject({
			outcome: "rejected",
		});
		release.resolve();
		await running;
		await live.dispose("done");
	});

	it("filters the proc roster by root and sees live external handles", () => {
		const registry = new AgentRegistry();
		const refA = registry.register({
			id: "StatusA",
			displayName: "StatusA",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-a",
			external: true,
			status: "idle",
			session: null,
		});
		const refB = registry.register({
			id: "StatusB",
			displayName: "StatusB",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-b",
			external: true,
			status: "idle",
			session: null,
		});
		if (!refA || !refB) throw new Error("status refs must register");
		const releaseA = registerLiveExternalAgent({
			agentId: "StatusA",
			runtimeId: "fake",
			sessionKey: "session-a",
			refGeneration: refA.generation,
			handle: { isRunning: true } as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {},
		});
		const releaseB = registerLiveExternalAgent({
			agentId: "StatusB",
			runtimeId: "fake",
			sessionKey: "session-b",
			refGeneration: refB.generation,
			handle: { isRunning: true } as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {},
		});
		registry.register({
			id: "NativeOther",
			displayName: "NativeOther",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-b",
			status: "running",
			session: null,
		});
		registry.register({
			id: "PendingForeign",
			displayName: "PendingForeign",
			kind: "sub",
			parentId: "Main",
			sessionKey: "session-b",
			external: true,
			status: "running",
			session: null,
		});
		try {
			const sessionA = Object.assign(session({}, []), {
				agentRegistry: registry,
				getRootSessionId: () => "session-a",
				getSessionId: () => "session-a",
			});
			expect(runningAgentsOutsideJobs(sessionA)).toEqual([
				expect.objectContaining({ id: "StatusA", live: true }),
				expect.objectContaining({ id: "NativeOther", live: false }),
			]);
		} finally {
			releaseA();
			releaseB();
		}
	});
});
