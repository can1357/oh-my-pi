import { TerminatorWait } from "./terminator-wait";
import { decodeValue } from "./coercion";
import { emitHermesToolCall } from "./hermes";
import { literalOpeners } from "./markup";
import type { InbandScanEvent, InbandScanner } from "./types";

const PLURAL_OPEN = "<tool_calls>";
const PLURAL_CLOSE = "</tool_calls>";
/** Singular `<tool_call>` sections: the Qwen-Coder chat-template leak shape. */
const SINGULAR_OPEN = "<tool_call>";
const SINGULAR_CLOSE = "</tool_call>";
/** What opens a call for this scanner. */
export const QWEN_XML_MARKUP = literalOpeners([PLURAL_OPEN, SINGULAR_OPEN]);
const TOOL_ELEMENT = /^<([A-Za-z_][\w.-]*)(\s[^<>]*?)?\s*\/>$/s;
const ATTRIBUTE = /([A-Za-z_][\w.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
const FUNCTION_BLOCK = /<function=([^<>=\s]+)>([\s\S]*?)<\/function(?:=[^>]*)?>/g;
const PARAMETER_BLOCK = /<parameter=([^<>=\s]+)>([\s\S]*?)<\/parameter>/g;

export class QwenXmlInbandScanner implements InbandScanner {
	/** String-typed parameters of each tool: kept verbatim, never JSON-decoded. */
	readonly #stringArgs: (toolName: string) => ReadonlySet<string>;
	#buffer = "";
	#insideSection = false;
	#sectionClose = PLURAL_CLOSE;
	readonly #closeWait = new TerminatorWait();

	constructor(stringArgs: (toolName: string) => ReadonlySet<string> = () => new Set()) {
		this.#stringArgs = stringArgs;
	}

	feed(chunk: string): InbandScanEvent[] {
		if (this.#closeWait.absorb(chunk)) return [];
		this.#buffer = this.#closeWait.release(this.#buffer) + chunk;
		const events = this.#drain(false);
		if (this.#insideSection) this.#closeWait.arm(this.#sectionClose, this.#buffer);
		return events;
	}

	flush(): InbandScanEvent[] {
		this.#buffer = this.#closeWait.release(this.#buffer);
		return this.#drain(true);
	}

	#drain(flush: boolean): InbandScanEvent[] {
		const events: InbandScanEvent[] = [];
		while (this.#buffer.length > 0) {
			if (!this.#insideSection) {
				const plural = this.#buffer.indexOf(PLURAL_OPEN);
				const singular = this.#buffer.indexOf(SINGULAR_OPEN);
				// A singular open cannot precede a plural one at the same offset
				// (`<tool_call>` never matches inside `<tool_calls>`).
				const open = plural >= 0 && (singular < 0 || plural <= singular) ? plural : singular;
				if (open >= 0) {
					if (open > 0) events.push({ type: "text", text: this.#buffer.slice(0, open) });
					const isPlural = this.#buffer.startsWith(PLURAL_OPEN, open);
					this.#sectionClose = isPlural ? PLURAL_CLOSE : SINGULAR_CLOSE;
					this.#buffer = this.#buffer.slice(open + (isPlural ? PLURAL_OPEN : SINGULAR_OPEN).length);
					this.#insideSection = true;
					continue;
				}
				if (flush) {
					events.push({ type: "text", text: this.#buffer });
					this.#buffer = "";
					break;
				}
				const held = longestSuffixPrefix(this.#buffer, PLURAL_OPEN);
				const visibleLength = this.#buffer.length - held;
				if (visibleLength > 0) {
					events.push({ type: "text", text: this.#buffer.slice(0, visibleLength) });
					this.#buffer = this.#buffer.slice(visibleLength);
				}
				break;
			}

			const singular = this.#sectionClose === SINGULAR_CLOSE;
			const opener = singular ? SINGULAR_OPEN : PLURAL_OPEN;
			const close = this.#buffer.indexOf(this.#sectionClose);
			if (close < 0) {
				// An unterminated section is no call: what the model wrote stays visible.
				if (flush) {
					events.push({ type: "text", text: opener + this.#buffer });
					this.#buffer = "";
				}
				break;
			}
			const section = this.#buffer.slice(0, close);
			const callsBefore = events.length;
			// Self-closing call elements (`<read path="…" />`) are a plural-section
			// shape only. A singular `<tool_call>` body is a function block or a
			// hermes-JSON object; scanning it for elements would turn any `<br/>`
			// inside a parameter value into a phantom tool call.
			if (!singular) {
				for (const element of section.match(/<[^<>]+\/>/gs) ?? []) {
					const call = parseToolElement(element);
					if (!call) continue;
					const id = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
					events.push({ type: "toolStart", id, name: call.name });
					events.push({ type: "toolEnd", id, name: call.name, arguments: call.arguments, rawBlock: element });
				}
			}
			let sawFunctionBlock = false;
			for (const block of section.matchAll(FUNCTION_BLOCK)) {
				sawFunctionBlock = true;
				const call = parseFunctionBlock(block[1]!, block[2] ?? "", this.#stringArgs(block[1]!));
				const id = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
				events.push({ type: "toolStart", id, name: call.name });
				events.push({ type: "toolEnd", id, name: call.name, arguments: call.arguments, rawBlock: block[0] });
			}
			// A singular section without a `<function=` block is the hermes-JSON
			// call shape most of the `qwen` class emits natively (`<tool_call>{"name":
			// …,"arguments":…}</tool_call>`) or unterminated prose the healing pattern
			// routes here. Reuse the hermes parser so those calls are not swallowed.
			if (singular && !sawFunctionBlock) {
				emitHermesToolCall(section, `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`, false, events);
			}
			// A section no shape parses is literal text the model wrote, not a call to swallow.
			if (events.length === callsBefore) {
				events.push({ type: "text", text: opener + section + this.#sectionClose });
			}
			this.#buffer = this.#buffer.slice(close + this.#sectionClose.length);
			this.#insideSection = false;
		}
		return events;
	}
}

function parseToolElement(element: string): { name: string; arguments: Record<string, unknown> } | undefined {
	const match = TOOL_ELEMENT.exec(element);
	if (!match) return undefined;
	const args: Record<string, unknown> = {};
	for (const attribute of match[2]?.matchAll(ATTRIBUTE) ?? []) {
		args[attribute[1]!] = attribute[3] ?? attribute[4] ?? "";
	}
	return { name: match[1]!, arguments: args };
}

/**
 * Parse a Qwen-Coder chat-template call block:
 * `<function=name>` … `<parameter=key>value</parameter>` … `</function>`
 * (the closing tag may spell the name back, `</function=name>`). Parameter
 * bodies are read literally by delimiter matching — never HTML-escaped. A
 * string-typed parameter (`stringArgs`) is kept verbatim, so `123` or a JSON
 * file's content stays text; any other value is JSON-decoded when it parses.
 */
function parseFunctionBlock(
	name: string,
	body: string,
	stringArgs: ReadonlySet<string>,
): { name: string; arguments: Record<string, unknown> } {
	const args: Record<string, unknown> = {};
	for (const [, key, raw = ""] of body.matchAll(PARAMETER_BLOCK)) {
		// The template writes the value on its own lines between the tags; strip one
		// boundary newline from each edge so the value matches what the model meant.
		const value = raw.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
		args[key!] = stringArgs.has(key!) ? value : decodeValue(value);
	}
	return { name, arguments: args };
}

function longestSuffixPrefix(text: string, target: string): number {
	const max = Math.min(text.length, target.length - 1);
	for (let length = max; length > 0; length--) {
		if (text.endsWith(target.slice(0, length))) return length;
	}
	return 0;
}
