import type { ImageContent } from "@oh-my-pi/pi-ai";
import { OMP_RICHTEXT_MIME } from "../atoms/clipboard";

const OSC5522_PREFIX = "\x1b]5522;";
const OSC_TERMINATOR_ST = "\x1b\\";
const OSC_TERMINATOR_BEL = "\x07";
const PASTE_EVENT_NAME_BASE64 = Buffer.from("Paste event", "utf8").toString("base64");

/** A read that stays silent this long is abandoned, so the paste after it can go on. Every reply packet restarts it. */
export const PASTE_READ_TIMEOUT_MS = 10_000;
/** Paste events kept waiting behind a read; one more drops the oldest. */
export const MAX_QUEUED_PASTES = 4;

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
	/** Sent as `id` on the read: a terminal that echoes it tags every reply packet with it. */
	id: string;
	kind: PasteReadKind;
	mimeType: string;
	chunks: string[];
	/** An image read's bytes, handed over (`pasteImage`) before they arrive: settled at DONE. */
	image?: PromiseWithResolvers<ImageContent | null>;
	/**
	 * The passwordless OK of a terminal not known to tag its replies, still open: the reply's, or a paste
	 * event's. Its packets are kept aside. Reply data shows it was the reply's, a DONE after listed types
	 * shows it was a paste event, which then waits its turn.
	 */
	tentative?: PasteListingState;
	/**
	 * Paste events closed meanwhile on a terminal not known to tag its replies. An empty reply that lists
	 * its own type looks like one, so they wait: a tagged reply or a reply with data shows them real,
	 * the read ending without data drops them.
	 */
	aside?: PasteListingState[];
}

/**
 * A read given up on a terminal not known to tag its replies: the reply may still arrive, untagged, and
 * would be taken for the next read's. Nothing is read until it is over (DONE, an error or silence).
 */
interface PasteAbandonedState {
	phase: "abandoned";
	id: string;
}

type PasteState = PasteListingState | PasteReadState | PasteAbandonedState;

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

export interface EnhancedPasteOptions {
	/** Silence that ends a read or an open listing (default `PASTE_READ_TIMEOUT_MS`). */
	readTimeoutMs?: number;
}

/**
 * Reads pastes from a terminal speaking OSC 5522. A paste event (OK, DATA..., DONE) lists the types on
 * offer, and a read answers with the data. One read is in flight at a time and later events wait. Only
 * the reads are sequenced: a handler that is still working never holds a read back.
 *
 * The read carries an `id`. Tern echoes it on every packet of the reply, OK, DATA, DONE and errors alike
 * (checked against Tern 0.9.42), and a paste event never has one. So:
 * - a packet with an `id` is the reply to the read with that `id`, and with any other `id` it is the late
 *   reply to a read already given up, which is ignored;
 * - once a reply has come back tagged, a packet without an `id` belongs to a paste event, `pw` or not.
 * - until then the terminal may not echo the `id`, and the reply's OK is told from a paste event's by its
 *   missing `pw`. A passwordless OK in that window may be either: its packets are kept aside (`tentative`).
 *   A DONE after listed types closes a paste event, a DONE with none is the reply's (an empty read), and
 *   reply data shows the OK was the reply's. An empty reply that lists its own type is taken for a paste
 *   event, and the read timeout ends it. A read of such a terminal that gives up is waited out (see
 *   `PasteAbandonedState`) rather than skipped.
 * Each listing is written in one piece, so only one is open at a time.
 */
export class EnhancedPasteController {
	#state: PasteState | undefined;
	/** A paste event listing while the controller is busy with another paste. */
	#incoming: PasteListingState | undefined;
	#queued: PasteListingState[] = [];
	#nextReadId = 1;
	/** Whether the terminal has tagged a reply with the read's `id`: its untagged packets are paste events. */
	#echoesReadId = false;
	#readTimer: Timer | undefined;
	#incomingTimer: Timer | undefined;
	#handlers: EnhancedPasteHandlers;
	#readTimeoutMs: number;

