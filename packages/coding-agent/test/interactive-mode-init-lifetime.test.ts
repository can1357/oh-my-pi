import { expect, it, type Mock, onTestFinished, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import * as cfgProtocol from "@oh-my-pi/pi-coding-agent/internal-urls/cfg-protocol";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { UsageFallbackConfirmer } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import * as terminalLaunch from "@oh-my-pi/pi-coding-agent/subprocess/terminal-launch";
import * as autoQa from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import { hintUsage } from "@oh-my-pi/pi-coding-agent/utils/usage-counter";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { IpcServer } from "@oh-my-pi/pi-natives";
import { activeTerminalDriver } from "@oh-my-pi/pi-tui/driver/session";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import * as themeLoader from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getProjectDir, logger, postmortem, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { streamSocketEndpoint } from "../src/stream/paths";
import { STREAM_LOCAL_PROTO } from "../src/stream/protocol";
import { StreamRedactor } from "../src/stream/redactor";
import { initTheme, onThemeChange, setTheme } from "../src/ui/theme/service";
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
		this.#stops.defer(() => void this.observe(Promise.try(action)));
	}

	/** At cleanup, without waiting for the case's work. */
	restore(undo: () => void): void {
		this.#owned.defer(undo);
	}

	/** At cleanup, once the work the case started settles: that work may still read what `release` frees. */
	free(release: () => unknown): void {
		this.#owned.defer(() => {
			const started = Promise.all(this.#pending);
			void this.observe(started.then(release));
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
	observe<T>(pending: Promise<T>): Promise<T> {
		this.#pending.push(Promise.allSettled([pending]).then(([result]) => result));
		return pending;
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

/** A case on a fresh project with in-memory settings. */
async function startCase(): Promise<InitCase> {
	const c = new InitCase();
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
	await c.wait(c.observe(Settings.init({ inMemory: true, cwd: project.path() })));
	return c;
}

interface OwnedMode {
	readonly mode: InteractiveMode;
	readonly session: TestSessionContext["session"];
	readonly sessionManager: TestSessionContext["sessionManager"];
	readonly term: ModeTerminal;
	readonly runner?: ExtensionRunner;
	/** Start the mode; the case waits for this start at its cleanup. */
	readonly init: () => Promise<void>;
}

/** A mode on its own terminal and in-memory session, owned by the case from its construction. */
async function createMode(
	c: InitCase,
	extension?: ExtensionFactory,
	settings?: Record<string, unknown>,
): Promise<OwnedMode> {
	const { session, sessionManager, tempDir } = await c.acquire(
		createTestSession({ inMemory: true, settingsOverrides: settings }),
		created => created.cleanup(),
	);
	let runner: ExtensionRunner | undefined;
	if (extension) {
		const runtime = new ExtensionRuntime();
		const loaded = await c.wait(
			loadExtensionFromFactory(extension, tempDir, new EventBus(), runtime, "init-lifetime"),
		);
		runner = new ExtensionRunner([loaded], runtime, tempDir, sessionManager, session.modelRegistry);
		Object.defineProperty(session, "extensionRunner", { configurable: true, get: () => runner });
	}
	const term = createModeTerminal();
	c.free(() => term.dispose());
	const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
	c.stop(() => mode.stop());
	c.stop(() => mode.shell.stop());
	const init = () => c.observe(mode.init({ suppressWelcomeIntro: true }));
	return { mode, session, sessionManager, term, runner, init };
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

/** Holds the first start of the case at its first await, before it installs anything. */
function holdFirstStart(c: InitCase): Hold {
	const hold = new Hold(c);
	const load = hintUsage.load.bind(hintUsage);
	vi.spyOn(hintUsage, "load").mockImplementation(async () => hold.pass(await load()));
	return hold;
}

/** Resolves once every microtask queued so far, and every one those queue, has run. */
function nextTurn(): Promise<void> {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	return turn.promise;
}

/** The `session-teardown` registrations that are installed. */
function trackTeardowns(): ReadonlySet<() => void> {
	const live = new Set<() => void>();
	const register = postmortem.register;
	vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
		const cancel = register(id, callback, options);
		if (id !== "session-teardown") return cancel;
		live.add(cancel);
		return () => {
			live.delete(cancel);
			cancel();
		};
	});
	return live;
}

interface InstalledApprovals {
	cfg: cfgProtocol.CfgApprovalHost | null;
	consent: autoQa.AutoQaConsentHandler | null;
}

/** The process-wide approval handlers that are installed. */
function trackApprovals(): InstalledApprovals {
	const installed: InstalledApprovals = { cfg: null, consent: null };
	const setCfg = cfgProtocol.setCfgApprovalHost;
	const setConsent = autoQa.setAutoQaConsentHandler;
	vi.spyOn(cfgProtocol, "setCfgApprovalHost").mockImplementation(host => {
		setCfg(host);
		installed.cfg = host;
	});
	vi.spyOn(autoQa, "setAutoQaConsentHandler").mockImplementation((handler, settings) => {
		setConsent(handler, settings);
		installed.consent = handler;
	});
	return installed;
}

it("leaves a successor its handlers, driver and teardown when a stopped init resumes and its mode stops again", async () => {
	const c = await startCase();
	const start = holdFirstStart(c);
	const teardowns = trackTeardowns();
	const installed = trackApprovals();
	const old = await createMode(c);
	const starting = old.init();
	await c.wait(start.entered);
	old.mode.stop();
	await c.wait(old.mode.shell.stop());
	const successor = await createMode(c);
	await c.wait(successor.init());
	const { cfg, consent } = installed;
	expect([cfg, consent]).not.toContain(null);
	const driver = activeTerminalDriver();
	expect(driver).toBe(successor.mode.shell.host!.driver);
	expect(teardowns.size).toBe(1);

	start.release();
	await c.wait(starting);
	expect(old.mode.isInitialized).toBe(false);
	expect(old.mode.shell.host).toBeUndefined();
	old.mode.stop();
	expect(installed).toEqual({ cfg, consent });
	expect(activeTerminalDriver()).toBe(driver);
	expect(teardowns.size).toBe(1);
});

it.each(["had started", "was held before it installed anything", "was starting its terminal"] as const)(
	"starts again after a stop that came when the first start %s",
	async moment => {
		const c = await startCase();
		const teardowns = trackTeardowns();
		const installed = trackApprovals();
		let runs = 0;
		const { mode, init } = await createMode(c, pi => {
			pi.on("session_start", (_event, ctx) => ctx.ui.setWidget(`run ${++runs}`, ["started"]));
		});
		let start: Hold | undefined;
		let first: Promise<void>;
		if (moment === "was starting its terminal") {
			const entered = Promise.withResolvers<void>();
			const startShell = mode.shell.start.bind(mode.shell);
			vi.spyOn(mode.shell, "start").mockImplementation(options => {
				const started = startShell(options);
				entered.resolve();
				return started;
			});
			first = init();
			await c.wait(entered.promise);
		} else if (moment === "was held before it installed anything") {
			start = holdFirstStart(c);
			first = init();
			await c.wait(start.entered);
		} else {
			first = init();
			await c.wait(first);
		}
		const firstRuns = runs;
		mode.stop();
		expect(mode.isInitialized).toBe(false);

		await c.wait(init());
		start?.release();
		await c.wait(first);
		expect(mode.isInitialized).toBe(true);
		expect(mode.shell.host).toBeDefined();
		expect(activeTerminalDriver()).toBe(mode.shell.host!.driver);
		expect(teardowns.size).toBe(1);
		expect([installed.cfg, installed.consent]).not.toContain(null);
		expect(runs).toBe(firstRuns + 1);
		expect(mode.hud.widgets.snapshot().above.map(widget => widget.key)).toEqual([`run ${runs}`]);
	},
);

it("keeps a concurrent init on the attempt in flight until that attempt ends", async () => {
	const c = await startCase();
	const { mode, init } = await createMode(c);
	const hooks = new Hold(c);
	vi.spyOn(mode, "initHooksAndCustomTools").mockImplementation(() => hooks.pass(undefined));
	const starting = init();
	await c.wait(hooks.entered);
	// Past the point where the mode takes events: a second caller still waits for the start to end.
	expect(mode.isInitialized).toBe(true);
	let joined = false;
	const joining = init().then(() => {
		joined = true;
	});
	await Promise.resolve();
	expect(joined).toBe(false);
	hooks.release();
	await c.wait(Promise.all([starting, joining]));
	expect(mode.isInitialized).toBe(true);
});

it("does not start a stopped mode again for an event that reaches it late", async () => {
	const c = await startCase();
	const { mode, init } = await createMode(c);
	await c.wait(init());
	mode.stop();
	await c.wait(mode.shell.stop());
	const restarted = vi.spyOn(mode, "init");
	await c.wait(mode.eventController.dispatchMainEvent({ type: "agent_start" }));
	expect(restarted).not.toHaveBeenCalled();
	expect(mode.shell.host).toBeUndefined();
});

it("drops an event that waited on a start the stop ended", async () => {
	const c = await startCase();
	const start = holdFirstStart(c);
	const { mode, init } = await createMode(c);
	const starting = init();
	await c.wait(start.entered);
	const working = vi.spyOn(mode, "ensureWorkingRow");
	const joined = Promise.withResolvers<void>();
	const join = mode.init.bind(mode);
	vi.spyOn(mode, "init").mockImplementation(options => {
		joined.resolve();
		return join(options);
	});
	const delivered = c.observe(mode.eventController.dispatchSessionEvent({ type: "agent_start" }));
	await c.wait(joined.promise);
	mode.stop();
	start.release();
	await c.wait(Promise.all([starting, delivered]));
	expect(working).not.toHaveBeenCalled();
	expect(mode.shell.host).toBeUndefined();
});

it("drops what a startup extension publishes after its mode stops", async () => {
	const c = await startCase();
	// Terminal titles reach the active driver only from a terminal process.
	const titles = captureTerminalWrites();
	c.restore(() => titles.restore());
	const handler = new Hold(c);
	const old = await createMode(c, pi => {
		pi.on("session_start", async (_event, ctx) => {
			await handler.pass(undefined);
			ctx.ui.setTitle("late extension title");
			ctx.ui.setWidget("late", ["late widget"]);
			ctx.ui.notify("late notice", "warning");
			ctx.ui.setEditorText("late editor text");
			ctx.ui.composer!.addKeyHandler(() => false);
			ctx.ui.addAutocompleteProvider(current => current);
		});
	});
	const starting = old.init();
	await c.wait(handler.entered);
	old.mode.stop();
	await c.wait(old.mode.shell.stop());
	const successor = await createMode(c);
	await c.wait(successor.init());
	const offset = successor.term.memory.output.length;
	const warned = vi.spyOn(old.mode, "showWarning");
	const keys = vi.spyOn(old.mode.composer, "addKeyHandler");
	const providers = vi.spyOn(old.mode, "addAutocompleteProvider");
	handler.release();
	await c.wait(starting);
	expect(successor.term.memory.output.slice(offset).join("")).not.toContain("late extension title");
	expect(old.mode.hud.widgets.snapshot().above.map(widget => widget.key)).not.toContain("late");
	expect(old.mode.composer.text()).not.toContain("late editor text");
	expect(warned).not.toHaveBeenCalled();
	expect(keys).not.toHaveBeenCalled();
	expect(providers).not.toHaveBeenCalled();
});

it("settles a startup extension's dialogs unanswered once its mode stops, mounting none", async () => {
	const c = await startCase();
	const handler = new Hold(c);
	const answers: Promise<boolean>[] = [];
	const { mode, init } = await createMode(c, pi => {
		pi.on("session_start", async (_event, ctx) => {
			answers.push(ctx.ui.confirm("First", "shown"), ctx.ui.confirm("Second", "queued behind it"));
			await handler.pass(undefined);
			answers.push(ctx.ui.confirm("Late", "asked after the stop"));
		});
	});
	const starting = init();
	await c.wait(handler.entered);
	const mounted = vi.spyOn(runStatus, "holdBlockedStatus");
	mode.stop();
	expect(mode.hookSelector).toBeUndefined();
	handler.release();
	await c.wait(starting);
	expect(mounted).not.toHaveBeenCalled();
	expect(await c.wait(Promise.all(answers))).toEqual([false, false, false]);
});

it("opens no terminal for a startup extension after its mode stops", async () => {
	const c = await startCase();
	const launched = vi
		.spyOn(terminalLaunch, "launchTerminal")
		.mockResolvedValue({ multiplexer: "tmux", placement: "window" });
	const handler = new Hold(c);
	let opened: Promise<PromiseSettledResult<unknown>[]> | undefined;
	const { mode, init } = await createMode(c, pi => {
		pi.on("session_start", async (_event, ctx) => {
			await handler.pass(undefined);
			opened = Promise.allSettled([
				ctx.ui.openTerminal?.({ multiplexer: "tmux", placement: "window", command: ["true"], cwd: process.cwd() }),
			]);
		});
	});
	const starting = init();
	await c.wait(handler.entered);
	mode.stop();
	handler.release();
	await c.wait(starting);
	const [outcome] = await c.wait(opened!);
	expect(outcome?.status).toBe("rejected");
	expect(launched).not.toHaveBeenCalled();
});

it("asks nothing about the coding-plan reserve once its mode stops", async () => {
	const c = await startCase();
	const { mode, session, init } = await createMode(c);
	let confirmer: UsageFallbackConfirmer | undefined;
	const setConfirmer = session.setUsageFallbackConfirmer.bind(session);
	vi.spyOn(session, "setUsageFallbackConfirmer").mockImplementation(next => {
		confirmer = next;
		setConfirmer(next);
	});
	await c.wait(init());
	mode.stop();
	const mounted = vi.spyOn(runStatus, "holdBlockedStatus");
	const answer = confirmer!({ from: "plan", to: "api", remainingPercent: 3 }, new AbortController().signal);
	expect(mounted).not.toHaveBeenCalled();
	expect(await c.wait(answer)).toBe(false);
});

it.each(["the terminal's", "one picked since"] as const)(
	"leaves a restarted mode %s theme when a theme load of its stopped start ends late",
	async shown => {
		const c = await startCase();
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
		const { mode, init } = await createMode(c);
		const following = new Hold(c);
		const load = themeLoader.loadTheme;
		vi.spyOn(themeLoader, "loadTheme").mockImplementation(async (name, options) =>
			following.pass(await load(name, options)),
		);
		await c.wait(init());
		await c.wait(following.entered);
		mode.stop();
		await c.wait(init());
		if (shown === "one picked since") {
			expect((await c.wait(c.observe(setTheme("light")))).success).toBe(true);
			const picked = currentTheme();
			following.release();
			await c.wait(nextTurn());
			expect(currentTheme()).toBe(picked);
		} else {
			const published = Promise.withResolvers<void>();
			c.restore(onThemeChange(() => published.resolve()));
			following.release();
			await c.wait(published.promise);
			expect(currentTheme().dark).toBe(true);
		}
	},
);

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

/** What the status line's modes come to after every call of the spied `setModes`. */
function shownModes(setModes: Mock<InteractiveMode["statusLine"]["setModes"]>): object {
	return Object.assign({}, ...setModes.mock.calls.map(([update]) => update));
}

it("completes a startup plan entry whose tool switch the stop interrupted, and reports it to the next start", async () => {
	const c = await startCase();
	const { mode, session, sessionManager, runner, init } = await createMode(c, () => {}, {
		"plan.defaultOnStartup": true,
	});
	// A session that records its model keeps the plan role's across a restore.
	sessionManager.appendModelChange(`${session.model!.provider}/${session.model!.id}`);
	const tools = holdPlanTools(c, session);
	// The plan role keeps the model and sets the effort: the entry then changes only the thinking level.
	vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
		model: session.model,
		thinkingLevel: ThinkingLevel.High,
		explicitThinkingLevel: true,
		warning: undefined,
	});
	const starting = init();
	await c.wait(tools.entered);
	mode.stop();
	// A turn streams when the switch completes: a live entry would steer plan context into it.
	let streaming = true;
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
	c.restore(() => Reflect.deleteProperty(session, "isStreaming"));
	const handler = vi.spyOn(session, "setPlanProposalHandler");
	const context = vi.spyOn(session, "sendPlanModeContext").mockResolvedValue(undefined);
	const modes = vi.spyOn(mode.statusLine, "setModes");
	const status = vi.spyOn(mode, "showStatus");
	const emitted = vi.spyOn(runner!, "emit");
	tools.release();
	await c.wait(starting);
	streaming = false;
	expect(handler).not.toHaveBeenCalled();
	expect(context).not.toHaveBeenCalled();
	expect(modes).not.toHaveBeenCalled();
	expect(status).not.toHaveBeenCalled();
	expect(emitted.mock.calls.map(([event]) => event.type)).not.toContain("mode_changed");
	expect(session.getPlanModeState()?.enabled).toBe(true);
	expect(session.configuredThinkingLevel()).toBe(ThinkingLevel.High);
	expect(sessionManager.buildSessionContext().mode).toBe("plan");

	await c.wait(init());
	expect(mode.planModeEnabled).toBe(true);
	expect(session.configuredThinkingLevel()).toBe(ThinkingLevel.High);
	expect(shownModes(modes)).toMatchObject({ plan: true });
});

