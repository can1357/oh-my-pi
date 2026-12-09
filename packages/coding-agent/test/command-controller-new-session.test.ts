import { afterEach, beforeAll, expect, it, mock } from "bun:test";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { initTheme } from "../src/ui/theme/service";
import { disposeStatusLines, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();
afterEach(disposeStatusLines);
beforeAll(() => initTheme());

it.each([false, true])("resets the transcript and context meter on /new (subagent focused: %s)", async focused => {
	let focusedAgentId = focused ? "subagent-1" : undefined;
	const calls: string[] = [];
	const unfocus = mock(async () => {
		focusedAgentId = undefined;
	});
	const model = { id: "test-model", provider: "test", contextWindow: 100_000, input: ["text"] };
	const state = { model, messages: [{ role: "user", content: "Previous session", timestamp: 1 }] };
	let sessionId = "previous";
	let tokens = 20_000;
	const session = statusSession({
		state,
		sessionManager: { getSessionId: () => sessionId },
		getContextUsage: () => ({ tokens, contextWindow: model.contextWindow, percent: tokens / 1000 }),
	});
	const line = statusLine(session, { preset: "custom", leftSegments: ["context_pct"], rightSegments: [] });
	const ctx = {
		session: {
			isCompacting: false,
			newSession: async () => {
				calls.push("new");
				sessionId = "next";
				state.messages.length = 0;
				tokens = 1000; // The fresh model prompt still has non-conversation overhead.
				return true;
			},
		},
		sessionManager: { getSessionName: () => undefined, getCwd: () => "/tmp" },
		get focusedAgentId() {
			return focusedAgentId;
		},
		unfocusSession: unfocus,
		eventController: { resetTranscriptAnchors: () => calls.push("anchors") },
		resetObserverRegistry: () => {},
		statusLine: line,
		updateEditorBorderColor: () => {},
		clearTransientSessionUi: () => {},
		resetTranscript: () => calls.push("transcript"),
		present: () => calls.push("present"),
		reloadTodos: async () => {},
		shell: { host: undefined },
	} as unknown as InteractiveModeContext;

	expect(lineText(line)).toMatch(/20(?:\.0)?%\/100K/);
	await new CommandController(ctx).handleClearCommand();

	expect(unfocus).toHaveBeenCalledTimes(1);
	expect(ctx.focusedAgentId).toBeUndefined();
	expect(calls.toSorted()).toEqual(["anchors", "new", "present", "transcript"]);
	expect(lineText(line)).toMatch(/(?<![\d.])0(?:\.0)?%\/100K/);

	state.messages.push({ role: "user", content: "First prompt", timestamp: 2 });
	tokens = 2000;
	line.refresh();
	expect(lineText(line)).toMatch(/(?<![\d.])2(?:\.0)?%\/100K/);
});
