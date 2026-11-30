import { highlightSpans, supportsLanguage } from "@oh-my-pi/pi-tui/text/highlight";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import type { TspText } from "@oh-my-pi/pi-wire";
import { JSON_LINES_OUTPUT } from "./json";

export type BashFileFormat = string | typeof JSON_LINES_OUTPUT;

/** Whole source lines a selection (`grep`, `sed -n '/re/p'`) left without their neighbors: each row is colored alone. */
export interface SelectedLinesOutput {
	readonly kind: "lines";
	readonly language: string;
	/** rg's one operand, which may name a directory: rows under its path show it did, and stay plain. */
	readonly operand?: string;
}

/** A filename that can impersonate the end of a numbered search prefix. */
export const PATH_LINE_DELIMITER = /:\d+(?::|$)/;
const JSON_LINES_PATH = /\.(?:jsonl|ndjson)$/i;

export function fileLanguage(path: string): string | undefined {
	const lang = languageFromPath(path);
	return lang && supportsLanguage(lang) ? lang : undefined;
}

export function fileOutputFormat(path: string): BashFileFormat | undefined {
	return JSON_LINES_PATH.test(path) ? JSON_LINES_OUTPUT : fileLanguage(path);
}

/** A file format after a selection: a grammar's rows lose their lexical context; JSON Lines records stand alone anyway. */
export function selectedLines(
	format: BashFileFormat,
	operand?: string,
): SelectedLinesOutput | typeof JSON_LINES_OUTPUT {
	return typeof format === "string" ? { kind: "lines", language: format, operand } : format;
}

/** The prefix is terminal metadata, never input to the file's grammar. */
export function styleMatchBody(line: string, start: number, language: string | undefined): TspText {
	if (!language || start === line.length) return line;
	return [{ t: line.slice(0, start) }, ...highlightSpans(line.slice(start), language)[0]!];
}
