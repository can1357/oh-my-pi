/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { createRoot, createSurface, isUiNode, type JSXNode, settle, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { RESERVED_ROW } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { KITTY_PLACEHOLDER, kittyPlacementRows, kittyTransmit } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages, type TerminalImagesOptions } from "@oh-my-pi/pi-tui/driver/images/store";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { type PaintEnvironment, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import "@oh-my-pi/pi-tui/term/painters/index";
import { startProcessDriver } from "@oh-my-pi/pi-tui/testing/process-driver";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";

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

describe("Braille spinner cells", () => {
	test("a running tool and a spinner share one animation without shifting the label or losing its color", () => {
		const { seam, images } = store({}, { centerBraille: true, placeholders: () => true });
		const custom = createTheme({ ...theme.json, symbols: { spinnerFrames: ["⠁", "⠂"] } });
		const env = staticEnvironment(custom, { images: seam });
		createRoot(dispose => {
			try {
				const spinner = one(<spinner />);
				const tool = one(<tool name="read" title="Read" status="running" frame="inline" />);
				const glyph = () => paint(env, spinner, 1)[0]!;
				const first = glyph();
				expect(first).toContain(KITTY_PLACEHOLDER);
				const row = paint(env, tool, 6)[0]!;
				expect(stripEscapes(row)).toBe(`${stripEscapes(first)} Read`);
				expect(row).toContain(custom.fg("accent", "Read"));
				expect(images.takeSequences("main", [first, row]).uploads.match(/\x1b_Ga=t,/g)).toHaveLength(1);
				env.setNow(80);
				expect(glyph()).not.toBe(first);
				expect(stripEscapes(paint(env, tool, 6)[0]!)).toBe(`${stripEscapes(glyph())} Read`);
				expect(images.takeSequences("main", [glyph()]).uploads).toBe("");
			} finally {
				dispose();
			}
		});
	});

	test.each(["", 4] as const)("leaves terminal-controlled accent %j as text even in truecolor", accent => {
		const { seam, images } = store({}, { centerBraille: true, placeholders: () => true });
		const custom = createTheme({
			...theme.json,
			colors: { ...theme.json.colors, accent },
			symbols: { spinnerFrames: ["⠁", "⠂"] },
		});
		const env = staticEnvironment(custom, { images: seam });
		createRoot(dispose => {
			try {
				const rows = paint(env, one(<spinner />), 1);
				expect(rows).toEqual([custom.fg("accent", "⠁")]);
				expect(images.takeSequences("main", rows)).toEqual({ uploads: "", commands: "" });
			} finally {
				dispose();
			}
		});
	});

	test("already centered, mixed and multi-cell cycles stay selectable text for every frame", () => {
		const { seam, images } = store({}, { centerBraille: true, placeholders: () => true });
		createRoot(dispose => {
			try {
				const spinner = one(<spinner />);
				for (const frames of [["⠁", "⢀"], ["⠂", "⠄"], ["⠁", "-"], ["⠁", "⠂⠂"], ["⠀"]]) {
					const custom = createTheme({ ...theme.json, symbols: { spinnerFrames: frames } });
					const env = staticEnvironment(custom, { images: seam });
					for (const [index, frame] of frames.entries()) {
						env.setNow(80 * index);
						const rows = paint(env, spinner, 10);
						expect(rows).toEqual([custom.fg("accent", frame)]);
						expect(images.takeSequences("main", rows)).toEqual({ uploads: "", commands: "" });
					}
				}
			} finally {
				dispose();
			}
		});
	});
});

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
