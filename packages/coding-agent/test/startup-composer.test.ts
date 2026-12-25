import { afterEach, beforeEach, describe, expect, it, type Mock, onTestFinished, vi } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import * as configOverlays from "@oh-my-pi/pi-coding-agent/config/config-overlays";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { isSettingsInitialized, resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { InteractiveModeStoppedError } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode-stopped-error";
import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import {
	applyStartupComposerPreferences,
	type ComposerLease,
	stopPendingStartupComposer,
	takeStartupComposerLease,
} from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { getProjectDir, isInteractiveHost, setInteractiveHost, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import type { StartupPreferences } from "../src/modes/interactive/startup-cache";
import type { StatusPrediction } from "../src/modes/interactive/status-prediction";
import { initTheme } from "../src/ui/theme/service";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./collab/helpers/in-memory-relay";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

import {
	cfgAutocompleteMaxVisible,
	cfgComposerShape,
	cfgComposerTokenRate,
	cfgMarketplaceAutoUpdate,
	cfgStartupChangelogMode,
	cfgStartupCheckUpdate,
	cfgStartupQuiet,
	cfgStartupSetupWizard,
	cfgStartupShowSplash,
	cfgTuiImeSafeCursor,
	cfgTuiResizeScrollback,
	cfgTuiScreen,
	cfgTuiVimMode,
} from "@oh-my-pi/pi-coding-agent/modes/settings";

let savedInteractiveHost: boolean;
beforeEach(() => {
	savedInteractiveHost = isInteractiveHost();
});

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
	setInteractiveHost(savedInteractiveHost);
});

