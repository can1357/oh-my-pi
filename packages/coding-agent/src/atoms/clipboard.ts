import type { ImageContent } from "@oh-my-pi/pi-ai";
import { escapeXmlAttribute, escapeXmlText } from "@oh-my-pi/pi-utils";
import { parseHtmlFragment, type TurndownNode } from "@oh-my-pi/pi-utils/turndown";
import { flattenRichText, type RichText, type RichTextNode, type RichTextPart } from "@oh-my-pi/pi-wire";
import { richTextToPlainCopy } from "./format";
import { ternChatSessionUrl } from "./parse";
import { stripAtomRefs } from "./transform";

export const OMP_RICHTEXT_MIME = "application/x-omp-richtext";
export const OMP_RICHTEXT_UTI = "sh.omp.richtext";
const DATA_ATOM = "data-omp-atom";
const DATA_IMAGE = "data-omp-image";
const MAX_NESTING = 64;
const MAX_IMAGE_SLOTS = 65535;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REF_RE = /^(?:[A-Z0-9]+_)?[A-Z0-9]{4,}(?::[ULCM])?$/;
const AGENT_RE = /^[^\s"'`()<>/\x00-\x1f\x7f]+$/u;
const MENTION_RE = /^(?:agent|session|git|pr|issue|mcp|ssh):\/\/[^\s"'`()<>\x00-\x1f\x7f]+$/u;
const TERN_CHAT_LINK_RE = /^tern:\/\/omp\?[^\s"'`()<>\x00-\x1f\x7f]+$/u;
const MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DROPPED_HTML = new Set(["HEAD", "TITLE", "META", "LINK", "STYLE", "SCRIPT", "NOSCRIPT", "TEMPLATE"]);

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, ...allowed: string[]): boolean {
	return Object.keys(value).every(key => allowed.includes(key));
}

function inline(value: unknown): value is string {
	return typeof value === "string" && !/[\x00-\x1f\x7f-\x9f]/u.test(value);
}

function localPath(value: unknown): value is string {
	return inline(value) && value.length > 0 && (!/^[a-z][a-z0-9+.-]*:/i.test(value) || /^[a-z]:[\\/]/i.test(value));
}

function token(value: unknown): value is string {
	return inline(value) && value.length > 0 && !/\s/u.test(value);
}

function positiveInteger(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
}

function optional<T>(value: unknown, guard: (value: unknown) => value is T): value is T | undefined {
	return value === undefined || guard(value);
}

function boolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}

/** The `session://` URL a `tern://omp` chat link stands for. */
function ternChatSession(value: unknown): string | undefined {
	return matches(value, TERN_CHAT_LINK_RE) ? ternChatSessionUrl(value) : undefined;
}

function matches(value: unknown, re: RegExp): value is string {
	return typeof value === "string" && re.test(value);
}

function dims(value: unknown): value is { w: number; h: number } {
	return record(value) && keys(value, "w", "h") && positiveInteger(value.w) && positiveInteger(value.h);
}

/** Untrusted clipboard validation, including every field of every nested typed payload. */
function isNode(value: unknown, depth: number): value is RichTextNode {
	if (depth > MAX_NESTING || !record(value)) return false;
	switch (value.type) {
		case "md":
			return keys(value, "type", "data") && typeof value.data === "string";
		case "secret":
			return (
				keys(value, "type", "id", "n", "ephemeral", "ref") &&
				(value.id === "" || matches(value.id, ID_RE)) &&
				optional(value.n, positiveInteger) &&
				optional(value.ephemeral, boolean) &&
				(value.ref === undefined || (value.id === "" && matches(value.ref, REF_RE)))
			);
		case "image":
		case "video":
			return (
				keys(value, "type", "n", "dims", "blob", "link") &&
				positiveInteger(value.n, MAX_IMAGE_SLOTS) &&
				optional(value.dims, dims) &&
				optional(value.blob, token) &&
				optional(value.link, localPath)
			);
		case "paste":
			return (
				keys(value, "type", "n", "content", "wrapped") &&
				positiveInteger(value.n) &&
				optional(value.wrapped, boolean) &&
				isRichText(value.content, depth + 1)
			);
		case "model":
			return (
				keys(value, "type", "selector", "name", "agent") &&
				(token(value.selector) || (value.selector === "" && value.agent !== undefined)) &&
				inline(value.name) &&
				(value.agent === undefined || matches(value.agent, /^m\d+$/))
			);
		case "skill":
			return (
				keys(value, "type", "name", "path") &&
				matches(value.name, /^[^\s/]+(?:\/[^\s/]+)?$/u) &&
				inline(value.name) &&
				optional(value.path, localPath)
			);
		case "mention":
			return (
				keys(value, "type", "url", "category", "label", "fallbackLabel", "agent", "link") &&
				(matches(value.url, MENTION_RE) || ternChatSession(value.url) !== undefined) &&
				token(value.category) &&
				inline(value.label) &&
				optional(value.fallbackLabel, inline) &&
				(value.agent === undefined || (matches(value.agent, AGENT_RE) && value.url === `agent://${value.agent}`)) &&
				(value.link === undefined || ternChatSession(value.link) === value.url)
			);
		default:
			return false;
	}
}

function isRichText(value: unknown, depth: number): value is RichText {
	if (depth > MAX_NESTING) return false;
	if (typeof value === "string") return true;
	if (Array.isArray(value)) return value.every(part => isRichText(part, depth + 1));
	return isNode(value, depth);
}

export function decodeRichTextJson(json: string): RichText | undefined {
	try {
		const payload: unknown = JSON.parse(json);
		if (
			record(payload) &&
			keys(payload, "v", "parts") &&
			payload.v === 1 &&
			Array.isArray(payload.parts) &&
			isRichText(payload.parts, 0)
		) {
			return flattenRichText(payload.parts);
		}
	} catch {
		// Incompatible or malformed clipboard data.
	}
	return undefined;
}

/** Decode an atom, or a Markdown node, directly from its HTML attribute. */
export function decodeRichTextHtmlNode(node: TurndownNode): RichTextNode | undefined {
	if (node.nodeName !== "IMG" && node.nodeName !== "SPAN") return undefined;
	const raw = node.getAttribute(DATA_ATOM);
	if (raw === null) return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		if (isNode(value, 0) && (node.nodeName !== "IMG" || value.type === "image" || value.type === "video"))
			return value;
	} catch {
		// Incompatible or malformed clipboard data.
	}
	return undefined;
}

