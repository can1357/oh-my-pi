import { supportsLanguage } from "@oh-my-pi/pi-tui/text/highlight";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";

/** Whole source lines a selection (`grep`, `sed -n '/re/p'`) left without their neighbors: each row is colored alone. */
export interface SelectedLinesOutput {
	readonly kind: "lines";
	readonly language: string;
}

export function fileLanguage(path: string): string | undefined {
	const lang = languageFromPath(path);
	return lang && supportsLanguage(lang) ? lang : undefined;
}
