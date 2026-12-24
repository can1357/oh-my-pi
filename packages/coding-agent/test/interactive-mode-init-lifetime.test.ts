import { expect, it, onTestFinished, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import * as providerIcons from "@oh-my-pi/pi-coding-agent/config/provider-icons";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Extension, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import * as cfgProtocol from "@oh-my-pi/pi-coding-agent/internal-urls/cfg-protocol";
import { LiveCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/live-command-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { InteractiveModeStoppedError } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode-stopped-error";
import type { UsageFallbackConfirmer } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import * as linkTargets from "@oh-my-pi/pi-coding-agent/session/transcript/link-targets";
import * as terminalLaunch from "@oh-my-pi/pi-coding-agent/subprocess/terminal-launch";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import * as autoQa from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import { cfgComputerEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { cfgSpeechEnabled, cfgSpeechMode } from "@oh-my-pi/pi-coding-agent/tts/settings";
import { vocalizer } from "@oh-my-pi/pi-coding-agent/tts/vocalizer";
import { imageLinkTarget } from "@oh-my-pi/pi-coding-agent/ui/transcript/image-links";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as programResume from "@oh-my-pi/pi-coding-agent/utils/program-resume";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import { hintUsage } from "@oh-my-pi/pi-coding-agent/utils/usage-counter";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { activeTerminalDriver } from "@oh-my-pi/pi-tui/driver/session";
import { registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import * as themeLoader from "@oh-my-pi/pi-tui/theme/loader";
import { getProjectDir, postmortem, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { __resetShellConfigCacheForTests, getShellConfig, refreshShellConfigCache } from "@oh-my-pi/pi-utils/procmgr";
import { initTheme, onThemeChange } from "../src/ui/theme/service";
import * as todoUi from "../src/ui/tools/todo";
import { assistantMessage } from "./helpers/agent-session-setup";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { captureTerminalWrites } from "./helpers/Ucodingagen27";
import { createTestSession, type TestSessionContext } from "./utilities";

/**
 * One case's shared changes, owned from before the first one: cleanup stops the case's work,
 * restores what it changed without waiting for that work, and frees what the work may still read
 * once it settles.
 */
class InitCase {
	readonly #stops = new DisposableStack();
	readonly #owned = new DisposableStack();
	readonly #pending: Promise<PromiseSettledResult<unknown>>[] = [];
	#cleanup: Promise<void> | undefined;

	constructor() {
		// Bun does not cancel a timed-out body; register cleanup before the case changes any shared state.
		onTestFinished(() => this.#finish());
	}

	check(): void {
		// A body resumed after its case ended must not use freed state or change a later case's.
		if (this.#stops.disposed) throw new Error("the case ended before its body did");
	}

	async wait<T>(pending: Promise<T>): Promise<T> {
		const result = await pending;
		this.check();
		return result;
	}

	/** At cleanup, before anything is restored or freed. */
	stop(action: () => unknown): void {
		this.#stops.defer(() => this.observe(Promise.try(action)));
	}

	/** At cleanup, without waiting for the case's work. */
	restore(undo: () => void): void {
		this.#owned.defer(undo);
	}

	/** At cleanup, once the work the case started settles: that work may still read what `release` frees. */
	free(release: () => unknown): void {
		this.#owned.defer(() => {
			const started = Promise.all(this.#pending);
			this.observe(started.then(release));
		});
	}

	/** Own a resource before awaiting it, even when its factory outlives the case. */
	acquire<T>(pending: Promise<T>, release: (resource: T) => unknown): Promise<T> {
		const acquired = pending.then(
			resource => ({ resource }),
			() => undefined,
		);
		this.free(() => acquired.then(result => result && release(result.resource)));
		return this.wait(pending);
	}

	/** Settled before cleanup reports; a rejection fails the case. */
	observe(pending: Promise<unknown>): void {
		this.#pending.push(Promise.allSettled([pending]).then(([result]) => result));
	}

	/** A started `init`, observed: the cancellation a stop gives it is its expected end. */
	ownInit(init: Promise<void>): Promise<void> {
		this.observe(
			init.catch(error => {
				if (!(error instanceof InteractiveModeStoppedError)) throw error;
			}),
		);
		return init;
	}

	#finish(): Promise<void> {
		this.#cleanup ??= this.#settle();
		return this.#cleanup;
	}

	async #settle(): Promise<void> {
		const errors: unknown[] = [];
		for (const stack of [this.#stops, this.#owned]) {
			try {
				stack.dispose();
			} catch (error) {
				errors.push(error);
			}
		}
		for (const result of await Promise.all(this.#pending)) {
			if (result.status === "rejected") errors.push(result.reason);
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, "init lifetime cleanup failed");
	}
}

/** A fresh project with in-memory settings for the case. */
async function useProject(c: InitCase): Promise<void> {
	// Freed last: the case's work may still read settings, and a reset cannot undo a pending init's publication.
	c.free(() => resetSettingsForTest());
	const previousProject = getProjectDir();
	const previousCwd = process.cwd();
	c.restore(() => {
		setProjectDir(previousProject);
		process.chdir(previousCwd);
	});
	c.restore(() => vi.restoreAllMocks());
	const project = TempDir.createSync("omp-init-lifetime-");
	c.free(() => project.removeSync());
	setProjectDir(project.path());
	resetSettingsForTest();
	initTheme();
	const settingsInit = Settings.init({ inMemory: true, cwd: project.path() });
	c.observe(settingsInit);
	await c.wait(settingsInit);
}

interface ModeOptions {
	readonly settings?: Record<string, unknown>;
	/** Feeds the mode's subagent observers. */
	readonly eventBus?: EventBus;
	/** Runs on the session before the mode is constructed on it. */
	readonly prepare?: (fixture: TestSessionContext) => void;
	/** A session another mode of the case already owns, in place of a new one. */
	readonly fixture?: TestSessionContext;
}

interface OwnedExtensions {
	readonly runner: ExtensionRunner;
	/** Load another extension into the runner's runtime, for `runner.addExtensions`. */
	readonly load: (factory: ExtensionFactory, name: string) => Promise<Extension>;
}

interface OwnedMode {
	readonly mode: InteractiveMode;
	readonly fixture: TestSessionContext;
	readonly term: ModeTerminal;
	readonly extensions?: OwnedExtensions;
}

/** A mode on its own terminal and, unless `options.fixture` names one, its own in-memory session, owned by the case from its construction. */
async function createMode(c: InitCase, extension?: ExtensionFactory, options: ModeOptions = {}): Promise<OwnedMode> {
	const fixture =
		options.fixture ??
		(await c.acquire(createTestSession({ inMemory: true, settingsOverrides: options.settings }), created =>
			created.cleanup(),
		));
	let extensions: OwnedExtensions | undefined;
	if (extension) {
		const runtime = new ExtensionRuntime();
		const load = (factory: ExtensionFactory, name: string): Promise<Extension> =>
			c.wait(loadExtensionFromFactory(factory, fixture.tempDir, new EventBus(), runtime, name));
		const runner = new ExtensionRunner(
			[await load(extension, "init-lifetime")],
			runtime,
			fixture.tempDir,
			fixture.sessionManager,
			fixture.session.modelRegistry,
		);
		Object.defineProperty(fixture.session, "extensionRunner", { configurable: true, get: () => runner });
		extensions = { runner, load };
	}
	options.prepare?.(fixture);
	const term = createModeTerminal();
	c.free(() => term.dispose());
	const mode = new InteractiveMode(
		fixture.session,
		"test",
		undefined,
		undefined,
		undefined,
		options.eventBus,
		term.frame,
	);
	c.stop(() => mode.stop());
	c.stop(() => mode.shell.stop());
	return { mode, fixture, term, extensions };
}

/** Holds the first call it is given, after that call's own work, until released; cleanup releases it. */
class Hold {
	readonly #entered = Promise.withResolvers<void>();
	readonly #released = Promise.withResolvers<void>();
	#armed = true;

	constructor(c: InitCase) {
		c.stop(() => this.release());
	}

	get entered(): Promise<void> {
		return this.#entered.promise;
	}

	release(): void {
		this.#released.resolve();
	}

	async pass<T>(value: T): Promise<T> {
		if (!this.#armed) return value;
		this.#armed = false;
		this.#entered.resolve();
		await this.#released.promise;
		return value;
	}
}

/** Resolves once every microtask queued so far, and every one those queue, has run. */
function nextTurn(): Promise<void> {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	return turn.promise;
}

it("rejects a stopped init and every later one without releasing a successor's registrations", async () => {
	const c = new InitCase();
	await useProject(c);
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	c.stop(() => release.resolve());
	const load = hintUsage.load.bind(hintUsage);
	let hold = true;
	vi.spyOn(hintUsage, "load").mockImplementation(async () => {
		await load();
		if (!hold) return;
		hold = false;
		held.resolve();
		await release.promise;
	});
	const liveTeardowns = new Set<() => void>();
	const register = postmortem.register;
	vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
		const cancel = register(id, callback, options);
		if (id !== "session-teardown") return cancel;
		liveTeardowns.add(cancel);
		return () => {
			liveTeardowns.delete(cancel);
			cancel();
		};
	});
	let cfgHost: cfgProtocol.CfgApprovalHost | null = null;
	let consent: autoQa.AutoQaConsentHandler | null = null;
	const setCfg = cfgProtocol.setCfgApprovalHost;
	const setConsent = autoQa.setAutoQaConsentHandler;
	vi.spyOn(cfgProtocol, "setCfgApprovalHost").mockImplementation(host => {
		setCfg(host);
		cfgHost = host;
	});
	vi.spyOn(autoQa, "setAutoQaConsentHandler").mockImplementation((handler, settings) => {
		setConsent(handler, settings);
		consent = handler;
	});
	const { mode: old } = await createMode(c);
	const starting = c.ownInit(old.init({ suppressWelcomeIntro: true }));
	await c.wait(held.promise);
	old.stop();
	await c.wait(old.shell.stop());
	const { mode: successor } = await createMode(c);
	await c.wait(c.ownInit(successor.init({ suppressWelcomeIntro: true })));
	const successorCfg = cfgHost;
	const successorConsent = consent;
	const driver = activeTerminalDriver();
	expect(driver).toBe(successor.shell.host!.driver);
	expect(liveTeardowns.size).toBe(1);
	release.resolve();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(old.shell.host).toBeUndefined();
	expect(old.isInitialized).toBe(false);
	expect(cfgHost).toBe(successorCfg);
	expect(consent).toBe(successorConsent);
	expect(activeTerminalDriver()).toBe(driver);
	expect(liveTeardowns.size).toBe(1);
	old.stop();
	expect(cfgHost).toBe(successorCfg);
	expect(consent).toBe(successorConsent);
	expect(activeTerminalDriver()).toBe(driver);
	expect(liveTeardowns.size).toBe(1);
	await expect(old.init({ suppressWelcomeIntro: true })).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(old.shell.host).toBeUndefined();
	expect(activeTerminalDriver()).toBe(driver);
	expect(liveTeardowns.size).toBe(1);
});

it("keeps a concurrent init on the attempt in flight until that attempt ends", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	c.stop(() => release.resolve());
	vi.spyOn(mode, "initHooksAndCustomTools").mockImplementation(async () => {
		entered.resolve();
		await release.promise;
	});
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(entered.promise);
	// Past the point where the mode takes events: a second caller still shares the attempt's outcome.
	expect(mode.isInitialized).toBe(true);
	const joining = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	mode.stop();
	release.resolve();
	await expect(joining).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
});

it("drops what a startup extension publishes after its mode stops", async () => {
	const c = new InitCase();
	await useProject(c);
	const exported = "OMP_INIT_LIFETIME_LATE_EXPORT";
	const previous = Bun.env[exported];
	// The held handler writes it once released: put it back only after the case's work settles.
	c.free(() => {
		if (previous === undefined) delete Bun.env[exported];
		else Bun.env[exported] = previous;
		__resetShellConfigCacheForTests();
	});
	// Terminal titles reach the active driver only from a terminal process.
	const titles = captureTerminalWrites();
	c.restore(() => titles.restore());
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	c.stop(() => release.resolve());
	const { mode: old } = await createMode(c, pi => {
		pi.on("session_start", async (_event, ctx) => {
			entered.resolve();
			await release.promise;
			Bun.env[exported] = "late";
			ctx.ui.setTitle("late extension title");
			ctx.ui.setWidget("late", ["late widget"]);
			ctx.ui.setStatus("late", "late status");
		});
	});
	const starting = c.ownInit(old.init({ suppressWelcomeIntro: true }));
	await c.wait(entered.promise);
	old.stop();
	await c.wait(old.shell.stop());
	const { mode: successor, term } = await createMode(c);
	await c.wait(c.ownInit(successor.init({ suppressWelcomeIntro: true })));
	// The spawn environment child shells get, as the running session last captured it.
	refreshShellConfigCache();
	const offset = term.memory.output.length;
	release.resolve();
	await c.wait(Promise.allSettled([starting]));
	expect(term.memory.output.slice(offset).join("")).not.toContain("late extension title");
	expect(getShellConfig().env[exported]).toBeUndefined();
	expect(old.hud.widgets.snapshot().above.map(widget => widget.key)).not.toContain("late");
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
});

it("drops what a collab guest delivers to a stopped mode, without starting it or publishing run status", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	mode.stop();
	await c.wait(mode.shell.stop());
	const init = vi.spyOn(mode, "init");
	const published = vi.spyOn(runStatus, "setRunStatus");
	await expect(mode.eventController.dispatchMainEvent({ type: "agent_start" })).resolves.toBeUndefined();
	expect(published).not.toHaveBeenCalled();
	mode.eventController.reconcileMainRun(true);
	expect(published).not.toHaveBeenCalled();
	expect(init).not.toHaveBeenCalled();
	expect(mode.shell.host).toBeUndefined();
});

it("drops an event that waited on a start the stop ended", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	c.stop(() => release.resolve());
	const load = hintUsage.load.bind(hintUsage);
	vi.spyOn(hintUsage, "load").mockImplementation(async () => {
		await load();
		held.resolve();
		await release.promise;
	});
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(held.promise);
	const init = mode.init.bind(mode);
	const joined = Promise.withResolvers<void>();
	vi.spyOn(mode, "init").mockImplementation(options => {
		joined.resolve();
		return init(options);
	});
	const delivered = mode.eventController.dispatchMainEvent({ type: "agent_start" });
	await c.wait(joined.promise);
	mode.stop();
	release.resolve();
	await expect(delivered).resolves.toBeUndefined();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
});

it("leaves plan mode in the session when a stop lands while plan exit restores tools", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	await c.wait(mode.handlePlanModeCommand());
	expect(fixture.session.getPlanModeState()?.enabled).toBe(true);
	const restoring = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	c.stop(() => release.resolve());
	const restore = fixture.session.restoreNonMCPToolPresentation.bind(fixture.session);
	vi.spyOn(fixture.session, "restoreNonMCPToolPresentation").mockImplementation(async (...args) => {
		await restore(...args);
		restoring.resolve();
		await release.promise;
	});
	const exiting = mode.handlePlanModeCommand();
	c.observe(exiting);
	await c.wait(restoring.promise);
	mode.stop();
	release.resolve();
	await c.wait(exiting);
	expect(mode.planModeEnabled).toBe(false);
	expect(fixture.session.getPlanModeState()).toBeUndefined();
});

it("reclaims the image writer a mode constructed later had replaced", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode: first, fixture } = await createMode(c);
	const { mode: second } = await createMode(c);
	await c.wait(c.ownInit(first.init({ suppressWelcomeIntro: true })));
	second.stop();
	const blob = registerBlob(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png");
	c.restore(() => releaseBlob(blob));
	const written = vi.spyOn(fixture.sessionManager, "putBlobSync");
	imageLinkTarget(blob);
	expect(written).toHaveBeenCalledTimes(1);
});

