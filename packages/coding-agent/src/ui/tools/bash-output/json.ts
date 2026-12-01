import { classifyJsonPrefix, jsonContainerEnd } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { COLUMN_ELLIPSIS } from "../../../tools/streaming-output";

// Reject prose and bracketed log levels before scanning for a closing delimiter.
const JSON_START = /^([ \t]*)(?:\{[ \t]*["}]|\[[ \t]*(?:[[{"\]\d-]|true|false|null))/;
const ANY_JSON_LINE = new RegExp(JSON_START.source, "m");
// Once validated, the only gaps between these tokens are punctuation.
const JSON_TOKEN = /"(?:[^"\\]|\\[\s\S])*"|[-+\d.eE]+|true|false|null|[ \t\r]+/g;

/** Color just the first container. Its suffix is output, not input to the JSON grammar. */
export function leadingJsonSpans(line: string, columnCut: boolean): TspSpan[] | undefined {
	const opener = JSON_START.exec(line);
	if (!opener || (columnCut && line.endsWith(COLUMN_ELLIPSIS))) return undefined;
	const start = opener[1]!.length;
	const end = jsonContainerEnd(line, start);
	if (end < 0) return undefined;
	const json = line.slice(0, end);
	if (classifyJsonPrefix(json) !== "complete") return undefined;

	const spans: TspSpan[] = [];
	let cursor = 0;
	for (let match = JSON_TOKEN.exec(json); match; match = JSON_TOKEN.exec(json)) {
		const token = match[0];
		const c = token[0];
		if (cursor < match.index) spans.push({ t: json.slice(cursor, match.index), s: "syntaxPunctuation" });
		if (c === '"') spans.push({ t: token, s: "syntaxString" });
		else if (c === " " || c === "\t" || c === "\r") spans.push({ t: token });
		else if (c === "t" || c === "f" || c === "n") spans.push({ t: token, s: "syntaxKeyword" });
		else spans.push({ t: token, s: "syntaxNumber" });
		cursor = JSON_TOKEN.lastIndex;
	}
	if (cursor < json.length) spans.push({ t: json.slice(cursor), s: "syntaxPunctuation" });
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