it("starts no plan tool switch once the stop lands while startup resolves the plan file", async () => {
	const c = await startCase();
	const { mode, session, init } = await createMode(c, undefined, { "plan.defaultOnStartup": true });
	const resolve = session.getPlanReferencePath.bind(session);
	vi.spyOn(session, "getPlanReferencePath").mockImplementation(() => {
		mode.stop();
		return resolve();
	});
	const planState = vi.spyOn(session, "setPlanModeState");
	const tools = vi.spyOn(session, "setActiveToolsByName");
	await c.wait(init());
	expect(planState).not.toHaveBeenCalled();
	expect(tools).not.toHaveBeenCalled();
	expect(session.getPlanModeState()).toBeUndefined();
});

it("warns about no plan model a stopped startup failed to load", async () => {
	const c = await startCase();
	const { mode, session, init } = await createMode(c, undefined, { "plan.defaultOnStartup": true });
	const registry = session.modelRegistry;
	vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
		model: { ...session.model!, id: "init-lifetime-plan-model" },
		explicitThinkingLevel: false,
		warning: undefined,
	});
	vi.spyOn(registry, "hasConfiguredAuth").mockReturnValue(true);
	const metadata = new Hold(c);
	vi.spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async () => {
		await metadata.pass(undefined);
		throw new Error("metadata failed");
	});
	const starting = init();
	await c.wait(metadata.entered);
	mode.stop();
	const warned = vi.spyOn(mode, "showWarning");
	metadata.release();
	await c.wait(starting);
	expect(warned).not.toHaveBeenCalled();
});