/** Hold `session.setActiveToolsByName` once plan mode is set on the session, after the switch it makes. */
function holdPlanTools(c: InitCase, session: TestSessionContext["session"]): Hold {
	const tools = new Hold(c);
	const setTools = session.setActiveToolsByName.bind(session);
	vi.spyOn(session, "setActiveToolsByName").mockImplementation(async (...args) => {
		const result = await setTools(...args);
		return session.getPlanModeState()?.enabled ? tools.pass(result) : result;
	});
	return tools;
}

it("ends a startup plan entry the stop interrupted before its effort, status and mode report", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture, extensions } = await createMode(c, () => {}, { settings: { "plan.defaultOnStartup": true } });
	const session = fixture.session;
	const tools = holdPlanTools(c, session);
	// The plan role keeps the model and sets the effort: the entry then changes only the thinking level.
	vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
		model: session.model,
		thinkingLevel: ThinkingLevel.High,
		explicitThinkingLevel: true,
		warning: undefined,
	});
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(tools.entered);
	mode.stop();
	const thinking = vi.spyOn(session, "setThinkingLevel");
	const modes = vi.spyOn(mode.statusLine, "setModes");
	const status = vi.spyOn(mode, "showStatus");
	const emitted = vi.spyOn(extensions!.runner, "emit");
	tools.release();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(thinking).not.toHaveBeenCalled();
	expect(modes).not.toHaveBeenCalled();
	expect(status).not.toHaveBeenCalled();
	expect(emitted.mock.calls.map(([event]) => event.type)).not.toContain("mode_changed");
	// The session's own switch completes: plan mode stays recorded for whatever takes the session over.
	expect(session.getPlanModeState()?.enabled).toBe(true);
});

