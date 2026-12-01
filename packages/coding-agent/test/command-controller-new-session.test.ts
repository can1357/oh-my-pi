import { beforeAll, expect, it, mock } from "bun:test";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { initTheme } from "../src/ui/theme/service";

beforeAll(() => initTheme());

it.each([false, true])("resets transcript state on /new with a focused subagent: %s", async focused => {
	let focusedAgentId = focused ? "subagent-1" : undefined;
	const calls: string[] = [];
	const unfocus = mock(async () => {
		focusedAgentId = undefined;
	});
	const ctx = {
		session: {
			isCompacting: false,
			newSession: async () => {
				calls.push("new");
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
		statusLine: { refresh: () => {}, resetActiveTime: () => {} },
		updateEditorBorderColor: () => {},
		clearTransientSessionUi: () => {},
		resetTranscript: () => calls.push("transcript"),
		present: () => calls.push("present"),
		reloadTodos: async () => {},
		shell: { host: undefined },
	} as unknown as InteractiveModeContext;

	await new CommandController(ctx).handleClearCommand();

	expect(unfocus).toHaveBeenCalledTimes(focused ? 1 : 0);
	expect(ctx.focusedAgentId).toBeUndefined();
	expect(calls.toSorted()).toEqual(["anchors", "new", "present", "transcript"]);
});
