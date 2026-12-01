import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { splitPath } from "../search-common";

/** One path per row (`find`, `ls -1`, `grep -l`). */
export const PATH_LIST = { kind: "paths" } as const;
export type PathListOutput = typeof PATH_LIST;

/** A path as the terminal's file rows paint it (`pathText`): the directory dim, the name in the file color. */
export function filePathSpans(path: string): TspSpan[] {
	const { dir, name } = splitPath(path);
	const file: TspSpan = { t: name, s: "customMessageLabel" };
	return dir ? [{ t: dir, s: "dim" }, file] : [file];
}

/** Path rows `[start, end)`. A terminal ls may use columns even without -C: ambiguous rows and directory headings stay plain. */
export function stylePathRows(lines: readonly string[], rows: TspText[], start: number, end: number): void {
	for (let i = start; i < end; i++) {
		const line = lines[i]!;
		if (!line || line.includes("\t") || line.includes("  ") || line.endsWith(":")) continue;
		if (line.endsWith("/") || languageFromPath(line)) rows[i] = filePathSpans(line);
	}
}
