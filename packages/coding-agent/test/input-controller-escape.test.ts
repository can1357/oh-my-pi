import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { FileSlashCommand } from "@oh-my-pi/pi-coding-agent/extensibility/slash-commands";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgDoubleEscapeAction } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { vocalizer } from "@oh-my-pi/pi-coding-agent/tts/vocalizer";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { createInputContext, type InputContextOptions, pngImage, submitDraft } from "./helpers/tcodingagen16";

const INTERRUPT = { reason: USER_INTERRUPT_LABEL };

/** A context with key and submit handlers installed and an `onInputCallback`; `esc()` interrupts. */
function setup(options: InputContextOptions = {}) {
	const onInput = vi.fn();
	const t = createInputContext({ ...options, ctx: { onInputCallback: onInput, ...options.ctx } });
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	return {
		...t,
		controller,
		onInput,
		esc: () => controller.handleInterrupt(),
		submit: (text: string) => submitDraft(t.editor, text),
	};
}

beforeEach(async () => {
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe("InputController escape behavior", () => {
	it("prefers canceling a pending optimistic submission before aborting the session", async () => {
		const t = setup({ ctx: { working: "turn" } });
		t.fn.cancelPendingSubmission.mockReturnValue(true);
		await t.submit("hello");

		expect(t.fn.startPendingSubmission).toHaveBeenCalledWith(
			{ text: "hello", richText: ["hello"], images: undefined, imageLinks: undefined, streamingBehavior: "steer" },
			{ clearEditor: false },
		);
		expect(t.onInput).toHaveBeenCalledWith(t.fn.startPendingSubmission.mock.results[0]?.value);

		t.esc();
		expect(t.fn.cancelPendingSubmission).toHaveBeenCalledTimes(1);
		expect(t.session.clearQueue).not.toHaveBeenCalled();
		expect(t.session.abort).not.toHaveBeenCalled();
	});

	it("preserves text arriving after Enter while idle submission awaits", async () => {
		const t = setup();
		t.fn.startPendingSubmission.mockImplementation((input, options) => {
			if (!options?.preserveDraft && options?.clearEditor !== false) t.editor.setText("");
			return { ...input, cancelled: false, started: false };
		});
		const submission = t.submit("first line");
		t.editor.setText("paste tail after Enter");
		await submission;
		expect(t.editor.expandedText()).toBe("paste tail after Enter");
		expect(t.onInput).toHaveBeenCalledTimes(1);
	});

	it("runs /btw as a builtin side request instead of steering the active stream", async () => {
		const t = setup({ session: { isStreaming: true } });
		await t.submit("/btw why is it doing that?");
		expect(t.fn.handleBtwCommand).toHaveBeenCalledWith("why is it doing that?", undefined);
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("/btw why is it doing that?");
	});

	describe("side file commands", () => {
		const sitrep: FileSlashCommand = {
			name: "sitrep",
			description: "Situation report",
			content: "Situation report. Focus: $ARGUMENTS",
			side: true,
			source: "via OMP User",
		};
		const plain: FileSlashCommand = { ...sitrep, name: "plain", side: undefined };
		const malformed = "Report {% if focus %} unclosed";

		function withCommands(commands: FileSlashCommand[], options: InputContextOptions = {}) {
			const t = setup({
				...options,
				ctx: { fileSlashCommands: new Set(commands.map(cmd => cmd.name)), ...options.ctx },
				session: { slashCommands: commands, ...options.session },
			});
			const followUp = (text: string) => {
				t.editor.setText(text);
				return t.controller.handleFollowUp();
			};
			return { ...t, followUp };
		}

		/** Compacting, with a `queueCompactionMessage` spy. */
		function compacting(commands: FileSlashCommand[]) {
			const queueCompactionMessage = vi.fn();
			const t = withCommands(commands, { ctx: { queueCompactionMessage }, session: { isCompacting: true } });
			return { ...t, queued: () => queueCompactionMessage.mock.calls.map(call => call[0]) };
		}

		it("answers a bare side command as a /btw side question while a turn streams", async () => {
			const t = withCommands([sitrep], { session: { isStreaming: true } });
			t.editor.setText("/sitrep");
			await t.submit("/sitrep");

			expect(t.fn.handleBtwCommand).toHaveBeenCalledWith("Situation report. Focus:", undefined, "/sitrep");
			expect(t.session.prompt).not.toHaveBeenCalled();
			expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("/sitrep");
			expect(t.editor.expandedText()).toBe("");
		});

		it("passes arguments into the side question, routing namespaced commands by their full name", async () => {
			for (const name of ["sitrep", "acme:sitrep"]) {
				const t = withCommands([{ ...sitrep, name }]);
				await t.submit(`/${name} the migration`);
				expect(t.fn.handleBtwCommand).toHaveBeenCalledWith(
					"Situation report. Focus: the migration",
					undefined,
					`/${name} the migration`,
				);
				expect(t.onInput).not.toHaveBeenCalled();
			}
		});

		it("sends a non-side file command to the main session, even with a malformed template", async () => {
			for (const command of [plain, { ...plain, content: malformed }]) {
				const t = withCommands([command]);
				await t.submit("/plain");
				expect(t.fn.handleBtwCommand).not.toHaveBeenCalled();
				expect(t.onInput).toHaveBeenCalledTimes(1);
			}
		});

		it("reports a malformed side template and hands the submission back on Enter and Ctrl+Enter", async () => {
			const t = withCommands([{ ...sitrep, content: malformed }]);
			await t.submit("/sitrep the migration");
			expect(t.editor.expandedText()).toBe("/sitrep the migration");
			await t.followUp("/sitrep again");
			expect(t.editor.expandedText()).toBe("/sitrep again");

			expect(t.ctx.showError).toHaveBeenCalledTimes(2);
			expect(t.fn.handleBtwCommand).not.toHaveBeenCalled();
			expect(t.onInput).not.toHaveBeenCalled();
			expect(t.editor.addToHistory).not.toHaveBeenCalled();
		});

		it("lets a skill win over a side file command registered under its /skill: name", async () => {
			const t = compacting([{ ...sitrep, name: "skill:foo" }]);
			t.fn.skillCommands.set("skill:foo", {});
			await t.submit("/skill:foo");
			await t.followUp("/skill:foo");
			expect(t.fn.handleBtwCommand).not.toHaveBeenCalled();
			expect(t.queued()).toEqual(["/skill:foo", "/skill:foo"]);
		});

		it("lets an extension command of the same name win over a side file command", async () => {
			const extensionRunner = {
				getShortcuts: () => new Map(),
				getCommand: (name: string) => (name === "sitrep" ? { name } : undefined),
				hasHandlers: () => false,
			};
			const t = withCommands([sitrep], { session: { extensionRunner } });
			await t.submit("/sitrep");
			expect(t.fn.handleBtwCommand).not.toHaveBeenCalled();
			expect(t.session.prompt).toHaveBeenCalledWith("/sitrep", { images: undefined, richText: ["/sitrep"] });
		});

		it("answers Enter and Ctrl+Enter side commands during compaction instead of queueing them", async () => {
			const t = compacting([sitrep]);
			await t.followUp("/sitrep the migration");
			expect(t.editor.expandedText()).toBe("");
			await t.submit("/sitrep");
			expect(t.fn.handleBtwCommand.mock.calls).toEqual([
				["Situation report. Focus: the migration", undefined, "/sitrep the migration"],
				["Situation report. Focus:", undefined, "/sitrep"],
			]);
			expect(t.queued()).toEqual([]);
		});

		it("still queues Ctrl+Enter non-side and builtin-named commands during compaction", async () => {
			const t = compacting([plain, { ...sitrep, name: "compact" }]);
			await t.followUp("/plain");
			await t.followUp("/compact");
			expect(t.fn.handleBtwCommand).not.toHaveBeenCalled();
			expect(t.queued()).toEqual(["/plain", "/compact"]);
		});

		it("does not carry an Enter side command's attached image into the next submission", async () => {
			const t = withCommands([sitrep]);
			t.editor.pendingImages.push(pngImage());
			t.editor.pendingImageLinks.push(undefined);
			await t.submit("/sitrep [Image #1]");
			expect(t.fn.handleBtwCommand).toHaveBeenCalledTimes(1);
			expect(t.editor.pendingImages).toEqual([]);

			await t.submit("next message");
			expect(t.fn.startPendingSubmission).toHaveBeenCalledWith(
				expect.objectContaining({ text: "next message", images: undefined }),
				expect.anything(),
			);
		});

		it("keeps text typed while an input hook delays a side command", async () => {
			const extensionRunner = {
				getShortcuts: () => new Map(),
				getCommand: () => undefined,
				hasHandlers: (event: string) => event === "input",
				emitInput: vi.fn(async () => {
					t.editor.setText("typed while the hook ran");
					return undefined;
				}),
			};
			const t = withCommands([sitrep], { session: { extensionRunner } });
			t.editor.pendingImages.push(pngImage());
			t.editor.pendingImageLinks.push(undefined);
			await t.submit("/sitrep [Image #1]");

			expect(t.fn.handleBtwCommand).toHaveBeenCalledTimes(1);
			expect(t.editor.expandedText()).toBe("typed while the hook ran");
			expect(t.editor.pendingImages).toEqual([]);
		});
	});

	it("aborts the turn on Esc, backgrounding running tools only when a message was queued", () => {
		const idle = setup({ ctx: { working: "turn" } });
		idle.esc();
		expect(idle.fn.cancelPendingSubmission).toHaveBeenCalledTimes(1);
		expect(idle.session.clearQueue).toHaveBeenCalledTimes(1);
		// A user-facing reason makes the aborted turn read as a deliberate interrupt.
		expect(idle.session.abort).toHaveBeenCalledWith({ ...INTERRUPT, detachTools: false });

		const queued = setup({ ctx: { working: "turn" } });
		queued.session.clearQueue.mockReturnValue({ steering: [{ text: "use tabs instead" }], followUp: [] });
		queued.esc();
		expect(queued.editor.expandedText()).toContain("use tabs instead");
		expect(queued.session.abort).toHaveBeenCalledWith({ ...INTERRUPT, detachTools: true });
	});

	it("pauses the loop on Esc, aborting only a streaming iteration", () => {
		for (const streaming of [true, false]) {
			const t = setup({ ctx: { loopModeEnabled: true, pauseLoop: vi.fn() }, session: { isStreaming: streaming } });
			t.esc();
			expect(t.ctx.pauseLoop).toHaveBeenCalledTimes(1);
			expect(t.fn.cancelPendingSubmission).toHaveBeenCalledTimes(1);
			if (streaming) expect(t.session.abort).toHaveBeenCalledWith(INTERRUPT);
			else expect(t.session.abort).not.toHaveBeenCalled();
		}
	});

	it("hands a queued compaction back when Esc cancels a loop iteration still in setup", () => {
		// Prompt setup: the session counts as streaming, but no agent turn (and so no agent_end) exists yet.
		const t = setup({ ctx: { loopModeEnabled: true, pauseLoop: vi.fn() }, session: { isStreaming: true } });
		t.ctx.yieldCompaction = { text: "/compact", sessionId: "session", leafId: null };
		t.ctx.compactionQueuedMessages.push({ text: "held behind it", mode: "followUp" });
		t.esc();

		expect(t.ctx.yieldCompaction).toBeUndefined();
		expect(t.ctx.compactionQueuedMessages).toEqual([]);
		expect(t.editor.expandedText()).toContain("/compact");
		expect(t.editor.expandedText()).toContain("held behind it");
	});

	it.each([
		["background compaction", { isBackgroundCompacting: true }, "abortCompaction"],
		["bash", { isBashRunning: true }, "abortBash"],
		["python", { isEvalRunning: true }, "abortEval"],
	] as const)("aborts %s before an overlapping stream", (_name, state, abort) => {
		const t = setup({ session: { isStreaming: true, ...state } });
		t.esc();
		expect(t.session[abort]).toHaveBeenCalledTimes(1);
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.ctx.showTreeSelector).not.toHaveBeenCalled();
	});

	it("keeps every overlapping /mcp test cancellable and consumes ownership on dispatch", () => {
		const t = setup({ session: { isStreaming: true } });
		const handlers = [vi.fn(), vi.fn()];
		for (const handler of handlers) t.ctx.mcpTestEscapeHandlers.add(handler);
		t.esc();
		for (const handler of handlers) expect(handler).toHaveBeenCalledTimes(1);
		expect(t.session.abort).not.toHaveBeenCalled();
		// One press consumes the ownership: the next Esc reaches the stream abort.
		expect(t.ctx.mcpTestEscapeHandlers.size).toBe(0);

		t.esc();
		for (const handler of handlers) expect(handler).toHaveBeenCalledTimes(1);
		expect(t.session.abort).toHaveBeenCalledWith(INTERRUPT);
	});

	it("dismisses an active /btw panel before the stream, pending submission, bash, loop and maintenance", () => {
		const t = setup({
			ctx: { working: "turn", loopModeEnabled: true },
			session: { isStreaming: true, isBashRunning: true, isCompacting: true },
		});
		t.fn.hasActiveBtw.mockReturnValue(true);
		t.esc();

		expect(t.fn.handleBtwEscape).toHaveBeenCalledTimes(1);
		expect(t.fn.cancelPendingSubmission).not.toHaveBeenCalled();
		for (const abort of ["clearQueue", "abort", "abortBash", "abortCompaction"] as const)
			expect(t.session[abort]).not.toHaveBeenCalled();
		expect(t.ctx.loopModeEnabled).toBe(true);
	});

	it("aborts a streaming turn on the first Esc, including one just submitted", async () => {
		const streaming = setup({ session: { isStreaming: true } });
		streaming.esc();

		const submitted = setup();
		await submitted.submit("fix issue #4921");
		submitted.session.isStreaming = true;
		Object.assign(submitted.ctx, { working: undefined });
		submitted.esc();
		expect(submitted.fn.cancelPendingSubmission).not.toHaveBeenCalled();

		for (const t of [streaming, submitted]) {
			expect(t.session.abort).toHaveBeenCalledTimes(1);
			expect(t.session.abort).toHaveBeenCalledWith(INTERRUPT);
			expect(t.ctx.showStatus).not.toHaveBeenCalledWith("Press Esc again within 2s to cancel streaming.");
		}
	});

	it("returns a focused subagent view to main on Esc without aborting it or its maintenance (#2819)", () => {
		const t = setup({ ctx: { focusedAgentId: "Worker" }, session: { isCompacting: true, isRetrying: true } });
		t.esc();
		expect(t.ctx.unfocusSession).toHaveBeenCalledTimes(1);
		for (const abort of ["abort", "abortCompaction", "abortRetry"] as const)
			expect(t.session[abort]).not.toHaveBeenCalled();
	});

	it("stops only the viewed subagent on the Stop control, keeping the draft, the view and the main turn", () => {
		const agent = { abort: vi.fn(async (_options?: unknown) => {}) };
		const pauseLoop = vi.fn();
		const t = setup({
			ctx: { focusedAgentId: "Worker", viewSession: agent, working: "turn", loopModeEnabled: true, pauseLoop },
			session: { isStreaming: true },
		});
		t.editor.setText("half a thought");
		t.editor.node.handlers.onAction?.("interrupt", { type: "action", key: "", act: "interrupt", mods: [] } as never);

		expect(agent.abort.mock.calls).toEqual([[INTERRUPT]]);
		expect(t.editor.expandedText()).toBe("half a thought");
		expect(t.ctx.unfocusSession).not.toHaveBeenCalled();
		expect(pauseLoop).not.toHaveBeenCalled();
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.session.clearQueue).not.toHaveBeenCalled();
	});

	it("leaves the side question or tangent on its chip's click, stopping neither the viewed subagent nor main", () => {
		for (const chip of ["btw", "tangent"] as const) {
			const agent = { abort: vi.fn(async (_options?: unknown) => {}) };
			const t = setup({
				ctx: { focusedAgentId: "Worker", viewSession: agent, working: "turn" },
				session: { isStreaming: true },
			});
			t.fn.hasActiveBtw.mockReturnValue(chip === "btw");
			t.fn.handleTangentEscape.mockReturnValue(chip === "tangent");
			t.editor.setText("half a thought");
			t.editor.node.handlers.onAction?.("composer.back", {
				type: "action",
				key: "",
				act: "composer.back",
				mods: [],
			} as never);

			expect(chip === "btw" ? t.fn.handleBtwEscape : t.fn.handleTangentEscape).toHaveBeenCalledTimes(1);
			expect(t.editor.expandedText()).toBe("half a thought");
			expect(t.ctx.unfocusSession).not.toHaveBeenCalled();
			expect(agent.abort).not.toHaveBeenCalled();
			expect(t.session.abort).not.toHaveBeenCalled();
		}
	});

	it("aborts main-view maintenance on Esc, logging abort failures while treating it as handled", () => {
		const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const t = setup({ session: { isCompacting: true, isRetrying: true } });
		t.session.abortCompaction.mockImplementation(() => {
			throw new Error("compaction boom");
		});
		t.session.abortRetry.mockImplementation(() => {
			throw new Error("retry boom");
		});
		t.esc();

		expect(t.ctx.unfocusSession).not.toHaveBeenCalled();
		expect(t.session.abortCompaction).toHaveBeenCalledTimes(1);
		expect(t.session.abortRetry).toHaveBeenCalledTimes(1);
		expect(debug).toHaveBeenCalledWith("Failed to abort compaction", { error: "compaction boom" });
		expect(debug).toHaveBeenCalledWith("Failed to abort retry", { error: "retry boom" });
		expect(t.session.abort).not.toHaveBeenCalled();
	});

	it.each([
		[undefined, "showUserMessageSelector"],
		["none", undefined],
		["tree", "showTreeSelector"],
	] as const)("double-Esc with action %p opens %p without replaying scrollback", (action, selector) => {
		if (action) cfgDoubleEscapeAction.override(Settings.instance, action);
		const t = setup();
		t.esc();
		t.esc();
		for (const name of ["showUserMessageSelector", "showTreeSelector"] as const)
			expect(t.fn[name]).toHaveBeenCalledTimes(name === selector ? 1 : 0);
		// Replaying history rewrites the whole transcript and wedges double-Esc on long sessions.
		expect(t.fn.shell.host.replayHistory).not.toHaveBeenCalled();
	});

	it("ends a wait on background jobs on the first Esc instead of arming the rewind selector", () => {
		const t = setup();
		const { isAwaitingAsyncWork, stopAwaitingAsyncWork } = t.fn.eventController;
		isAwaitingAsyncWork.mockReturnValue(true);
		t.esc();
		expect(stopAwaitingAsyncWork).toHaveBeenCalledTimes(1);

		// The wait is over: Esc goes back to its idle meaning, a fresh double-Esc.
		isAwaitingAsyncWork.mockReturnValue(false);
		t.esc();
		expect(t.ctx.showUserMessageSelector).not.toHaveBeenCalled();
		t.esc();
		expect(t.ctx.showUserMessageSelector).toHaveBeenCalledTimes(1);
		expect(stopAwaitingAsyncWork).toHaveBeenCalledTimes(1);
	});

	it("cancels a pending prompt or a running `!` command before ending a background-job wait", () => {
		const pending = setup({ ctx: { working: "turn" } });
		pending.fn.cancelPendingSubmission.mockReturnValue(true);
		const bash = setup({ ctx: { working: "turn" }, session: { isBashRunning: true } });
		for (const t of [pending, bash]) {
			t.fn.eventController.isAwaitingAsyncWork.mockReturnValue(true);
			t.esc();
			expect(t.fn.eventController.stopAwaitingAsyncWork).not.toHaveBeenCalled();
			expect(t.session.abort).not.toHaveBeenCalled();
		}
		expect(pending.fn.cancelPendingSubmission).toHaveBeenCalledTimes(1);
		expect(bash.session.abortBash).toHaveBeenCalledTimes(1);
	});

	it("preserves typed text on Esc and does not count the next Esc toward a double-Esc", () => {
		const t = setup();
		t.esc(); // empty editor: arms double-Esc timer
		t.editor.setText("draft message");
		t.esc(); // preserves text, must also reset the timer
		expect(t.editor.expandedText()).toBe("draft message");
		t.editor.setText("");
		t.esc(); // empty again: should only re-arm, not trigger

		expect(t.ctx.showTreeSelector).not.toHaveBeenCalled();
		expect(t.ctx.showUserMessageSelector).not.toHaveBeenCalled();
		expect(t.session.abort).not.toHaveBeenCalled();
	});

	it("silences TTS before aborting an overlapping loop turn (#6118) or arming double-Esc (#4521)", () => {
		const clear = vi.spyOn(vocalizer, "clear").mockImplementation(() => {});
		const isSpeaking = vi.spyOn(vocalizer, "isSpeaking").mockReturnValue(true);
		const loop = setup({ ctx: { loopModeEnabled: true, pauseLoop: vi.fn() }, session: { isStreaming: true } });
		loop.esc();
		expect(loop.ctx.pauseLoop).not.toHaveBeenCalled();
		expect(loop.session.abort).not.toHaveBeenCalled();

		const idle = setup();
		idle.esc();
		expect(clear).toHaveBeenCalledTimes(2);
		// A second Esc after silence must NOT fire the double-Esc gesture — the first consumed the arm.
		isSpeaking.mockReturnValue(false);
		idle.esc();
		expect(idle.ctx.showTreeSelector).not.toHaveBeenCalled();
		expect(idle.ctx.showUserMessageSelector).not.toHaveBeenCalled();
	});
});

