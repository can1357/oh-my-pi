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
function harness(options: { acceptsHtml?: boolean; nativeAvailable?: boolean; showIds?: boolean } = {}) {
	const writes: string[] = [];
	const pasted: string[] = [];
	const images: Promise<ImageContent | null>[] = [];
	const controller = new EnhancedPasteController({
		// A read's id is random.
		write: data => writes.push(options.showIds ? data : data.replace(/:id=[\w-]+/, "")),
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
		readLost: (_image, reason) => pasted.push(`lost:${reason}`),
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

	it("keeps the late answer to a cancelled read out of the next one", async () => {
		const { controller, writes, pasted, images, exchange } = harness({ showIds: true });
		const png = b64("image/png");
		const requestId = () => /:id=([\w.+-]+)/.exec(writes.at(-1)!)![1]!;
		const reply = (id: string, status: string, payload?: string) =>
			controller.handleInput(packet(`type=read:status=${status}:id=${id}`, payload));

		exchange("", [[png]]);
		const old = requestId();
		controller.abandon();
		exchange("", [[png]]);
		const current = requestId();
		expect(current).not.toBe(old);

		// Answers interleave, the old one's end and failure included.
		reply(old, "OK");
		reply(old, `DATA:mime=${png}`, b64("old"));
		reply(current, "OK");
		reply(current, `DATA:mime=${png}`, b64("new-"));
		reply(old, "DONE");
		reply(old, "EIO");
		// A paste event carries no id: it does not end the read.
		exchange("", [[png]]);
		reply(current, `DATA:mime=${png}`, b64("image"));
		reply(current, "DONE");

		expect(await images[0]).toBeNull();
		expect(await images[1]).toEqual({ type: "image", data: b64("new-image"), mimeType: "image/png" });
		expect(pasted).toEqual(["image:image/png", "image:image/png"]);
	});

	describe("from a terminal that repeats no id", () => {
		const png = b64("image/png");
		const LOST = "lost:Paste dropped: the terminal may still be sending a cancelled one";

		it.each([
			["whole", ["OK", "DATA", "DONE"]],
			["its rest", ["DATA", "DONE"]],
			["its end", ["DONE"]],
			["its failure", ["EIO"]],
		])("takes no answer for the next read while a cancelled one may come (%s)", async (_name, late) => {
			const { controller, pasted, images, exchange } = harness();
			exchange("", [[png]]);
			controller.abandon();
			exchange("", [[png]]);
			for (const status of late)
				if (status === "DATA") controller.handleInput(packet(`type=read:status=DATA:mime=${png}`, b64("old")));
				else controller.handleInput(packet(`type=read:status=${status}`));
			expect(await images[1]).toBeNull();
			// The dropped read's own answer is no new paste.
			exchange("", [[png, b64("new")]]);
			expect(pasted).toEqual(["image:image/png", "image:image/png", LOST]);

			// Both are answered: the next paste is told apart again.
			exchange("", [[png]]);
			exchange("", [[png, b64("next")]]);
			expect(await images[2]).toEqual({ type: "image", data: b64("next"), mimeType: "image/png" });
		});

		it("still drops the next read when the cancelled answer comes amid its listing", async () => {
			const { controller, pasted, images, exchange } = harness();
			exchange("", [[png]]);
			controller.abandon();
			exchange("", [[png], [png, b64("old")]]);
			controller.handleInput(packet("type=read:status=DONE"));
			expect(await images[1]).toBeNull();
			expect(pasted).toEqual(["image:image/png", "image:image/png", LOST]);
		});

		it("takes the next read's answer when no read was cancelled", async () => {
			const { controller, images, exchange } = harness();
			exchange("", [[png]]);
			controller.handleInput(packet("type=read:status=EIO"));
			exchange("", [[png]]);
			exchange("", [[png, b64("new")]]);
			expect(await images[1]).toEqual({ type: "image", data: b64("new"), mimeType: "image/png" });
		});
	});

	it("does not take a late answer for a paste event", () => {
		const { controller, writes, pasted, exchange } = harness({ showIds: true });
		const png = b64("image/png");
		exchange("", [[png]]);
		const id = /:id=([\w.+-]+)/.exec(writes.at(-1)!)![1]!;
		controller.abandon();
		for (const status of ["OK", `DATA:mime=${png}`, "DONE"])
			controller.handleInput(packet(`type=read:status=${status}:id=${id}`));
		expect(writes).toHaveLength(1);
		expect(pasted).toEqual(["image:image/png"]);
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
});
