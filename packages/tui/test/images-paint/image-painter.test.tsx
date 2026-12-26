/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { createRoot, createSurface, isUiNode, type JSXNode, settle, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { MouseEvent, TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { RESERVED_ROW } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { kittyPlacementRows, kittyTransmit } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages, type TerminalImagesOptions } from "@oh-my-pi/pi-tui/driver/images/store";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { type PaintEnvironment, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import "@oh-my-pi/pi-tui/term/painters/index";
import { startProcessDriver } from "@oh-my-pi/pi-tui/testing/process-driver";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

import { PNG_1PX, terminalCapabilities } from "../helpers/Utui1";

const theme = loadThemeSync("dark");
const PNG_BYTES = Buffer.from(PNG_1PX, "base64");
const BLOB = registerBlob(PNG_BYTES, "image/png");

function store(overrides: Partial<TerminalCapabilities> = {}, options: Partial<TerminalImagesOptions> = {}) {
	const caps = signal(
		terminalCapabilities({
			images: "kitty",
			kittyKeyboard: true,
			hyperlinks: false,
			cell: { w: 10, h: 20 },
			...overrides,
		}),
	);
	const images = new TerminalImages({ capabilities: caps, ...options });
	return { images, seam: driverImages(images, caps) };
}

function one(jsx: JSXNode): UiNode {
	if (!isUiNode(jsx)) throw new Error("expected one node");
	return jsx;
}

/** Paint inside a root (images are referenced by the painting computation); returns the rows and a disposer. */
function paint(env: PaintEnvironment, node: UiNode, width: number, height?: number): readonly string[] {
	return paintNode(env, node, width, height).rows;
}

describe("image painter", () => {
	test("without terminal images: the muted alt, cut to the width", () => {
		createRoot(dispose => {
			const env = staticEnvironment(theme);
			const node = one(<image blob={BLOB} w={100} h={100} alt="[Image: shot.png]" />);
			expect(paint(env, node, 40)).toEqual([theme.fg("muted", "[Image: shot.png]")]);
			expect(paint(env, node, 8).map(stripEscapes)).toEqual(["[Image:…"]);
			dispose();
		});
	});

	test("kitty: per-row placements at the fitted box; the frame transmits the blob once", () => {
		createRoot(dispose => {
			const { images, seam } = store();
			const env = staticEnvironment(theme, { images: seam });
			// 100×100 px on 10×20 cells, capped at 4 columns: 4×2 cells.
			const node = one(<image blob={BLOB} w={100} h={100} alt="a" max={{ w: "4ch" }} />);
			const rows = paint(env, node, 40);
			expect(images.settle()).toBe(false);
			const { uploads, commands } = images.takeSequences("main", rows);
			const sequences = uploads + commands;
			const id = Number(/i=(\d+)/.exec(sequences)?.[1]);
			expect(sequences).toBe(kittyTransmit(PNG_1PX, id));
			expect(rows).toEqual(kittyPlacementRows({ id, widthPx: 100, heightPx: 100 }, 4, 2, 1));
			// A parent fixing one row caps the box.
			expect(paint(env, node, 40, 1)).toHaveLength(1);
			dispose();
		});
	});

	test("budget: the older image falls back to its label in the rows it took", () => {
		createRoot(dispose => {
			const { images, seam } = store({}, { budget: 1 });
			const env = staticEnvironment(theme, { images: seam });
			const other = registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([0])]), "image/png");
			const older = one(<image blob={BLOB} w={100} h={100} alt="older" max={{ w: "4ch" }} />);
			const newer = one(<image blob={other} w={100} h={100} alt="newer" max={{ w: "4ch" }} />);
			paint(env, older, 40);
			paint(env, newer, 40);
			expect(images.settle()).toBe(true);
			// The label is cut to the image box (4 columns).
			const fallback = paint(env, older, 40);
			expect(fallback.map(stripEscapes)).toEqual(["old…", ""]);
			expect(fallback[1]).toBe(RESERVED_ROW);
			expect(paint(env, newer, 40)[0]).toContain("\x1b_Ga=p");
			dispose();
		});
	});

	test("an unknown blob falls back to the label", () => {
		createRoot(dispose => {
			const env = staticEnvironment(theme, { images: store().seam });
			expect(paint(env, one(<image blob="feed" w={10} h={10} alt="gone" />), 40)).toEqual([
				theme.fg("muted", "gone"),
			]);
			dispose();
		});
	});
});

