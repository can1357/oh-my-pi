import type { RichText, RichTextPart } from "@oh-my-pi/pi-wire";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { isMintedPlaceholderShape, PLACEHOLDER_RE } from "../secrets/placeholder";
import { isReservedWireReferenceBase } from "./wire-reference";

/** Whether omp can have written `token` in another session. */
function isForeignToken(token: string): boolean {
	return (
		isMintedPlaceholderShape(token) && !isReservedWireReferenceBase(token.replace(/^.*_|^\$\$|(?::.)?\$\$$/g, ""))
	);
}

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
			// The closing `$$` can open the next token: at its second `$` when a third one follows, else at its first.
			const opening = scan.lastIndex - (text[scan.lastIndex] === "$" ? 1 : 2);
			overlap.lastIndex = opening;
			const next = overlap.exec(text)?.[0];
			const opensKnown = next !== undefined && obfuscator?.describePlaceholder(next) !== undefined;
			const foreign = isForeignToken(token);
			// A known token wins over a mere shape. After math, a bare base is text, such as a word between two runs.
			const opensForeign = !foreign && next !== undefined && /[_:]/.test(next) && isForeignToken(next);
			if (opensKnown || opensForeign) scan.lastIndex = opening;
			// Before a known token, a bare base reads as text; one with a name or case suffix is still masked.
			if (!foreign || (opensKnown && !/[_:]/.test(ref))) continue;
		}
		if (at < match.index) parts.push(text.slice(at, match.index));
		parts.push(info?.id ? { type: "secret", ...info, id: info.id } : { type: "secret", id: "", ref });
		at = scan.lastIndex;
	}
	if (!at) return text;
	if (at < text.length) parts.push(text.slice(at));
	return parts;
}