it("starts no plan tool switch once the stop lands while startup resolves the plan file", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c, undefined, { settings: { "plan.defaultOnStartup": true } });
	const session = fixture.session;
	const resolve = session.getPlanReferencePath.bind(session);
	vi.spyOn(session, "getPlanReferencePath").mockImplementation(() => {
		mode.stop();
		return resolve();
	});
	const planState = vi.spyOn(session, "setPlanModeState");
	const tools = vi.spyOn(session, "setActiveToolsByName");
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(planState).not.toHaveBeenCalled();
	expect(tools).not.toHaveBeenCalled();
	expect(session.getPlanModeState()).toBeUndefined();
});

it("installs no plan proposal handler and sends no plan context once the stop lands during the startup plan's tool switch", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c, undefined, { settings: { "plan.defaultOnStartup": true } });
	const session = fixture.session;
	const tools = holdPlanTools(c, session);
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(tools.entered);
	mode.stop();
	// A turn streams when the switch completes: a live entry would steer plan context into it.
	let streaming = true;
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
	c.restore(() => Reflect.deleteProperty(session, "isStreaming"));
	const handler = vi.spyOn(session, "setPlanProposalHandler");
	const context = vi.spyOn(session, "sendPlanModeContext").mockResolvedValue(undefined);
	tools.release();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	streaming = false;
	expect(handler).not.toHaveBeenCalled();
	expect(context).not.toHaveBeenCalled();
	// The session's own switch completes: plan mode stays recorded for whatever takes the session over.
	expect(session.getPlanModeState()?.enabled).toBe(true);
});

it("does not switch to the plan model whose metadata a stopped startup was still loading", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c, undefined, { settings: { "plan.defaultOnStartup": true } });
	const session = fixture.session;
	const registry = session.modelRegistry;
	const before = session.model!;
	const planModel = { ...before, id: "init-lifetime-plan-model" };
	vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
		model: planModel,
		explicitThinkingLevel: false,
		warning: undefined,
	});
	vi.spyOn(registry, "hasConfiguredAuth").mockReturnValue(true);
	const metadata = new Hold(c);
	const refresh = registry.refreshSelectedModelMetadata.bind(registry);
	vi.spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
		const refreshed = await refresh(model);
		return model === planModel ? metadata.pass(refreshed) : refreshed;
	});
	const shellStart = vi.spyOn(mode.shell, "start");
	const temporary = vi.spyOn(session, "setModelTemporary");
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(metadata.entered);
	mode.stop();
	metadata.release();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	// The attempt's own signal is the one its shell start received, and the stop aborted it.
	const attemptSignal = shellStart.mock.calls[0]?.[0].signal;
	expect(attemptSignal?.aborted).toBe(true);
	expect(temporary.mock.calls[0]?.[3]).toBe(attemptSignal);
	expect(session.model?.id).toBe(before.id);
});

