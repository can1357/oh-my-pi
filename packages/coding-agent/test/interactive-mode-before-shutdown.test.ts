import { beforeEach, describe, expect, it, vi } from "bun:test";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	Extension,
	ExtensionActions,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionHandler,
	SessionBeforeShutdownEvent,
	SessionBeforeShutdownResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem } from "@oh-my-pi/pi-utils";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode pre-quit extension gate", () => {
	let beforeShutdown: ExtensionHandler<SessionBeforeShutdownEvent, SessionBeforeShutdownResult>;
	let attempts: number;
	let laterHandlers: number;
	let shutdownEvents: number;
	let metadataAtShutdown: unknown;
	let quitCalled: PromiseWithResolvers<void>;

	const handlers: Extension["handlers"] = new Map([
		[
			"session_before_shutdown",
			[
				async (...args: unknown[]) => {
					attempts++;
					return beforeShutdown(args[0] as SessionBeforeShutdownEvent, args[1] as ExtensionContext);
				},
				async () => {
					laterHandlers++;
				},
			],
		],
		[
			"session_shutdown",
			[
				async () => {
					shutdownEvents++;
					for (const entry of h.session.sessionManager.getEntries()) {
						if (entry.type === "custom" && entry.customType === "exit-metadata") metadataAtShutdown = entry.data;
					}
				},
			],
		],
	]);
	const extension: Extension = {
		path: "/test/before-shutdown.ts",
		resolvedPath: "/test/before-shutdown.ts",
		handlers,
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
	// The prompts run on the shell: keys reach them through the terminal.
	const h = useModeHarness({
		startTerminal: true,
		sessionManager: dir => SessionManager.inMemory(dir),
		session: ({ dir, modelRegistry, sessionManager }) => ({
			extensionRunner: new ExtensionRunner([extension], new ExtensionRuntime(), dir, sessionManager, modelRegistry),
		}),
	});

	beforeEach(async () => {
		beforeShutdown = () => undefined;
		attempts = 0;
		laterHandlers = 0;
		shutdownEvents = 0;
		metadataAtShutdown = undefined;
		quitCalled = Promise.withResolvers<void>();
		vi.spyOn(postmortem, "quit").mockImplementation(async () => {
			quitCalled.resolve();
		});
		await h.mode.initHooksAndCustomTools();
	});

	const expectClosed = () => {
		expect(h.session.isDisposed).toBe(true);
		expect(shutdownEvents).toBe(1);
		expect(postmortem.quit).toHaveBeenCalledTimes(1);
	};
	const expectOpen = () => {
		expect(h.session.isDisposed).toBe(false);
		expect(shutdownEvents).toBe(0);
		expect(postmortem.quit).not.toHaveBeenCalled();
	};

	it("keeps the session open for an operator prompt whose keys stay its own, and records the answer before the shutdown notification", async () => {
		new InputController(h.mode).setupKeyHandlers();
		const entered = Promise.withResolvers<void>();
		beforeShutdown = async (_event, ctx) => {
			const answer = ctx.ui.input("Session outcome");
			entered.resolve();
			const goal = await answer;
			if (goal !== undefined) h.session.sessionManager.appendCustomEntry("exit-metadata", { goal });
		};
		const quitting = h.mode.shutdown();
		await entered.promise;
		expectOpen();
		expect(h.mode.hookInput).toBeDefined();
		// Ctrl+D edits the prompt's text instead of skipping it.
		h.term.type("ab");
		h.term.press("left");
		h.term.press("ctrl+d");
		expect(h.session.isDisposed).toBe(false);
		h.term.press("enter");
		await quitting;
		expect(metadataAtShutdown).toEqual({ goal: "a" });
		expect(laterHandlers).toBe(1);
		expectClosed();
	});

	it("cancels before anything is stopped and asks again on the next quit", async () => {
		beforeShutdown = () => (attempts === 1 ? { cancel: true } : undefined);
		await h.mode.shutdown();
		expectOpen();
		expect(h.mode.isShuttingDown).toBe(false);
		expect(laterHandlers).toBe(0);
		await h.mode.shutdown();
		expect(attempts).toBe(2);
		expect(laterHandlers).toBe(1);
		expectClosed();
	});

	it.each([
		["a further Ctrl+D", (m: InteractiveMode): void => m.handleCtrlD()],
		["a fatal close", (m: InteractiveMode): void => void m.shutdown({ cancellable: false })],
	] as const)("skips a pending prompt on %s, ignores its late cancel, and tears down once", async (_name, request) => {
		const entered = Promise.withResolvers<AbortSignal>();
		const late = Promise.withResolvers<SessionBeforeShutdownResult>();
		beforeShutdown = async event => {
			entered.resolve(event.signal);
			return late.promise;
		};
		const quitting = h.mode.shutdown();
		const signal = await entered.promise;
		request(h.mode);
		await quitting;
		expect(signal.aborted).toBe(true);
		expect(attempts).toBe(1);
		expect(laterHandlers).toBe(0);
		late.resolve({ cancel: true });
		await Promise.resolve();
		expectClosed();
	});

	it.each([
		["a forced close", (m: InteractiveMode) => m.shutdown({ cancellable: false })],
		[
			"an extension-requested shutdown",
			(m: InteractiveMode) => {
				m.requestShutdown();
				return quitCalled.promise;
			},
		],
	] as const)("never asks before %s", async (_name, close) => {
		await close(h.mode);
		expect(attempts).toBe(0);
		expectClosed();
	});

	it("keeps an extension shutdown requested during the prompt after the operator cancels", async () => {
		const entered = Promise.withResolvers<ExtensionContext>();
		const answer = Promise.withResolvers<SessionBeforeShutdownResult>();
		const waiting = Promise.withResolvers<void>();
		const idle = Promise.withResolvers<void>();
		vi.spyOn(h.session, "waitForIdle").mockImplementation(() => {
			waiting.resolve();
			return idle.promise;
		});
		beforeShutdown = async (_event, ctx) => {
			entered.resolve(ctx);
			return answer.promise;
		};
		const quitting = h.mode.shutdown();
		(await entered.promise).shutdown();
		expect(h.session.isDisposed).toBe(false);
		answer.resolve({ cancel: true });
		await quitting;
		expect(h.mode.shutdownRequested).toBe(true);
		await waiting.promise;
		expectOpen();
		idle.resolve();
		await quitCalled.promise;
		expect(attempts).toBe(1);
		expectClosed();
	});

	it("abandons a pending quit when its interactive UI stops", async () => {
		const entered = Promise.withResolvers<void>();
		beforeShutdown = async (_event, ctx) => {
			const answer = ctx.ui.input("Session outcome");
			entered.resolve();
			await answer;
		};
		const quitting = h.mode.shutdown();
		await entered.promise;
		h.mode.stop();
		await quitting;
		expectOpen();
		expect(h.mode.hookInput).toBeUndefined();
	});

	it("stops interactive UI before shell.stop() and flushes before postmortem.quit", async () => {
		h.mode.isInitialized = true;
		h.mode.setWorkingMessage("working...");
		let shellStopSettled = false;
		const stopEntered = Promise.withResolvers<void>();
		const stopGate = Promise.withResolvers<void>();
		const replaySpy = vi.spyOn(h.mode.shell.host!, "replayHistory");
		const origHostStop = h.mode.shell.host!.stop.bind(h.mode.shell.host!);
		vi.spyOn(h.mode.shell.host!, "stop").mockImplementationOnce(async () => {
			stopEntered.resolve();
			await stopGate.promise;
			await origHostStop();
			shellStopSettled = true;
		});

		const quitting = h.mode.shutdown();
		await stopEntered.promise;
		expect(h.mode.isInitialized).toBe(false);
		// With no worktree to remove, only promise callbacks separate the hand-back from the quit: a teardown that
		// does not await it has quit before the event loop turns.
		const turned = Promise.withResolvers<void>();
		setImmediate(turned.resolve);
		await turned.promise;
		expect(postmortem.quit).not.toHaveBeenCalled();

		stopGate.resolve();
		await quitting;
		await quitCalled.promise;

		expect(shellStopSettled).toBe(true);
		expect(replaySpy).not.toHaveBeenCalled();
		expectClosed();
	});

	it("completes shutdown best-effort when shell.stop() rejects", async () => {
		h.mode.isInitialized = true;
		const origHostStop = h.mode.shell.host!.stop.bind(h.mode.shell.host!);
		vi.spyOn(h.mode.shell.host!, "stop").mockImplementationOnce(async () => {
			await origHostStop();
			throw new Error("EIO");
		});

		await h.mode.shutdown();
		await quitCalled.promise;

		expect(h.mode.isInitialized).toBe(false);
		expect(h.mode.teardownFailed).toBe(false);
		expect(postmortem.quit).toHaveBeenCalledWith(0);
	});
});

