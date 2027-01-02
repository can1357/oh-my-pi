import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { cfgBareExitOnEmptySession, cfgBareSlashCommands } from "@oh-my-pi/pi-coding-agent/modes/settings";
import {
	parseQueueShorthand,
	queueShorthandMarks,
	splitQueuedMessages,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import type { DequeuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import {
	buildTuiBuiltinSlashCommands,
	executeInlineBuiltinSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { createInputContext, gate, pngImage, submitDraft } from "./helpers/tcodingagen16";

const HISTORY: AgentMessage[] = [{ role: "user", content: "hi", timestamp: 0 }];
const ID_RUNNER = { getCommand: (name: string) => (name === "id" ? { name } : undefined), hasHandlers: () => false };

// Drives the real editor submit handler through the builtin slash dispatch path.
function makeCtx(isStreaming = false, messages: AgentMessage[] = [], session: object = {}) {
	const onInput = vi.fn();
	const sessionManager = { sessionId: "session-a", getSessionId: () => sessionManager.sessionId };
	const t = createInputContext({
		ctx: { sessionManager, onInputCallback: onInput, handleMCPCommand: vi.fn(async () => {}) },
		session: { isStreaming, messages, prompt: vi.fn(async () => false), ...session },
	});
	// A pending submission is recorded as local until its canonical user `message_start` lands.
	t.fn.startPendingSubmission.mockImplementation(input => {
		t.ctx.locallySubmittedUserSignatures.add(`${input.text}\u0000${input.images?.length ?? 0}`);
		return { ...input, cancelled: false, started: false };
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	t.ctx.handleQueueCommand = message => controller.handleQueueCommand(message);
	const submit = (text: string) => submitDraft(t.editor, text);
	const texts = () => onInput.mock.calls.map(call => call[0].text);
	return { ...t, controller, onInput, sessionManager, submit, texts };
}

function inlinePicker(t: { ctx: InteractiveModeContext; controller: InputController }) {
	let dispatch: Promise<void> | undefined;
	const commands = buildTuiBuiltinSlashCommands({ ctx: t.ctx }, (name, argument) => {
		dispatch = t.controller.runInlineBuiltin(name, argument);
	});
	return {
		command: (name: string) => commands.find(cmd => cmd.name === name),
		dispatched: () => dispatch,
	};
}

describe("inline builtin actions", () => {
	it("opens bare debug without taking images, trailing arguments or edits made while the menu opens", async () => {
		const t = makeCtx();
		const menu = gate();
		t.ctx.showDebugSelector = vi.fn(() => menu.hold());
		const image = pngImage();
		t.editor.setRichText(["inspect ", { type: "image", n: 1 }, " trace"], [image], ["local://draft.png"]);
		const picker = inlinePicker(t);
		expect(picker.command("tan")!.runInline).toBeUndefined();
		expect(picker.command("new")!.runInline).toBeUndefined();
		picker.command("debug")!.runInline!();
		await menu.entered;
		t.editor.insertText(" later");
		menu.release();
		await picker.dispatched();

		expect(t.editor.expandedText()).toBe('inspect <IMG id="1" path="local://draft.png"/> trace later');
		expect(t.editor.pendingImages).toEqual([image]);
		expect(t.editor.pendingImageLinks).toEqual(["local://draft.png"]);
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.onInput).not.toHaveBeenCalled();
	});

	it("runs the selected advisor report without interpreting or clearing other draft text", async () => {
		const t = makeCtx();
		const report = gate();
		t.ctx.handleAdvisorStatusCommand = () => report.hold();
		t.editor.setText("unrelated /session delete");
		const picker = inlinePicker(t);
		const complete = picker.command("advisor")!.getInlineArgumentCompletions!;
		expect(complete("")?.map(row => row.value)).toEqual(["on", "off", "status", "dump", "configure"]);
		const [status] = complete("sta")!;
		expect(picker.dispatched()).toBeUndefined();
		expect(status!.inlineAction!.accept).toBe("pick");
		status!.inlineAction!.run();
		await report.entered;
		t.editor.insertText(" later");
		report.release();
		await picker.dispatched();

		expect(t.editor.text()).toBe("unrelated /session delete later");
		expect(t.onInput).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it.each([
		["session", "delete"],
		["jobs", "kill all"],
		["usage", "reset"],
		["todo", "rm"],
		["debug", "clear-cache"],
		["sampling", "temperature 0"],
		["advisor", "dump raw"],
		["advisor", "sta"],
		["advisor status", ""],
	])("neither offers nor dispatches unreviewed /%s %s", async (name, argument) => {
		const t = makeCtx();
		const choices = inlinePicker(t).command(name)?.getInlineArgumentCompletions?.("");
		expect(choices?.some(row => row.value === argument) ?? false).toBe(false);
		expect(await executeInlineBuiltinSlashCommand(name, argument, t.ctx, "main")).toBe(false);
		expect(t.ctx.showError).not.toHaveBeenCalled();
	});

	it("rechecks a picked effort level against the live session, then accepts a supported one", async () => {
		let levels = ["low", "high"];
		const setThinkingLevel = vi.fn();
		const t = makeCtx(false, [], {
			model: { reasoning: true, thinking: { efforts: ["low", "high"] } },
			getAvailableEffortSelectors: () => levels,
			configuredThinkingLevel: () => undefined,
			setThinkingLevel,
		});
		const picker = inlinePicker(t);
		const complete = picker.command("effort")!.getInlineArgumentCompletions!;
		const [high] = complete("hi")!;
		levels = ["low"];
		high!.inlineAction!.run();
		await picker.dispatched();
		expect(setThinkingLevel).not.toHaveBeenCalled();
		expect(t.ctx.showError).not.toHaveBeenCalled();
		expect(complete("hi")).toBeNull();

		complete("")![0]!.inlineAction!.run();
		await picker.dispatched();
		expect(setThinkingLevel).toHaveBeenCalledWith("low");
	});

	it("reports a failed inline command without restoring its text over the draft", async () => {
		const t = makeCtx();
		t.ctx.handleSessionCommand = async () => {
			throw new Error("session unavailable");
		};
		t.editor.setText("unfinished");
		await t.controller.runInlineBuiltin("session");
		expect(t.ctx.showError).toHaveBeenCalledWith("session unavailable");
		expect(t.editor.text()).toBe("unfinished");
	});
});

describe("input controller — slash command history (#3148)", () => {
	it("records handled commands without a per-handler history call, but never a secret-bearing /mcp add", async () => {
		const t = makeCtx();
		await t.submit("/hotkeys");
		await t.submit("/mcp list");
		await t.submit("/mcp add srv --url http://x --token sk-secret123");
		// The secret-bearing command still executes.
		expect(t.ctx.handleMCPCommand).toHaveBeenCalledWith("/mcp add srv --url http://x --token sk-secret123");
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toEqual(["/hotkeys", "/mcp list"]);
	});

	it("executes extension commands without rendering them as user prompts or retaining image drafts", async () => {
		const t = makeCtx(false, [], { extensionRunner: ID_RUNNER });
		const image = pngImage("image-data");
		t.editor.pendingImages.push(image);
		t.editor.pendingImageLinks.push("file:///draft.png");
		await t.submit("/id [Image #1]");

		expect(t.session.prompt).toHaveBeenCalledWith("/id [Image #1]", {
			images: [image],
			richText: ["/id ", { type: "image", n: 1, link: "file:///draft.png" }],
		});
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("/id [Image #1]");
		expect(t.onInput).not.toHaveBeenCalled();
		expect(t.editor.pendingImages).toEqual([]);
		expect(t.editor.pendingImageLinks).toEqual([]);
	});

	// #13925: queue shorthand must not write to a guest's local session/history.
	it.each([
		{ input: "-> /new", readOnly: false, compacting: false },
		{ input: "=>\n1. /new\n2. inspect the result", readOnly: true, compacting: false },
		{ input: "-> inspect the result", readOnly: false, compacting: true },
	])("refuses guest queue shorthand ($input, readOnly=$readOnly)", async ({ input, readOnly, compacting }) => {
		const t = makeCtx(true, [], { isCompacting: compacting });
		const sendPrompt = vi.fn();
		Object.assign(t.ctx, { collabGuest: { readOnly, sendPrompt } });
		// The real editor clears its text before invoking the submit callback.
		t.editor.setText("");
		await t.submit(input);

		expect(t.ctx.showStatus).toHaveBeenCalledWith("/queue is host-only during a collab session");
		expect(t.editor.text()).toBe(input);
		for (const fn of [t.editor.addToHistory, t.session.followUp, t.session.prompt, t.onInput, sendPrompt])
			expect(fn).not.toHaveBeenCalled();
		expect(t.ctx.compactionQueuedMessages).toEqual([]);
	});

	it.each([
		["/queue inspect the final result", ["inspect the final result"]],
		[
			"=>\n1. inspect types\n2. run focused tests\n3. summarize failures",
			["inspect types", "run focused tests", "summarize failures"],
		],
	])("routes %p through the yield-only follow-up queue while streaming", async (input, queued) => {
		const t = makeCtx(true);
		t.editor.setText(input);
		await t.submit(input);
		expect(t.session.followUp.mock.calls.map(call => call[0])).toEqual(queued);
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain(input);
	});
});

describe("input controller — bare exit on empty session (#3850)", () => {
	afterEach(() => {
		resetSettingsForTest();
	});

	it.each(["exit", "quit", "q", "Exit", "QUIT", "Q"])("quits on exactly %p before the first message", async word => {
		const t = makeCtx();
		await t.submit(word);
		expect(t.ctx.shutdown).toHaveBeenCalledTimes(1);
		expect(t.onInput).not.toHaveBeenCalled();
	});

	it.each([
		[" exit", []],
		["q ", []],
		["exit.", []],
		["exit the loop", []],
		["exit", HISTORY],
	])("sends %p to the model when it is not exactly the word or the session has messages", async (input, messages) => {
		const t = makeCtx(false, messages);
		await t.submit(input);
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(expect.objectContaining({ text: input.trim() }));
	});

	it("does not quit while the first prompt is still in flight before reaching history", async () => {
		const t = makeCtx();
		await t.submit("fix the build");
		await t.submit("exit");
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.texts()).toEqual(["fix the build", "exit"]);
	});

	it("steers bare exit into a streaming first turn instead of quitting", async () => {
		const t = makeCtx(true);
		await t.submit("exit");
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledWith("exit", expect.objectContaining({ streamingBehavior: "steer" }));
	});

	it("delivers an image attached to exit instead of quitting", async () => {
		const t = makeCtx();
		t.editor.pendingImages.push(pngImage());
		t.editor.pendingImageLinks.push(undefined);
		await t.submit("exit [Image #1]");
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(
			expect.objectContaining({ text: "exit [Image #1]", images: [pngImage()] }),
		);
	});

	it("sends bare exit to the model when input.bareExitOnEmptySession is off", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		cfgBareExitOnEmptySession.set(Settings.instance, false);
		const t = makeCtx();
		await t.submit("exit");
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(expect.objectContaining({ text: "exit" }));
	});
});

describe("input controller — bare slash commands opt-in", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		cfgBareSlashCommands.set(Settings.instance, true);
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it.each(["hotkeys", "HotKeys"])("runs builtin %p as its slash command before the first message", async word => {
		const t = makeCtx();
		await t.submit(word);
		expect(t.ctx.handleHotkeysCommand).toHaveBeenCalledTimes(1);
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("/hotkeys");
		expect(t.onInput).not.toHaveBeenCalled();
	});

	it("runs a bare extension command locally", async () => {
		const t = makeCtx(false, [], { extensionRunner: ID_RUNNER });
		await t.submit("id");
		expect(t.session.prompt).toHaveBeenCalledWith("/id", expect.objectContaining({ images: undefined }));
		expect(t.onInput).not.toHaveBeenCalled();
	});

	describe("once the session has messages", () => {
		it("holds the first Enter for confirmation and runs on the second", async () => {
			const t = makeCtx(false, HISTORY);
			await t.submit("hotkeys");
			expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(t.editor.text()).toBe("hotkeys");
			expect(t.ctx.showStatus).toHaveBeenCalledWith(
				expect.stringContaining("Enter again to run /hotkeys"),
				expect.anything(),
			);

			await t.submit(t.editor.text());
			expect(t.ctx.handleHotkeysCommand).toHaveBeenCalledTimes(1);
			expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("/hotkeys");
			expect(t.onInput).not.toHaveBeenCalled();
		});

		it("confirms bare exit instead of sending it to the model", async () => {
			const t = makeCtx(false, HISTORY);
			await t.submit("exit");
			expect(t.ctx.shutdown).not.toHaveBeenCalled();
			await t.submit("exit");
			expect(t.ctx.shutdown).toHaveBeenCalledTimes(1);
			expect(t.onInput).not.toHaveBeenCalled();
		});

		it("disarms the confirmation when a different submission comes in between", async () => {
			const t = makeCtx(false, HISTORY);
			await t.submit("hotkeys");
			await t.submit(" hotkeys");
			await t.submit("hotkeys");
			expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(t.texts()).toEqual(["hotkeys"]);

			// A different command word does not confirm the armed one either.
			await t.submit("exit");
			expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(t.ctx.shutdown).not.toHaveBeenCalled();
			expect(t.editor.text()).toBe("exit");
			await t.submit(t.editor.text());
			expect(t.ctx.shutdown).toHaveBeenCalledTimes(1);
		});

		it("requires a fresh confirmation after switching sessions", async () => {
			const t = makeCtx(false, HISTORY);
			await t.submit("exit");
			// Resume/new/fork swap the session without an editor submission.
			t.sessionManager.sessionId = "session-b";
			await t.submit("exit");
			expect(t.ctx.shutdown).not.toHaveBeenCalled();
			expect(t.ctx.showStatus).toHaveBeenCalledTimes(2);

			await t.submit("exit");
			expect(t.ctx.shutdown).toHaveBeenCalledTimes(1);
		});
	});

	it("asks for confirmation while the first prompt is still in flight", async () => {
		const t = makeCtx();
		await t.submit("fix the build");
		await t.submit("hotkeys");
		expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
		expect(t.texts()).toEqual(["fix the build"]);
		expect(t.editor.text()).toBe("hotkeys");
	});

	it.each(["hotkeys please", " hotkeys", "hotkeys.", "notacommand"])(
		"sends %p to the model because it is not exactly a command name",
		async input => {
			const t = makeCtx();
			await t.submit(input);
			expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(t.onInput).toHaveBeenCalledWith(expect.objectContaining({ text: input.trim() }));
		},
	);

	it("delivers an image attached to a command name instead of running it", async () => {
		const t = makeCtx();
		t.editor.pendingImages.push(pngImage());
		t.editor.pendingImageLinks.push(undefined);
		await t.submit("hotkeys [Image #1]");
		expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(
			expect.objectContaining({ text: "hotkeys [Image #1]", images: [pngImage()] }),
		);
	});

	it("sends a bare command name to the model when the setting is off (default)", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		const t = makeCtx();
		await t.submit("hotkeys");
		expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(expect.objectContaining({ text: "hotkeys" }));
	});
});

describe("yield queue list parsing", () => {
	it("recognizes numeric, Roman, and alphabetic sequences", () => {
		for (const input of [
			"1. first\n2. second\n3. third",
			"I. first\nII. second\nIII. third",
			"i. first\nii. second\niii. third",
			"A. first\nB. second\nC. third",
			"a) first\nb) second\nc) third",
		]) {
			expect(splitQueuedMessages(input)).toEqual(["first", "second", "third"]);
		}
	});

	it("keeps continuation lines together and rejects non-sequential markers", () => {
		expect(splitQueuedMessages("1. first line\n   more detail\n2. second")).toEqual([
			"first line\n   more detail",
			"second",
		]);
		expect(splitQueuedMessages("1. first\n3. third")).toEqual(["1. first\n3. third"]);
		expect(splitQueuedMessages("1. first\n2. second\n3. third\n4.")).toEqual(["first", "second", "third"]);
	});

	it("locates the prefix and list markers in the draft across a padded body and CRLF breaks", () => {
		const text = "->  a) first\r\nb) second";
		const marks = queueShorthandMarks(text);
		expect(marks?.prefix).toEqual({ from: 0, to: 2 });
		expect(marks?.markers.map(({ from, to }) => text.slice(from, to))).toEqual(["a)", "b)"]);
		expect(queueShorthandMarks("a) first\nb) second")).toBeUndefined();
	});
});

// The viewed session's follow-up queue, oldest first; Alt+Up pops its tail back into the editor.
function queueCtx() {
	const queued: DequeuedMessage[] = [];
	const t = makeCtx(true, [], { popLastQueuedMessage: () => queued.pop() });
	return { ...t, queued };
}

describe("restoring a queued message to the editor (#19567)", () => {
	it("re-queues a restored list-shaped message as one follow-up instead of steering it in", async () => {
		const { controller, queued, editor, session, ctx } = queueCtx();
		queued.push({ text: "1. a\n2. b", queue: "followUp" });

		// Alt+Up, then Enter — the real editor clears its text before calling onSubmit.
		controller.handleDequeue();
		const restored = editor.text();
		editor.setText("");
		await submitDraft(editor, restored);

		// The draft keeps the `=>` marker, so Enter queues it behind the turn...
		expect(parseQueueShorthand(restored)).not.toBeUndefined();
		// ...as the one message it was, not as the two items its own list markers spell.
		expect(session.followUp.mock.calls.map(call => call[0])).toEqual(["1. a\n2. b"]);
		expect(session.prompt).not.toHaveBeenCalled();
		expect(session.steer).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenCalledWith("Queued message for when the agent yields", { kind: "state" });
	});

	it("keeps a restored message and the queue draft it merges into separate, text intact", async () => {
		const { controller, queued, editor, session } = queueCtx();
		editor.setText("=> second");
		queued.push({ text: "1. a\n2. b", queue: "followUp" });

		controller.handleDequeue();
		const restored = editor.text();
		editor.setText("");
		await submitDraft(editor, restored);

		expect(session.followUp.mock.calls.map(call => call[0])).toEqual(["1. a\n2. b", "second"]);
	});

	it("keeps an already restored list-shaped message intact when another is restored on top", async () => {
		const { controller, queued, editor, session } = queueCtx();
		queued.push({ text: "second", queue: "followUp" }, { text: "1. a\n2. b", queue: "followUp" });

		controller.handleDequeue();
		controller.handleDequeue();
		const restored = editor.text();
		editor.setText("");
		await submitDraft(editor, restored);

		expect(session.followUp.mock.calls.map(call => call[0])).toEqual(["second", "1. a\n2. b"]);
	});

	it("parses an edited restored draft as typed", async () => {
		const { controller, queued, editor, session } = queueCtx();
		queued.push({ text: "1. a\n2. b", queue: "followUp" });

		controller.handleDequeue();
		editor.setText("");
		// The user rewrote the draft into a two-item queue before pressing Enter.
		await submitDraft(editor, "=>\n1. a\n2. b");

		expect(session.followUp.mock.calls.map(call => call[0])).toEqual(["a", "b"]);
	});
});
