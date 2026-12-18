/**
 * Inline images for the terminal renderer.
 *
 * One {@link TerminalImages} per terminal. Painters call {@link TerminalImages.rows}
 * to get the rows of an image at a size: rows carrying placements
 * (kitty), placeholder cells (kitty `U=1`), an anchored SIXEL/iTerm2
 * sequence, reserved rows while a SIXEL encode runs, or text fallback rows.
 * The writer emits {@link TerminalImages.takeSequences} (transmits, virtual
 * placements, deletes) before the frame's rows.
 *
 * Frame protocol, per frame:
 * 1. paint (painters call `rows`; each call references the image until the
 *    painting computation reruns or is disposed);
 * 2. `settle()`; when it returns true the budget demoted or restored images:
 *    paint again (only the affected blocks recompute) and settle again;
 * 3. write `takeSequences(screen, rows)`, then the rows.
 *
 * Kitty specifics: kitty draws PNG only, so other formats are converted
 * off the JavaScript thread first (their rows stay reserved meanwhile).
 * When the terminal reads our files (`kittyFiles`) and blob files are
 * installed (`setBlobFiles`), each PNG is sent as the path of a file holding
 * it (`t=f`, a few hundred bytes instead of the data); its rows stay reserved
 * until that file is found or written. An upload whose file went missing or
 * changed size, or whose path does not fit one command, sends the data.
 * kitty and Ghostty keep one image store per screen and start the
 * alternate screen's empty on every switch, so transmits are tracked per
 * screen and sent only with a write whose rows draw the image (a resize
 * borrow showing none of them sends none); an erase of the main screen
 * frees every image without a placement, so a display reset transmits each
 * again with the first rows that draw it.
 *
 * Budget: at most `budget` images are drawn at once, the most recently
 * added ones; older referenced images show their text fallback in the rows
 * the image took, so nothing below moves. Kitty keeps transmitted data
 * (so scrollback copies stay visible) for at most `budget` images; the
 * oldest images no longer drawn are freed first. iTerm2 images are not
 * budgeted: they are text cells that stay drawn with the scrollback.
 */
import * as fs from "node:fs";
import { encodeSixelAsync } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import type { TerminalCapabilities } from "../contract";
import type { ImageSequences, Screen } from "../output/writer";
import { type BlobFiles, blobFiles, blobId, getBlob } from "../../native/blobs";
import { type Accessor, batch, getOwner, onCleanup, type Signal, signal } from "../../reactive";
import { truncate, visibleWidth } from "../../text/width";
import { anchoredRows, RESERVED_ROW, reservedRows } from "./anchor";
import { brailleCycle, brailleSheet } from "./braille";
import { DEFAULT_CELL, fitImage, type ImageBounds, type ImageBox, layoutCell } from "./fit";
import { itermImage } from "./iterm";
import {
	KITTY_MAX_ID,
	kittyDelete,
	kittyDeleteAll,
	kittyPlacementRows,
	kittyPlaceholderRows,
	kittyPlaceholdersFit,
	kittyReferences,
	kittyTransmit,
	kittyTransmitFile,
	kittyVirtualPlace,
} from "./kitty";
import { type SixelEncoder, sixelBackground } from "./sixel";

/** Images drawn at once unless configured otherwise. */
export const DEFAULT_IMAGE_BUDGET = 8;

/** An image file to draw. */
export interface ImageSource {
	/** Identity of the picture: equal keys share one terminal image (kitty transmits it once). */
	readonly key: string;
	/** The file, base64. */
	readonly data: string;
	/** The blob id (`registerBlob`) of `data`'s bytes, when registered: they are read from the registry, not decoded. */
	readonly blob?: string;
	/** `image/png`, `image/jpeg`, `image/gif`, `image/webp`. Kitty draws PNG only. */
	readonly mime: string;
	/** Intrinsic size. */
	readonly widthPx: number;
	readonly heightPx: number;
}

