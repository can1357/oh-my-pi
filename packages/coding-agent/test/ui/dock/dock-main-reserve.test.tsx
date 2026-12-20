/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The `pendingShell` (`! cmd` while streaming) and `btwAside` (a mid-turn
 * `steeringTarget: aside` answer) dock slots never starve the live transcript:
 * however tall their content, `main` keeps visible rows in both `inline` and
 * `fullscreen` screen modes (issue #23340).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { PendingShellRuns } from "../../../src/ui/dock/pending-shell";
import { Dock } from "../../../src/ui/shell/dock";
import { mountNode, ViewList } from "../../../src/ui/shell/views";
import { BtwAside } from "../../../src/ui/transcript/btw-aside";
import "../../../src/ui/styles/dock/index";
import "../../../src/ui/styles/messages/index";

const DOCK_LINES = 22;

let term: TestTerminal | undefined;
afterEach(() => {
	term?.dispose();
	term = undefined;
});

/** One frame with `slot` holding {@link DOCK_LINES} rows while the agent streams six. */
function starvation(screenMode: "inline" | "fullscreen", slot: "pendingShell" | "btwAside") {
	const dock = new Dock();
	const agentLines = signal(["AGENT-LINE-1", "AGENT-LINE-2", "AGENT-LINE-3"]);
	dock.slot("composer").set(() => <rows lines={["── status: working ──", "> composer input", "── footer ──"]} />);
	const big = Array.from({ length: DOCK_LINES }, (_, i) => `${slot.toUpperCase()}-ROW-${i + 1}`);
	const runs = new ViewList();
	if (slot === "pendingShell") {
		runs.push(mountNode(() => <rows lines={big} />, "run"));
		dock.slot("pendingShell").set(() => <PendingShellRuns runs={runs} />);
	} else {
		dock.slot("btwAside").set(() =>
			BtwAside({
				turn: () => ({ question: "side question", answer: big.join("\n"), status: "running" as const }),
				delivery: () => undefined,
				handBack: () => undefined,
			}),
		);
	}
	term = createTestTerminal(
		() => ({
			main: () => (
				<col>
					{agentLines().map(text => (
						<text text={text} />
					))}
				</col>
			),
			dock: () => dock.terminalViews(),
			holdDock: () => dock.held(),
		}),
		{ columns: 80, rows: 24, screen: () => screenMode },
	);
	term.render();
	agentLines.set([...agentLines(), "AGENT-NEW-OUTPUT-4", "AGENT-NEW-OUTPUT-5", "AGENT-NEW-OUTPUT-6-LATEST"]);
	term.render();
	const screen = term.screen();
	const result = {
		agentRows: screen.filter(row => row.includes("AGENT-")).length,
		dockRows: screen.filter(row => row.includes(slot.toUpperCase())).length,
		latestVisible: screen.some(row => row.includes("AGENT-NEW-OUTPUT-6-LATEST")),
	};
	dock.slot(slot).clear();
	for (const entry of runs.peek()) entry.dispose();
	return result;
}

describe("dock slots keep the live transcript on screen", () => {
	for (const screenMode of ["inline", "fullscreen"] as const) {
		for (const slot of ["pendingShell", "btwAside"] as const) {
			it(`${slot} in ${screenMode}`, () => {
				const { agentRows, dockRows, latestVisible } = starvation(screenMode, slot);
				// The reserve: main keeps three rows, the newest agent output among them.
				expect(agentRows).toBeGreaterThanOrEqual(3);
				expect(latestVisible).toBe(true);
				// The slot gives rows back instead of pushing the transcript off the screen.
				expect(dockRows).toBeLessThan(DOCK_LINES);
				expect(dockRows).toBeLessThanOrEqual(21);
			});
		}
	}
});
