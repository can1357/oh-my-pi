import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import type { TspText } from "@oh-my-pi/pi-wire";
import { pathSpans } from "../search-common";

/** One path per row (`find`, `ls -1`, `grep -l`). */
export const PATH_LIST = { kind: "paths" } as const;
export type PathListOutput = typeof PATH_LIST;

/** A listed file's name in the file color, as the terminal's file rows paint it (`pathText`). */
export const FILE_NAME_STYLE = "customMessageLabel";

/** Path rows `[start, end)`. A terminal ls may use columns even without -C: ambiguous rows and directory headings stay plain. */
export function stylePathRows(lines: readonly string[], rows: TspText[], start: number, end: number): void {
	for (let i = start; i < end; i++) {
		const line = lines[i]!;
		if (!line || line.includes("\t") || line.includes("  ") || line.endsWith(":")) continue;
		if (line.endsWith("/") || languageFromPath(line)) rows[i] = pathSpans(line, undefined, FILE_NAME_STYLE);
	}
}
