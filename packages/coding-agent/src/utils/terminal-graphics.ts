import type * as Zlib from "node:zlib";
import type { ImageContent } from "@oh-my-pi/pi-ai";

let zlibCache: typeof Zlib | undefined;
function inflateSync(buf: Zlib.InputType, options?: Zlib.ZlibOptions): Buffer {
	if (!zlibCache) zlibCache = require("node:zlib") as typeof Zlib;
	return zlibCache.inflateSync(buf, options);
}
import { decodeSixelToPngAsync } from "@oh-my-pi/pi-natives";
import { MAX_IMAGE_INPUT_BYTES } from "./image-input";
import { convertImageToPng } from "./png-conversion";
import { encodeRawPng, PNG_SIGNATURE } from "@oh-my-pi/pi-utils/png-encode";

const ESC = "\x1b";
const KITTY_CHUNK_BYTES = 3072;
const MAX_IMAGE_COUNT = 32;
const MAX_IMAGE_PIXELS = 4 * 1024 * 1024;
const MAX_IMAGE_EDGE = 8192;
const MAX_TOTAL_IMAGE_BYTES = 40 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_INPUT_BYTES / 3) * 4;
const MAX_FRAME_CHARS = MAX_BASE64_CHARS + 4096;
const MAX_FRAME_PARTS = 8192;
const MAX_KITTY_CHUNKS = 8192;
const MAX_SIXEL_CHARS = MAX_IMAGE_INPUT_BYTES;
/** Any byte sequence that can start (or begin to start) a Kitty APC or sixel DCS frame. */
const GRAPHICS_INTRODUCER = /\x1b[_P]|[\x90\x9f]/u;

type FrameKind = "kitty" | "sixel";
type ParserMode = "ground" | FrameKind | "discard";

interface KittyTransfer {
	accepted: boolean;
	format: number;
	width?: number;
	height?: number;
	compression?: string;
	parts: string[];
	base64Chars: number;
}

type EncodedImage =
	| { kind: "kitty"; format: number; width?: number; height?: number; compression?: string; base64: string }
	| { kind: "sixel"; bytes: Uint8Array };

/**
 * Incrementally removes terminal image control strings from subprocess output
 * and retains their images independently of the text sink's truncation policy.
 * Feed raw output here before ANSI sanitization or OutputSink buffering.
 *
 * A frame whose body holds a character no Kitty or Sixel frame carries (see
 * {@link isFrameChar}) is not graphics — typically binary output that happened
 * to contain an introducer — so its text passes through unchanged.
 */
export class TerminalGraphicsDecoder {
	#mode: ParserMode = "ground";
	#groundPrefix = "";
	#frameIntro = "";
	#frameParts: string[] = [];
	#frameChars = 0;
	#frameEsc = false;
	#kittyTransfer?: KittyTransfer;
	#encodedImages: EncodedImage[] = [];
	#queuedBytes = 0;
	#decodedImages: ImageContent[] = [];
	#decodedImageBytes = 0;
	#decodedCount = 0;
	#decodeChain: Promise<void> = Promise.resolve();

