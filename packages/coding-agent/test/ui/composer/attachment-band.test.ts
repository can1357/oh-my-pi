/**
 * The attachment band's cards. An image chip's card shows the image itself: natively an `image` node
 * of a registered blob ahead of its size caption (Tern lays the tile out as preview, then caption, and
 * is only sent blobs it can read back); in the terminal the picture sits between the card's borders
 * where images draw as cells of text, else the chip glyph does. Where the terminal annotates images,
 * the picture asks for Tern's annotator on click and the picture handed back becomes the chip's image.
 */
import { describe, expect, test } from "bun:test";
import { decodeSixelToPng } from "@oh-my-pi/pi-natives";
import { createRoot, isUiNode, type JSXNode, signal, type UiEvent, type UiNode } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { readRgba } from "@oh-my-pi/pi-utils/image-pixels";
import { encodeRawPng } from "@oh-my-pi/pi-utils/png-encode";
import { Composer, ComposerChips, type DraftImage } from "../../../src/ui/composer";
import type { OverlayOptions } from "../../../src/ui/shell/overlays";
import { key, sendKey } from "./harness";

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const KITTY_PLACEHOLDER = "\u{10EEEE}";
/** Stand-in bytes of the annotated picture Tern returns. */
const ANNOTATED = Buffer.from("annotated jpeg bytes").toString("base64");

function capabilities(images: TerminalCapabilities["images"]): TerminalCapabilities {
	return {
		truecolor: true,
		colors: 16_777_216,
		synchronizedOutput: true,
		hyperlinks: false,
		images,
		kittyKeyboard: true,
		bracketedPaste: true,
		background: null,
		dark: true,
		cell: { w: 10, h: 20 },
		cellAspect: null,
		multiplexer: null,
		textSizing: false,
		tsp: false,
		emoji: CONSERVATIVE_EMOJI,
		styledUnderlines: false,
		italics: true,
		glyphs: false,
	};
}

/** A node as the native backend describes it. */
interface NativeNode {
	readonly k: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly NativeNode[];
}

const nodes = (root: NativeNode): NativeNode[] => [root, ...(root.c ?? []).flatMap(nodes)];
const blobBase64 = (blob: unknown) => Buffer.from(getBlob(String(blob))?.bytes ?? []).toString("base64");

/** A composer holding one image chip (a 640×480 picture by its marker), its band and the band's native card. */
function attached(annotate?: () => boolean) {
	const composer = new Composer();
	const original: DraftImage = { type: "image", data: PNG_1PX, mimeType: "image/png" };
	composer.attachImage(original, { size: { w: 640, h: 480 } });
	const band: JSXNode = ComposerChips({ composer, annotate });
	if (!isUiNode(band)) throw new Error("the band is one node");
	const env = staticEnvironment(currentTheme());
	const card = () => (describeTree(band, env) as NativeNode).c?.[0];
	const change = (event: Extract<UiEvent, { type: "change" }>) => findImage(band)?.handlers.onChange?.(event);
	return { composer, band, original, env, card, change };
}

function findImage(node: UiNode): UiNode | undefined {
	if (node.kind === "image") return node;
	for (const child of node.children()) {
		const found = findImage(child);
		if (found) return found;
	}
	return undefined;
}

/** What `composer.submit()` hands the submit handler: the text and `pendingImages`. */
function submitted(composer: Composer) {
	let sent: { text: string; images: { data: string; mimeType: string }[] } | undefined;
	composer.onSubmit = text => {
		sent = { text, images: composer.pendingImages.map(({ data, mimeType }) => ({ data, mimeType })) };
	};
	composer.submit();
	return sent;
}

