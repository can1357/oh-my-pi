import { type MessagePort, parentPort } from "node:worker_threads";
import { Agent, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { CustomTool, CustomToolContext } from "../../src/extensibility/custom-tools/types";
import { bindPreparedExtensions } from "../../src/extensibility/extensions/loader";
import type { PreparedExtension } from "../../src/extensibility/extensions/types";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import {
	listLocalFiles,
	LocalProtocolHandler,
	type LocalProtocolOptions,
	resolveLocalRoot,
} from "../../src/internal-urls/local-protocol";
import { MCPManager } from "../../src/mcp/manager";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { createMCPProxyTools, type ExecutorOptions } from "../../src/task/executor";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { agentsThreadService } from "../../src/thread/services/agents";
import { authService } from "../../src/thread/services/auth";
import { integrationsThreadService } from "../../src/thread/services/integrations";
import { RemoteMCPManager } from "../../src/thread/services/mcp-remote";
import { settingsThreadService } from "../../src/thread/services/settings";

/** Outcome of one tool call made from the worker. */
export interface ToolCallOutcome {
	text: string;
	updates: string[];
	error?: string;
	errorName?: string;
}

/** Progress of worker `local://` reads started without releasing their artifact-copy gate. */
export interface LocalReadsStart {
	settled: number;
	total: number;
}

export interface LocalReadOutcome {
	ok: boolean;
	value: string;
	error?: string;
}

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface IntegrationsProbe {
	/** Return the options unchanged so main receives them encoded by this worker. */
	echoLocalOptions(options: LocalProtocolOptions): Promise<LocalProtocolOptions>;
	/** Return `ExecutorOptions.localProtocolOptions` after receiving them from main. */
	echoExecutorLocalOptions(options: ExecutorOptions): Promise<LocalProtocolOptions>;
	/**
	 * Start `local://` reads/listings/completions through `options`, yield macrotask turns so any read
	 * not waiting on copy readiness settles, and report how many have already settled at that point.
	 */
	startLocalReads(key: string, options: LocalProtocolOptions, fileName: string): Promise<LocalReadsStart>;
	/** Like `startLocalReads`, reading `options.localProtocolOptions` after `ExecutorOptions` crossed to this worker. */
	startExecutorLocalReads(key: string, options: ExecutorOptions, fileName: string): Promise<LocalReadsStart>;
	/** How many of the `key` reads have settled so far. */
	localReadsSettled(key: string): Promise<number>;
	/** Await and return all `key` read outcomes. */
	finishLocalReads(key: string): Promise<LocalReadOutcome[]>;
	/** Run a worker-local tool that never touches `local://` with `local` on its context. */
	runWorkerNonLocalTool(registry: ModelRegistry, local: LocalProtocolOptions): Promise<ToolCallOutcome>;
	/** Run a main tool with a worker context whose `localProtocolOptions` hook fails in `mode`. */
	callMainToolWithWorkerLocal(
		registry: ModelRegistry,
		tool: CustomTool,
		mode: "throw-getter" | "reject-ready",
	): Promise<ToolCallOutcome>;
	/** What the worker's `MCPManager` statics report. */
	mcpGlobal(): Promise<{ available: boolean; remote: boolean; servers: string[]; tools: string[] }>;
	/** Each scope's MCP tool names as this worker reads them, in order, through one `RemoteMCPManager`. */
	mcpViews(scopes: string[]): Promise<string[][]>;
	/** Call an MCP tool through `createMCPProxyTools(MCPManager.instance())`, as a child session would. */
	mcpCall(
		registry: ModelRegistry,
		toolName: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<ToolCallOutcome>;
	/** Call as `scope`, pausing after attribution until both participating workers have tracked their call. */
	mcpScopedCall(scope: string, toolName: string, toolCallId: string, barrier: Int32Array): Promise<ToolCallOutcome>;
	/** Open the MCP view `scope` on main, as a subagent's spawn does, and call `server`'s `toolName` as that view. */
	mcpCallInView(scope: string, server: string, toolName: string): Promise<ToolCallOutcome>;
	/** Open the MCP view `scope` on main and nothing more, as a subagent's MCP follower does before its session exists. */
	mcpOpenView(scope: string): Promise<void>;
	/**
	 * Open a session of agent `agentId` here, as a subagent's spawn does: first its MCP view on main (the session's
	 * id), then the session, which the agents service publishes to main. Returns the session's key and the view's scope.
	 */
	openAgentSession(agentId: string, registry: ModelRegistry): Promise<{ key: string; scope: string }>;
	/** Subscribe to the remote manager's tool changes; the returned promise settles on the first one. */
	watchTools(): Promise<{ changed: Promise<void> }>;
	/** Execute a main-defined custom tool with a worker-side context; optionally abort on its first update. */
	customCall(
		tool: CustomTool,
		registry: ModelRegistry,
		args: Record<string, unknown>,
		abortOnUpdate?: boolean,
	): Promise<ToolCallOutcome & { abortsSeen: number }>;
	/** Read bridged executor options synchronously, as the child does. */
	readOptions(options: ExecutorOptions): Promise<{
		roots: unknown;
		localRoot: string;
		approvalTargets: readonly string[] | undefined;
	}>;
	/** Read local-protocol getters synchronously, twice with an awaited gap the test fills. */
	localRoot(options: LocalProtocolOptions): Promise<string>;
	/** Bind prepared extensions in this thread and list the commands they registered. */
	bindExtensions(prepared: PreparedExtension[], cwd: string): Promise<{ commands: string[]; errors: string[] }>;
}

function isTestGlobals(value: unknown): value is { ready(probe: IntegrationsProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

function resultText(result: AgentToolResult<unknown>): string {
	return result.content.map(part => (part.type === "text" ? part.text : `[${part.type}]`)).join("");
}

async function runTool(
	tool: CustomTool,
	ctx: CustomToolContext,
	args: Record<string, unknown>,
	abort: AbortSignal | "on-update" | undefined,
	toolCallId = "call-1",
): Promise<ToolCallOutcome> {
	const updates: string[] = [];
	const controller = new AbortController();
	const signal = abort instanceof AbortSignal ? abort : controller.signal;
	try {
		const result = await tool.execute(
			toolCallId,
			args,
			partial => {
				updates.push(resultText(partial));
				if (abort === "on-update") controller.abort();
			},
			ctx,
			signal,
		);
		return { text: resultText(result), updates };
	} catch (error) {
		return {
			text: "",
			updates,
			error: error instanceof Error ? error.message : String(error),
			errorName: error instanceof Error ? error.name : undefined,
		};
	}
}

function workerContext(registry: ModelRegistry, onAbort: () => void): CustomToolContext {
	return {
		sessionManager: SessionManager.inMemory("/tmp/worker-cwd"),
		modelRegistry: registry,
		model: undefined,
		isIdle: () => false,
		hasQueuedMessages: () => true,
		abort: onAbort,
		localProtocolOptions: { getArtifactsDir: () => "/tmp/worker-artifacts", getSessionId: () => "worker-session" },
	};
}

/** The sessions `openAgentSession` built, kept for the worker's life: the session directory holds them weakly. */
const agentSessions: AgentSession[] = [];

function localReadTasks(options: LocalProtocolOptions, fileName: string): Promise<string>[] {
	const handler = new LocalProtocolHandler();
	const ctx = { localProtocolOptions: options };
	const url = parseInternalUrl(`local://${fileName}`);
	return [
		handler.resolve(url, ctx).then(resource => resource.content),
		handler.locate(url, ctx).then(async located => (located ? Bun.file(located).text() : "<null>")),
		listLocalFiles(options).then(entries =>
			entries
				.map(entry => entry.name)
				.sort()
				.join(","),
		),
		handler.complete(undefined, ctx).then(items =>
			items
				.map(item => item.value)
				.sort()
				.join(","),
		),
	];
}

function buildProbe(): IntegrationsProbe {
	let unwatch: (() => void) | undefined;
	const localReadJobs = new Map<string, { settled: number; results: Promise<LocalReadOutcome>[] }>();
	const startReads = async (
		key: string,
		options: LocalProtocolOptions,
		fileName: string,
	): Promise<LocalReadsStart> => {
		const tasks = localReadTasks(options, fileName);
		const state: { settled: number; results: Promise<LocalReadOutcome>[] } = { settled: 0, results: [] };
		state.results = tasks.map(task =>
			task.then(
				value => {
					state.settled++;
					return { ok: true, value } satisfies LocalReadOutcome;
				},
				(error: unknown) => {
					state.settled++;
					return {
						ok: false,
						value: "",
						error: error instanceof Error ? error.message : String(error),
					} satisfies LocalReadOutcome;
				},
			),
		);
		localReadJobs.set(key, state);
		// Macrotask turns, not a clock wait: reads awaiting an unreleased copy cannot settle here,
		// while reads that skipped the wait finish their filesystem calls before we acknowledge.
		for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
		return { settled: state.settled, total: state.results.length };
	};
	return {
		echoLocalOptions: async options => options,
		echoExecutorLocalOptions: async options => {
			if (!options.localProtocolOptions) throw new Error("expected bridged localProtocolOptions");
			return options.localProtocolOptions;
		},
		startLocalReads: startReads,
		startExecutorLocalReads: async (key, options, fileName) => {
			if (!options.localProtocolOptions) throw new Error("expected bridged localProtocolOptions");
			return startReads(key, options.localProtocolOptions, fileName);
		},
		localReadsSettled: async key => {
			const state = localReadJobs.get(key);
			if (!state) throw new Error(`no local reads for ${key}`);
			return state.settled;
		},
		finishLocalReads: async key => {
			const state = localReadJobs.get(key);
			if (!state) throw new Error(`no local reads for ${key}`);
			localReadJobs.delete(key);
			return Promise.all(state.results);
		},
		runWorkerNonLocalTool: async (registry, local) => {
			const tool: CustomTool = {
				name: "worker_non_local",
				label: "worker_non_local",
				description: "Returns text without reading local://",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "worker non-local ok" }], details: undefined };
				},
			};
			const ctx: CustomToolContext = { ...workerContext(registry, () => {}), localProtocolOptions: local };
			return runTool(tool, ctx, {}, undefined);
		},
		callMainToolWithWorkerLocal: async (registry, tool, mode) => {
			const local: LocalProtocolOptions =
				mode === "throw-getter"
					? {
							getArtifactsDir: () => {
								throw new Error("worker getter boom");
							},
							getSessionId: () => "worker-local",
						}
					: {
							getArtifactsDir: () => null,
							getSessionId: () => "worker-local",
							ready: () => Promise.reject(new Error("worker ready boom")),
						};
			const ctx: CustomToolContext = { ...workerContext(registry, () => {}), localProtocolOptions: local };
			return runTool(tool, ctx, {}, undefined);
		},
		mcpGlobal: async () => {
			const manager = MCPManager.instance();
			return {
				available: MCPManager.available(),
				remote: manager instanceof RemoteMCPManager,
				servers: manager?.getConnectedServers() ?? [],
				tools: manager?.getTools().map(tool => tool.name) ?? [],
			};
		},
		mcpViews: async scopes => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			return scopes.map(scope => manager.getTools(scope).map(tool => tool.mcpToolName ?? ""));
		},
		mcpCall: async (registry, toolName, args, signal) => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			manager.openToolScope("worker-child");
			const tool = createMCPProxyTools(manager, "worker-child").find(candidate => candidate.name === toolName);
			if (!tool) throw new Error(`no proxy for ${toolName}`);
			return runTool(
				tool,
				workerContext(registry, () => {}),
				args,
				signal,
			);
		},
		mcpScopedCall: async (scope, toolName, toolCallId, barrier) => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			manager.openToolScope(scope);
			const tool = createMCPProxyTools(manager, scope).find(candidate => candidate.mcpToolName === toolName);
			if (!tool) throw new Error(`no proxy for ${toolName}`);
			const trackToolCall = manager.trackToolCall;
			manager.trackToolCall = (callScope, callId) => {
				const release = trackToolCall.call(manager, callScope, callId);
				Atomics.add(barrier, 0, 1);
				Atomics.notify(barrier, 0);
				while (true) {
					const count = Atomics.load(barrier, 0);
					if (count >= 2) break;
					Atomics.wait(barrier, 0, count);
				}
				return release;
			};
			try {
				return await runTool(tool, {} as CustomToolContext, {}, undefined, toolCallId);
			} finally {
				manager.trackToolCall = trackToolCall;
			}
		},
		mcpCallInView: async (scope, server, toolName) => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			manager.openToolScope(scope);
			const tool = createMCPProxyTools(manager, scope).find(
				candidate => candidate.mcpServerName === server && candidate.mcpToolName === toolName,
			);
			if (!tool) throw new Error(`no proxy for ${server}/${toolName}`);
			return runTool(tool, {} as CustomToolContext, {}, undefined);
		},
		mcpOpenView: async scope => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			manager.openToolScope(scope);
		},
		openAgentSession: async (agentId, registry) => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			const sessionManager = SessionManager.inMemory();
			const scope = sessionManager.getSessionId();
			manager.openToolScope(scope);
			const session = new AgentSession({
				agent: new Agent(),
				sessionManager,
				settings: Settings.isolated(),
				modelRegistry: registry,
				agentId,
			});
			agentSessions.push(session);
			return { key: session.instanceKey, scope };
		},
		watchTools: async () => {
			unwatch?.();
			const { promise, resolve } = Promise.withResolvers<void>();
			unwatch = MCPManager.instance()?.addToolsChangedListener(() => resolve());
			return { changed: promise };
		},
		customCall: async (tool, registry, args, abortOnUpdate) => {
			let abortsSeen = 0;
			const outcome = await runTool(
				tool,
				workerContext(registry, () => {
					abortsSeen++;
				}),
				args,
				abortOnUpdate ? "on-update" : undefined,
			);
			return { ...outcome, abortsSeen };
		},
		readOptions: async options => ({
			roots: options.extensionRoots?.(),
			localRoot: options.localProtocolOptions ? resolveLocalRoot(options.localProtocolOptions) : "",
			approvalTargets: options.customTools?.[0]?.approvalCacheTargets?.({ path: "a.txt" }),
		}),
		localRoot: async options => resolveLocalRoot(options),
		bindExtensions: async (prepared, cwd) => {
			const result = await bindPreparedExtensions(prepared, cwd);
			return {
				commands: result.extensions.flatMap(extension => [...extension.commands.keys()]),
				errors: result.errors.map(entry => entry.error),
			};
		},
	};
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "integrations-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	// In `THREAD_SERVICES` order: codecs and exported classes are matched in install order.
	const services = [settingsThreadService, authService, agentsThreadService, integrationsThreadService];
	for (const service of services) service.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		for (const service of services) {
			// The agents service runs only where the test installed its main half, which sent its globals.
			if (service === agentsThreadService && globals.agents === undefined) continue;
			await service.boot?.(globals[service.name], link);
		}
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("integrations fixture: missing test globals");
		await test.ready(buildProbe());
	});
	port.postMessage({ ready: true });
});
