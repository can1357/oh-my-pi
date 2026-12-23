import type { RichText, RichTextPart } from "@oh-my-pi/pi-wire";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { isMintedPlaceholderShape, PLACEHOLDER_RE } from "../secrets/placeholder";
import { isReservedWireReferenceBase } from "./wire-reference";

/**
 * Prompt text with its secret tokens as atoms: named where `obfuscator` knows them, unnamed where only
 * another session can have written them. Any other `$$…$$` run, such as the math `$$2026$$`, stays as typed.
 */
export function richTextFromPromptText(text: string, obfuscator?: SecretObfuscator): RichText {
	if (!text.includes("$$")) return text;
	const parts: RichTextPart[] = [];
	let at = 0;
	const scan = new RegExp(PLACEHOLDER_RE.source, "g");
	for (let match = scan.exec(text); match; match = scan.exec(text)) {
		const token = match[0];
		const ref = token.slice(2, -2);
		const info = obfuscator?.describePlaceholder(token);
		if (!info && (!isMintedPlaceholderShape(token) || isReservedWireReferenceBase(ref))) {
			// Its closing `$$` can open a real token.
			scan.lastIndex -= 2;
			continue;
		}
		if (at < match.index) parts.push(text.slice(at, match.index));
		parts.push(info?.id ? { type: "secret", ...info, id: info.id } : { type: "secret", id: "", ref });
		at = scan.lastIndex;
	}
	if (!at) return text;
	if (at < text.length) parts.push(text.slice(at));
	return parts;
}
