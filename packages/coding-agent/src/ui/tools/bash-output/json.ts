import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { classifyJsonPrefix, jsonContainerEnd } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { COLUMN_ELLIPSIS } from "../../../tools/streaming-output";
import { PREVIEW_WINDOW_ROWS } from "../../styles/tools/frame";

// Reject prose and bracketed log levels before scanning for a closing delimiter.
const JSON_START = /^([ \t]*)(?:\{[ \t]*["}]|\[[ \t]*(?:[[{"\]\d-]|true|false|null))/;
const ANY_JSON_LINE = new RegExp(JSON_START.source, "m");

/** Color just the first container. Its suffix is output, not input to the JSON grammar. */
export function leadingJsonSpans(line: string, columnCut: boolean): TspSpan[] | undefined {
	const opener = JSON_START.exec(line);
	if (!opener || (columnCut && line.endsWith(COLUMN_ELLIPSIS))) return undefined;
	const start = opener[1]!.length;
	const end = jsonContainerEnd(line, start);
	if (end < 0) return undefined;
	const json = line.slice(0, end);
	if (classifyJsonPrefix(json) !== "complete") return undefined;

	const spans = highlightSpans(json, "json")[0]!;
	if (end < line.length) spans.push({ t: line.slice(end) });
	return spans;
}

export interface DetectedJsonRows {
	readonly kind: "detected-json";
	readonly rows: TspText[];
}

/**
 * Inspect the rows either view can show (the `previewLines` fold or the terminal's taller tail window;
 * all of them when open). Don't split or tokenize hidden output to decide on a plain pane.
 */
export function detectJsonRows(
	text: string,
	previewLines: number | undefined,
	columnCut = false,
): DetectedJsonRows | undefined {
	const limit = previewLines === undefined ? undefined : Math.max(previewLines, PREVIEW_WINDOW_ROWS);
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
