import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type Args, parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { formatModelString } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgEnabledModels } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { type RunRootCommandDependencies, runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgAsyncMaxJobs } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection, ndJsonStream, type SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const STOP = "stop test ACP mode";
const OPENROUTER = "openrouter/z-ai/glm-4.7";
const BASE_ARGS: Args = {
	messages: [],
	fileArgs: [],
	unknownFlags: new Map(),
	unrecognizedFlags: [],
	invalidFlagValues: [],
	noSkills: true,
	noRules: true,
	noLsp: true,
};

const TEST_MODEL: Model = buildModel({
	id: "claude-sonnet-4-20250514",
	name: "Claude Sonnet",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

let startupDir: TempDir;
let startupAuthStorage: AuthStorage;

beforeAll(() => {
	startupDir = TempDir.createSync("omp-acp-startup-shared-");
	startupAuthStorage = createInMemoryAuthStorage();
});

afterAll(async () => {
	startupAuthStorage.close();
	await startupDir.remove();
});

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => clearOmpExtensionCliRoots());

class TestClient implements Client {
	readonly updates: SessionNotification[] = [];
	requestPermission = async () => ({ outcome: { outcome: "selected" as const, optionId: "allow_once" } });
	sessionUpdate = async (params: SessionNotification) => void this.updates.push(params);
	createTerminal = async () => ({ terminalId: "test-terminal" });
}

const noop = async (): Promise<void> => {};

/** The slice of AgentSession that ACP startup and session handling touch. */
class LazyFakeSession {
	sessionManager: SessionManager;
	sessionId: string;
	agent: { sessionId: string; waitForIdle: () => Promise<void> };
	model: Model | undefined = TEST_MODEL;
	thinkingLevel: string | undefined;
	customCommands: [] = [];
	extensionRunner = undefined;
	isStreaming = false;
	queuedMessageCount = 0;
	systemPrompt = "system";
	disposed = false;
	settings = Settings.isolated({ "plan.enabled": false });
	scopedModels: AgentSession["scopedModels"] = [];
	refreshScopedModels?: () => Promise<void>;
	modelRegistry = { getApiKey: async () => "test-key", awaitBackgroundRefresh: noop };
	#disposers: Array<() => void> = [];

	constructor(cwd: string, options?: CreateAgentSessionOptions) {
		this.sessionManager = SessionManager.inMemory(cwd);
		this.sessionId = this.sessionManager.getSessionId();
		this.agent = { sessionId: this.sessionId, waitForIdle: noop };
		if (options) {
			this.model = options.model;
			this.settings = options.settings ?? this.settings;
			this.scopedModels = options.scopedModels ?? [];
		}
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	get sessionName(): string {
		return this.sessionManager.getHeader()?.title ?? `Session ${this.sessionId}`;
	}

	addDisposer = (disposer: () => void) => void this.#disposers.push(disposer);
	setScopedModelsRefresher = (refresh: () => Promise<void>) => void (this.refreshScopedModels = refresh);
	setScopedModels = (models: AgentSession["scopedModels"]) => void (this.scopedModels = models);
	getAvailableModels = () => [TEST_MODEL];
	getAvailableThinkingLevels = () => ["low", "medium", "high"];
	subscribe = () => () => {};
	registerSessionChangeCallback = () => () => {};
	getContextUsage = () => undefined;
	getPlanModeState = () => undefined;
	getActiveToolNames = (): string[] => [];
	getAllToolNames = (): string[] => [];
	switchSession = async () => false;
	newSession = async () => false;
	fork = async () => false;
	branch = async () => ({ cancelled: false });
	navigateTree = async () => ({ cancelled: false });
	setThinkingLevel = noop;
	setSlashCommands = noop;
	setModel = noop;
	prompt = noop;
	waitForIdle = noop;
	abort = noop;
	promptCustomMessage = noop;
	refreshMCPTools = noop;
	reload = noop;
	setActiveToolsByName = noop;
	setClientBridge = noop;
	setMcpServerInstructionsSource = noop;
	setPlanModeState = noop;
	sendCustomMessage = noop;
	sendUserMessage = noop;
	compact = noop;

	async dispose(): Promise<void> {
		this.disposed = true;
		for (const dispose of this.#disposers) dispose();
		await this.sessionManager.close();
	}

	result(): CreateAgentSessionResult {
		return { session: this, setToolUIContext: () => {} } as unknown as CreateAgentSessionResult;
	}
}

/**
 * Close one direction of the in-memory transport. `ndJsonStream` acquires a transient writer per message, so right
 * after the final response the writer-release is still a queued microtask; closing while it is held rejects and
 * leaves the peer's readable open, hanging `connection.closed`. Wait (bounded) for the lock to clear first.
 */
async function closeTransport(writable: WritableStream<unknown>): Promise<void> {
	for (let i = 0; i < 100 && writable.locked; i++) {
		await new Promise<void>(resolve => setImmediate(resolve));
	}
	await Promise.allSettled([writable.close()]);
}

/** Runs a protocol-mode startup and returns what `observe` saw when the mode began. */
async function observeProtocolStartup<T>(
	mode: "rpc" | "rpc-ui" | "acp",
	settings: Settings,
	observe: () => T,
): Promise<T> {
	let observed: T | undefined;
	const stop = () => {
		observed = observe();
		throw new Error(STOP);
	};
	await expect(
		runRootCommand({ ...BASE_ARGS, mode, noTools: true, noExtensions: true, sessionDir: startupDir.path() }, [], {
			discoverAuthStorage: async () => startupAuthStorage,
			settings,
			createAgentSession: async () => stop(),
			runAcpMode: async () => stop(),
		}),
	).rejects.toThrow(STOP);
	if (observed === undefined) throw new Error("Expected protocol mode to start");
	return observed;
}

const writeScope = (dir: string, selector: string) =>
	Bun.write(path.join(dir, ".omp/config.yml"), `enabledModels:\n  - ${selector}\n`);

/** An ACP launch from a temp cwd whose `.omp` scope enables `launchSelector`, with runtime credentials `keys`. */
async function acpLaunch(launchSelector: string | undefined, keys: Record<string, string>) {
	const dirs = [TempDir.createSync("omp-acp-launch-")];
	const launch = dirs[0];
	if (launchSelector) await writeScope(launch.path(), launchSelector);
	const settings = await Settings.loadIsolated({ cwd: launch.path(), agentDir: launch.join("agent") });
	const authStorage = createInMemoryAuthStorage();
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]);
	const sessions: LazyFakeSession[] = [];
	return {
		settings,
		authStorage,
		sessions,
		/** A workspace dir, scoped to `selector` when given. */
		async workspace(selector?: string): Promise<string> {
			const dir = TempDir.createSync("omp-acp-workspace-");
			dirs.push(dir);
			if (selector) await writeScope(dir.path(), selector);
			return dir.path();
		},
		fake(cwd: string, options?: CreateAgentSessionOptions): CreateAgentSessionResult {
			const session = new LazyFakeSession(cwd, options);
			sessions.push(session);
			return session.result();
		},
		/** Runs ACP mode with `rawArgs` until `runAcpMode` throws STOP. */
		run(
			rawArgs: string[],
			deps: Pick<RunRootCommandDependencies, "createAgentSession" | "runAcpMode">,
		): Promise<void> {
			const args = { ...parseArgs(rawArgs), mode: "acp" as const, offline: true, noExtensions: true };
			return runRootCommand({ ...args, sessionDir: launch.join("sessions") }, rawArgs, {
				discoverAuthStorage: async () => authStorage,
				settings,
				...deps,
			});
		},
		async [Symbol.asyncDispose]() {
			for (const session of sessions) if (!session.disposed) await session.dispose();
			authStorage.close();
			settings.cancelPendingSaves();
			for (const dir of dirs) dir.removeSync();
		},
	};
}

describe("ACP lazy startup", () => {
	it("applies schema defaults for ACP background jobs", async () => {
		const settings = Settings.isolated();
		const observed = await observeProtocolStartup("acp", settings, () => ({
			asyncMaxJobs: cfgAsyncMaxJobs.get(settings),
		}));
		expect(observed).toEqual({
			asyncMaxJobs: 100,
		});
	});

	// #3207: protocol-host runtime overrides clobbered explicitly configured values with the schema default.
	it("honors explicit host-defaulted and todo settings for protocol hosts", async () => {
		const explicit: Record<string, unknown> = {
			"task.isolation.enabled": true,
			"isolation.backend": "rcopy",
			"task.isolation.apply": false,
			"task.isolation.merge": "branch",
			"task.isolation.commits": "ai",
			"task.eager": "always",
			"task.batch": false,
			"task.maxConcurrency": 4,
			"task.maxRecursionDepth": 5,
			"task.disabledAgents": ["scout"],
			"task.agentModelOverrides": { task: "claude-sonnet-4-20250514" },
			"task.agentAdvisor": { task: "on" },
			"memory.backend": "local",
			"memories.enabled": true,
			"advisor.enabled": true,
			"advisor.syncBacklog": "5",
			"advisor.immuneTurns": 7,
			"todo.enabled": false,
			"todo.reminders": false,
			"todo.eager": "always",
			"async.maxJobs": 7,
		};
		for (const mode of ["rpc", "rpc-ui", "acp"] as const) {
			const settings = Settings.isolated(explicit);
			const observed = await observeProtocolStartup(mode, settings, () => {
				const values: Record<string, unknown> = {};
				for (const key in explicit) {
					const setting = lookup(key);
					if (!setting) throw new Error(`Unknown setting: ${key}`);
					values[key] = setting.get(settings);
				}
				return values;
			});
			expect(observed).toEqual(explicit);
		}
	});

	it("answers initialize before creating the first AgentSession", async () => {
		const clientToAgent = new TransformStream();
		const agentToClient = new TransformStream();
		let createCalls = 0;
		const creationStarted = Promise.withResolvers<void>();
		const blockedCreation = Promise.withResolvers<CreateAgentSessionResult>();
		const agentConnection = new ClientSideConnection(
			() => new TestClient(),
			ndJsonStream(clientToAgent.writable, agentToClient.readable),
		);
		const serverConnection = createAcpConnection(
			ndJsonStream(agentToClient.writable, clientToAgent.readable),
			async cwd => {
				creationStarted.resolve();
				createCalls++;
				return createCalls === 1 ? await blockedCreation.promise : new LazyFakeSession(cwd).result();
			},
		);
		try {
			const initialized = await agentConnection.initialize({ protocolVersion: 1, clientCapabilities: {} });
			expect(initialized.protocolVersion).toBe(1);
			expect(createCalls).toBe(0);

			const newSession = agentConnection.newSession({ cwd: "/tmp/acp-lazy-startup", mcpServers: [] });
			await creationStarted.promise;
			expect(createCalls).toBe(1);
			blockedCreation.resolve(new LazyFakeSession("/tmp/acp-lazy-startup").result());
			expect((await newSession).sessionId).toEqual(expect.any(String));
		} finally {
			await closeTransport(clientToAgent.writable);
			await closeTransport(agentToClient.writable);
			await Promise.allSettled([agentConnection.closed, serverConnection.closed]);
		}
	});

	it("publishes a disk-edited model scope to existing and new ACP sessions", async () => {
		const replacement = "openrouter/deepseek/deepseek-chat";
		await using acp = await acpLaunch(undefined, { openrouter: "test-key" });
		const cwd = await acp.workspace();
		const config = path.join(acp.settings.getAgentDir(), "config.yml");
		await Bun.write(config, `enabledModels:\n  - ${OPENROUTER}\n`);
		await acp.settings.reloadFromDisk();

		await expect(
			acp.run(["--no-tools"], {
				runAcpMode: async createSession => {
					const clientToAgent = new TransformStream();
					const agentToClient = new TransformStream();
					const updated = Promise.withResolvers<SessionNotification>();
					const client = new TestClient();
					client.sessionUpdate = async notification => {
						if (notification.update.sessionUpdate === "config_option_update") updated.resolve(notification);
					};
					const connection = new ClientSideConnection(
						() => client,
						ndJsonStream(clientToAgent.writable, agentToClient.readable),
					);
					const server = createAcpConnection(
						ndJsonStream(agentToClient.writable, clientToAgent.readable),
						createSession,
					);
					try {
						await connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
						const params = { cwd, mcpServers: [] };
						const opened = await connection.newSession(params);
						const modelOption = (response: Pick<typeof opened, "configOptions">) =>
							response.configOptions?.find(option => option.id === "model");
						expect(modelOption(opened)).toMatchObject({
							currentValue: OPENROUTER,
							options: [expect.objectContaining({ value: OPENROUTER })],
						});

						await Bun.write(config, `enabledModels:\n  - ${replacement}\n`);
						const notification = await updated.promise;
						expect(notification.sessionId).toBe(opened.sessionId);
						if (notification.update.sessionUpdate !== "config_option_update")
							throw new Error("Missing config update");
						const replacementOptions = [expect.objectContaining({ value: replacement })];
						expect(modelOption(notification.update)).toMatchObject({
							currentValue: OPENROUTER,
							options: replacementOptions,
						});
						const switched = await connection.setSessionConfigOption({
							sessionId: opened.sessionId,
							configId: "model",
							value: replacement,
						});
						expect(modelOption(switched)?.currentValue).toBe(replacement);
						expect(modelOption(await connection.newSession(params))?.options).toEqual(replacementOptions);
					} finally {
						await closeTransport(clientToAgent.writable);
						await closeTransport(agentToClient.writable);
						await Promise.allSettled([connection.closed, server.closed]);
					}
					throw new Error(STOP);
				},
			}),
		).rejects.toThrow(STOP);
	}, 15_000);

	it.each([false, true])("uses the workspace scope unless --models is explicit (%s)", async explicit => {
		const workspaceSelector = "openrouter/deepseek/deepseek-chat";
		await using acp = await acpLaunch(OPENROUTER, {
			openrouter: "test-key",
			...(explicit ? {} : { anthropic: "other-provider-key" }),
		});
		const workspace = await acp.workspace(workspaceSelector);
		const rawArgs = explicit ? ["--models", OPENROUTER] : ["--api-key", "workspace-cli-key"];
		await expect(
			acp.run(rawArgs, {
				createAgentSession: async options => acp.fake(workspace, options),
				runAcpMode: async createSession => {
					if (!explicit) {
						const other = await acp.workspace("anthropic/claude-sonnet-4-5");
						await expect(createSession(other)).rejects.toThrow("bound to openrouter, not anthropic");
						expect(await acp.authStorage.keys.get("anthropic")).toBe("other-provider-key");
					}
					await createSession(workspace);
					throw new Error(STOP);
				},
			}),
		).rejects.toThrow(STOP);
		const created = acp.sessions[0];
		if (!created?.model) throw new Error("Expected ACP startup model");
		const selector = explicit ? OPENROUTER : workspaceSelector;
		expect(formatModelString(created.model)).toBe(selector);
		if (!explicit) expect(await acp.authStorage.keys.get(created.model.provider)).toBe("workspace-cli-key");
		const scoped = () => created.scopedModels.map(entry => formatModelString(entry.model));
		expect(scoped()).toEqual([selector]);

		cfgEnabledModels.override(created.settings, explicit ? [] : [OPENROUTER]);
		const tick = Promise.withResolvers<void>();
		setImmediate(tick.resolve);
		await tick.promise;
		expect(scoped()).toEqual([OPENROUTER]);
	});

	it.each([
		[":high", "high"],
		["", "low"],
	])("seeds a workspace session's thinking level only when --model%s sets none", async (suffix, expected) => {
		await using acp = await acpLaunch(undefined, { openrouter: "test-key" });
		const workspace = await acp.workspace(`${OPENROUTER}:low`);
		let thinkingLevel: string | undefined;
		await expect(
			acp.run(["--model", `${OPENROUTER}${suffix}`], {
				createAgentSession: async options => {
					thinkingLevel = options?.thinkingLevel;
					return acp.fake(workspace);
				},
				runAcpMode: async createSession => {
					await createSession(workspace);
					throw new Error(STOP);
				},
			}),
		).rejects.toThrow(STOP);
		expect(thinkingLevel).toBe(expected);
	});

	it("binds --api-key to the launch scope provider without a stored credential", async () => {
		await using acp = await acpLaunch(OPENROUTER, { anthropic: "own-anthropic-key" });
		const other = await acp.workspace("anthropic/claude-sonnet-4-5");
		const match = await acp.workspace(OPENROUTER);
		await expect(
			acp.run(["--api-key", "fake-launch-key"], {
				createAgentSession: async options => acp.fake(match, { model: options?.model }),
				runAcpMode: async createSession => {
					await expect(createSession(other)).rejects.toThrow("bound to openrouter, not anthropic");
					expect(await acp.authStorage.keys.get("anthropic")).toBe("own-anthropic-key");
					await createSession(match);
					throw new Error(STOP);
				},
			}),
		).rejects.toThrow(STOP);
		const model = acp.sessions[0]?.model;
		expect(model && formatModelString(model)).toBe(OPENROUTER);
		expect(await acp.authStorage.keys.get("openrouter")).toBe("fake-launch-key");
	});

	it("opens a workspace without a scope on its own default once --api-key is bound", async () => {
		await using acp = await acpLaunch(OPENROUTER, { anthropic: "own-anthropic-key" });
		const plain = await acp.workspace();
		// Stands in for the SDK's own default-role resolution in a workspace without a startup model.
		let workspaceDefault: Model | undefined;
		await expect(
			acp.run(["--api-key", "fake-launch-key"], {
				createAgentSession: async options => acp.fake(plain, { model: options?.model ?? workspaceDefault }),
				runAcpMode: async createSession => {
					workspaceDefault = TEST_MODEL;
					await expect(createSession(plain)).rejects.toThrow("bound to openrouter, not anthropic");
					workspaceDefault = getBundledModel("openrouter", "z-ai/glm-4.7");
					await createSession(plain);
					throw new Error(STOP);
				},
			}),
		).rejects.toThrow(STOP);
		expect(acp.sessions.map(session => session.disposed)).toEqual([true, false]);
		const model = acp.sessions[1]?.model;
		expect(model && formatModelString(model)).toBe(OPENROUTER);
		expect(await acp.authStorage.keys.get("openrouter")).toBe("fake-launch-key");
		expect(await acp.authStorage.keys.get("anthropic")).toBe("own-anthropic-key");
	});

	it("refuses --api-key at launch when neither a model nor the launch scope names its provider", async () => {
		await using acp = await acpLaunch(undefined, { openrouter: "own-openrouter-key" });
		const workspace = await acp.workspace(OPENROUTER);
		const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new Error(`exit ${code}`);
		}) as typeof process.exit);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		let opened = false;
		try {
			await expect(
				acp.run(["--api-key", "fake-launch-key"], {
					createAgentSession: async () => {
						throw new Error("session constructed");
					},
					runAcpMode: async createSession => {
						opened = true;
						await createSession(workspace);
						throw new Error("ACP mode started");
					},
				}),
			).rejects.toThrow("exit 1");
			expect(stderr.mock.calls.map(call => String(call[0])).join("")).toContain("--api-key requires a model");
			expect(opened).toBe(false);
			expect(await acp.authStorage.keys.get("openrouter")).toBe("own-openrouter-key");
		} finally {
			exit.mockRestore();
			stderr.mockRestore();
		}
	});

	it("applies CLI runtime API keys after ACP lazy session creation resolves extension models", async () => {
		using tempDir = TempDir.createSync("omp-acp-lazy-api-key-");
		const cwd = tempDir.path();
		await Bun.write(
			path.join(cwd, "runtime-provider.ts"),
			`export default function(pi) {
	pi.registerProvider("runtime-provider", {
		baseUrl: "https://runtime.example.com/v1",
		apiKey: "extension-key",
		api: "openai-completions",
		models: [{
			id: "runtime-model",
			name: "Runtime Model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		}],
	});
}
`,
		);
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		let options: CreateAgentSessionOptions = {};
		try {
			const args: Args = {
				...BASE_ARGS,
				mode: "acp",
				apiKey: "cli-runtime-key",
				sessionDir: cwd,
				extensions: [path.join(cwd, "runtime-provider.ts")],
				model: "runtime-provider/runtime-model",
			};
			const stopped = runRootCommand(args, [], {
				discoverAuthStorage: async () => authStorage,
				createAgentSession: sessionOptions => {
					options = sessionOptions ?? {};
					const rootPath = options.cwd ?? cwd;
					return createAgentSession({
						...options,
						workspaceTree: options.workspaceTree ?? {
							rootPath,
							rendered: ".\n",
							truncated: false,
							totalLines: 1,
							agentsMdFiles: [],
						},
					});
				},
				settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
				runAcpMode: async createAcpSession => {
					session = (await createAcpSession(cwd)).session;
					throw new Error(STOP);
				},
			});
			await expect(stopped).rejects.toThrow(STOP);
			if (!session?.model) throw new Error("Expected extension model to resolve");
			expect(session.model.provider).toBe("runtime-provider");
			expect(await session.modelRegistry.getApiKey(session.model)).toBe("cli-runtime-key");
			expect(options.hasUI).toBe(false);
			expect(options.deferUsageReserveConfirmation).toBe(true);
			await session.dispose();
		} finally {
			authStorage.close();
		}
	}, 15_000);
});
