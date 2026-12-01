import { highlightSpans, supportsLanguage } from "@oh-my-pi/pi-tui/text/highlight";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import type { TspText } from "@oh-my-pi/pi-wire";

/** Whole source lines a selection (`grep`, `sed -n '/re/p'`) left without their neighbors: each row is colored alone. */
export interface SelectedLinesOutput {
	readonly kind: "lines";
	readonly language: string;
}

export function fileLanguage(path: string): string | undefined {
	const lang = languageFromPath(path);
	return lang && supportsLanguage(lang) ? lang : undefined;
}

/** The prefix is terminal metadata, never input to the file's grammar. */
export function styleMatchBody(line: string, start: number, language: string | undefined): TspText {
	if (!language || start === line.length) return line;
	return [{ t: line.slice(0, start) }, ...highlightSpans(line.slice(start), language)[0]!];
}