describe("attachment band", () => {
	test("an image chip's card holds its picture before the size caption, under a blob the terminal can be sent", () =>
		createRoot(dispose => {
			const { composer, env, card } = attached();
			const [picture, caption] = card()?.c ?? [];
			expect(card()?.c?.map(child => child.k)).toEqual(["image", "text"]);
			expect(picture?.p).toMatchObject({ w: 640, h: 480, alt: composer.chips()[0]?.label });
			expect(caption?.p).toMatchObject({ spans: [{ t: "640x480" }] });
			expect(card()?.p?.kind).toBe("image");
			expect(card()?.p).not.toHaveProperty("expansion");
			// Without an annotating terminal the picture keeps the default click.
			expect(picture?.p?.actions).toBeUndefined();
			expect(picture?.p?.title).toBeUndefined();
			// The bytes are registered, and the token in the draft names the same blob (copying it copies the image).
			expect(blobBase64(picture?.p?.blob)).toBe(PNG_1PX);
			const field = nodes(describeTree(composer.node, env) as NativeNode).find(node => node.k === "editor");
			expect(field?.p?.decor).toEqual([
				expect.objectContaining({
					from: 0,
					to: composer.chips()[0]!.to,
					atom: true,
					richAtom: { type: "image", n: 1, dims: { w: 640, h: 480 } },
					plain: "",
					blob: String(picture?.p?.blob),
				}),
			]);
			dispose();
		}));

	test("the card draws the picture between its borders as cells of text, and the chip glyph where the terminal has none", () =>
		createRoot(dispose => {
			const { band } = attached();
			const caps = signal(capabilities("kitty"));
			const placeholders = signal(false);
			const images = new TerminalImages({ capabilities: caps, placeholders });
			const env = staticEnvironment(currentTheme(), { images: driverImages(images, caps) });
			const glyph = currentTheme().symbols.symbol("chip.image");
			/** The four rows between the card's top and bottom borders (under the band's blank row). */
			const interior = (): string[] => paintNode(env, band, 40).rows.slice(2, 6);
			/** What a write drawing the band sends. */
			const sent = (): string => {
				const { uploads, commands } = images.takeSequences("main", paintNode(env, band, 40).rows);
				return uploads + commands;
			};

			// Placements address the screen and cannot sit between borders: the glyph, and nothing is sent.
			expect(interior().join("\n")).toContain(glyph);
			expect(interior().join("\n")).not.toContain(KITTY_PLACEHOLDER);
			expect(sent()).toBe("");

			// 640×480 px on 10×20 cells fits the 12×4 interior as 10×4 cells: every row is the picture's.
			placeholders.set(true);
			expect(interior().map(row => row.split(KITTY_PLACEHOLDER).length - 1)).toEqual([10, 10, 10, 10]);
			expect(interior().join("\n")).not.toContain(glyph);
			expect(sent()).toContain("a=t");
			dispose();
		}));

	test("two raster cards keep their borders and repaint transparent pixels when the background changes", () =>
		createRoot(async dispose => {
			try {
				const { band, composer } = attached();
				const data = encodeRawPng(new Uint8Array([255, 0, 0, 0, 0, 0, 255, 255]), 2, 1, 4).toBase64();
				composer.attachImage({ type: "image", mimeType: "image/png", data }, { size: { w: 2, h: 1 } });
				const caps = signal(capabilities("sixel"));
				const images = new TerminalImages({ capabilities: caps });
				const env = staticEnvironment(currentTheme(), { images: driverImages(images, caps) });
				const paint = (width = 30) => paintNode(env, band, width).rows.slice(2, 6);
				const preview = async () => {
					paint();
					await images.whenEncoded();
					const rows = paint();
					expect(rows.map(visibleWidth)).toEqual([30, 30, 30, 30]);
					const sixel = caps().images === "sixel";
					const matches = [...rows[3]!.matchAll(sixel ? /\x1bP[\d;]*q[\s\S]*?\x1b\\/g : /;height=4:([^\x07]+)/g)];
					expect(matches).toHaveLength(2);
					const last = matches[1]!;
					const png = sixel ? decodeSixelToPng(Buffer.from(last[0])) : Buffer.from(last[1]!, "base64");
					const { width, pixels } = (await readRgba(new Bun.Image(png)))!;
					const at = (39 * width + 59) * 4;
					expect(Array.from(pixels.subarray(at + 4, at + 8))).toEqual([0, 0, 255, 255]);
					return Array.from(pixels.subarray(at, at + 4));
				};
				expect(await preview()).toEqual([0, 0, 0, 255]);
				// Two 14-column cards need the gap too. The second raster would draw past the edge.
				expect(paint(29).map(visibleWidth)).toEqual([14, 14, 14, 14]);
				caps.set({ ...caps(), background: { r: 51, g: 102, b: 153 } });
				expect(await preview()).toEqual([51, 102, 153, 255]);
				caps.set(capabilities("iterm"));
				expect((await preview())[3]).toBe(0);
				expect(submitted(composer)?.images[1]?.data).toBe(data);
			} finally {
				dispose();
			}
		}));

	test("a paste card names its kind and carries the full pasted text", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const pasted = "one\ntwo\nthree\nfour\nfive\nsix";
			composer.insertTextAttachment(pasted);
			const band: JSXNode = ComposerChips({ composer });
			if (!isUiNode(band)) throw new Error("the band is one node");
			const [card] = (describeTree(band, staticEnvironment(currentTheme())) as NativeNode).c ?? [];
			expect(card?.p?.kind).toBe("paste");
			expect(card?.c?.[0]?.p?.spans).toEqual([{ s: "muted", t: "one\ntwo\nthree\nfour" }]);
			expect(submitted(composer)?.text).toBe(`${pasted} `);
			dispose();
		}));

	test("replacing a paste's content updates its chip and clearing removes it, undoably", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const pasted = "one\ntwo\nthree\nfour\nfive";
			composer.insertTextAttachment(pasted);
			const [chip] = composer.chips();
			composer.replacePaste(chip!, "edited one\nedited two");
			expect(composer.expandedText()).toBe("edited one\nedited two ");
			composer.undo();
			expect(composer.expandedText()).toBe(`${pasted} `);
			composer.replacePaste(composer.chips()[0]!, "");
			expect(composer.chips()).toEqual([]);
			expect(composer.text()).toBe("");
			dispose();
		}));

	test("a chip's click opens its popover above it in the overlay layer; again closes it; another chip's moves it", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.insertTextAttachment(LONG_TEXT);
			composer.insertTextAttachment(LONG_JSON);
			const view = popoverView(composer);
			// Previews are the chips' click: no Tern editor on the chip itself.
			expect(view.tree().c?.map(card => card.p?.actions)).toEqual([{ click: "preview" }, { click: "preview" }]);
			view.click(0);
			expect(view.shown()?.k).toBe("overlay");
			expect(view.anchor()).toBe(view.band.children()[0]);
			view.click(0);
			expect(view.shown()).toBeUndefined();
			view.click(0);
			view.click(1);
			expect(view.opened).toBe(3);
			expect(view.anchor()).toBe(view.band.children()[1]);
			dispose();
		}));

	test("the popover follows its chip when an edit redraws the card", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.insertTextAttachment(LONG_JSON);
			const view = popoverView(composer);
			view.click(0);
			const before = view.band.children()[0];
			view.type('```json\n{ "a": 2 }\n```');
			const after = view.band.children()[0];
			expect(after).not.toBe(before);
			expect(view.shown()).toBeDefined();
			expect(view.anchor()).toBe(after);
			dispose();
		}));

	test("JSON previews as one fenced block of a doc whose edits land in the paste at once", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.insertTextAttachment(LONG_JSON);
			const view = popoverView(composer);
			view.click(0);
			expect(view.body()?.p).toMatchObject({ edit: true, text: `\`\`\`json\n${LONG_JSON}\n\`\`\`` });
			view.type('```json\n{ "a": 2 }\n```');
			expect(composer.expandedText()).toBe('{ "a": 2 } ');
			expect(view.body()?.p).toMatchObject({ text: '```json\n{ "a": 2 }\n```' });
			// Text that breaks the JSON keeps its fence.
			view.type('```json\n{ "a": \n```');
			expect(composer.expandedText()).toBe('{ "a":  ');
			// A fence the user deleted: the paste takes the text as typed, and the doc keeps what is typed
			// rather than getting the fence back mid-edit.
			view.type('{ "a": 3 }');
			expect(composer.expandedText()).toBe('{ "a": 3 } ');
			expect(view.body()?.p).toMatchObject({ text: '{ "a": 3 }' });
			// Clearing it all while typing keeps the chip, and sends the doc nothing new to reset it with.
			view.type("```json\n\n```");
			expect(composer.chips()).toHaveLength(1);
			expect(composer.expandedText()).toBe('{ "a": 3 } ');
			expect(view.body()?.p).toMatchObject({ text: '{ "a": 3 }' });
			dispose();
		}));

	test("plain text previews as prose, not a code block with an empty head bar, and edits back as typed", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.insertTextAttachment(LONG_TEXT);
			const view = popoverView(composer);
			view.click(0);
			expect(view.body()?.p).toMatchObject({ text: LONG_TEXT });
			view.type("TERN USERS ROCK HARD");
			expect(composer.expandedText()).toBe("TERN USERS ROCK HARD ");
			dispose();
		}));

	test("list-led text that is not Markdown (a YAML list) opens in an editor as .txt, Markdown as .md", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.insertTextAttachment(LONG_YAML);
			composer.insertTextAttachment(LONG_MARKDOWN);
			const view = popoverView(composer);
			view.click(0);
			view.pen();
			view.click(1);
			view.pen();
			expect(view.edits.map(([, extension]) => extension)).toEqual([".txt", ".md"]);
			dispose();
		}));

	test("the pen opens the paste in an editor once at a time; each save lands at once, shown in the popover", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.insertTextAttachment(LONG_JSON);
			const view = popoverView(composer);
			view.click(0);
			const pen = () => view.shown()?.c?.find(node => node.k === "button");
			expect(pen()?.p?.disabled).toBeUndefined();
			view.pen();
			expect(view.edits).toEqual([[LONG_JSON, ".json"]]);
			// While that editor is open, the pen waits: a second editor would overwrite the first's saves.
			expect(pen()?.p?.disabled).toBe("Open in an editor");
			view.pen();
			expect(view.edits).toHaveLength(1);
			view.save('{ "a": 4 }');
			expect(composer.expandedText()).toBe('{ "a": 4 } ');
			expect(view.body()?.p).toMatchObject({ text: '```json\n{ "a": 4 }\n```' });
			// An empty save keeps the chip.
			view.save("");
			expect(composer.chips()).toHaveLength(1);
			dispose();
		}));

	test("an annotated picture shows in its popover, and a second annotation lands too", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.attachImage({ type: "image", data: PNG_1PX, mimeType: "image/png" }, { size: { w: 640, h: 480 } });
			const view = popoverView(composer, { annotate: () => true });
			view.click(0);
			const picture = () => nodes(view.shown()!).find(node => node.k === "image");
			expect(picture()?.p?.actions).toEqual({ click: "annotate" });
			const annotate = (data: string, w: number) => {
				const image = view.layer?.node.children().find(node => node.kind === "image");
				image?.handlers.onChange?.({ type: "change", key: "", value: { mime: "image/png", data, w, h: 100 } });
			};
			annotate(ANNOTATED, 380);
			expect(view.shown()).toBeDefined();
			expect(blobBase64(picture()?.p?.blob)).toBe(ANNOTATED);
			expect(view.shown()?.p?.meta).toBe("380x100");
			const second = Buffer.from("second annotation").toString("base64");
			annotate(second, 200);
			expect(composer.pendingImages[0]?.data).toBe(second);
			expect(blobBase64(picture()?.p?.blob)).toBe(second);
			dispose();
		}));

	test("an audio chip's popover plays its file in Tern's media viewer, else shows its waveform", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.attachAudio({ type: "audio", data: "AAAA", mimeType: "audio/mpeg" }, { link: "/tmp/song.mp3" });
			const body = (media: boolean) => {
				const view = popoverView(composer, { supports: kind => media && kind === "media" });
				view.click(0);
				const found = view.shown()?.c?.find(node => node.k === "media" || node.k === "meter");
				composer.closeChipPreview();
				return found && { kind: found.k, path: found.p?.path };
			};
			expect(body(true)).toEqual({ kind: "media", path: "/tmp/song.mp3" });
			expect(body(false)?.kind).toBe("meter");
			dispose();
		}));

	test("typing, Escape (before the app sees it) and a close from outside all close the popover", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.insertTextAttachment(LONG_TEXT);
			const view = popoverView(composer);
			view.click(0);
			sendKey(composer.node, composer.field, key("x"));
			expect(view.shown()).toBeUndefined();
			view.click(0);
			expect(sendKey(composer.node, composer.field, key("\x1b"))).toBe(true);
			expect(view.shown()).toBeUndefined();
			// With nothing open, Escape is the app's again.
			expect(composer.closeChipPreview()).toBe(false);
			// The overlay stack cleared from elsewhere: the composer forgets the preview, so the chip's
			// next click opens it again rather than toggling a popover that is gone.
			view.click(0);
			view.layer?.close();
			expect(composer.previewedChip()).toBeUndefined();
			view.click(0);
			expect(view.shown()).toBeDefined();
			dispose();
		}));
});

