import { flattenRichText, type RichText, type RichTextAtom, type RichTextPart } from "@oh-my-pi/pi-wire";
import { SKILL_TOKEN_RE } from "../extensibility/skill-tokens";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { MODEL_MENTION_TAG_RE } from "../session/model-mention-syntax";
import { richTextFromProviderText } from "./format";
import { type MentionChipHost, mentionAtomRanges, type RichTextAtomRange, richTextFromRanges } from "./parse";

const VISION_MARKER = /\[(Image|Video|Audio) #([1-9]\d*)(?:,([^\]\n]*))?\](?: attachment:\/\/\2)?/g;
const XML_VISION_TAG = /<(IMG|VID|AUD)\s+id="([1-9]\d*)"([^>]*)\/>/g;
const XML_ATTR = /\s+([a-z][a-z0-9_-]*)="([^"]*)"/g;
const SKILL_GLYPH = /(?:✦||(?<![A-Za-z])SK) ((?:[\w-]+\/)?[\w-]+(?:\.[\w-]+)*)(?![\w-])/gu;
const SKILL_TOKEN_SCAN = new RegExp(SKILL_TOKEN_RE);
const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" } as const;

function unescapeXml(value: string): string {
	return value.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, key: keyof typeof XML_ENTITIES) => XML_ENTITIES[key]);
}

function parseDims(value: string | undefined): { w: number; h: number } | undefined {
	const size = /^\s*(\d+)\s*[x×]\s*(\d+)\s*$/.exec(value ?? "");
	const w = Number(size?.[1]);
	const h = Number(size?.[2]);
	return Number.isSafeInteger(w) && w > 0 && Number.isSafeInteger(h) && h > 0 ? { w, h } : undefined;
}

export interface LegacyAtomHost {
	readonly imageCount?: number;
	readonly imageLinks?: readonly (string | undefined)[];
	readonly skillPath?: (name: string) => string | undefined;
	readonly mentionHost?: MentionChipHost;
	readonly selectorFor?: (agent: string) => string | undefined;
	readonly obfuscator?: SecretObfuscator;
	/** For text only shown: math such as `$$2026$$` stays math (see {@link richTextFromProviderText}). */
	readonly keepMath?: boolean;
}

type Media = Extract<RichTextAtom, { type: "image" | "video" | "audio" }>;

/** Read old attachment markers without creating any new legacy text. */
export function legacyVisionRanges(text: string, count = Infinity): (RichTextAtomRange & { atom: Media })[] {
	const ranges: (RichTextAtomRange & { atom: Media })[] = [];
	for (const match of text.matchAll(VISION_MARKER)) {
		const n = Number(match[2]);
		if (!Number.isSafeInteger(n) || (match[1] !== "Audio" && n > count)) continue;
		const to = match.index + match[0].length;
		if (match[1] === "Audio") {
			ranges.push({ from: match.index, to, matchEnd: to, atom: { type: "audio", n } });
			continue;
		}
		const dims = parseDims(match[3]);
		ranges.push({
			from: match.index,
			to,
			matchEnd: to,
			atom: { type: match[1] === "Image" ? "image" : "video", n, ...(dims ? { dims } : {}) },
		});
	}
	for (const match of text.matchAll(XML_VISION_TAG)) {
		const kind = match[1];
		const n = Number(match[2]);
		if (!Number.isSafeInteger(n) || (kind !== "AUD" && n > count)) continue;
		let dims: { w: number; h: number } | undefined;
		let duration: number | undefined;
		let link: string | undefined;
		for (const attr of (match[3] ?? "").matchAll(XML_ATTR)) {
			if (attr[1] === "size") dims = parseDims(attr[2]);
			else if (attr[1] === "duration") {
				const parsed = Number.parseFloat(attr[2] ?? "");
				if (Number.isFinite(parsed) && parsed > 0) duration = parsed;
			} else if (attr[1] === "path" && attr[2]) link = unescapeXml(attr[2]);
		}
		const to = match.index + match[0].length;
		ranges.push({
			from: match.index,
			to,
			matchEnd: to,
			atom:
				kind === "AUD"
					? {
							type: "audio",
							n,
							...(duration !== undefined ? { duration } : {}),
							...(link ? { link } : {}),
						}
					: {
							type: kind === "VID" ? "video" : "image",
							n,
							...(dims ? { dims } : {}),
							...(link ? { link } : {}),
						},
		});
	}
	ranges.sort((a, b) => a.from - b.from || b.to - a.to);
	return ranges;
}

/** Display-only adapter for historical messages lacking structured parts. */
export function legacyTextToRichText(text: string, host: LegacyAtomHost = {}): readonly RichTextPart[] {
	const masked = richTextFromProviderText(text, host.obfuscator, undefined, host.keepMath);
	if (typeof masked === "string") return parseLegacyText(masked, host);
	const converted: RichText[] = [];
	for (const part of flattenRichText(masked))
		converted.push(typeof part === "string" ? parseLegacyText(part, host) : part);
	return flattenRichText(converted);
}

function parseLegacyText(text: string, host: LegacyAtomHost): readonly RichTextPart[] {
	const ranges = mentionAtomRanges(text, host.mentionHost);
	for (const range of legacyVisionRanges(text, host.imageCount)) {
		const link = host.imageLinks?.[range.atom.n - 1];
		ranges.push(link ? { ...range, atom: { ...range.atom, link } } : range);
	}
	const add = (match: RegExpExecArray, atom: RichTextAtom, leading = "") => {
		const to = match.index + match[0].length;
		ranges.push({ from: match.index + leading.length, to, matchEnd: to, atom });
	};
	for (const match of text.matchAll(MODEL_MENTION_TAG_RE)) {
		const agent = match[1]!;
		const name = unescapeXml(match[2]!);
		add(match, { type: "model", agent, name, selector: host.selectorFor?.(agent) ?? "" });
	}
	for (const match of text.matchAll(SKILL_GLYPH)) {
		const name = match[1]!;
		const path = host.skillPath?.(name);
		add(match, { type: "skill", name, ...(path ? { path } : {}) });
	}
	if (host.skillPath && text.includes("/skill:"))
		for (const match of text.matchAll(SKILL_TOKEN_SCAN)) {
			const name = match[2]!;
			const path = host.skillPath(name);
			if (path) add(match, { type: "skill", name, path }, match[1]);
		}
	ranges.sort((a, b) => a.from - b.from || b.to - a.to);
	return richTextFromRanges(text, ranges);
}
