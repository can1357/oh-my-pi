/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A figure stays drawn above the composer on short terminals (#20977) and when resizing
 * rebuilds a reply already in scrollback (#24355).
 */
import { expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { signal } from "@oh-my-pi/pi-tui";
import type { FramePlan, TerminalCapabilities, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { createSurface } from "@oh-my-pi/pi-tui/surface";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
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

/** Retire the reply, then capture the bytes of a single resize rebuild through the real frame writer. */
async function rebuildFigure(protocol: "sixel" | "kitty", initial: number, resized: number) {
	const terminal = memoryTerminal({
		columns: COLUMNS,
		rows: initial + 16,
		env: { PI_FORCE_IMAGE_PROTOCOL: protocol, PI_NO_KITTY_FILES: "1", PI_NO_KITTY_PLACEHOLDERS: "1" },
		driver: { resizeScrollback: "rebuild", inPlaceResize: false, resizeSettleMs: 0 },
	});
	const driver = createTerminalDriver(terminal.options);
	await driver.start();
	const images = driverImages(driver.images, () => driver.capabilities);
	const figureRows = signal(initial);
	const transcript = new Transcript();
	const block = transcript.append(() => (
		<AssistantMessageBlock
			model={{ message: REPLY, finalized: true, renderSvg: true, figureCell: images.cell(), figureRows }}
		/>
	));
	transcript.append(() => <rows lines={Array.from({ length: 32 }, (_, i) => `tail ${i}`)} />);
	const surface = createSurface(() => ({ main: transcript.nodes }));
	const backend = new TermBackend({
		surface,
		driver,
		images,
		theme: () => loadThemeSync("dark"),
		separator: transcript.separator,
	});
	try {
		transcript.settle(block);
		await figureWorkSettled();
		backend.start();
		await driver.images.whenEncoded();
		backend.renderNow();
		expect(backend.contentInHistory(block.node)).toBe(true);
		const before = terminal.output.join("");
		const replay = Promise.withResolvers<void>();
		const off = driver.onReplay(() => replay.resolve());
		terminal.resize(COLUMNS - 1, resized + 16);
		await replay.promise;
		off();
		terminal.output.length = 0;
		figureRows.set(resized);
		backend.presentPending();
		// A replay must not clear history or commit the old rows while drawing or encoding.
		expect(terminal.output.join("")).not.toContain("\x1b[3J");
		await figureWorkSettled();
		backend.presentPending();
		await driver.images.whenEncoded();
		backend.presentPending();
		const after = terminal.output.join("");
		expect(after.match(/One line of text after the figure\./g)).toHaveLength(1);
		return { before, after };
	} finally {
		backend.stop();
		surface.dispose();
		transcript.clear();
		await driver.stop();
	}
}

test("a retired SIXEL figure survives the first rebuild at a smaller height", async () => {
	const { before, after } = await rebuildFigure("sixel", 12, 4);
	expect(before).toMatch(/\x1b7\x1b\[11A\x1bP[\d;]*q/);
	expect(after).toMatch(/\x1b7\x1b\[3A\x1bP[\d;]*q/);
});

test("a SIXEL rebuild waits for both a larger raster and its new encoding", async () => {
	const { before, after } = await rebuildFigure("sixel", 4, 12);
	expect(before).toMatch(/\x1b7\x1b\[3A\x1bP[\d;]*q/);
	expect(after).toMatch(/\x1b7\x1b\[11A\x1bP[\d;]*q/);
});

test("a retired figure initially capped at four rows grows on the first rebuild", async () => {
	const { before, after } = await rebuildFigure("kitty", 4, 12);
	expect(before.match(/\x1b_Ga=p,/g)).toHaveLength(4);
	expect(after.match(/\x1b_Ga=p,/g)).toHaveLength(12);
});