describe("guarded prepaint shutdown", () => {
	// Each case is a fresh `bun -e` child that loads about 1,930 modules cold before the key exits it, which can take
	// longer than Bun's 5 s default on a loaded machine. The limit also overrides CI's longer default for these cases.
	it.each([
		{ key: "Ctrl+C", input: "\x03", code: 130 },
		{ key: "Ctrl+D", input: "\x04", code: 0 },
	])(
		"restores the terminal and exits on $key while an extension is loading",
		async ({ input, code }) => {
			const child = Bun.spawn(
				[
					process.execPath,
					"-e",
					`import * as fs from "node:fs";
				import { withHostGuard, ExtensionExitError } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
				import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
				import { takeStartupComposerLease } from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
				import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
				const term = memoryTerminal({ columns: 80, rows: 24 });
				beginStartupComposer({ driver: term.options, cache: false });
				await takeStartupComposerLease().ready;
				if (!term.options.stdin.isRaw) throw new Error("prepaint did not claim the terminal");
				process.on("exit", () => fs.writeSync(1, JSON.stringify({ raw: term.options.stdin.isRaw })));
				await withHostGuard(async () => {
					try { process.exit(99); } catch (error) { if (!(error instanceof ExtensionExitError)) throw error; }
					term.feed(${JSON.stringify(input)});
				});
				throw new Error("startup interrupt did not exit");`,
				],
				{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
			);
			const [status, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(status, stderr).toBe(code);
			expect(JSON.parse(stdout)).toEqual({ raw: false });
		},
		30_000,
	);
});

/** `Settings.instance`, or undefined where that throws: before an init publishes, after a reset or a failed init. */
function currentSettings(): Settings | undefined {
	return isSettingsInitialized() ? Settings.instance : undefined;
}

/** The latest case's `Settings.init`, settled: each case's reset waits for it (`StartupCase.resetSettings`). */
let lastSettingsInit: Promise<unknown> = Promise.resolve();

class StartupCase {
	readonly owned = new DisposableStack();
	/**
	 * Resolved by the statement in `resetSettings` that waits for the earlier init; the order-(b) case reads it as the
	 * point to check that the reset has not run yet.
	 */
	readonly settingsWait = Promise.withResolvers<void>();
	#stops = new DisposableStack();
	#pending: Promise<PromiseSettledResult<unknown>>[] = [];
	#settingsInit: Promise<Settings> | undefined;
	#cleanup: Promise<void> | undefined;

	constructor() {
		// Bun does not cancel a timed-out body; register cleanup before the case changes any shared state.
		onTestFinished(() => this.finish());
		// Disposed last: startup, stops and frees started before it may still read settings, and a reset cannot undo
		// this case's pending singleton publication. So the reset waits for them and for this case's own init, and runs
		// only while the singleton is still the one that init published: a later case may have published its own by then.
		this.owned.defer(() => {
			const started = [...this.#pending, Promise.allSettled([this.#settingsInit])];
			this.#observe(
				Promise.all(started).then(async () => {
					const own = await this.#settingsInit?.catch(() => undefined);
					if (own !== undefined && currentSettings() === own) resetSettingsForTest();
				}),
			);
		});
	}

	check(): void {
		// A resumed body must stop before it can use disposed state or mutate a later case's resources.
		if (this.#stops.disposed) throw new Error("the case ended before setup completed");
	}

	async wait<T>(pending: Promise<T>): Promise<T> {
		const result = await pending;
		this.check();
		return result;
	}

	/** `resetSettingsForTest()`, once the latest case's `Settings.init` has settled. */
	async resetSettings(): Promise<void> {
		// Settings.init publishes its singleton, or on rejection clears it, when it settles, even after a reset: an
		// earlier case's init that outlived that case would otherwise replace or clear this case's settings. An earlier
		// init that never settles holds each later case here until that case's own limit.
		await this.wait(this.#waitingOn(lastSettingsInit));
		resetSettingsForTest();
	}

	/** Signals from inside the wait's own statement, so deleting the wait deletes the signal. */
	#waitingOn<T>(pending: Promise<T>): Promise<T> {
		this.settingsWait.resolve();
		return pending;
	}

	initSettings(options: Parameters<typeof Settings.init>[0]): Promise<Settings> {
		this.check();
		this.#settingsInit = Settings.init(options);
		lastSettingsInit = Promise.allSettled([this.#settingsInit]);
		return this.wait(this.#settingsInit);
	}

	acquire<T>(pending: Promise<T>, free: (resource: T) => void | PromiseLike<void>): Promise<T> {
		this.check();
		// Own a future result before awaiting it, even when its factory outlives the case.
		const acquired = pending.then(
			resource => ({ resource }),
			() => undefined,
		);
		this.owned.defer(() => {
			this.#observe(acquired.then(result => result && free(result.resource)));
		});
		return this.wait(pending);
	}

	stop(action: () => void | PromiseLike<unknown>): void {
		this.check();
		this.#stops.defer(() => this.#observe(Promise.try(action)));
	}

	/** Own `mode` from its construction: cleanup stops it and waits for every `init` it started. */
	ownMode(mode: InteractiveMode): void {
		// A run the case outlived constructs its mode late: that mode never starts.
		if (this.#stops.disposed) mode.stop();
		this.stop(() => mode.stop());
		this.stop(() => mode.shell.stop());
		const init = mode.init.bind(mode);
		mode.init = options => {
			this.check();
			const pending = init(options);
			// The cancellation a stop gives an init is its expected end.
			this.#observe(
				pending.catch(error => {
					if (!(error instanceof InteractiveModeStoppedError)) throw error;
				}),
			);
			return pending;
		};
	}

	#observe(pending: Promise<unknown>): void {
		this.#pending.push(Promise.allSettled([pending]).then(([result]) => result));
	}

	finish(): Promise<void> {
		if (this.#cleanup) return this.#cleanup;
		const errors: unknown[] = [];
		for (const stack of [this.#stops, this.owned]) {
			try {
				stack.dispose();
			} catch (error) {
				errors.push(error);
			}
		}
		return (this.#cleanup = this.#settle(errors));
	}

	async #settle(errors: unknown[]): Promise<void> {
		for (const result of await Promise.all(this.#pending)) {
			if (result.status === "rejected") errors.push(result.reason);
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, "startup cleanup failed");
	}
}

describe("outer startup collaboration gate", () => {
	it.each(["completes", "fails"] as const)("keeps guest mutations gated until outer startup %s", async result => {
		const lifetime = new StartupCase();
		const { owned } = lifetime;
		const originalIsTTY = process.stdin.isTTY;
		owned.defer(() => {
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		});
		await lifetime.resetSettings();
		initTheme();
		// The in-memory session takes the project dir as its cwd, and interactive startup reads that tree's git state
		// in the background: set the project dir first, or startup reads the checkout running the tests.
		const project = owned.adopt(TempDir.createSync("omp-startup-gate-"), dir => dir.removeSync());
		const originalProject = getProjectDir();
		const originalCwd = process.cwd();
		// Deferred after the project dir, so it runs before the dir is removed: Windows cannot delete the process cwd.
		owned.defer(() => process.chdir(originalCwd));
		owned.defer(() => setProjectDir(originalProject));
		setProjectDir(project.path());
		const testSession = await lifetime.acquire(
			createTestSession({
				inMemory: true,
				settingsOverrides: {
					"collab.autoStart": "control",
					"collab.relayUrl": "ws://localhost:8788",
					"collab.webUrl": "https://collab.example",
				},
			}),
			session => session.cleanup(),
		);
		const activeSettings = await lifetime.initSettings({ inMemory: true, cwd: project.path() });
		for (const flag of [cfgStartupCheckUpdate, cfgStartupSetupWizard, cfgStartupShowSplash])
			flag.override(activeSettings, false);
		cfgStartupChangelogMode.override(activeSettings, "hidden");
		cfgMarketplaceAutoUpdate.override(activeSettings, "off");
		owned.defer(uninstallInMemoryRelay);
		installInMemoryRelay();
		owned.defer(() => {
			vi.restoreAllMocks();
		});
		const publish = registry.publishCollabHost;
		vi.spyOn(registry, "publishCollabHost").mockImplementation((source, options) =>
			publish(source, { ...options, dir: testSession.tempDir }),
		);
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
		const enteredReplay = Promise.withResolvers<InteractiveMode>();
		const releaseReplay = Promise.withResolvers<void>();
		const enteredCleanup = Promise.withResolvers<void>();
		const releaseCleanup = Promise.withResolvers<void>();
		const startupFailure = new Error("initial replay failed");
		const finished = new Error("finished observing startup");
		let mode: InteractiveMode | undefined;
		const renderInitialMessages = InteractiveMode.prototype.renderInitialMessages;
		vi.spyOn(InteractiveMode.prototype, "renderInitialMessages").mockImplementation(async function (
			this: InteractiveMode,
			options,
		) {
			mode = this;
			await renderInitialMessages.call(this, options);
			enteredReplay.resolve(this);
			await releaseReplay.promise;
			if (result === "fails") throw startupFailure;
		});
		type GuestOutcome = "refused" | "prompt" | "abort" | "agent";
		let outcome = Promise.withResolvers<GuestOutcome>();
		vi.spyOn(testSession.session, "prompt").mockResolvedValue(true);
		const prompt = vi.spyOn(testSession.session, "promptCustomMessage").mockImplementation(async () => {
			outcome.resolve("prompt");
			return true;
		});
		const abort = vi.spyOn(testSession.session, "abort").mockImplementation(async () => {
			outcome.resolve("abort");
		});
		const ensureLive = vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockImplementation(async () => {
			outcome.resolve("agent");
			return testSession.session;
		});
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		const authStorage = await lifetime.acquire(
			AuthStorage.create(path.join(testSession.tempDir, "startup-auth.db")),
			storage => storage.close(),
		);
		lifetime.stop(stopPendingStartupComposer);
		beginStartupComposer({
			driver: memoryTerminal({ columns: 80, rows: 24 }).options,
			version: "test",
			cache: false,
		});
		const rawArgs = ["--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
		const running = runRootCommand(parseArgs(rawArgs), rawArgs, {
			settings: activeSettings,
			onInteractiveModeCreated: created => {
				lifetime.ownMode(created);
				lifetime.stop(() => created.collabController.shutdown("test cleanup"));
				mode = created;
				// Bound to this run's mode, not the prototype: the case's cleanup restores the prototype spies
				// while this run can still be on its way to the input loop.
				created.getUserInput = async () => {
					throw finished;
				};
			},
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
			error => error,
		);
		lifetime.stop(async () => {
			const error = await running;
			if (error !== undefined && error !== startupFailure && error !== finished) throw error;
		});
		lifetime.stop(() => {
			releaseReplay.resolve();
			releaseCleanup.resolve();
		});
		mode = await Promise.race([
			enteredReplay.promise,
			running.then(error => {
				throw error ?? new Error("startup exited before replay");
			}),
		]);
		lifetime.check();
		await mode.collabController.idle();
		lifetime.check();
		const host = mode.collabHost;
		if (!host) throw new Error("early startup room missing");
		expect(await registry.listCollabHosts({ dir: testSession.tempDir })).toMatchObject([{ access: "control" }]);
		const link = parseCollabLink(host.link);
		if ("error" in link) throw new Error(link.error);
		const welcomed = Promise.withResolvers<boolean>();
		const asked = Promise.withResolvers<number>();
		const key = await lifetime.wait(importRoomKey(link.key));
		const guest = owned.adopt(new CollabSocket({ wsUrl: link.wsUrl, role: "guest", key }), socket => socket.close());
		guest.onFrame = frame => {
			if (frame.t === "welcome") welcomed.resolve(frame.readOnly === true);
			if (frame.t === "error") outcome.resolve("refused");
			if (frame.t === "ui-request") asked.resolve(frame.request.reqId);
		};
		guest.onOpen = () =>
			guest.send({
				t: "hello",
				proto: COLLAB_PROTO,
				name: "writer",
				writeToken: link.writeToken ? Buffer.from(link.writeToken).toString("base64url") : undefined,
			});
		guest.connect();
		expect(await welcomed.promise).toBe(false);
		lifetime.check();
		const mutations: CollabFrame[] = [
			{ t: "prompt", text: "during replay" },
			{ t: "abort" },
			{ t: "agent-cmd", cmd: "chat", agentId: "startup-agent", text: "during replay" },
		];
		for (const frame of mutations) {
			outcome = Promise.withResolvers<GuestOutcome>();
			guest.send(frame);
			expect(await outcome.promise).toBe("refused");
			lifetime.check();
		}
		expect(prompt).not.toHaveBeenCalled();
		expect(abort).not.toHaveBeenCalled();
		expect(ensureLive).not.toHaveBeenCalled();
		const answer = host.requestGuestUi({ kind: "select", title: "Startup question", options: ["Yes", "No"] });
		if (!answer) throw new Error("startup dialog unavailable");
		const reqId = await asked.promise;
		lifetime.check();
		guest.send({ t: "ui-response", reqId, value: "Yes" });
		expect(await answer).toEqual({ kind: "answered", value: "Yes" });
		lifetime.check();

		if (result === "fails") {
			const shutdown = mode.collabController.shutdown.bind(mode.collabController);
			vi.spyOn(mode.collabController, "shutdown").mockImplementation(async reason => {
				enteredCleanup.resolve();
				await releaseCleanup.promise;
				await shutdown(reason);
			});
		}
		releaseReplay.resolve();
		if (result === "fails") {
			await enteredCleanup.promise;
			lifetime.check();
			outcome = Promise.withResolvers<GuestOutcome>();
			guest.send({ t: "prompt", text: "during failure cleanup" });
			expect(await outcome.promise).toBe("refused");
			expect(prompt).not.toHaveBeenCalled();
			releaseCleanup.resolve();
			expect(await running).toBe(startupFailure);
			lifetime.check();
			expect(await registry.listCollabHosts({ dir: testSession.tempDir })).toEqual([]);
		} else {
			expect(await running).toBe(finished);
			lifetime.check();
			outcome = Promise.withResolvers<GuestOutcome>();
			guest.send({ t: "prompt", text: "after startup" });
			expect(await outcome.promise).toBe("prompt");
			expect(prompt).toHaveBeenCalledWith(
				expect.objectContaining({ content: "after startup", attribution: "user" }),
				expect.objectContaining({ streamingBehavior: "steer" }),
			);
		}
	});
});

class PrepaintCase extends StartupCase {
	#settings: Settings | undefined;
	#config: StartupPreferences | undefined;
	#term: ModeTerminal | undefined;
	#exit: Mock<(code: number) => void> | undefined;

	get settings(): Settings {
		this.check();
		return this.#settings!;
	}

	get config(): StartupPreferences {
		this.check();
		return this.#config!;
	}

	get term(): ModeTerminal {
		this.check();
		return this.#term!;
	}

	set term(term: ModeTerminal) {
		this.check();
		this.#term = this.owned.adopt(term, value => value.dispose());
	}

	get exit(): Mock<(code: number) => void> {
		this.check();
		return this.#exit!;
	}

	async setup(): Promise<void> {
		this.check();
		const originalProject = getProjectDir();
		const originalCwd = process.cwd();
		// Adopted sessions and settings discovery must not read the checkout running the tests.
		const project = this.owned.adopt(TempDir.createSync("omp-startup-prepaint-"), dir => dir.removeSync());
		// setProjectDir changes cwd; Windows cannot remove the directory before cwd is restored.
		this.owned.defer(() => process.chdir(originalCwd));
		this.owned.defer(() => setProjectDir(originalProject));
		setProjectDir(project.path());
		this.owned.defer(() => {
			vi.restoreAllMocks();
		});
		this.stop(stopPendingStartupComposer);
		await this.resetSettings();
		initTheme();
		this.#settings = await this.initSettings({ inMemory: true });
		this.#config = {
			quiet: cfgStartupQuiet.get(this.settings),
			composerShape: cfgComposerShape.get(this.settings),
			resizeScrollback: cfgTuiResizeScrollback.get(this.settings),
			autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(this.settings),
			vim: cfgTuiVimMode.get(this.settings),
			imeSafeCursor: cfgTuiImeSafeCursor.get(this.settings),
			screen: cfgTuiScreen.get(this.settings),
		};
	}

	async prepaint(
		options: {
			columns?: number;
			rows?: number;
			version?: string;
			preferences?: Partial<StartupPreferences>;
			status?: StatusPrediction;
			/** Answer the TSP hello: the frame renders natively, as under Tern. */
			tern?: boolean;
		} = {},
	): Promise<ComposerLease> {
		this.check();
		this.term = createModeTerminal({ columns: options.columns ?? 100, rows: options.rows ?? 32 });
		this.#exit = vi.fn();
		beginStartupComposer({
			driver: options.tern ? { ...this.term.memory.options, env: { PI_TUI_NATIVE: "1" } } : this.term.memory.options,
			version: options.version ?? "test",
			cache: false,
			exit: this.exit,
			preferences: { ...this.config, ...options.preferences },
			...(options.status ? { status: options.status } : {}),
		});
		const lease = takeStartupComposerLease();
		if (!lease) throw new Error("no prepaint lease");
		this.stop(() => lease.dispose());
		if (options.tern) this.term.feed('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":[]}\x1b\\');
		await this.wait(lease.ready);
		await this.wait(this.term.settle());
		return lease;
	}

	async adopt(lease: ComposerLease, options: Parameters<typeof createTestSession>[0] = {}, version = "test") {
		this.check();
		const fixture = await this.acquire(createTestSession({ inMemory: true, ...options }), session =>
			session.cleanup(),
		);
		const mode = new InteractiveMode(
			fixture.session,
			version,
			undefined,
			undefined,
			undefined,
			undefined,
			lease.frame,
		);
		this.ownMode(mode);
		this.stop(stopPendingStartupComposer);
		lease.adopt();
		return { ...fixture, mode };
	}

	screen(): string {
		return this.term.screen().join("\n");
	}
}

describe("startup case settings", () => {
	it("keeps a later case's settings when an earlier case's settings init outlives that case", async () => {
		// Spies must not outlive this case, even when it fails before the later case's setup registers its restore.
		onTestFinished(() => {
			vi.restoreAllMocks();
		});
		using project = TempDir.createSync("omp-startup-settings-");
		const init = Settings.init;
		const inits: Promise<Settings>[] = [];
		const laterCalled = Promise.withResolvers<void>();
		vi.spyOn(Settings, "init").mockImplementation(options => {
			const pending = init.call(Settings, options);
			inits.push(pending);
			if (inits.length === 2) laterCalled.resolve();
			return pending;
		});
		const overlayRead = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(configOverlays, "readConfigOverlay").mockImplementationOnce(async () => {
			overlayRead.resolve();
			await release.promise;
			return {};
		});
		const earlier = new StartupCase();
		await earlier.resetSettings();
		const earlierSettings = earlier.initSettings({ inMemory: true, cwd: project.path(), configFiles: ["held.yml"] });
		const earlierLoad = Settings.current;
		// Its wait resumes into the ended case and rejects, maybe while this test still waits for the later case: a
		// handler from the start keeps that rejection from being an unhandled one.
		const earlierSettled = Promise.allSettled([earlierSettings]);
		await overlayRead.promise;
		// The earlier case ends with its own init still pending, as a case does once its limits passed.
		const ended = earlier.finish();
		const later = new PrepaintCase();
		const settingUp = later.setup();
		// Before the release, the later case either waits for the earlier init or, when its reset does not wait, starts
		// its own init: whichever comes first is the branch.
		const branch = await Promise.race([
			later.settingsWait.promise.then(() => "reset-waits"),
			laterCalled.promise.then(() => "later-init-started"),
		]);
		// Without the wait, let the later init publish first, so that the earlier init settles over it. With it, the
		// later case cannot have reset yet, so the earlier load is still the in-flight singleton, whatever resolved the
		// signal. The release comes even when that check fails: the earlier case's cleanup waits for its init.
		try {
			if (branch === "later-init-started") await inits[1];
			else
				expect(
					Settings.current,
					`order-b branch: ${branch}; the later case reset or began its init while the earlier init was in flight`,
				).toBe(earlierLoad);
		} catch (error) {
			// On this failure the later setup resumes into the ended case and rejects: no second fault to report.
			settingUp.catch(() => undefined);
			throw error;
		} finally {
			release.resolve();
		}
		await settingUp;
		await earlierSettled;
		await expect(earlierSettings).rejects.toThrow("the case ended before setup completed");
		await ended;
		expect(currentSettings(), `order-b branch: ${branch}`).toBe(later.settings);
	});

	it("keeps a later case's settings when an earlier case's other work outlives that case", async () => {
		using project = TempDir.createSync("omp-startup-settings-");
		const earlier = new StartupCase();
		await earlier.resetSettings();
		await earlier.initSettings({ inMemory: true, cwd: project.path() });
		// Stands in for startup work the case outlived, as a mode init held past the case's limit: the deferred reset
		// waits for it.
		const held = Promise.withResolvers<void>();
		earlier.stop(() => held.promise);
		const ended = earlier.finish();
		const later = new PrepaintCase();
		await later.setup();
		held.resolve();
		await ended;
		expect(currentSettings()).toBe(later.settings);
	});
});

describe("startup prepaint frame", () => {
	it("holds Enter until adoption and keeps the live draft and terminal while applying final preferences", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const lease = await c.prepaint();
		const startupHost = lease.frame.shell.host;
		c.term.type("alpha");
		c.term.press("enter");
		await c.term.waitFor(() => lease.frame.composer.text() === "alpha");
		c.check();
		await c.term.settle();
		c.check();
		expect(lease.frame.composer.text()).toBe("alpha");
		c.term.type(" ");
		c.term.paste("one\ntwo");
		c.term.type(" omega");
		c.term.press("left");
		await c.term.settle();
		c.check();
		expect(lease.frame.composer.text()).toBe("alpha ");

		const expectedDraft = "alpha one\ntwo omega";
		const expectedCursor = expectedDraft.length - 1;
		initTheme({ symbolPreset: "ascii" });
		cfgComposerShape.set(c.settings, "box");
		vi.spyOn(KeybindingsManager, "create").mockReturnValue(KeybindingsManager.inMemory({ "app.clear": "ctrl+x" }));
		const { mode } = await c.adopt(lease, { settingsOverrides: { symbolPreset: "ascii", "tui.motion": "none" } });
		const pasteEnable = "\x1b[?5522h";
		expect(c.term.memory.output.join("")).not.toContain(pasteEnable);
		expect(mode.composer).toBe(lease.frame.composer);
		await mode.init({ suppressWelcomeIntro: true });
		c.check();

		expect(mode.shell.host).toBe(startupHost);
		expect(c.term.memory.output.join("").split(pasteEnable)).toHaveLength(2);
		expect(lease.frame.spinnerInterval.peek()).toBe(0);
		expect(lease.frame.reduceMotion.peek()).toBe(true);
		expect(mode.composer.expandedText()).toBe(expectedDraft);
		expect(mode.composer.cursor()).toBe(expectedCursor);
		// The box shape in the ascii preset.
		await c.term.waitFor(rows => rows.some(row => row.trimStart().startsWith("+")));
		c.check();
		expect(c.screen()).not.toContain("╭");

		c.term.press("ctrl+c");
		await c.term.settle();
		c.check();
		expect(mode.composer.expandedText()).toBe(expectedDraft);
		c.term.press("ctrl+x");
		await c.term.waitFor(() => mode!.composer.text() === "");
		c.check();
		c.term.type("ready");
		await c.term.waitFor(() => mode!.composer.text() === "ready");
		c.check();

		const submitted = mode.getUserInput();
		c.term.press("enter");
		expect(await submitted).toEqual(expect.objectContaining({ text: "ready" }));
		c.check();
		expect(mode.composer.text()).toBe("");
	});

	it("keeps submit gated during initialization, then dispatches with steer", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const lease = await c.prepaint();
		const { mode, session } = await c.adopt(lease);
		const enteredInit = Promise.withResolvers<void>();
		const releaseInit = Promise.withResolvers<void>();
		c.stop(() => releaseInit.resolve());
		vi.spyOn(mode, "refreshSlashCommandState").mockImplementation(async () => {
			enteredInit.resolve();
			await releaseInit.promise;
		});
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);

		try {
			const initializing = mode.init({ suppressWelcomeIntro: true });
			await enteredInit.promise;
			c.check();
			c.term.type("alpha");
			c.term.press("enter");
			await c.term.waitFor(() => mode.composer.text() === "alpha");
			c.check();
			await c.term.settle();
			c.check();
			expect(prompt).not.toHaveBeenCalled();

			releaseInit.resolve();
			await initializing;
			c.check();
			// Init wired the submit pipeline and lifted the gate: an Enter before
			// the input loop's first getUserInput dispatches directly with steer
			// instead of being silently dropped.
			c.term.press("enter");
			await c.term.waitFor(() => prompt.mock.calls.length > 0);
			c.check();
			expect(prompt).toHaveBeenCalledWith("alpha", expect.objectContaining({ streamingBehavior: "steer" }));
			expect(mode.composer.text()).toBe("");
		} finally {
			releaseInit.resolve();
		}
	});

	it("accepts input while the initial CLI prompt's first turn is still running", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const lease = await c.prepaint();
		const { mode, session } = await c.adopt(lease);
		const turn = Promise.withResolvers<boolean>();
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);

		await mode.init({ suppressWelcomeIntro: true });
		c.check();

		// The `omp "prompt"` launch shape: the CLI message is dispatched after
		// init and its first turn is still in flight when the user types. The
		// input loop has not reached getUserInput yet.
		prompt.mockReturnValueOnce(turn.promise);
		const initialTurn = session.prompt("count to 25", { streamingBehavior: "steer" });

		c.term.type("also add tests");
		c.term.press("enter");
		await c.term.waitFor(() => prompt.mock.calls.length >= 2);
		c.check();
		expect(prompt).toHaveBeenCalledWith("also add tests", expect.objectContaining({ streamingBehavior: "steer" }));
		expect(mode.composer.text()).toBe("");

		turn.resolve(true);
		await initialTurn;
		c.check();
	});

	it("stops an unadopted prepaint frame on dispose, and leaves an adopted one running", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const abandoned = await c.prepaint();
		abandoned.dispose();
		abandoned.dispose();
		await c.term.waitFor(() => abandoned.frame.shell.host === undefined);
		c.check();
		c.term.dispose();

		const adopted = await c.prepaint();
		// Adopted without a mode to stop it, and its lease no longer stops it: the case owns its shell from here.
		c.stop(() => adopted.frame.shell.stop());
		adopted.adopt();
		adopted.dispose();
		await c.term.settle();
		c.check();
		expect(adopted.frame.shell.host).toBeDefined();
		await adopted.frame.shell.stop();
		c.check();
	});

	it("bounds a tall startup draft after adoption in a short terminal", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const lease = await c.prepaint({ columns: 80, rows: 8 });
		lease.frame.composer.setText(Array.from({ length: 18 }, (_, index) => `line-${index}`).join("\n"));
		await c.term.waitFor(() => lease.frame.composer.text().includes("line-17"));
		c.check();
		const draft = lease.frame.composer.expandedText();
		const { mode } = await c.adopt(lease);

		await mode.init({ suppressWelcomeIntro: true });
		c.check();
		await c.term.settle();
		c.check();
		expect(mode.composer.expandedText()).toBe(draft);
		expect(draft.split("\n")).toHaveLength(18);
		const visible = c.term.screen().filter(row => row.includes("line-"));
		expect(visible.length).toBeGreaterThan(0);
		expect(visible.length).toBeLessThanOrEqual(4);
		expect(c.screen()).not.toContain("Starting OMP");
	});

	it("clears a startup draft on Ctrl+C, then exits on the next before the mode takes over", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const lease = await c.prepaint();
		c.term.type("draft");
		await c.term.waitFor(() => lease.frame.composer.text() === "draft");
		c.check();
		c.term.press("ctrl+c");
		await c.term.waitFor(() => lease.frame.composer.text() === "");
		c.check();
		c.term.feed("\x1b[99;5:3u"); // Kitty key-up is not a second Ctrl+C.
		await c.term.settle();
		c.check();
		expect(c.exit).not.toHaveBeenCalled();
		c.term.press("ctrl+c");
		await c.term.waitFor(() => c.exit.mock.calls.length > 0);
		c.check();
		expect(c.exit).toHaveBeenCalledWith(130);
	});

	it("forward-deletes a startup draft before interactive keybindings load, exiting once it is empty", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const lease = await c.prepaint();
		c.term.type("draft");
		c.term.press("left"); // so Ctrl+D has a character ahead of the cursor
		c.term.press("ctrl+d");
		await c.term.waitFor(() => lease.frame.composer.text() === "draf");
		c.check();
		expect(c.exit).not.toHaveBeenCalled();

		for (let i = 0; i < 4; i++) c.term.press("backspace");
		await c.term.waitFor(() => lease.frame.composer.text() === "");
		c.check();
		c.term.press("ctrl+d");
		await c.term.waitFor(() => c.exit.mock.calls.length > 0);
		c.check();
		expect(c.exit).toHaveBeenCalledWith(0);
	});

	it("keeps the emergency exit live after adoption until interactive handlers replace it", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const lease = await c.prepaint();
		await c.adopt(lease);
		// InputController.setupKeyHandlers() has not run yet; a stalled startup must
		// still honor Ctrl+D so a raw-mode user can abort.
		c.term.press("ctrl+d");
		await c.term.waitFor(() => c.exit.mock.calls.length > 0);
		c.check();
		expect(c.exit).toHaveBeenCalledWith(0);
	});

	it("adopted welcome survives handoff with authoritative data", async () => {
		const c = new PrepaintCase();
		await c.setup();
		// The prepaint's speculative version; InteractiveMode's is authoritative.
		const lease = await c.prepaint({ columns: 80, rows: 32, version: "9.9.8", preferences: { quiet: false } });
		await c.term.waitFor(rows => rows.some(row => row.includes("v9.9.8")));
		c.check();
		expect(c.screen()).not.toContain("Starting OMP");
		const prepaintComposerRow = c.term.screen().findLastIndex(row => row.trim() !== "");
		lease.frame.welcome.version.set("9.9.8-predicted");
		await c.term.waitFor(rows => rows.some(row => row.includes("v9.9.8-predicted")));
		c.check();
		expect(c.term.screen().findLastIndex(row => row.trim() !== "")).toBe(prepaintComposerRow);

		c.term.type("draft message");
		await c.term.waitFor(() => lease.frame.composer.text() === "draft message");
		c.check();
		const { mode } = await c.adopt(lease, {}, "9.9.9");

		c.term.type(" between");
		await c.term.waitFor(() => mode.composer.text() === "draft message between");
		c.check();
		await mode.init({ suppressWelcomeIntro: true });
		c.check();
		await c.term.waitFor(rows => rows.some(row => row.includes("v9.9.9")));
		c.check();
		await c.term.settle();
		c.check();

		expect(mode.composer.expandedText()).toBe("draft message between");
		const output = c.screen();
		expect(output).not.toContain("v9.9.8");
		expect((output.match(/v9\.9\.9/g) || []).length).toBe(1);
		expect(c.term.screen().findLastIndex(row => row.trim() !== "")).toBe(prepaintComposerRow);
	});

	it.each([false, true])("hands the predicted status bar to the live session (Tern=%s)", async tern => {
		const c = new PrepaintCase();
		await c.setup();
		if (tern) cfgComposerTokenRate.set(c.settings, true);
		const lease = await c.prepaint({
			tern,
			status: {
				settings: { preset: "default" },
				facts: {
					model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
					thinkingLevel: "high",
					usingSubscription: false,
					autoCompact: true,
					context: { tokens: 6_000, window: 200_000, percent: 3 },
				},
			},
		});
		if (tern) expect(lease.frame.shell.native()).toBe(true);
		else await c.term.waitFor(rows => rows.some(row => row.includes("Prophet 9")));
		c.check();
		const { mode } = await c.adopt(lease);
		await mode.init({ suppressWelcomeIntro: true });
		c.check();
		if (!tern) await c.term.waitFor(rows => !rows.some(row => row.includes("Prophet 9")));
		c.check();
	});

	it("keeps the predicted context on the meter until the session reads its own", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const context = { tokens: 8_000, window: 200_000, percent: 4 };
		const lease = await c.prepaint({
			status: {
				settings: { preset: "default" },
				facts: {
					model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
					usingSubscription: false,
					autoCompact: true,
					context,
				},
			},
		});
		const { mode, session } = await c.adopt(lease);
		expect(mode.statusLine.facts().context).toEqual(context);

		mode.statusLine.finishStartup();
		expect(mode.statusLine.facts().context.tokens).toBe(session.getContextUsage()?.tokens ?? 0);
		expect(mode.statusLine.facts().context.tokens).not.toBe(context.tokens);
	});

	it("preferences feed applies quiet mode", async () => {
		const c = new PrepaintCase();
		await c.setup();
		// Settings resolve while the prepaint is still the startup owner (before any lease is taken).
		c.term = createModeTerminal({ columns: 80, rows: 32 });
		beginStartupComposer({
			driver: c.term.memory.options,
			version: "9.9.9",
			cache: false,
			preferences: { ...c.config, quiet: false },
		});
		await c.term.waitFor(rows => rows.some(row => row.includes("v9.9.9")));
		c.check();

		applyStartupComposerPreferences({ ...c.config, quiet: true, composerShape: "box", theme: {} });
		await c.term.waitFor(rows => !rows.some(row => row.includes("v9.9.9")));
		c.check();

		c.term.type("still editable");
		await c.term.waitFor(rows => rows.some(row => row.includes("still editable")));
		c.check();
	});

	it("starts a fullscreen session on the alternate screen without erasing the shell's scrollback", async () => {
		const c = new PrepaintCase();
		await c.setup();
		const lease = await c.prepaint({ columns: 80, rows: 24, preferences: { screen: "fullscreen" } });
		expect(c.term.engine.isMainScreen).toBe(false);
		expect(c.term.memory.output.join("")).not.toContain("\x1b[3J");
		await lease.frame.shell.stop();
		c.check();
		expect(c.term.engine.isMainScreen).toBe(true);
	});

	it("switches a prepaint started from a stale cached screen mode to the resolved one", async () => {
		const c = new PrepaintCase();
		await c.setup();
		c.term = createModeTerminal({ columns: 80, rows: 24 });
		beginStartupComposer({ driver: c.term.memory.options, version: "test", cache: false, preferences: c.config });
		await c.term.waitFor(rows => rows.length > 0);
		c.check();
		expect(c.term.engine.isMainScreen).toBe(true);
		applyStartupComposerPreferences({ ...c.config, screen: "fullscreen", theme: {} });
		await c.term.waitFor(() => !c.term.engine.isMainScreen);
		c.check();
	});

	// A second ED3 during replay archives the old welcome into conhost scrollback (#9597).
	it.each([false, true])("clears native history only once on cold launch (resuming=%s)", async resuming => {
		const c = new PrepaintCase();
		await c.setup();
		const lease = await c.prepaint({ rows: 30, version: "18.0.4" });
		const { mode, sessionManager } = await c.adopt(lease, {}, "18.0.4");
		if (resuming) {
			sessionManager.appendMessage(userMsg("resume marker question"));
			sessionManager.appendMessage(assistantMsg("resume marker answer"));
		}
		await mode.init({ suppressWelcomeIntro: resuming, clearInitialTerminalHistory: true });
		c.check();
		await mode.renderInitialMessages({ preserveExistingChat: true });
		c.check();
		if (resuming) await c.term.waitFor(() => c.term.text().includes("resume marker answer"));
		c.check();
		await c.term.settle();
		c.check();
		expect(c.term.memory.output.join("").split("\x1b[3J")).toHaveLength(2);
		expect(
			c.term
				.text()
				.split("\n")
				.filter(line => line.includes("18.0.4")),
		).toHaveLength(1);
	});
});