it.each(["plan", "vibe", "goal"] as const)(
	"leaves the report of a recorded %s mode to the next start once the stop interrupted its restore",
	async recorded => {
		const c = await startCase();
		const { mode, session, sessionManager, init } = await createMode(c);
		let restore: Hold;
		if (recorded === "plan") {
			sessionManager.appendModeChange("plan", { planFilePath: "local://PLAN.md" });
			restore = holdPlanTools(c, session);
		} else if (recorded === "vibe") {
			c.restore(() => VibeSessionRegistry.resetGlobalForTests());
			sessionManager.appendModeChange("vibe", { previousTools: ["read"] });
			// The test session builds no vibe tools: the switch to them is held, then reported done.
			const tools = (restore = new Hold(c));
			vi.spyOn(session, "activateVibeTools").mockImplementation(() => tools.pass(undefined));
		} else {
			const now = Date.now();
			sessionManager.appendModeChange("goal", {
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
			const resuming = (restore = new Hold(c));
			const runtime = session.goalRuntime;
			const resume = runtime.onThreadResumed.bind(runtime);
			vi.spyOn(runtime, "onThreadResumed").mockImplementation(async options => resuming.pass(await resume(options)));
		}
		const starting = init();
		await c.wait(restore.entered);
		mode.stop();
		const modes = vi.spyOn(mode.statusLine, "setModes");
		const status = vi.spyOn(mode, "showStatus");
		restore.release();
		await c.wait(starting);
		expect(modes).not.toHaveBeenCalled();
		expect(status).not.toHaveBeenCalled();
		// A goal comes back paused: its next turn waits for the user.
		const restored = {
			plan: [mode.planModeEnabled, session.getPlanModeState()?.enabled],
			vibe: [mode.vibeModeEnabled, session.getVibeModeState()?.enabled],
			goal: [mode.goalModePaused, session.getGoalModeState()?.goal.status === "paused"],
		};
		expect(restored[recorded]).toEqual([true, true]);
		expect(sessionManager.buildSessionContext().mode).toBe(recorded === "goal" ? "goal_paused" : recorded);

		await c.wait(init());
		const reported = { plan: { plan: true }, vibe: { vibe: true }, goal: { goal: { enabled: false, paused: true } } };
		expect(shownModes(modes)).toMatchObject(reported[recorded]);
	},
);

it("connects no stream publisher once the stop lands while startup loads its redactor", async () => {
	const c = await startCase();
	const { mode, sessionManager, init } = await createMode(c);
	await c.acquire(
		streamSocketEndpoint(sessionManager.getCwd()).then(endpoint =>
			IpcServer.listen(endpoint, { framing: "lines" }, peer =>
				peer.start(
					() => {
						peer.send(JSON.stringify({ t: "welcome", proto: STREAM_LOCAL_PROTO, channel: "test", url: "test" }));
						peer.send(JSON.stringify({ t: "chat", msg: { name: "viewer", text: "late chat" } }));
					},
					() => {},
				),
			),
		),
		server => server.close(),
	);
	const redactor = new Hold(c);
	const load = StreamRedactor.load.bind(StreamRedactor);
	vi.spyOn(StreamRedactor, "load").mockImplementation(async (...args) => redactor.pass(await load(...args)));
	const starting = init();
	await c.wait(redactor.entered);
	mode.stop();
	const modes = vi.spyOn(mode.statusLine, "setModes");
	const status = vi.spyOn(mode, "showStatus");
	redactor.release();
	await c.wait(starting);
	expect(modes).not.toHaveBeenCalled();
	expect(status).not.toHaveBeenCalled();
});

it("logs a terminal hand-back that failed in a stopped start", async () => {
	const c = await startCase();
	const { mode, term, init } = await createMode(c);
	const entered = Promise.withResolvers<void>();
	const startShell = mode.shell.start.bind(mode.shell);
	vi.spyOn(mode.shell, "start").mockImplementation(options => {
		const started = startShell(options);
		entered.resolve();
		return started;
	});
	const warned = vi.spyOn(logger, "warn");
	const starting = init();
	await c.wait(entered.promise);
	vi.spyOn(term.memory.options.sink!, "flush").mockRejectedValue(new Error("the terminal went away"));
	mode.stop();
	await c.wait(starting);
	expect(warned.mock.calls.map(([, fields]) => fields?.error)).toEqual(["the terminal went away"]);
});

it("keeps the saved draft for the next start when the stop lands while startup reads it", async () => {
	const c = await startCase();
	const { mode, sessionManager, init } = await createMode(c);
	const reading = new Hold(c);
	// The read deletes the draft: the next start finds none.
	vi.spyOn(sessionManager, "consumeDraft")
		.mockResolvedValue(null)
		.mockImplementationOnce(() => reading.pass("draft of the last run"));
	const starting = init();
	await c.wait(reading.entered);
	mode.stop();
	reading.release();
	await c.wait(starting);
	await c.wait(init());
	expect(mode.composer.text()).toBe("draft of the last run");
});
