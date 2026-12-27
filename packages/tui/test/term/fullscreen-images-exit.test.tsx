/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { decodeSixelToPng, rasterizeSvg } from "@oh-my-pi/pi-natives";
import { signal } from "@oh-my-pi/pi-tui";
import { emergencyTerminalRestore } from "@oh-my-pi/pi-tui/driver/session";
import { registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { KittyTerminal } from "kitty-vt-wasm";
import { memoryHost } from "../helpers/ttui1";

const palette = "#1;2;100;0;0#2;2;0;0;100";
/** One fully opaque red/blue stripe per six-pixel band. */
function stripes(colors: number[]): string {
	return `\x1bP9;1;0q"1;1;72;${6 * colors.length}${palette}${colors.map(n => `#${n}!72~$-`).join("")}\x1b\\`;
}
const png = (sequence: string): Uint8Array => decodeSixelToPng(Buffer.from(sequence));
const blue = Array<number>(6).fill(2);
const pixels = png(stripes([...Array<number>(6).fill(1), ...blue]));
const shell = "old shell output\r\npartial> ";

async function session(
	protocol: "kitty" | "sixel" | "iterm",
	exitTranscript = true,
	placeholders = false,
	screen: "inline" | "fullscreen" = "fullscreen",
) {
	const vt = KittyTerminal.createSync({ columns: 16, rows: 6, scrollback: 100 });
	if (screen === "fullscreen") vt.write(shell);
	const tail = signal<readonly string[]>([]);
	const sheet = signal(false);
	const repeat = signal(false);
	const blob = registerBlob(pixels, "image/png");
	const {
		term: terminal,
		host,
		...hosted
	} = await memoryHost(
		() => ({
			main: [
				<image w={72} h={72} alt="stripes" blob={blob} />,
				() => (repeat() ? <image w={72} h={72} alt="stripes again" blob={blob} /> : undefined),
				<rows lines={tail} />,
			],
			dock: <rows lines={["> draft"]} />,
			layer: () => (sheet() ? <overlay anchor="top" size={placeholders ? "sm" : "md"} head="sheet" /> : undefined),
		}),
		{
			terminal: {
				columns: vt.columns,
				rows: vt.rows,
				env: { PI_FORCE_IMAGE_PROTOCOL: protocol, PI_KITTY_PLACEHOLDERS: placeholders ? "1" : "0" },
				onWrite: data => vt.write(data),
				cursor: () => vt.cursor,
			},
			host: {
				screen: () => screen,
				exitTranscript: () => exitTranscript,
				separator: () => 0,
				frameInterval: 0,
			},
		},
	);
	/** Applies `change`, renders a frame and returns the bytes it wrote. */
	const next = async (change: () => void = () => {}) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = host.onFrame(() => {
			off();
			resolve();
		});
		const before = terminal.output.length;
		change();
		host.requestFrame();
		await promise;
		return terminal.output.slice(before).join("");
	};
	/** The bytes `host.stop()` writes. */
	const stop = async () => {
		const before = terminal.output.length;
		await host.stop();
		return terminal.output.slice(before).join("");
	};
	return {
		host,
		terminal,
		vt,
		next,
		stop,
		tail,
		sheet,
		repeat,
		resize(columns: number, rows: number) {
			vt.resize(columns, rows);
			terminal.resize(columns, rows);
		},
		async [Symbol.asyncDispose]() {
			try {
				await hosted[Symbol.asyncDispose]();
			} finally {
				releaseBlob(blob);
				vt.dispose();
			}
		},
	};
}

const ALT_ENTER = "\x1b[?1049h";
const ALT_LEAVE = "\x1b[?1049l";
const UPLOAD = "\x1b_Ga=t,";
const PLACE = "\x1b_Ga=p,";

function expectUploadAfterSwitch(bytes: string, change: string): void {
	const switched = bytes.indexOf(change);
	const upload = bytes.indexOf(UPLOAD);
	expect(switched).toBeGreaterThanOrEqual(0);
	expect(upload).toBeGreaterThan(switched);
	expect(bytes.indexOf(PLACE)).toBeGreaterThan(upload);
}

/** Rows of one-row placements `cols` cells wide. */
const bands = (cols: number, rows: number[]): number[][] => rows.map(row => [row, cols, 1]);

describe("inline transcript images under an overlay", () => {
	it.each(["iterm", "sixel"] as const)("hides the %s raster and restores the same pixels", async protocol => {
		await using s = await session(protocol, true, false, "inline");
		await s.host.driver.images.whenEncoded();
		await s.next();
		const raster = protocol === "sixel" ? /\x1bP[\d;]*q[\s\S]*?\x1b\\/ : /\x1b\]1337;File=[^\x07]+\x07/;
		const before = raster.exec(s.terminal.output.join(""))?.[0];
		if (!before) throw new Error("Missing transcript image before opening the sheet");
		// The sheet covers the first two rows. The image draws upward from the fourth row.
		const covered = await s.next(() => s.sheet.set(true));
		expect(s.vt.line(0)).toContain("sheet");
		expect(covered).not.toMatch(raster);
		expect(await s.next(() => s.sheet.set(false))).toContain(before);
		expect(s.vt.line(0)).not.toContain("sheet");
		expect(s.vt.line(4)).toContain("> draft");
	});

	it("removes only covered Kitty bands and restores them without another upload", async () => {
		await using s = await session("kitty", true, false, "inline");
		const visible = () => [...new Set(s.vt.graphicsPlacements().map(p => p.row))].sort();
		expect(visible()).toEqual([0, 1, 2, 3]);
		await s.next(() => s.sheet.set(true));
		expect(s.vt.line(0)).toContain("sheet");
		expect(visible()).toEqual([2, 3]);
		expect(await s.next(() => s.sheet.set(false))).not.toContain(UPLOAD);
		expect(visible()).toEqual([0, 1, 2, 3]);
	});
});

