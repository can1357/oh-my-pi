import { describe, expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { EnhancedPasteController } from "@oh-my-pi/pi-coding-agent/utils/enhanced-paste";

const OSC = "\x1b]5522;";
const BEL = "\x07";
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const packet = (metadata: string, payload?: string) =>
	`${OSC}${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`;
const DOT = b64(".");
const PASTE_EVENT = b64("Paste event");

/** A controller recording what it writes and pastes; unexpected native/HTML pastes are recorded too. */
function harness(options: { acceptsHtml?: boolean; nativeAvailable?: boolean } = {}) {
	const writes: string[] = [];
	const pasted: string[] = [];
	const images: Promise<ImageContent | null>[] = [];
	const controller = new EnhancedPasteController({
		write: data => writes.push(data),
		pasteText: text => pasted.push(`text:${text}`),
		pasteImage: (image, mimeType) => {
			pasted.push(`image:${mimeType}`);
			images.push(image);
		},
		acceptsHtml: () => options.acceptsHtml ?? false,
		pasteHtml: html => {
			pasted.push(`html:${html}`);
		},
		showStatus: message => pasted.push(`status:${message}`),
		pasteNative: () => {
			pasted.push("native");
			return options.nativeAvailable ?? false;
		},
	});
	/** Feeds one OK → DATA… → DONE exchange; `head` extends the OK packet's metadata. */
	const exchange = (head: string, data: Array<[mime: string, payload?: string]>) => {
		const handled = [controller.handleInput(packet(`type=read:status=OK${head}`))];
		for (const [mime, payload] of data)
			handled.push(controller.handleInput(packet(`type=read:status=DATA:mime=${mime}`, payload)));
		handled.push(controller.handleInput(packet("type=read:status=DONE")));
		return handled;
	};
	return { controller, writes, pasted, images, exchange };
}

describe("EnhancedPasteController", () => {
	it("hands an image paste over as soon as it is chosen, its bytes once they are in", async () => {
		const { controller, writes, pasted, images, exchange } = harness();
		controller.enable();
		expect(writes).toEqual(["\x1b[?5522h"]);

		const imageMime = b64("image/png");
		const password = b64("secret123");
		exchange(`:pw=${password}`, [[b64("text/plain")], [imageMime]]);
		expect(writes.at(-1)).toBe(`${OSC}type=read:pw=${password}:name=${PASTE_EVENT}:mime=${imageMime}${BEL}`);
		// Its chip can show while the data arrives.
		expect(pasted).toEqual(["image:image/png"]);

		exchange("", [
			[imageMime, b64("image-")],
			[imageMime, b64("bytes")],
		]);
		expect(await images[0]).toEqual({ type: "image", data: b64("image-bytes"), mimeType: "image/png" });
	});

	it("settles a handed-over image with none when its read fails", async () => {
		const { controller, pasted, images, exchange } = harness();
		exchange("", [[b64("image/png")]]);
		controller.handleInput(packet("type=read:status=EIO"));
		expect(await images[0]).toBeNull();
		expect(pasted).toEqual(["image:image/png", "status:Enhanced paste failed: EIO"]);
	});

	it("falls back to text/plain and carries primary-selection location into the read request", () => {
		const { controller, writes, pasted, exchange } = harness();
		const textMime = b64("text/plain");
		const password = b64("secret456");
		expect(controller.handleInput("plain text")).toBe(false);
		exchange(`:loc=primary:pw=${password}`, [[textMime]]);
		expect(writes).toEqual([`${OSC}type=read:loc=primary:pw=${password}:name=${PASTE_EVENT}:mime=${textMime}${BEL}`]);

		exchange("", [
			[textMime, b64("hello ")],
			[textMime, b64("world")],
		]);
		expect(pasted).toEqual(["text:hello world"]);
	});

	it("falls back to the native clipboard reader when the listing has no supported MIME type", () => {
		// macOS screenshots copied straight to the clipboard list only `image/tiff` (#17696).
		const local = harness({ nativeAvailable: true });
		expect(local.exchange("", [[b64("image/tiff")]])).toEqual([true, true, true]);
		expect(local.pasted).toEqual(["native"]);
		expect(local.writes).toEqual([]);

		// Remote session: the native clipboard is not the user's, so report the unsupported listing.
		const remote = harness({ nativeAvailable: false });
		remote.exchange("", [[b64("text/html")]]);
		expect(remote.pasted).toEqual(["native", "status:Clipboard paste has no supported text or image data"]);
		expect(remote.writes).toEqual([]);
	});

	it("does not paste the regular clipboard for an unsupported primary-selection listing", () => {
		const { pasted, exchange } = harness({ nativeAvailable: true });
		exchange(":loc=primary", [[b64("image/tiff")]]);
		expect(pasted).toEqual(["status:Clipboard paste has no supported text or image data"]);
	});

	// Kitty bundles the MIME types into one DATA packet whose `mime` is a literal `.` and whose
	// payload is a whitespace-separated list.
	it("decodes Kitty's dot-listing DATA payload to discover plain-text and request it", () => {
		const { controller, writes, pasted, exchange } = harness();
		const textMime = b64("text/plain");
		const password = b64("secret-token-123");
		controller.handleInput(packet(`type=read:status=OK:pw=${password}`));
		controller.handleInput(packet(`type=read:status=DATA:mime=${DOT}:pw=${password}`, b64("text/plain\n")));
		controller.handleInput(packet(`type=read:status=DONE:pw=${password}`));
		expect(writes.at(-1)).toBe(`${OSC}type=read:pw=${password}:name=${PASTE_EVENT};${textMime}${BEL}`);

		exchange("", [
			[textMime, b64("hello")],
			[textMime, b64(" world")],
		]);
		expect(pasted).toEqual(["text:hello world"]);
	});

	it.each([
		["images first", "text/plain image/png text/html\n", false, "image/png"],
		["HTML over plain text where styled text goes", "text/plain text/html", true, "text/html"],
		["plain text over HTML elsewhere", "text/plain text/html", false, "text/plain"],
	])("reads %s from a dot listing", (_name, listing, acceptsHtml, mime) => {
		const { writes, pasted, exchange } = harness({ acceptsHtml });
		exchange("", [[DOT, b64(listing)]]);
		expect(writes.at(-1)).toBe(`${OSC}type=read;${b64(mime)}${BEL}`);
		if (mime === "image/png") return;

		const body = acceptsHtml ? "<b>hi</b>" : "hi";
		exchange("", [[b64(mime), b64(body)]]);
		expect(pasted).toEqual([acceptsHtml ? "html:<b>hi</b>" : "text:hi"]);
	});

	it("holds a later paste until an HTML paste still placing its images has landed", async () => {
		const order: string[] = [];
		const html = Promise.withResolvers<void>();
		const textLanded = Promise.withResolvers<void>();
		const controller = new EnhancedPasteController({
			write: () => {},
			pasteText: text => {
				order.push(`text:${text}`);
				textLanded.resolve();
			},
			pasteImage: () => {},
			acceptsHtml: () => true,
			pasteHtml: async body => {
				await html.promise;
				order.push(`html:${body}`);
			},
			showStatus: () => {},
			pasteNative: () => false,
		});
		const exchange = (mime: string, body: string) => {
			controller.handleInput(packet("type=read:status=OK"));
			controller.handleInput(packet(`type=read:status=DATA:mime=${DOT}`, b64(mime)));
			controller.handleInput(packet("type=read:status=DONE"));
			controller.handleInput(packet("type=read:status=OK"));
			controller.handleInput(packet(`type=read:status=DATA:mime=${b64(mime)}`, b64(body)));
			controller.handleInput(packet("type=read:status=DONE"));
		};
		exchange("text/html", "<b>first</b>");
		exchange("text/plain", "second");
		expect(order).toEqual([]);
		html.resolve();
		await textLanded.promise;
		expect(order).toEqual(["html:<b>first</b>", "text:second"]);
	});
});