it("restores a recorded plan mode without reporting it once the stop interrupted the restore", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	fixture.sessionManager.appendModeChange("plan", { planFilePath: "local://PLAN.md" });
	const tools = holdPlanTools(c, fixture.session);
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(tools.entered);
	mode.stop();
	const modes = vi.spyOn(mode.statusLine, "setModes");
	const status = vi.spyOn(mode, "showStatus");
	tools.release();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(modes).not.toHaveBeenCalled();
	expect(status).not.toHaveBeenCalled();
});

it("restores a recorded vibe mode without reporting it once the stop interrupted the restore", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	const session = fixture.session;
	c.restore(() => VibeSessionRegistry.resetGlobalForTests());
	fixture.sessionManager.appendModeChange("vibe", { previousTools: ["read"] });
	// The test session builds no vibe tools: the switch to them is held, then reported done.
	const tools = new Hold(c);
	vi.spyOn(session, "activateVibeTools").mockImplementation(() => tools.pass(undefined));
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(tools.entered);
	mode.stop();
	const modes = vi.spyOn(mode.statusLine, "setModes");
	const status = vi.spyOn(mode, "showStatus");
	tools.release();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(modes).not.toHaveBeenCalled();
	expect(status).not.toHaveBeenCalled();
});

it("restores a recorded goal without reporting it once the stop interrupted the restore", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	const runtime = fixture.session.goalRuntime;
	const now = Date.now();
	fixture.sessionManager.appendModeChange("goal", {
		goal: {
			id: "init-lifetime-goal",
			objective: "Ship the lifetime",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
		},
	});
	const resuming = new Hold(c);
	const resume = runtime.onThreadResumed.bind(runtime);
	vi.spyOn(runtime, "onThreadResumed").mockImplementation(async options => resuming.pass(await resume(options)));
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(resuming.entered);
	mode.stop();
	const modes = vi.spyOn(mode.statusLine, "setModes");
	resuming.release();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(modes).not.toHaveBeenCalled();
});

it("replays session_start to an extension added after the stop without taking its environment for child shells", async () => {
	const c = new InitCase();
	await useProject(c);
	const exported = "OMP_INIT_LIFETIME_REPLAY_EXPORT";
	const previous = Bun.env[exported];
	// The replayed handler writes it: put it back only after the case's work settles.
	c.free(() => {
		if (previous === undefined) delete Bun.env[exported];
		else Bun.env[exported] = previous;
		__resetShellConfigCacheForTests();
	});
	const { mode, extensions } = await createMode(c, () => {});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	mode.stop();
	refreshShellConfigCache();
	const late = await extensions!.load(pi => {
		pi.on("session_start", () => {
			Bun.env[exported] = "late";
		});
	}, "late");
	const adding = extensions!.runner.addExtensions([late]);
	c.observe(adding);
	await c.wait(adding);
	expect(getShellConfig().env[exported]).toBeUndefined();
});

it("records no session_start for later extensions when the stop lands during the broadcast", async () => {
	const c = new InitCase();
	await useProject(c);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	c.stop(() => release.resolve());
	const { mode, extensions } = await createMode(c, pi => {
		pi.on("session_start", async () => {
			entered.resolve();
			await release.promise;
		});
	});
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(entered.promise);
	mode.stop();
	release.resolve();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	let replayed = false;
	const late = await extensions!.load(pi => {
		pi.on("session_start", () => {
			replayed = true;
		});
	}, "late");
	await c.wait(extensions!.runner.addExtensions([late]));
	expect(replayed).toBe(false);
});

