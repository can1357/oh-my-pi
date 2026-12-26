import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { logger, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import type { CustomTool, CustomToolContext } from "../../src/extensibility/custom-tools/types";
import { bindPreparedExtensions, importExtensionModule } from "../../src/extensibility/extensions/loader";
import type { PreparedExtension } from "../../src/extensibility/extensions/types";
import { sessionLocalProtocolOptions } from "../../src/internal-urls/context";
import {
	listLocalFiles,
	LocalProtocolHandler,
	type LocalProtocolOptions,
	resolveLocalRoot,
} from "../../src/internal-urls/local-protocol";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { IrcBus } from "../../src/irc/bus";
import { MCPManager } from "../../src/mcp/manager";
import type { MCPStdioServerConfig } from "../../src/mcp/types";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { createMCPProxyTools, type ExecutorOptions } from "../../src/task/executor";
import { isMainThread } from "../../src/thread/identity";
import { SessionManager } from "../../src/session/session-manager";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { authService } from "../../src/thread/services/auth";
import {
	bridgeIntegrationOptions,
	integrationsThreadService,
	toWorkerCustomTool,
} from "../../src/thread/services/integrations";
import { settingsThreadService } from "../../src/thread/services/settings";
import { findRemoteSession } from "../../src/thread/session-directory";
import type { IntegrationsProbe } from "../fixtures/integrations-worker";
import { LOADED_TOOL, LOADER_TOOL } from "../fixtures/lazy-loader-mcp";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
/** A stdio MCP server whose loader tool adds {@link LOADED_TOOL} while a call to it runs. */
const LAZY_LOADER_MCP = path.join(FIXTURES, "lazy-loader-mcp.ts");
/** `server/tool` of the tool each lazy-loader server adds. */
const ALPHA_LOADED = `alpha/${LOADED_TOOL}`;
const BETA_LOADED = `beta/${LOADED_TOOL}`;
/** Bound of each worker-exit case and of its hooks: above a worker's start, its MCP calls and the servers' shutdown. */
const EXIT_TIMEOUT_MS = 30_000;

interface SeenContext {
	cwd: string;
	idle: boolean;
	queued: boolean;
	sameRegistry: boolean;
	localSession: string | null | undefined;
	onMain: boolean;
}

/**
 * Wait for the stdio MCP fixture (a separate process) to have logged `frame`. Its frame log is the
 * only observable; there is no in-process event to await, so this polls the file.
 */
async function untilLogged(logPath: string, frame: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes(frame))) {
		if (Date.now() > deadline) throw new Error(`MCP fixture never logged ${frame}`);
		await Bun.sleep(20);
	}
}

/**
 * The lazy-loader MCP server as server `name`. The variable naming it keeps two servers of one manager apart: equal
 * configurations share one server process, so a load on one would load on both.
 */
function lazyLoader(name: string): MCPStdioServerConfig {
	return { type: "stdio", command: process.execPath, args: [LAZY_LOADER_MCP], env: { OMP_TEST_MCP_SERVER: name } };
}

