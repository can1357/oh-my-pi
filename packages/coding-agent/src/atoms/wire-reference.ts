import { escapeXmlAttribute } from "@oh-my-pi/pi-utils";

const KINDS = "IMG|VID|AUD|ATT|MDL|SEC";
const NUMBER = "[1-9][0-9]*";

/** A short reference body reserved for typed atoms, never a secret digest. */
export const WIRE_REFERENCE_ID = `(?:${KINDS})${NUMBER}`;
const ID_RE = new RegExp(`^${WIRE_REFERENCE_ID}$`);
const REFERENCE_RE = new RegExp(String.raw`\$\$(${KINDS})(${NUMBER})\$\$`, "g");
const MODEL_AGENT_RE = /^m([1-9][0-9]*)$/;

/** The namespace of a model-facing atom reference (`$$IMG1$$`, `$$VID1$$`, `$$AUD1$$`, `$$ATT1$$`, `$$MDL1$$`, `$$SEC1$$`). */
export type WireReferenceKind = "IMG" | "VID" | "AUD" | "ATT" | "MDL" | "SEC";

/** A bare typed reference in provider text. */
export interface WireReference {
	readonly token: string;
	readonly index: number;
	readonly kind: WireReferenceKind;
	readonly n: number;
}

/** Test whether a body is reserved; a secret's authenticated digest must not use it. */
export function isReservedWireReferenceBase(base: string): boolean {
	return ID_RE.test(base);
}

/** Format a bare model-facing reference token such as `$$IMG1$$` or `$$SEC1$$`. */
export function formatWireReference(kind: WireReferenceKind, n: number): string {
	return `$$${kind}${n}$$`;
}

/** Parse a model-mention agent pseudonym (`m1`) into its 1-based reference number. */
export function modelAgentRefNumber(agent: string | undefined): number | undefined {
	if (!agent) return undefined;
	const match = MODEL_AGENT_RE.exec(agent);
	if (!match) return undefined;
	const n = Number(match[1]);
	return Number.isSafeInteger(n) ? n : undefined;
}

/** Format an XML definition emitted in user-side prompts (self-closing when `body` is omitted). */
export function formatWireXmlTag(
	tag: string,
	attrs: Readonly<Record<string, string | undefined>>,
	body?: string,
): string {
	let head = `<${tag}`;
	for (const [key, value] of Object.entries(attrs)) {
		if (value === undefined) continue;
		const inline = value.replace(/[\r\n]+/g, " ");
		head += ` ${key}="${escapeXmlAttribute(inline)}"`;
	}
	return body === undefined ? `${head}/>` : `${head}>\n${body}\n</${tag}>`;
}

/** Find bare `$$IMG1$$` / `$$VID1$$` / `$$ATT1$$` / `$$MDL1$$` / `$$SEC1$$` references in text. */
export function* scanWireReferences(text: string): IterableIterator<WireReference> {
	if (!text.includes("$$")) return;
	for (const match of text.matchAll(REFERENCE_RE)) {
		const kind = match[1];
		if (kind !== "IMG" && kind !== "VID" && kind !== "AUD" && kind !== "ATT" && kind !== "MDL" && kind !== "SEC")
			continue;
		const n = Number(match[2]);
		if (Number.isSafeInteger(n)) yield { kind, n, token: match[0], index: match.index };
	}
}