it("hands its todo backend no list still queued when the mode stops", async () => {
	const c = new InitCase();
	await useProject(c);
	const sent: string[] = [];
	const first = new Hold(c);
	const { mode, extensions } = await createMode(c, pi => {
		pi.registerTodoBackend({
			id: "mirror",
			replace: async phases => {
				sent.push(phases.map(phase => phase.name).join(","));
				await first.pass(undefined);
			},
		});
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	const runner = extensions!.runner;
	const list = (name: string): TodoPhase[] => [{ name, tasks: [{ content: name, status: "pending" }] }];
	runner.syncTodoBackend("mirror", list("first"));
	await c.wait(first.entered);
	runner.syncTodoBackend("mirror", list("second"));
	mode.stop();
	first.release();
	await c.wait(runner.todoBackendSettled());
	expect(sent).toEqual(["first"]);
});

it("leaves the composer alone when the stop lands while startup reads the saved draft", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	const reading = new Hold(c);
	vi.spyOn(fixture.sessionManager, "consumeDraft").mockImplementation(() => reading.pass("draft of the last run"));
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(reading.entered);
	mode.stop();
	reading.release();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(mode.composer.text()).not.toContain("draft of the last run");
});

it("registers, shows and suspends nothing a startup extension asks for after its mode stops", async () => {
	const c = new InitCase();
	await useProject(c);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	c.stop(() => release.resolve());
	let host: ExtensionUiHost | undefined;
	const { mode: old } = await createMode(c, pi => {
		pi.on("session_start", async (_event, ctx) => {
			ctx.ui
				.custom<undefined>(ui => {
					host = ui;
					return [];
				})
				.catch(() => {});
			entered.resolve();
			await release.promise;
			ctx.ui.notify("late notice", "warning");
			ctx.ui.setEditorText("late editor text");
			ctx.ui.composer!.addKeyHandler(() => false);
			ctx.ui.addAutocompleteProvider(current => current);
		});
	});
	const starting = c.ownInit(old.init({ suppressWelcomeIntro: true }));
	await c.wait(entered.promise);
	old.stop();
	const warned = vi.spyOn(old, "showWarning");
	const keys = vi.spyOn(old.composer, "addKeyHandler");
	const providers = vi.spyOn(old, "addAutocompleteProvider");
	const suspended = vi.spyOn(old, "suspend");
	release.resolve();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(warned).not.toHaveBeenCalled();
	expect(old.composer.text()).not.toContain("late editor text");
	expect(keys).not.toHaveBeenCalled();
	expect(providers).not.toHaveBeenCalled();
	await expect(host!.suspend(async () => "ran")).rejects.toThrow();
	expect(suspended).not.toHaveBeenCalled();
});

it("settles a startup extension's dialogs unanswered once its mode stops, mounting none", async () => {
	const c = new InitCase();
	await useProject(c);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	c.stop(() => release.resolve());
	const answers: Promise<boolean>[] = [];
	const { mode: old } = await createMode(c, pi => {
		pi.on("session_start", async (_event, ctx) => {
			answers.push(ctx.ui.confirm("First", "shown"), ctx.ui.confirm("Second", "queued behind it"));
			entered.resolve();
			await release.promise;
			answers.push(ctx.ui.confirm("Late", "asked after the stop"));
		});
	});
	const starting = c.ownInit(old.init({ suppressWelcomeIntro: true }));
	await c.wait(entered.promise);
	const mounted = vi.spyOn(runStatus, "holdBlockedStatus");
	old.stop();
	expect(mounted).not.toHaveBeenCalled();
	expect(old.hookSelector).toBeUndefined();
	release.resolve();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(mounted).not.toHaveBeenCalled();
	expect(await c.wait(Promise.all(answers))).toEqual([false, false, false]);
});

it("asks nothing about the coding-plan reserve once its mode stops", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	const session = fixture.session;
	let confirmer: UsageFallbackConfirmer | undefined;
	const setConfirmer = session.setUsageFallbackConfirmer.bind(session);
	vi.spyOn(session, "setUsageFallbackConfirmer").mockImplementation(next => {
		confirmer = next;
		setConfirmer(next);
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	mode.stop();
	const mounted = vi.spyOn(runStatus, "holdBlockedStatus");
	const answer = confirmer!({ from: "plan", to: "api", remainingPercent: 3 }, new AbortController().signal);
	expect(mounted).not.toHaveBeenCalled();
	expect(await c.wait(answer)).toBe(false);
});

it("applies no theme a startup extension asked for once its mode stops during the load", async () => {
	const c = new InitCase();
	await useProject(c);
	const loading = new Hold(c);
	const load = themeLoader.loadTheme;
	vi.spyOn(themeLoader, "loadTheme").mockImplementation(async (name, options) => {
		const theme = await load(name, options);
		return name === "light" ? loading.pass(theme) : theme;
	});
	let switched: Promise<{ success: boolean }> | undefined;
	const { mode } = await createMode(c, pi => {
		pi.on("session_start", (_event, ctx) => {
			switched = ctx.ui.setTheme("light");
		});
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	await c.wait(loading.entered);
	mode.stop();
	const published = vi.fn();
	c.restore(onThemeChange(published));
	loading.release();
	expect((await c.wait(switched!)).success).toBe(false);
	expect(published).not.toHaveBeenCalled();
});

it("publishes no terminal-driven theme a stopped mode's startup was still loading", async () => {
	const c = new InitCase();
	await useProject(c);
	// The theme follows other capabilities than the mode's terminal reports: following the terminal reloads it.
	initTheme({
		capabilities: {
			truecolor: false,
			colors: 16,
			dark: false,
			emoji: CONSERVATIVE_EMOJI,
			styledUnderlines: false,
			italics: false,
		},
	});
	const { mode } = await createMode(c);
	const loading = new Hold(c);
	const load = themeLoader.loadTheme;
	vi.spyOn(themeLoader, "loadTheme").mockImplementation(async (name, options) =>
		loading.pass(await load(name, options)),
	);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	await c.wait(loading.entered);
	mode.stop();
	const published = vi.fn();
	c.restore(onThemeChange(published));
	loading.release();
	await c.wait(nextTurn());
	expect(published).not.toHaveBeenCalled();
});

it("touches nothing of a session that starts a new session after its mode stopped", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	const session = fixture.session;
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	await c.wait(mode.handlePlanModeCommand());
	expect(mode.planModeEnabled).toBe(true);
	mode.stop();
	const restored = vi.spyOn(session, "restoreNonMCPToolPresentation");
	const modes = vi.spyOn(mode.statusLine, "setModes");
	expect(await c.wait(session.newSession())).toBe(true);
	expect(restored).not.toHaveBeenCalled();
	expect(modes).not.toHaveBeenCalled();
});

it("reports nothing and quiesces no workers from a session switch reconcile the stop interrupted", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture, extensions } = await createMode(c, () => {});
	const session = fixture.session;
	c.restore(() => VibeSessionRegistry.resetGlobalForTests());
	// The test session builds no vibe tools: entering vibe mode switches to none.
	vi.spyOn(session, "activateVibeTools").mockResolvedValue(undefined);
	let reconcile: (() => Promise<void>) | null = null;
	const setReconciler = session.setSessionSwitchReconciler.bind(session);
	vi.spyOn(session, "setSessionSwitchReconciler").mockImplementation(next => {
		reconcile ??= next;
		return setReconciler(next);
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	await c.wait(mode.handleVibeModeCommand());
	expect(mode.vibeModeEnabled).toBe(true);
	// The session switched to records no mode: reconciling it leaves vibe mode.
	fixture.sessionManager.appendModeChange("none");
	const removing = new Hold(c);
	const remove = session.removeVibeToolsPreservingActive.bind(session);
	vi.spyOn(session, "removeVibeToolsPreservingActive").mockImplementation(async () => removing.pass(await remove()));
	const reconciling = reconcile!();
	c.observe(reconciling);
	await c.wait(removing.entered);
	mode.stop();
	const emitted = vi.spyOn(extensions!.runner, "emit");
	const modes = vi.spyOn(mode.statusLine, "setModes");
	const suspended = vi.spyOn(VibeSessionRegistry.global(), "suspendScope");
	removing.release();
	await c.wait(reconciling);
	expect(emitted.mock.calls.map(([event]) => event.type)).not.toContain("mode_changed");
	expect(modes).not.toHaveBeenCalled();
	expect(suspended).not.toHaveBeenCalled();
});

it("reports no vibe exit from a session switch reconcile the stop interrupted while it suspended workers", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	const session = fixture.session;
	c.restore(() => VibeSessionRegistry.resetGlobalForTests());
	// The test session builds no vibe tools: entering vibe mode switches to none.
	vi.spyOn(session, "activateVibeTools").mockResolvedValue(undefined);
	let reconcile: (() => Promise<void>) | null = null;
	const setReconciler = session.setSessionSwitchReconciler.bind(session);
	vi.spyOn(session, "setSessionSwitchReconciler").mockImplementation(next => {
		reconcile ??= next;
		return setReconciler(next);
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	await c.wait(mode.handleVibeModeCommand());
	expect(mode.vibeModeEnabled).toBe(true);
	// The session switched to records no mode: reconciling it leaves vibe mode.
	fixture.sessionManager.appendModeChange("none");
	const suspending = new Hold(c);
	const registry = VibeSessionRegistry.global();
	const suspend = registry.suspendScope.bind(registry);
	vi.spyOn(registry, "suspendScope").mockImplementation(async (...args) => suspending.pass(await suspend(...args)));
	const reconciling = reconcile!();
	c.observe(reconciling);
	await c.wait(suspending.entered);
	mode.stop();
	const modes = vi.spyOn(mode.statusLine, "setModes");
	suspending.release();
	await c.wait(reconciling);
	expect(modes).not.toHaveBeenCalled();
});

it("reports no plan exit from a session switch reconcile the stop interrupted", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	const session = fixture.session;
	let reconcile: (() => Promise<void>) | null = null;
	const setReconciler = session.setSessionSwitchReconciler.bind(session);
	vi.spyOn(session, "setSessionSwitchReconciler").mockImplementation(next => {
		reconcile ??= next;
		return setReconciler(next);
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	await c.wait(mode.handlePlanModeCommand());
	expect(mode.planModeEnabled).toBe(true);
	// The session switched to records no mode: reconciling it leaves plan mode.
	fixture.sessionManager.appendModeChange("none");
	const restoring = new Hold(c);
	const restore = session.restoreNonMCPToolPresentation.bind(session);
	vi.spyOn(session, "restoreNonMCPToolPresentation").mockImplementation(async (...args) =>
		restoring.pass(await restore(...args)),
	);
	const reconciling = reconcile!();
	c.observe(reconciling);
	await c.wait(restoring.entered);
	mode.stop();
	const modes = vi.spyOn(mode.statusLine, "setModes");
	restoring.release();
	await c.wait(reconciling);
	expect(modes).not.toHaveBeenCalled();
	expect(session.getPlanModeState()).toBeUndefined();
});

it("reports no goal exit from a session switch reconcile the stop interrupted", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	const session = fixture.session;
	const now = Date.now();
	fixture.sessionManager.appendModeChange("goal", {
		goal: {
			id: "init-lifetime-goal",
			objective: "Ship the lifetime",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
		},
	});
	let reconcile: (() => Promise<void>) | null = null;
	const setReconciler = session.setSessionSwitchReconciler.bind(session);
	vi.spyOn(session, "setSessionSwitchReconciler").mockImplementation(next => {
		reconcile ??= next;
		return setReconciler(next);
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	expect(mode.goalModePaused).toBe(true);
	// The test session builds no goal tool: its roster reports the one the restore added.
	const enabled = session.getEnabledToolNames.bind(session);
	vi.spyOn(session, "getEnabledToolNames").mockImplementation(() => [...enabled(), "goal"]);
	// The session switched to records no mode: reconciling it leaves goal mode.
	fixture.sessionManager.appendModeChange("none");
	const removing = new Hold(c);
	const setTools = session.setActiveToolsByName.bind(session);
	vi.spyOn(session, "setActiveToolsByName").mockImplementation(async (...args) =>
		removing.pass(await setTools(...args)),
	);
	const reconciling = reconcile!();
	c.observe(reconciling);
	await c.wait(removing.entered);
	mode.stop();
	const modes = vi.spyOn(mode.statusLine, "setModes");
	removing.release();
	await c.wait(reconciling);
	expect(modes).not.toHaveBeenCalled();
	expect(session.getGoalModeState()).toBeUndefined();
});

it("quiesces no vibe workers for a session switch the stop interrupted", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	const session = fixture.session;
	c.restore(() => VibeSessionRegistry.resetGlobalForTests());
	// The test session builds no vibe tools: entering vibe mode switches to none.
	vi.spyOn(session, "activateVibeTools").mockResolvedValue(undefined);
	let prepare: (() => Promise<void>) | null = null;
	const setReconciler = session.setSessionBeforeSwitchReconciler.bind(session);
	vi.spyOn(session, "setSessionBeforeSwitchReconciler").mockImplementation(next => {
		prepare ??= next;
		return setReconciler(next);
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	await c.wait(mode.handleVibeModeCommand());
	expect(mode.vibeModeEnabled).toBe(true);
	const stopping = new Hold(c);
	const stopLive = LiveCommandController.prototype.stop;
	vi.spyOn(LiveCommandController.prototype, "stop").mockImplementation(async function (this: LiveCommandController) {
		return stopping.pass(await stopLive.call(this));
	});
	const preparing = prepare!();
	c.observe(preparing);
	await c.wait(stopping.entered);
	mode.stop();
	const suspended = vi.spyOn(VibeSessionRegistry.global(), "suspendScope");
	stopping.release();
	await c.wait(preparing);
	expect(suspended).not.toHaveBeenCalled();
});

it("keeps a newer mode's session switch reconciler when an older mode on the same session stops after its init, and again", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode: old, fixture } = await createMode(c);
	await c.wait(c.ownInit(old.init({ suppressWelcomeIntro: true })));
	const { mode: successor } = await createMode(c, undefined, { fixture });
	await c.wait(c.ownInit(successor.init({ suppressWelcomeIntro: true })));
	await c.wait(successor.handlePlanModeCommand());
	expect(successor.planModeEnabled).toBe(true);
	old.stop();
	await c.wait(old.shell.stop());
	old.stop();
	// The new session records no mode: the successor's reconcile leaves plan mode.
	expect(await c.wait(fixture.session.newSession())).toBe(true);
	expect(successor.planModeEnabled).toBe(false);
});

it("answers a consent prompt the stop interrupted with no decision, holding no blocked status", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	let consent: autoQa.AutoQaConsentHandler | null = null;
	const setConsent = autoQa.setAutoQaConsentHandler;
	vi.spyOn(autoQa, "setAutoQaConsentHandler").mockImplementation((handler, settings) => {
		consent ??= handler;
		setConsent(handler, settings);
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	const holds = new Set<() => void>();
	const shown = Promise.withResolvers<void>();
	const holdStatus = runStatus.holdBlockedStatus;
	vi.spyOn(runStatus, "holdBlockedStatus").mockImplementation(status => {
		const release = holdStatus(status);
		const held = (): void => {
			holds.delete(held);
			release();
		};
		holds.add(held);
		shown.resolve();
		return held;
	});
	const answer = consent!({ tool: "read", report: "It failed", source: "builtin", model: "test", version: "test" });
	await c.wait(shown.promise);
	mode.stop();
	expect(holds.size).toBe(0);
	expect(await c.wait(answer)).toBeNull();
});

it("hands back the provider icons it showed only while they are still its own", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode: first, fixture: firstFixture } = await createMode(c);
	const { mode: second, fixture: secondFixture } = await createMode(c);
	const files = [firstFixture, secondFixture].map(fixture => fixture.session.modelRegistry.modelsConfigPath());
	c.restore(() => {
		for (const file of files) providerIcons.setConfiguredProviderIcons(file, {});
	});
	await c.wait(c.ownInit(first.init({ suppressWelcomeIntro: true })));
	providerIcons.setConfiguredProviderIcons(files[0]!, { anthropic: "first-icon" });
	expect(providerIcons.configuredProviderIconValue("anthropic")).toBe("first-icon");
	await c.wait(c.ownInit(second.init({ suppressWelcomeIntro: true })));
	providerIcons.setConfiguredProviderIcons(files[1]!, { anthropic: "second-icon" });
	expect(providerIcons.configuredProviderIconValue("anthropic")).toBe("second-icon");
	first.stop();
	expect(providerIcons.configuredProviderIconValue("anthropic")).toBe("second-icon");
	second.stop();
	expect(providerIcons.configuredProviderIconValue("anthropic")).toBeUndefined();
});

it("hands back the running subagents' descriptions only while they are still its own", async () => {
	const c = new InitCase();
	await useProject(c);
	let shown: readonly string[] = [];
	const setDescriptions = todoUi.setActiveTodoDescriptions;
	vi.spyOn(todoUi, "setActiveTodoDescriptions").mockImplementation(descriptions => {
		shown = descriptions;
		setDescriptions(descriptions);
	});
	c.restore(() => setDescriptions([]));
	const bus = new EventBus();
	const { mode: first } = await createMode(c);
	const { mode: second } = await createMode(c, undefined, { eventBus: bus });
	await c.wait(c.ownInit(first.init({ suppressWelcomeIntro: true })));
	await c.wait(c.ownInit(second.init({ suppressWelcomeIntro: true })));
	bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: "Worker",
		index: 0,
		agent: "task",
		agentSource: "bundled",
		description: "Port the renderer tests",
		status: "started",
		parentToolCallId: "tool-call",
	});
	second.setTodos([]);
	expect(shown).toEqual(["Port the renderer tests"]);
	first.stop();
	first.setTodos([]);
	expect(shown).toEqual(["Port the renderer tests"]);
	second.stop();
	expect(shown).toEqual([]);
});

it("follows the job widgets no more from a sync queued before the stop", async () => {
	const c = new InitCase();
	await useProject(c);
	const listeners = new Set<() => void>();
	const manager = {
		widgets: {
			subscribe: (listener: () => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
			view: () => undefined,
		},
		onJobSettled: () => () => {},
		onJobsChanged: () => () => {},
		getJob: () => undefined,
		getAllJobs: () => [],
	};
	const { mode } = await createMode(c, undefined, {
		prepare: fixture => {
			Object.defineProperty(fixture.session, "asyncJobManager", { configurable: true, get: () => manager });
		},
	});
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	expect(listeners.size).toBe(1);
	for (const listener of listeners) listener();
	mode.stop();
	expect(listeners.size).toBe(0);
	await c.wait(nextTurn());
	expect(listeners.size).toBe(0);
});

it("repaints nothing for a prompt rebuild a setting queued before the stop", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	const settings = fixture.session.settings;
	cfgComputerEnabled.set(settings, !cfgComputerEnabled.get(settings));
	// The setting's listener runs a microtask later and queues the repaint: the stop lands between them.
	await Promise.resolve();
	mode.stop();
	const refreshed = vi.spyOn(mode.statusLine, "refresh");
	await c.wait(nextTurn());
	expect(refreshed).not.toHaveBeenCalled();
});

/** Hold the mode's `flushPendingModelSwitch` once, after it ran. */
function holdModelSwitchFlush(c: InitCase, mode: InteractiveMode): Hold {
	const flushing = new Hold(c);
	const flush = mode.flushPendingModelSwitch.bind(mode);
	vi.spyOn(mode, "flushPendingModelSwitch").mockImplementation(async () => flushing.pass(await flush()));
	return flushing;
}

it("runs nothing of an agent pause the stop interrupted, nor the dispatch work queued behind it", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	const controller = mode.eventController;
	const pausing = holdModelSwitchFlush(c, mode);
	const paused = controller.dispatchSessionEvent({
		type: "agent_pause",
		messages: [],
		yielded: false,
		awaiting: false,
	});
	c.observe(paused);
	await c.wait(pausing.entered);
	const started = controller.dispatchMainEvent({ type: "agent_start" });
	const ended = controller.dispatchMainEvent({ type: "agent_end", messages: [assistantMessage()] });
	c.observe(Promise.all([started, ended]));
	mode.stop();
	const published = vi.spyOn(runStatus, "setRunStatus");
	const mounted = vi.spyOn(mode, "flushPendingCommandOutput");
	const working = vi.spyOn(mode, "ensureWorkingRow");
	pausing.release();
	await c.wait(Promise.allSettled([paused, started, ended]));
	expect(mounted).not.toHaveBeenCalled();
	expect(working).not.toHaveBeenCalled();
	expect(published).not.toHaveBeenCalled();
});

it("runs no dispatch work whose streaming flush the stop interrupted", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	const controller = mode.eventController;
	const message = assistantMessage("partial");
	const flushing = new Hold(c);
	const sync = controller.syncAssistantMessage.bind(controller);
	vi.spyOn(controller, "syncAssistantMessage").mockImplementation(async next => flushing.pass(await sync(next)));
	const updated = controller.dispatchSessionEvent({
		type: "message_update",
		message,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial", partial: message },
	});
	const run = vi.fn(async () => {});
	const running = controller.runSerialized(run);
	c.observe(Promise.all([updated, running]));
	await c.wait(flushing.entered);
	mode.stop();
	flushing.release();
	await c.wait(running);
	expect(run).not.toHaveBeenCalled();
});

