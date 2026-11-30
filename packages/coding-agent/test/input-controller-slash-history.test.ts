import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgBareExitOnEmptySession, cfgBareSlashCommands } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import {
	isQueuedMessageList,
	queueShorthandMarks,
	splitQueuedMessages,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import { createInputContext, pngImage } from "./helpers/tcodingagen16";

const HISTORY: AgentMessage[] = [{ role: "user", content: "hi", timestamp: 0 }];
const ID_RUNNER = { getCommand: (name: string) => (name === "id" ? { name } : undefined), hasHandlers: () => false };

// Drives the real editor submit handler through the builtin slash dispatch path.
function makeCtx(isStreaming = false, messages: AgentMessage[] = [], session: object = {}) {
	const onInput = vi.fn();
	const sessionManager = {
		sessionId: "session-a",
		getSessionId: () => sessionManager.sessionId,
		getLeafId: () => null,
	};
	const t = createInputContext({
		ctx: { sessionManager, onInputCallback: onInput, handleMCPCommand: vi.fn(async () => {}) },
		session: { isStreaming, messages, prompt: vi.fn(async (_text: string, _options?: unknown) => false), ...session },
	});
	// A pending submission is recorded as local until its canonical user `message_start` lands.
	t.fn.startPendingSubmission.mockImplementation(input => {
		t.ctx.locallySubmittedUserSignatures.add(`${input.text}\u0000${input.images?.length ?? 0}`);
		return { ...input, cancelled: false, started: false };
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	t.ctx.handleQueueCommand = message => controller.handleQueueCommand(message);
	const submit = (text: string) => t.editor.onSubmit?.(text);
	const texts = () => onInput.mock.calls.map(call => call[0].text);
	return { ...t, controller, onInput, sessionManager, submit, texts };
}

describe("input controller — slash command history (#3148)", () => {
	it("records handled commands without a per-handler history call, but never a secret-bearing /mcp add", async () => {
		const t = makeCtx();
		await t.submit("/hotkeys");
		await t.submit("/mcp list");
		await t.submit("/mcp add srv --url http://x --token sk-secret123");
		// The secret-bearing command still executes.
		expect(t.ctx.handleMCPCommand).toHaveBeenCalledWith("/mcp add srv --url http://x --token sk-secret123");
		expect(t.addToHistory.mock.calls).toEqual([["/hotkeys"], ["/mcp list"]]);
	});

	it("executes extension commands without rendering them as user prompts or retaining image drafts", async () => {
		const t = makeCtx(false, [], { extensionRunner: ID_RUNNER });
		const image = pngImage("image-data");
		t.editor.pendingImages.push(image);
		t.editor.pendingImageLinks.push("file:///draft.png");
		await t.submit("/id [Image #1]");

		expect(t.session.prompt).toHaveBeenCalledWith("/id [Image #1]", { images: [image] });
		expect(t.editor.addToHistory).toHaveBeenCalledWith("/id [Image #1]");
		expect(t.onInput).not.toHaveBeenCalled();
		expect(t.editor.pendingImages).toEqual([]);
		expect(t.editor.pendingImageLinks).toEqual([]);
	});

	it.each([
		["Enter while idle", "enter", {}],
		["Enter while streaming", "enter", { isStreaming: true }],
		["Enter during compaction", "enter", { isCompacting: true }],
		["Ctrl+Enter while idle", "followUp", {}],
		["Ctrl+Enter while streaming", "followUp", { isStreaming: true }],
		["Ctrl+Enter during compaction", "followUp", { isCompacting: true }],
	] as const)("keeps an excludeFromHistory extension command out of history (%s)", async (_case, key, state) => {
		const runner = {
			getCommand: (name: string) => (name === "vault" ? { name, excludeFromHistory: true } : undefined),
			hasHandlers: () => false,
		};
		const t = makeCtx(false, [], { ...state, extensionRunner: runner });
		const helpers = new UiHelpers(t.ctx);
		t.ctx.queueCompactionMessage = (text, mode, images, options) =>
			helpers.queueCompactionMessage(text, mode, images, options);
		const command = "/vault api-key s3cret-value";
		if (key === "enter") await t.submit(command);
		else {
			t.editor.setText(command);
			await t.controller.handleFollowUp();
		}

		const dispatched = [
			...t.session.prompt.mock.calls.map(call => call[0]),
			...t.ctx.compactionQueuedMessages.map(message => message.text),
		];
		expect(dispatched).toEqual([command]);
		expect(t.addToHistory).not.toHaveBeenCalled();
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
		["/queue inspect the final result", ["inspect the final result"], "Queued message for when the agent yields"],
		[
			"=>\n1. inspect types\n2. run focused tests\n3. summarize failures",
			["inspect types", "run focused tests", "summarize failures"],
			"Queued 3 messages for when the agent yields",
		],
	])("routes %p through the yield-only follow-up queue while streaming", async (input, queued, status) => {
		const t = makeCtx(true);
		t.editor.setText(input);
		await t.submit(input);
		expect(t.session.followUp.mock.calls.map(call => call[0])).toEqual(queued);
		expect(t.editor.addToHistory).toHaveBeenCalledWith(input);
		expect(t.ctx.showStatus).toHaveBeenCalledWith(status);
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
		expect(t.editor.addToHistory).toHaveBeenCalledWith("/hotkeys");
		expect(t.onInput).not.toHaveBeenCalled();
	});

	it("runs a bare extension command locally", async () => {
		const t = makeCtx(false, [], { extensionRunner: ID_RUNNER });
		await t.submit("id");
		expect(t.session.prompt).toHaveBeenCalledWith("/id", { images: undefined });
		expect(t.onInput).not.toHaveBeenCalled();
	});

	describe("once the session has messages", () => {
		it("holds the first Enter for confirmation and runs on the second", async () => {
			const t = makeCtx(false, HISTORY);
			await t.submit("hotkeys");
			expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(t.editor.text()).toBe("hotkeys");
			expect(t.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("Enter again to run /hotkeys"));

			await t.submit(t.editor.text());
			expect(t.ctx.handleHotkeysCommand).toHaveBeenCalledTimes(1);
			expect(t.editor.addToHistory).toHaveBeenCalledWith("/hotkeys");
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
			expect(t.ctx.showStatus).toHaveBeenLastCalledWith(expect.stringContaining("Enter again to run /exit"));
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
		expect(isQueuedMessageList("1. first\n2. second\n3. third\n4.")).toBe(true);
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
