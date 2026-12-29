import type { RichText, TspMarkdownProps } from "@oh-my-pi/pi-wire";
import {
	richTextFromProviderText,
	richTextToMarkdownView,
	richTextToSpans,
	type WireReferenceResolver,
} from "../../atoms";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { stripPendingSecretPlaceholderSuffix } from "../../secrets/placeholder";
import { buildAtomHovercard } from "./atom-hovercard";

/** A complete `$$…$$` run at the end of streamed text: its closing `$$` is not a token's opening. */
const CLOSED_RUN_RE = /\$\$(?:[A-Z0-9]+_)?[A-Z0-9]+(?::[ULCM])?\$\$$/;

function stripPendingTail(text: string): string {
	if (text.endsWith("$$") && CLOSED_RUN_RE.test(text)) return text;
	const stripped = stripPendingSecretPlaceholderSuffix(text);
	// A delta can also end at the first `$` of the closing delimiter.
	return stripped === text ? text : stripPendingSecretPlaceholderSuffix(stripped);
}

/** A verified token may name a session secret or bound session atom; unknown tokens are masked, math stays literal. */
function displayRichText(
	text: string,
	obfuscator?: SecretObfuscator,
	streaming?: boolean,
	resolver?: WireReferenceResolver,
): RichText {
	// Shell traces often contain many `$VAR`s but no token delimiter. Only a final `$` can be pending.
	const open = text.indexOf("$$");
	if (open < 0) return streaming && text.endsWith("$") ? text.slice(0, -1) : text;
	const rich = text.indexOf("$$", open + 2) < 0 ? text : richTextFromProviderText(text, obfuscator, resolver, true);
	if (!streaming) return rich;
	if (typeof rich === "string") return stripPendingTail(rich);
	// Only inspect prose after the final atom, never the source which still contains its token.
	if (!Array.isArray(rich)) return rich;
	const tail = rich.at(-1);
	if (typeof tail !== "string") return rich;
	const safeTail = stripPendingTail(tail);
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
	if (typeof rich === "string") return rich;
	let out = "";
	for (const span of richTextToSpans(rich)) out += span.t;
	return out;
}

function setProjectedProperty(
	record: Record<string, unknown>,
	shown: Record<string, unknown> | undefined,
	key: string,
	displayKey: string,
	member: unknown,
): Record<string, unknown> {
	const out = shown ?? { ...record };
	let target = displayKey;
	if (target !== key) {
		delete out[key];
		for (let n = 2; Object.hasOwn(out, target); n++) target = `${displayKey} (${n})`;
	}
	out[target] = member;
	return out;
}

function project(
	value: unknown,
	obfuscator?: SecretObfuscator,
	streaming?: boolean,
	resolver?: WireReferenceResolver,
): unknown {
	if (typeof value === "string") return providerDisplayText(value, obfuscator, streaming, resolver);
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		let shown: unknown[] | undefined;
		for (let i = 0; i < value.length; i++) {
			const before: unknown = value[i];
			// Binary trace data can contain many thousands of numbers.
			if (typeof before !== "string" && (before === null || typeof before !== "object")) continue;
			const member = project(before, obfuscator, streaming, resolver);
			if (member !== before) (shown ??= value.slice())[i] = member;
		}
		return shown ?? value;
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	const record = value as Record<string, unknown>;
	let shown: Record<string, unknown> | undefined;
	for (const key in record) {
		if (!Object.hasOwn(record, key)) continue;
		const displayKey = key.includes("$$") ? providerDisplayText(key, obfuscator, false, resolver) : key;
		const before = record[key];
		const member = project(before, obfuscator, streaming, resolver);
		if (displayKey !== key || member !== before) {
			shown = setProjectedProperty(record, shown, key, displayKey, member);
		}
	}
	return shown ?? value;
}

/** Project a JSON-shaped tool preview without modifying its args or result for execution/replay. */
export function providerDisplayData<T>(
	value: T,
	obfuscator?: SecretObfuscator,
	streaming?: boolean,
	resolver?: WireReferenceResolver,
): T {
	return project(value, obfuscator, streaming, resolver) as T;
}
