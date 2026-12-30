import { expect, it } from "bun:test";
import {
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

const harness = useSessionHarness();

it("reopens on the rewound branch without another message or a clean shutdown", async () => {
	const { session, sessionManager, cleanup } = await createTestSession();
	try {
		sessionManager.appendMessage(userMsg("one"));
		sessionManager.appendMessage(assistantMsg("reply one"));
		const secondPrompt = sessionManager.appendMessage(userMsg("two"));
		sessionManager.appendMessage(assistantMsg("reply two"));
		await sessionManager.flush();

		expect(await session.navigateTree(secondPrompt)).toMatchObject({ editorText: "two", cancelled: false });

		const reopened = await SessionManager.open(sessionManager.getSessionFile()!);
		try {
			expect(reopened.buildSessionContext().messages).toEqual(session.messages);
			expect(reopened.getEntry(secondPrompt)).toMatchObject({ message: { content: "two" } });
		} finally {
			await reopened.close();
		}
	} finally {
		await cleanup();
	}
});

it("can reopen an empty conversation after taking the first unanswered prompt back into the composer", async () => {
	const { session, sessionManager, cleanup } = await createTestSession();
	try {
		const first = sessionManager.appendMessage(userMsg("first prompt"));
		expect(await session.navigateTree(first)).toMatchObject({ editorText: "first prompt", cancelled: false });

		const reopened = await SessionManager.open(sessionManager.getSessionFile()!, undefined, undefined, {
			throwIfMissing: true,
		});
		try {
			expect(reopened.buildSessionContext().messages).toEqual([]);
			expect(hasRestorableTurn(reopened.getBranch())).toBe(false);
		} finally {
			await reopened.close();
		}
	} finally {
		await cleanup();
	}
});

it("does not recover a tool turn the user navigated back into before a hangup", async () => {
	const { session, sessionManager, cleanup } = await createTestSession();
	try {
		sessionManager.appendMessage(userMsg("read a"));
		sessionManager.appendMessage({
			...assistantMsg(""),
			content: [{ type: "toolCall", id: "call-a", name: "read", arguments: { path: "a" } }],
			stopReason: "toolUse",
		});
		const result = sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-a",
			toolName: "read",
			content: [{ type: "text", text: "file contents" }],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(assistantMsg("read a"));
		const file = sessionManager.getSessionFile()!;

		await session.navigateTree(result);
		await session.dispose({ reason: postmortem.Reason.SIGHUP });

		const reopened = await SessionManager.open(file);
		const messages = reopened.buildSessionContext().messages;
		const resumed = harness.create({ sessionManager: reopened, messages });
		try {
			expect(messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "call-a" });
			expect(createInterruptedTurnAbortMessage(reopened.getBranch())).toBeUndefined();
			expect(await resumed.session.restoreInterruptedTurn()).toBe(false);
			expect(resumed.mock.calls).toEqual([]);

			reopened.appendMessage(userMsg("new work"));
			expect(hasRestorableTurn(reopened.getBranch())).toBe(true);
		} finally {
			await resumed.session.dispose();
		}
	} finally {
		await cleanup();
	}
});
