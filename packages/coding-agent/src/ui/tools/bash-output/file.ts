import { supportsLanguage } from "@oh-my-pi/pi-tui/text/highlight";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";

/** Whole source lines a selection (`grep`, `sed -n '/re/p'`) left without their neighbors: each row is colored alone. */
export interface SelectedLinesOutput {
	readonly kind: "lines";
	readonly language: string;
	/** rg's one operand, which may name a directory: rows under its path show it did, and stay plain. */
	readonly operand?: string;
}

/** A filename that can impersonate the end of a numbered search prefix. */
export const PATH_LINE_DELIMITER = /:\d+(?::|$)/;

export function fileLanguage(path: string): string | undefined {
	const lang = languageFromPath(path);
	return lang && supportsLanguage(lang) ? lang : undefined;
}

/** A grammar after a selection: its rows lose their lexical context. */
export function selectedLines(language: string, operand?: string): SelectedLinesOutput {
	return { kind: "lines", language, operand };
}