describe("InputController Ctrl+C behavior", () => {
	it("sync-flushes the session JSONL on the first (editor clear) and second (shutdown) Ctrl+C", () => {
		const t = setup();
		t.controller.handleCtrlC();
		expect(t.ctx.clearEditor).toHaveBeenCalledTimes(1);
		expect(t.fn.sessionManager.flushSync).toHaveBeenCalledTimes(1);
		expect(t.ctx.shutdown).not.toHaveBeenCalled();

		t.controller.handleCtrlC();
		expect(t.ctx.shutdown).toHaveBeenCalledTimes(1);
		expect(t.fn.sessionManager.flushSync).toHaveBeenCalledTimes(2);
	});
});

describe("InputController double-tap ← gesture", () => {
	it.each([
		["a deliberate double-tap", [1_000, 1_200], 1],
		// A "click to move cursor" burst delivers every arrow in one stdin read, at one timestamp.
		["a terminal-synthesized burst", [1_000, 1_000, 1_000, 1_000, 1_000, 1_000], 0],
		["taps closer than the human-plausible minimum gap", [1_000, 1_010], 0],
	] as const)("opens the Agent Hub %s: %p", (_name, times, opened) => {
		const now = vi.spyOn(Date, "now");
		const t = setup({ ctx: { lastLeftTapTime: 0 } });
		for (const time of times) {
			now.mockReturnValue(time);
			expect(t.press("left")).toBe("composer");
		}
		expect(t.ctx.showAgentHub).toHaveBeenCalledTimes(opened);
	});

	it("returns a focused subagent view to the main session on a deliberate double-tap", () => {
		const now = vi.spyOn(Date, "now");
		const t = setup({ ctx: { lastLeftTapTime: 0, focusedAgentId: "Agent1" } });
		now.mockReturnValue(1_000);
		t.press("left");
		now.mockReturnValue(1_200);
		t.press("left");
		expect(t.ctx.unfocusSession).toHaveBeenCalledTimes(1);
		expect(t.ctx.showAgentHub).not.toHaveBeenCalled();
		expect(t.ctx.focusParentSession).not.toHaveBeenCalled();
	});
});