async function createShutdownHost() {
	let actions: ExtensionContextActions | undefined;
	const state = {
		streaming: false,
		queued: 0,
		runActive: false,
		closed: false,
		restarts: 0,
		admitted: 0,
		pendingSubmission: false,
		settleAdmitted: undefined as (() => void) | undefined,
	};
	const errors: string[] = [];
	const runner = {
		initialize(_actions: ExtensionActions, contextActions: ExtensionContextActions) {
			actions = contextActions;
		},
		getComposerShapes: () => [],
		onError() {},
		async emit() {},
	};
	// Own data properties shadow the mode's accessors (which read private state this fake never has).
	const host = Object.create(
		InteractiveMode.prototype,
		Object.getOwnPropertyDescriptors({
			shutdownRequested: false,
			syncComposerShape() {},
			syncExtensionLinks() {},
			session: {
				extensionRunner: runner,
				get isStreaming() {
					return state.streaming;
				},
				get queuedMessageCount() {
					return state.queued;
				},
				get hasAdmittedSubmission() {
					return state.admitted > 0;
				},
				get isRunActive() {
					return state.runActive;
				},
				async waitForIdle() {},
				onBeforeSessionSwitchHooks: () => () => {},
				waitForAdmittedSubmissions() {
					if (state.admitted === 0) return Promise.resolve();
					const settled = Promise.withResolvers<void>();
					state.settleAdmitted = settled.resolve;
					return settled.promise;
				},
			},
			hasPendingSubmission: () => state.pendingSubmission,
			async shutdown() {
				state.closed = true;
			},
			async restart() {
				state.restarts++;
			},
			showError(message: string) {
				errors.push(message);
			},
			setToolUIContext() {},
			composer: { setText() {}, insertText() {}, text: () => "" },
			setWorkingMessage() {},
			toolOutputExpanded: false,
			setToolsExpanded() {},
			get isShuttingDown() {
				return state.closed;
			},
		}),
	) as InteractiveModeContext;
	const controller = new ExtensionUiController(host);
	await controller.initHooksAndCustomTools();
	if (!actions) throw new Error("Extension runtime was not initialized");
	return { host, actions, state, errors };
}

