/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A figure opening a reply on a short iTerm2 terminal stays drawn once the text after it arrives
 * (#20977): an anchored image whose first row the transcript viewport cuts is left out whole.
 */
import { expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { FramePlan, TerminalCapabilities, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { createSurface } from "@oh-my-pi/pi-tui/surface";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { computeFigureMaxRows } from "../../../../src/modes/interactive-mode";
import { Transcript } from "../../../../src/ui/shell/transcript";
import { DEFAULT_FIGURE_CELL, figureMaxRows, figureWorkSettled } from "../../../../src/ui/transcript/figures/svg";
import { AssistantMessageBlock } from "../../../../src/ui/transcript/messages/assistant-message";
import { KITTY } from "../messages/harness";
import "../../../../src/ui/styles/messages";

const ITERM: TerminalCapabilities = { ...KITTY, images: "iterm", cell: DEFAULT_FIGURE_CELL };
const COLUMNS = 100;
/** The bordered composer at rest: top border, one input row, bottom border. */
const RESTING_COMPOSER = ["╭─", "│ >", "╰─"];
/** A reply that opens with the reporter's 720x360 figure, then one line of text. */
const REPLY: AssistantMessage = {
	role: "assistant",
	content: [
		{
			type: "text",
			text: '```svg\n<svg viewBox="0 0 720 360"><rect x="1" y="1" width="718" height="358" fill="none" stroke="currentColor"/></svg>\n```\n\nOne line of text after the figure.',
		},
	],
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	provider: "p",
	model: "m",
	api: "x",
	timestamp: 1,
};
const ITERM_IMAGE = "\x1b]1337;File=";

/** Records frames and acknowledges every history batch. */
class FrameDriver implements TerminalDriver {
	readonly columns = COLUMNS;
	readonly capabilities = ITERM;
	readonly frames: FramePlan[] = [];
	constructor(readonly rows: number) {}
	async start(): Promise<void> {}
	async stop(): Promise<void> {}
	present(frame: FramePlan): number | undefined {
		this.frames.push(frame);
		return frame.history?.id;
	}
	writeRaw(): void {}
	onInput(): () => void {
		return () => {};
	}
	onResize(): () => void {
		return () => {};
	}
	onCapabilities(): () => void {
		return () => {};
	}
	onReplay(): () => void {
		return () => {};
	}
	resetDisplay(): void {}
	setTitle(): void {}
}

/** Whether the settled reply's figure is drawn on a `rows`-row terminal when figures get `figureRows` rows. */
async function figureDrawn(rows: number, figureRows: number): Promise<boolean> {
	const capabilities = () => ITERM;
	const images = new TerminalImages({ capabilities, screenRows: () => rows });
	const transcript = new Transcript();
	const block = transcript.append(() => (
		<AssistantMessageBlock
			model={{ message: REPLY, finalized: true, renderSvg: true, figureCell: DEFAULT_FIGURE_CELL, figureRows }}
		/>
	));
	const surface = createSurface(() => ({
		main: transcript.nodes,
		dock: <rows key="composer" lines={RESTING_COMPOSER} />,
	}));
	const driver = new FrameDriver(rows);
	const backend = new TermBackend({
		surface,
		driver,
		theme: () => loadThemeSync("dark"),
		separator: transcript.separator,
		images: driverImages(images, capabilities),
	});
	try {
		transcript.settle(block);
		backend.start();
		await figureWorkSettled();
		backend.renderNow();
		const last = driver.frames.at(-1)!;
		expect(last.viewport.join("\n")).toContain("One line of text after the figure.");
		const shown = [...(last.history?.rows ?? []), ...last.viewport];
		return shown.some(row => row.includes(ITERM_IMAGE));
	} finally {
		backend.stop();
		surface.dispose();
		transcript.clear();
	}
}

test("a tall figure and the line after it stay drawn above the resting composer on a 20-row terminal", async () => {
	expect(await figureDrawn(20, computeFigureMaxRows(20))).toBe(true);
	// Sized from the whole terminal, the figure's first row is cut and the image left out.
	expect(await figureDrawn(20, figureMaxRows(20))).toBe(false);
});

test("a terminal tall enough for the figure's natural size draws it uncapped", async () => {
	// 360 CSS px is 23 rows; 40 rows leave it 29.
	expect(await figureDrawn(40, computeFigureMaxRows(40))).toBe(true);
});
