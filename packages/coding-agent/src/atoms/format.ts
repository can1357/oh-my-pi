import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	flattenRichText,
	type RichText,
	type RichTextAtom,
	type RichTextPart,
	type TspPropNode,
	type TspSpan,
	type TspTrayStatus,
} from "@oh-my-pi/pi-wire";
import { mentionStyle } from "../autocomplete/mentions/style";
import { mentionedPrelude } from "../eval/mentionable-preludes";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { isMintedPlaceholderShape, PLACEHOLDER_RE } from "../secrets/placeholder";
import { splitCardTitle } from "../utils/title-card";
import { formatWireXmlTag, modelAgentRefNumber, type WireReferenceKind } from "./wire-reference";

export type AtomSymbols = (key: string) => string;
type FileLink = { readonly path: string; readonly line?: number };
type Media = Extract<RichTextAtom, { type: "image" | "video" | "audio" }>;
type Model = Extract<RichTextAtom, { type: "model" }>;

export interface AtomChip {
	readonly label: string;
	readonly style: string;
	readonly fg?: string;
	readonly plainCopy: string;
	readonly link?: FileLink | string;
	readonly blob?: string;
	readonly inlineOnly?: boolean;
}

const PALETTE = ["#ffb366", "#7dcfff", "#bd93f9", "#69dc9e", "#ff8dbc", "#f0df78"] as const;

export function chipColor(kind: Media["type"] | "paste", n: number): string {
	const offset = kind === "image" ? -1 : kind === "video" ? 1 : kind === "audio" ? 3 : 2;
	return PALETTE[(((n + offset) % PALETTE.length) + PALETTE.length) % PALETTE.length]!;
}

function themeSymbols(): AtomSymbols {
	const symbols = currentTheme().symbols;
	return key => symbols.symbol(key);
}

function mentionAppearance(atom: Extract<RichTextAtom, { type: "mention" }>): { glyph: string; color: string } {
	// A card-form title (a peer's or a past session's) brings its own icon.
	if (atom.url.startsWith("agent://")) {
		if (atom.agent) return { glyph: "mention.agent", color: "statusLineSubagents" };
		return { glyph: splitCardTitle(atom.label) ? "" : "mention.peer", color: "customMessageLabel" };
	}
	const style = mentionStyle(atom.category);
	const color = style?.color ?? "accent";
	const prelude = mentionedPrelude(atom.url);
	if (prelude) return { glyph: prelude.symbol, color };
	if (atom.url.startsWith("session://") && splitCardTitle(atom.label)) return { glyph: "", color };
	const kind = /^(?:git:\/\/(diff|branch|commit|tag)(?:\/|$)|(pr|issue):\/\/)/.exec(atom.url);
	const subkind = kind?.[1] ?? kind?.[2];
	return { glyph: subkind ? `mention.${subkind}` : (style?.symbol ?? ""), color };
}

/** Put the icon before the `#` label; a chip without a label is just its icon. */
export function numberedChipLabel(icon: string, label?: string | number): string {
	if (label === undefined || label === "") return icon;
	return icon ? `${icon} #${label}` : `#${label}`;
}

export function formatAtomChip(atom: RichTextAtom, symbols: AtomSymbols = themeSymbols()): AtomChip {
	switch (atom.type) {
		case "secret":
			return {
				label: numberedChipLabel(symbols("chip.secret"), atom.ephemeral ? (atom.n ?? 1) : atom.id),
				style: "warning strong",
				plainCopy: atomPlainCopy(atom),
				inlineOnly: true,
			};
		case "image":
		case "video": {
			const number = atom.ref ?? atom.n;
			return {
				label: numberedChipLabel(symbols(`chip.${atom.type}`), number),
				style: "accent strong",
				fg: chipColor(atom.type, number),
				plainCopy: "",
				blob: atom.blob,
				link: atom.link ? { path: atom.link } : undefined,
			};
		}
		case "audio": {
			const number = atom.ref ?? atom.n;
			return {
				label: numberedChipLabel(symbols("chip.audio"), number),
				style: "accent strong",
				fg: chipColor("audio", number),
				plainCopy: "",
				link: atom.link ? { path: atom.link } : undefined,
			};
		}
		case "paste": {
			const number = atom.ref ?? atom.n;
			return {
				label: numberedChipLabel(symbols("chip.paste"), number),
				style: "accent strong",
				fg: chipColor("paste", number),
				get plainCopy() {
					return richTextToPlainCopy(atom.content);
				},
			};
		}
		case "model":
			return {
				label: `${symbols("mention.model")} ${atom.name}`,
				style: "statusLineModel strong",
				plainCopy: atomPlainCopy(atom),
			};
		case "skill":
			return {
				label: `${symbols("icon.extensionSkill")} ${atom.name}`,
				style: "customMessageLabel strong",
				plainCopy: atomPlainCopy(atom),
				link: atom.path ? { path: atom.path, line: 1 } : undefined,
			};
		case "mention": {
			const { glyph, color } = mentionAppearance(atom);
			const icon = glyph && symbols(glyph);
			return {
				label: icon ? `${icon} ${atom.label}` : atom.label,
				style: `${color} strong`,
				plainCopy: atom.url,
				link: atom.url,
			};
		}
	}
}

