import { afterEach, describe, expect, it, vi } from "bun:test";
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
function harness(
	options: {
		acceptsHtml?: boolean;
		nativeAvailable?: boolean;
		readTimeoutMs?: number;
		htmlGate?: Promise<void>;
	} = {},
) {
	const writes: string[] = [];
	const pasted: string[] = [];
	const images: Promise<ImageContent | null>[] = [];
	const controller = new EnhancedPasteController(
		{
			write: data => writes.push(data),
			pasteText: text => pasted.push(`text:${text}`),
			pasteImage: (image, mimeType) => {
				pasted.push(`image:${mimeType}`);
				images.push(image);
			},
			acceptsHtml: () => options.acceptsHtml ?? false,
			pasteHtml: html => {
				pasted.push(`html:${html}`);
				return options.htmlGate;
			},
			showStatus: message => pasted.push(`status:${message}`),
			pasteNative: () => {
				pasted.push("native");
				return options.nativeAvailable ?? false;
			},
		},
		{ readTimeoutMs: options.readTimeoutMs },
	);
	/** Feeds one OK → DATA… → DONE exchange; `head` extends the OK packet's metadata. */
	const exchange = (head: string, data: Array<[mime: string, payload?: string]>) => {
		const handled = [controller.handleInput(packet(`type=read:status=OK${head}`))];
		for (const [mime, payload] of data)
			handled.push(controller.handleInput(packet(`type=read:status=DATA:mime=${mime}`, payload)));
		handled.push(controller.handleInput(packet("type=read:status=DONE")));
		return handled;
	};
	const reply = (id: string, data: Array<[mime: string, payload?: string]>) => {
		controller.handleInput(packet(`type=read:status=OK:id=${id}`));
		for (const [mime, payload] of data)
			controller.handleInput(packet(`type=read:status=DATA:id=${id}:mime=${mime}`, payload));
		controller.handleInput(packet(`type=read:status=DONE:id=${id}`));
	};
	return { controller, writes, pasted, images, exchange, reply };
}