function isBase64(data: string): boolean {
	return BASE64_RE.test(data) && (data.endsWith("=") ? data.length % 4 === 0 : data.length % 4 !== 1);
}

function canEncodeImage(image: ImageContent | undefined): image is ImageContent {
	return !!image && MEDIA_TYPES.has(image.mimeType) && isBase64(image.data);
}

/** Only inert raster data URLs are accepted as clipboard image bytes. */
export function decodeClipboardImage(node: TurndownNode): ImageContent | undefined {
	const src = node.getAttribute("src") ?? "";
	const header = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(src);
	const mimeType = header?.[1]?.toLowerCase();
	if (!mimeType || !MEDIA_TYPES.has(mimeType)) return undefined;
	const data = src.slice(header![0].length).replace(/\s+/g, "");
	return isBase64(data) ? { type: "image", mimeType, data } : undefined;
}

function htmlText(text: string): string {
	return escapeXmlText(text).replaceAll("\n", "<br>");
}

export function encodeRichTextClipboard(
	rich: RichText,
	images?: readonly (ImageContent | undefined)[],
): {
	text: string;
	html: string;
	richtextJson: string;
} {
	const parts = stripAtomRefs(rich);
	let text = "";
	let html = '<div style="white-space: pre-wrap">';
	const nested = new Set<number>();
	const emitted = new Set<number>();
	function collectMedia(value: RichText): void {
		for (const part of flattenRichText(value)) {
			if (typeof part === "string") continue;
			if (part.type === "paste") collectMedia(part.content);
			else if (part.type === "image" || part.type === "video") nested.add(part.n);
		}
	}
	for (const part of parts) {
		if (typeof part === "string") {
			text += part;
			html += htmlText(part);
			continue;
		}
		const attribute = `${DATA_ATOM}="${escapeXmlAttribute(JSON.stringify(part))}"`;
		if (part.type === "image" || part.type === "video") {
			const image = images?.[part.n - 1];
			if (canEncodeImage(image)) {
				emitted.add(part.n);
				html += `<img src="data:${image.mimeType};base64,${image.data}" ${attribute} alt="">`;
				continue;
			}
		} else if (part.type === "paste" && images?.length) {
			collectMedia(part.content);
		}
		const plain = richTextToPlainCopy(part);
		text += plain;
		html += `<span ${attribute}>${htmlText(plain)}</span>`;
	}
	// A collapsed paste keeps its own formatted fallback, but still carries nested media bytes.
	for (const n of nested) {
		if (emitted.has(n)) continue;
		const image = images?.[n - 1];
		if (canEncodeImage(image))
			html += `<img ${DATA_IMAGE}="${n}" hidden src="data:${image.mimeType};base64,${image.data}" alt="">`;
	}
	return { text, html: `${html}</div>`, richtextJson: JSON.stringify({ v: 1, parts }) };
}