/** Pastes long enough to collapse into chips, one per format the popover tells apart. */
const LONG_JSON = '{\n  "a": 1,\n  "b": [2, 3],\n  "c": { "d": 4 },\n  "e": "five",\n  "f": true\n}';
const LONG_MARKDOWN = "# Notes\n\nSome **bold** text.\n\n- one\n- two\n- three\n- four\n- five\n- six\n- seven";
const LONG_YAML =
	"items:\n  - one\n  - two\n  - three\n  - four\n  - five\n  - six\n  - seven\n  - eight\n  - nine\n  - ten";
const LONG_TEXT = "TERN USERS ROCK\nsecond\nthird\nfourth\nfifth\nsixth\nseventh\neighth\nninth\ntenth\neleventh";

/**
 * A band of `composer`'s chips with previews on, in Tern (`doc` drawn unless `supports` says otherwise), over
 * an overlay layer that holds what it opens as the shell's would, and an editor that records what it opens.
 */
function popoverView(
	composer: Composer,
	options?: { annotate?: () => boolean; supports?: (kind: "doc" | "media") => boolean },
) {
	const env = staticEnvironment(currentTheme());
	let layer: { node: UiNode; closed: boolean; close(): void } | undefined;
	let opened = 0;
	const edits: [text: string, extension: string][] = [];
	let save: (text: string) => void = () => {};
	const overlays = {
		show: (factory: () => JSXNode, opts?: OverlayOptions) => {
			const node = factory();
			if (!isUiNode(node)) throw new Error("the popover is one node");
			const handle = {
				node,
				closed: false,
				close: () => {
					if (handle.closed) return;
					handle.closed = true;
					opts?.onClose?.();
				},
			};
			layer = handle;
			opened++;
			return handle;
		},
	};
	const band = ComposerChips({
		composer,
		preview: () => true,
		overlays,
		annotate: options?.annotate,
		supports: options?.supports ?? (kind => kind === "doc"),
		// The editor stays open for the whole test: saves arrive through `save`.
		openEditor: (text, extension, onSave) => {
			edits.push([text, extension]);
			save = onSave;
			return Promise.withResolvers<void>().promise;
		},
	});
	if (!isUiNode(band)) throw new Error("the band is one node");
	const open = () => (layer && !layer.closed ? layer : undefined);
	const shown = () => {
		const current = open();
		return current && (describeTree(current.node, env) as NativeNode);
	};
	return {
		get layer() {
			return open();
		},
		get opened() {
			return opened;
		},
		edits,
		band,
		tree: () => describeTree(band, env) as NativeNode,
		shown,
		body: () => shown()?.c?.find(node => node.k === "doc"),
		/** The node the open popover is anchored to. */
		anchor: (): unknown => {
			const props = open()?.node.props();
			const anchor = props && "anchor" in props ? props.anchor : undefined;
			return anchor && typeof anchor === "object" && "node" in anchor ? anchor.node : undefined;
		},
		click: (index: number) =>
			band.children()[index]?.handlers.onAction?.("preview", { type: "action", key: "", act: "preview", mods: [] }),
		type: (text: string) =>
			open()
				?.node.children()
				.find(node => node.kind === "doc")
				?.handlers.onEvent?.({ type: "docChange", key: "", text }),
		pen: () =>
			open()?.node.handlers.onAction?.("open-editor", { type: "action", key: "", act: "open-editor", mods: [] }),
		save: (text: string) => save(text),
	};
}