describe("EnhancedPasteController", () => {
	it("hands an image paste over as soon as it is chosen, its bytes once they are in", async () => {
		const { controller, writes, pasted, images, exchange } = harness();
		controller.enable();
		expect(writes).toEqual(["\x1b[?5522h"]);

		const imageMime = b64("image/png");
		const password = b64("secret123");
		exchange(`:pw=${password}`, [[b64("text/plain")], [imageMime]]);
		expect(writes.at(-1)).toBe(`${OSC}type=read:id=omp-1:pw=${password}:name=${PASTE_EVENT}:mime=${imageMime}${BEL}`);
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
		expect(writes).toEqual([
			`${OSC}type=read:id=omp-1:loc=primary:pw=${password}:name=${PASTE_EVENT}:mime=${textMime}${BEL}`,
		]);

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

	describe("a paste event while a read is in flight", () => {
		const textMime = b64("text/plain");
		const readFor = (id: string, password?: string, mime = textMime) =>
			password === undefined
				? `${OSC}type=read:id=${id}:mime=${mime}${BEL}`
				: `${OSC}type=read:id=${id}:pw=${password}:name=${PASTE_EVENT}:mime=${mime}${BEL}`;
		const listText = (
			exchange: (head: string, data: Array<[mime: string, payload?: string]>) => boolean[],
			password: string,
		) => exchange(`:pw=${password}`, [[textMime]]);

		afterEach(() => {
			vi.useRealTimers();
		});

		it("waits its turn and is read after the first paste", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			controller.enable();

			listText(exchange, "pw1");
			listText(exchange, "pw2");
			reply("omp-1", [[textMime, b64("one")]]);
			expect(pasted).toEqual(["text:one"]);
			expect(writes.slice(1)).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);

			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["text:one", "text:two"]);
			expect(writes).toHaveLength(3);
		});

		it("waits its turn without a password once the terminal is known to tag its replies", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			exchange("", [[textMime]]);
			controller.handleInput(packet("type=read:status=OK:id=omp-1"));
			exchange("", [[textMime]]);
			expect(pasted).toEqual([]);
			expect(writes).toEqual([readFor("omp-1")]);

			controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${textMime}`, b64("one")));
			controller.handleInput(packet("type=read:status=DONE:id=omp-1"));
			expect(pasted).toEqual(["text:one"]);
			expect(writes).toEqual([readFor("omp-1"), readFor("omp-2")]);

			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["text:one", "text:two"]);
		});

		it("is told apart from the reply packets written around and inside its listing", () => {
			const { controller, writes, pasted, reply } = harness();
			listTextInline(controller, "pw1");
			controller.handleInput(packet(`type=read:status=OK:id=omp-1`));
			controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${textMime}`, b64("on")));
			controller.handleInput(packet(`type=read:status=OK:pw=pw2`));
			controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${textMime}`, b64("e")));
			controller.handleInput(packet(`type=read:status=DATA:mime=${textMime}`));
			controller.handleInput(packet(`type=read:status=DONE:id=omp-1`));
			expect(pasted).toEqual(["text:one"]);
			controller.handleInput(packet("type=read:status=DONE"));
			expect(writes.at(-1)).toBe(readFor("omp-2", "pw2"));
			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["text:one", "text:two"]);

			function listTextInline(c: typeof controller, password: string) {
				c.handleInput(packet(`type=read:status=OK:pw=${password}`));
				c.handleInput(packet(`type=read:status=DATA:mime=${textMime}`));
				c.handleInput(packet("type=read:status=DONE"));
			}
		});

		it("is not lost when the read in flight fails", () => {
			const { controller, writes, pasted, exchange } = harness();
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			controller.handleInput(packet("type=read:status=EPERM:id=omp-1"));
			expect(pasted).toEqual(["status:Enhanced paste failed: EPERM"]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);
		});

		it("keeps the first read going when a passwordless paste event arrives before its tagged reply", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			exchange("", [[textMime]]);
			exchange("", [[textMime]]);
			expect(pasted).toEqual([]);
			controller.handleInput(packet("type=read:status=OK:id=omp-1"));
			controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${textMime}`, b64("one")));
			controller.handleInput(packet("type=read:status=DONE:id=omp-1"));
			expect(pasted).toEqual(["text:one"]);
			expect(writes).toEqual([readFor("omp-1"), readFor("omp-2")]);

			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["text:one", "text:two"]);
		});

		it("reports an empty reply at once on a terminal that never tags its replies", () => {
			const { controller, writes, pasted, exchange } = harness();
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			controller.handleInput(packet("type=read:status=OK"));
			controller.handleInput(packet("type=read:status=DONE"));
			expect(pasted).toEqual(["status:Clipboard paste was empty"]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);
		});

		it("starts no read for an empty reply that lists its own type on a terminal that never tags", () => {
			vi.useFakeTimers();
			const { controller, writes, pasted, exchange } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			exchange("", [[textMime]]);
			vi.advanceTimersByTime(200);
			expect(pasted).toEqual(["status:Clipboard paste timed out"]);
			expect(writes).toEqual([readFor("omp-1", "pw1")]);
			expect(controller.handleInput(packet("type=read:status=DONE"))).toBe(true);
			expect(writes).toHaveLength(1);
		});

		it("keeps every passwordless paste event that arrives before the first tagged reply", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			exchange("", [[textMime]]);
			exchange("", [[textMime]]);
			exchange("", [[textMime]]);
			reply("omp-1", [[textMime, b64("one")]]);
			reply("omp-2", [[textMime, b64("two")]]);
			reply("omp-3", [[textMime, b64("three")]]);
			expect(pasted).toEqual(["text:one", "text:two", "text:three"]);
			expect(writes).toEqual([readFor("omp-1"), readFor("omp-2"), readFor("omp-3")]);
			expect(controller.handleInput(packet("type=read:status=DONE"))).toBe(true);
		});

		it("drops the oldest waiting passwordless paste event once too many arrive before the first tagged reply", () => {
			const { writes, pasted, exchange, reply } = harness();
			for (let n = 1; n <= 6; n++) exchange("", [[textMime]]);
			expect(pasted).toEqual(["status:Too many pastes waiting: dropped the oldest"]);

			for (let n = 1; n <= 5; n++) reply(`omp-${n}`, [[textMime, b64(`paste${n}`)]]);
			expect(pasted.slice(1)).toEqual(["text:paste1", "text:paste2", "text:paste3", "text:paste4", "text:paste5"]);
			expect(writes).toEqual([1, 2, 3, 4, 5].map(n => readFor(`omp-${n}`)));
		});

		it("gives up on a read that never answers even while passwordless paste events keep arriving", () => {
			vi.useFakeTimers();
			const { pasted, exchange } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			vi.advanceTimersByTime(30);
			exchange("", [[textMime]]);
			vi.advanceTimersByTime(30);
			expect(pasted).toEqual(["status:Clipboard paste timed out"]);
		});

		it("still reads a later paste event with a password after the read ahead of it timed out", () => {
			vi.useFakeTimers();
			const { writes, exchange } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			exchange("", [[textMime]]);
			listText(exchange, "pw3");
			vi.advanceTimersByTime(41);
			vi.advanceTimersByTime(41);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw3")]);
		});

		it("still reads a passwordless dot listing after the read ahead of it timed out", () => {
			vi.useFakeTimers();
			const { writes, exchange } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			exchange("", [[DOT, b64("text/plain\n")]]);
			vi.advanceTimersByTime(40);
			vi.advanceTimersByTime(40);
			expect(writes).toEqual([readFor("omp-1", "pw1"), `${OSC}type=read:id=omp-2;${textMime}${BEL}`]);
		});

		it("still reads a later paste event with a password after an empty reply that ended the read ahead of it", () => {
			const { controller, writes, pasted, exchange } = harness();
			listText(exchange, "pw1");
			exchange("", [[textMime]]);
			listText(exchange, "pw3");
			controller.handleInput(packet("type=read:status=OK"));
			controller.handleInput(packet("type=read:status=DONE"));
			expect(pasted).toEqual(["status:Clipboard paste was empty"]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw3")]);
		});

		it("reads a passwordless paste event ahead of a later one with a password, in arrival order", () => {
			const { writes, exchange, reply } = harness();
			listText(exchange, "pw1");
			exchange("", [[textMime]]);
			listText(exchange, "pw3");
			reply("omp-1", [[textMime, b64("one")]]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2")]);

			reply("omp-2", [[textMime, b64("two")]]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2"), readFor("omp-3", "pw3")]);
		});

		it("leaves a tagged read alone when an untagged error ends a paste event waiting behind it", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw1");
			reply("omp-1", [[textMime, b64("one")]]);
			listText(exchange, "pw2");
			controller.handleInput(packet("type=read:status=OK:pw=pw3"));
			controller.handleInput(packet("type=read:status=EIO"));
			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["text:one", "status:Enhanced paste failed: EIO", "text:two"]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);

			controller.handleInput(packet(`type=read:status=DATA:mime=${textMime}`));
			controller.handleInput(packet("type=read:status=DONE"));
			expect(writes).toHaveLength(2);
		});

		it("keeps waiting out an abandoned read when an untagged error ends a paste event waiting behind it", () => {
			vi.useFakeTimers();
			const { controller, writes, pasted, exchange } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			vi.advanceTimersByTime(40);
			controller.handleInput(packet("type=read:status=OK:pw=pw3"));
			controller.handleInput(packet("type=read:status=EIO"));
			expect(pasted).toEqual(["status:Clipboard paste timed out", "status:Enhanced paste failed: EIO"]);
			expect(writes).toEqual([readFor("omp-1", "pw1")]);
		});

		it("knows the terminal tags its replies from a tagged error", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw1");
			controller.handleInput(packet("type=read:status=EPERM:id=omp-1"));
			listText(exchange, "pw2");
			exchange("", [[textMime]]);
			expect(pasted).toEqual(["status:Enhanced paste failed: EPERM"]);
			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["status:Enhanced paste failed: EPERM", "text:two"]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2"), readFor("omp-3")]);
		});

		it("gives up once the refreshed deadline passes without a packet", () => {
			vi.useFakeTimers();
			const { controller, pasted, exchange } = harness({ readTimeoutMs: 60 });
			listText(exchange, "pw1");
			controller.handleInput(packet("type=read:status=OK:id=omp-1"));
			vi.advanceTimersByTime(40);
			controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${textMime}`, b64("a")));
			vi.advanceTimersByTime(59);
			expect(pasted).toEqual([]);
			vi.advanceTimersByTime(1);
			expect(pasted).toEqual(["status:Clipboard paste timed out"]);
		});

		it("gives up on a read that never answers, then reads the next paste once its tagged late reply shows the terminal tags", () => {
			vi.useFakeTimers();
			const { writes, pasted, exchange, reply } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			vi.advanceTimersByTime(39);
			expect(pasted).toEqual([]);
			vi.advanceTimersByTime(1);
			expect(pasted).toEqual(["status:Clipboard paste timed out"]);

			reply("omp-1", [[textMime, b64("late")]]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);
			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["status:Clipboard paste timed out", "text:two"]);
		});

		it("does not paste the late untagged reply of an abandoned read as the next paste", () => {
			vi.useFakeTimers();
			const { controller, writes, pasted, exchange } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			vi.advanceTimersByTime(40);
			expect(pasted).toEqual(["status:Clipboard paste timed out"]);
			expect(writes).toEqual([readFor("omp-1", "pw1")]);

			controller.handleInput(packet("type=read:status=OK"));
			controller.handleInput(packet(`type=read:status=DATA:mime=${textMime}`, b64("from read one")));
			controller.handleInput(packet("type=read:status=DONE"));
			expect(pasted).toEqual(["status:Clipboard paste timed out"]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);

			exchange("", [[textMime, b64("from read two")]]);
			expect(pasted).toEqual(["status:Clipboard paste timed out", "text:from read two"]);
		});

		it("reads the next paste once an abandoned read stays silent for another timeout", () => {
			vi.useFakeTimers();
			const { controller, writes, exchange } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			vi.advanceTimersByTime(40);
			vi.advanceTimersByTime(30);
			controller.handleInput(packet(`type=read:status=DATA:mime=${textMime}`, b64("straggler")));
			vi.advanceTimersByTime(30);
			expect(writes).toEqual([readFor("omp-1", "pw1")]);
			vi.advanceTimersByTime(10);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);
		});

		it("keeps waiting while reply packets keep coming, however long the whole read takes", () => {
			vi.useFakeTimers();
			const { controller, writes, pasted, exchange } = harness({ readTimeoutMs: 60 });
			listText(exchange, "pw1");
			controller.handleInput(packet("type=read:status=OK:id=omp-1"));
			for (const chunk of ["a", "b", "c", "d", "e"]) {
				vi.advanceTimersByTime(40);
				controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${textMime}`, b64(chunk)));
			}
			expect(pasted).toEqual([]);
			controller.handleInput(packet("type=read:status=DONE:id=omp-1"));
			expect(pasted).toEqual(["text:abcde"]);
			expect(writes).toHaveLength(1);

			vi.advanceTimersByTime(120);
			expect(pasted).toEqual(["text:abcde"]);
		});

		it("forgets a listing that never got its DONE once the read it waited behind is over", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw1");
			controller.handleInput(packet("type=read:status=OK:pw=pw2"));
			controller.handleInput(packet(`type=read:status=DATA:mime=${textMime}`));
			reply("omp-1", [[textMime, b64("one")]]);
			expect(pasted).toEqual(["text:one"]);

			listText(exchange, "pw3");
			expect(writes.at(-1)).toBe(readFor("omp-2", "pw3"));
			reply("omp-2", [[textMime, b64("three")]]);
			expect(pasted).toEqual(["text:one", "text:three"]);
			expect(writes).toHaveLength(2);
		});

		it("shows no timeout and starts no read once disable dropped the read in flight", () => {
			vi.useFakeTimers();
			const { controller, writes, pasted, exchange } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			controller.disable();
			vi.advanceTimersByTime(200);
			expect(pasted).toEqual([]);
			expect(writes.filter(w => w.includes("type=read"))).toEqual([readFor("omp-1", "pw1")]);
		});

		it("shows no failure for a stray error while nothing is being read", () => {
			const { controller, pasted } = harness();
			controller.handleInput(packet("type=read:status=EPERM"));
			expect(pasted).toEqual([]);
		});

		it("drops the oldest waiting paste once too many wait", () => {
			const { writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw0");
			for (const n of [1, 2, 3, 4, 5]) listText(exchange, `pw${n}`);
			expect(pasted).toEqual(["status:Too many pastes waiting: dropped the oldest"]);

			reply("omp-1", [[textMime, b64("a")]]);
			expect(writes.at(-1)).toBe(readFor("omp-2", "pw2"));
		});

		it("skips a waiting paste with nothing to read and carries on with the next", () => {
			const { writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw1");
			exchange(`:pw=pw2`, [[b64("image/tiff")]]);
			listText(exchange, "pw3");
			reply("omp-1", [[textMime, b64("one")]]);
			expect(pasted).toEqual(["text:one", "native", "status:Clipboard paste has no supported text or image data"]);
			expect(writes.at(-1)).toBe(readFor("omp-2", "pw3"));
		});

		it("is read while the handler of the paste before it is still working", () => {
			const htmlGate = Promise.withResolvers<void>();
			const { writes, pasted, exchange, reply } = harness({ acceptsHtml: true, htmlGate: htmlGate.promise });
			const htmlMime = b64("text/html");
			exchange(":pw=pw1", [[htmlMime]]);
			listText(exchange, "pw2");
			reply("omp-1", [[htmlMime, b64("<b>x</b>")]]);
			expect(pasted).toEqual(["html:<b>x</b>"]);
			expect(writes).toEqual([readFor("omp-1", "pw1", htmlMime), readFor("omp-2", "pw2")]);
			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["html:<b>x</b>", "text:two"]);
			htmlGate.resolve();
		});

		it("is dropped, with the paste in flight, by disable", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			controller.disable();
			reply("omp-1", [[textMime, b64("one")]]);
			expect(pasted).toEqual([]);
			expect(writes.filter(w => w.includes("type=read"))).toEqual([readFor("omp-1", "pw1")]);
		});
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
		expect(writes.at(-1)).toBe(`${OSC}type=read:id=omp-1:pw=${password}:name=${PASTE_EVENT};${textMime}${BEL}`);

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
		expect(writes.at(-1)).toBe(`${OSC}type=read:id=omp-1;${b64(mime)}${BEL}`);
		if (mime === "image/png") return;

		const body = acceptsHtml ? "<b>hi</b>" : "hi";
		exchange("", [[b64(mime), b64(body)]]);
		expect(pasted).toEqual([acceptsHtml ? "html:<b>hi</b>" : "text:hi"]);
	});
});
