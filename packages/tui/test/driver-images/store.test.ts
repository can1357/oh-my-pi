import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { type Accessor, computed, createRoot, type Signal, signal } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { anchoredRows, RESERVED_ROW } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { itermImage } from "@oh-my-pi/pi-tui/driver/images/iterm";
import {
	kittyDelete,
	kittyDeleteAll,
	kittyTransmit,
	kittyTransmitFile,
	kittyVirtualPlace,
} from "@oh-my-pi/pi-tui/driver/images/kitty";
import {
	type ImageRequest,
	type ImageRows,
	type ImageSource,
	TerminalImages,
	type TerminalImagesOptions,
} from "@oh-my-pi/pi-tui/driver/images/store";

import { type BlobFiles, blobId, registerBlob, setBlobFiles } from "@oh-my-pi/pi-tui/native/blobs";
import { PNG_1PX, terminalCapabilities } from "../helpers/Utui1";

const capabilities = (overrides: Partial<TerminalCapabilities> = {}) =>
	terminalCapabilities({ images: "kitty", kittyKeyboard: true, cell: { w: 10, h: 10 }, ...overrides });

function image(key: string, data = PNG_1PX, size = 100): ImageSource {
	return { key, data, mime: "image/png", widthPx: size, heightPx: size };
}

interface Painted {
	readonly block: Accessor<ImageRows>;
	readonly dispose: () => void;
}

/** A painter-like computation drawing one image, cached until its reads change. */
function paint(images: TerminalImages, source: ImageSource, request: ImageRequest): Painted {
	return createRoot(dispose => ({ block: computed(() => images.rows(source, request)), dispose }));
}

interface Rig {
	readonly caps: Signal<TerminalCapabilities>;
	readonly placeholders: Signal<boolean>;
	readonly images: TerminalImages;
}

function rig(overrides: Partial<TerminalCapabilities> = {}, options: Partial<TerminalImagesOptions> = {}): Rig {
	const caps = signal(capabilities(overrides));
	const placeholders = signal(false);
	const images = new TerminalImages({ capabilities: caps, placeholders, ...options });
	return { caps, placeholders, images };
}

/** The sequences of a write drawing `rows` on `screen`, uploads first. */
function take(images: TerminalImages, screen: "main" | "alternate", rows: readonly string[]): string {
	const { uploads, commands } = images.takeSequences(screen, rows);
	return uploads + commands;
}

/** One frame: paint every block, settle (repainting while the budget moves), then take the sequences for its rows. */
function frame(images: TerminalImages, blocks: readonly Painted[]): { rows: ImageRows[]; sequences: string } {
	let rows = blocks.map(b => b.block());
	for (let i = 0; i < 4 && images.settle(); i++) rows = blocks.map(b => b.block());
	return {
		rows,
		sequences: take(
			images,
			"main",
			rows.flatMap(r => r.rows),
		),
	};
}

const ids = (sequences: string, action: string) =>
	[...sequences.matchAll(new RegExp(`\\x1b_Ga=${action}[^\\x1b]*?i=(\\d+)`, "g"))].map(m => Number(m[1]));

