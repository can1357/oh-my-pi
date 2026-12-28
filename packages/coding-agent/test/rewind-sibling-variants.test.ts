/**
 * The rewind page's sibling column (Right at a fork) follows the branch left behind to its end, past usage
 * records journaled under it after its turn went on.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useModeHarness } from "./helpers/tcodingagen19";

const h = useModeHarness({ terminal: { columns: 120, rows: 40 }, settingsOverrides: { "git.enabled": false } });
afterEach(() => vi.restoreAllMocks());

it("lists the sibling branch's later turns when a usage record is the newest entry under its prompt", async () => {
	const manager = h.session.sessionManager;
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const fork = manager.appendMessage({ ...createAssistantMessage("first answer"), timestamp: 2 });
	const left = manager.appendMessage({ role: "user", content: "left behind", timestamp: 3 });
	manager.appendMessage({ ...createAssistantMessage("left behind answer"), timestamp: 4 });
	// A subagent's spend under the prompt it ran for, journaled after the reply: the prompt's newest child.
	const { api, provider, model, usage } = createAssistantMessage("spend");
	manager.appendModelUsage(
		{ purpose: "task", api, provider, model, usage, stopReason: "stop" },
		{ sessionId: manager.getSessionId(), parentId: left },
	);
	manager.branch(fork);
	manager.appendMessage({ role: "user", content: "current", timestamp: 5 });
	manager.appendMessage({ ...createAssistantMessage("current answer"), timestamp: 6 });

	const startupRan = Promise.withResolvers<void>();
	vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
	await h.mode.init({ suppressWelcomeIntro: true });
	await h.mode.renderInitialMessages();
	void h.mode.getUserInput();
	await startupRan.promise;
	await h.mode.showUserMessageSelector();
	await h.term.settle();
	// The picker opens on the newest reply; up to its prompt (`current`), Right slides into its sibling.
	h.term.press("up");
	h.term.press("right");
	await h.term.settle();
	// A regression follows the usage record and ends the sibling column at its prompt.
	expect(h.term.screen().join("\n")).toContain("left behind answer");
});
