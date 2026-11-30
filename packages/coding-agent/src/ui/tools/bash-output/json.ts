import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { classifyJsonPrefix, jsonContainerEnd } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { COLUMN_ELLIPSIS } from "../../../tools/streaming-output";
import { nameTable } from "./args";

export const JSON_OUTPUT = { kind: "json-output" } as const;
export const JSON_LINES_OUTPUT = { kind: "json-lines" } as const;
export type BashJsonOutput = typeof JSON_OUTPUT | typeof JSON_LINES_OUTPUT;

// Allow known JSON-producing modes only, including combined short flags. In particular, raw
// output can print a string whose contents look exactly like a serialized object.
const JQ_SWITCHES = /^-[acenRsSM]+$/;
const JQ_LONG = nameTable(
	"--ascii-output --compact-output --exit-status --monochrome-output --null-input --raw-input --slurp --sort-keys --tab",
);

export function jqOutputFormat(argv: readonly string[]): typeof JSON_OUTPUT | undefined {
	if (argv[0] !== "jq") return undefined;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") break;
		if (arg === "--arg" || arg === "--argjson") {
			// Both operands are data, even if the value looks like an output switch.
			i += 2;
			if (i >= argv.length) return undefined;
			continue;
		}
		if (arg.startsWith("-") && arg !== "-" && !JQ_SWITCHES.test(arg) && !Object.hasOwn(JQ_LONG, arg))
			return undefined;
	}
	return JSON_OUTPUT;
}

// Unlike JSONL, jq writes standalone values in column zero. After `tail`, an
// indented {} or [] can be the surviving child of a missing pretty-printed root.
const JQ_RECORD_START = /^[[{]/;
const JSONL_RECORD_START = /^[ \t]*[[{]/;
const RECORD_END = /[\]}][ \t]*$/;

function validJson(text: string): boolean {
	return classifyJsonPrefix(text) === "complete";
}

export function styleJsonRows(
	lines: readonly string[],
	rows: TspText[],
	first: number,
	end: number,
	start: number,
	format: BashJsonOutput,
): void {
	const jq = format.kind === "json-output";
	const recordStart = jq ? JQ_RECORD_START : JSONL_RECORD_START;
	for (let i = jq ? first : start; i < end; i++) {
		const line = lines[i]!;
		// jq's pretty printer puts the root delimiters alone in column zero. Inspect hidden
		// rows too: an independently valid nested object is not proof the root is complete.
		if (jq && (line === "{" || line === "[")) {
			const begin = i;
			const closer = line === "{" ? "}" : "]";
			i++;
			while (i < end && lines[i] !== closer) i++;
			if (i >= end) return;
			if (i < start) continue;
			const document = lines.slice(begin, i + 1).join("\n");
			if (!validJson(document)) continue;
			const visible = Math.max(start, begin);
			// Tokenize with the root in context so folding cannot change a key or delimiter's style.
			const colored = highlightSpans(document, "json");
			for (let j = visible; j <= i; j++) rows[j] = colored[j - begin]!;
		} else if (i >= start && recordStart.test(line) && RECORD_END.test(line) && validJson(line)) {
			rows[i] = highlightSpans(line, "json")[0]!;
		}
	}
}

// Reject prose and bracketed log levels before scanning for a closing delimiter.
const JSON_START = /^([ \t]*)(?:\{[ \t]*["}]|\[[ \t]*(?:[[{"\]\d-]|true|false|null))/;
const ANY_JSON_LINE = new RegExp(JSON_START.source, "m");
const JSON_TOKEN = /"(?:[^"\\]|\\[\s\S])*"|[-+\d.eE]+|true|false|null|[{}[\]:,]+|[ \t]+/g;

/** Color just the first container. Its suffix is output, not input to the JSON grammar. */
export function leadingJsonSpans(line: string, columnCut: boolean): TspSpan[] | undefined {
	const opener = JSON_START.exec(line);
	if (!opener || (columnCut && line.endsWith(COLUMN_ELLIPSIS))) return undefined;
	const start = opener[1]!.length;
	const end = jsonContainerEnd(line, start);
	if (end < 0) return undefined;
	const json = line.slice(start, end);
	if (!validJson(json)) return undefined;

	// The strict scanner already validated the tokens. No parsed object or native grammar round trip.
	const spans: TspSpan[] = start ? [{ t: line.slice(0, start) }] : [];
	for (let match = JSON_TOKEN.exec(json); match; match = JSON_TOKEN.exec(json)) {
		const t = match[0];
		const c = t.charAt(0);
		if (c === " " || c === "\t") spans.push({ t });
		else if (c === '"') spans.push({ t, s: "syntaxString" });
		else if (c === "t" || c === "f" || c === "n") spans.push({ t, s: "syntaxKeyword" });
		else if (c === "-" || (c >= "0" && c <= "9")) spans.push({ t, s: "syntaxNumber" });
		else spans.push({ t, s: "syntaxPunctuation" });
	}
	if (end < line.length) spans.push({ t: line.slice(end) });
	return spans;
}

export interface DetectedJsonRows {
	readonly kind: "detected-json";
	readonly rows: TspText[];
}

/** Inspect the visible tail first. Don't split or tokenize hidden output to decide on a plain pane. */
export function detectJsonRows(
	text: string,
	limit: number | undefined,
	columnCut = false,
): DetectedJsonRows | undefined {
	if (limit === undefined && !ANY_JSON_LINE.test(text)) return undefined;
	let rows: TspText[] | undefined;
	let end = text.length;
	for (let fromEnd = 0; end >= 0 && (limit === undefined || fromEnd < limit); fromEnd++) {
		const newline = end > 0 ? text.lastIndexOf("\n", end - 1) : -1;
		const crlf = end < text.length && text.charCodeAt(end - 1) === 13;
		const spans = leadingJsonSpans(text.slice(newline + 1, crlf ? end - 1 : end), columnCut);
		if (spans) {
			rows ??= text.split(/\r?\n/);
			rows[rows.length - 1 - fromEnd] = spans;
		}
		end = newline;
	}
	return rows && { kind: "detected-json", rows };
}