describe("TerminalImages: kitty", () => {
	it("transmits once by id and draws rows of per-row placements", () => {
		const { images } = rig();
		const block = paint(images, image("a"), { maxColumns: 4, maxRows: 2, fallback: "[a]" });
		const first = frame(images, [block]);
		const [id] = ids(first.sequences, "t");
		expect(first.sequences).toBe(kittyTransmit(PNG_1PX, id!));
		expect(first.rows[0]).toEqual({
			rows: [
				`\x1b_Ga=p,q=2,C=1,i=${id},p=1,x=0,y=0,w=100,h=50,c=2,r=1\x1b\\`,
				`\x1b_Ga=p,q=2,C=1,i=${id},p=2,x=0,y=50,w=100,h=50,c=2,r=1\x1b\\`,
			],
			columns: 2,
			state: "image",
		});
		// Later frames, and other painters of the same image, reuse the data.
		const twin = paint(images, image("a"), { maxColumns: 4, maxRows: 4, fallback: "[a]" });
		const second = frame(images, [block, twin]);
		expect(second.sequences).toBe("");
		expect(second.rows[1]!.rows).toHaveLength(4);
		expect(second.rows[1]!.rows[0]).toContain(`i=${id},p=4097,`);
	});

	it("draws Unicode placeholder rows and sends one virtual placement per cell box", () => {
		const { images, placeholders } = rig();
		placeholders.set(true);
		const block = paint(images, image("a"), { maxColumns: 3, maxRows: 2, fallback: "[a]" });
		const { rows, sequences } = frame(images, [block]);
		const [id] = ids(sequences, "t");
		expect(sequences).toBe(
			kittyTransmit(PNG_1PX, id!) + kittyVirtualPlace({ id: id!, placement: 1, columns: 2, rows: 2 }),
		);
		expect(rows[0]!.rows).toHaveLength(2);
		expect(rows[0]!.rows[0]).toContain("\u{10EEEE}");
		expect(frame(images, [block]).sequences).toBe("");
	});

	it("draws a cells-only request as placeholders, and without them shows the fallback and sends the terminal nothing", () => {
		const { images, placeholders } = rig();
		const request = { maxColumns: 3, maxRows: 2, fallback: "[a]", cells: true };
		const block = paint(images, image("a"), request);
		// Placements address the screen: nothing can share their rows, so the caller draws its own fallback.
		const direct = frame(images, [block]);
		expect(direct.rows[0]).toEqual({ rows: ["[a]"], columns: 3, state: "fallback" });
		expect(direct.sequences).toBe("");

		placeholders.set(true);
		const placed = frame(images, [block]);
		expect(placed.rows[0]!.state).toBe("image");
		expect(placed.rows[0]!.rows.every(row => row.includes("\u{10EEEE}"))).toBe(true);
		expect(ids(placed.sequences, "t")).toHaveLength(1);

		// An anchored sequence (iTerm2, SIXEL) is no cell of text either.
		const iterm = rig({ images: "iterm" });
		expect(frame(iterm.images, [paint(iterm.images, image("a"), request)]).rows[0]!.state).toBe("fallback");
	});

	it("switches placement style when placeholder support changes", () => {
		const { images, placeholders } = rig();
		const block = paint(images, image("a"), { maxColumns: 2, maxRows: 2, fallback: "[a]" });
		const direct = frame(images, [block]).rows[0]!.rows.join("");
		expect(direct).toContain("\x1b_Ga=p,q=2,C=1");
		placeholders.set(true);
		const placeholder = frame(images, [block]);
		expect(placeholder.rows[0]!.rows.join("")).toContain("\u{10EEEE}");
		expect(placeholder.sequences).toContain("U=1");
		expect(ids(placeholder.sequences, "t")).toEqual([]);
	});

	it("wraps transmits, placements and deletes for tmux", () => {
		const { images } = rig({ multiplexer: "tmux" });
		const block = paint(images, image("a"), { maxColumns: 1, maxRows: 1, fallback: "[a]" });
		const { rows, sequences } = frame(images, [block]);
		expect(sequences.startsWith("\x1bPtmux;\x1b\x1b_Ga=t,")).toBe(true);
		expect(rows[0]!.rows[0]!.startsWith("\x1bPtmux;\x1b\x1b_Ga=p,")).toBe(true);
		block.dispose();
		expect(images.purge().startsWith("\x1bPtmux;\x1b\x1b_Ga=d,d=I,")).toBe(true);
	});

	it.each(["success", "failure"])("reserves kitty rows during conversion, then handles %s", async outcome => {
		const inputs: string[] = [];
		const { images } = rig(
			{},
			{
				convertPng: async bytes => {
					inputs.push(Buffer.from(bytes).toString("base64"));
					if (outcome === "failure") throw new Error("bad image");
					return PNG_1PX;
				},
			},
		);
		const jpeg = { ...image("j", "/9j/AA=="), mime: "image/jpeg" };
		const block = paint(images, jpeg, { maxColumns: 4, maxRows: 2, fallback: "[j]" });
		expect(frame(images, [block])).toEqual({
			rows: [{ rows: [RESERVED_ROW, RESERVED_ROW], columns: 2, state: "pending" }],
			sequences: "",
		});
		await images.whenEncoded();
		expect(inputs).toEqual(["/9j/AA=="]);
		const {
			rows: [result],
			sequences,
		} = frame(images, [block]);
		if (outcome === "success") {
			expect(result!.state).toBe("image");
			expect(sequences).toBe(kittyTransmit(PNG_1PX, ids(sequences, "t")[0]!));
		} else {
			expect(result!.rows).toEqual(["[j]", RESERVED_ROW]);
			expect(result!.state).toBe("fallback");
			expect(sequences).toBe("");
		}
	});

	it("sends an image to a screen only with a write that draws it, once per screen", () => {
		const { images } = rig();
		const block = paint(images, image("a"), { maxColumns: 2, fallback: "[a]" });
		const { rows, sequences } = frame(images, [block]);
		const drawn = rows[0]!.rows;
		const transmit = kittyTransmit(PNG_1PX, ids(sequences, "t")[0]!);
		// A resize borrow showing only text sends nothing, though the image stays referenced.
		expect(take(images, "alternate", ["text"])).toBe("");
		// Drawn on the alternate screen: sent there once, the main screen keeps its copy.
		expect(take(images, "alternate", drawn)).toBe(transmit);
		expect(take(images, "alternate", drawn)).toBe("");
		expect(take(images, "main", drawn)).toBe("");
		// Every switch to the alternate screen empties its store.
		images.enteredAlternate();
		expect(take(images, "alternate", drawn)).toBe(transmit);
		expect(take(images, "main", drawn)).toBe("");
	});

	it("places only the placeholder grids the rows show, for the images they name", () => {
		const { images, placeholders } = rig();
		placeholders.set(true);
		const a = paint(images, image("a"), { maxColumns: 2, fallback: "[a]" });
		const b = paint(images, image("b"), { maxColumns: 2, fallback: "[b]" });
		const { rows, sequences } = frame(images, [a, b]);
		const [, idB] = ids(sequences, "t");
		const row = rows[1]!.rows[0]!;
		// A compositor may restate the colors in the other SGR forms, inside a border.
		const restyled = row
			.replace(/\x1b\[38;2;(\d+);(\d+);(\d+)m/, "\x1b[1;38:2::$1:$2:$3m")
			.replace(/\x1b\[58:2::(\d+):(\d+):(\d+)m/, "\x1b[58;2;$1;$2;$3m");
		expect(restyled).not.toBe(row);
		images.enteredAlternate();
		const sent = take(images, "alternate", [`│ ${restyled} │`, "plain"]);
		expect(ids(sent, "t")).toEqual([idB!]);
		expect(ids(sent, "p")).toEqual([idB!]);
	});

	it("keeps kitty rows reserved and transmits nothing until the terminal is ready", () => {
		const ready = signal(false);
		const { images } = rig({}, { kittyReady: ready });
		const block = paint(images, image("a"), { maxColumns: 2, fallback: "[a]" });
		const held = frame(images, [block]);
		expect(held.rows[0]!.state).toBe("pending");
		expect(held.sequences).toBe("");
		ready.set(true);
		const drawn = frame(images, [block]);
		expect(drawn.rows[0]!.state).toBe("image");
		expect(ids(drawn.sequences, "t")).toHaveLength(1);
	});
	it.each(["reset", "cleared"] as const)("re-transmits after %s and releases resources on purge", change => {
		const { images } = rig();
		const block = paint(images, image("a"), { maxColumns: 2, fallback: "[a]" });
		const [id] = ids(frame(images, [block]).sequences, "t");
		images[change]();
		const prefix = change === "cleared" ? kittyDeleteAll() : "";
		const { rows, sequences } = frame(images, [block]);
		expect(sequences).toBe(prefix + kittyDelete(id!) + kittyTransmit(PNG_1PX, id!));
		expect(take(images, "main", rows[0]!.rows)).toBe("");
		expect(images.purge()).toBe(kittyDelete(id!));
		expect(images.purge()).toBe("");
	});

	it("hands out distinct ids per key, and different id ranges per store", () => {
		const { images } = rig();
		const blocks = ["a", "b", "c"].map(key => paint(images, image(key), { maxColumns: 1, fallback: key }));
		const sent = ids(frame(images, blocks).sequences, "t");
		expect(new Set(sent).size).toBe(3);
		const other = rig().images;
		const otherSent = ids(frame(other, [paint(other, image("a"), { maxColumns: 1, fallback: "a" })]).sequences, "t");
		expect(otherSent[0]).not.toBe(sent[0]);
	});
});

describe("TerminalImages: budget", () => {
	it("a temporary UI sprite neither evicts a transcript image nor stays resident when hidden", () => {
		const { images } = rig({}, { budget: 1, placeholders: () => true, centerBraille: true });
		const photo = paint(images, image("photo"), { fallback: "photo" });
		const [photoId] = ids(frame(images, [photo]).sequences, "t");
		const sprite = createRoot(dispose => ({ glyph: images.braille!(["⠁", "⠂"], 0, "#abcdef")!, dispose }));
		expect(images.settle()).toBe(false);
		const sent = take(images, "main", [...photo.block().rows, sprite.glyph]);
		const [spriteId] = ids(sent, "t");
		expect(sent).not.toContain(kittyDelete(photoId!));
		sprite.dispose();
		expect(frame(images, [photo]).sequences).toBe(kittyDelete(spriteId!));
		photo.dispose();
		expect(frame(images, []).sequences).toBe("");
		expect(images.purge()).toBe(kittyDelete(photoId!));
	});

	it("demotes the oldest image and re-transmits it when its successor goes away", () => {
		const { images } = rig({}, { budget: 2 });
		const draw = (key: string) => paint(images, image(key), { maxRows: 3, fallback: `[${key}]` });
		const [a, b, c] = [draw("a"), draw("b"), draw("c")];
		const before = frame(images, [a, b]);
		const [idA] = ids(before.sequences, "t");
		expect(before.rows.map(r => r.state)).toEqual(["image", "image"]);

		const demoted = frame(images, [a, b, c]);
		const [idC] = ids(demoted.sequences, "t");
		expect(demoted.rows.map(r => r.state)).toEqual(["fallback", "image", "image"]);
		expect(demoted.rows[0]!.rows).toEqual(["[a]", RESERVED_ROW, RESERVED_ROW]);
		expect(demoted.sequences).toBe(kittyDelete(idA!) + kittyTransmit(PNG_1PX, idC!));
		expect(frame(images, [a, b, c]).sequences).toBe("");

		c.dispose();
		const restored = frame(images, [a, b]);
		expect(restored.rows.map(r => r.state)).toEqual(["image", "image"]);
		expect(ids(restored.sequences, "t")).toEqual([idA!]);
		expect(ids(restored.sequences, "d")).toEqual([idC!]);
	});

	it("keeps unreferenced (retired) images resident up to the budget, freeing the oldest first", () => {
		const { images } = rig({}, { budget: 2 });
		const painted = ["a", "b"].map(key => paint(images, image(key), { maxColumns: 1, fallback: key }));
		const [idA, idB] = ids(frame(images, painted).sequences, "t");
		for (const block of painted) block.dispose();
		expect(frame(images, []).sequences).toBe("");

		const c = paint(images, image("c"), { maxColumns: 1, fallback: "c" });
		const third = frame(images, [c]);
		expect(ids(third.sequences, "d")).toEqual([idA!]);
		expect(ids(third.sequences, "t")).toHaveLength(1);
		expect(images.purge()).toBe(kittyDelete(idB!) + kittyDelete(ids(third.sequences, "t")[0]!));
	});

	it("treats a budget of 0 as unlimited and applies budget changes on the next settle", () => {
		const { images } = rig({}, { budget: 0 });
		const blocks = ["a", "b", "c", "d"].map(key => paint(images, image(key), { maxColumns: 1, fallback: key }));
		expect(frame(images, blocks).rows.every(r => r.state === "image")).toBe(true);
		images.setBudget(1);
		expect(frame(images, blocks).rows.map(r => r.state)).toEqual(["fallback", "fallback", "fallback", "image"]);
	});

	it("demotes SIXEL images past the budget", () => {
		const { images } = rig({ images: "sixel" }, { budget: 1 });
		const a = paint(images, image("a"), { maxColumns: 4, maxRows: 2, fallback: "[a]" });
		const b = paint(images, image("b"), { maxColumns: 4, maxRows: 2, fallback: "[b]" });
		const { rows } = frame(images, [a, b]);
		expect(rows[0]!.state).toBe("fallback");
		expect(rows[0]!.rows).toEqual(["[a]", RESERVED_ROW]);
	});

	it("keeps iTerm2 images drawn past the budget, since they live in the text grid", () => {
		const { images } = rig({ images: "iterm" }, { budget: 2 });
		const blocks = ["a", "b", "c"].map(key =>
			paint(images, image(key), { maxColumns: 4, maxRows: 2, fallback: `[${key}]` }),
		);
		const { rows, sequences } = frame(images, blocks);
		expect(rows.map(r => r.state)).toEqual(["image", "image", "image"]);
		expect(rows[0]!.rows).toEqual(anchoredRows(itermImage(PNG_1PX, 2, 2), 2));
		expect(sequences).toBe("");
	});
});

describe("TerminalImages: fallback and SIXEL", () => {
	it("shows the label alone when the terminal draws no images", () => {
		const { images, caps } = rig({ images: null });
		const block = paint(images, image("a"), { maxColumns: 8, fallback: "[Image: a.png]" });
		expect(block.block()).toEqual({ rows: ["[Image:…"], columns: 8, state: "fallback" });
		caps.set(capabilities());
		expect(block.block().state).toBe("image");
	});

	it("fits a SIXEL image taller than the screen within the screen's rows, at its natural size once it fits", async () => {
		const requests: [number, number][] = [];
		const screenRows = signal(12);
		const { images } = rig(
			{ images: "sixel", cell: { w: 10, h: 20 } },
			{
				screenRows,
				encodeSixel: async (_bytes, w, h) => {
					requests.push([w, h]);
					return "\x1bPq#0~\x1b\\";
				},
			},
		);
		const block = paint(images, { ...image("s"), widthPx: 500, heightPx: 1000 }, { fallback: "[s]" });
		expect(block.block()).toMatchObject({ state: "pending", rows: Array(12).fill(RESERVED_ROW) });
		await images.whenEncoded();
		expect(block.block().rows.at(-1)).toBe("\x1b7\x1b[11A\x1bPq#0~\x1b\\\x1b8");
		screenRows.set(60);
		expect(block.block().rows).toHaveLength(50);
		expect(requests).toEqual([
			[120, 240],
			[500, 1000],
		]);
	});

	it("lays a SIXEL image out in the displayed cell shape, encoding the raster stretched to the protocol cell", async () => {
		// The terminal reports 10x20 cells but shows them 0.8 wide as tall (16x20): a square takes 10x8 cells,
		// its raster encoded 100x160 so the terminal's stretch shows it square.
		const requests: [number, number][] = [];
		const { images } = rig(
			{ images: "sixel", cell: { w: 10, h: 20 }, cellAspect: 0.8 },
			{
				encodeSixel: async (_bytes, w, h) => {
					requests.push([w, h]);
					return "\x1bPq#0~\x1b\\";
				},
			},
		);
		const block = paint(images, { ...image("s"), widthPx: 160, heightPx: 160 }, { fallback: "[s]" });
		expect(block.block()).toMatchObject({ state: "pending", columns: 10, rows: Array(8).fill(RESERVED_ROW) });
		await images.whenEncoded();
		expect(block.block()).toMatchObject({ state: "image", columns: 10 });
		expect(block.block().rows).toHaveLength(8);
		expect(requests).toEqual([[100, 160]]);
	});

	it("sends an iTerm2 image taller than the screen at the screen's height, at its natural size once it fits", () => {
		const screenRows = signal(12);
		const { images } = rig({ images: "iterm", cell: { w: 10, h: 20 } }, { screenRows });
		const block = paint(images, { ...image("i"), widthPx: 500, heightPx: 1000 }, { fallback: "[i]" });
		expect(block.block().rows).toEqual(anchoredRows(itermImage(PNG_1PX, 12, 12), 12));
		screenRows.set(60);
		expect(block.block().rows).toEqual(anchoredRows(itermImage(PNG_1PX, 50, 50), 50));
	});

	it("falls back in the image's rows when the encode fails", async () => {
		const { images } = rig({ images: "sixel" }, { encodeSixel: () => Promise.reject(new Error("bad image")) });
		const block = paint(images, image("s"), { maxColumns: 4, maxRows: 2, fallback: "[s]" });
		block.block();
		await images.whenEncoded();
		expect(block.block()).toEqual({ rows: ["[s]", RESERVED_ROW], columns: 3, state: "fallback" });
	});

	it("blends translucent pixels against the OSC 11 background and re-encodes when it changes", async () => {
		const png = await rasterizeSvg(
			new TextEncoder().encode(
				'<svg width="16" height="12"><rect width="16" height="12" fill="white" opacity="0.25"/></svg>',
			),
			16,
			12,
		);
		const { images, caps } = rig({ images: "sixel", cell: { w: 2, h: 6 }, background: { r: 0, g: 0, b: 0 } });
		const source = {
			key: "t",
			data: Buffer.from(png).toString("base64"),
			mime: "image/png",
			widthPx: 16,
			heightPx: 12,
		};
		const block = paint(images, source, { maxColumns: 8, maxRows: 2, fallback: "[t]" });
		const palette = (rows: ImageRows) =>
			rows.rows
				.join("")
				.match(/#0;2;(\d+);(\d+);(\d+)/)
				?.slice(1)
				.map(Number);

		block.block();
		await images.whenEncoded();
		expect(palette(block.block())).toEqual([25, 25, 25]);

		caps.set(capabilities({ images: "sixel", cell: { w: 2, h: 6 }, background: { r: 0x20, g: 0x20, b: 0x40 } }));
		expect(block.block().state).toBe("pending");
		caps.set(capabilities({ images: "sixel", cell: { w: 2, h: 6 }, background: { r: 255, g: 255, b: 255 } }));
		expect(block.block().state).toBe("pending");
		await images.whenEncoded();
		expect(palette(block.block())).toEqual([100, 100, 100]);
	});
});

it("fits against a 9x18 cell until the terminal reports one", () => {
	const { images, caps } = rig({ cell: null });
	const block = paint(images, image("a", PNG_1PX, 18), { fallback: "x" });
	expect(block.block()).toMatchObject({ columns: 2, state: "image" });
	caps.set(capabilities({ cell: { w: 6, h: 6 } }));
	expect(block.block()).toMatchObject({ columns: 3, state: "image" });
});

it("requires a reactive owner", () => {
	const { images } = rig();
	expect(() => images.rows(image("a"), { fallback: "x" })).toThrow(/reactive owner/);
});

describe("TerminalImages: kitty file transfer", () => {
	interface Seam {
		readonly files: BlobFiles;
		readonly calls: { id: string; mime: string; bytes: Uint8Array }[];
		readonly dir: string;
	}

	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	/** Blob files in a temp dir, named by id, recording every lookup. */
	function seam(): Seam {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-tui-kitty-files-")));
		dirs.push(dir);
		const calls: Seam["calls"] = [];
		return {
			dir,
			calls,
			files: {
				async file(id, bytes, mime) {
					calls.push({ id, mime, bytes });
					const file = path.join(dir, id);
					await Bun.write(file, bytes);
					return file;
				},
			},
		};
	}

	const PNG_BYTES = Buffer.from(PNG_1PX, "base64");

	/** Paint `source` frame after frame until it draws (conversion, file lookup); that frame's rows and sequences. */
	async function drawn(images: TerminalImages, source: ImageSource) {
		const block = paint(images, source, { maxColumns: 2, fallback: "[a]" });
		let drawing = frame(images, [block]);
		for (let i = 0; i < 4 && drawing.rows[0]!.state === "pending"; i++) {
			await images.whenEncoded();
			drawing = frame(images, [block]);
		}
		return { rows: drawing.rows[0]!, sequences: drawing.sequences };
	}

	it("keeps rows reserved until the file is known, then sends the path of the blob's file", async () => {
		const { files, calls, dir } = seam();
		const { images } = rig({}, { kittyFiles: signal(true), files });
		const blob = registerBlob(PNG_BYTES, "image/png");
		const block = paint(images, { ...image(blob), blob }, { maxColumns: 2, fallback: "[a]" });
		expect(frame(images, [block]).rows[0]!.state).toBe("pending");
		await images.whenEncoded();
		const { rows, sequences } = frame(images, [block]);
		expect(rows[0]!.state).toBe("image");
		expect(calls.map(call => [call.id, call.mime])).toEqual([[blob, "image/png"]]);
		expect(sequences).toBe(kittyTransmitFile(path.join(dir, blob), ids(sequences, "t")[0]!)!);
	});

	it("names an unregistered PNG by its content address", async () => {
		const { files, calls } = seam();
		const { images } = rig({}, { kittyFiles: signal(true), files });
		await drawn(images, image("a"));
		expect(calls.map(call => call.id)).toEqual([blobId(PNG_BYTES)]);
	});

	it("sends the data when the terminal does not read files, or no blob files exist", async () => {
		const off = seam();
		const disabled = rig({}, { kittyFiles: signal(false), files: off.files });
		const first = await drawn(disabled.images, image("a"));
		expect(first.rows.state).toBe("image");
		expect(first.sequences).toBe(kittyTransmit(PNG_1PX, ids(first.sequences, "t")[0]!));
		expect(off.calls).toEqual([]);

		setBlobFiles(null);
		const absent = rig({}, { kittyFiles: signal(true) });
		const second = await drawn(absent.images, image("a"));
		expect(second.sequences).toBe(kittyTransmit(PNG_1PX, ids(second.sequences, "t")[0]!));
	});

	it.each([
		["is gone", (file: string) => fs.rmSync(file)],
		["changed size", (file: string) => fs.writeFileSync(file, Buffer.concat([PNG_BYTES, Buffer.from([0])]))],
	])("sends the data for an upload whose file %s", async (_name, change) => {
		const { files, dir } = seam();
		const { images } = rig({}, { kittyFiles: signal(true), files });
		const { rows, sequences } = await drawn(images, image("a"));
		const id = ids(sequences, "t")[0]!;
		const file = path.join(dir, blobId(PNG_BYTES));
		expect(sequences).toBe(kittyTransmitFile(file, id)!);
		change(file);
		images.enteredAlternate();
		expect(take(images, "alternate", rows.rows)).toBe(kittyTransmit(PNG_1PX, id));
	});

	it("persists a converted image's PNG once and sends it by path on every upload", async () => {
		const { files, calls, dir } = seam();
		const { images } = rig({}, { kittyFiles: signal(true), files, convertPng: async () => PNG_1PX });
		const jpeg = { ...image("j", "/9j/AA=="), mime: "image/jpeg" };
		const { rows, sequences } = await drawn(images, jpeg);
		const transmit = kittyTransmitFile(path.join(dir, blobId(PNG_BYTES)), ids(sequences, "t")[0]!)!;
		expect(sequences).toBe(transmit);
		images.enteredAlternate();
		expect(take(images, "alternate", rows.rows)).toBe(transmit);
		expect(calls.map(call => [call.id, call.mime, Buffer.from(call.bytes).equals(PNG_BYTES)])).toEqual([
			[blobId(PNG_BYTES), "image/png", true],
		]);
	});
});
