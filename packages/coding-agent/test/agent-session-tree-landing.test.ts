/**
 * Where `navigateTree` lands a non-user pick, the move behind Esc Esc, `/branch`, and `/tree`:
 * a notice stays on the branch (its text never becomes a draft), and a tool-call batch keeps
 * the results it already recorded.
 */
import { expect, it, spyOn } from "bun:test";
import type { SessionManager } from "../src/session/session-manager";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

it("keeps a picked notice on the branch without drafting its text", async () => {
	const ctx = await createTestSession({ inMemory: true });
	try {
		const { session, sessionManager } = ctx;
		sessionManager.appendMessage(userMsg("hello"));
		sessionManager.appendMessage(assistantMsg("working on it"));
		const notice = sessionManager.appendCustomMessageEntry("async-result", "Background job bg_1 completed", true);
		sessionManager.appendMessage(userMsg("after the notice"));
		sessionManager.appendMessage(assistantMsg("second reply"));

		const result = await session.navigateTree(notice);

		expect(result).toMatchObject({ cancelled: false, editorText: undefined });
		expect(sessionManager.getLeafId()).toBe(notice);
	} finally {
		await ctx.cleanup();
	}
});

it("lands a picked tool-call message past the results its batch recorded", async () => {
	const ctx = await createTestSession({ inMemory: true });
	try {
		const { session, sessionManager } = ctx;
		const toolResult = (toolCallId: string) => ({
			role: "toolResult" as const,
			toolCallId,
			toolName: "read",
			content: [{ type: "text" as const, text: `result ${toolCallId}` }],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(userMsg("read both"));
		const batch = sessionManager.appendMessage({
			...assistantMsg("reading"),
			content: [
				{ type: "toolCall", id: "call-a", name: "read", arguments: { path: "a" } },
				{ type: "toolCall", id: "call-b", name: "read", arguments: { path: "b" } },
			],
			stopReason: "toolUse",
		});
		sessionManager.appendMessage(toolResult("call-a"));
		const lastResult = sessionManager.appendMessage(toolResult("call-b"));
		sessionManager.appendMessage(assistantMsg("both read"));

		expect(await session.navigateTree(batch)).toMatchObject({ cancelled: false });

		expect(sessionManager.getLeafId()).toBe(lastResult);
		expect(session.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "call-b" });
	} finally {
		await ctx.cleanup();
	}
});

it("lands an off-branch tool-call pick on the newest answer when sibling results diverge", async () => {
	const ctx = await createTestSession({ inMemory: true });
	try {
		const { session, sessionManager } = ctx;
		const root = sessionManager.appendMessage(userMsg("start"));
		const batch = sessionManager.appendMessage({
			...assistantMsg("asking"),
			content: [{ type: "toolCall", id: "question", name: "ask", arguments: {} }],
			stopReason: "toolUse",
		});
		const answer = (text: string) =>
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "question",
				toolName: "ask",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: Date.now(),
			});
		answer("first sibling");
		sessionManager.branch(batch);
		const newest = answer("second sibling");
		// Move active leaf onto a separate branch so `batch` is off the active path.
		sessionManager.branch(root);
		sessionManager.appendMessage(assistantMsg("active branch reply"));

		expect(await session.navigateTree(batch)).toMatchObject({ cancelled: false });

		expect(sessionManager.getLeafId()).toBe(newest);
	} finally {
		await ctx.cleanup();
	}
});

const offBranchEntries: [string, (sessionManager: SessionManager) => void][] = [
	[
		"the working time",
		sessionManager => {
			let now = performance.now();
			const clock = spyOn(performance, "now").mockImplementation(() => now);
			try {
				sessionManager.setActive(true);
				now += 60_000;
				sessionManager.setActive(false);
				sessionManager.saveActiveTime();
			} finally {
				clock.mockRestore();
			}
		},
	],
	["a sampling change", sessionManager => sessionManager.appendSamplingChange({ temperature: 0.5 })],
];

it.each(offBranchEntries)("finds an off-branch tool call's result past %s saved while it ran", async (_, save) => {
	const ctx = await createTestSession();
	try {
		const { session, sessionManager } = ctx;
		const root = sessionManager.appendMessage(userMsg("start"));
		const call = sessionManager.appendMessage({
			...assistantMsg("reading"),
			content: [{ type: "toolCall", id: "call-a", name: "read", arguments: { path: "a" } }],
			stopReason: "toolUse",
		});
		save(sessionManager);
		expect(sessionManager.getChildren(call)).toHaveLength(1);
		expect(sessionManager.getLeafId()).toBe(call);
		sessionManager.appendCustomEntry("note");
		const result = sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-a",
			toolName: "read",
			content: [{ type: "text", text: "contents" }],
			isError: false,
			timestamp: Date.now(),
		});
		// Move the active leaf onto a separate branch, so `call` is off the active path.
		sessionManager.branch(root);
		sessionManager.appendMessage(assistantMsg("active branch reply"));

		expect(await session.navigateTree(call)).toMatchObject({ cancelled: false });

		expect(sessionManager.getLeafId()).toBe(result);
	} finally {
		await ctx.cleanup();
	}
});
