/**
 * End-to-end tests for `ctx.ui.getInputActivity()`, the read-only snapshot
 * extensions consult before delivering unsolicited messages during an operator
 * interaction. Exercises real `InteractiveMode`, `ExtensionRunner`,
 * `submitInteractiveInput`, `InputController`, and non-interactive UI contexts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type Api, Effort, type Model } from "@oh-my-pi/pi-ai";
import { jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { type Extension, type ExtensionUIContext } from "../src/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { submitInteractiveInput } from "../src/main";
import { createAcpExtensionUiContext } from "../src/modes/acp/acp-agent";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { cfgStartupQuiet } from "../src/modes/settings";
import type { SubmissionActivity, SubmittedUserInput } from "../src/modes/types";
import type { OverlayHandle } from "../src/ui/shell";
import { initTheme } from "../src/ui/theme/service";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { EventBus } from "../src/utils/event-bus";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

describe("extension input activity", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let model: Model<Api>;
	let originalHome: string | undefined;
	let mode: InteractiveMode | undefined;
	let session: AgentSession | undefined;
	let term: ModeTerminal | undefined;

	beforeAll(async () => {
		initTheme();
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-input-activity-");
		originalHome = process.env.HOME;
		process.env.HOME = tempDir.path();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		cfgStartupQuiet.set(Settings.instance, true);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const resolved = registry.find("anthropic", "claude-sonnet-4-5");
		if (!resolved) throw new Error("Expected anthropic model claude-sonnet-4-5 to exist");
		model = resolved;
	});

	beforeEach(() => {
		vi.spyOn(os, "homedir").mockReturnValue(tempDir.path());
	});

	afterEach(async () => {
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
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	async function createMode(extensions: Extension[] = []): Promise<{
		mode: InteractiveMode;
		session: AgentSession;
		runner: ExtensionRunner;
	}> {
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), `s-${Bun.nanoseconds()}`));
		const runtime = new ExtensionRuntime();
		const runner = new ExtensionRunner(extensions, runtime, tempDir.path(), sessionManager, registry);
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [], thinkingLevel: Effort.Medium },
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: registry,
			toolRegistry: new Map(),
			promptTemplates: [],
			extensionRunner: runner,
		});
		term = createModeTerminal({ columns: 100, rows: 30 });
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, new EventBus(), term.frame);
		await mode.init({ suppressWelcomeIntro: true });
		return { mode, session, runner };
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
		created.composer.pendingImages.push({ type: "image", mimeType: "image/png", data: "AA==" });
		expect(ui.getInputActivity().hasDraft).toBe(true);
		created.composer.pendingImages.length = 0;
		expect(ui.getInputActivity().hasDraft).toBe(false);
	});

	it("reports editor-area dialogs (selector, input, editor, custom) and clears once closed", async () => {
		const { mode: created, runner } = await createMode();
		const ui = runner.getUIContext();

		// Hook selector (editor-area dialog via #presentDialog)
		const selectorAbort = new AbortController();
		const selectorPromise = ui.select("Pick one", ["a", "b"], { signal: selectorAbort.signal });
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: false, dialogOpen: true });
		selectorAbort.abort();
		await selectorPromise;
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: true, dialogOpen: false });

		// Hook input
		const inputAbort = new AbortController();
		const inputPromise = ui.input("Name", "placeholder", { signal: inputAbort.signal });
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: false, dialogOpen: true });
		inputAbort.abort();
		await inputPromise;
		expect(ui.getInputActivity()).toMatchObject({ editorFocused: true, dialogOpen: false });

		// Non-overlay custom component (mounts directly via showEditorAreaDialog without #presentDialog)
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

		// Ensure no stale references remain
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

		// Ask dialog mounts in dock.slot("ask") and keeps composer focused if a draft exists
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

		// Approval dialog mounts in dock.slot("approval")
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

		// Drive submitInteractiveInput with a paused session.prompt to verify submitting stays true until onPromptAdmitted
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

		// Error before onPromptAdmitted must never leak submitting = true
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

		// Enter submission waits on input hook -> submitting is true while hook is pending
		const enterPromise = created.composer.onSubmit?.("hello world", ["hello world"]);
		await Bun.sleep(0);
		expect(ui.getInputActivity().submitting).toBe(true);

		hookGate.resolve();
		await enterPromise;
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(false);

		// Submission whose prompt dispatch rejects must clear submitting and restore draft
		promptSpy.mockRejectedValueOnce(new Error("prompt exploded"));
		created.composer.setText("");
		await created.composer.onSubmit?.("will explode", ["will explode"]);
		expect(ui.getInputActivity().submitting).toBe(false);
		expect(ui.getInputActivity().hasDraft).toBe(true);

		// Submission whose input hook pipeline rejects must also clear submitting and restore draft
		const emitSpy = vi.spyOn(runner, "emitInput").mockRejectedValueOnce(new Error("input hook rejected"));
		created.composer.setText("");
		await created.composer.onSubmit?.("hook rejects", ["hook rejects"]);
		expect(emitSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(false);
		expect(ui.getInputActivity().hasDraft).toBe(true);
	});

	it("keeps submitting true across inline /loop resolution (including mode_changed) until prompt admission", async () => {
		const modeChangedActivities: ReturnType<ExtensionUIContext["getInputActivity"]>[] = [];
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
		const promptSpy = vi.spyOn(createdSession, "prompt").mockImplementation(async (_text, options) => {
			expect(ui.getInputActivity().submitting).toBe(true);
			await admittedGate.promise;
			options?.onPromptAdmitted?.();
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
		await submitPromise;
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(ui.getInputActivity().submitting).toBe(false);

		// Bare /loop toggles loop mode off without a prompt and settles submitting cleanly
		await created.composer.onSubmit?.("/loop", ["/loop"]);
		expect(ui.getInputActivity().submitting).toBe(false);
	});

	it("clears submitting when continue (.) is admitted even while the resumed turn is still streaming", async () => {
		const { mode: created, session: createdSession, runner } = await createMode();
		const ui = runner.getUIContext();

		// Seed a completed user+assistant turn so resume() takes the directive prompt continuation path
		const now = Date.now();
		createdSession.agent.state.messages.push(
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
		// Settled on admission while finishGate is still open (turn still streaming)
		expect(ui.getInputActivity().submitting).toBe(false);

		finishGate.resolve();
		await resumePromise;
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
		// Second submission is still awaiting admission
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

	it("preserves all state-machine invariants across 300 seeded random interaction transitions", async () => {
		const { mode: created, runner } = await createMode();
		const ui = runner.getUIContext();

		// Deterministic SplitMix64 PRNG
		let state = 0x9e3779b97f4a7c15n;
		const nextU32 = (): number => {
			state = (state + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
			let z = state;
			z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
			z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
			z = z ^ (z >> 31n);
			return Number(z & 0xffffffffn);
		};
		const randInt = (max: number): number => nextU32() % max;

		const overlays: OverlayHandle[] = [];
		let editorDialog: OverlayHandle | undefined;
		const activeSubmissions = new Map<SubmissionActivity, boolean>();
		let pendingInput: SubmittedUserInput | undefined;
		let pendingStarted = false;
		const externalNode = jsx("text", { text: "external" }) as UiNode;

		const assertMatchesOracle = (step: number): void => {
			const snap = ui.getInputActivity();
			const expectedDialog = overlays.length > 0 || editorDialog !== undefined;
			const expectedDraft = created.composer.text().length > 0 || created.composer.pendingImages.length > 0;
			let expectedSubmitting = pendingInput !== undefined && !pendingStarted;
			for (const isOpen of activeSubmissions.values()) {
				if (isOpen) expectedSubmitting = true;
			}
			const expectedFocused = created.shell.focused() === created.composer.field;
			expect(snap, `step ${step}`).toEqual({
				editorFocused: expectedFocused,
				dialogOpen: expectedDialog,
				hasDraft: expectedDraft,
				submitting: expectedSubmitting,
			});
			// Core invariant: when an editor-area dialog or overlay is open and took focus, composer is not focused
			if (editorDialog !== undefined && created.shell.focused() === editorDialog.node) {
				expect(snap.editorFocused, `step ${step} editor dialog focus`).toBe(false);
				expect(snap.dialogOpen, `step ${step} editor dialog open`).toBe(true);
			}
		};

		for (let step = 0; step < 300; step++) {
			const action = randInt(11);
			switch (action) {
				case 0: // Open overlay
					if (overlays.length < 4) {
						overlays.push(created.shell.overlays.show(() => jsx("text", { text: `ov-${step}` })));
					}
					break;
				case 1: // Close random overlay
					if (overlays.length > 0) {
						const idx = randInt(overlays.length);
						const [ov] = overlays.splice(idx, 1);
						ov?.close();
					}
					break;
				case 2: // Open or replace editor-area dialog
					editorDialog = created.showEditorAreaDialog(() => jsx("text", { text: `ed-${step}` }));
					break;
				case 3: // Close editor-area dialog
					if (editorDialog) {
						editorDialog.close();
						editorDialog = undefined;
					}
					break;
				case 4: // Mutate text draft
					created.composer.setText(randInt(2) === 0 ? "" : `draft-${step}`);
					break;
				case 5: // Mutate image attachment
					if (created.composer.pendingImages.length > 0 && randInt(2) === 0) {
						created.composer.pendingImages.pop();
					} else if (created.composer.pendingImages.length < 3) {
						created.composer.pendingImages.push({ type: "image", mimeType: "image/png", data: "AA==" });
					}
					break;
				case 6: // Track new submission
					if (activeSubmissions.size < 5) {
						activeSubmissions.set(created.trackSubmission(), true);
					}
					break;
				case 7: // Settle a tracked submission (possibly twice to verify idempotency)
					if (activeSubmissions.size > 0) {
						const handles = [...activeSubmissions.keys()];
						const picked = handles[randInt(handles.length)]!;
						picked.settle();
						if (randInt(2) === 0) picked.settle();
						activeSubmissions.set(picked, false);
					}
					break;
				case 8: // Start or advance pending submission
					if (!pendingInput) {
						pendingInput = created.startPendingSubmission({ text: `p-${step}` }, { clearEditor: false });
						pendingStarted = false;
					} else if (!pendingStarted) {
						created.markPendingSubmissionStarted(pendingInput);
						pendingStarted = true;
					} else {
						created.finishPendingSubmission(pendingInput);
						pendingInput = undefined;
						pendingStarted = false;
					}
					break;
				case 9: // Cancel pending submission
					if (pendingInput && !pendingStarted) {
						created.cancelPendingSubmission();
						pendingInput = undefined;
						pendingStarted = false;
					}
					break;
				case 10: // Focus shift when no modal covers composer
					if (overlays.length === 0 && !editorDialog) {
						created.shell.focus(randInt(2) === 0 ? externalNode : created.composer.field);
					}
					break;
			}
			assertMatchesOracle(step);
		}

		// Drain everything cleanly and verify zero leaked state
		while (overlays.length > 0) overlays.pop()!.close();
		if (editorDialog) {
			editorDialog.close();
			editorDialog = undefined;
		}
		created.composer.setText("");
		created.composer.pendingImages.length = 0;
		for (const handle of activeSubmissions.keys()) handle.settle();
		activeSubmissions.clear();
		if (pendingInput) {
			created.finishPendingSubmission(pendingInput);
			pendingInput = undefined;
			pendingStarted = false;
		}
		created.shell.focus(created.composer.field);
		expect(ui.getInputActivity()).toEqual({
			editorFocused: true,
			dialogOpen: false,
			hasDraft: false,
			submitting: false,
		});
	});
});
