import type { ImageContent } from "@oh-my-pi/pi-ai";
import { OMP_RICHTEXT_MIME } from "../atoms/clipboard";

const OSC5522_PREFIX = "\x1b]5522;";
const OSC_TERMINATOR_ST = "\x1b\\";
const OSC_TERMINATOR_BEL = "\x07";
const PASTE_EVENT_NAME_BASE64 = Buffer.from("Paste event", "utf8").toString("base64");

const IMAGE_MIME_PRIORITY = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const TEXT_MIME_TYPE = "text/plain";
const HTML_MIME_TYPE = "text/html";
/** Kitty's "give me the list of available MIME types" sentinel — see `TARGETS_MIME` in `kitty/clipboard.py`. */
const MIME_LISTING_TARGET = ".";

type PasteReadKind = "image" | "text" | "html" | "richText";

export interface Osc5522Packet {
	metadata: Map<string, string>;
	payload: string;
}

interface PasteListingState {
	phase: "listing";
	mimes: string[];
	kittyDotPayload?: true;
	pw?: string;
	loc?: string;
}

interface PasteReadState {
	phase: "reading";
	kind: PasteReadKind;
	mimeType: string;
	chunks: string[];
	/** An image read's bytes, handed over (`pasteImage`) before they arrive: settled at DONE. */
	image?: PromiseWithResolvers<ImageContent | null>;
}

type PasteState = PasteListingState | PasteReadState;

export interface EnhancedPasteHandlers {
	write(data: string): void;
	pasteText(text: string): void;
	/**
	 * An image paste of `mimeType`, as soon as it is chosen: `image` settles once its bytes are in
	 * (`null` when none came), so its chip can show while they arrive.
	 */
	pasteImage(image: Promise<ImageContent | null>, mimeType: string): void | Promise<void>;
	/** Whether the paste lands where styled text goes (the composer): HTML on the clipboard is then read. */
	acceptsHtml(): boolean;
	/** A rich paste: the clipboard's HTML, styled text with its images (see `html-paste.ts`). */
	pasteHtml(html: string): void | Promise<void>;
	/** Structured clipboard fallback when HTML is not available. */
	pasteRichText?(json: string): void | Promise<void>;
	acceptsRichText?(): boolean;
	showStatus(message: string): void;
	/**
	 * Paste from the system clipboard when the terminal's regular clipboard listing offers no
	 * supported MIME type (e.g. macOS TIFF-only screenshots). Returns false
	 * when the system clipboard is unreachable (remote session), so the unsupported status shows.
	 */
	pasteNative(): boolean;
	/**
	 * Hold key and paste input while a completed paste waits behind an earlier one: `release` lets it
	 * through once the waiting paste has been handed over, and a paste whose hold the user cancelled
	 * (`signal` aborted, Esc or Ctrl+C) is dropped instead of landing after the input it let through.
	 */
	holdInput?(): { release(): void; readonly signal: AbortSignal };
}

export function isOsc5522Packet(data: string): boolean {
	return data.startsWith(OSC5522_PREFIX) && (data.endsWith(OSC_TERMINATOR_ST) || data.endsWith(OSC_TERMINATOR_BEL));
}

function decodeBase64Utf8(value: string): string | undefined {
	try {
		return Buffer.from(value, "base64").toString("utf8");
	} catch {
		return undefined;
	}
}

function parseMetadata(raw: string): Map<string, string> {
	const metadata = new Map<string, string>();
	for (const part of raw.split(":")) {
		const eq = part.indexOf("=");
		if (eq <= 0) continue;
		metadata.set(part.slice(0, eq), part.slice(eq + 1));
	}
	return metadata;
}

export function parseOsc5522Packet(data: string): Osc5522Packet | undefined {
	if (!isOsc5522Packet(data)) return undefined;
	const bodyEnd = data.endsWith(OSC_TERMINATOR_BEL) ? data.length - 1 : data.length - OSC_TERMINATOR_ST.length;
	const body = data.slice(OSC5522_PREFIX.length, bodyEnd);
	const separator = body.indexOf(";");
	const metadataRaw = separator === -1 ? body : body.slice(0, separator);
	const payload = separator === -1 ? "" : body.slice(separator + 1);
	return { metadata: parseMetadata(metadataRaw), payload };
}

