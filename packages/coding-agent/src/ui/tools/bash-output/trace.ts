import type { ShellTrace, ShellTraceHistoryEvent } from "@oh-my-pi/pi-wire";
import { COLUMN_ELLIPSIS } from "../../../tools/streaming-output";
import type { BashOutputFormat } from "./classify";
import { bashTraceProducers } from "./producers";

interface SourceLines {
	readonly first: number;
	readonly end: number;
	readonly format: BashOutputFormat;
}

/** Half-open ranges of complete logical lines. Gaps are terminal output, not source. */
interface TracedBashOutput {
	readonly kind: "traced";
	readonly ranges: readonly SourceLines[];
}

export type BashRowFormat = BashOutputFormat | { readonly kind: "lsp" };
export type BashDisplayFormat = BashRowFormat | TracedBashOutput;

/** Whitespace a settled result may have trimmed from the end of the shell's output. */
const TRIMMED_WHITESPACE = /[^\S\v\f]/;

function sameWriter(a: ShellTraceHistoryEvent, b: ShellTraceHistoryEvent): boolean {
	return (
		a.command !== undefined &&
		b.command !== undefined &&
		a.command.run === b.command.run &&
		a.command.vpid === b.command.vpid &&
		a.command.seq === b.command.seq &&
		a.u === b.u &&
		a.n === b.n &&
		a.segment === b.segment &&
		(b.vpid === undefined || b.vpid === b.command.vpid) &&
		a.fd === b.fd &&
		a.origin_fd === b.origin_fd &&
		!b.contributors?.length
	);
}

/**
 * Match a snapshot from the beginning, never by searching for similar output. The presenter trims trailing
 * whitespace. With `columnCut`, a displayed row ending in the ellipsis may stand for any longer traced row.
 */
export function tracedBashOutput(
	trace: ShellTrace,
	text: string,
	differencesOnly = false,
	columnCut = false,
): BashDisplayFormat | undefined {
	if (!text || !trace.history?.length || trace.historyTruncated) return undefined;
	const producer = bashTraceProducers(trace, differencesOnly);
	const ranges: SourceLines[] = [];
	let writer: ShellTraceHistoryEvent | undefined;
	let format: BashOutputFormat | undefined;
	let offset = 0;
	let line = 0;
	let atLineStart = true;
	let pendingCR = false;
	/** The column cap cut the current row: the rest of it up to the newline was dropped. */
	let cutting = false;
	let visibleEnd = 0;
	let first = 0;
	const finish = (end: number) => {
		end = Math.min(end, visibleEnd);
		if (format && first < end) ranges.push({ first, end, format });
	};

	for (const event of trace.history) {
		if (event.kind !== "Output") continue;
		const chunk = event.text;
		if (typeof chunk !== "string") return undefined;
		if (!chunk.length) continue;

		if (!writer || !sameWriter(writer, event)) {
			finish(line);
			format = producer(event);
			writer = format ? event : undefined;
			// When writers switch mid-line, neither owns that row. Resume at the next newline.
			first = line + (atLineStart ? 0 : 1);
		}

		// Match ordinary chunks in place. A trailing CR needs the next nonempty event
		// to prove it's a newline, but still belongs to the writer that emitted it.
		if (!pendingCR && !cutting && text.startsWith(chunk, offset) && !chunk.includes("\r")) {
			for (let lf = chunk.indexOf("\n"); lf >= 0; lf = chunk.indexOf("\n", lf + 1)) line++;
			offset += chunk.length;
			atLineStart = chunk.endsWith("\n");
			visibleEnd = line + (atLineStart ? 0 : 1);
			continue;
		}
		for (let i = 0; i < chunk.length; i++) {
			const c = chunk.charCodeAt(i);
			if (cutting) {
				if (c !== 10) continue;
				cutting = false;
			}
			if (pendingCR && c !== 10) return undefined;
			pendingCR = c === 13;
			atLineStart = c === 10;
			if (pendingCR) continue;

			if (offset < text.length) {
				if (atLineStart && text.charCodeAt(offset) === 13) offset++;
				// Where the cap cut a row, its ellipsis ends the displayed row. A row that ends in a real
				// ellipsis aligns the same way: the traced remainder is that ellipsis.
				const rowEnd = offset + COLUMN_ELLIPSIS.length;
				if (
					columnCut &&
					!atLineStart &&
					text.startsWith(COLUMN_ELLIPSIS, offset) &&
					(rowEnd === text.length || text[rowEnd] === "\n" || text.startsWith("\r\n", rowEnd))
				) {
					offset = rowEnd;
					visibleEnd = line + 1;
					cutting = true;
					continue;
				}
				if (text.charCodeAt(offset) !== c) return undefined;
				offset++;
				visibleEnd = line + 1;
			} else if (!TRIMMED_WHITESPACE.test(chunk[i]!)) {
				return undefined;
			}
			// Count even trimmed newlines: their writers can disqualify the last
			// visible row, but a change of writer on a later, hidden row cannot.
			if (atLineStart) line++;
		}
	}
	if (pendingCR) return undefined;
	const complete = offset === text.length;
	// A settled tool result may append a footer not emitted by the shell. Keep that suffix plain.
	const footerOnNextLine = atLineStart || text[offset] === "\n" || text.startsWith("\r\n", offset);
	if (!complete && (trace.status === undefined || !footerOnNextLine)) return undefined;
	finish(visibleEnd);
	if (!ranges.length) return undefined;
	const only = ranges[0]!;
	if (complete && ranges.length === 1 && only.first === 0 && only.end === visibleEnd) return only.format;
	return { kind: "traced", ranges };
}
