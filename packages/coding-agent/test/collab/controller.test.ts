/**
 * Contract: `CollabController` owns hosting for one interactive process.
 * `collab.autoStart` installs a room before extension hooks run and retains
 * dialogs raised before the relay connects; the registry sees one entry per
 * process keyed by a stable instance ID with an increasing generation; a
 * session switch revokes the old room before its successor is published; and
 * the published access level caps what `omp collab link` can obtain.
 *
 * Real CollabHost/CollabSocket run over the in-memory relay; publication is
 * redirected into a temp dir via a spy on `publishCollabHost`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CollabController } from "@oh-my-pi/pi-coding-agent/collab/controller";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost, CollabHostStoppedError } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { cfgCollabAutoStart } from "@oh-my-pi/pi-coding-agent/collab/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { CfgProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/cfg-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	cfgMarketplaceAutoUpdate,
	cfgStartupChangelogMode,
	cfgStartupCheckUpdate,
	cfgStartupSetupWizard,
	cfgStartupShowSplash,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import { stopPendingStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as utils from "@oh-my-pi/pi-utils";
import { getProjectDir, isInteractiveHost, postmortem, setInteractiveHost, setProjectDir } from "@oh-my-pi/pi-utils";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { AppFrame } from "../../src/modes/interactive/frame";
import { Shell } from "../../src/ui/shell/shell";
import { initTheme } from "../../src/ui/theme/service";
import { hostContext, joinWelcomed, RELAY_URL, runDeferred, sessionHeader } from "../helpers/tcodingagen21";
import { createTestSession, type TestSessionContext } from "../utilities";
import { FakeWebSocket, installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const ENV_KEYS = ["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE"] as const;
const originalEnv = ENV_KEYS.map(key => [key, process.env[key]] as const);
const WEB_URL = "https://collab.example";
const CWD = "/tmp/collab-controller-test";

interface ControllerContextState {
	sessionId: string;
	transition?: Promise<void>;
	transitionWaited?: () => void;
	settings: Settings;
	showStatus: string[];
	/** Resolves with the first status message the controller shows. */
	firstStatus: PromiseWithResolvers<string>;
	sessionChangeCallbacks: Set<() => void>;
	/** Persistence-notice observers registered by the controller under test. */
	sessionMoveCallbacks: Set<() => void>;
	/** Each resolves when a host clears its status-line segment (tore down). */
	tornDown: (() => void)[];
	prompts: string[];
	/** Each resolves when a guest prompt is forwarded. */
	prompted: (() => void)[];
}

/** Minimal InteractiveModeContext for a controller: settings, a mutable session identity, and observable seams. */
function makeControllerContext(over: { autoStart?: "off" | "view" | "control"; relayUrl?: string } = {}) {
	const state: ControllerContextState = {
		sessionId: `sess-${crypto.randomUUID()}`,
		settings: Settings.isolated({
			"collab.autoStart": over.autoStart ?? "off",
			"collab.relayUrl": over.relayUrl ?? RELAY_URL,
			"collab.webUrl": WEB_URL,
		}),
		showStatus: [],
		firstStatus: Promise.withResolvers(),
		sessionChangeCallbacks: new Set(),
		sessionMoveCallbacks: new Set(),
		tornDown: [],
		prompts: [],
		prompted: [],
	};
	const ctx = hostContext({
		settings: state.settings,
		sessionManager: {
			getSessionId: () => state.sessionId,
			getCwd: () => CWD,
			snapshotForReplication: () => ({ header: sessionHeader(state.sessionId, CWD), entries: [] }),
			onPersistenceNotice: (cb: () => void) => {
				state.sessionMoveCallbacks.add(cb);
				return () => state.sessionMoveCallbacks.delete(cb);
			},
		},
		session: {
			get isSessionTransitioning() {
				return state.transition !== undefined;
			},
			waitForSessionTransition: async () => {
				state.transitionWaited?.();
				await state.transition;
			},
			sessionName: "controller-test",
			model: { provider: "test-provider", id: "test-model" },
			promptCustomMessage: async (message: { content: unknown }) => {
				state.prompts.push(String(message.content));
				state.prompted.shift()?.();
			},
			registerSessionChangeCallback: (cb: () => void) => {
				state.sessionChangeCallbacks.add(cb);
				return () => state.sessionChangeCallbacks.delete(cb);
			},
		},
		composer: { setText: () => {}, clearDraft: () => {} },
		statusLine: {
			setCollabStatus: (status: unknown) => {
				if (status === null) state.tornDown.shift()?.();
			},
		},
		showStatus: (message: string) => {
			state.showStatus.push(message);
			state.firstStatus.resolve(message);
		},
	});
	return { ctx, state };
}

/** Simulate AgentSession adopting a new session id: mutate, then notify. */
function switchSession(state: ControllerContextState, sessionId = `sess-next-${crypto.randomUUID()}`): void {
	state.sessionId = sessionId;
	for (const cb of state.sessionChangeCallbacks) cb();
}

/** The session moved to a sibling file (open in another omp): re-id, then a persistence notice only. */
function moveSessionFile(state: ControllerContextState): void {
	state.sessionId = `sess-moved-${crypto.randomUUID()}`;
	for (const cb of state.sessionMoveCallbacks) cb();
}

/** Join `host`'s room as a writer; resolves after `welcome`. */
const joinAsWriter = (host: CollabHost, onFrame?: (frame: CollabFrame) => void) =>
	joinWelcomed(host.link, { name: "writer", onFrame });

/** Resolves once the background start has published `calls` times and every publication finished. */
async function settled(calls: number): Promise<void> {
	while (publishSpy.mock.calls.length < calls) {
		const waiter = Promise.withResolvers<void>();
		publishWaiters.push(waiter.resolve);
		await waiter.promise;
	}
	await Promise.all(publishSpy.mock.results.map(result => result.value));
}

let tmp: string;
let publishSpy: Mock<typeof registry.publishCollabHost>;
let controller: CollabController | undefined;
const publishWaiters: (() => void)[] = [];
let capturedSockets: FakeWebSocket[] = [];
let savedInteractiveHost: boolean;

beforeEach(async () => {
	savedInteractiveHost = isInteractiveHost();
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collabctl-"));
	utils.setAgentDir(path.join(tmp, "agent"));
	installInMemoryRelay();
	spyOn(utils, "getConfigRootDir").mockReturnValue(tmp);
	capturedSockets = [];
	globalThis.WebSocket = class extends FakeWebSocket {
		constructor(url: string) {
			super(url);
			capturedSockets.push(this);
		}
	} as unknown as typeof WebSocket;
	const real = registry.publishCollabHost;
	publishSpy = spyOn(registry, "publishCollabHost").mockImplementation((source, options) => {
		const publication = real(source, { ...options, dir: tmp });
		for (const wake of publishWaiters.splice(0)) wake();
		return publication;
	});
	controller = undefined;
});