	constructor(handlers: EnhancedPasteHandlers, options: EnhancedPasteOptions = {}) {
		this.#handlers = handlers;
		this.#readTimeoutMs = options.readTimeoutMs ?? PASTE_READ_TIMEOUT_MS;
	}

	enable(): void {
		this.#handlers.write("\x1b[?5522h");
	}

	disable(): void {
		this.#handlers.write("\x1b[?5522l");
		this.#abandon();
	}

	/** Drop the paste in progress and every paste waiting; an image already handed over gets none. */
	#abandon(): void {
		this.#endRead();
		this.#state = undefined;
		this.#dropIncoming();
		this.#queued.length = 0;
	}

	/** Forget a listing that never got its DONE. */
	#dropIncoming(): void {
		clearTimeout(this.#incomingTimer);
		this.#incomingTimer = undefined;
		this.#incoming = undefined;
	}

	#startIncoming(listing: PasteListingState): void {
		this.#incoming = listing;
		this.#restartIncomingTimer(listing);
	}

	#restartIncomingTimer(listing: PasteListingState): void {
		clearTimeout(this.#incomingTimer);
		this.#incomingTimer = setTimeout(() => {
			if (this.#incoming === listing) this.#dropIncoming();
		}, this.#readTimeoutMs);
		this.#incomingTimer.unref?.();
	}

	/** (Re)start the wait for the next reply packet of the read in flight, or of the one being waited out. */
	#restartReadTimer(state: PasteReadState | PasteAbandonedState): void {
		clearTimeout(this.#readTimer);
		this.#readTimer = setTimeout(() => {
			if (this.#state !== state) return;
			if (state.phase === "reading") this.#giveUp(state);
			else this.#release();
		}, this.#readTimeoutMs);
		this.#readTimer.unref?.();
	}

	/** Stop waiting for the read in flight; an image already handed over gets none. */
	#endRead(): void {
		clearTimeout(this.#readTimer);
		this.#readTimer = undefined;
		if (this.#state?.phase === "reading") {
			this.#state.image?.resolve(null);
			this.#state = undefined;
		} else if (this.#state?.phase === "abandoned") {
			this.#state = undefined;
		}
	}

	/** A read with no reply for too long: the next paste goes on, once a late untagged reply cannot be taken for its own. */
	#giveUp(reading: PasteReadState): void {
		this.#endRead();
		this.#handlers.showStatus("Clipboard paste timed out");
		if (this.#echoesReadId) {
			this.#readQueued();
			return;
		}
		const abandoned: PasteAbandonedState = { phase: "abandoned", id: reading.id };
		this.#state = abandoned;
		this.#restartReadTimer(abandoned);
	}

	/** The abandoned read is over: read the next paste. */
	#release(): void {
		this.#endRead();
		this.#readQueued();
	}

	handleInput(data: string): boolean {
		const packet = parseOsc5522Packet(data);
		if (!packet) return false;
		void this.#handlePacket(packet);
		return true;
	}

	/**
	 * What a reply packet tagged `id` belongs to: the read in flight (`true`), or nothing (`false`). It
	 * proves the terminal tags its replies, and ends the wait for an abandoned read it answers.
	 */
	#matchTagged(id: string): boolean {
		const issued = /^omp-(\d+)$/.exec(id);
		if (issued && Number(issued[1]) < this.#nextReadId) this.#learnEcho();
		const state = this.#state;
		if (state?.phase !== "reading" && state?.phase !== "abandoned") return false;
		if (state.id !== id) return false;
		if (state.phase === "abandoned") {
			this.#release();
			return false;
		}
		return true;
	}

	/** A reply carried the `id` of a read this controller sent: the terminal tags its replies. */
	#learnEcho(): void {
		if (this.#echoesReadId) return;
		this.#echoesReadId = true;
		const state = this.#state;
		if (state?.phase !== "reading") return;
		// What was kept aside was paste events, not the reply.
		this.#flushAside(state);
		if (!state.tentative) return;
		const listing = state.tentative;
		state.tentative = undefined;
		this.#startIncoming(listing);
	}

	#flushAside(state: PasteReadState): void {
		for (const listing of state.aside ?? []) this.#enqueue(listing);
		state.aside = undefined;
	}

	/** Where a DATA or DONE packet belongs: the read in flight, the listing being received, or nowhere. */
	#route(id: string | undefined): "reply" | "incoming" | "state" | "abandoned" | undefined {
		if (id !== undefined) return this.#matchTagged(id) ? "reply" : undefined;
		if (this.#incoming) return "incoming";
		const phase = this.#state?.phase;
		if (phase === "abandoned") return "abandoned";
		if (phase === "listing" || (phase === "reading" && !this.#echoesReadId)) return "state";
		return undefined;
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
			await this.#handleDone(packet);
			return;
		}
		if (status) this.#handleError(packet, status);
	}

	#handleOk(packet: Osc5522Packet): void {
		// An OK with an `id` opens the reply to a read (ours or one given up): nothing to start.
		const id = packet.metadata.get("id") || undefined;
		if (id !== undefined) {
			if (this.#matchTagged(id) && this.#state?.phase === "reading") this.#restartReadTimer(this.#state);
			return;
		}
		const loc = packet.metadata.get("loc");
		const pw = packet.metadata.get("pw") || undefined;
		const listing: PasteListingState = {
			phase: "listing",
			mimes: [],
			pw,
			loc: loc === "primary" ? loc : undefined,
		};
		const state = this.#state;
		if (state?.phase === "reading" || state?.phase === "abandoned") {
			// Not known to tag its replies, a terminal's passwordless OK may be the reply's.
			if (!pw && !this.#echoesReadId) {
				if (state.phase === "reading") state.tentative = listing;
				this.#restartReadTimer(state);
			} else this.#startIncoming(listing);
			return;
		}
		// A listing still open while nothing is in flight never got its DONE.
		this.#dropIncoming();
		this.#state = listing;
	}

	#handleData(packet: Osc5522Packet): void {
		const target = this.#route(packet.metadata.get("id") || undefined);
		const state = target === "incoming" ? this.#incoming : target ? this.#state : undefined;
		if (!state) return;
		if (state.phase === "abandoned") {
			this.#restartReadTimer(state);
			return;
		}
		if (state.phase === "reading") this.#restartReadTimer(state);
		else if (target === "incoming") this.#restartIncomingTimer(state);
		const encodedMime = packet.metadata.get("mime");
		if (!encodedMime) return;
		const mimeType = decodeBase64Utf8(encodedMime);
		if (!mimeType) return;

		if (state.phase === "listing") {
			this.#addToListing(state, mimeType, packet.payload);
			return;
		}
		if (state.tentative && (!packet.payload || mimeType === MIME_LISTING_TARGET)) {
			this.#addToListing(state.tentative, mimeType, packet.payload);
			return;
		}
		// Data of the read: the OK kept aside was its reply's.
		if (packet.payload) state.tentative = undefined;
		if (state.mimeType === mimeType && packet.payload) {
			state.chunks.push(packet.payload);
		}
	}

	#addToListing(state: PasteListingState, mimeType: string, payload: string): void {
		// Kitty (as of writing) implements the "list available MIME types"
		// response shape by sending a single DATA packet with `mime="."` and
		// the available types packed into the payload as a whitespace-
		// separated list (see `fulfill_read_request` in
		// kovidgoyal/kitty:kitty/clipboard.py). The 5522-mode ancillary
		// spec instead encodes each type as its own DATA packet with an
		// empty payload. Support both - fall through to the per-packet
		// form when the dot sentinel has no payload, or when the packet
		// already names a concrete MIME type.
		if (mimeType === MIME_LISTING_TARGET) {
			if (!payload) return;
			const listing = decodeBase64Utf8(payload);
			if (!listing) return;
			state.kittyDotPayload = true;
			for (const candidate of listing.split(/\s+/)) {
				if (candidate && candidate !== MIME_LISTING_TARGET) state.mimes.push(candidate);
			}
			return;
		}
		state.mimes.push(mimeType);
	}

	async #handleDone(packet: Osc5522Packet): Promise<void> {
		const target = this.#route(packet.metadata.get("id") || undefined);
		if (target === "incoming") {
			const listing = this.#incoming;
			this.#dropIncoming();
			if (listing) this.#enqueue(listing);
			this.#readQueued();
			return;
		}
		const state = target ? this.#state : undefined;
		if (!state) return;
		if (state.phase === "listing") {
			this.#finishListing(state);
			return;
		}
		if (state.phase === "abandoned") {
			this.#release();
			return;
		}
		// A DONE that closes a paste event listed meanwhile does not end the read.
		const closed = state.tentative;
		state.tentative = undefined;
		if (closed && closed.mimes.length > 0 && state.chunks.length === 0) {
			(state.aside ??= []).push(closed);
			this.#restartReadTimer(state);
			return;
		}
		clearTimeout(this.#readTimer);
		this.#readTimer = undefined;
		this.#state = undefined;
		if (state.chunks.length > 0) this.#flushAside(state);
		let pending: void | Promise<void>;
		try {
			pending = this.#deliver(state);
		} finally {
			// The next read goes ahead of a handler that is still working (a prompt may wait on the user).
			this.#readQueued();
		}
		await pending;
	}

	/** An error ends the read, or the paste event, it answers and nothing else: the pastes waiting go on. */
	#handleError(packet: Osc5522Packet, status: string): void {
		const target = this.#route(packet.metadata.get("id") || undefined);
		if (target === "abandoned") {
			this.#release();
			return;
		}
		if (target === "incoming") {
			this.#dropIncoming();
			this.#handlers.showStatus(`Enhanced paste failed: ${status}`);
			return;
		}
		if (target) this.#fail(`Enhanced paste failed: ${status}`);
	}

	#fail(message: string): void {
		this.#endRead();
		if (this.#state?.phase === "listing") this.#state = undefined;
		this.#handlers.showStatus(message);
		this.#readQueued();
	}

	#enqueue(listing: PasteListingState): void {
		if (this.#queued.length >= MAX_QUEUED_PASTES) {
			this.#queued.shift();
			this.#handlers.showStatus("Too many pastes waiting: dropped the oldest");
		}
		this.#queued.push(listing);
	}

	/** Start the next waiting paste once nothing is in flight. */
	#readQueued(): void {
		while (!this.#state) {
			const next = this.#queued.shift();
			if (!next) return;
			this.#finishListing(next);
		}
	}

	#deliver(state: PasteReadState): void | Promise<void> {
		const bytes = Buffer.concat(state.chunks.map(chunk => Buffer.from(chunk, "base64")));
		if (bytes.byteLength === 0) {
			state.image?.resolve(null);
			this.#handlers.showStatus("Clipboard paste was empty");
			return;
		}
		if (state.kind === "text") {
			this.#handlers.pasteText(bytes.toString("utf8"));
			return;
		}
		if (state.kind === "html") {
			return this.#handlers.pasteHtml(bytes.toString("utf8"));
		}
		if (state.kind === "richText") {
			return this.#handlers.pasteRichText?.(bytes.toString("utf8"));
		}
		state.image?.resolve({ type: "image", data: bytes.toString("base64"), mimeType: state.mimeType });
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
			id: `omp-${this.#nextReadId++}`,
			kind: selected.kind,
			mimeType: selected.mimeType,
			chunks: [],
		};
		this.#state = reading;
		this.#restartReadTimer(reading);
		if (selected.kind === "image") {
			reading.image = Promise.withResolvers<ImageContent | null>();
			void this.#handlers.pasteImage(reading.image.promise, selected.mimeType);
		}

		const encodedMime = Buffer.from(selected.mimeType, "utf8").toString("base64");
		const metadata = ["type=read", `id=${reading.id}`];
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
