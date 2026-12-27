import type { RichText, TspMarkdownProps } from "@oh-my-pi/pi-wire";
import {
	richTextFromProviderText,
	richTextToMarkdownView,
	richTextToSpans,
	type WireReferenceResolver,
} from "../../atoms";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { copyKeepingUnreadShellTrace, isUnreadShellTrace } from "../../session/session-persistence";
import { stripPendingSecretPlaceholderSuffix } from "../../secrets/placeholder";
import { buildAtomHovercard } from "./atom-hovercard";

/** A complete `$$…$$` run at the end of streamed text: its closing `$$` is not a token's opening. */
const CLOSED_RUN_RE = /\$\$(?:[A-Z0-9]+_)?[A-Z0-9]+(?::[ULCM])?\$\$$/;

/** A verified token may name a session secret or bound session atom; unknown tokens are masked, math stays literal. */
function displayRichText(
	text: string,
	obfuscator?: SecretObfuscator,
	streaming?: boolean,
	resolver?: WireReferenceResolver,
): RichText {
	if (!text.includes("$")) return text;
	const rich = richTextFromProviderText(text, obfuscator, resolver, true);
	if (!streaming) return rich;
	// A delta can also end at the first `$` of the closing delimiter.
	const stripPending = (value: string): string =>
		CLOSED_RUN_RE.test(value)
			? value
			: stripPendingSecretPlaceholderSuffix(stripPendingSecretPlaceholderSuffix(value));
	if (typeof rich === "string") return stripPending(rich);
	// The closing delimiter of a complete token isn't a pending opener. Only inspect the prose
	// after the final atom, never the source which still contains the original token.
	if (!Array.isArray(rich)) return rich;
	const tail = rich.at(-1);
	if (typeof tail !== "string") return rich;
	const safeTail = stripPending(tail);
	return safeTail === tail ? rich : [...rich.slice(0, -1), safeTail];
}

/** Positional marks and hovercards for Markdown surfaces; undefined when no substitution occurred. */
export function providerTextView(
	text: string,
	obfuscator?: SecretObfuscator,
	streaming?: boolean,
	resolver?: WireReferenceResolver,
) {
	const rich = displayRichText(text, obfuscator, streaming, resolver);
	return rich === text
		? undefined
		: richTextToMarkdownView(rich, { hovercard: atom => buildAtomHovercard(atom, { resolver }) });
}

/** `md` props of settled or `streaming` text: its secrets and session atoms as chips, the rest as written. */
export function providerMarkdown(
	text: string,
	obfuscator?: SecretObfuscator,
	streaming?: boolean,
): Pick<TspMarkdownProps, "text" | "marks"> {
	const view = providerTextView(text, obfuscator, streaming);
	return view ? { text: view.text, marks: view.marks } : { text };
}

/** Plain display labels for code, summaries and copy; never decrypt a placeholder. */
export function providerDisplayText(
	text: string,
	obfuscator?: SecretObfuscator,
	streaming?: boolean,
	resolver?: WireReferenceResolver,
): string {
	const rich = displayRichText(text, obfuscator, streaming, resolver);
	return typeof rich === "string"
		? rich
		: richTextToSpans(rich)
				.map(span => span.t)
				.join("");
}

/**
 * Project a JSON-shaped tool preview without modifying its args or result for execution/replay. A
 * packed shell trace not read yet stays unread: the card drawing it projects it when it reads it.
 */
export function providerDisplayData<T>(
	value: T,
	obfuscator?: SecretObfuscator,
	streaming?: boolean,
	resolver?: WireReferenceResolver,
): T {
	if (typeof value === "string") return providerDisplayText(value, obfuscator, streaming, resolver) as T;
	if (Array.isArray(value)) {
		let shown: unknown[] | undefined;
		for (let i = 0; i < value.length; i++) {
			const member = providerDisplayData(value[i], obfuscator, streaming, resolver);
			if (member !== value[i]) (shown ??= value.slice())[i] = member;
		}
		return (shown ?? value) as T;
	}
	if (value === null || typeof value !== "object") return value;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	const record = value as Record<string, unknown>;
	let shown: Record<string, unknown> | undefined;
	for (const key in record) {
		if (!Object.hasOwn(record, key) || isUnreadShellTrace(record, key)) continue;
		const displayKey = providerDisplayText(key, obfuscator, false, resolver);
		const before = record[key];
		const member = providerDisplayData(before, obfuscator, streaming, resolver);
		if (displayKey === key && member === before) continue;
		shown ??= copyKeepingUnreadShellTrace(record);
		let target = displayKey;
		if (target !== key) {
			delete shown[key];
			for (let n = 2; Object.hasOwn(shown, target); n++) target = `${displayKey} (${n})`;
		}
		shown[target] = member;
	}
	return shown ? (shown as T) : value;
}