it("shows every copy of a Kitty image on the inline screen, and none where one was moved or removed", async () => {
	using vt = KittyTerminal.createSync({ columns: 110, rows: 60, scrollback: 100 });
	const svg = '<svg width="600" height="216"><rect width="600" height="216" fill="red"/></svg>';
	const blob = registerBlob(await rasterizeSvg(new TextEncoder().encode(svg), 600, 216), "image/png");
	try {
		const parts = signal(["first", "PICTURE"]);
		await using s = await memoryHost(
			() => ({
				main: () =>
					parts().map(part =>
						part === "PICTURE" ? <image w={600} h={216} blob={blob} /> : <rows lines={[part]} />,
					),
				dock: <rows lines={["> draft"]} />,
			}),
			{
				terminal: {
					columns: vt.columns,
					rows: vt.rows,
					env: { PI_FORCE_IMAGE_PROTOCOL: "kitty", PI_KITTY_PLACEHOLDERS: "0" },
					onWrite: data => vt.write(data),
					cursor: () => vt.cursor,
				},
				host: { screen: () => "inline", separator: () => 0, frameInterval: 0 },
			},
		);
		const show = async (next: string[]): Promise<number[]> => {
			const { promise, resolve } = Promise.withResolvers<void>();
			const off = s.host.onFrame(() => {
				off();
				resolve();
			});
			parts.set(next);
			s.host.requestFrame();
			await promise;
			// Kitty replaces the previous placement with the same (image ID, placement ID).
			const visible = new Map(vt.graphicsPlacements().map(p => [`${p.imageId}:${p.placementId}`, p.row]));
			return [...visible.values()].sort((a, b) => a - b);
		};
		const picture = (top: number): number[] => Array.from({ length: 12 }, (_, row) => top + row);
		expect(await show(["first", "PICTURE", "second", "PICTURE"])).toEqual([...picture(1), ...picture(14)]);
		expect(await show(["first", "more", "PICTURE", "second", "PICTURE"])).toEqual([...picture(2), ...picture(15)]);
		expect(await show(["first", "more", "PICTURE", "second"])).toEqual(picture(2));
		expect(await show(["first"])).toEqual([]);
	} finally {
		releaseBlob(blob);
	}
});