export interface DecodedRichTextClipboard {
	readonly richText: readonly RichTextPart[];
	/** Attachment bytes at their original 1-based slot minus one. Missing slots stay empty. */
	readonly images: readonly (ImageContent | undefined)[];
}

export function decodeRichTextClipboardHtml(html: string): DecodedRichTextClipboard | undefined {
	if (!/\bdata-omp-atom\b/i.test(html)) return undefined;
	const root = parseHtmlFragment(html);
	const parts: RichTextPart[] = [];
	const embedded = new Map<number, ImageContent>();
	let structured = false;
	let malformed = false;
	function collect(node: TurndownNode, depth: number): void {
		if (depth > MAX_NESTING || DROPPED_HTML.has(node.nodeName)) return;
		if (node.nodeType === 3) {
			if (node.textContent) parts.push(node.textContent);
			return;
		}
		const atom = decodeRichTextHtmlNode(node);
		if (!atom && node.hasAttribute(DATA_ATOM)) {
			malformed = true;
			return;
		}
		if (atom) {
			structured = true;
			parts.push(atom);
			if ((atom.type === "image" || atom.type === "video") && node.nodeName === "IMG") {
				const image = decodeClipboardImage(node);
				if (image && !embedded.has(atom.n)) embedded.set(atom.n, image);
			}
			return;
		}
		if (node.nodeName === "IMG") {
			const n = Number(node.getAttribute(DATA_IMAGE));
			const image = positiveInteger(n, MAX_IMAGE_SLOTS) ? decodeClipboardImage(node) : undefined;
			if (image) {
				if (!embedded.has(n)) embedded.set(n, image);
			} else {
				const alt = node.getAttribute("alt");
				if (alt) parts.push(alt);
			}
			return;
		}
		if (node.nodeName === "BR") parts.push("\n");
		else for (let i = 0; i < node.childNodes.length; i++) collect(node.childNodes[i]!, depth + 1);
	}
	collect(root, 0);
	if (!structured || malformed) return undefined;
	const richText = flattenRichText(parts);
	const images: (ImageContent | undefined)[] = [];
	if (embedded.size) {
		const addReferenced = (list: readonly RichTextPart[]) => {
			for (const part of list) {
				if (typeof part === "string") continue;
				if (part.type === "paste") addReferenced(flattenRichText(part.content));
				else if (part.type === "image" || part.type === "video") {
					const image = embedded.get(part.n);
					if (image) images[part.n - 1] = image;
				}
			}
		};
		addReferenced(richText);
	}
	return { richText, images };
}

export function decodeRichTextFromHtml(html: string): RichText | undefined {
	return decodeRichTextClipboardHtml(html)?.richText;
}