test("the first Ghostty history write includes images from above the viewport (#20523)", async () => {
	const term = await startProcessDriver({ env: { TERM_PROGRAM: "ghostty" } });
	const tail = Array.from({ length: term.driver.rows + 1 }, (_, i) => `later row ${i}`);
	const surface = createSurface(() => ({
		main: [
			<rows key="caption" lines={["restored image"]} />,
			<image key="image" blob={BLOB} w={100} h={100} max={{ w: "4ch" }} />,
			<rows key="tail" lines={tail} />,
		],
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: driverImages(term.driver.images, () => term.driver.capabilities),
	});
	try {
		term.output.length = 0;
		backend.start();
		const bytes = term.output.join("");
		expect(bytes).toContain("restored image");
		expect(bytes).toMatch(/\x1b_Ga=t,[^;]*\bi=(\d+);[\s\S]*\x1b_Ga=p,[^\x1b]*\bi=\1,/);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("the backend paints images through its supplied image store", async () => {
	const term = await startProcessDriver();
	const surface = createSurface(() => ({
		dock: <image blob={BLOB} w={100} h={100} alt="dock" max={{ w: "4ch" }} />,
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: store().seam,
		frameInterval: 0,
	});
	try {
		term.output.length = 0;
		backend.start();
		expect(term.output.join("").match(/\x1b_Ga=p/g)).toHaveLength(2);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("an image receives mouse input only within its fitted cells, relative to the picture", async () => {
	const term = await startProcessDriver();
	const events: MouseEvent[] = [];
	const onMouse = (event: MouseEvent) => {
		events.push(event);
		return true;
	};
	const surface = createSurface(() => ({
		main: (
			<col>
				<text>Caption</text>
				<image blob={BLOB} w={100} h={100} max={{ w: "4ch" }} onMouse={onMouse} />
				<image blob="missing" alt="fallback" onMouse={onMouse} />
			</col>
		),
	}));
	const backend = new TermBackend({ surface, driver: term.driver, theme: () => theme, images: store().seam });
	try {
		backend.start();
		// The 4×2 image starts at terminal row 2. Neither the right margin nor the fallback is part of it.
		term.feed("\x1b[<0;1;2M");
		term.feed("\x1b[<32;4;3M");
		term.feed("\x1b[<32;5;3M");
		term.feed("\x1b[<0;1;4M");
		expect(events).toMatchObject([
			{ action: "press", row: 0, col: 0 },
			{ action: "drag", row: 1, col: 3 },
		]);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("a fullscreen image clipped by the viewport still routes hits on its visible rows", async () => {
	const term = await startProcessDriver();
	const events: MouseEvent[] = [];
	const onMouse = (event: MouseEvent) => {
		events.push(event);
		return true;
	};
	const tail = Array.from({ length: term.driver.rows - 4 }, (_, i) => `tail ${i}`);
	const surface = createSurface(() => ({
		main: [<image blob={BLOB} w={100} h={100} max={{ w: "10ch" }} onMouse={onMouse} />, <rows lines={tail} />],
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: store().seam,
		screen: () => "fullscreen",
		separator: () => 0,
	});
	try {
		backend.start();
		// 10x5 image + (rows - 4) tail rows = rows + 1 total: image row 0 scrolls above the viewport,
		// image rows 1..4 occupy terminal rows 1..4, and tail starts at terminal row 5.
		term.feed("\x1b[<0;1;1M");
		term.feed("\x1b[<32;10;4M");
		term.feed("\x1b[<0;1;5M");
		expect(events).toMatchObject([
			{ action: "press", row: 1, col: 0 },
			{ action: "drag", row: 4, col: 9 },
		]);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("an inline image partially clipped at the top still routes hits on its visible rows", async () => {
	const term = await startProcessDriver();
	const events: MouseEvent[] = [];
	const onMouse = (event: MouseEvent) => {
		events.push(event);
		return true;
	};
	const tail = Array.from({ length: term.driver.rows - 4 }, (_, i) => `tail ${i}`);
	const surface = createSurface(() => ({
		main: [
			<col>
				<image blob={BLOB} w={100} h={100} max={{ w: "10ch" }} onMouse={onMouse} />
				<rows lines={tail} />
			</col>,
		],
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: store().seam,
		separator: () => 0,
	});
	try {
		backend.start();
		term.feed("\x1b[<0;1;1M");
		term.feed("\x1b[<32;10;4M");
		term.feed("\x1b[<0;1;5M");
		expect(events).toMatchObject([
			{ action: "press", row: 1, col: 0 },
			{ action: "drag", row: 4, col: 9 },
		]);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("a fullscreen iterm image removed by viewport clipping discards its hit target", async () => {
	const term = await startProcessDriver({ env: { PI_FORCE_IMAGE_PROTOCOL: "iterm" } });
	const events: MouseEvent[] = [];
	const onMouse = (event: MouseEvent) => {
		events.push(event);
		return true;
	};
	const tail = Array.from({ length: term.driver.rows - 4 }, (_, i) => `tail ${i}`);
	const surface = createSurface(() => ({
		main: [<image blob={BLOB} w={100} h={100} max={{ w: "10ch" }} onMouse={onMouse} />, <rows lines={tail} />],
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: driverImages(term.driver.images, () => term.driver.capabilities),
		screen: () => "fullscreen",
		separator: () => 0,
	});
	try {
		backend.start();
		term.feed("\x1b[<0;1;1M");
		term.feed("\x1b[<0;10;4M");
		expect(events).toEqual([]);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("a settled block waits for its kitty PNG conversion before going to in-place history (#21150)", async () => {
	const term = await startProcessDriver({
		env: { PI_FORCE_IMAGE_PROTOCOL: "kitty", PI_KITTY_PLACEHOLDERS: "1" },
		inPlaceResize: true,
	});
	const jpeg = registerBlob(await new Bun.Image(PNG_BYTES).jpeg().bytes(), "image/jpeg");
	const tail = Array.from({ length: term.driver.rows + 1 }, (_, i) => `later row ${i}`);
	const surface = createSurface(() => ({
		main: [<image key="image" blob={jpeg} w={100} h={100} max={{ w: "4ch" }} />, <rows key="tail" lines={tail} />],
	}));
	for (const node of surface.main()) settle(node);
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: driverImages(term.driver.images, () => term.driver.capabilities),
		frameInterval: 0,
	});
	try {
		term.output.length = 0;
		backend.start();
		await term.driver.images.whenEncoded();
		backend.renderNow();
		const bytes = term.output.join("");
		expect(bytes).toContain("later row 0");
		expect(bytes).toMatch(/\x1b_Ga=p,U=1,/);
		expect(bytes).toContain(String.fromCodePoint(0x10eeee));
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});