/** How to draw an image: cell caps plus the text shown when it cannot be drawn. */
export interface ImageRequest extends ImageBounds {
	/** Fallback label (already styled), cut to `maxColumns`. */
	readonly fallback: string;
	/**
	 * Draw only as cells of text (kitty Unicode placeholders), which other text may share a row
	 * with (a thumbnail inside a border). A terminal that draws images any other way gets the
	 * one-row fallback, and the image is neither held nor transmitted.
	 */
	readonly cells?: boolean;
}

/** What the rows show. */
export type ImageRowsState = "image" | "pending" | "fallback";

/** The rows of an image. */
export interface ImageRows {
	readonly rows: readonly string[];
	/** Cells the content spans horizontally (rows themselves may measure 0: placements are zero-width). */
	readonly columns: number;
	readonly state: ImageRowsState;
}

/** Configuration of a {@link TerminalImages}. */
export interface TerminalImagesOptions {
	/** The terminal's capabilities (protocol, cell size, background, multiplexer); read reactively. */
	readonly capabilities: Accessor<TerminalCapabilities>;
	/** Kitty Unicode placeholders usable (see `kittyPlaceholdersSupported`); read reactively. Default off. */
	readonly placeholders?: Accessor<boolean>;
	/** The terminal draws Braille on a fixed four-row grid rather than with a font. */
	readonly centerBraille?: boolean;
	/** Images drawn at once; 0 or less: unlimited. Default {@link DEFAULT_IMAGE_BUDGET}. */
	readonly budget?: number;
	/** SIXEL encoder. Default: `@oh-my-pi/pi-natives` off-thread encoder. */
	readonly encodeSixel?: SixelEncoder;
	/** Converts image bytes to PNG (base64) for kitty. Default: `Bun.Image`. */
	readonly convertPng?: PngConverter;
	/**
	 * Kitty may draw now; while false, kitty images keep their rows reserved
	 * (Ghostty drops graphics commands sent right after it starts). Read reactively. Default: always.
	 */
	readonly kittyReady?: Accessor<boolean>;
	/** The terminal reads kitty images from our files (`t=f`, see `kittyFilesProbeable`); read reactively. Default off. */
	readonly kittyFiles?: Accessor<boolean>;
	/** Where image files come from. Default: the installed ones (`setBlobFiles`). */
	readonly files?: BlobFiles;
	/**
	 * Rows of the screen, read reactively. SIXEL and iTerm2 images are fitted within them: they are
	 * drawn from their first row, which must still be on screen (see `anchor.ts`). Default: unbounded.
	 */
	readonly screenRows?: Accessor<number>;
}

/** Converts image bytes (any format the runtime decodes) to base64 PNG. */
export type PngConverter = (bytes: Uint8Array) => Promise<string>;

const bunPng: PngConverter = bytes => new Bun.Image(bytes).png().toBase64();

/** A SIXEL encode: undefined while running, null when it failed. */
type SixelResult = Signal<string | null | undefined>;

/** A file holding an image's PNG, and that PNG's size in bytes. */
interface KittyFile {
	readonly path: string;
	readonly size: number;
}

/** Largest file Ghostty loads. */
const KITTY_FILE_MAX_BYTES = 400 * 1024 * 1024;

interface Entry {
	readonly key: string;
	readonly id: number;
	/** Addition order: larger is newer. */
	readonly seq: number;
	source: ImageSource;
	/** Painting computations currently showing this image. */
	refs: number;
	/** Within the budget (drawn) or demoted to its fallback. */
	readonly live: Signal<boolean>;
	/** Kitty: the screens whose image store holds the data. */
	readonly held: Set<Screen>;
	/** Kitty placement-id slots by cell box (`CxR`); a slot owns a range of placement ids. */
	readonly slots: Map<string, number>;
	/** One placeholder per animation frame. UI sprites stay outside the transcript budget and retire with their painter. */
	sprite?: readonly string[];
	/** Kitty: virtual placements each screen's store holds, by slot. */
	readonly virtual: Record<Screen, Set<number>>;
	/** Kitty: the PNG conversion of a non-PNG source (undefined while running, null when it failed). */
	png: Signal<string | null | undefined> | undefined;
	/** Kitty: the file holding the PNG (undefined while it is found or written, null when there is none). */
	file: Signal<KittyFile | null | undefined> | undefined;
	/** SIXEL encodes by `WxH@background`, oldest first. */
	readonly sixel: Map<string, SixelResult>;
}