/** Preserve a structured document before considering any standalone bitmap it also offers. */
function choosePasteMime(
	mimes: readonly string[],
	html: boolean,
	richText: boolean,
): { kind: PasteReadKind; mimeType: string } | undefined {
	if (richText && mimes.includes(OMP_RICHTEXT_MIME)) {
		return html && mimes.includes(HTML_MIME_TYPE)
			? { kind: "html", mimeType: HTML_MIME_TYPE }
			: { kind: "richText", mimeType: OMP_RICHTEXT_MIME };
	}
	for (const mimeType of IMAGE_MIME_PRIORITY) {
		if (mimes.includes(mimeType)) return { kind: "image", mimeType };
	}
	if (html && mimes.includes(HTML_MIME_TYPE)) return { kind: "html", mimeType: HTML_MIME_TYPE };
	return mimes.includes(TEXT_MIME_TYPE) ? { kind: "text", mimeType: TEXT_MIME_TYPE } : undefined;
}

export class EnhancedPasteController {
	#state: PasteState | undefined;
	#handlers: EnhancedPasteHandlers;
	/** The earliest completed paste still being placed (see {@link #deliver}). */
	#pending: Promise<void> | undefined;

	constructor(handlers: EnhancedPasteHandlers) {
		this.#handlers = handlers;
	}

	enable(): void {
		this.#handlers.write("\x1b[?5522h");
	}

	disable(): void {
		this.#handlers.write("\x1b[?5522l");
		this.#abandon();
	}

	/** Drop the paste in progress; an image already handed over gets none. */
	#abandon(): void {
		if (this.#state?.phase === "reading") this.#state.image?.resolve(null);
		this.#state = undefined;
	}

	handleInput(data: string): boolean {
		const packet = parseOsc5522Packet(data);
		if (!packet) return false;
		void this.#handlePacket(packet);
		return true;
	}

	async #handlePacket(packet: Osc5522Packet): Promise<void> {
		const type = packet.metadata.get("type");
		if (type !== "read") return;