afterEach(async () => {
	await runDeferred();
	await controller?.shutdown("test cleanup").catch(() => {});
	uninstallInMemoryRelay();
	vi.restoreAllMocks();
	setInteractiveHost(savedInteractiveHost);
	// `runRootCommand` registers the CLI's extension roots process-wide.
	clearOmpExtensionCliRoots();
	for (const [key, value] of originalEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	utils.__resetDirsFromEnvForTests();
	// InteractiveMode and the CLI open process-wide databases under tmp/agent; Windows cannot delete open files.
	AgentStorage.close();
	HistoryStorage.close();
	closeSessionIndex();
	closeModelCache();
	await fs.rm(tmp, { recursive: true, force: true });
});

const hosts = () => registry.listCollabHosts({ dir: tmp });
const resolveLink = (access: "view" | "control") =>
	registry.resolveCollabHostLink(controller!.instanceId, access, { dir: tmp });

function closeHostTransport(): void {
	const socket = capturedSockets.find(s => s.role === "host");
	if (!socket) throw new Error("host transport socket was never created");
	socket.onclose?.({ code: 4001, reason: "room closed" });
}

/** Park every goodbye drain until the returned release runs. */
function holdFlush(): () => void {
	const drain = Promise.withResolvers<void>();
	const flush = spyOn(CollabSocket.prototype, "flush").mockImplementation(() => drain.promise);
	return () => {
		drain.resolve();
		flush.mockRestore();
	};
}

/** Hold session hooks open; `waiting` resolves once the controller waits on them, `release` settles on `sessionId`. */
function holdTransition(state: ControllerContextState) {
	const gate = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	state.transition = gate.promise;
	state.transitionWaited = waiting.resolve;
	return {
		waiting: waiting.promise,
		release(sessionId = state.sessionId) {
			state.sessionId = sessionId;
			state.transition = undefined;
			gate.resolve();
		},
	};
}

/** A controller with `autoStart` applied and its first room published. */
async function autoStarted(autoStart: "view" | "control" = "control") {
	const { ctx, state } = makeControllerContext({ autoStart });
	controller = new CollabController(ctx);
	controller.autoStart();
	await settled(1);
	const host = ctx.collabHost;
	if (!host) throw new Error("auto-start did not install a host");
	return { ctx, state, host, controller };
}

const autoStartFailures = (state: ControllerContextState) => state.showStatus.filter(m => /auto-start failed/.test(m));

describe("interactive collaboration startup", () => {
	let activeSettings: Settings;
	let testSession: TestSessionContext;
	let mode: InteractiveMode | undefined;
	let originalProject: string;
	const remoteHosts: CollabHost[] = [];

	beforeEach(async () => {
		originalProject = getProjectDir();
		setProjectDir(tmp);
		resetSettingsForTest();
		initTheme();
		activeSettings = await Settings.init({ inMemory: true, cwd: tmp });
		cfgStartupCheckUpdate.override(activeSettings, false);
		cfgStartupChangelogMode.override(activeSettings, "hidden");
		cfgStartupSetupWizard.override(activeSettings, false);
		cfgStartupShowSplash.override(activeSettings, false);
		cfgMarketplaceAutoUpdate.override(activeSettings, "off");
		testSession = await createTestSession({
			settingsOverrides: { "collab.autoStart": "view", "collab.relayUrl": RELAY_URL, "collab.webUrl": WEB_URL },
		});
		mode = undefined;
	});

	afterEach(async () => {
		await mode?.collabGuest?.leave("test cleanup").catch(() => {});
		for (const remote of remoteHosts.splice(0)) await remote.stop("test cleanup");
		await mode?.collabController.shutdown("test cleanup").catch(() => {});
		mode?.stop();
		stopPendingStartupComposer();
		await testSession.cleanup();
		vi.restoreAllMocks();
		resetSettingsForTest();
		setProjectDir(originalProject);
	});

	async function initMode(columns = 80, rows = 24, autoStartCollab?: boolean): Promise<InteractiveMode> {
		const frame = new AppFrame({
			version: "test",
			shape: "box",
			quiet: true,
			terminal: { driver: memoryTerminal({ columns, rows }).options, native: false },
		});
		mode = new InteractiveMode(testSession.session, "test", undefined, undefined, undefined, undefined, frame);
		await mode.init({ suppressWelcomeIntro: true, autoStartCollab });
		return mode;
	}

	async function startRemote(): Promise<CollabHost> {
		const remote = new CollabHost(makeControllerContext().ctx);
		remoteHosts.push(remote);
		await remote.start(RELAY_URL);
		return remote;
	}

	const ownHosts = async (local: InteractiveMode) =>
		(await hosts()).filter(h => h.instanceId === local.collabController.instanceId);

	function observeGuestExit() {
		const quit = spyOn(postmortem, "quit").mockResolvedValue(undefined);
		const stdout = spyOn(process.stdout, "write");
		const stderr = spyOn(process.stderr, "write");
		return (code: 0 | 1, notice: string) => {
			expect(quit).toHaveBeenCalledTimes(1);
			expect(quit).toHaveBeenCalledWith(code);
			expect(code === 0 ? stdout : stderr).toHaveBeenCalledWith(expect.stringContaining(notice));
		};
	}

	/** Run the real CLI entry over the test session; resolves with its rejection (undefined if it resolved). */
	async function runStartup(join?: string, noLocalFallback = true): Promise<unknown> {
		beginStartupComposer({
			driver: memoryTerminal({ columns: 80, rows: 24 }).options,
			version: "test",
			cache: false,
		});
		spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
		const isTTY = process.stdin.isTTY;
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		const authStorage = await AuthStorage.create(path.join(tmp, "startup-auth.db"));
		try {
			const rawArgs = ["--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
			const parsed = parseArgs(rawArgs);
			if (join) parsed.join = { link: join, noLocalFallback };
			return await runRootCommand(parsed, rawArgs, {
				settings: activeSettings,
				discoverAuthStorage: async () => authStorage,
				createAgentSession: async options => {
					if (!options?.preloadedExtensions || !options.eventBus) throw new Error("Missing startup context");
					await options.sessionManager?.close();
					return {
						session: testSession.session,
						setToolUIContext: () => {},
						extensionsResult: options.preloadedExtensions,
						eventBus: options.eventBus,
					};
				},
			}).then(
				() => undefined,
				(error: unknown) => error,
			);
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
			authStorage.close();
		}
	}

	/** A local session on disk whose auto-started room was stopped, plus a remote room to join. */
	async function prepareGuestMode() {
		testSession.sessionManager.appendMessage({ role: "user", content: "local transcript", timestamp: 0 });
		await testSession.sessionManager.ensureOnDisk();
		await testSession.sessionManager.flush();
		const localFile = testSession.sessionManager.getSessionFile()!;
		const local = await initMode(80, 24, true);
		await local.collabController.idle();
		await executeBuiltinSlashCommand("/collab stop", { ctx: local });
		return { local, remote: await startRemote(), localFile };
	}

	/** Park `local`'s next `method` call until `release`; `entered` resolves when it starts. */
	function holdNext(local: InteractiveMode, method: "renderInitialMessages" | "handleResumeSession", fail?: Error) {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const original = local[method].bind(local) as (...args: unknown[]) => Promise<void>;
		const spy = spyOn(local, method).mockImplementationOnce((async (...args: unknown[]) => {
			entered.resolve();
			await gate.promise;
			if (fail) throw fail;
			if (method === "handleResumeSession") await original(...args);
		}) as never);
		return { entered: entered.promise, release: gate.resolve, restore: () => spy.mockRestore() };
	}

	it("keeps renderer-only initialization local without changing the saved policy", async () => {
		const local = await initMode();
		expect(local.collabHost).toBeUndefined();
		expect(await hosts()).toEqual([]);
		expect(cfgCollabAutoStart.get(local.settings)).toBe("view");
		// Renderer-only initialization must not disable a later explicit start.
		await local.collabController.start({ access: "view" });
		expect(await hosts()).toMatchObject([{ access: "view", generation: 1 }]);
	});

	it.each(["/collab", "/join"])(
		"%s recovers a real session whose persistence failed before notifying observers",
		async command => {
			const local = await initMode(200, 60);
			await executeBuiltinSlashCommand("/collab", { ctx: local });
			const first = local.collabHost!;
			spyOn(testSession.sessionManager, "ensureOnDisk").mockRejectedValueOnce(
				new Error("injected persistence failure"),
			);
			await expect(testSession.session.newSession()).rejects.toThrow("injected persistence failure");
			expect(testSession.sessionManager.getSessionId()).not.toBe(first.sessionId);
			if (command === "/join") {
				const remote = await startRemote();
				await executeBuiltinSlashCommand(`/join ${remote.link}`, { ctx: local });
				expect(remote.participants.map(peer => peer.role)).toEqual(["host", "guest"]);
				expect(first.stopped).toBe(true);
				expect((await hosts()).map(room => room.instanceId)).toEqual([remote.instanceId]);
				return;
			}
			await executeBuiltinSlashCommand("/collab", { ctx: local });
			const replacement = local.collabHost!;
			expect(replacement).not.toBe(first);
			expect(first.stopped).toBe(true);
			expect(await hosts()).toMatchObject([{ sessionId: testSession.sessionManager.getSessionId(), generation: 2 }]);
			// The notice shows the web link without its scheme.
			const term = createTestTerminal(() => ({ main: local.shell.transcript.nodes }), { columns: 200, rows: 1000 });
			expect(term.screen().join("\n")).toContain(replacement.webLink.replace(/^https?:\/\//, ""));
			term.dispose();
			await joinAsWriter(replacement);
		},
	);

	it("mirrors a cfg:// approval prompt to a writer guest and applies the guest's answer", async () => {
		const local = await initMode(200, 60);
		const host = await local.collabController.start({ access: "control" });
		const asked = Promise.withResolvers<CollabFrame & { t: "ui-request" }>();
		const guest = await joinAsWriter(host, frame => {
			if (frame.t === "ui-request") asked.resolve(frame);
		});
		const settings = testSession.session.settings;
		const session = { settings, hasUI: true, settingsApproval: true, taskDepth: 0 } as unknown as ToolSession;
		const write = new CfgProtocolHandler().write(parseInternalUrl("cfg://advisor/enabled"), "true", { session });
		const { request } = await asked.promise;
		expect(request.title).toContain("advisor.enabled");
		guest.send({ t: "ui-response", reqId: request.reqId, value: "Allow once" });
		expect((await write).details?.cfg?.outcome).toBe("applied");
		expect(cfgAdvisorEnabled.get(settings)).toBe(true);
	});

	it("restores the local session and saved hosting policy after a default CLI join activation fails", async () => {
		const finished = new Error("finished observing failed join");
		testSession.sessionManager.appendMessage({ role: "user", content: "dedicated local transcript", timestamp: 0 });
		await testSession.sessionManager.ensureOnDisk();
		await testSession.sessionManager.flush();
		const localFile = testSession.sessionManager.getSessionFile();
		const remote = await startRemote();
		const render = InteractiveMode.prototype.renderInitialMessages;
		spyOn(InteractiveMode.prototype, "renderInitialMessages").mockImplementation(async function (
			this: InteractiveMode,
			options,
		) {
			if (this.sessionManager.getHeader()?.parentSession === remote.sessionId) {
				throw new Error("dedicated replica rendering failed");
			}
			await render.call(this, options);
		});
		spyOn(InteractiveMode.prototype, "getUserInput").mockImplementation(async function (this: InteractiveMode) {
			mode = this;
			await this.collabController.idle();
			expect(this.sessionManager.getSessionFile()).toBe(localFile);
			expect(this.session.messages).toMatchObject([{ role: "user", content: "dedicated local transcript" }]);
			expect(await ownHosts(this)).toMatchObject([{ access: "view", generation: 1 }]);
			await this.session.newSession();
			await this.collabController.idle();
			expect(await ownHosts(this)).toMatchObject([
				{ access: "view", generation: 2, sessionId: this.sessionManager.getSessionId() },
			]);
			throw finished;
		});
		expect(await runStartup(remote.link, false)).toBe(finished);
	});

	it("does not open a local prompt when the relay refuses a dedicated CLI join", async () => {
		const remote = await startRemote();
		globalThis.WebSocket = class extends FakeWebSocket {
			constructor(url: string) {
				super(url);
				if (this.role === "guest") queueMicrotask(() => this.closeFatal());
			}
		} as unknown as typeof WebSocket;
		const input = spyOn(InteractiveMode.prototype, "getUserInput").mockRejectedValue(
			new Error("unexpected local prompt"),
		);
		const expectExit = observeGuestExit();
		expect(await runStartup(remote.link)).toBeUndefined();
		expectExit(1, "Failed to join collab session: room closed");
		expect(input).not.toHaveBeenCalled();
		expect((await hosts()).map(room => room.instanceId)).toEqual([remote.instanceId]);
	});

	it("fails a dedicated CLI join without opening or publishing a local session", async () => {
		const remote = await startRemote();
		const render = InteractiveMode.prototype.renderInitialMessages;
		spyOn(InteractiveMode.prototype, "renderInitialMessages").mockImplementation(async function (
			this: InteractiveMode,
			options,
		) {
			mode = this;
			if (this.sessionManager.getHeader()?.parentSession === remote.sessionId) {
				throw new Error("dedicated replica rendering failed");
			}
			await render.call(this, options);
		});
		const input = spyOn(InteractiveMode.prototype, "getUserInput").mockRejectedValue(
			new Error("unexpected local prompt"),
		);
		const expectExit = observeGuestExit();
		expect(await runStartup(remote.link)).toBeUndefined();
		expectExit(1, "Failed to join collab session: dedicated replica rendering failed");
		expect(input).not.toHaveBeenCalled();
		expect((await hosts()).map(room => room.instanceId)).toEqual([remote.instanceId]);
	});

	it("saves the dedicated guest's draft and exits 1 when the host retires its room", async () => {
		const remote = await startRemote();
		const draft = "Unsent guest prompt";
		spyOn(InteractiveMode.prototype, "getUserInput").mockImplementation(async function (this: InteractiveMode) {
			mode = this;
			expect(this.sessionManager.getHeader()?.parentSession).toBe(remote.sessionId);
			this.composer.setText(draft);
			await remote.stop("room retired");
			return Promise.withResolvers<never>().promise;
		});
		const expectExit = observeGuestExit();
		expect(await runStartup(remote.link)).toBeUndefined();
		expectExit(1, "Collab session ended (room retired)");
		expect(await testSession.sessionManager.consumeDraft()).toBe(draft);
		expect(testSession.sessionManager.getHeader()?.parentSession).toBe(remote.sessionId);
		expect(await hosts()).toEqual([]);
	});

	it.each(["welcome", "snapshot"] as const)("exits 0 on /leave while the initial %s is pending", async phase => {
		const remote = await startRemote();
		const waiting = Promise.withResolvers<InteractiveMode>();
		const releaseSnapshot = Promise.withResolvers<void>();
		const render = InteractiveMode.prototype.renderInitialMessages;
		spyOn(InteractiveMode.prototype, "renderInitialMessages").mockImplementation(async function (
			this: InteractiveMode,
			options,
		) {
			mode = this;
			if (phase === "snapshot" && this.sessionManager.getHeader()?.parentSession === remote.sessionId) {
				waiting.resolve(this);
				await releaseSnapshot.promise;
			}
			await render.call(this, options);
		});
		if (phase === "welcome") {
			globalThis.WebSocket = class extends FakeWebSocket {
				override send(data: Uint8Array): void {
					if (this.role === "guest" && mode) {
						// Hold the hello so no welcome can arrive before the user leaves.
						waiting.resolve(mode);
						return;
					}
					super.send(data);
				}
			} as unknown as typeof WebSocket;
		}
		const leave = CollabGuestLink.prototype.leave;
		spyOn(CollabGuestLink.prototype, "leave").mockImplementation(function (this: CollabGuestLink, reason) {
			const leaving = leave.call(this, reason);
			releaseSnapshot.resolve();
			return leaving;
		});

		const input = spyOn(InteractiveMode.prototype, "getUserInput").mockRejectedValue(
			new Error("unexpected prompt after cancelled join"),
		);
		const expectExit = observeGuestExit();
		const running = runStartup(remote.link);
		try {
			const local = await Promise.race([
				waiting.promise,
				running.then(error => {
					throw error ?? new Error("guest exited before joining");
				}),
			]);
			await executeBuiltinSlashCommand("/leave", { ctx: local });
			expect(await running).toBeUndefined();
			expectExit(0, "Left collab session (left)");
			expect(input).not.toHaveBeenCalled();
			expect((await hosts()).map(room => room.instanceId)).toEqual([remote.instanceId]);
		} finally {
			releaseSnapshot.resolve();
		}
	});

	it("exits 0 on /leave without resuming or hosting a local session", async () => {
		const remote = await startRemote();
		const input = spyOn(InteractiveMode.prototype, "getUserInput").mockImplementation(async function (
			this: InteractiveMode,
		) {
			mode = this;
			await executeBuiltinSlashCommand("/leave", { ctx: this });
			return Promise.withResolvers<never>().promise;
		});
		const expectExit = observeGuestExit();
		expect(await runStartup(remote.link)).toBeUndefined();
		expectExit(0, "Left collab session (left)");
		expect(input).toHaveBeenCalledTimes(1);
		expect(testSession.sessionManager.getHeader()?.parentSession).toBe(remote.sessionId);
		expect((await hosts()).map(room => room.instanceId)).toEqual([remote.instanceId]);
	});

	it.each(["hooks", "replay", "cleanup rejection"] as const)(
		"withdraws an early host before terminal teardown when startup fails during %s",
		async failurePoint => {
			const startupFailure = new Error("injected startup failure");
			let earlyHost: CollabHost | undefined;
			let atTerminalStop: { host: CollabHost | undefined; transportOpen: boolean } | undefined;
			// The terminal teardown is the shell stopping (its driver restores the terminal).
			const stopShell = Shell.prototype.stop;
			spyOn(Shell.prototype, "stop").mockImplementation(function (this: Shell) {
				atTerminalStop = {
					host: mode?.collabHost,
					transportOpen: capturedSockets.some(socket => socket.readyState !== FakeWebSocket.CLOSED),
				};
				return stopShell.call(this);
			});
			spyOn(InteractiveMode.prototype, "initHooksAndCustomTools").mockImplementation(async function (
				this: InteractiveMode,
			) {
				mode = this;
				// Ordinary init still installs the host before invoking startup hooks.
				earlyHost = this.collabHost!;
				await this.collabController.idle();
				expect(await hosts()).toMatchObject([{ access: "view" }]);
				if (failurePoint === "cleanup rejection") {
					const stop = earlyHost.stop.bind(earlyHost);
					spyOn(earlyHost, "stop").mockImplementation(async reason => {
						await stop(reason);
						throw new Error("injected cleanup failure");
					});
				}
				if (failurePoint !== "replay") throw startupFailure;
			});
			if (failurePoint === "replay") {
				spyOn(InteractiveMode.prototype, "renderInitialMessages").mockRejectedValue(startupFailure);
			}
			expect(await runStartup()).toBe(startupFailure);
			expect(atTerminalStop).toEqual({ host: undefined, transportOpen: false });
			expect(earlyHost?.ending).toBe(true);
			expect(await hosts()).toEqual([]);
		},
	);

	it("does not restart a stopped host when join fails before replica activation", async () => {
		const { local, remote, localFile } = await prepareGuestMode();
		const failure = new Error("transport setup failed");
		spyOn(CollabSocket.prototype, "connect").mockImplementationOnce(() => {
			throw failure;
		});
		await expect(new CollabGuestLink(local).join(remote.link)).rejects.toBe(failure);
		await local.collabController.idle();
		expect(local.sessionManager.getSessionFile()).toBe(localFile);
		expect(await ownHosts(local)).toEqual([]);
	});

	it("keeps manual join occupancy through post-switch rendering and restores before auto-hosting", async () => {
		const { local, remote, localFile } = await prepareGuestMode();
		const render = holdNext(local, "renderInitialMessages");
		const joining = executeBuiltinSlashCommand(`/join ${remote.link}`, { ctx: local });
		await render.entered;
		await local.collabController.idle();
		expect(local.sessionManager.getSessionFile()).not.toBe(localFile);
		expect(local.collabGuest).toBeDefined();
		expect(local.collabHost).toBeUndefined();
		expect(await ownHosts(local)).toEqual([]);
		render.release();
		await joining;
		render.restore();

		await executeBuiltinSlashCommand("/leave", { ctx: local });
		await local.collabController.idle();
		expect(local.sessionManager.getSessionFile()).toBe(localFile);
		expect(local.collabGuest).toBeUndefined();
		expect(local.collabHost?.sessionId).toBe(local.sessionManager.getSessionId());
		expect(cfgCollabAutoStart.get(local.settings)).toBe("view");
	});

	it.each(["stop", "shutdown"] as const)(
		"%s during restored-session rendering invalidates automatic hosting without blocking restoration",
		async operation => {
			const { local, remote, localFile } = await prepareGuestMode();
			const guest = new CollabGuestLink(local);
			await guest.join(remote.link);
			const render = holdNext(local, "renderInitialMessages");
			const leaving = guest.leave("left");
			await render.entered;
			expect(local.sessionManager.getSessionFile()).toBe(localFile);
			expect(local.collabGuest).toBe(guest);
			await local.collabController[operation]("explicit user stop");
			render.release();
			await leaving;
			render.restore();
			await local.collabController.idle();
			expect(local.collabGuest).toBeUndefined();
			expect(local.collabHost).toBeUndefined();
			expect(cfgCollabAutoStart.get(local.settings)).toBe("view");
			if (operation === "stop") {
				await local.session.newSession();
				await local.collabController.idle();
				expect(local.collabHost?.sessionId).toBe(local.sessionManager.getSessionId());
			}
		},
	);

	it("coalesces explicit leave through held restoration and surfaces its failure without unlocking hosting", async () => {
		const { local, remote } = await prepareGuestMode();
		const guest = new CollabGuestLink(local);
		await guest.join(remote.link);
		const failure = new Error("local resume failed");
		const resume = holdNext(local, "handleResumeSession", failure);
		const outcomes: unknown[] = [];
		const record = (leaving: Promise<void>) =>
			leaving.then(
				() => outcomes.push("resolved"),
				err => outcomes.push(err),
			);
		const first = record(guest.leave("left"));
		await resume.entered;
		const second = record(guest.leave("again"));
		await Bun.sleep(0);
		expect(outcomes).toEqual([]);
		expect(local.collabGuest).toBe(guest);
		local.collabController.autoStart();
		expect(local.collabHost).toBeUndefined();
		resume.release();
		await Promise.all([first, second]);
		expect(outcomes).toEqual([failure, failure]);
		expect(local.collabGuest).toBe(guest);
		local.collabController.autoStart();
		await local.collabController.idle();
		expect(local.collabHost).toBeUndefined();
	});

	it("cancels a snapshot waiting to switch without letting late activation escape restoration", async () => {
		const { local, remote, localFile } = await prepareGuestMode();
		const switching = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const originalSwitch = local.session.switchSession.bind(local.session);
		spyOn(local.session, "switchSession").mockImplementationOnce(async (...args) => {
			switching.resolve();
			await gate.promise;
			return originalSwitch(...args);
		});
		const guest = new CollabGuestLink(local);
		const joining = guest.join(remote.link).then(
			() => "joined",
			err => err,
		);
		await switching.promise;
		let left = false;
		const leaving = guest.leave("cancelled").then(() => {
			left = true;
		});
		await Bun.sleep(0);
		expect(left).toBe(false);
		expect(local.collabGuest).toBe(guest);
		gate.resolve();
		await leaving;
		expect(await joining).toBeInstanceOf(Error);
		await local.collabController.idle();
		expect(local.sessionManager.getSessionFile()).toBe(localFile);
		expect(local.collabGuest).toBeUndefined();
		expect(local.collabHost?.sessionId).toBe(local.sessionManager.getSessionId());
	});

	it("holds guest ownership through resync and a host-goodbye restoration", async () => {
		const { local, remote, localFile } = await prepareGuestMode();
		const guest = new CollabGuestLink(local);
		let transport: CollabSocket | undefined;
		const send = CollabSocket.prototype.send;
		const capture = spyOn(CollabSocket.prototype, "send").mockImplementation(function (
			this: CollabSocket,
			frame,
			peer,
		) {
			if (typeof frame !== "string" && frame.t === "hello") transport = this;
			return send.call(this, frame, peer);
		});
		await guest.join(remote.link);
		capture.mockRestore();
		const render = holdNext(local, "renderInitialMessages");
		transport!.send({ t: "hello", proto: COLLAB_PROTO, name: "resync" });
		await render.entered;
		local.collabController.autoStart();
		await local.collabController.idle();
		expect(local.collabHost).toBeUndefined();
		expect(local.collabGuest).toBe(guest);
		render.release();
		render.restore();

		const resume = holdNext(local, "handleResumeSession");
		await remote.stop("host goodbye");
		await resume.entered;
		const leaving = guest.leave("wait for goodbye");
		expect(local.collabGuest).toBe(guest);
		expect(local.collabHost).toBeUndefined();
		await expect(local.collabController.start({ access: "control" })).rejects.toBeInstanceOf(CollabHostStoppedError);
		resume.release();
		await leaving;
		await local.collabController.idle();
		expect(local.sessionManager.getSessionFile()).toBe(localFile);
		expect(local.collabGuest).toBeUndefined();
		expect(local.collabHost?.sessionId).toBe(local.sessionManager.getSessionId());
	});

	it("does not release a replica when the void resume wrapper silently cancels restoration", async () => {
		const { local, remote, localFile } = await prepareGuestMode();
		const guest = new CollabGuestLink(local);
		await guest.join(remote.link);
		spyOn(local.session, "switchSession").mockResolvedValueOnce(false);
		const reported = Promise.withResolvers<string>();
		spyOn(local, "showError").mockImplementation(message => reported.resolve(message));
		await remote.stop("host goodbye");
		expect(await reported.promise).toContain("Local session restoration was cancelled");
		await expect(guest.leave("left")).rejects.toThrow("Local session restoration was cancelled");
		local.collabController.autoStart();
		await local.collabController.idle();
		expect(local.sessionManager.getSessionFile()).not.toBe(localFile);
		expect(local.collabGuest).toBe(guest);
		expect(local.collabHost).toBeUndefined();
	});
});

describe("CollabController", () => {
	it("auto-start installs the room synchronously and retains an early dialog for the first writer", async () => {
		const { ctx } = makeControllerContext({ autoStart: "control" });
		controller = new CollabController(ctx);
		controller.autoStart();
		// Before any await: the host accepts a mirrored dialog though the relay socket does not exist yet.
		const host = ctx.collabHost!;
		const pending = host.requestGuestUi({ kind: "select", title: "From session_start", options: ["Yes", "No"] });
		if (!pending) throw new Error("host dropped a dialog raised before the relay connected");
		await settled(1);
		expect(await hosts()).toMatchObject([
			{
				instanceId: controller.instanceId,
				generation: 1,
				access: "control",
				inputRequired: true,
				model: { provider: "test-provider", id: "test-model" },
			},
		]);
		const replayed = Promise.withResolvers<number>();
		const socket = await joinAsWriter(host, frame => {
			if (frame.t === "ui-request") replayed.resolve(frame.request.reqId);
		});
		socket.send({ t: "ui-response", reqId: await replayed.promise, value: "Yes" });
		expect(await pending).toEqual({ kind: "answered", value: "Yes" });
	});

	it("auto-start off leaves the session unhosted until the setting is enabled, then hosts the next session", async () => {
		const { ctx, state } = makeControllerContext({ autoStart: "off" });
		controller = new CollabController(ctx);
		controller.autoStart();
		expect(ctx.collabHost).toBeUndefined();
		expect(publishSpy).toHaveBeenCalledTimes(0);
		expect(state.showStatus).toEqual([]);
		// The user flips the setting in /settings, then starts a new session: no restart needed.
		cfgCollabAutoStart.override(state.settings, "control");
		switchSession(state);
		await settled(1);
		expect(await hosts()).toMatchObject([
			{ instanceId: controller.instanceId, generation: 1, sessionId: state.sessionId },
		]);
	});

	it("reports an auto-start failure without throwing into startup", async () => {
		const { ctx, state } = makeControllerContext({ autoStart: "control", relayUrl: "" });
		controller = new CollabController(ctx);
		controller.autoStart();
		expect(await state.firstStatus.promise).toMatch(/auto-start failed: No relay configured/);
		expect(ctx.collabHost).toBeUndefined();
	});

	it("rechecks guest ownership after waiting for a session transition", async () => {
		const { ctx, state } = makeControllerContext({ autoStart: "view" });
		controller = new CollabController(ctx);
		const transition = holdTransition(state);
		controller.autoStart();
		await transition.waiting;
		Object.assign(ctx, { collabGuest: new CollabGuestLink(ctx) });
		transition.release();
		await controller.idle();
		expect(ctx.collabHost).toBeUndefined();
		expect(await hosts()).toEqual([]);
	});

	it.each([
		["a session switch", switchSession],
		["a move to a new file because another omp process has it open", moveSessionFile],
	])("revokes the old room before publishing the next generation on %s", async (_, change) => {
		const { ctx, state, host: first, controller } = await autoStarted();
		const goodbye = Promise.withResolvers<void>();
		await joinAsWriter(first, frame => {
			if (frame.t === "bye") goodbye.resolve();
		});
		let firstStoppedAtPublish: boolean | undefined;
		const redirected = publishSpy.getMockImplementation()!;
		publishSpy.mockImplementation((source, options) => {
			firstStoppedAtPublish = first.stopped;
			return redirected(source, options);
		});

		change(state);
		await settled(2);
		expect(firstStoppedAtPublish).toBe(true);
		// The old room's writer is told explicitly, not left to time out.
		await goodbye.promise;
		const second = ctx.collabHost!;
		expect(second).not.toBe(first);
		expect(second.webLink).not.toBe(first.webLink);
		expect(await hosts()).toMatchObject([
			{ instanceId: controller.instanceId, generation: 2, sessionId: state.sessionId },
		]);
		expect((await resolveLink("control")).generation).toBe(2);
	});

	it("stops a manual room on session switch or its own end, without re-hosting, while auto-start is off", async () => {
		const { ctx, state } = makeControllerContext({ autoStart: "off" });
		controller = new CollabController(ctx);
		const host = await controller.start({ access: "control" });
		switchSession(state);
		await controller.idle();
		expect(host.stopped).toBe(true);
		expect(ctx.collabHost).toBeUndefined();

		const second = await controller.start({ access: "control" });
		closeHostTransport();
		await second.stop("drain teardown");
		await controller.idle();
		expect(ctx.collabHost).toBeUndefined();
		expect(publishSpy).toHaveBeenCalledTimes(2);
		expect(await hosts()).toEqual([]);
	});

	it("caps registry access at view for auto-start view until control is requested", async () => {
		const { host: viewRoom, controller } = await autoStarted("view");
		await expect(resolveLink("control")).rejects.toMatchObject({ code: "access_unavailable" });
		expect((await resolveLink("view")).url).toBe(viewRoom.webViewLink);
		// `/collab view` reuses the room; `/collab` (control) replaces it.
		expect(await controller.start({ access: "view" })).toBe(viewRoom);
		const controlRoom = await controller.start({ access: "control" });
		expect(controlRoom).not.toBe(viewRoom);
		expect(viewRoom.stopped).toBe(true);
		expect(await hosts()).toMatchObject([{ generation: 2, access: "control" }]);
		expect((await resolveLink("control")).url).toBe(controlRoom.webLink);
	});

	it("treats a room whose stop is still draining as absent and starts a fresh one on /collab", async () => {
		const { ctx, host: first, controller } = await autoStarted();
		const release = holdFlush();
		const stopping = controller.stop("host stopped");
		// `/collab` and `/join` consult these slots: a room about to close must not be reported as hosting.
		expect(first.ending).toBe(true);
		expect(first.stopped).toBe(false);
		expect(ctx.collabHost).toBeUndefined();
		expect(controller.host).toBeUndefined();
		const starting = controller.start({ access: "control" });
		release();
		await stopping;
		const second = await starting;
		expect(second.generation).toBe(2);
		expect(ctx.collabHost).toBe(second);
		expect(await hosts()).toMatchObject([{ generation: 2 }]);
	});

	it("does not auto-restart when the relay closes during an explicit stop's goodbye drain", async () => {
		const { ctx, host: first, controller } = await autoStarted();
		const release = holdFlush();
		const stopping = controller.stop("host stopped");
		expect(first.ending).toBe(true);
		closeHostTransport();
		release();
		await stopping;
		await controller.idle();
		expect(ctx.collabHost).toBeUndefined();
		expect(await hosts()).toEqual([]);
		expect(publishSpy).toHaveBeenCalledTimes(1);
	});

	it.each(["commit", "rollback"] as const)(
		"publishes only settled session state after transition %s",
		async outcome => {
			const { ctx, state, controller } = await autoStarted();
			controller.startupComplete();
			const original = state.sessionId;
			const transition = holdTransition(state);
			switchSession(state, "provisional-session");
			await transition.waiting;
			expect(ctx.collabHost).toBeUndefined();
			expect(await hosts()).toEqual([]);
			transition.release(outcome === "rollback" ? original : "committed-session");
			await controller.idle();
			expect(await hosts()).toMatchObject([{ generation: 2, sessionId: state.sessionId }]);
		},
	);

	it.each(["/collab stop", "/leave"])(
		"%s cancels a queued rotation without disabling the next session's auto-start",
		async command => {
			const { ctx, state, controller } = await autoStarted();
			ctx.collabController = controller;
			const release = holdFlush();
			const transition = holdTransition(state);
			switchSession(state, "cancelled-session");
			// The old room left the public slot while its goodbye drains and the replacement queues behind it.
			expect(ctx.collabHost).toBeUndefined();
			const stopping = executeBuiltinSlashCommand(command, { ctx });
			release();
			transition.release();
			expect(await stopping).toBe(true);
			await controller.idle();
			expect(publishSpy).toHaveBeenCalledTimes(1);
			expect(controller.host).toBeUndefined();
			expect(await hosts()).toEqual([]);
			expect(controller.autoStartMode).toBe("control");

			switchSession(state, "later-session");
			await controller.idle();
			expect(await hosts()).toMatchObject([{ generation: 2, sessionId: "later-session", access: "control" }]);
		},
	);

	it.each(["stop", "shutdown"] as const)("%s cancels a launch already waiting for session hooks", async operation => {
		const { ctx, state, controller } = await autoStarted();
		const transition = holdTransition(state);
		switchSession(state, "cancelled-session");
		await transition.waiting;
		expect(ctx.collabHost).toBeUndefined();
		// Closing the terminal must not wait for a hook whose UI is being closed.
		await controller[operation]("host stopped");
		expect(await hosts()).toEqual([]);
		transition.release();
		await controller.idle();
		expect(publishSpy).toHaveBeenCalledTimes(1);
		expect(controller.host).toBeUndefined();
		expect(await hosts()).toEqual([]);
		expect(autoStartFailures(state)).toEqual([]);
	});

	it.each(["stop", "shutdown"] as const)(
		"%s overtaking a queued manual upgrade cancels it, and only stop permits a later start",
		async operation => {
			const { ctx, controller } = await autoStarted("view");
			const release = holdFlush();
			const upgrade = controller.start({ access: "control" }).then(
				host => ({ host, error: undefined }),
				(error: unknown) => ({ host: undefined, error }),
			);
			expect(ctx.collabHost).toBeUndefined();
			const stopping = controller[operation]("host stopped");
			release();
			await stopping;
			const result = await upgrade;
			expect(result.host).toBeUndefined();
			expect(result.error).toBeInstanceOf(operation === "stop" ? CollabHostStoppedError : Error);
			expect(publishSpy).toHaveBeenCalledTimes(1);
			expect(controller.host).toBeUndefined();
			expect(await hosts()).toEqual([]);
			if (operation === "shutdown") {
				await expect(controller.start({ access: "control" })).rejects.toBeInstanceOf(Error);
				return;
			}
			const room = await controller.start({ access: "control" });
			expect(controller.host).toBe(room);
			expect(await hosts()).toMatchObject([{ generation: 2, access: "control" }]);
		},
	);

	it("keeps a manual control upgrade when a session rotation overlaps its predecessor stop", async () => {
		const { state, controller } = await autoStarted("view");
		const release = holdFlush();
		const upgrade = controller.start({ access: "control" });
		upgrade.catch(() => {});
		const transition = holdTransition(state);
		release();
		await transition.waiting;
		// The upgrade waits for session hooks when identity cleanup queues auto-start view; that later
		// policy must not supersede manual control.
		switchSession(state, "upgraded-session");
		expect(await hosts()).toEqual([]);
		transition.release();
		const room = await upgrade;
		await controller.idle();
		expect(controller.host).toBe(room);
		expect(room.ending).toBe(false);
		expect(await hosts()).toMatchObject([{ sessionId: "upgraded-session", access: "control" }]);
		expect((await resolveLink("control")).url).toBe(room.webLink);
	});

	it("surfaces teardown UI errors from rotations and manual upgrades without blocking the next room", async () => {
		const { ctx, state, controller } = await autoStarted("view");
		const failure = new Error("teardown UI failed");
		const failTeardown = () =>
			spyOn(ctx.statusLine, "setCollabStatus").mockImplementationOnce(() => {
				throw failure;
			});
		failTeardown();
		switchSession(state, "failed-rotation");
		await controller.idle().catch(() => {});
		switchSession(state, "recovered-rotation");
		await controller.idle().catch(() => {});
		expect(ctx.collabHost?.sessionId).toBe("recovered-rotation");
		expect(state.showStatus.some(message => message.includes(failure.message))).toBe(true);

		failTeardown();
		await expect(controller.start({ access: "control" })).rejects.toBe(failure);
		expect((await controller.start({ access: "control" })).access).toBe("control");
		await controller.shutdown("done");
		expect(await hosts()).toEqual([]);
	});

	it("lets guests join and answer dialogs during startup but refuses prompts until startupComplete()", async () => {
		const { state, host, controller } = await autoStarted();
		let refused = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<number>();
		const writer = await joinAsWriter(host, frame => {
			if (frame.t === "error") refused.resolve();
			if (frame.t === "ui-request") asked.resolve(frame.request.reqId);
		});
		// Startup hooks still run: a prompt must not start a turn beside them, and the writer is told why …
		writer.send({ t: "prompt", text: "during startup" });
		await refused.promise;
		expect(state.prompts).toEqual([]);
		// … while a question raised by those hooks can still be answered remotely.
		const answer = host.requestGuestUi({ kind: "select", title: "Startup hook", options: ["Yes", "No"] });
		writer.send({ t: "ui-response", reqId: await asked.promise, value: "Yes" });
		expect(await answer).toEqual({ kind: "answered", value: "Yes" });

		controller.startupComplete();
		const forwarded = Promise.withResolvers<void>();
		state.prompted.push(forwarded.resolve);
		writer.send({ t: "prompt", text: "after startup" });
		await forwarded.promise;
		expect(state.prompts).toEqual(["after startup"]);

		// An in-place transcript reset closes the gate too, without losing the guest or replication.
		const transition = Promise.withResolvers<void>();
		state.transition = transition.promise;
		refused = Promise.withResolvers<void>();
		writer.send({ t: "prompt", text: "during reset" });
		await refused.promise;
		expect(state.prompts).toEqual(["after startup"]);
		expect(await hosts()).toEqual([]);
		state.transition = undefined;
		transition.resolve();
		expect(await hosts()).toMatchObject([{ sessionId: state.sessionId }]);
	});

	it("waits for a room that ended on its own to finish withdrawing before the next room publishes", async () => {
		const { ctx, state } = makeControllerContext({ autoStart: "control" });
		controller = new CollabController(ctx);
		// Hold the first publication open after the real registry work: the endpoint is bound.
		const redirected = publishSpy.getMockImplementation()!;
		const firstPublishing = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		publishSpy.mockImplementation(async (source, options) => {
			const publication = await redirected(source, options);
			if (publishSpy.mock.calls.length === 1) {
				firstPublishing.resolve();
				await gate.promise;
			}
			return publication;
		});
		controller.autoStart();
		const first = ctx.collabHost!;
		await firstPublishing.promise;
		// The relay closes the room for good: it tears itself down while its publication is withdrawn …
		closeHostTransport();
		expect(first.stopped).toBe(true);
		// … and the successor must not bind the same instance endpoint until that completes.
		switchSession(state);
		gate.resolve();
		await controller.idle();
		expect((await hosts()).map(h => ({ generation: h.generation, sessionId: h.sessionId }))).toEqual([
			{ generation: 2, sessionId: state.sessionId },
		]);
		expect(state.showStatus.some(m => /discovery unavailable/.test(m))).toBe(false);
	});

	it("re-applies auto-start for the same session after its room ends on its own", async () => {
		const { ctx, state, host: first, controller } = await autoStarted();
		// Non-retryable relay close after open, the path `#failFatal` (send backlog) also takes.
		closeHostTransport();
		expect(first.stopped).toBe(true);
		await settled(2);
		await controller.idle();
		const replacement = ctx.collabHost!;
		expect(replacement).not.toBe(first);
		expect(controller.host).toBe(replacement);
		expect(await hosts()).toMatchObject([
			{ instanceId: controller.instanceId, generation: 2, sessionId: state.sessionId, access: "control" },
		]);
		await joinAsWriter(replacement);
	});

	it("retries the auto-start while the relay refuses the host and publishes generation 1 once it answers", async () => {
		let hostAttempts = 0;
		globalThis.WebSocket = class extends FakeWebSocket {
			constructor(url: string) {
				super(url);
				if (this.role !== "host" || hostAttempts++ > 0) return;
				// Refused the way Bun reports a refused TCP connect; the base class opens only from CONNECTING.
				this.readyState = FakeWebSocket.CLOSED;
				queueMicrotask(() => this.onclose?.({ code: 1006, reason: "Failed to connect" }));
			}
		} as unknown as typeof WebSocket;
		const { ctx, state } = makeControllerContext({ autoStart: "control" });
		controller = new CollabController(ctx);
		controller.autoStart();
		expect(await state.firstStatus.promise).toMatch(/auto-start failed: Failed to connect/);
		await settled(1);
		await controller.idle();
		expect(hostAttempts).toBe(2);
		expect(controller.host).toBe(ctx.collabHost);
		expect(await hosts()).toMatchObject([{ generation: 1, sessionId: state.sessionId, access: "control" }]);
	});

	describe("while the first room is still connecting", () => {
		/** Resolves once the first relay socket exists; it stays in CONNECTING, later sockets open normally. */
		let firstSocketStalled: PromiseWithResolvers<void>;

		beforeEach(() => {
			firstSocketStalled = Promise.withResolvers<void>();
			let stallNext = true;
			globalThis.WebSocket = class extends FakeWebSocket {
				constructor(url: string) {
					super(url);
					if (!stallNext) return;
					stallNext = false;
					// The base class opens on a microtask unless the socket already left CONNECTING.
					this.readyState = FakeWebSocket.CLOSING;
					firstSocketStalled.resolve();
				}
			} as unknown as typeof WebSocket;
		});

		it.each(["a session switch", "a control upgrade of a view auto-start"])(
			"%s replaces the room without reporting an auto-start failure",
			async trigger => {
				const upgrade = trigger !== "a session switch";
				const { ctx, state } = makeControllerContext({ autoStart: upgrade ? "view" : "control" });
				controller = new CollabController(ctx);
				controller.autoStart();
				const first = ctx.collabHost!;
				await firstSocketStalled.promise;
				const second = upgrade ? await controller.start({ access: "control" }) : undefined;
				if (!upgrade) switchSession(state);
				await settled(1);
				await controller.idle();
				expect(first.stopped).toBe(true);
				expect(ctx.collabHost).toMatchObject({ generation: 2, sessionId: state.sessionId, access: "control" });
				if (second) expect(ctx.collabHost).toBe(second);
				expect(autoStartFailures(state)).toEqual([]);
			},
		);
	});

	describe("while the relay has not opened yet", () => {
		beforeEach(() => {
			// A relay that is up but unresponsive: the socket never reaches OPEN.
			globalThis.WebSocket = class extends FakeWebSocket {
				constructor(url: string) {
					super(url);
					this.readyState = FakeWebSocket.CLOSING;
				}
			} as unknown as typeof WebSocket;
		});

		it("shutdown aborts the pending start instead of waiting for the connect timeout", async () => {
			const { ctx } = makeControllerContext({ autoStart: "control" });
			controller = new CollabController(ctx);
			controller.autoStart();
			const pending = ctx.collabHost!;
			// Bounded by the test timeout: a stall means shutdown waited on the 15 s connect timeout.
			await controller.shutdown("host exited");
			expect(pending.stopped).toBe(true);
			expect(ctx.collabHost).toBeUndefined();
			expect(publishSpy).toHaveBeenCalledTimes(0);
		});

		it("manual recovery aborts a stale pending start without a session-change notification", async () => {
			const { ctx, state } = makeControllerContext({ autoStart: "control" });
			controller = new CollabController(ctx);
			controller.autoStart();
			const first = ctx.collabHost!;
			state.sessionId = `sess-${crypto.randomUUID()}`;
			globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
			const replacement = await controller.start({ access: "control" });
			expect(first.stopped).toBe(true);
			expect(replacement).not.toBe(first);
			expect(await hosts()).toMatchObject([{ sessionId: state.sessionId, generation: 2 }]);
			await joinAsWriter(replacement);
		});

		it("a session switch aborts the pending start and installs the new session's room at once", async () => {
			const { ctx, state } = makeControllerContext({ autoStart: "control" });
			controller = new CollabController(ctx);
			controller.autoStart();
			const first = ctx.collabHost!;
			const firstTornDown = Promise.withResolvers<void>();
			state.tornDown.push(firstTornDown.resolve);
			switchSession(state);
			// The stale room ends without its 15 s connect timeout (bounded by the test timeout) …
			await firstTornDown.promise;
			expect(first.stopped).toBe(true);
			// … and once its stop settles the successor owns the context; only microtask hops separate them.
			for (let flush = 0; flush < 10 && ctx.collabHost === undefined; flush++) await Promise.resolve();
			expect(ctx.collabHost).toMatchObject({ generation: 2, sessionId: state.sessionId });
			expect(ctx.collabHost).not.toBe(first);
			// The successor chains behind the aborted start, which by now settled quietly.
			expect(autoStartFailures(state)).toEqual([]);
		});
	});
});
