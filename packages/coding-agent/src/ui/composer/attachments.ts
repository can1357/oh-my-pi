import type { AudioContent } from "@oh-my-pi/pi-ai";
import { cacheBlob, markBlobCached, registerBlob, releaseBlob, retainBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { getOwner, onCleanup } from "@oh-my-pi/pi-tui/reactive";
import type { RichTextPixelSize } from "@oh-my-pi/pi-wire";

/** An image the draft carries (base64 bytes). */
export interface DraftImage {
	readonly type: "image";
	readonly data: string;
	readonly mimeType: string;
}

/** A draft image's blob id, riding on the image so its bytes are hashed and registered once. */
const kBlob = Symbol("composer.imageBlob");

interface DraftImageWithBlob extends DraftImage {
	[kBlob]?: string;
}

function ensureDraftImageBlob(image: DraftImage, hold: boolean): string {
	const tagged = image as DraftImageWithBlob;
	let id = tagged[kBlob];
	if (hold && getOwner()) {
		if (id === undefined || !retainBlob(id)) {
			id = registerBlob(Buffer.from(image.data, "base64"), image.mimeType);
			tagged[kBlob] = id;
		}
		const held = id;
		onCleanup(() => releaseBlob(held));
		return held;
	}
	if (id === undefined || !markBlobCached(id)) {
		id = cacheBlob(Buffer.from(image.data, "base64"), image.mimeType);
		tagged[kBlob] = id;
	}
	return id;
}

/**
 * The blob id of a draft image, cached without holding a reference so a terminal can be sent them:
 * what the chip's token in the field names.
 */
export function draftImageBlob(image: DraftImage): string {
	return ensureDraftImageBlob(image, false);
}

/**
 * The blob id of a draft image, holding one reference for the current reactive owner until it
 * reruns or is disposed (falling back to {@link cacheBlob} outside any owner).
 */
export function holdDraftImageBlob(image: DraftImage): string {
	return ensureDraftImageBlob(image, true);
}

export type PixelSize = RichTextPixelSize;

/**
 * An attachment whose chip is in the draft before its image is ready (`Composer.beginAttachment`):
 * the chip's card shows how far along it is until it lands or fails.
 */
export interface AttachmentLoad {
	/** How far along the image is: 0–1, `undefined` while unknown. */
	progress(fraction: number | undefined): void;
	/** The image is ready: the chip stands for `image` (`size` pixels, its file `link`) from now on. */
	land(image: DraftImage, size: PixelSize | undefined, link: string | undefined): void;
	/** There is no image after all: the chip leaves the draft. */
	fail(): void;
}

/**
 * An audio attachment whose chip is in the draft while probing/transcoding runs
 * (`Composer.beginAudioAttachment`): the chip's card tracks progress until it lands or fails.
 */
export interface AudioAttachmentLoad {
	/** How far along preparation is: 0–1, `undefined` while unknown. */
	progress(fraction: number | undefined): void;
	/** The audio is ready: the chip stands for `audio` (with optional duration, file `link`, and waveform peaks). */
	land(
		audio: AudioContent,
		duration: number | undefined,
		link: string | undefined,
		waveform?: readonly number[],
	): void;
	/** Audio preparation failed: the chip leaves the draft. */
	fail(): void;
}

/**
 * The draft image and pixel size of a picture the terminal handed back (Tern's annotator, a
 * `change` event's value), when `value` is one: a PNG or JPEG with base64 bytes, whole positive
 * width and height.
 */
export function pictureDraftImage(
	value: unknown,
): { readonly image: DraftImage; readonly size: PixelSize } | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	if (!("mime" in value && "data" in value && "w" in value && "h" in value)) return undefined;
	const { mime, data, w, h } = value;
	if (mime !== "image/png" && mime !== "image/jpeg") return undefined;
	if (typeof data !== "string" || data === "") return undefined;
	if (typeof w !== "number" || typeof h !== "number") return undefined;
	if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 1 || h < 1) return undefined;
	return { image: { type: "image", data, mimeType: mime }, size: { w, h } };
}

/** Lines over which a paste collapses into a text chip. */
export const PASTE_MAX_LINES = 10;
/** Characters over which a paste collapses into a text chip. */
export const PASTE_MAX_CHARS = 1000;

/** Whether pasted `text` collapses into a text chip. */
export function collapsesPaste(text: string): boolean {
	return text.split("\n").length > PASTE_MAX_LINES || text.length > PASTE_MAX_CHARS;
}