		const status = packet.metadata.get("status");
		if (status === "OK") {
			this.#handleOk(packet);
			return;
		}
		if (status === "DATA") {
			this.#handleData(packet);
			return;
		}
		if (status === "DONE") {
			await this.#handleDone();
			return;
		}
		if (status) {
			this.#abandon();
			this.#handlers.showStatus(`Enhanced paste failed: ${status}`);
		}
	}

	#handleOk(packet: Osc5522Packet): void {
		if (this.#state?.phase === "reading") return;
		const loc = packet.metadata.get("loc");
		this.#state = {
			phase: "listing",
			mimes: [],
			pw: packet.metadata.get("pw"),
			loc: loc === "primary" ? loc : undefined,
		};
	}

	#handleData(packet: Osc5522Packet): void {
		const state = this.#state;
		if (!state) return;
		const encodedMime = packet.metadata.get("mime");
		if (!encodedMime) return;
		const mimeType = decodeBase64Utf8(encodedMime);
		if (!mimeType) return;

		if (state.phase === "listing") {
			// Kitty (as of writing) implements the "list available MIME types"
			// response shape by sending a single DATA packet with `mime="."` and
			// the available types packed into the payload as a whitespace-
			// separated list (see `fulfill_read_request` in
			// kovidgoyal/kitty:kitty/clipboard.py). The 5522-mode ancillary
			// spec instead encodes each type as its own DATA packet with an
			// empty payload. Support both — fall through to the per-packet
			// form when the dot sentinel has no payload, or when the packet
			// already names a concrete MIME type.
			if (mimeType === MIME_LISTING_TARGET) {
				if (!packet.payload) return;
				const listing = decodeBase64Utf8(packet.payload);
				if (!listing) return;
				state.kittyDotPayload = true;
				for (const candidate of listing.split(/\s+/)) {
					if (candidate && candidate !== MIME_LISTING_TARGET) state.mimes.push(candidate);
				}
				return;
			}
			state.mimes.push(mimeType);
			return;
		}

		if (state.mimeType === mimeType && packet.payload) {
			state.chunks.push(packet.payload);
		}
	}

	async #handleDone(): Promise<void> {
		const state = this.#state;
		if (!state) return;
		if (state.phase === "listing") {
			this.#finishListing(state);
			return;
		}
		this.#state = undefined;
		const bytes = Buffer.concat(state.chunks.map(chunk => Buffer.from(chunk, "base64")));
		if (bytes.byteLength === 0) {
			state.image?.resolve(null);
			this.#handlers.showStatus("Clipboard paste was empty");
			return;
		}
		if (state.kind === "text") {
			const text = bytes.toString("utf8");
			await this.#deliver(() => this.#handlers.pasteText(text));
			return;
		}
		if (state.kind === "html") {
			const html = bytes.toString("utf8");
			await this.#deliver(() => this.#handlers.pasteHtml(html));
			return;
		}
		if (state.kind === "richText") {
			const json = bytes.toString("utf8");
			await this.#deliver(() => this.#handlers.pasteRichText?.(json));
			return;
		}
		state.image?.resolve({ type: "image", data: bytes.toString("base64"), mimeType: state.mimeType });
	}

	/**
	 * Hand one completed paste over once every earlier one has been placed: an HTML paste awaits
	 * its image checks before it reserves any text or chips, and a later paste must not overtake it.
	 * With nothing pending the handover runs at once; a queued paste holds later input meanwhile, so
	 * keys typed after it land after it, and cancelling that hold drops it.
	 */
	#deliver(paste: () => void | Promise<void>): void | Promise<void> {
		const previous = this.#pending;
		let run: void | Promise<void>;
		if (previous) {
			const hold = this.#handlers.holdInput?.();
			run = previous.then(() => {
				try {
					if (!hold?.signal.aborted) return paste();
				} finally {
					hold?.release();
				}
			});
		} else {
			run = paste();
		}
		if (!(run instanceof Promise)) return;
		const settled = run.then(
			() => {},
			() => {},
		);
		this.#pending = settled;
		void settled.then(() => {
			if (this.#pending === settled) this.#pending = undefined;
		});
		return run;
	}

	#finishListing(state: PasteListingState): void {
		const selected = choosePasteMime(
			state.mimes,
			this.#handlers.acceptsHtml(),
			this.#handlers.acceptsRichText?.() ?? false,
		);
		if (!selected) {
			this.#state = undefined;
			// Native readers use the regular clipboard, not the terminal's primary selection.
			if (state.loc === "primary" || !this.#handlers.pasteNative()) {
				this.#handlers.showStatus("Clipboard paste has no supported text or image data");
			}
			return;
		}

		const reading: PasteReadState = {
			phase: "reading",
			kind: selected.kind,
			mimeType: selected.mimeType,
			chunks: [],
		};
		this.#state = reading;
		if (selected.kind === "image") {
			reading.image = Promise.withResolvers<ImageContent | null>();
			const image = reading.image.promise;
			void this.#deliver(() => {
				void this.#handlers.pasteImage(image, selected.mimeType);
			});
		}

		const encodedMime = Buffer.from(selected.mimeType, "utf8").toString("base64");
		const metadata = ["type=read"];
		if (state.loc) metadata.push(`loc=${state.loc}`);
		if (state.pw) {
			metadata.push(`pw=${state.pw}`, `name=${PASTE_EVENT_NAME_BASE64}`);
		}
		if (state.kittyDotPayload) {
			this.#handlers.write(`${OSC5522_PREFIX}${metadata.join(":")};${encodedMime}${OSC_TERMINATOR_BEL}`);
			return;
		}
		metadata.push(`mime=${encodedMime}`);
		this.#handlers.write(`${OSC5522_PREFIX}${metadata.join(":")}${OSC_TERMINATOR_BEL}`);
	}
}
