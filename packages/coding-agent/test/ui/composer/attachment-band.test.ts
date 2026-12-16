/**
 * The attachment band's cards. An image chip's card shows the image itself: natively an `image` node
 * of a registered blob ahead of its size caption (Tern lays the tile out as preview, then caption, and
 * is only sent blobs it can read back); in the terminal the picture sits between the card's borders
 * where images draw as cells of text, else the chip glyph does. Where the terminal annotates images,
 * the picture asks for Tern's annotator on click and the picture handed back becomes the chip's image.
 */
import { describe, expect, test } from "bun:test";
import { createRoot, isUiNode, type JSXNode, signal, type UiEvent, type UiNode } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { Composer, ComposerChips, type DraftImage } from "../../../src/ui/composer";

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const KITTY_PLACEHOLDER = "\u{10EEEE}";
/** Stand-in bytes of the annotated picture Tern returns. */
const ANNOTATED = Buffer.from("annotated jpeg bytes").toString("base64");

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
			const caps = signal<TerminalCapabilities>({
				truecolor: true,
				colors: 16_777_216,
				synchronizedOutput: true,
				hyperlinks: false,
				images: "kitty",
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
			});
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

	test("editing a paste chip via change updates its content and clearing removes it, undoably", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const pasted = "one\ntwo\nthree\nfour\nfive";
			composer.insertTextAttachment(pasted);
			const band = ComposerChips({ composer, editPaste: () => true });
			if (!isUiNode(band)) throw new Error("the band is one node");
			const env = staticEnvironment(currentTheme());
			const cardNode = () => band.children()[0];
			const cardTree = () => (describeTree(band, env) as NativeNode).c?.[0];

			expect(cardTree()?.p?.actions).toEqual({ click: "edit" });
			cardNode()?.handlers.onChange?.({ type: "change", key: "", value: "edited one\nedited two" });
			expect(cardTree()?.c?.[0]?.p?.spans).toEqual([{ s: "muted", t: "edited one\nedited two" }]);
			expect(cardTree()?.c?.[1]?.p?.spans).toEqual([{ s: "dim", t: "+2 lines" }]);
			expect(composer.expandedText()).toBe("edited one\nedited two ");

			// Undo restores the previous paste content.
			composer.undo();
			expect(composer.expandedText()).toBe(`${pasted} `);

			// Emptying the paste removes the chip cleanly.
			cardNode()?.handlers.onChange?.({ type: "change", key: "", value: "" });
			expect(composer.chips()).toEqual([]);
			expect(composer.text()).toBe("");
			dispose();
		}));
});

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