describe("fullscreen image frames on a real terminal grid", () => {
	it("uploads Kitty images into the destination buffer and retires only hidden bands when scrolling, resizing or opening a sheet", async () => {
		await using s = await session("kitty");
		const placed = (): number[][] => {
			// The wasm host records every parsed placement command. On a terminal the last placement
			// of an (image ID, placement ID) pair replaces the previous one, rather than duplicating it.
			const visible = new Map<string, number[]>();
			for (const p of s.vt.graphicsPlacements())
				visible.set(`${p.imageId}:${p.placementId}`, [p.row, p.numCols, p.numRows]);
			return [...visible.values()].sort((a, b) => a[0]! - b[0]!);
		};
		expectUploadAfterSwitch(s.terminal.output.join(""), ALT_ENTER);
		expect(placed()).toEqual(bands(8, [0, 1, 2, 3]));
		await s.next(() => s.sheet.set(true));
		expect(s.vt.line(0)).toContain("sheet");
		expect(placed()).toEqual(bands(8, [2, 3]));
		expect(await s.next(() => s.sheet.set(false))).not.toContain(UPLOAD);
		expect(placed()).toHaveLength(4);
		await s.next(() => s.repeat.set(true));
		// The final band of the first copy and the whole second copy share the same blob.
		expect(placed()).toEqual(bands(8, [0, 1, 2, 3, 4]));
		await s.next(() => s.repeat.set(false));
		const scrolled = await s.next(() => s.tail.set(["one", "two", "three"]));
		expect(scrolled).toContain(",y=36,");
		expect(scrolled).not.toContain(UPLOAD);
		expect(placed()).toEqual(bands(8, [0, 1]));
		await s.next(() => s.tail.set(["a", "b", "c", "d", "e"]));
		expect(placed()).toEqual([]);
		await s.next(() => s.tail.set([]));
		await s.next(() => s.resize(5, 6));
		expect(placed()).toEqual(bands(4, [0, 1]));
		expectUploadAfterSwitch(await s.stop(), ALT_LEAVE);
		expect(s.vt.isMainScreen).toBe(true);
	});

	it("keeps Kitty placeholder image and placement IDs on either side of a sheet", async () => {
		await using s = await session("kitty", true, true);
		await s.next(() => s.resize(10, 6));
		const right = s.vt.cell(7, 0);
		const left = s.vt.cell(0, 0);
		expect(right?.ch).toBe("\u{10EEEE}");
		expect(right?.fg).not.toBeNull();
		expect(right?.decorationFg).not.toBeNull();
		await s.next(() => s.sheet.set(true));
		expect(s.vt.cell(3, 0)?.ch).not.toBe(right?.ch);
		expect(s.vt.cell(7, 0)).toEqual(right);
		expect(s.vt.cell(0, 0)).toEqual(left);
	});

	it("draws just the visible SIXEL source pixels above the dock and restores the full raster after uncovering it", async () => {
		await using s = await session("sixel");
		const raster = (bytes: string) => /\x1bP[\d;]*q[\s\S]*?\x1b\\/.exec(bytes)?.[0];
		await s.host.driver.images.whenEncoded();
		await s.next();
		const cut = await s.next(() => s.tail.set(["one", "two", "three"]));
		expect(png(raster(cut)!)).toEqual(png(stripes(blue)));
		expect(s.vt.line(5)).toContain("> draft");
		// A non-six-pixel-aligned cell requires combining two source bands without moving the color boundary.
		const offset = await s.next(() => {
			s.terminal.feed("\x1b[6;17;9t");
			s.tail.set(["end"]);
		});
		const expected = `\x1bP9;1;0q"1;1;72;54${palette}${"#1!72~$-".repeat(3)}#1!72@$#2!72}$-${"#2!72~$-".repeat(5)}\x1b\\`;
		expect(png(raster(offset)!)).toEqual(png(expected));
		// A shorter viewport at the document head clips the last band. The original last-row drawing is outside
		// the window altogether; the top 66 pixels must still be drawn, ending before the dock.
		const top = await s.next(() => {
			s.resize(16, 5);
			s.host.scroll("start");
		});
		expect(png(raster(top)!)).toEqual(png(stripes([...Array<number>(6).fill(1), ...Array<number>(5).fill(2)])));
		await s.next(() => {
			s.resize(16, 6);
			s.tail.set([]);
		});
		expect(raster(await s.next(() => s.sheet.set(true)))).toBeUndefined();
		expect(s.vt.line(0)).toContain("sheet");
		expect(png(raster(await s.next(() => s.sheet.set(false)))!)).toEqual(pixels);
	});

	it("withholds an indivisible iTerm File while clipped or covered and emits it again when its cells are free", async () => {
		await using s = await session("iterm");
		const file = "\x1b]1337;File=inline=1;width=8;height=4:";
		expect(s.terminal.output.join("")).toContain(file);
		expect(await s.next(() => s.tail.set(["one", "two", "three"]))).not.toContain(file);
		expect(s.vt.line(2)).toContain("one");
		expect(await s.next(() => s.tail.set([]))).toContain(file);
		expect(await s.next(() => s.sheet.set(true))).not.toContain(file);
		expect(s.vt.line(0)).toContain("sheet");
		expect(await s.next(() => s.sheet.set(false))).toContain(file);
		const exit = await s.stop();
		expect(exit.indexOf(file)).toBeGreaterThan(exit.indexOf(ALT_LEAVE));
		expect(s.vt.dump({ history: true })).toContain("partial>");
	});
});

describe("fullscreen handoff on a real terminal grid", () => {
	it("suspends onto the original shell cursor, then reuploads in the fresh alternate buffer and can quit without dumping", async () => {
		await using s = await session("kitty", false);
		s.host.setMouse("drag");
		const mark = s.terminal.output.length;
		await s.host.suspend(async () => {
			expect(s.vt.isMainScreen).toBe(true);
			expect(s.vt.cursor).toMatchObject({ x: 9, y: 1, visible: true });
			expect(s.vt.mode(1002)).toBe(0);
		});
		expect(s.vt.isMainScreen).toBe(false);
		expectUploadAfterSwitch(s.terminal.output.slice(mark).join(""), ALT_ENTER);
		expect(s.vt.mode(1002)).toBe(1);
		await s.host.stop();
		s.vt.write("continued");
		expect(s.vt.line(1).trimEnd()).toBe("partial> continu");
		expect(s.vt.dump({ history: true })).not.toContain("draft");
	});

	it("restores the shell, autowrap, cursor, mouse and paste synchronously on a crash without dumping transcript rows", async () => {
		await using s = await session("kitty");
		s.host.setMouse("drag");
		expect([s.vt.isMainScreen, s.vt.mode(1002)]).toEqual([false, 1]);
		emergencyTerminalRestore();
		expect(s.vt.isMainScreen).toBe(true);
		expect(s.vt.cursor).toMatchObject({ x: 9, y: 1, visible: true });
		expect([s.vt.mode(7), s.vt.mode(1002), s.vt.mode(2004)]).toEqual([1, 0, 0]);
		expect(s.vt.dump({ history: true })).not.toContain("draft");
		expect(s.vt.line(0).trimEnd()).toBe("old shell output");
	});
});
