import { flattenRichText, type RichText, type RichTextPart } from "@oh-my-pi/pi-wire";
import { richTextToLlmText } from "../atoms/format";
import { obfuscateRichText } from "../atoms/transform";
import type { SecretObfuscator } from "../secrets/obfuscator";

/**
 * What of a message its user typed: `true` is all of its text, a string only these words (empty: none). A message
 * without the mark is not known to be typed, so the tool guard never takes it as a request.
 */
export type TypedRequest = string | true;

/** The most characters of one request the tool guard shows its judge. */
export const TYPED_REQUEST_CHARS = 2000;
/** Room left for what masking and the cut marks add, so the guard need not cut a fitted draft again. */
const FITTED_CHARS = TYPED_REQUEST_CHARS - 200;
/** A paste with less room than this shows only that it was cut. */
const MIN_PASTE_CHARS = 40;
const CUT_MARK = " [cut] ";

/** `text` in at most about `chars` characters: its start and its end, since either can hold what the user asked for. */
export function clipHeadTail(text: string, chars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= chars) return flat;
	const head = Math.ceil(chars / 2);
	return `${flat.slice(0, head)}${CUT_MARK}${flat.slice(flat.length - (chars - head))}`;
}

/**
 * The words of a draft as its mark. In a draft too long to show whole, each paste is cut on its own, so the words
 * typed around it are kept. Secrets are masked before anything is cut.
 */
export function draftRequest(text: string, document: RichText | undefined, obfuscator?: SecretObfuscator): string {
	return fitPastes(document, obfuscator) ?? (obfuscator?.obfuscates() ? obfuscator.obfuscate(text) : text);
}

/** {@link draftRequest} of a long draft with pastes; undefined for any other, which needs no cut of its own. */
export function fitPastes(document: RichText | undefined, obfuscator?: SecretObfuscator): string | undefined {
	if (document === undefined || typeof document === "string") return undefined;
	const isPaste = (part: RichTextPart) => typeof part !== "string" && part.type === "paste";
	if (!flattenRichText(document).some(isPaste)) return undefined;
	const parts = obfuscateRichText(document, obfuscator).map(part => ({
		paste: isPaste(part),
		text: richTextToLlmText([part], { obfuscator }),
	}));
	if (parts.reduce((sum, part) => sum + part.text.length, 0) <= FITTED_CHARS) return undefined;
	const pastes = parts.filter(part => part.paste);
	let room = FITTED_CHARS - parts.reduce((sum, part) => sum + (part.paste ? CUT_MARK.length : part.text.length), 0);
	const share = new Map<object, number>();
	// Shortest first, so what a short paste leaves over goes to the longer ones.
	for (const [index, part] of pastes.toSorted((a, b) => a.text.length - b.text.length).entries()) {
		const chars = Math.min(part.text.length, Math.max(0, Math.floor(room / (pastes.length - index))));
		share.set(part, chars);
		room -= chars;
	}
	return parts
		.map(part => {
			const chars = share.get(part);
			if (chars === undefined || chars === part.text.length) return part.text;
			return chars < MIN_PASTE_CHARS ? CUT_MARK : clipHeadTail(part.text, chars);
		})
		.join("");
}

/**
 * The mark of a draft whose text goes on without its `document`: taken while the document still tells the pastes
 * from the words typed around them.
 */
export function flatRequest<Mark extends TypedRequest | undefined>(
	mark: Mark,
	document: RichText | undefined,
	obfuscator?: SecretObfuscator,
): Mark | string {
	return mark === true ? (fitPastes(document, obfuscator) ?? mark) : mark;
}

/** The mark of a prompt a command hands on: `handed` says what of it was typed, unless less of the command was. */
export function handedOnRequest(command: TypedRequest, handed: TypedRequest): TypedRequest;
export function handedOnRequest(command: TypedRequest | undefined, handed: TypedRequest): TypedRequest | undefined;
export function handedOnRequest(command: TypedRequest | undefined, handed: TypedRequest): TypedRequest | undefined {
	return command === true ? handed : command;
}