	push(chunk: string): string {
		if (!chunk && !this.#groundPrefix) return "";
		// Graphics are rare: a ground-state chunk with no introducer candidate (and
		// no trailing ESC that could start one) passes through without a scan.
		if (
			this.#mode === "ground" &&
			!this.#groundPrefix &&
			chunk.charCodeAt(chunk.length - 1) !== 0x1b &&
			!GRAPHICS_INTRODUCER.test(chunk)
		) {
			return chunk;
		}
		let input = this.#groundPrefix + chunk;
		this.#groundPrefix = "";
		let output = "";

		while (input.length > 0) {
			if (this.#mode !== "ground") {
				const step = this.#consumeFrame(input);
				if (!step) break;
				output += step.text;
				input = step.rest;
				continue;
			}

			let cursor = 0;
			const textStart = 0;
			let enteredFrame = false;
			while (cursor < input.length) {
				const code = input.charCodeAt(cursor);
				if (code !== 0x1b && code !== 0x90 && code !== 0x9f) {
					cursor++;
					continue;
				}

				const introduction = this.#introductionAt(input, cursor);
				if (introduction === "partial") {
					output += input.slice(textStart, cursor);
					this.#groundPrefix = input.slice(cursor);
					return output;
				}
				if (!introduction) {
					cursor++;
					continue;
				}

				output += input.slice(textStart, cursor);
				this.#mode = introduction.kind;
				this.#frameIntro = input.slice(cursor, introduction.end);
				this.#frameParts = [];
				this.#frameChars = 0;
				this.#frameEsc = false;
				input = input.slice(introduction.end);
				enteredFrame = true;
				break;
			}
			if (!enteredFrame) {
				output += input.slice(textStart);
				break;
			}
		}
		return output;
	}

	/** Finish parsing, returning text that only resembled a partial introducer. */
	finish(): string {
		const text = this.#mode === "ground" ? this.#groundPrefix : "";
		this.#groundPrefix = "";
		this.#mode = "ground";
		this.#frameIntro = "";
		this.#frameParts = [];
		this.#frameChars = 0;
		this.#frameEsc = false;
		this.#kittyTransfer = undefined;
		return text;
	}

	/** Decode every completed image in stream order. Invalid frames are omitted. */
	images(): Promise<ImageContent[]> {
		const through = this.#encodedImages.length;
		const run = this.#decodeChain.then(() => this.#decodeThrough(through));
		this.#decodeChain = run;
		return run.then(() => this.#decodedImages.slice());
	}

	#introductionAt(input: string, start: number): { kind: FrameKind; end: number } | "partial" | undefined {
		const first = input.charCodeAt(start);
		if (first === 0x1b) {
			if (start + 1 >= input.length) return "partial";
			const second = input[start + 1];
			if (second === "_") {
				if (start + 2 >= input.length) return "partial";
				return input[start + 2] === "G" ? { kind: "kitty", end: start + 3 } : undefined;
			}
			if (second !== "P") return undefined;
			return this.#sixelIntroduction(input, start, start + 2);
		}
		if (first === 0x9f) {
			if (start + 1 >= input.length) return "partial";
			return input[start + 1] === "G" ? { kind: "kitty", end: start + 2 } : undefined;
		}
		return this.#sixelIntroduction(input, start, start + 1);
	}

	#sixelIntroduction(
		input: string,
		start: number,
		paramsStart: number,
	): { kind: "sixel"; end: number } | "partial" | undefined {
		let cursor = paramsStart;
		while (cursor < input.length && /[0-9;]/u.test(input[cursor]!)) cursor++;
		if (cursor >= input.length) {
			return input.length - start <= 64 ? "partial" : undefined;
		}
		return input[cursor] === "q" ? { kind: "sixel", end: cursor + 1 } : undefined;
	}

	/**
	 * Feeds `input` to the open frame. Returns the input left once the frame
	 * ends: at ST, or at a character no graphics frame carries, in which case the
	 * frame is abandoned and its text returned as output. `undefined` while the
	 * frame stays open.
	 */
	#consumeFrame(input: string): { text: string; rest: string } | undefined {
		if (this.#frameEsc) {
			this.#frameEsc = false;
			if (input[0] === "\\") {
				this.#completeFrame();
				return { text: "", rest: input.slice(1) };
			}
			// The held ESC may introduce the next frame, so it is parsed again.
			if (this.#mode !== "discard") return { text: this.#abandonFrame(""), rest: ESC + input };
		}

		for (let cursor = 0; cursor < input.length; cursor++) {
			const code = input.charCodeAt(cursor);
			if (code === 0x9c) {
				this.#appendFrame(input.slice(0, cursor));
				this.#completeFrame();
				return { text: "", rest: input.slice(cursor + 1) };
			}
			if (code === 0x1b) {
				if (cursor + 1 >= input.length) {
					this.#appendFrame(input.slice(0, cursor));
					this.#frameEsc = true;
					return undefined;
				}
				if (input[cursor + 1] === "\\") {
					this.#appendFrame(input.slice(0, cursor));
					this.#completeFrame();
					return { text: "", rest: input.slice(cursor + 2) };
				}
			}
			if (this.#mode !== "discard" && !isFrameChar(code)) {
				return { text: this.#abandonFrame(input.slice(0, cursor)), rest: input.slice(cursor) };
			}
		}
		this.#appendFrame(input);
		return undefined;
	}

	/** Returns to ground, yielding the open frame's text followed by `tail`. */
	#abandonFrame(tail: string): string {
		const text = this.#frameIntro + this.#frameParts.join("") + tail;
		this.#mode = "ground";
		this.#frameIntro = "";
		this.#frameParts = [];
		this.#frameChars = 0;
		return text;
	}

	#appendFrame(value: string): void {
		if (this.#mode === "discard" || value.length === 0) return;
		this.#frameChars += value.length;
		const limit = this.#mode === "sixel" ? MAX_SIXEL_CHARS : MAX_FRAME_CHARS;
		if (this.#frameChars > limit || this.#frameParts.length >= MAX_FRAME_PARTS) {
			this.#mode = "discard";
			this.#frameParts = [];
			this.#frameChars = 0;
			return;
		}
		this.#frameParts.push(value);
	}

