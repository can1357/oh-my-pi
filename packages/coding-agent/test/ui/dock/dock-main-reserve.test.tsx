/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The `pendingShell` (`! cmd` while streaming) dock slot never starves the live
 * transcript: however tall its content, `main` keeps visible rows in both
 * `inline` and `fullscreen` screen modes (issue #23340). A side-answer card
 * (`omp.btw.aside`) still fits into a fixed height keeping its newest rows.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { PendingShellRuns } from "../../../src/ui/dock/pending-shell";
import { Dock } from "../../../src/ui/shell/dock";
import { mountNode, ViewList } from "../../../src/ui/shell/views";
import { ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";
import "../../../src/ui/styles/dock/index";
import "../../../src/ui/styles/messages/index";
import "../../../src/ui/styles/transcript/exec-run";

const DOCK_LINES = 22;

let term: TestTerminal | undefined;
afterEach(() => {
	term?.dispose();
	term = undefined;
});

/** One frame with `pendingShell` holding {@link DOCK_LINES} rows while the agent streams six. */
function starvation(screenMode: "inline" | "fullscreen") {
	const dock = new Dock();
	const agentLines = signal(["AGENT-LINE-1", "AGENT-LINE-2", "AGENT-LINE-3"]);
	dock.slot("composer").set(() => <rows lines={["── status: working ──", "> composer input", "── footer ──"]} />);
	const big = Array.from({ length: DOCK_LINES }, (_, i) => `PENDING-SHELL-ROW-${i + 1}`);
	const runs = new ViewList();
	runs.push(mountNode(() => <rows lines={big} />, "run"));
	dock.slot("pendingShell").set(() => <PendingShellRuns runs={runs} />);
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
		dockRows: screen.filter(row => row.includes("PENDING-SHELL")).length,
		latestVisible: screen.some(row => row.includes("AGENT-NEW-OUTPUT-6-LATEST")),
		latestPreviewVisible: screen.some(row => row.includes(`PENDING-SHELL-ROW-${DOCK_LINES}`)),
	};
	dock.slot("pendingShell").clear();
	for (const entry of runs.peek()) entry.dispose();
	return result;
}

describe("dock slots keep the live transcript on screen", () => {
	for (const screenMode of ["inline", "fullscreen"] as const) {
		it(`pendingShell in ${screenMode}`, () => {
			const { agentRows, dockRows, latestVisible, latestPreviewVisible } = starvation(screenMode);
			// The reserve: main keeps three rows, the newest agent output among them.
			expect(agentRows).toBeGreaterThanOrEqual(3);
			expect(latestVisible).toBe(true);
			// The slot gives rows back instead of pushing the transcript off the screen.
			expect(dockRows).toBeLessThan(DOCK_LINES);
			expect(dockRows).toBeLessThanOrEqual(21);
			// The fitted preview still shows its newest content, not an empty block.
			expect(latestPreviewVisible).toBe(true);
		});
	}

	it("fits a side-answer card to a fixed height, keeping its newest rows", () => {
		const big = Array.from({ length: DOCK_LINES }, (_, i) => `ASIDE-ROW-${i + 1}`);
		const entry = mountNode(
			() => (
				<col role="omp.btw.aside">
					<rows lines={big} />
				</col>
			),
			"aside",
		);
		const env = staticEnvironment(currentTheme());
		const natural = paintNode(env, entry.node, 80);
		expect(natural.fittable).toBe(true);
		expect(natural.yieldsToMain).toBe(true);
		const fitted = paintNode(env, entry.node, 80, 10);
		expect(fitted.rows.length).toBeLessThanOrEqual(10);
		expect(fitted.rows.some(row => Bun.stripANSI(row).includes(`ASIDE-ROW-${DOCK_LINES}`))).toBe(true);
		entry.dispose();
	});
});

/** One frame with `runs` in the pendingShell slot on a 24-row terminal over a 3-row composer. */
function pendingShellWith(runs: ViewList, mainLines: readonly string[]) {
	const dock = new Dock();
	dock.slot("composer").set(() => <rows lines={["── status: working ──", "> composer input", "── footer ──"]} />);
	dock.slot("pendingShell").set(() => <PendingShellRuns runs={runs} />);
	term = createTestTerminal(
		() => ({
			main: () => (
				<col>
					{mainLines.map(text => (
						<text text={text} />
					))}
				</col>
			),
			dock: () => dock.terminalViews(),
			holdDock: () => dock.held(),
		}),
		{ columns: 80, rows: 24, screen: () => "inline" as const },
	);
	term.render();
	const screen = term.screen().map(row => Bun.stripANSI(row));
	dock.slot("pendingShell").clear();
	for (const entry of runs.peek()) entry.dispose();
	return screen;
}

describe("fitted pending shell previews keep the command", () => {
	it("preserves the prompt of a long run fitted into the dock rows", () => {
		const output = Array.from({ length: 16 }, (_, i) => `OUTPUT-ROW-${i + 1}`).join("\n");
		const run = new ExecRun({ kind: "bash", source: "echo source-command" });
		run.setComplete(0, false, { output });
		const runs = new ViewList();
		runs.push(mountNode(() => <ExecRunBlock run={run} />, "run"));
		const screen = pendingShellWith(runs, ["AGENT-ROW-1", "AGENT-ROW-2", "AGENT-ROW-3"]);
		expect(screen.some(row => row.includes("$ echo source-command"))).toBe(true);
		expect(screen.some(row => row.includes("OUTPUT-ROW-16"))).toBe(true);
	});

	it("fits the newest run with its own command instead of the oldest run's head", () => {
		const older = new ExecRun({ kind: "bash", source: "old-command" });
		older.setComplete(0, false, { output: Array.from({ length: 10 }, (_, i) => `OLD-${i + 1}`).join("\n") });
		const newer = new ExecRun({ kind: "bash", source: "new-command" });
		newer.setComplete(0, false, { output: Array.from({ length: 10 }, (_, i) => `NEW-${i + 1}`).join("\n") });
		const runs = new ViewList();
		runs.push(
			mountNode(
				() => (
					<col role="omp.pending-run">
						<ExecRunBlock run={older} />
					</col>
				),
				"run",
			),
		);
		runs.push(
			mountNode(
				() => (
					<col role="omp.pending-run">
						<ExecRunBlock run={newer} />
					</col>
				),
				"run",
			),
		);
		const screen = pendingShellWith(runs, ["AGENT-ROW-1", "AGENT-ROW-2", "AGENT-ROW-3"]);
		expect(screen.some(row => row.includes("$ new-command"))).toBe(true);
		expect(screen.some(row => row.includes("$ old-command"))).toBe(false);
		expect(screen.some(row => row.includes("NEW-10"))).toBe(true);
	});
});