function atomPlainCopy(atom: RichTextAtom): string {
	switch (atom.type) {
		case "secret":
			return atom.ephemeral || !atom.id ? "" : `@s:${atom.id}`;
		case "image":
		case "video":
		case "audio":
			return "";
		case "paste":
			return richTextToPlainCopy(atom.content);
		case "model":
			return atom.selector ? `^${atom.selector}` : "";
		case "skill":
			return `/skill:${atom.name}`;
		case "mention":
			return atom.url;
	}
}

export function richTextToPlainCopy(rich: RichText): string {
	let text = "";
	for (const part of flattenRichText(rich)) {
		text += typeof part === "string" ? part : part.type === "md" ? part.data : atomPlainCopy(part);
	}
	return text;
}

export interface RichTextViewOptions {
	readonly singleLine?: boolean;
	readonly fleetStatus?: (id: string) => TspTrayStatus | undefined;
	readonly symbols?: AtomSymbols;
	readonly hovercard?: (atom: RichTextAtom) => TspPropNode | undefined;
}

function lineText(text: string, singleLine?: boolean): string {
	return singleLine
		? replaceTabs(text)
				.replace(/[^\S\r\n]+/g, " ")
				.replace(/ *(?:\r\n|[\r\n]) */g, " ↵ ")
				.replace(/ {2,}/g, " ")
		: text;
}

function chipSpan(chip: AtomChip, atom: RichTextAtom, options: RichTextViewOptions): TspSpan {
	const span: TspSpan = {
		t: lineText(chip.label, options.singleLine),
		s: chip.style,
		...(chip.fg ? { fg: chip.fg } : {}),
	};
	if (typeof chip.link === "string") span.href = chip.link;
	else if (chip.link) span.href = Bun.pathToFileURL(chip.link.path).href;
	if (atom.type === "mention" && atom.agent) span.status = options.fleetStatus?.(atom.agent);
	const hovercard = options.hovercard?.(atom);
	if (hovercard) span.hovercard = hovercard;
	return span;
}

export function richTextToSpans(rich: RichText, options: RichTextViewOptions = {}): TspSpan[] {
	const spans: TspSpan[] = [];
	const symbols = options.symbols ?? themeSymbols();
	for (const part of flattenRichText(rich)) {
		if (typeof part === "string" || part.type === "md") {
			const t = lineText(typeof part === "string" ? part : part.data, options.singleLine);
			if (t) spans.push({ t });
		} else {
			spans.push(chipSpan(formatAtomChip(part, symbols), part, options));
		}
	}
	return spans;
}

export interface RichTextTermChip {
	readonly from: number;
	readonly to: number;
	readonly t: string;
	readonly color: string;
	readonly pill?: boolean;
	readonly link?: FileLink;
}

export function richTextToMarkdownView(
	rich: RichText,
	options: RichTextViewOptions = {},
): {
	text: string;
	marks: TspSpan[];
	termChips: RichTextTermChip[];
} {
	let text = "";
	const marks: TspSpan[] = [];
	const termChips: RichTextTermChip[] = [];
	const expanded = new Set<string>();
	const symbols = options.symbols ?? themeSymbols();
	for (const part of flattenRichText(rich)) {
		if (typeof part === "string" || part.type === "md") {
			text += lineText(typeof part === "string" ? part : part.data, options.singleLine);
			continue;
		}
		const chip = formatAtomChip(part, symbols);
		const span = chipSpan(chip, part, options);
		const from = text.length;
		text += span.t;
		const to = text.length;
		const mark: TspSpan = { ...span, from, to };
		// A paste's first label carries its text (secrets masked); Tern shows it whole on a click.
		if (part.type === "paste" && !expanded.has(span.t)) {
			expanded.add(span.t);
			mark.expansion = richTextToPlainCopy(part.content);
		}
		marks.push(mark);
		termChips.push({
			from,
			to,
			t: span.t,
			color: chip.fg ?? chip.style,
			pill: !chip.fg,
			link: typeof chip.link === "object" ? chip.link : undefined,
		});
	}
	return { text, marks, termChips };
}

export interface RichTextLlmContext {
	readonly obfuscator?: SecretObfuscator;
	readonly resolveModelTag?: (atom: Model) => string | undefined;
	readonly resolveMediaPath?: (atom: Media) => string | undefined;
}

