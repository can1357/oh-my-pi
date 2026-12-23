import type { RichText, RichTextPart } from "@oh-my-pi/pi-wire";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { isMintedPlaceholderShape, PLACEHOLDER_RE } from "../secrets/placeholder";
import { isReservedWireReferenceBase } from "./wire-reference";

/**
 * Prompt text with its secret tokens as atoms: named where `obfuscator` knows them, unnamed where only
 * another session can have written them (the model never gets those). Any other `$$…$$` run, such as the
 * math `$$2026$$`, stays as typed.
 */
export function richTextFromPromptText(text: string, obfuscator?: SecretObfuscator): RichText {
	if (!text.includes("$$")) return text;
	const parts: RichTextPart[] = [];
	let at = 0;
	const scan = new RegExp(PLACEHOLDER_RE.source, "g");
	const overlap = new RegExp(PLACEHOLDER_RE.source, "y");
	for (let match = scan.exec(text); match; match = scan.exec(text)) {
		const token = match[0];
		const ref = token.slice(2, -2);
		const info = obfuscator?.describePlaceholder(token);
		if (!info) {
			// The closing `$$` can open a token the session knows, which wins over a mere shape.
			overlap.lastIndex = scan.lastIndex - 2;
			const next = overlap.exec(text)?.[0];
			const minted = isMintedPlaceholderShape(token) && !isReservedWireReferenceBase(ref.replace(/^.*_|:.$/g, ""));
			const opensKnown = next !== undefined && obfuscator?.describePlaceholder(next) !== undefined;
			if (!minted || opensKnown) scan.lastIndex -= 2;
			// Before a known token, a bare base reads as text; one with a name or case suffix is still masked.
			if (!minted || (opensKnown && !/[_:]/.test(ref))) continue;
		}
		if (at < match.index) parts.push(text.slice(at, match.index));
		parts.push(info?.id ? { type: "secret", ...info, id: info.id } : { type: "secret", id: "", ref });
		at = scan.lastIndex;
	}
	if (!at) return text;
	if (at < text.length) parts.push(text.slice(at));
	return parts;
}
