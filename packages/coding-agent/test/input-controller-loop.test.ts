import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgLoopActiveInput } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createInputContext, submitDraft } from "./helpers/tcodingagen16";

const ORIGINAL = "original loop prompt";

function createLoopContext(options: {
	streaming?: boolean;
	compacting?: boolean;
	onInput?: boolean;
	extCommand?: string;
	/** Captured loop prompt at start; omit for ORIGINAL, pass undefined for an enabled loop with none yet. */
	prompt?: string;
}) {
	const extensionRunner = options.extCommand
		? { hasHandlers: () => false, getCommand: (name: string) => (name === options.extCommand ? {} : undefined) }
		: undefined;
	const t = createInputContext({
		ctx: {
			loopModeEnabled: true,
			loopPrompt: ("prompt" in options ? options.prompt : ORIGINAL) as string | undefined,
			handleBashCommand: vi.fn(),
			queueCompactionMessage: vi.fn(),
			onInputCallback: options.onInput ? vi.fn() : undefined,
			// Mirror handleLoopCommand: enabling loop mode hands the inline body back to the dispatcher.
			handleLoopCommand: vi.fn(async (args: string) => args.replace(/^(?:\/loop )?\d+ /, "")),
		},
		session: {
			isStreaming: options.streaming ?? false,
			isCompacting: options.compacting ?? false,
			extensionRunner,
			prompt: vi.fn(async () => true),
		},
	});
	const setLoopPrompt = vi.fn((prompt: string) => void (t.ctx.loopPrompt = prompt));
	const pauseLoop = vi.fn(() => void (t.ctx.loopPrompt = undefined));
	Object.assign(t.ctx, { setLoopPrompt, pauseLoop });
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	return { ...t, controller, setLoopPrompt, pauseLoop };
}

describe("loop mode interjections", () => {
	it("submits prose and expands boundary-delimited emoticons even without a trailing space", async () => {
		const t = createLoopContext({ onInput: true, prompt: undefined });
		// A paste or restored draft bypasses inline expansion; submit must still expand it.
		t.editor.setText("report embedded:D and (:D then :-)");
		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.ctx.loopPrompt).toBe("report embedded:D and (😃 then 🙂");
	});

	// `outcome`: what AgentSession.prompt reports — a started turn, local consumption (void custom command), or rejection.
	it.each([
		[
			"keeps the original prompt when steering mid-turn",
			{ streaming: true },
			"one-off correction",
			"ok",
			ORIGINAL,
			false,
		],
		[
			"keeps the captured prompt when idle input steers an active loop",
			{ onInput: true },
			"one-off correction",
			"ok",
			ORIGINAL,
			false,
		],
		[
			"records an inline /loop prompt while streaming",
			{ streaming: true },
			"/loop 3 inline loop body",
			"ok",
			"inline loop body",
			false,
		],
		[
			"records an inline /loop prompt queued during compaction",
			{ compacting: true },
			"/loop 3 compact loop body",
			"ok",
			"compact loop body",
			false,
		],
		["does not arm a local-command inline body", {}, "/loop 3 !echo hi", "ok", ORIGINAL, false],
		[
			"does not arm a compacted local-command body",
			{ compacting: true, extCommand: "ext-cmd" },
			"/loop 3 /ext-cmd args",
			"ok",
			ORIGINAL,
			false,
		],
		[
			"leaves the loop untouched when a streamed body is consumed locally",
			{ streaming: true },
			"/loop 3 /void-cmd",
			"local",
			ORIGINAL,
			false,
		],
		[
			"parks the loop when a direct submission is consumed locally",
			{ prompt: undefined },
			"/void-cmd",
			"local",
			undefined,
			true,
		],
		[
			"arms a direct submission after dispatch succeeds",
			{ prompt: undefined },
			"direct body",
			"ok",
			"direct body",
			false,
		],
		[
			"keeps the prior body when a streamed inline body is rejected",
			{ streaming: true },
			"/loop 3 new body",
			"reject",
			ORIGINAL,
			false,
		],
		[
			"parks the loop when a direct submission is rejected",
			{ prompt: undefined },
			"direct body",
			"reject",
			undefined,
			true,
		],
	] as const)("%s", async (_name, options, input, outcome, loopPrompt, paused) => {
		const t = createLoopContext(options);
		if (outcome === "local") t.session.prompt.mockResolvedValueOnce(false);
		if (outcome === "reject") t.session.prompt.mockRejectedValueOnce(new Error("attachment too large"));
		submitDraft(t.editor, input);
		await t.controller.waitForSubmissionDispatches();

		expect(t.ctx.loopPrompt).toBe(loopPrompt);
		const body = input.replace(/^\/loop \d+ /, "");
		// A direct (non-/loop) idle submission is recorded before dispatch; others only once they start.
		const recorded: [string][] = loopPrompt !== ORIGINAL ? [[loopPrompt ?? body]] : [];
		expect(t.setLoopPrompt.mock.calls).toEqual(recorded);
		expect(t.pauseLoop).toHaveBeenCalledTimes(paused ? 1 : 0);
		if (outcome === "reject") expect(t.ctx.showError).toHaveBeenCalledWith("attachment too large");
		if ("compacting" in options) expect(t.ctx.queueCompactionMessage).toHaveBeenCalledTimes(1);
		else if (body.startsWith("!")) expect(t.ctx.handleBashCommand).toHaveBeenCalledWith("echo hi", false);
		else if ("onInput" in options) expect(t.ctx.onInputCallback).toHaveBeenCalledTimes(1);
		else expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});

	it("captures the first idle prompt once loop mode has no captured prompt", async () => {
		const t = createLoopContext({ onInput: true, prompt: undefined });
		submitDraft(t.editor, "workpack prompt");
		await t.controller.waitForSubmissionDispatches();
		expect(t.ctx.loopPrompt).toBe("workpack prompt");
	});

	it("keeps input one-off while the loop is paused, without resuming it", async () => {
		const t = createLoopContext({ onInput: true, prompt: undefined });
		t.ctx.loopModePaused = true;
		submitDraft(t.editor, "diagnostic message");
		await t.controller.waitForSubmissionDispatches();
		expect(t.setLoopPrompt).not.toHaveBeenCalled();
		expect(t.ctx.loopPrompt).toBeUndefined();
		expect(t.ctx.onInputCallback).toHaveBeenCalledTimes(1);
	});

	it("replaces the captured prompt when loop.activeInput is replace", async () => {
		const t = createLoopContext({ onInput: true });
		cfgLoopActiveInput.set(t.ctx.settings, "replace");
		submitDraft(t.editor, "new loop body");
		await t.controller.waitForSubmissionDispatches();
		expect(t.ctx.loopPrompt).toBe("new loop body");
	});
});
