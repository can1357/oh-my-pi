/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { settle } from "@oh-my-pi/pi-tui/surface";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools";
import type { VibeScreenSnapshot } from "../../../src/tools/details/vibe";
import { vibeWaitPresenter } from "../../../src/ui/tools/vibe";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";

const node = (jsx: unknown): UiNode => {
	if (!isUiNode(jsx)) throw new Error("expected a UI node");
	return jsx;
};

// Regression for #21243: a timed-out wait snapshots workers that are still running. Once the card is
// final and taller than the room, its head sits in scrollback; any motion in those rows made every
// animation tick replay (clear and rewrite) the whole scrollback.
test("an expired vibe_wait wall shows workers still on air without warnings or scrollback rewrites", () => {
	const screens: VibeScreenSnapshot[] = Array.from({ length: 4 }, (_, i) => ({
		id: `Worker${i}`,
		cli: "fast",
		state: "running",
		turns: 1,
		queued: 0,
		turnStartedAt: Date.now() - 60_000,
		turnMessage: "port the billing store",
		currentTool: "bash",
		currentToolArgs: "go test ./...",
		trace: ["read store.go", "read api.go"],
		outputTail: ["ok"],
		lastActivityAt: 0,
	}));
	const call = new ToolCall({ id: "wait", name: "vibe_wait", presenter: vibeWaitPresenter, args: {} });
	call.updateResult(
		{
			content: [{ type: "text", text: "Still running: Worker0, Worker1, Worker2, Worker3. Wait window elapsed." }],
			details: {
				op: "wait",
				screens,
				wait: { settled: [], stillRunning: screens.map(screen => screen.id), timedOut: true },
			},
		},
		false,
	);
	const before = node(<rows role="text" lines={Array.from({ length: 40 }, (_, i) => `earlier ${i}`)} />);
	const card = node(ToolBlock({ call }));
	const theme = loadThemeSync("dark");
	const term = createTestTerminal(
		() => ({
			main: [before, card, <rows role="text" lines={["next reply"]} />],
			dock: <rows role="text" lines={["status", "> "]} />,
		}),
		{ columns: 100, rows: 20, theme },
	);
	try {
		settle(before);
		settle(card);
		term.render();
		const history = term.history();
		const rows = history.map(row => Bun.stripANSI(row));
		const head = rows.find(row => row.includes("vibe wait"));
		expect(head).toContain("timed out");
		expect(head).toContain("4 on air");
		expect(head).toContain(theme.symbols.symbol("status.info"));
		expect(head).not.toContain(theme.symbols.symbol("status.warning"));
		const worker = rows.find(row => row.includes("Worker0"));
		expect(worker).toContain(theme.symbols.symbol("status.running"));

		for (let tick = 0; tick < 20; tick++) term.tick(80);
		// A replay starts the driver's history over (a new array); appends keep it.
		expect(term.history()).toBe(history);
	} finally {
		term.dispose();
	}
});
