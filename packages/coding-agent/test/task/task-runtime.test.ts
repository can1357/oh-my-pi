import { afterEach, describe, expect, it } from "bun:test";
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
import { registerLiveExternalAgent } from "@oh-my-pi/pi-coding-agent/task/runtime/live-handles";
import { TaskRuntimeRegistry } from "@oh-my-pi/pi-coding-agent/task/runtime/registry";
import { resolveTaskRuntimeSelection } from "@oh-my-pi/pi-coding-agent/task/runtime/selection";
import {
	EXTERNAL_TASK_RUNTIME_DEFAULTS,
	type TaskRuntime,
	type TaskRuntimeCapabilities,
	type TaskRuntimeEvent,
	type TaskRuntimeHandle,
	type TaskRuntimeTurnResult,
} from "@oh-my-pi/pi-coding-agent/task/runtime/types";
import { resolveEffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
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
		onRun?: (emit: (event: TaskRuntimeEvent) => void, signal: AbortSignal) => Promise<TaskRuntimeTurnResult>;
		onCancel?: () => void;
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
			let running = true;
			const handle: TaskRuntimeHandle = {
				runtimeId: id,
				capabilities: caps,
				get status() {
					return running ? "running" : "idle";
				},
				get isRunning() {
					return running;
				},
				async runTurn(input) {
					try {
						return options.onRun
							? await options.onRun(event => request.host.emit(event), input.signal)
							: { outcome: "completed", output: "done" };
					} finally {
						running = false;
					}
				},
				async cancel() {
					options.onCancel?.();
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

function request(overrides: Record<string, unknown> = {}) {
	return {
		session: session(),
		invocationKind: "task" as const,
		assignment: "Do the external work.",
		agent: "remote",
		...overrides,
	};
}

afterEach(() => {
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
		let cancelled = false;
		let disposed = false;
		TaskRuntimeRegistry.global().register(
			fakeRuntime({
				onCancel: () => {
					cancelled = true;
				},
				onDispose: () => {
					disposed = true;
				},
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
		expect(cancelled).toBe(true);
		expect(disposed).toBe(true);
		await fs.rm(artifactsDir, { recursive: true, force: true });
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
		await expect(control.wait({ agentId: "Other", timeoutMs: 1 })).rejects.toThrow(/outside/);
		await expect(control.cancel({ agentId: "Other" })).rejects.toThrow(/outside/);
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