it("ends an agent_end the stop interrupted without notifying, resuming the program or shutting down", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	mode.shutdownRequested = true;
	const flushing = holdModelSwitchFlush(c, mode);
	const ended = mode.eventController.dispatchSessionEvent({ type: "agent_end", messages: [assistantMessage()] });
	c.observe(ended);
	await c.wait(flushing.entered);
	mode.stop();
	const notified = vi.spyOn(mode.eventController, "sendCompletionNotification");
	const resumed = vi.spyOn(programResume, "reportProgramResume");
	const shutdown = vi.spyOn(mode, "requestShutdown");
	flushing.release();
	await c.wait(ended);
	expect(notified).not.toHaveBeenCalled();
	expect(resumed).not.toHaveBeenCalled();
	expect(shutdown).not.toHaveBeenCalled();
});

it("updates no todo list from a todo result the stop interrupted while it was persisted", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	const session = fixture.session;
	const persisting = new Hold(c);
	const settle = session.settleInFlightMessagePersistence.bind(session);
	vi.spyOn(session, "settleInFlightMessagePersistence").mockImplementation(async () =>
		persisting.pass(await settle()),
	);
	const ended = mode.eventController.dispatchSessionEvent({
		type: "message_end",
		message: {
			role: "toolResult",
			toolCallId: "todo-1",
			toolName: "todo",
			content: [],
			details: { op: "replace", phases: [{ name: "Ship", tasks: [] }] },
			isError: false,
			timestamp: Date.now(),
		},
	});
	c.observe(ended);
	await c.wait(persisting.entered);
	mode.stop();
	const todos = vi.spyOn(mode, "setTodos");
	persisting.release();
	await c.wait(ended);
	expect(todos).not.toHaveBeenCalled();
});