async function flushShutdown() {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

describe("InteractiveMode extension-requested restart", () => {
	it("forwards ctx.restart() to the host restart", async () => {
		const { actions, state, errors } = await createShutdownHost();
		if (!actions.restart) throw new Error("expected restart action");
		await actions.restart();
		expect(state.restarts).toBe(1);
		expect(state.closed).toBe(false);
		expect(errors).toEqual([]);
	});
});

describe("InteractiveMode extension-requested shutdown", () => {
	it("an idle background request closes the initialized host without terminal input", async () => {
		const { actions, state, errors } = await createShutdownHost();
		actions.shutdown();
		await flushShutdown();
		expect(state.closed).toBe(true);
		expect(errors).toEqual([]);
	});

	it("keeps the request pending until streaming, queued input, the open run and a foreground submission settle", async () => {
		const { host, actions, state, errors } = await createShutdownHost();
		state.streaming = true;
		actions.shutdown();
		await flushShutdown();
		expect(state.closed).toBe(false);

		state.streaming = false;
		state.queued = 1;
		await host.checkShutdownRequested();
		expect(state.closed).toBe(false);

		state.queued = 0;
		state.runActive = true;
		await host.checkShutdownRequested();
		expect(state.closed).toBe(false);

		state.runActive = false;
		state.pendingSubmission = true;
		await host.checkShutdownRequested();
		expect(state.closed).toBe(false);

		state.pendingSubmission = false;
		host.requestShutdown();
		await flushShutdown();
		expect(state.closed).toBe(true);
		expect(errors).toEqual([]);
	});

	it("waits for an admitted extension submission and re-evaluates the turn it started", async () => {
		const { host, actions, state, errors } = await createShutdownHost();
		state.admitted = 1;
		actions.shutdown();
		await flushShutdown();
		expect(state.closed).toBe(false);

		// The submission dispatches a turn as it settles: still not a shutdown boundary.
		state.streaming = true;
		state.admitted = 0;
		state.settleAdmitted?.();
		await flushShutdown();
		expect(state.closed).toBe(false);

		state.streaming = false;
		host.requestShutdown();
		await flushShutdown();
		expect(state.closed).toBe(true);
		expect(errors).toEqual([]);
	});
});
