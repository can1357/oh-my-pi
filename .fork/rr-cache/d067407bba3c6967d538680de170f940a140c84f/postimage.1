import { afterEach, expect, it, vi } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type CreatedSession, stubTool, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

function setup() {
	const tools = [stubTool("bash"), stubTool("write")];
	const hiddenAuditTool = { ...stubTool("audit_repo_branches"), hidden: true };
	const sessionManager = SessionManager.inMemory(h.dir.path());
	const created: CreatedSession = h.create({
		tools,
		toolRegistry: new Map([...tools, hiddenAuditTool].map(tool => [tool.name, tool])),
		sessionManager,
		mock: { handler: () => ({ content: ["done"] }) },
		agent: { getToolChoice: () => created.session.nextToolChoiceDirective() },
	});
	/** Queue a forced `write`, then stop the turn before any model call so the choice stays deferred. */
	const deferForcedWrite = async () => {
		created.session.setForcedToolChoice("write");
		created.agent.setBeforeModelCall(() => ({ stop: true, reason: "session transition" }));
		await created.agent.prompt("defer");
		created.agent.setBeforeModelCall(undefined);
		expect(created.mock.calls).toHaveLength(0);
	};
	return { ...created, sessionManager, deferForcedWrite };
}

it("forces a specific tool, then none, then clears; rejects non-active tools", () => {
	const { session } = setup();
	expect(() => session.setForcedToolChoice("read")).toThrow('Tool "read" is not currently active.');
	session.setForcedToolChoice("write");
	expect(session.nextToolChoiceDirective()).toEqual({ type: "tool", name: "write" });
	expect(session.nextToolChoiceDirective()).toBe("none");
	expect(session.nextToolChoiceDirective()).toBeUndefined();
});

it("drops an unavailable forced choice with the rest of its sequence", async () => {
	const { session } = setup();
	session.setForcedToolChoice("write");
	await session.setActiveToolsByName(["bash"]);
	expect(session.nextToolChoiceDirective()).toBeUndefined();
	expect(session.toolChoiceQueue.hasInFlight).toBe(false);
	expect(session.nextToolChoiceDirective()).toBeUndefined();

	await session.setActiveToolsByName(["bash", "write"]);
	expect(session.nextToolChoiceDirective()).toBeUndefined();
});

it("throws when forcing a non-active tool", () => {
	const { session } = setup();
	expect(() => session.setForcedToolChoice("read")).toThrow('Tool "read" is not currently active.');
});

it("resolves and activates a registered hidden tool when forced (exact or hyphenated)", () => {
	const { session } = setup();
	expect(session.getActiveToolNames()).toEqual(["bash", "write"]);

	session.setForcedToolChoice("audit-repo-branches");

	expect(session.getActiveToolNames()).toEqual(["bash", "write", "audit_repo_branches"]);
	expect(session.nextToolChoiceDirective()).toEqual({ type: "tool", name: "audit_repo_branches" });
	expect(session.nextToolChoiceDirective()).toBe("none");
	expect(session.nextToolChoiceDirective()).toBeUndefined();
});
it("drops a deferred forced choice when branching", async () => {
	const { session, sessionManager, mock, deferForcedWrite } = setup();
	const entryId = sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "branch target" }],
		timestamp: Date.now(),
	});
	await deferForcedWrite();

	await session.branch(entryId);
	await session.agent.prompt("new branch");

	expect(mock.calls).toHaveLength(1);
	expect(mock.calls[0]?.options?.toolChoice).toBeUndefined();
});

it("retains a deferred forced choice when session switching rolls back", async () => {
	const { session, sessionManager, mock, deferForcedWrite } = setup();
	await deferForcedWrite();
	const failure = new Error("switch failed");
	vi.spyOn(sessionManager, "setSessionFile").mockRejectedValueOnce(failure);

	await expect(session.switchSession(h.dir.join("target.jsonl"))).rejects.toBe(failure);
	await session.agent.prompt("retry current session");

	expect(mock.calls).toHaveLength(1);
	expect(mock.calls[0]?.options?.toolChoice).toEqual({ type: "tool", name: "write" });
});