it("publishes no run status from the controller its stopped mode disposed", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	mode.stop();
	const published = vi.spyOn(runStatus, "setRunStatus");
	mode.eventController.resetMainRun();
	expect(published).not.toHaveBeenCalled();
});

it("speaks nothing from a streaming update that reaches a stopped mode", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	vi.spyOn(cfgSpeechEnabled, "get").mockReturnValue(true);
	vi.spyOn(cfgSpeechMode, "get").mockReturnValue("all");
	mode.stop();
	const spoken = vi.spyOn(vocalizer, "pushDelta").mockImplementation(() => {});
	const message = assistantMessage("late");
	await c.wait(
		mode.eventController.dispatchSessionEvent({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "late", partial: message },
		}),
	);
	expect(spoken).not.toHaveBeenCalled();
});

it("runs no handler for an event whose lazy start ended just as the mode stopped", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	const working = vi.spyOn(mode, "ensureWorkingRow");
	const init = mode.init.bind(mode);
	vi.spyOn(mode, "init").mockImplementation(options =>
		c.ownInit(init(options)).then(() => {
			mode.stop();
			working.mockClear();
		}),
	);
	await c.wait(mode.eventController.dispatchSessionEvent({ type: "agent_start" }));
	expect(working).not.toHaveBeenCalled();
});

