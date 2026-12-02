import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createExternalAgentControl } from "@oh-my-pi/pi-coding-agent/task/runtime/agent-control";
import { runExternalSubagent } from "@oh-my-pi/pi-coding-agent/task/runtime/external-runner";
import {
	getLiveExternalAgent,
	registerLiveExternalAgent,
	resetLiveExternalAgentsForTests,
} from "@oh-my-pi/pi-coding-agent/task/runtime/live-handles";
import { TaskRuntimeRegistry } from "@oh-my-pi/pi-coding-agent/task/runtime/registry";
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
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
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
		expect(TaskRuntimeRegistry.global().get("plugin-runtime")?.kind).toBe("external");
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
		expect(TaskRuntimeRegistry.global().get("rolled-back")).toBeUndefined();
		expect(TaskRuntimeRegistry.global().get("plugin-runtime")?.kind).toBe("external");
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
		const receipt = await IrcBus.global().send({ from: "Parent", to: "Remote", body: "follow up" });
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
		await IrcBus.global().send({ from: "Parent", to: "Remote", body: "follow up" });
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
		const receipt = await IrcBus.global().send({ from: "Parent", to: "Remote", body: "queued follow-up" });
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
				return { runtime: native, runtimeId: native.id, external: false, capabilities: native.capabilities };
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

describe("agent-control plane", () => {
	function controlFor(selfId: string, parentAgentId: string) {
		const spawns: string[] = [];
		const control = createExternalAgentControl({
			session: session(),
			selfId,
			parentAgentId,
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

		// Two differently shaped adaptor transports over the same core semantics.
		const transportA = controlFor("Remote", "Parent");
		const transportB = controlFor("Remote", "Parent");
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
		const releaseSibling = registerLiveExternalAgent({
			agentId: "Sibling",
			runtimeId: "fake",
			handle: {} as never,
			deliver: async () => ({ outcome: "injected" }),
			dispose: async () => {},
		});
		await expect(transportA.control.send({ agentId: "Sibling", message: "hi" })).resolves.toMatchObject({
			outcome: "injected",
		});
		releaseSibling();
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

describe("OMP -> external delivery", () => {
	it("routes write agent://<id> to a live external handle", async () => {
		AgentRegistry.global().register({ id: "Remote", displayName: "Remote", kind: "sub", session: null });
		const delivered: Array<{ body: string; mode: string }> = [];
		const release = registerLiveExternalAgent({
			agentId: "Remote",
			runtimeId: "fake",
			handle: {} as never,
			deliver: async (message, mode) => {
				delivered.push({ body: message.body, mode });
				return { outcome: "injected" };
			},
			dispose: async () => {},
		});
		const receipt = await IrcBus.global().send({ from: "Main", to: "Remote", body: "status?" });
		expect(receipt.outcome).toBe("injected");
		expect(delivered).toEqual([{ body: "status?", mode: "aside" }]);
		release();
	});
});