	#completeFrame(): void {
		const mode = this.#mode;
		const body = mode === "discard" ? "" : this.#frameParts.join("");
		const intro = this.#frameIntro;
		this.#mode = "ground";
		this.#frameIntro = "";
		this.#frameParts = [];
		this.#frameChars = 0;
		this.#frameEsc = false;
		if (mode === "kitty") this.#handleKitty(body);
		else if (mode === "sixel") this.#handleSixel(`${intro}${body}`);
	}

	#handleKitty(body: string): void {
		const separator = body.indexOf(";");
		if (separator < 0) return;
		const controls = new Map<string, string>();
		for (const field of body.slice(0, separator).split(",")) {
			const equals = field.indexOf("=");
			if (equals <= 0 || equals === field.length - 1) continue;
			controls.set(field.slice(0, equals), field.slice(equals + 1));
		}
		const payload = body.slice(separator + 1);
		const action = controls.get("a");
		if (action && action !== "t" && action !== "T") return;
		const transmission = controls.get("t");
		if (transmission && transmission !== "d") {
			// File and shared-memory payloads are untrusted identifiers, never paths
			// that subprocess output can authorize this process to read or delete.
			this.#kittyTransfer =
				controls.get("m") === "1" ? { accepted: false, format: 32, parts: [], base64Chars: 0 } : undefined;
			return;
		}

		const beginsTransfer = !this.#kittyTransfer || ["f", "s", "v", "o", "t", "a"].some(key => controls.has(key));
		if (beginsTransfer) {
			const format = parsePositiveInteger(controls.get("f")) ?? 32;
			this.#kittyTransfer = {
				accepted: true,
				format,
				width: parsePositiveInteger(controls.get("s")),
				height: parsePositiveInteger(controls.get("v")),
				compression: controls.get("o"),
				parts: [],
				base64Chars: 0,
			};
		}
		const transfer = this.#kittyTransfer!;
		if (transfer.accepted) {
			transfer.base64Chars += payload.length;
			if (
				transfer.base64Chars > MAX_BASE64_CHARS ||
				transfer.parts.length >= MAX_KITTY_CHUNKS ||
				this.#queuedBytes + Math.floor((transfer.base64Chars * 3) / 4) > MAX_TOTAL_IMAGE_BYTES
			) {
				transfer.accepted = false;
				transfer.parts = [];
			} else {
				transfer.parts.push(payload);
			}
		}

		if (controls.get("m") === "1") return;
		this.#kittyTransfer = undefined;
		if (!transfer.accepted || this.#encodedImages.length >= MAX_IMAGE_COUNT) return;
		const base64 = transfer.parts.join("");
		if (!isStrictBase64(base64)) return;
		const estimatedBytes = Math.floor((base64.length * 3) / 4);
		if (this.#queuedBytes + estimatedBytes > MAX_TOTAL_IMAGE_BYTES) return;
		this.#queuedBytes += estimatedBytes;
		this.#encodedImages.push({
			kind: "kitty",
			format: transfer.format,
			width: transfer.width,
			height: transfer.height,
			compression: transfer.compression,
			base64,
		});
	}

	#handleSixel(frame: string): void {
		if (this.#encodedImages.length >= MAX_IMAGE_COUNT || frame.length > MAX_SIXEL_CHARS) return;
		const bytes = latin1Bytes(`${frame}${ESC}\\`);
		if (this.#queuedBytes + bytes.length > MAX_TOTAL_IMAGE_BYTES) return;
		this.#queuedBytes += bytes.length;
		this.#encodedImages.push({ kind: "sixel", bytes });
	}

	async #decodeThrough(through: number): Promise<void> {
		while (this.#decodedCount < through) {
			const encoded = this.#encodedImages[this.#decodedCount++]!;
			try {
				const image = encoded.kind === "sixel" ? await decodeSixel(encoded.bytes) : await decodeKitty(encoded);
				if (!image) continue;
				const bytes = Buffer.from(image.data, "base64").length;
				if (bytes > MAX_IMAGE_INPUT_BYTES || this.#decodedImageBytes + bytes > MAX_TOTAL_IMAGE_BYTES) continue;
				this.#decodedImageBytes += bytes;
				this.#decodedImages.push(image);
			} catch {
				// Graphics in command output is untrusted. A bad frame is omitted while
				// surrounding text and later valid frames remain usable.
			}
		}
	}
}

