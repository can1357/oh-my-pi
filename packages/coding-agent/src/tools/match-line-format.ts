/**
 * Format one grep/ast-grep match row: `*` marks a match, a space a context line. Hashline mode uses the editable
 * `LINE:content` shape under a snapshot-tag header; plain mode the display-only `LINE|content`. Never padded.
 */
export function formatMatchLine(
	lineNumber: number,
	line: string,
	isMatch: boolean,
	options: { useHashLines: boolean },
): string {
	return `${isMatch ? "*" : " "}${lineNumber}${options.useHashLines ? ":" : "|"}${line}`;
}