/** Placement ids one slot spans (one per image row in direct mode). */
const SLOT_SPAN = 4096;
/** SIXEL encodes kept per image (sizes × backgrounds). */
const MAX_SIXEL_ENCODES = 4;
/** Ids handed out by one store before wrapping (keeps ids clear of the 24-bit limit). */
const ID_RANGE = 0x10_0000;

/** Inline images of one terminal: rows for painters, transmit/delete sequences for the writer, the budget. */
export class TerminalImages {
	/** Optional one-cell animation renderer. Undefined results keep the original text glyph. */
	readonly braille?: (frames: readonly string[], index: number, color: string) => string | undefined;
	readonly #capabilities: Accessor<TerminalCapabilities>;
	readonly #placeholders: Accessor<boolean>;
	readonly #encodeSixel: SixelEncoder;
	#budget: number;
	readonly #entries = new Map<string, Entry>();
	#seq = 0;
	readonly #idBase: number;
	#idNext = 0;
	/** Reference counts changed since the last settle. */
	#dirty = false;
	/** Deletes decided by settle/reset, per screen, written with that screen's next sequences. */
	#queued: Record<Screen, string> = { main: "", alternate: "" };
	readonly #convertPng: PngConverter;
	readonly #kittyReady: Accessor<boolean>;
	readonly #kittyFiles: Accessor<boolean>;
	readonly #files: BlobFiles | undefined;
	readonly #screenRows: Accessor<number>;
	readonly #encoding = new Set<Promise<unknown>>();
	/** `#encoding`'s size, reactive (see {@link pending}). */
	readonly #encodingCount = signal(0);

	constructor(options: TerminalImagesOptions) {
		this.#capabilities = options.capabilities;
		this.#placeholders = options.placeholders ?? (() => false);
		if (options.centerBraille) this.braille = this.#braille.bind(this);
		this.#encodeSixel = options.encodeSixel ?? encodeSixelAsync;
		this.#convertPng = options.convertPng ?? bunPng;
		this.#kittyReady = options.kittyReady ?? (() => true);
		this.#kittyFiles = options.kittyFiles ?? (() => false);
		this.#files = options.files;
		this.#screenRows = options.screenRows ?? (() => Number.POSITIVE_INFINITY);
		this.#budget = options.budget ?? DEFAULT_IMAGE_BUDGET;
		// A random base keeps two programs sharing one terminal (tmux panes) off each other's ids.
		this.#idBase = 1 + Math.floor(Math.random() * (KITTY_MAX_ID - ID_RANGE));
	}

	/** Images drawn at once (0 or less: unlimited). */
	get budget(): number {
		return this.#budget;
	}

