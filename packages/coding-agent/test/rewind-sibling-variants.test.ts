/**
 * The rewind page's sibling column (Right at a fork) follows the branch left behind to its end, past usage
 * records journaled under it after its turn went on.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { nativeShell } from "./helpers/native-shell";
import { useModeHarness } from "./helpers/tcodingagen19";

const h = useModeHarness({ terminal: { columns: 120, rows: 40 }, settingsOverrides: { "git.enabled": false } });
afterEach(() => vi.restoreAllMocks());

/** Both variants reused the same call and job IDs. Each completion follows its last visible row. */
function jobFork() {
	const manager = h.session.sessionManager;
	const fork = manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
	const run = (label: string) => {
		const startAt = manager.appendMessage({ role: "user", content: `${label}_PROMPT`, timestamp: 2 });
		manager.appendMessage({
			...createAssistantMessage(""),
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "call", name: "bash", arguments: { command: "work" } }],
		});
		const call = { toolCallId: "call", toolName: "bash" };
		manager.appendMessage({
			...call,
			role: "toolResult",
			content: [{ type: "text", text: "pending" }],
			details: { async: { state: "running", jobId: "job" } },
			isError: false,
			timestamp: 3,
		});
		const leaf = manager.appendCustomEntry("job_result", {
			...call,
			result: {
				content: [{ type: "text", text: `${label}_RESULT` }],
				details: { async: { state: "completed", jobId: "job" } },
			},
		});
		return { startAt, leaf };
	};
	const alpha = run("ALPHA");
	manager.branch(fork);
	run("BETA");
	manager.branch(alpha.leaf);
	return alpha.startAt;
}

function expectJobColumns(columns: string[]) {
	for (const label of ["ALPHA", "BETA"]) {
		const column = columns.find(text => text.includes(`${label}_PROMPT`));
		expect(column?.match(/(?:ALPHA|BETA)_RESULT/g)).toEqual([`${label}_RESULT`]);
	}
}

it("keeps each native rewind column's own job result after the last turn", async () => {
	const startAt = jobFork();
	await using ui = await nativeShell(h.mode.shell);
	await h.mode.showUserMessageSelector({ startAt });
	ui.type("\x0f");
	const strip = ui.surface("screen")!.main.find(node => node.p.role === "omp.rewind.strip")!;
	expectJobColumns(strip.c.map(id => JSON.stringify(ui.tree(id))));
});

it("expands the two terminal rewind columns with their own job results", async () => {
	const startAt = jobFork();
	await h.mode.init({ suppressWelcomeIntro: true });
	await h.mode.renderInitialMessages();
	void h.mode.getUserInput();
	await h.mode.showUserMessageSelector({ startAt });
	h.term.press("ctrl+o");
	await h.term.settle();
	// The outlined lane adds a border, so the two results need not be on the same row.
	const rows = h.term.screen();
	const mid = h.term.engine.columns / 2;
	expectJobColumns([rows.map(row => row.slice(0, mid)).join("\n"), rows.map(row => row.slice(mid)).join("\n")]);
});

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
