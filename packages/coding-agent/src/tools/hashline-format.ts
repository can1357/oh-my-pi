/** Hashline primitives: `formatHashlineHeader(path, tag)`, `formatNumberedLines(text, startLine?)`, prefix stripping, truncation notices. */
export {
	hashlineFormatHeader as formatHashlineHeader,
	hashlineFormatNumberedLines as formatNumberedLines,
	hashlineIsReadTruncationNotice as isReadTruncationNotice,
	hashlineStripPrefixes as stripHashlinePrefixes,
} from "@oh-my-pi/pi-natives";

/** Opening delimiter of a hashline file header. */
export const HL_FILE_PREFIX = "[";
/** Closing delimiter of a hashline file header. */
export const HL_FILE_SUFFIX = "]";
/** Separator between the file path and content hash. */
export const HL_FILE_HASH_SEP = "#";
/** Number of characters in a displayed file hash. */
export const HL_FILE_HASH_LENGTH = 4;
/** A trailing `#TAG` file hash exactly as the store writes it (uppercase hex), so a name's own `#dead` survives stripping. */
export const HASHLINE_TAG_SUFFIX_RE = new RegExp(`${HL_FILE_HASH_SEP}[0-9A-F]{${HL_FILE_HASH_LENGTH}}$`);
/** Keyword identifying a file move operation. */
export const HL_MOVE_KEYWORD = "MV";
/** Keyword identifying a file removal operation. */
export const HL_REM_KEYWORD = "REM";
/** Separator between a line number and its body. */
export const HL_LINE_BODY_SEP = ":";

/** Prefix one line with its file line number. */
export function formatNumberedLine(lineNumber: number, line: string): string {
	return `${lineNumber}${HL_LINE_BODY_SEP}${line}`;
}

/** Split file lines without treating a trailing newline as an empty address. */
export function splitAddressableFileLines(text: string): string[] {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}