export function richTextToLlmText(rich: RichText, context: RichTextLlmContext = {}): string {
	const { obfuscator, resolveModelTag, resolveMediaPath } = context;
	let text = "";
	for (const part of flattenRichText(rich)) {
		if (typeof part === "string" || part.type === "md") {
			text += typeof part === "string" ? part : part.data;
			continue;
		}
		switch (part.type) {
			case "secret": {
				if (part.id) text += obfuscator?.placeholderForNamedSecret(part.id) ?? atomPlainCopy(part);
				else if (part.ref) {
					const token = `$$${part.ref}$$`;
					if (obfuscator?.describePlaceholder(token)) text += token;
				}
				break;
			}
			case "image": {
				const ref = part.ref ?? part.n;
				const size = part.dims ? `${part.dims.w}x${part.dims.h}` : undefined;
				const sourcePath = resolveMediaPath ? resolveMediaPath(part) : part.link;
				text += formatWireXmlTag("IMG", { id: String(ref), size, path: sourcePath });
				break;
			}
			case "video": {
				const ref = part.ref ?? part.n;
				const size = part.dims ? `${part.dims.w}x${part.dims.h}` : undefined;
				const sourcePath = resolveMediaPath ? resolveMediaPath(part) : part.link;
				text += formatWireXmlTag("VID", { id: String(ref), size, path: sourcePath });
				break;
			}
			case "audio": {
				const ref = part.ref ?? part.n;
				const duration = part.duration !== undefined ? `${Math.round(part.duration)}s` : undefined;
				const sourcePath = resolveMediaPath ? resolveMediaPath(part) : part.link;
				text += formatWireXmlTag("AUD", { id: String(ref), duration, path: sourcePath });
				break;
			}
			case "paste": {
				const content = richTextToLlmText(part.content, context);
				text += part.wrapped ? formatWireXmlTag("ATT", { id: String(part.ref ?? part.n) }, content) : content;
				break;
			}
			case "model": {
				const n = modelAgentRefNumber(part.agent);
				text +=
					resolveModelTag?.(part) ??
					(part.agent
						? formatWireXmlTag("MDL", {
								id: n !== undefined ? String(n) : undefined,
								agent: part.agent,
								name: part.name,
							})
						: atomPlainCopy(part));
				break;
			}
			default:
				text += atomPlainCopy(part);
		}
	}
	return obfuscator?.obfuscates() ? obfuscator.obfuscate(text) : text;
}

/**
 * Whether `rich` sends only whitespace: no text, and no chip but unwrapped pastes that are blank themselves.
 * Unlike an empty {@link richTextToLlmText}, a secret counts as content also where its placeholder is unknown.
 */
export function isBlankRichText(rich: RichText): boolean {
	return flattenRichText(rich).every(part => {
		if (typeof part === "string") return part.trim() === "";
		if (part.type === "md") return part.data.trim() === "";
		return part.type === "paste" && !part.wrapped && isBlankRichText(part.content);
	});
}

/** Session-bound lookup turning model-emitted `$$IMG1$$`/`$$VID1$$`/`$$ATT1$$`/`$$MDL1$$` tokens back into atoms. */
export interface ProviderWireResolver {
	resolveAtom(kind: Exclude<WireReferenceKind, "SEC">, n: number): RichTextAtom | undefined;
}

const WIRE_BODY_RE = /^(IMG|VID|AUD|ATT|MDL|SEC)([1-9][0-9]*)$/;

/**
 * Mask keyed secret tokens and resolve session-bound `$$IMG1$$`/`$$VID1$$`/`$$ATT1$$`/`$$MDL1$$` references.
 * Stored text and model input mask every token-like run. `keepMath` is for display: a run the obfuscator does
 * not know and could not have written stays as it is, so `$$2026$$` is still math.
 */
export function richTextFromProviderText(
	text: string,
	obfuscator?: SecretObfuscator,
	resolver?: ProviderWireResolver,
	keepMath?: boolean,
): RichText {
	if (!text.includes("$$")) return text;
	const parts: RichTextPart[] = [];
	let at = 0;
	const scan = new RegExp(PLACEHOLDER_RE.source, "g");
	for (let match = scan.exec(text); match; match = scan.exec(text)) {
		const token = match[0];
		const body = token.slice(2, -2);
		const wire = WIRE_BODY_RE.exec(body);
		let atom: RichTextAtom | undefined;
		if (wire) {
			const kind = wire[1] as WireReferenceKind;
			const n = Number(wire[2]);
			// Authorized `$$SECn$$` tokens were canonicalized to HMAC placeholders upstream; bare SEC stays literal.
			if (kind !== "SEC" && Number.isSafeInteger(n)) atom = resolver?.resolveAtom(kind, n);
			if (!atom) continue;
		} else {
			const info = obfuscator?.describePlaceholder(token);
			if (keepMath && !info && !isMintedPlaceholderShape(token)) {
				// Its closing `$$` can open a real token.
				scan.lastIndex -= 2;
				continue;
			}
			atom = info?.id ? { type: "secret", ...info, id: info.id } : { type: "secret", id: "", ref: body };
		}
		if (at < match.index) parts.push(text.slice(at, match.index));
		parts.push(atom);
		at = match.index + token.length;
	}
	if (!at) return text;
	if (at < text.length) parts.push(text.slice(at));
	return parts;
}