	/** Change the budget; takes effect at the next settle. */
	setBudget(budget: number): void {
		if (budget === this.#budget) return;
		this.#budget = budget;
		this.#dirty = true;
	}

	/** One sheet per cycle, cell size and tint. Repaints only retain it and select a row. */
	#braille(frames: readonly string[], index: number, color: string): string | undefined {
		if (!kittyPlaceholdersFit(1, frames.length)) return undefined;
		const cycle = brailleCycle(frames);
		if (!cycle) return undefined;
		const caps = this.#capabilities();
		const cell = caps.cell;
		if (caps.images !== "kitty" || !cell || caps.multiplexer || !this.#placeholders() || !this.#kittyReady())
			return undefined;
		// Bound the RGBA allocation to 1 MiB, even for untrusted cell reports and theme frames.
		const { w, h } = cell;
		if (w < 4 || h < 8 || w * h * frames.length > 256 * 1024) return undefined;
		const key = `braille:${w}x${h}:${color}:${cycle.glyphs}`;
		const cached = this.#entries.get(key);
		if (cached?.sprite) {
			this.#retain(cached);
			return cached.sprite[index];
		}
		const entry = this.#acquire(brailleSheet(key, cell, cycle, color));
		const box = { columns: 1, rows: frames.length };
		const placement = this.#slot(entry, box) + 1;
		entry.sprite = kittyPlaceholderRows({ id: entry.id, placement, ...box });
		return entry.sprite[index];
	}

	/**
	 * The rows `source` takes under `request`, for the current terminal.
	 * Must run inside a reactive owner (a painter): the image stays
	 * referenced until that computation reruns or is disposed, and the rows
	 * depend on the capabilities, the budget and pending SIXEL encodes.
	 */
	rows(source: ImageSource, request: ImageRequest): ImageRows {
		if (!getOwner()) throw new Error("pi-tui: TerminalImages.rows must run inside a painter (a reactive owner)");
		const caps = this.#capabilities();
		const label =
			request.maxColumns === undefined ? request.fallback : truncate(request.fallback, request.maxColumns);
		const protocol = caps.images;
		if (protocol === null) return { rows: [label], columns: visibleWidth(label), state: "fallback" };
		const raster = caps.cell ?? DEFAULT_CELL;
		const cell = layoutCell(raster, caps.cellAspect);
		let box = fitImage(source.widthPx, source.heightPx, request, cell, raster);
		if (protocol === "sixel" || protocol === "iterm") {
			// Taller than the screen, its first row would be above the top when its last row draws it.
			const screenRows = this.#screenRows();
			if (box.rows > screenRows) {
				box = fitImage(source.widthPx, source.heightPx, { ...request, maxRows: screenRows }, cell, raster);
			}
		}
		const placeholders = protocol === "kitty" && this.#placeholders() && kittyPlaceholdersFit(box.columns, box.rows);
		// Placements and SIXEL/iTerm2 sequences address the screen: nothing else can share their rows.
		if (request.cells && !placeholders) return { rows: [label], columns: visibleWidth(label), state: "fallback" };
		const entry = this.#acquire(source);
		const fallback = (): ImageRows => ({
			rows: [label, ...Array.from({ length: box.rows - 1 }, () => RESERVED_ROW)],
			columns: visibleWidth(label),
			state: "fallback",
		});
		if (!entry.live()) return fallback();
		switch (protocol) {
			case "kitty": {
				const data = this.#kittyData(entry);
				if (data === null) return fallback();
				if (data === undefined || this.#kittyFile(entry, data) === undefined || !this.#kittyReady()) {
					return { rows: reservedRows(box.rows), columns: box.columns, state: "pending" };
				}
				const slot = this.#slot(entry, box);
				if (placeholders) {
					const rows = kittyPlaceholderRows({
						id: entry.id,
						placement: slot + 1,
						columns: box.columns,
						rows: box.rows,
					});
					return { rows, columns: box.columns, state: "image" };
				}
				const rows = kittyPlacementRows(
					{ id: entry.id, widthPx: source.widthPx, heightPx: source.heightPx },
					box.columns,
					Math.min(box.rows, SLOT_SPAN - 1),
					slot * SLOT_SPAN + 1,
					caps.multiplexer,
				);
				return { rows, columns: box.columns, state: "image" };
			}
			case "iterm":
				return {
					rows: anchoredRows(itermImage(source.data, box.columns, box.rows, caps.multiplexer), box.rows),
					columns: box.columns,
					state: "image",
				};
			case "sixel": {
				const sequence = this.#sixel(entry, box, sixelBackground(caps))();
				if (sequence === undefined) return { rows: reservedRows(box.rows), columns: box.columns, state: "pending" };
				if (sequence === null) return fallback();
				return { rows: anchoredRows(sequence, box.rows), columns: box.columns, state: "image" };
			}
		}
	}

	/**
	 * Apply the budget to the images referenced now: the newest `budget`
	 * are drawn, older ones fall back. Demoted kitty images are freed.
	 * Returns true when an image changed state: paint again before writing.
	 */
	settle(): boolean {
		if (!this.#dirty) return false;
		this.#dirty = false;
		const referenced = [...this.#entries.values()]
			.filter(entry => entry.refs > 0 && !entry.sprite)
			.sort((a, b) => b.seq - a.seq);
		// iTerm2 images are part of the text grid and leave with the scrollback: nothing to free, so never demote them.
		const budget = this.#capabilities().images === "iterm" ? 0 : this.#budget;
		let changed = false;
		batch(() => {
			for (let index = 0; index < referenced.length; index++) {
				const entry = referenced[index]!;
				const live = budget <= 0 || index < budget;
				if (entry.live.peek() === live) continue;
				entry.live.set(live);
				changed = true;
			}
		});
		const multiplexer = this.#capabilities().multiplexer;
		for (const entry of referenced) {
			if (!entry.live.peek() && entry.held.size > 0) this.#free(entry, multiplexer);
		}
		return changed;
	}

	/**
	 * Escape sequences for a write that draws `rows` on `screen`: deletes of
	 * freed images, then (kitty) the data of the images those rows draw that
	 * the screen does not hold yet, and the virtual placements their
	 * placeholder cells name. Images referenced elsewhere (scrollback, blocks
	 * off screen) wait for a write that draws them. Each transmit happens once
	 * per image and screen until it is freed.
	 */
	takeSequences(screen: Screen, rows: readonly string[]): ImageSequences {
		const deletes = this.#queued[screen];
		this.#queued[screen] = "";
		let uploads = "";
		let commands = "";
		const caps = this.#capabilities();
		if (caps.images === "kitty" && this.#kittyReady()) {
			const multiplexer = caps.multiplexer;
			const ordered = [...this.#entries.values()].sort((a, b) => a.seq - b.seq);
			const drawn = kittyReferences(rows);
			if (drawn.size > 0) {
				for (const entry of ordered) {
					const placements = drawn.get(entry.id);
					if (!placements || entry.refs === 0 || !entry.live.peek()) continue;
					const data = this.#kittyData(entry, false);
					if (!data) continue;
					if (!entry.held.has(screen)) {
						uploads += this.#transmit(entry, data, multiplexer);
						entry.held.add(screen);
					}
					const virtual = entry.virtual[screen];
					for (const [box, slot] of entry.slots) {
						if (virtual.has(slot) || !placements.has(slot + 1)) continue;
						const [columns, rows] = box.split("x").map(Number) as [number, number];
						if (!kittyPlaceholdersFit(columns, rows)) continue;
						commands += kittyVirtualPlace({ id: entry.id, placement: slot + 1, columns, rows }, multiplexer);
						virtual.add(slot);
					}
				}
			}
			this.#trimResidents(ordered, multiplexer);
			commands += this.#queued[screen];
			this.#queued[screen] = "";
		}
		for (const [key, entry] of this.#entries) {
			if (entry.refs === 0 && entry.held.size === 0) this.#entries.delete(key);
		}
		// A delete may name an id transmitted again here (same key, new pixels): keep it first.
		return deletes ? { uploads: "", commands: deletes + uploads + commands } : { uploads, commands };
	}

	/** The alternate screen was entered: its image store starts empty. */
	enteredAlternate(): void {
		this.#queued.alternate = "";
		for (const entry of this.#entries.values()) {
			entry.held.delete("alternate");
			entry.virtual.alternate.clear();
		}
	}

	/**
	 * The main screen and its history are being erased (the erase precedes
	 * the next main-screen sequences). The erase frees images left without a
	 * placement, so every image is deleted outright (placements included:
	 * terminals that keep a placement anchored in erased scrollback move it
	 * on screen; virtual placements survive a delete-all, so they go by id)
	 * and transmitted again when drawn.
	 */
	cleared(): void {
		if (this.#capabilities().images !== "kitty") return;
		const multiplexer = this.#capabilities().multiplexer;
		let out = kittyDeleteAll(multiplexer);
		for (const entry of this.#entries.values()) {
			if (entry.held.has("main")) out += kittyDelete(entry.id, multiplexer);
			entry.held.delete("main");
			entry.virtual.main.clear();
		}
		this.#queued.main += out;
	}

	/**
	 * The terminal display was reset (history and screen cleared): free every
	 * kitty image now; the next sequences transmit the drawn ones again.
	 */
	reset(): void {
		const multiplexer = this.#capabilities().multiplexer;
		for (const entry of this.#entries.values()) {
			if (entry.held.size > 0) this.#free(entry, multiplexer);
		}
	}

	/**
	 * Delete sequences for every image the terminal holds (session cleanup),
	 * plus anything still queued. Scrollback copies disappear with them; skip
	 * this on exit to keep them.
	 */
	purge(screen: Screen = "main"): string {
		this.reset();
		const out = this.#queued[screen];
		this.#queued = { main: "", alternate: "" };
		return out;
	}

	/** Resolves once every SIXEL encode, PNG conversion and image file lookup started so far has finished. */
	async whenEncoded(): Promise<void> {
		while (this.#encoding.size > 0) await Promise.allSettled(this.#encoding);
	}

	/**
	 * Whether a kitty PNG conversion or file lookup, or a SIXEL encode, is running, so rows painted now may show an
	 * image pending (reactive). The terminal backend keeps settled blocks out of history meanwhile:
	 * rows written there are never painted again.
	 */
	pending(): boolean {
		return this.#encodingCount() > 0;
	}

	/** Count `work` as running until it settles (see {@link pending}, {@link whenEncoded}). */
	#track(work: Promise<unknown>): void {
		this.#encoding.add(work);
		this.#encodingCount.set(this.#encoding.size);
		void work.finally(() => {
			this.#encoding.delete(work);
			this.#encodingCount.set(this.#encoding.size);
		});
	}

	#acquire(source: ImageSource): Entry {
		let entry = this.#entries.get(source.key);
		if (!entry) {
			entry = {
				key: source.key,
				id: this.#allocateId(),
				seq: ++this.#seq,
				source,
				refs: 0,
				live: signal(true),
				held: new Set(),
				slots: new Map(),
				virtual: { main: new Set(), alternate: new Set() },
				png: undefined,
				file: undefined,
				sixel: new Map(),
			};
			this.#entries.set(source.key, entry);
		} else if (entry.source.data !== source.data) {
			// Same key, new pixels: drop what the terminal and the encoder hold for the old ones.
			if (entry.held.size > 0) this.#free(entry, this.#capabilities().multiplexer);
			entry.sixel.clear();
			entry.png = undefined;
			entry.file = undefined;
		}
		entry.source = source;
		this.#retain(entry);
		return entry;
	}

	#retain(entry: Entry): void {
		entry.refs++;
		if (!entry.sprite) this.#dirty = true;
		onCleanup(() => {
			entry.refs--;
			if (!entry.sprite) this.#dirty = true;
		});
	}

	#allocateId(): number {
		const used = new Set<number>();
		for (const entry of this.#entries.values()) used.add(entry.id);
		for (;;) {
			const id = this.#idBase + (this.#idNext++ % ID_RANGE);
			if (!used.has(id)) return id;
		}
	}

	#slot(entry: Entry, box: Pick<ImageBox, "columns" | "rows">): number {
		const key = `${box.columns}x${box.rows}`;
		let slot = entry.slots.get(key);
		if (slot === undefined) {
			slot = entry.slots.size;
			entry.slots.set(key, slot);
		}
		return slot;
	}

	#sixel(entry: Entry, box: ImageBox, background: number): SixelResult {
		const key = `${box.widthPx}x${box.heightPx}@${background}`;
		const known = entry.sixel.get(key);
		if (known) return known;
		const result: SixelResult = signal<string | null | undefined>(undefined);
		entry.sixel.set(key, result);
		if (entry.sixel.size > MAX_SIXEL_ENCODES) {
			const oldest = entry.sixel.keys().next().value;
			if (oldest !== undefined) entry.sixel.delete(oldest);
		}
		const bytes = Buffer.from(entry.source.data, "base64");
		const encoding = this.#encodeSixel(bytes, box.widthPx, box.heightPx, background).then(
			sequence => result.set(sequence),
			(error: unknown) => {
				logger.warn("pi-tui: SIXEL encode failed", { key: entry.key, error: String(error) });
				result.set(null);
			},
		);
		this.#track(encoding);
		return result;
	}