/** Encode an image as a Kitty direct PNG transmission. */
export async function encodeTerminalImage(image: ImageContent): Promise<string> {
	const sourceBytes = Buffer.from(image.data, "base64");
	if (sourceBytes.length > MAX_IMAGE_INPUT_BYTES) throw new Error("Terminal image exceeds the 20 MiB limit");
	let png: ImageContent;
	if (image.mimeType === "image/png") {
		png = await normalizePng(sourceBytes);
	} else {
		const sourceMetadata = await new Bun.Image(sourceBytes, { maxPixels: MAX_IMAGE_PIXELS }).metadata();
		if (!dimensionsAllowed(sourceMetadata.width, sourceMetadata.height)) {
			throw new Error("Terminal image dimensions exceed the encode limit");
		}
		png = await convertImageToPng(image);
	}
	const bytes = Buffer.from(png.data, "base64");
	if (bytes.length > MAX_IMAGE_INPUT_BYTES) throw new Error("Encoded terminal PNG exceeds the 20 MiB limit");
	await validatePng(bytes);

	const chunks: string[] = [];
	const count = Math.max(1, Math.ceil(bytes.length / KITTY_CHUNK_BYTES));
	for (let index = 0; index < count; index++) {
		const payload = bytes.subarray(index * KITTY_CHUNK_BYTES, (index + 1) * KITTY_CHUNK_BYTES).toString("base64");
		const more = index + 1 < count ? 1 : 0;
		const controls = index === 0 ? `a=T,t=d,f=100,q=2,m=${more}` : `m=${more}`;
		chunks.push(`${ESC}_G${controls};${payload}${ESC}\\`);
	}
	return chunks.join("");
}

async function decodeSixel(bytes: Uint8Array): Promise<ImageContent | undefined> {
	const png = await decodeSixelToPngAsync(bytes);
	if (png.length > MAX_IMAGE_INPUT_BYTES) return undefined;
	return normalizePng(png);
}

async function decodeKitty(encoded: Extract<EncodedImage, { kind: "kitty" }>): Promise<ImageContent | undefined> {
	if (encoded.format !== 100 && encoded.format !== 24 && encoded.format !== 32) return undefined;
	const width = encoded.width;
	const height = encoded.height;
	const channels = encoded.format === 24 ? 3 : 4;
	const expected =
		encoded.format === 100
			? undefined
			: width && height && dimensionsAllowed(width, height)
				? width * height * channels
				: undefined;
	if (encoded.format !== 100 && (!expected || expected > MAX_IMAGE_INPUT_BYTES)) return undefined;

	let bytes: Uint8Array = Buffer.from(encoded.base64, "base64");
	if (encoded.compression) {
		if (encoded.compression !== "z") return undefined;
		bytes = inflateSync(bytes, { maxOutputLength: expected ?? MAX_IMAGE_INPUT_BYTES });
	}
	if (bytes.length > MAX_IMAGE_INPUT_BYTES) return undefined;
	if (encoded.format === 100) return normalizePng(bytes);
	if (bytes.length !== expected) return undefined;
	const png = encodeRawPng(bytes, width!, height!, channels);
	if (png.length > MAX_IMAGE_INPUT_BYTES) return undefined;
	return normalizePng(png);
}

async function normalizePng(bytes: Uint8Array): Promise<ImageContent> {
	await validatePng(bytes);
	return convertImageToPng({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" });
}

async function validatePng(bytes: Uint8Array): Promise<void> {
	if (bytes.length < 24 || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
		throw new Error("Terminal image is not a PNG");
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) throw new Error("PNG is missing IHDR");
	const width = view.getUint32(16);
	const height = view.getUint32(20);
	if (!dimensionsAllowed(width, height)) throw new Error("PNG dimensions exceed the terminal image limit");
	const metadata = await new Bun.Image(bytes, { maxPixels: MAX_IMAGE_PIXELS }).metadata();
	if (metadata.format !== "png" || metadata.width !== width || metadata.height !== height) {
		throw new Error("PNG metadata is inconsistent");
	}
}

function dimensionsAllowed(width: number, height: number): boolean {
	return (
		Number.isSafeInteger(width) &&
		Number.isSafeInteger(height) &&
		width > 0 &&
		height > 0 &&
		width <= MAX_IMAGE_EDGE &&
		height <= MAX_IMAGE_EDGE &&
		width * height <= MAX_IMAGE_PIXELS
	);
}

function parsePositiveInteger(value: string | undefined): number | undefined {
	if (!value || !/^\d+$/u.test(value)) return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Whether `code` can appear in a Kitty APC or Sixel DCS body: printable ASCII
 * (Kitty `key=value` controls and base64 payload; Sixel data and controls) or
 * the line whitespace some emitters wrap with.
 */
function isFrameChar(code: number): boolean {
	return (code >= 0x20 && code <= 0x7e) || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isStrictBase64(value: string): boolean {
	if (value.length === 0 || value.length % 4 !== 0) return false;
	return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value);
}

function latin1Bytes(value: string): Uint8Array {
	const bytes = new Uint8Array(value.length);
	for (let index = 0; index < value.length; index++) bytes[index] = value.charCodeAt(index) & 0xff;
	return bytes;
}