it.each(["renderInitialMessages", "reloadTodos"] as const)(
	"finishes no handoff whose %s the stop interrupted",
	async step => {
		const c = new InitCase();
		await useProject(c);
		const { mode } = await createMode(c);
		await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
		const held = new Hold(c);
		if (step === "renderInitialMessages") {
			const render = mode.renderInitialMessages.bind(mode);
			vi.spyOn(mode, "renderInitialMessages").mockImplementation(async options => held.pass(await render(options)));
		} else {
			const reload = mode.reloadTodos.bind(mode);
			vi.spyOn(mode, "reloadTodos").mockImplementation(async source => held.pass(await reload(source)));
		}
		const ended = mode.eventController.dispatchSessionEvent({
			type: "auto_compaction_end",
			action: "handoff",
			result: undefined,
			aborted: false,
			willRetry: false,
		});
		c.observe(ended);
		await c.wait(held.entered);
		mode.stop();
		const refreshed = vi.spyOn(mode.statusLine, "refresh");
		const status = vi.spyOn(mode, "showStatus");
		const queue = vi.spyOn(mode, "flushCompactionQueue");
		held.release();
		await c.wait(ended);
		expect(refreshed).not.toHaveBeenCalled();
		expect(status).not.toHaveBeenCalled();
		expect(queue).not.toHaveBeenCalled();
	},
);

it("draws no link targets a stopped mode's streaming reply was still resolving", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	const controller = mode.eventController;
	const message = assistantMessage("See https://example.com/notes");
	await c.wait(controller.dispatchSessionEvent({ type: "message_start", message }));
	const streaming = mode.streaming;
	expect(streaming).toBeDefined();
	const resolving = new Hold(c);
	const refresh = linkTargets.refreshAssistantMessageLinkTargets;
	vi.spyOn(linkTargets, "refreshAssistantMessageLinkTargets").mockImplementation(async (host, messages) =>
		resolving.pass(await refresh(host, messages)),
	);
	const ended = controller.dispatchSessionEvent({ type: "message_end", message });
	c.observe(ended);
	await c.wait(resolving.entered);
	mode.stop();
	const drawn = vi.spyOn(streaming!.linkTargets, "set");
	resolving.release();
	await c.wait(ended);
	expect(drawn).not.toHaveBeenCalled();
});

it("warns about no plan model a stopped startup failed to load", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c, undefined, { settings: { "plan.defaultOnStartup": true } });
	const session = fixture.session;
	const registry = session.modelRegistry;
	const planModel = { ...session.model!, id: "init-lifetime-plan-model" };
	vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
		model: planModel,
		explicitThinkingLevel: false,
		warning: undefined,
	});
	vi.spyOn(registry, "hasConfiguredAuth").mockReturnValue(true);
	const metadata = new Hold(c);
	vi.spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async () => {
		await metadata.pass(undefined);
		throw new Error("metadata failed");
	});
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(metadata.entered);
	mode.stop();
	const warned = vi.spyOn(mode, "showWarning");
	metadata.release();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	expect(warned).not.toHaveBeenCalled();
});

it("mounts no working row after a compaction queue flush the stop interrupted", async () => {
	const c = new InitCase();
	await useProject(c);
	const { mode, fixture } = await createMode(c);
	await c.wait(c.ownInit(mode.init({ suppressWelcomeIntro: true })));
	// A stream still runs: the end of a compaction puts the working row back for it.
	Object.defineProperty(fixture.session, "isStreaming", { configurable: true, get: () => true });
	c.restore(() => Reflect.deleteProperty(fixture.session, "isStreaming"));
	const flushing = new Hold(c);
	const flush = mode.flushCompactionQueue.bind(mode);
	vi.spyOn(mode, "flushCompactionQueue").mockImplementation(async options => flushing.pass(await flush(options)));
	const ended = mode.eventController.dispatchSessionEvent({
		type: "auto_compaction_end",
		action: "context-full",
		result: undefined,
		aborted: false,
		willRetry: false,
		skipped: true,
	});
	c.observe(ended);
	await c.wait(flushing.entered);
	mode.stop();
	const working = vi.spyOn(mode, "ensureWorkingRow");
	flushing.release();
	await c.wait(ended);
	expect(working).not.toHaveBeenCalled();
});

it("opens no terminal for a startup extension after its mode stops", async () => {
	const c = new InitCase();
	await useProject(c);
	const launched = vi
		.spyOn(terminalLaunch, "launchTerminal")
		.mockResolvedValue({ multiplexer: "tmux", placement: "window" });
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	c.stop(() => release.resolve());
	let opened: Promise<PromiseSettledResult<unknown>[]> | undefined;
	const { mode } = await createMode(c, pi => {
		pi.on("session_start", async (_event, ctx) => {
			entered.resolve();
			await release.promise;
			opened = Promise.allSettled([
				ctx.ui.openTerminal?.({ multiplexer: "tmux", placement: "window", command: ["true"], cwd: process.cwd() }),
			]);
		});
	});
	const starting = c.ownInit(mode.init({ suppressWelcomeIntro: true }));
	await c.wait(entered.promise);
	mode.stop();
	release.resolve();
	await expect(starting).rejects.toBeInstanceOf(InteractiveModeStoppedError);
	const [outcome] = await c.wait(opened!);
	expect(outcome?.status).toBe("rejected");
	expect(launched).not.toHaveBeenCalled();
});