describe("submitting audio chips", () => {
	const clip = (data: string): AudioContent => ({ type: "audio", data, mimeType: "audio/mpeg" });

	/** What the submit handler can read: the sent structure and the recordings left in the draft's slots. */
	function sentAudios(composer: Composer) {
		let sent:
			| { richText: readonly RichTextPart[]; audios: AudioContent[]; links: (string | undefined)[] }
			| undefined;
		composer.onSubmit = (_text, richText) => {
			sent = { richText, audios: composer.pendingAudios.slice(), links: composer.pendingAudioLinks.slice() };
		};
		composer.submit();
		return sent;
	}

	// The draft reset on Enter used to restore only the images, so recordings never reached the prompt.
	test("the submit handler receives the attached recording and its source path", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const song = clip(Buffer.from("song").toString("base64"));
			composer.attachAudio(song, { link: "/tmp/song.mp3", duration: 585 });
			composer.insertText("whats this");
			const sent = sentAudios(composer);
			expect(sent?.audios).toEqual([song]);
			expect(sent?.links).toEqual(["/tmp/song.mp3"]);
			expect(sent?.richText[0]).toMatchObject({ type: "audio", n: 1, link: "/tmp/song.mp3" });
			dispose();
		}));

	test("a recording whose chip left the draft is not sent, and the rest are renumbered from #1", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const dropped = clip(Buffer.from("dropped").toString("base64"));
			const kept = clip(Buffer.from("kept").toString("base64"));
			composer.attachAudio(dropped, { link: "/tmp/dropped.mp3" });
			composer.attachAudio(kept, { link: "/tmp/kept.mp3" });
			const second = composer
				.richText()
				.find(part => typeof part !== "string" && part.type === "audio" && part.n === 2);
			composer.setRichText([second!, " this one"]);
			const sent = sentAudios(composer);
			expect(sent?.audios).toEqual([kept]);
			expect(sent?.links).toEqual(["/tmp/kept.mp3"]);
			expect(sent?.richText[0]).toMatchObject({ type: "audio", n: 1, link: "/tmp/kept.mp3" });
			dispose();
		}));
});
describe("annotating an image chip", () => {
	// Same size keeps the marker; a crop's size becomes the marker's, in the card's caption and the prompt.
	test.each([
		{ mime: "image/jpeg", w: 640, h: 480 },
		{ mime: "image/png", w: 380, h: 100 },
	])("the annotated $mime $w×$h picture replaces the chip's image: the card shows it and the prompt sends it", value =>
		createRoot(dispose => {
			const { composer, card, change } = attached(() => true);
			expect(card()?.c?.[0]?.p).toMatchObject({ actions: { click: "annotate" }, title: "Annotate" });
			change({ type: "change", key: "", value: { ...value, data: ANNOTATED } });

			const marker = `<IMG id="1" size="${value.w}x${value.h}"/>`;
			const annotated = { data: ANNOTATED, mimeType: value.mime };
			expect(composer.richText()[0]).toMatchObject({ type: "image", n: 1, dims: { w: value.w, h: value.h } });
			const [picture, caption] = card()?.c ?? [];
			expect(blobBase64(picture?.p?.blob)).toBe(ANNOTATED);
			expect(picture?.p).toMatchObject({ w: value.w, h: value.h, actions: { click: "annotate" } });
			expect(caption?.p).toMatchObject({ spans: [{ t: `${value.w}x${value.h}` }] });
			expect(submitted(composer)).toEqual({ text: `${marker} `, images: [annotated] });
			dispose();
		}),
	);

	test("a value that is not a picture leaves the chip's image as it was", () =>
		createRoot(dispose => {
			const { composer, original, change } = attached(() => true);
			const [chip] = composer.chips();
			const notPictures: Extract<UiEvent, { type: "change" }>[] = [
				{ type: "change", key: "", item: "", value: "annotated" },
				{ type: "change", key: "", item: "", value: null },
				{ type: "change", key: "", value: { mime: "image/png", data: "", w: 640, h: 480 } },
				{ type: "change", key: "", value: { mime: "image/png", data: ANNOTATED, w: Number.NaN, h: 480 } },
				{ type: "change", key: "", value: { mime: "image/png", data: ANNOTATED, w: 380.5, h: 100 } },
				{ type: "change", key: "", value: { mime: "image/png", data: ANNOTATED, w: 380, h: 0 } },
			];
			for (const event of notPictures) change(event);
			expect(composer.pendingImages).toEqual([original]);
			expect(composer.chips()).toEqual([chip!]);
			dispose();
		}));
});
