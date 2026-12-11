/**
 * End-to-end tests for `ctx.ui.getInputActivity()`, the read-only snapshot
 * extensions consult before delivering unsolicited messages during an operator
 * interaction. Exercises real `InteractiveMode`, `ExtensionRunner`,
 * `submitInteractiveInput`, `InputController`, `Composer`, `RemoteAgentSession`,
 * and non-interactive UI contexts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type Api, Effort, type ImageContent, type Model } from "@oh-my-pi/pi-ai";
import { jsx } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { type Extension, type ExtensionInputActivity, type ExtensionUIContext } from "../src/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { submitInteractiveInput } from "../src/main";
import { createAcpExtensionUiContext } from "../src/modes/acp/acp-agent";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { cfgStartupQuiet } from "../src/modes/settings";
import { AgentRegistry } from "../src/registry/agent-registry";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { RemoteAgentSession, SessionHostClient } from "../src/thread/remote-agent-session";
import { type RpcEndpoint, type RpcFrame, RpcLink, type RpcMethod } from "../src/thread/rpc";
import { type SessionBridgeClient, type SessionHostProtocol, type SessionOpened } from "../src/thread/session-mirror";
import { AGENT_SESSION_HOST_KIND } from "../src/thread/services/agents-protocol";
import { SESSION_HOST_SERVE, SessionPublisher } from "../src/thread/session-publisher";
import { initTheme } from "../src/ui/theme/service";
import { EventBus } from "../src/utils/event-bus";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

const SAMPLE_IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "AA==" };

function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

function seedCompletedTurn(session: AgentSession, model: Model<Api>): void {
	const now = Date.now();
	session.agent.state.messages.push(
		{ role: "user", content: "earlier question", timestamp: now - 1000 },
		{
			role: "assistant",
			content: [{ type: "text", text: "earlier answer" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: now,
		},
	);
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await Bun.sleep(5);
	}
}

describe("extension input activity", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let model: Model<Api>;
	let mode: InteractiveMode | undefined;
	let session: AgentSession | undefined;
	let term: ModeTerminal | undefined;
	const extraCleanups: Array<() => Promise<void> | void> = [];

	beforeAll(async () => {
		initTheme();
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-input-activity-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		cfgStartupQuiet.set(Settings.instance, true);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			cacheDbPath: path.join(tempDir.path(), "models.db"),
		});
		const resolved = registry.find("anthropic", "claude-sonnet-4-5");
		if (!resolved) throw new Error("Expected anthropic model claude-sonnet-4-5 to exist");
		model = resolved;
	});

	beforeEach(() => {
		vi.spyOn(os, "homedir").mockReturnValue(tempDir.path());
	});

	afterEach(async () => {
		while (extraCleanups.length > 0) {
			await extraCleanups.pop()?.();
		}
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		mode = undefined;
		session = undefined;
		term = undefined;
	});

	afterAll(() => {
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	async function createMode(
		extensions: Extension[] = [],
		settingOverrides: Record<string, unknown> = {},
	): Promise<{
		mode: InteractiveMode;
		session: AgentSession;
		runner: ExtensionRunner;
		term: ModeTerminal;
	}> {
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), `s-${Bun.nanoseconds()}`));
		const runtime = new ExtensionRuntime();
		const runner = new ExtensionRunner(extensions, runtime, tempDir.path(), sessionManager, registry);
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [], thinkingLevel: Effort.Medium },
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, ...settingOverrides }),
			modelRegistry: registry,
			toolRegistry: new Map(),
			promptTemplates: [],
			extensionRunner: runner,
		});
		term = createModeTerminal({ columns: 100, rows: 30 });
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, new EventBus(), term.frame);
		await mode.init({ suppressWelcomeIntro: true });
		return { mode, session, runner, term };
	}

	async function createRemoteSessionPair(): Promise<{
		workerSession: AgentSession;
		remote: RemoteAgentSession;
	}> {
		const workerManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), `w-${Bun.nanoseconds()}`));
		const workerSession = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Worker"], tools: [], messages: [], thinkingLevel: Effort.Medium },
			}),
			sessionManager: workerManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: registry,
			toolRegistry: new Map(),
			promptTemplates: [],
		});

		const channel = new MessageChannel();
		type WorkerHostApi = { host: RpcMethod<[], SessionPublisher> };
		type MainHostApi = { host: RpcMethod<[], SessionHostClient> };
		const workerLink = new RpcLink<WorkerHostApi, Record<string, never>>(portEndpoint(channel.port1), {
			name: "worker↔main",
		});
		const mainLink = new RpcLink<Record<string, never>, MainHostApi>(portEndpoint(channel.port2), {
			name: "main↔worker",
		});
		workerLink.exportClass<SessionPublisher, SessionHostProtocol>(
			AGENT_SESSION_HOST_KIND,
			(value): value is SessionPublisher => value instanceof SessionPublisher,
			SESSION_HOST_SERVE,
		);
		mainLink.importClass<SessionHostClient, SessionHostProtocol>(
			AGENT_SESSION_HOST_KIND,
			remote => new SessionHostClient(remote),
		);

		let openedSnapshot: SessionOpened | undefined;
		const noopBridge = {
			remote: {
				id: 1,
				notify: (method: string, ...args: unknown[]) => {
					if (method === "opened") openedSnapshot = args[0] as SessionOpened;
				},
				call: async () => undefined,
				callSync: () => [],
			},
		} as unknown as SessionBridgeClient;
		const publisher = new SessionPublisher(workerSession, noopBridge);
		if (!openedSnapshot) throw new Error("Expected SessionPublisher to emit opened snapshot");
		workerLink.handle("host", () => publisher);

		const host = await mainLink.call("host");
		const remote = new RemoteAgentSession({
			key: openedSnapshot.key,
			home: "w1",
			agentId: "worker-resume-test",
			host,
			state: openedSnapshot.state,
			messages: openedSnapshot.messages,
			modelRegistry: registry,
		});

		extraCleanups.push(async () => {
			remote.close("test end");
			mainLink.close("test end");
			workerLink.close("test end");
			channel.port1.close();
			channel.port2.close();
			await workerSession.dispose();
		});

		return { workerSession, remote };
	}

	it("reports an idle, focused, empty composer as free for unsolicited messages via ctx.ui.getInputActivity()", async () => {
		const { runner } = await createMode();
		const ui = runner.getUIContext();
		expect(ui.getInputActivity()).toEqual({
			editorFocused: true,
			dialogOpen: false,
			hasDraft: false,
			submitting: false,
		});
	});

	it("reports a draft, including an image-only one, and clears when emptied", async () => {
		const { mode: created, runner } = await createMode();
		const ui = runner.getUIContext();
		created.composer.setText("half a thought");
		expect(ui.getInputActivity().hasDraft).toBe(true);
		created.composer.setText("");
		expect(ui.getInputActivity().hasDraft).toBe(false);
		created.composer.pendingImages.push(SAMPLE_IMAGE);
		expect(ui.getInputActivity().hasDraft).toBe(true);
		created.composer.pendingImages.length = 0;
		expect(ui.getInputActivity().hasDraft).toBe(false);
	});

	it("reports editor-area dialogs (selector, input, custom) and clears once closed", async () => {
		const { mode: created, runner } = await createMode();
		const ui = runner.getUIContext();

		const selectorAbort = new AbortController();
		const selectorPromise = ui.select("Pick one", ["a", "b"], { signal: selectorAbort.signal });
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: false, dialogOpen: true });
		selectorAbort.abort();
		await selectorPromise;
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: true, dialogOpen: false });

		const inputAbort = new AbortController();
		const inputPromise = ui.input("Name", "placeholder", { signal: inputAbort.signal });
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: false, dialogOpen: true });
		inputAbort.abort();
		await inputPromise;
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: true, dialogOpen: false });

		let closeCustom: ((val: string) => void) | undefined;
		const customPromise = ui.custom<string>((_host, _theme, _kb, done) => {
			closeCustom = done;
			return jsx("text", { text: "custom prompt" });
		});
		await Bun.sleep(0);
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: false, dialogOpen: true });
		closeCustom!("done");
		expect(await customPromise).toBe("done");
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: true, dialogOpen: false });

		expect(created.getInputActivity()).toEqual({
			editorFocused: true,
			dialogOpen: false,
			hasDraft: false,
			submitting: false,
		});
	});

	it("reports ask and approval dock dialogs even while composer holds a draft", async () => {
		const { mode: created, runner } = await createMode();
		const ui = runner.getUIContext();

		created.composer.setText("draft text");
		const askAbort = new AbortController();
		const askPromise = ui.askDialog?.(
			[{ id: "q1", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
			{ signal: askAbort.signal },
		);
		expect(ui.getInputActivity()).toMatchObject({ dialogOpen: true, hasDraft: true });
		askAbort.abort();
		await askPromise;
		expect(ui.getInputActivity()).toMatchObject({ dialogOpen: false, hasDraft: true });
		created.composer.setText("");

		const approvalAbort = new AbortController();
		const approvalPromise = ui.approve?.(
			{ compact: "Run bash?", full: "Run bash: echo hi" },
			{ signal: approvalAbort.signal },
		);
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: false, dialogOpen: true });
		approvalAbort.abort();
		await approvalPromise;
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: true, dialogOpen: false });
	});

	it("reports overlays (pickers, sheets, custom overlay) and clears when closed", async () => {
		const { mode: created, runner } = await createMode();
		const ui = runner.getUIContext();

		const overlay = created.shell.overlays.show(() => jsx("text", { text: "sheet" }));
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: false, dialogOpen: true });
		overlay.close();
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: true, dialogOpen: false });
	});

	it("tracks pending submission handoff and submitInteractiveInput admission/error lifecycle", async () => {
		const { mode: created, session: createdSession, runner } = await createMode();
		const ui = runner.getUIContext();

		const input = created.startPendingSubmission({ text: "queued for the loop" });
		expect(ui.getInputActivity().submitting).toBe(true);
		created.markPendingSubmissionStarted(input);
		expect(ui.getInputActivity().submitting).toBe(false);
		created.finishPendingSubmission(input);

		const admittedGate = Promise.withResolvers<void>();
		const finishGate = Promise.withResolvers<void>();
		const promptSpy = vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await admittedGate.promise;
			options?.onPromptAdmitted?.();
			expect(ui.getInputActivity().submitting).toBe(false);
			await finishGate.promise;
			return true;
		});

		const pendingInput = created.startPendingSubmission({ text: "real submit" });
		const submitPromise = submitInteractiveInput(created, createdSession, pendingInput);
		await Bun.sleep(0);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(true);

		admittedGate.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		finishGate.resolve();
		await submitPromise;
		expect(ui.getInputActivity().submitting).toBe(false);

		promptSpy.mockRejectedValueOnce(new Error("boom"));
		const failingInput = created.startPendingSubmission({ text: "will fail" });
		await submitInteractiveInput(created, createdSession, failingInput);
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("tracks Enter submissions across async input hooks and clears submitting on hook or prompt rejection", async () => {
		const hookGate = Promise.withResolvers<void>();
		const ext = await loadExtensionFromFactory(
			api => {
				api.on("input", async () => {
					await hookGate.promise;
					return undefined;
				});
			},
			tempDir.path(),
			new EventBus(),
			new ExtensionRuntime(),
			"test-input-hook",
		);

		const { mode: created, session: createdSession, runner } = await createMode([ext]);
		const ui = runner.getUIContext();

		const promptSpy = vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			options?.onPromptAdmitted?.();
			return true;
		});

		const enterPromise = created.composer.onSubmit?.("hello world", ["hello world"]);
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(true);

		hookGate.resolve();
		await enterPromise;
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(false);

		promptSpy.mockRejectedValueOnce(new Error("prompt exploded"));
		created.composer.setText("");
		await created.composer.onSubmit?.("will explode", ["will explode"]);
		expect(ui.getInputActivity().submitting).toBe(false);
		expect(ui.getInputActivity().hasDraft).toBe(true);

		const emitSpy = vi.spyOn(runner, "emitInput").mockRejectedValueOnce(new Error("input hook rejected"));
		created.composer.setText("");
		await created.composer.onSubmit?.("hook rejects", ["hook rejects"]);
		expect(emitSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(false);
		expect(ui.getInputActivity().hasDraft).toBe(true);
	});

	it("keeps submitting true across inline /loop resolution (including mode_changed) until prompt admission", async () => {
		const modeChangedActivities: ExtensionInputActivity[] = [];
		const ext = await loadExtensionFromFactory(
			api => {
				api.on("mode_changed", (_event, ctx) => {
					modeChangedActivities.push(ctx.ui.getInputActivity());
				});
			},
			tempDir.path(),
			new EventBus(),
			new ExtensionRuntime(),
			"test-loop-observer",
		);

		const { mode: created, session: createdSession, runner } = await createMode([ext]);
		const ui = runner.getUIContext();

		const admittedGate = Promise.withResolvers<void>();
		const finishGate = Promise.withResolvers<void>();
		const promptSpy = vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await admittedGate.promise;
			options?.onPromptAdmitted?.();
			await finishGate.promise;
			return true;
		});

		const submitPromise = created.composer.onSubmit?.("/loop 1 run the first iteration", [
			"/loop 1 run the first iteration",
		]);
		await Bun.sleep(0);
		expect(modeChangedActivities.length).toBeGreaterThan(0);
		expect(modeChangedActivities.every(snap => snap.submitting)).toBe(true);
		expect(ui.getInputActivity().submitting).toBe(true);

		admittedGate.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		finishGate.resolve();
		await submitPromise;
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(false);

		await created.composer.onSubmit?.("/loop", ["/loop"]);
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("keeps submitting true across /plan <prompt> (including mode_changed) until prompt admission on both idle and streaming paths", async () => {
		const modeChangedActivities: ExtensionInputActivity[] = [];
		const ext = await loadExtensionFromFactory(
			api => {
				api.on("mode_changed", (_event, ctx) => {
					modeChangedActivities.push(ctx.ui.getInputActivity());
				});
			},
			tempDir.path(),
			new EventBus(),
			new ExtensionRuntime(),
			"test-plan-observer",
		);

		const { mode: created, session: createdSession, runner } = await createMode([ext], { "plan.enabled": true });
		const ui = runner.getUIContext();

		// 1. Idle waiter path: Enter /plan <prompt> -> #enterPlanMode() emits mode_changed -> startPendingSubmission -> submitInteractiveInput
		const idleAdmitted = Promise.withResolvers<void>();
		const idleFinish = Promise.withResolvers<void>();
		const promptSpy = vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await idleAdmitted.promise;
			options?.onPromptAdmitted?.();
			await idleFinish.promise;
			return true;
		});

		const waiterPromise = created.getUserInput();
		const planSubmit = created.composer.onSubmit?.("/plan design the rollout", ["/plan design the rollout"]);
		const pendingInput = await waiterPromise;
		await planSubmit;

		expect(modeChangedActivities.length).toBeGreaterThan(0);
		expect(modeChangedActivities.every(snap => snap.submitting)).toBe(true);
		// Still true across waiter handoff before submitInteractiveInput admits it
		expect(ui.getInputActivity().submitting).toBe(true);

		const dispatchPromise = submitInteractiveInput(created, createdSession, pendingInput);
		await Bun.sleep(0);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(true);

		idleAdmitted.resolve();
		await Bun.sleep(0);
		// Settled at admission while the turn is still in flight
		expect(ui.getInputActivity().submitting).toBe(false);

		idleFinish.resolve();
		await dispatchPromise;
		expect(ui.getInputActivity().submitting).toBe(false);

		// Bare /plan exits plan mode without leaving submitting stuck
		await created.composer.onSubmit?.("/plan", ["/plan"]);
		expect(ui.getInputActivity().submitting).toBe(false);

		// 2. Streaming steer path: /plan <prompt> while streaming steers directly via session.prompt(..., { onPromptAdmitted })
		modeChangedActivities.length = 0;
		const steerAdmitted = Promise.withResolvers<void>();
		const steerFinish = Promise.withResolvers<void>();
		Object.defineProperty(createdSession, "isStreaming", { configurable: true, get: () => true });
		extraCleanups.push(() => {
			Reflect.deleteProperty(createdSession, "isStreaming");
		});
		promptSpy.mockImplementationOnce(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await steerAdmitted.promise;
			options?.onPromptAdmitted?.();
			await steerFinish.promise;
			return true;
		});

		const steerPlanSubmit = created.composer.onSubmit?.("/plan steer while busy", ["/plan steer while busy"]);
		await waitForCondition(() => promptSpy.mock.calls.length === 2);
		expect(modeChangedActivities.length).toBeGreaterThan(0);
		expect(modeChangedActivities.every(snap => snap.submitting)).toBe(true);
		expect(ui.getInputActivity().submitting).toBe(true);

		steerAdmitted.resolve();
		await Bun.sleep(0);
		// Settled at admission while steer turn is still in flight
		expect(ui.getInputActivity().submitting).toBe(false);

		steerFinish.resolve();
		await steerPlanSubmit;
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("keeps submitting true while typed /retry awaits viewSession.retry() and clears on settle or rejection", async () => {
		const { mode: created, session: createdSession, runner } = await createMode();
		const ui = runner.getUIContext();

		const retryGate = Promise.withResolvers<boolean>();
		const retrySpy = vi.spyOn(createdSession, "retry").mockImplementation(() => retryGate.promise);

		const retrySubmit = created.composer.onSubmit?.("/retry", ["/retry"]);
		await Bun.sleep(0);
		expect(retrySpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(true);

		retryGate.resolve(true);
		await retrySubmit;
		expect(ui.getInputActivity().submitting).toBe(false);

		retrySpy.mockRejectedValueOnce(new Error("retry failed"));
		await created.composer.onSubmit?.("/retry", ["/retry"]);
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("tracks Ctrl+Enter (follow-up) submissions through hooks and prompt admission while the turn stays in flight", async () => {
		const hookGate = Promise.withResolvers<void>();
		const ext = await loadExtensionFromFactory(
			api => {
				api.on("input", async () => {
					await hookGate.promise;
					return undefined;
				});
			},
			tempDir.path(),
			new EventBus(),
			new ExtensionRuntime(),
			"test-followup-hook",
		);

		const { mode: created, session: createdSession, runner, term: createdTerm } = await createMode([ext]);
		const ui = runner.getUIContext();

		const admittedGate = Promise.withResolvers<void>();
		const finishGate = Promise.withResolvers<void>();
		const promptSpy = vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await admittedGate.promise;
			options?.onPromptAdmitted?.();
			await finishGate.promise;
			return true;
		});

		created.composer.setText("queued follow-up");
		// Default app.message.followUp binding (Ctrl+Q / Ctrl+Enter)
		createdTerm.press("ctrl+q");
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(true);
		expect(promptSpy).toHaveBeenCalledTimes(0);

		hookGate.resolve();
		await waitForCondition(() => promptSpy.mock.calls.length === 1);
		expect(ui.getInputActivity().submitting).toBe(true);

		admittedGate.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		finishGate.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("keeps submitting true across /queue preparation and clears at admission while the turn stays in flight", async () => {
		const { mode: created, session: createdSession, runner } = await createMode();
		const ui = runner.getUIContext();

		const admittedGate = Promise.withResolvers<void>();
		const finishGate = Promise.withResolvers<void>();
		const promptSpy = vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await admittedGate.promise;
			options?.onPromptAdmitted?.();
			await finishGate.promise;
			return true;
		});

		const queueSubmit = created.composer.onSubmit?.("/queue queued task", ["/queue queued task"]);
		await waitForCondition(() => promptSpy.mock.calls.length === 1);
		expect(ui.getInputActivity().submitting).toBe(true);

		admittedGate.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		finishGate.resolve();
		await queueSubmit;
		expect(ui.getInputActivity().submitting).toBe(false);

		// While streaming, /queue awaits session.followUp() and stays submitting until queued
		const followUpGate = Promise.withResolvers<void>();
		Object.defineProperty(createdSession, "isStreaming", { configurable: true, get: () => true });
		extraCleanups.push(() => {
			Reflect.deleteProperty(createdSession, "isStreaming");
		});
		const followUpSpy = vi.spyOn(createdSession, "followUp").mockImplementation(() => followUpGate.promise);

		const streamingQueue = created.composer.onSubmit?.("/queue second task", ["/queue second task"]);
		await waitForCondition(() => followUpSpy.mock.calls.length === 1);
		expect(ui.getInputActivity().submitting).toBe(true);

		followUpGate.resolve();
		await streamingQueue;
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("reports submitting true while Enter and Ctrl+Enter wait on loading attachments and clears when the draft is replaced or cleared", async () => {
		const { mode: created, session: createdSession, runner, term: createdTerm } = await createMode();
		const ui = runner.getUIContext();

		// 1. Enter held on loading attachment -> submitting stays true through attachment load and prompt prep -> clears at admission
		const enterAdmitted = Promise.withResolvers<void>();
		const enterFinish = Promise.withResolvers<void>();
		const promptSpy = vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await enterAdmitted.promise;
			options?.onPromptAdmitted?.();
			await enterFinish.promise;
			return true;
		});

		const enterLoad = created.composer.beginAttachment("image");
		created.composer.insertText("describe this");
		created.composer.submit();
		expect(promptSpy).toHaveBeenCalledTimes(0);
		expect(ui.getInputActivity().submitting).toBe(true);

		enterLoad.land(SAMPLE_IMAGE, { w: 16, h: 16 }, "local://enter.png");
		await waitForCondition(() => promptSpy.mock.calls.length === 1);
		expect(ui.getInputActivity().submitting).toBe(true);

		enterAdmitted.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		enterFinish.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		// 2. Ctrl+Enter held on loading attachment -> submitting stays true through attachment load -> clears at admission
		const followUpAdmitted = Promise.withResolvers<void>();
		const followUpFinish = Promise.withResolvers<void>();
		promptSpy.mockImplementationOnce(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await followUpAdmitted.promise;
			options?.onPromptAdmitted?.();
			await followUpFinish.promise;
			return true;
		});

		const followUpLoad = created.composer.beginAttachment("image");
		created.composer.insertText("follow-up image");
		createdTerm.press("ctrl+q");
		await Bun.sleep(0);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(true);

		followUpLoad.land(SAMPLE_IMAGE, { w: 16, h: 16 }, "local://followup.png");
		await waitForCondition(() => promptSpy.mock.calls.length === 2);
		expect(ui.getInputActivity().submitting).toBe(true);

		followUpAdmitted.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		followUpFinish.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		// 3. Replacing the draft drops the held send and clears submitting immediately
		const droppedByReplace = created.composer.beginAttachment("image");
		created.composer.submit();
		expect(ui.getInputActivity().submitting).toBe(true);
		created.composer.setDraft("brand new draft");
		expect(ui.getInputActivity().submitting).toBe(false);
		droppedByReplace.land(SAMPLE_IMAGE, { w: 8, h: 8 }, "local://dropped1.png");
		await Bun.sleep(0);
		expect(promptSpy).toHaveBeenCalledTimes(2);
		expect(ui.getInputActivity().submitting).toBe(false);

		// 4. Clearing the draft drops a held Ctrl+Enter send and clears submitting immediately
		created.composer.clearDraft();
		const droppedByClear = created.composer.beginAttachment("image");
		createdTerm.press("ctrl+q");
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(true);
		created.composer.clearDraft();
		expect(ui.getInputActivity().submitting).toBe(false);
		droppedByClear.land(SAMPLE_IMAGE, { w: 8, h: 8 }, "local://dropped2.png");
		await Bun.sleep(0);
		expect(promptSpy).toHaveBeenCalledTimes(2);
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("clears submitting when continue (.) is admitted even while the resumed turn is still streaming", async () => {
		const { mode: created, session: createdSession, runner } = await createMode();
		const ui = runner.getUIContext();

		seedCompletedTurn(createdSession, model);

		const admittedGate = Promise.withResolvers<void>();
		const finishGate = Promise.withResolvers<void>();
		const promptSpy = vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await admittedGate.promise;
			options?.onPromptAdmitted?.();
			await finishGate.promise;
			return true;
		});

		const resumePromise = submitInteractiveInput(created, createdSession, {
			text: ".",
			cancelled: false,
			started: true,
			resume: true,
		});
		await Bun.sleep(0);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(true);

		admittedGate.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		finishGate.resolve();
		await resumePromise;
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("forwards RemoteAgentSession.resume({ onAdmitted }) across RPC so submitting clears before the worker turn finishes", async () => {
		const { mode: created, runner } = await createMode();
		const ui = runner.getUIContext();
		const { workerSession, remote } = await createRemoteSessionPair();

		seedCompletedTurn(workerSession, model);

		const admittedGate = Promise.withResolvers<void>();
		const finishGate = Promise.withResolvers<void>();
		let workerPromptStarted = false;
		const workerPromptSpy = vi.spyOn(workerSession, "prompt").mockImplementation(async (_text, options) => {
			workerPromptStarted = true;
			await admittedGate.promise;
			options?.onPromptAdmitted?.();
			await finishGate.promise;
			return true;
		});

		const agentId = "worker-resume-test";
		const prevRecord = AgentRegistry.global().get(agentId);
		AgentRegistry.global().register({
			id: agentId,
			displayName: "worker",
			kind: "sub",
			session: remote,
			sessionFile: null,
			status: "idle",
		});
		extraCleanups.push(() => {
			AgentRegistry.global().unregister(agentId);
			if (prevRecord) AgentRegistry.global().register(prevRecord);
		});

		await created.focusAgentSession(agentId);

		// Drive the focused remote continue shortcut (.) through the real composer submit path
		const submitPromise = created.composer.onSubmit?.(".", ["."]);
		await waitForCondition(() => workerPromptStarted);
		expect(workerPromptSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(true);

		admittedGate.resolve();
		await waitForCondition(() => !ui.getInputActivity().submitting);
		// Cleared across RPC while the worker's resumed turn is still held open on finishGate
		expect(ui.getInputActivity().submitting).toBe(false);

		finishGate.resolve();
		await submitPromise;
		expect(ui.getInputActivity().submitting).toBe(false);

		// Error/rejection path on remote resume clears submitting cleanly
		workerSession.agent.replaceMessages([]);
		await created.composer.onSubmit?.(".", ["."]);
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("tracks overlapping real composer submissions until every submission is admitted", async () => {
		const { mode: created, session: createdSession, runner } = await createMode();
		const ui = runner.getUIContext();

		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const finish = Promise.withResolvers<void>();
		let call = 0;
		vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			const idx = call++;
			await gates[idx]!.promise;
			options?.onPromptAdmitted?.();
			await finish.promise;
			return true;
		});

		const first = created.composer.onSubmit?.("first prompt", ["first prompt"]);
		const second = created.composer.onSubmit?.("second prompt", ["second prompt"]);
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(true);

		gates[0]!.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(true);

		gates[1]!.resolve();
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(false);

		finish.resolve();
		await Promise.all([first, second]);
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("returns all-false snapshots for non-interactive UI contexts (no-op runner and ACP)", () => {
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), `s-${Bun.nanoseconds()}`));
		const runner = new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, registry);
		expect(runner.getUIContext().getInputActivity()).toEqual({
			editorFocused: false,
			dialogOpen: false,
			hasDraft: false,
			submitting: false,
		});

		const acpUi: ExtensionUIContext = createAcpExtensionUiContext({} as never, () => "acp-session", undefined);
		expect(acpUi.getInputActivity()).toEqual({
			editorFocused: false,
			dialogOpen: false,
			hasDraft: false,
			submitting: false,
		});
	});
});