/** Run every release, newest first; one that fails does not skip the others. */
async function releaseAll(releases: Array<() => unknown>): Promise<void> {
	const failures: unknown[] = [];
	for (const release of releases.splice(0).reverse()) {
		try {
			await release();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length > 0) throw new AggregateError(failures, "a test release failed");
}

describe("integrations thread service", () => {
	let dir: string;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let manager: MCPManager;
	let frameLog: string;
	let fixture: ServiceWorker<IntegrationsProbe>;
	let probe: IntegrationsProbe;

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-integrations-thread-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		frameLog = path.join(dir, "frames.log");
		authStorage = createInMemoryAuthStorage();
		registry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
		manager = new MCPManager(dir, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		const configs: Record<string, MCPStdioServerConfig> = {
			progress: { type: "stdio", command: process.execPath, args: [path.join(FIXTURES, "progress-mcp.ts")] },
			cancel: {
				type: "stdio",
				command: process.execPath,
				args: [path.join(FIXTURES, "cancellable-mcp.ts"), frameLog],
			},
		};
		await manager.connectServers(configs, {});
		expect((await manager.waitForStartup(0)).failed).toEqual([]);
		MCPManager.setInstance(manager);
		fixture = await startServiceWorker<IntegrationsProbe>(
			new URL("../fixtures/integrations-worker.ts", import.meta.url),
			[settingsThreadService, authService, integrationsThreadService],
		);
		probe = fixture.probe;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fixture.stop();
		MCPManager.resetForTests();
		await manager.disconnectAll();
		authStorage.close();
		removeSyncWithRetries(dir);
	});

	function mainToolNames(): string[] {
		return manager
			.getTools()
			.map(tool => tool.name)
			.sort();
	}

	function toolNamed(suffix: string): string {
		const name = manager.getTools().find(tool => tool.name.endsWith(suffix))?.name;
		if (!name) throw new Error(`no MCP tool ending in ${suffix}`);
		return name;
	}

	it("routes the worker's MCPManager globals and tool calls to main's manager", async () => {
		const global = await probe.mcpGlobal();
		expect(global.available).toBe(true);
		expect(global.remote).toBe(true);
		expect(global.servers.sort()).toEqual(["cancel", "progress"]);
		expect(global.tools.sort()).toEqual(mainToolNames());

		const outcome = await probe.mcpCall(registry, toolNamed("progress_tool"), { steps: 3 });
		expect(outcome.error).toBeUndefined();
		expect(outcome.text).toStartWith("progress complete");
		// The MCP tool throttles progress to one update per interval; at least the first must stream through.
		expect(outcome.updates.length).toBeGreaterThanOrEqual(1);

		const echoed = await probe.mcpCall(registry, toolNamed("echo"), { text: "from worker" });
		expect(echoed.text).toBe("from worker");
	}, 20_000);

	it("aborts a worker's MCP call on main's connection", async () => {
		const controller = new AbortController();
		const call = probe.mcpCall(registry, toolNamed("hang"), { text: "x" }, controller.signal);
		await untilLogged(frameLog, '"tools/call"');
		controller.abort();
		const outcome = await call;
		expect(outcome.errorName).toBe("ToolAbortError");
		await untilLogged(frameLog, "notifications/cancelled");
	}, 20_000);

	it("delivers main's tool-change notifications to worker subscribers, and the worker's tool list follows", async () => {
		const before = mainToolNames();
		expect((await probe.mcpGlobal()).tools.sort()).toEqual(before);
		// Unchanged set: the worker answers from what it already holds.
		expect((await probe.mcpGlobal()).tools.sort()).toEqual(before);
		const { changed } = await probe.watchTools();
		await manager.disconnectServer("cancel");
		await changed;
		const after = mainToolNames();
		expect(after.length).toBeLessThan(before.length);
		expect((await probe.mcpGlobal()).tools.sort()).toEqual(after);
	}, 20_000);

	it("runs a main-defined custom tool with a worker context, streaming updates and abort", async () => {
		const seen: SeenContext[] = [];
		const tool: CustomTool = {
			name: "kernel_tool",
			label: "kernel_tool",
			description: "Kernel-defined tool living on main.",
			parameters: { type: "object", properties: {} },
			async execute(_toolCallId, params, onUpdate, ctx, signal) {
				seen.push({
					cwd: ctx.sessionManager.getCwd(),
					idle: ctx.isIdle(),
					queued: ctx.hasQueuedMessages(),
					sameRegistry: ctx.modelRegistry === registry,
					localSession: ctx.localProtocolOptions?.getSessionId?.(),
					onMain: isMainThread(),
				});
				onUpdate?.({ content: [{ type: "text", text: "step 1" }], details: undefined });
				onUpdate?.({ content: [{ type: "text", text: "step 2" }], details: undefined });
				if (Reflect.get(Object(params), "hang") === true && signal) {
					const { promise, reject } = Promise.withResolvers<never>();
					const fail = (): void => {
						ctx.abort();
						reject(signal.reason);
					};
					if (signal.aborted) fail();
					else signal.addEventListener("abort", fail, { once: true });
					await promise;
				}
				return { content: [{ type: "text", text: "done" }], details: undefined };
			},
		};
		const view = toWorkerCustomTool(tool);
		expect(toWorkerCustomTool(tool)).toBe(view);

		const outcome = await probe.customCall(view, registry, {});
		expect(outcome).toMatchObject({ text: "done", updates: ["step 1", "step 2"], abortsSeen: 0 });
		expect(seen).toEqual([
			{
				cwd: "/tmp/worker-cwd",
				idle: false,
				queued: true,
				sameRegistry: true,
				localSession: "worker-session",
				onMain: true,
			},
		]);

		const aborted = await probe.customCall(view, registry, { hang: true }, true);
		expect(aborted.errorName).toBe("AbortError");
		expect(aborted.abortsSeen).toBe(1);
	}, 20_000);

	it("makes bridged executor options and local-protocol getters synchronous in the worker", async () => {
		let artifacts = path.join(dir, "artifacts-a");
		const local: LocalProtocolOptions = { getArtifactsDir: () => artifacts, getSessionId: () => "parent" };
		const roots = { explicit: ["/ext"], mode: "merge" as const, configured: [], configuredLevel: "user" as const };
		const options: ExecutorOptions = {
			cwd: dir,
			agent: { name: "probe", description: "probe", systemPrompt: "", source: "bundled" },
			task: "t",
			index: 0,
			id: "probe-0",
			extensionRoots: () => roots,
			localProtocolOptions: local,
			customTools: [
				{
					name: "approval_tool",
					label: "approval_tool",
					description: "",
					parameters: { type: "object" },
					approvalCacheTargets: args => [String(Reflect.get(Object(args), "path"))],
					execute: async () => ({ content: [], details: undefined }),
				},
			],
		};
		const read = await probe.readOptions(bridgeIntegrationOptions(options));
		expect(read).toEqual({
			roots,
			localRoot: resolveLocalRoot(local),
			approvalTargets: ["a.txt"],
		});

		expect(await probe.localRoot(local)).toBe(resolveLocalRoot(local));
		artifacts = path.join(dir, "artifacts-b");
		expect(await probe.localRoot(local)).toBe(resolveLocalRoot(local));
	}, 20_000);

	/**
	 * Persist a session, spill a file into its local root, then branch with `copyArtifacts: true` while
	 * holding its background `fs.promises.cp` open. All paths live under `dir`, which `afterEach` removes.
	 */
	async function startGatedBranchCopy() {
		const manager = SessionManager.create(dir, path.join(dir, "sessions"));
		const leafId = manager.appendMessage({ role: "user", content: "before branch", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const spillId = await manager.saveArtifact("spill from session A");
		if (!spillId) throw new Error("expected persisted spill");
		const sourceArtifactsDir = manager.getArtifactsDir();
		if (!sourceArtifactsDir) throw new Error("expected persisted artifacts dir");
		await Bun.write(path.join(sourceArtifactsDir, "local", "owner-only.log"), "note from session A");

		const copyAGate = Promise.withResolvers<void>();
		const copyAStarted = Promise.withResolvers<void>();
		const inFlightCp: Promise<void>[] = [];
		let firstCopy = true;
		const realCp = fs.promises.cp.bind(fs.promises);
		const cpSpy = vi.spyOn(fs.promises, "cp").mockImplementation((src, dest, opts) => {
			const run = (async () => {
				if (firstCopy) {
					firstCopy = false;
					copyAStarted.resolve();
					await copyAGate.promise;
				}
				await realCp(src, dest, opts);
			})();
			inFlightCp.push(
				run.then(
					() => undefined,
					() => undefined,
				),
			);
			return run;
		});

		try {
			const fileA = manager.createBranchedSession(leafId, { copyArtifacts: true });
			if (!fileA) throw new Error("branch A was not persisted");
			await copyAStarted.promise;
			const expectedNames = [`${spillId}.log`, "owner-only.log"].sort();
			const localRootA = resolveLocalRoot(sessionLocalProtocolOptions(manager));
			return {
				manager,
				leafId,
				localRootA,
				expectedNames,
				releaseCopyA: () => copyAGate.resolve(),
				cleanup: async () => {
					copyAGate.resolve();
					await Promise.all(inFlightCp);
					cpSpy.mockRestore();
				},
			};
		} catch (error) {
			copyAGate.resolve();
			cpSpy.mockRestore();
			throw error;
		}
	}

	function mainLocalTasks(options: LocalProtocolOptions): Promise<string>[] {
		const handler = new LocalProtocolHandler();
		const ctx = { localProtocolOptions: options };
		const url = parseInternalUrl("local://owner-only.log");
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

	it("waits in a worker for main's pending artifact copy after a session switch, reading the copy's folder", async () => {
		const branch = await startGatedBranchCopy();
		try {
			const execOptions: ExecutorOptions = {
				cwd: dir,
				agent: { name: "probe", description: "probe", systemPrompt: "", source: "bundled" },
				task: "t",
				index: 0,
				id: "probe-local",
				localProtocolOptions: sessionLocalProtocolOptions(branch.manager),
			};
			const start = await probe.startExecutorLocalReads(
				"live",
				bridgeIntegrationOptions(execOptions),
				"owner-only.log",
			);
			// The worker acknowledges only after un-waited reads would have finished; none may have settled.
			expect(start).toEqual({ settled: 0, total: 4 });

			const leafB = branch.manager.getLeafId() ?? branch.leafId;
			const fileB = branch.manager.createBranchedSession(leafB, { copyArtifacts: false });
			if (!fileB) throw new Error("branch B was not persisted");
			await branch.manager.waitForArtifactCopy();
			const rootB = resolveLocalRoot(sessionLocalProtocolOptions(branch.manager));
			expect(rootB).not.toBe(branch.localRootA);
			await Bun.write(path.join(rootB, "owner-only.log"), "session B decoy");
			for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
			expect(await probe.localReadsSettled("live")).toBe(0);

			branch.releaseCopyA();
			const outcomes = await probe.finishLocalReads("live");
			expect(outcomes.map(outcome => outcome.error ?? "ok")).toEqual(["ok", "ok", "ok", "ok"]);
			const names = branch.expectedNames.join(",");
			expect(outcomes.map(outcome => outcome.value)).toEqual([
				"note from session A",
				"note from session A",
				names,
				names,
			]);
		} finally {
			await branch.cleanup();
		}
	}, 20_000);

	it("captures worker-sent local:// options together so main reads the sent folder after switching sessions", async () => {
		const branch = await startGatedBranchCopy();
		try {
			const execOptions: ExecutorOptions = {
				cwd: dir,
				agent: { name: "probe", description: "probe", systemPrompt: "", source: "bundled" },
				task: "t",
				index: 0,
				id: "probe-local-roundtrip",
				localProtocolOptions: sessionLocalProtocolOptions(branch.manager),
			};
			const fromMain = bridgeIntegrationOptions(execOptions).localProtocolOptions;
			if (!fromMain) throw new Error("expected bridged localProtocolOptions");
			// Options cross main -> worker -> main while session A's copy is still in flight.
			const directRoundTrip = await probe.echoLocalOptions(fromMain);
			const execRoundTrip = await probe.echoExecutorLocalOptions(bridgeIntegrationOptions(execOptions));

			const leafB = branch.manager.getLeafId() ?? branch.leafId;
			const fileB = branch.manager.createBranchedSession(leafB, { copyArtifacts: false });
			if (!fileB) throw new Error("branch B was not persisted");
			await branch.manager.waitForArtifactCopy();
			const rootB = resolveLocalRoot(sessionLocalProtocolOptions(branch.manager));
			expect(rootB).not.toBe(branch.localRootA);
			await Bun.write(path.join(rootB, "owner-only.log"), "session B decoy");

			let settledDirect = 0;
			let settledExec = 0;
			interface LocalTaskResult {
				ok: boolean;
				value: string;
				error?: string;
			}
			const track = (tasks: Promise<string>[], onSettle: () => void): Array<Promise<LocalTaskResult>> =>
				tasks.map(task =>
					task.then(
						(value): LocalTaskResult => {
							onSettle();
							return { ok: true, value };
						},
						(error: unknown): LocalTaskResult => {
							onSettle();
							return { ok: false, value: "", error: error instanceof Error ? error.message : String(error) };
						},
					),
				);
			const directResults = track(mainLocalTasks(directRoundTrip), () => settledDirect++);
			const execResults = track(mainLocalTasks(execRoundTrip), () => settledExec++);

			for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
			expect({ settledDirect, settledExec }).toEqual({ settledDirect: 0, settledExec: 0 });

			branch.releaseCopyA();
			const names = branch.expectedNames.join(",");
			const expected = ["note from session A", "note from session A", names, names];
			for (const results of [await Promise.all(directResults), await Promise.all(execResults)]) {
				expect(results.map(result => result.error ?? "ok")).toEqual(["ok", "ok", "ok", "ok"]);
				expect(results.map(result => result.value)).toEqual(expected);
			}
		} finally {
			await branch.cleanup();
		}
	}, 20_000);

	it("keeps non-local tool calls working when local-protocol hooks throw or reject, reporting errors only on local reads", async () => {
		let mainHookCalls = 0;
		const mainBadLocal: LocalProtocolOptions = {
			getArtifactsDir: () => {
				mainHookCalls++;
				throw new Error("main getter boom");
			},
			ready: () => {
				mainHookCalls++;
				return Promise.reject(new Error("main ready boom"));
			},
		};
		const workerOutcome = await probe.runWorkerNonLocalTool(registry, mainBadLocal);
		expect(workerOutcome.error).toBeUndefined();
		expect(workerOutcome.text).toBe("worker non-local ok");
		expect(mainHookCalls).toBe(0);

		const seen: Array<LocalProtocolOptions | undefined> = [];
		const mainTool: CustomTool = {
			name: "main_non_local",
			label: "main_non_local",
			description: "Returns text without reading local://",
			parameters: { type: "object", properties: {} },
			async execute(_toolCallId, _params, _onUpdate, ctx) {
				seen.push(ctx.localProtocolOptions);
				return { content: [{ type: "text", text: "main non-local ok" }], details: undefined };
			},
		};
		const view = toWorkerCustomTool(mainTool);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const throwOutcome = await probe.callMainToolWithWorkerLocal(registry, view, "throw-getter");
			const rejectOutcome = await probe.callMainToolWithWorkerLocal(registry, view, "reject-ready");
			expect(throwOutcome.error).toBeUndefined();
			expect(throwOutcome.text).toBe("main non-local ok");
			expect(rejectOutcome.error).toBeUndefined();
			expect(rejectOutcome.text).toBe("main non-local ok");
			for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}

		const handler = new LocalProtocolHandler();
		const first = seen[0];
		const second = seen[1];
		if (!first || !second) throw new Error("main tool did not receive both contexts");
		expect(
			handler.locateSync(parseInternalUrl("local://missing.log"), { localProtocolOptions: first }),
		).toBeUndefined();
		expect(() => resolveLocalRoot(first)).toThrow("worker getter boom");
		await expect(
			handler.resolve(parseInternalUrl("local://missing.log"), { localProtocolOptions: first }),
		).rejects.toThrow("worker getter boom");
		await expect(
			handler.resolve(parseInternalUrl("local://missing.log"), { localProtocolOptions: second }),
		).rejects.toThrow("worker ready boom");
	}, 20_000);

	it("re-binds a parent-prepared extension against the worker's own ExtensionAPI", async () => {
		const prepared = await importExtensionModule(path.join(FIXTURES, "integrations-extension.ts"), dir);
		expect(prepared.error).toBeNull();
		const local = await bindPreparedExtensions([prepared], dir);
		expect(local.extensions.flatMap(extension => [...extension.commands.keys()])).toEqual(["thread-main"]);

		expect(await probe.bindExtensions([prepared], dir)).toEqual({ commands: ["thread-worker"], errors: [] });
	}, 20_000);

	it("binds module-backed extensions in the worker and reports, once, an inline factory it cannot import", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const inline: PreparedExtension = {
			path: "<inline-0>",
			resolvedPath: "<inline-0>",
			factory: function sdkInlineFactory(pi) {
				pi.registerCommand("inline-hook", { description: "SDK inline factory", handler: async () => {} });
			},
			error: null,
		};
		const fileBacked = await importExtensionModule(path.join(FIXTURES, "integrations-extension.ts"), dir);

		// Two worker-hosted spawns: neither treats the `<inline-0>` source id as a module to import.
		for (let spawn = 0; spawn < 2; spawn++) {
			expect(await probe.bindExtensions([inline, fileBacked], dir)).toEqual({
				commands: ["thread-worker"],
				errors: [],
			});
		}
		// The lost hooks are reported by the parent once, naming the extension, not dropped silently.
		const reports = warn.mock.calls.filter(([, context]) => context?.extension === inline.path);
		expect(reports.map(([, context]) => context)).toEqual([{ extension: "<inline-0>", factory: "sdkInlineFactory" }]);
	}, 20_000);
});

describe("MCP tool views a worker opened on main", () => {
	// If this regresses, a subagent whose worker exits (a crash, say) keeps its MCP tool view in main's manager until
	// its agent's next revive, and for the rest of the process when the agent is never revived. If the view closes
	// but its grants miss the agent's record, the agent's revive opens the view from its seed and loses the tools its
	// own calls loaded.
	const releases: Array<() => unknown> = [];
	let dir: string;
	let registry: ModelRegistry;
	let manager: MCPManager;

	beforeEach(async () => {
		const created = path.join(os.tmpdir(), `omp-integrations-exit-${Snowflake.next()}`);
		fs.mkdirSync(created, { recursive: true });
		dir = created;
		releases.push(() => removeSyncWithRetries(created));
		const auth = createInMemoryAuthStorage();
		releases.push(() => auth.close());
		registry = new ModelRegistry(auth, path.join(created, "models.yml"));
		const mcp = new MCPManager(created, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		manager = mcp;
		releases.push(() => mcp.disconnectAll());
		await mcp.connectServers({ alpha: lazyLoader("alpha"), beta: lazyLoader("beta") }, {});
		expect((await mcp.waitForStartup(0)).failed).toEqual([]);
		MCPManager.setInstance(mcp);
		releases.push(() => MCPManager.resetForTests());
	}, EXIT_TIMEOUT_MS);

	afterEach(() => releaseAll(releases), EXIT_TIMEOUT_MS);

	/** A fixture worker running `services`; teardown stops it unless the case already did. */
	async function startWorker(services: ThreadService[]): Promise<ServiceWorker<IntegrationsProbe>> {
		const started = await startServiceWorker<IntegrationsProbe>(
			new URL("../fixtures/integrations-worker.ts", import.meta.url),
			services,
		);
		let stopping: Promise<void> | undefined;
		const stop = (): Promise<void> => {
			stopping ??= started.stop();
			return stopping;
		};
		releases.push(stop);
		return { ...started, stop };
	}

	/** `server/tool` of the tools `scope` sees that a server added while a call to it ran ({@link LOADED_TOOL}). */
	function loadedTools(scope: string): string[] {
		return manager
			.getTools(scope)
			.filter(tool => tool.mcpToolName === LOADED_TOOL)
			.map(tool => `${tool.mcpServerName}/${tool.mcpToolName}`)
			.sort();
	}

	/**
	 * Call `server`'s loader as the session on main whose view is `scope`, through that session's MCP proxies: a view
	 * still open then sees the tool the call adds; a closed one gets nothing.
	 */
	async function loadInView(scope: string, server: string): Promise<void> {
		const loader = createMCPProxyTools(manager, scope).find(
			tool => tool.mcpServerName === server && tool.mcpToolName === LOADER_TOOL,
		);
		if (!loader) throw new Error(`expected ${server}/${LOADER_TOOL} in ${scope}`);
		const result = await loader.execute(`${scope}-load-${server}`, {}, undefined, {} as CustomToolContext);
		if (result.details?.isError) throw new Error(`${server}/${LOADER_TOOL} failed as ${scope}`);
	}

	it(
		"a worker that exits keeps the grants of its session's view on its agent's record",
		async () => {
			const agentId = "Exited";
			AgentRegistry.resetGlobalForTests();
			AgentLifecycleManager.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
			releases.push(() => {
				AgentLifecycleManager.resetGlobalForTests();
				AgentRegistry.resetGlobalForTests();
				IrcBus.resetGlobalForTests();
			});
			const worker = await startWorker([
				settingsThreadService,
				authService,
				agentsThreadService,
				integrationsThreadService,
			]);
			// As a subagent's spawn does, the worker opens the session's MCP view on main, then the session.
			const { key, scope } = await worker.probe.openAgentSession(agentId, registry);
			const mirror = findRemoteSession(key);
			if (!(mirror instanceof RemoteAgentSession)) throw new Error(`main holds no mirror of ${agentId}'s session`);
			// The agent's record holds the mirror and a session file, so the worker's exit parks it.
			AgentRegistry.global().register({
				id: agentId,
				displayName: agentId,
				kind: "sub",
				session: mirror,
				sessionFile: path.join(dir, `${agentId}.jsonl`),
				status: "idle",
			});
			// The session's call loads alpha's tool into its view alone.
			const loaded = await worker.probe.mcpCallInView(scope, "alpha", LOADER_TOOL);
			const beforeExit = { error: loaded.error, view: loadedTools(scope) };
			await worker.stop();
			const record = AgentRegistry.global().get(agentId);
			expect({
				beforeExit,
				afterExit: { status: record?.status, mcpToolGrants: record?.history?.mcpToolGrants },
			}).toEqual({
				beforeExit: { error: undefined, view: [ALPHA_LOADED] },
				afterExit: {
					status: "parked",
					mcpToolGrants: [expect.objectContaining({ server: "alpha", tool: LOADED_TOOL })],
				},
			});
		},
		EXIT_TIMEOUT_MS,
	);

	it(
		"a worker that exits leaves open the MCP tool view of a session it did not open",
		async () => {
			// A session on main holds this view. A worker that asks main to open it too (the MCP follower of a launch
			// refused because a live agent owns its id asks for that agent's view) must not close it when it exits:
			// the session's later calls would load tools it never sees, and its dispose would keep no grants.
			const scope = "live-session-view";
			manager.openToolScope(scope);
			releases.push(() => manager.closeToolScope(scope));
			// The session's own call loads alpha's tool into its view alone.
			await loadInView(scope, "alpha");
			const beforeWorker = loadedTools(scope);
			const worker = await startWorker([settingsThreadService, authService, integrationsThreadService]);
			await worker.probe.mcpOpenView(scope);
			await worker.stop();
			const afterExit = loadedTools(scope);
			// The session's next call loads beta's tool, which only a view still open takes.
			await loadInView(scope, "beta");
			const afterNextCall = loadedTools(scope);
			// The session's dispose closes its view and hands its grants to the agent's record.
			const grants = manager.closeToolScope(scope);
			expect({ beforeWorker, afterExit, afterNextCall, grants }).toEqual({
				beforeWorker: [ALPHA_LOADED],
				afterExit: [ALPHA_LOADED],
				afterNextCall: [ALPHA_LOADED, BETA_LOADED],
				grants: [
					expect.objectContaining({ server: "alpha", tool: LOADED_TOOL }),
					expect.objectContaining({ server: "beta", tool: LOADED_TOOL }),
				],
			});
		},
		EXIT_TIMEOUT_MS,
	);
});
