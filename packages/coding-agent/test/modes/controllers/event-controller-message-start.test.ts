import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isSettled } from "@oh-my-pi/pi-tui";
import { recapBlock } from "../../../src/modes/controllers/event-blocks";
import { initTheme } from "../../../src/ui/theme/service";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistantMessage, feed, useInteractiveMode } from "../../helpers/tcodingagen17";
import { blockText } from "../../helpers/transcript-text";

beforeAll(() => initTheme());
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function userMessage(text: string, images: ImageContent[] = []): UserMessage {
	return { role: "user", content: [{ type: "text", text }, ...images], attribution: "user", timestamp: Date.now() };
}

const userStart = (text: string, images?: ImageContent[]) => ({
	type: "message_start",
	message: userMessage(text, images),
});

describe("EventController message_start (user role)", () => {
	function setup(options: { draft?: string; optimistic?: string; local?: string[]; images?: ImageContent[] }) {
		const ctx = createInteractiveModeContext({
			optimisticUserMessageSignature: options.optimistic,
			locallySubmittedUserSignatures: new Set(options.local ?? []),
		});
		ctx.clearOptimisticUserMessage = ctx.replaceOptimisticUserMessage = vi.fn(() => {
			ctx.optimisticUserMessageSignature = undefined;
		});
		ctx.composer.setText(options.draft ?? "");
		ctx.composer.pendingImages.push(...(options.images ?? []));
		const setText = vi.spyOn(ctx.composer, "setText");
		return { ctx, setText, controller: new EventController(ctx) };
	}

	const draftImage: ImageContent = { type: "image", data: "AAAA", mimeType: "image/png" };

	// A queued local submission and an extension's `sendUserMessage` both keep the draft being typed.
	it.each([
		["a queued local submission", ["queued\u00000"]],
		["an extension's user message", []],
	])("keeps the editor draft and lands %s in chat", async (_label, local) => {
		const { ctx, setText, controller } = setup({ draft: "draft", local, images: [draftImage] });
		const event = userStart("queued");
		await feed(controller, event);
		expect(setText).not.toHaveBeenCalled();
		expect(ctx.composer.text()).toBe("draft");
		expect(ctx.composer.pendingImages).toEqual([draftImage]);
		expect(ctx.addMessageToChat).toHaveBeenCalledWith(event.message);
		expect(ctx.updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		// Consumed so a later external message of the same shape is not matched to it.
		expect(ctx.locallySubmittedUserSignatures.size).toBe(0);
	});

	it("skips the duplicate chat add for an optimistic submission", async () => {
		const signature = "optimistic send\u00000";
		const { ctx, setText, controller } = setup({ optimistic: signature, local: [signature] });
		await feed(controller, userStart("optimistic send"));
		expect(ctx.addMessageToChat).not.toHaveBeenCalled();
		expect(setText).not.toHaveBeenCalled();
		expect(ctx.optimisticUserMessageSignature).toBeUndefined();
	});

	it("appends a queued image submission synchronously so later events cannot reorder it (da636e3f5)", async () => {
		const { ctx, controller } = setup({ local: ["steer mid-stream\u00001"] });
		const event = userStart("steer mid-stream", [draftImage]);
		const pending = controller.handleEvent(event as never).catch(() => {});
		expect(ctx.addMessageToChat).toHaveBeenCalledTimes(1);
		expect(ctx.addMessageToChat).toHaveBeenCalledWith(event.message);
		await pending;
	});
});

function userTexts(calls: ReadonlyArray<readonly [AgentMessage, ...unknown[]]>): string[] {
	return calls.map(([message]) => {
		if (message.role !== "user") throw new Error(`Expected user message, got ${message.role}`);
		if (typeof message.content === "string") return message.content;
		return message.content.flatMap(content => (content.type === "text" ? [content.text] : [])).join("\n");
	});
}

describe("EventController after a terminal compaction", () => {
	const fixture = useInteractiveMode({ initialized: true });

	it("keeps a formerly pinned question when a fork before the divider gets its next prompt", async () => {
		const { mode, session } = fixture;
		const journal = session.sessionManager;
		const first = journal.appendMessage(userMessage("Forked question"));
		journal.appendMessage(assistantMessage("Discarded answer"));
		journal.appendCompaction("summary", undefined, first, 9000);
		const read = session.buildTranscriptSessionContext.bind(session);
		vi.spyOn(session, "buildTranscriptSessionContext").mockImplementation(() =>
			read({ collapseCompactedHistory: false, compactionHistoryLimit: 1 }),
		);
		mode.initialChatRendered = true;
		mode.renderSessionContext(session.buildTranscriptSessionContext());
		const shown = mode.transcriptMessages();
		journal.branch(first);
		if (!mode.keepTranscriptPrefix(shown)) await mode.renderInitialMessages({ clearTerminalHistory: true });
		const rows = () =>
			mode.shell.transcript
				.blocks()
				.map(block => blockText(block, 100))
				.join("\n");
		expect(rows()).toContain("Forked question");
		expect(rows()).not.toContain("Discarded answer");
		await fixture.send(userStart("New prompt"));
		expect(rows()).toContain("New prompt");
		expect(rows()).toContain("Forked question");
	});

	it("releases the previous prompt after forking back from a steer to the divider", async () => {
		const { mode, session } = fixture;
		const journal = session.sessionManager;
		const first = journal.appendMessage(userMessage("Previous prompt"));
		const cut = journal.appendCompaction("summary", undefined, first, 9000);
		journal.appendMessage({ ...userMessage("Clarification"), steering: true });
		const read = session.buildTranscriptSessionContext.bind(session);
		vi.spyOn(session, "buildTranscriptSessionContext").mockImplementation(() =>
			read({ collapseCompactedHistory: false, compactionHistoryLimit: 1 }),
		);
		mode.initialChatRendered = true;
		mode.renderSessionContext(session.buildTranscriptSessionContext());
		const shown = mode.transcriptMessages();
		journal.branch(cut);
		if (!mode.keepTranscriptPrefix(shown)) await mode.renderInitialMessages({ clearTerminalHistory: true });
		const rows = () =>
			mode.shell.transcript
				.blocks()
				.map(block => blockText(block, 100))
				.join("\n");
		expect(rows()).toContain("Previous prompt");
		expect(rows()).not.toContain("Clarification");
		await fixture.send(userStart("Next prompt"));
		expect(rows()).toContain("Next prompt");
		expect(rows()).not.toContain("Previous prompt");
	});

	it.each(["incoming", "optimistic", "steering"])("matches replay after %s message_start", async path => {
		const { mode, session } = fixture;
		const journal = session.sessionManager;
		journal.appendMessage(userMessage("Older prompt"));
		journal.appendMessage(assistantMessage("Older response"));
		const first = journal.appendMessage(userMessage("Earlier question"));
		journal.appendMessage(assistantMessage("Earlier answer"));
		journal.appendCompaction("summary", undefined, first, 9000);
		const replay = () =>
			mode.renderSessionContext(
				session.buildTranscriptSessionContext({
					collapseCompactedHistory: false,
					compactionHistoryLimit: 1,
				}),
			);
		const rows = () => mode.shell.transcript.blocks().map(block => blockText(block, 100));
		replay();
		expect(rows().join("\n")).toContain("Earlier answer");
		expect(rows().filter(row => row.includes("/tree"))).toHaveLength(1);
		expect(rows().join("\n")).toContain("2 earlier");
		const next = userStart("New question");
		if (path === "optimistic") {
			mode.startPendingSubmission({ text: "New question" });
			expect(rows().join("\n")).toContain("Earlier answer");
		}
		if (path === "steering") next.message.steering = true;
		await fixture.send(next);
		const live = rows();
		expect(live.filter(row => row.includes("/tree"))).toHaveLength(1);
		const notice = mode.shell.transcript.blocks()[live.findIndex(row => row.includes("/tree"))]!;
		expect(isSettled(notice.node)).toBe(true);
		expect(live.join("\n")).toContain(path === "steering" ? "3 earlier" : "4 earlier");
		if (path === "steering") expect(live.join("\n")).toContain("Earlier question");
		else expect(live.join("\n")).not.toContain("Earlier");
		expect(live.filter(row => row.includes("New question"))).toHaveLength(1);
		journal.appendMessage(next.message);
		mode.shell.transcript.retain(new Set());
		replay();
		expect(live).toEqual(rows());
	});
});

describe("EventController message_start (optimistic submission on InteractiveMode)", () => {
	const fixture = useInteractiveMode({ initialized: true });

	it("replaces raw slash optimistic text when message_start carries expanded content", async () => {
		const add = vi.spyOn(fixture.mode, "addMessageToChat");
		fixture.mode.startPendingSubmission({ text: "/jira-task" });
		fixture.mode.rebuildChatFromMessages();
		await feed(new EventController(fixture.mode), userStart("Expanded Jira task prompt"));

		expect(userTexts(add.mock.calls)).toEqual(["/jira-task", "/jira-task", "Expanded Jira task prompt"]);
		expect(fixture.mode.shell.transcript.blocks()).toHaveLength(1);
		expect(fixture.mode.optimisticUserMessageSignature).toBeUndefined();
		expect(fixture.mode.locallySubmittedUserSignatures.has("/jira-task\u00000")).toBe(false);
	});

	it("does not replace a pending optimistic prompt with another local user event", async () => {
		const controller = new EventController(fixture.mode);
		const add = vi.spyOn(fixture.mode, "addMessageToChat");
		fixture.mode.startPendingSubmission({ text: "/jira-task" });
		fixture.mode.locallySubmittedUserSignatures.add("queued before prompt\u00000");

		await feed(controller, userStart("queued before prompt"));
		expect(fixture.mode.optimisticUserMessageSignature).toBe("/jira-task\u00000");
		expect(fixture.mode.shell.transcript.blocks()).toHaveLength(2);
		expect(fixture.mode.locallySubmittedUserSignatures.has("queued before prompt\u00000")).toBe(false);

		await feed(controller, userStart("Expanded Jira task prompt"));
		expect(userTexts(add.mock.calls)).toEqual(["/jira-task", "queued before prompt", "Expanded Jira task prompt"]);
		expect(fixture.mode.shell.transcript.blocks()).toHaveLength(2);
		expect(fixture.mode.optimisticUserMessageSignature).toBeUndefined();
	});
});

describe("EventController IRC expiry", () => {
	const irc = (timestamp: number): CustomMessage<{ from: string; message: string }> => ({
		role: "custom",
		customType: "irc:incoming",
		content: "Ready",
		display: true,
		details: { from: "0-Main", message: `Ready ${timestamp}` },
		timestamp,
	});

	function setup(liveBlockAbove = true) {
		vi.useFakeTimers();
		const ctx = createInteractiveModeContext();
		// A still-running tool above keeps the cards in the live region, out of terminal scrollback.
		if (liveBlockAbove) ctx.present(() => recapBlock("running tool"), { live: true });
		ctx.addMessageToChat = vi.fn(message => [
			ctx.present(() => recapBlock((message as CustomMessage<{ message: string }>).details?.message ?? "")),
		]);
		return { ctx, blocks: () => ctx.shell.transcript.blocks(), controller: new EventController(ctx) };
	}

	it("renders IRC messages immediately and removes live-region cards after the TTL, once per duplicate", async () => {
		const { ctx, blocks, controller } = setup();
		const message = irc(1);
		await feed(controller, { type: "irc_message", message }, { type: "irc_message", message });
		expect(ctx.addMessageToChat).toHaveBeenCalledTimes(1);
		expect(blocks()).toHaveLength(2);
		vi.advanceTimersByTime(9_999);
		expect(blocks()).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(blocks()).toHaveLength(1);
	});

	it("evicts the oldest live-region card beyond the cap", async () => {
		const { blocks, controller } = setup();
		for (let i = 0; i < 5; i++) await feed(controller, { type: "irc_message", message: irc(100 + i) });
		// live block + MAX_LIVE_IRC_CARDS (4): the 5th card evicted the 1st.
		const rendered = blocks().map(block => blockText(block, 80));
		expect(rendered).toHaveLength(5);
		expect(rendered.some(text => text.includes("100"))).toBe(false);
		expect(rendered.some(text => text.includes("104"))).toBe(true);
	});

	it("clears pending IRC expiry timers on dispose", async () => {
		const { blocks, controller } = setup(false);
		await feed(controller, { type: "irc_message", message: irc(3) });
		controller.dispose();
		vi.advanceTimersByTime(10_000);
		expect(blocks()).toHaveLength(1);
	});
});

describe("EventController message_start (assistant role)", () => {
	const opening = assistantMessage([], { timestamp: 1 });

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd() });
	});
	afterEach(() => resetSettingsForTest());

	it("seals tool cards no result can reach, so they cannot block transcript retirement, and leaves a running call alone", async () => {
		const pendingTools = new Map<string, PendingTool>();
		const ctx = createInteractiveModeContext({ pendingTools });
		const controller = new EventController(ctx);
		const card = (id: string) =>
			ctx.presentToolCall({ name: "bash", args: { command: "echo hi" }, tool: undefined, id, cwd: process.cwd() });
		// No call id routes to it: a preview left behind by a stream that never ended.
		const untracked = card("gone");
		// Streamed by an earlier message, never started.
		const stale = card("stale");
		pendingTools.set("stale", stale);
		await feed(controller, { type: "tool_execution_start", toolCallId: "run", toolName: "bash", args: {} });
		const running = pendingTools.get("run")!;

		await feed(controller, { type: "message_start", message: opening });

		expect(isSettled(untracked.block.node)).toBe(true);
		expect(isSettled(stale.block.node)).toBe(true);
		expect(pendingTools.has("stale")).toBe(false);
		expect(isSettled(running.block.node)).toBe(false);
		expect(pendingTools.get("run")).toBe(running);
		running.seal();
	});

	it("leaves a finished todo snapshot displaceable, so the next todo update replaces its card", async () => {
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		const todo = (id: string, status: string) =>
			feed(
				controller,
				{ type: "message_start", message: opening },
				{
					type: "message_end",
					message: { ...opening, content: [{ type: "toolCall", id, name: "todo", arguments: { op: "update" } }] },
				},
				{ type: "tool_execution_start", toolCallId: id, toolName: "todo", args: {} },
				{
					type: "tool_execution_end",
					toolCallId: id,
					toolName: "todo",
					result: {
						content: [{ type: "text", text: "ok" }],
						details: { phases: [{ name: "Work", tasks: [{ content: "task", status }] }] },
					},
					isError: false,
				},
			);

		await todo("todo-1", "pending");
		// The next assistant message opens: the finished snapshot is not an orphan to seal.
		await todo("todo-2", "in_progress");

		const todoCards = ctx.shell.transcript
			.blocks()
			.map(block => ctx.transcriptEntry(block))
			.filter(entry => entry?.kind === "tool" && entry.tool.call?.name === "todo");
		expect(todoCards).toHaveLength(1);
		controller.dispose();
	});
});