	#free(entry: Entry, multiplexer: TerminalCapabilities["multiplexer"]): void {
		for (const screen of entry.held) this.#queued[screen] += kittyDelete(entry.id, multiplexer);
		entry.held.clear();
		entry.virtual.main.clear();
		entry.virtual.alternate.clear();
	}

	/**
	 * The PNG data kitty gets for `entry`: the source itself, or its
	 * conversion (undefined while it runs, null when it failed). `track`
	 * makes a painter rerun once the conversion lands.
	 */
	#kittyData(entry: Entry, track = true): string | null | undefined {
		if (entry.source.mime === "image/png") return entry.source.data;
		if (!entry.png) {
			const result = signal<string | null | undefined>(undefined);
			entry.png = result;
			const source = entry.source;
			const converting = this.#convertPng(Buffer.from(source.data, "base64")).then(
				png => result.set(png),
				(error: unknown) => {
					logger.warn("pi-tui: PNG conversion failed", {
						key: entry.key,
						mime: source.mime,
						error: String(error),
					});
					result.set(null);
				},
			);
			this.#track(converting);
		}
		return track ? entry.png() : entry.png.peek();
	}

	/**
	 * The file kitty reads `entry`'s PNG (`data`, base64) from: null when file transfer is off or
	 * no file can be had, undefined while one is found or written (a painter reruns once it is).
	 */
	#kittyFile(entry: Entry, data: string): KittyFile | null | undefined {
		if (!this.#kittyFiles()) return null;
		if (!entry.file) {
			const files = this.#files ?? blobFiles();
			if (!files) return null;
			const result = signal<KittyFile | null | undefined>(undefined);
			entry.file = result;
			const source = entry.source;
			// A PNG source is its own file (its blob's bytes when registered); a conversion is persisted as one.
			const registered = source.mime === "image/png" && source.blob ? getBlob(source.blob) : undefined;
			const bytes = registered?.bytes ?? Buffer.from(data, "base64");
			if (bytes.byteLength > KITTY_FILE_MAX_BYTES) {
				result.set(null);
				return null;
			}
			const id = registered ? source.blob! : blobId(bytes);
			const finding = files.file(id, bytes, "image/png").then(
				path => result.set(path === null ? null : { path, size: bytes.byteLength }),
				(error: unknown) => {
					logger.warn("pi-tui: image file unavailable; sending its data", {
						key: entry.key,
						error: String(error),
					});
					result.set(null);
				},
			);
			this.#track(finding);
		}
		return entry.file();
	}

	/** The upload of `entry` (PNG `data`): its file when it still holds that PNG, else the data. */
	#transmit(entry: Entry, data: string, multiplexer: TerminalCapabilities["multiplexer"]): string {
		const file = this.#kittyFiles() ? entry.file?.peek() : undefined;
		if (file) {
			const stat = fs.statSync(file.path, { throwIfNoEntry: false });
			const sent =
				stat?.isFile() && stat.size === file.size ? kittyTransmitFile(file.path, entry.id, multiplexer) : null;
			if (sent !== null) return sent;
			logger.debug("pi-tui: image file changed or too long a path; sending its data", { path: file.path });
		}
		return kittyTransmit(data, entry.id, multiplexer);
	}

	/** Free the oldest kitty images not drawn now until at most `budget` stay resident (deletes are queued). */
	#trimResidents(ordered: readonly Entry[], multiplexer: TerminalCapabilities["multiplexer"]): void {
		let resident = 0;
		for (const entry of ordered) {
			if (entry.held.size === 0) continue;
			if (!entry.sprite) resident++;
			else if (entry.refs === 0) this.#free(entry, multiplexer);
		}
		if (this.#budget <= 0) return;
		for (const entry of ordered) {
			if (resident <= this.#budget) break;
			if (entry.held.size === 0 || (entry.refs > 0 && entry.live.peek())) continue;
			this.#free(entry, multiplexer);
			resident--;
		}
	}
}
