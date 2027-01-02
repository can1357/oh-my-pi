export interface GitDiffSectionPaths {
	oldPath?: string;
	newPath?: string;
}

const C_ESCAPES: Readonly<Record<string, string>> = {
	'"': '"',
	"\\": "\\",
	a: "\x07",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\x0b",
};

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const C_ESCAPED_CHARS = new Map(Object.entries(C_ESCAPES).map(([escaped, character]) => [character, escaped] as const));

/** Encode a path for a Git diff record, C-quoting bytes that cannot appear verbatim. */
export function encodeGitDiffPath(path: string): string {
	if (!/["\\\x00-\x1f\x7f]/.test(path)) return path;
	let encoded = "";
	for (const character of path) {
		const escaped = C_ESCAPED_CHARS.get(character);
		if (escaped !== undefined) {
			encoded += `\\${escaped}`;
			continue;
		}
		const codePoint = character.codePointAt(0)!;
		encoded += codePoint < 0x20 || codePoint === 0x7f ? `\\${codePoint.toString(8).padStart(3, "0")}` : character;
	}
	return `"${encoded}"`;
}

/** A single octal escape represents one byte, not a complete UTF-8 character. */
export function readGitDiffEscape(text: string, slashIndex: number): { value: string; nextIndex: number } {
	const escaped = text.charAt(slashIndex + 1);
	if (!escaped) return { value: "\\", nextIndex: slashIndex + 1 };
	if (escaped < "0" || escaped > "7") {
		return { value: C_ESCAPES[escaped] ?? escaped, nextIndex: slashIndex + 2 };
	}
	let nextIndex = slashIndex + 2;
	while (nextIndex < slashIndex + 4 && /[0-7]/.test(text.charAt(nextIndex))) nextIndex++;
	return { value: String.fromCharCode(Number.parseInt(text.slice(slashIndex + 1, nextIndex), 8)), nextIndex };
}

/** Decode a Git C-quoted path token (`"..."`, including octal UTF-8 escapes) or return an unquoted path verbatim. */
export function decodeGitDiffPath(token: string): string {
	if (!(token.startsWith('"') && token.endsWith('"'))) return token;
	const bytes: number[] = [];
	for (let index = 1; index < token.length - 1; index++) {
		const character = String.fromCodePoint(token.codePointAt(index)!);
		if (character !== "\\") {
			bytes.push(...UTF8_ENCODER.encode(character));
			if (character.length === 2) index++;
			continue;
		}
		const { value, nextIndex } = readGitDiffEscape(token, index);
		if (/[0-7]/.test(token.charAt(index + 1))) bytes.push(value.charCodeAt(0));
		else bytes.push(...UTF8_ENCODER.encode(value));
		index = nextIndex - 1;
	}
	return UTF8_DECODER.decode(Uint8Array.from(bytes));
}

function stripDiffSidePrefix(path: string): string {
	return path.replace(/^[^/]+\//, "");
}

function sidePath(token: string): string | undefined {
	const decoded = decodeGitDiffPath(token);
	if (!decoded || decoded === "/dev/null") return undefined;
	const stripped = stripDiffSidePrefix(decoded);
	return stripped || undefined;
}

export function readQuotedGitToken(input: string, offset: number): { token: string; next: number } | undefined {
	if (input[offset] !== '"') return undefined;
	let index = offset + 1;
	let escaped = false;
	while (index < input.length) {
		const character = input[index++];
		if (character === '"' && !escaped) {
			return { token: input.slice(offset, index), next: index };
		}
		escaped = character === "\\" && !escaped;
	}
	return undefined;
}

/**
 * Split an unquoted `diff --git` payload into its `a/` and `b/` tokens.
 * The native renderer writes names verbatim, including spaces, so splitting on
 * whitespace turns `my file.txt` into `my` and `file.txt`. Prefer the split
 * whose sides name the same path; a rename has one ` b/` separator.
 */
function splitUnquotedDiffPaths(rest: string): [string, string] | undefined {
	const candidates: Array<[string, string]> = [];
	if (rest.startsWith("a/")) {
		let from = 0;
		while (from < rest.length) {
			const index = rest.indexOf(" b/", from);
			if (index < 0) break;
			const right = rest.slice(index + 1);
			if (right.length > "b/".length) candidates.push([rest.slice(0, index), right]);
			from = index + 1;
		}
	}
	const equal = candidates.find(([left, right]) => left.slice("a/".length) === right.slice("b/".length));
	if (equal) return equal;
	if (candidates.length === 1) return candidates[0];
	if (rest.startsWith("/dev/null ")) return ["/dev/null", rest.slice("/dev/null ".length)];
	if (rest.endsWith(" /dev/null")) return [rest.slice(0, -" /dev/null".length), "/dev/null"];
	const space = rest.indexOf(" ");
	if (space <= 0 || space >= rest.length - 1) return undefined;
	return [rest.slice(0, space), rest.slice(space + 1)];
}

function splitDiffGitHeaderTokens(rest: string): [string, string] | undefined {
	if (rest.startsWith('"')) {
		const left = readQuotedGitToken(rest, 0);
		if (!left || rest[left.next] !== " ") return undefined;
		const rightRaw = rest.slice(left.next + 1);
		if (rightRaw.startsWith('"')) {
			const right = readQuotedGitToken(rightRaw, 0);
			return right && right.next === rightRaw.length ? [left.token, right.token] : undefined;
		}
		return rightRaw ? [left.token, rightRaw] : undefined;
	}
	if (rest.endsWith('"')) {
		let from = 0;
		while (from < rest.length) {
			const space = rest.indexOf(' "', from);
			if (space < 0) break;
			const right = readQuotedGitToken(rest, space + 1);
			if (right && right.next === rest.length && space > 0) {
				return [rest.slice(0, space), right.token];
			}
			from = space + 1;
		}
	}
	return splitUnquotedDiffPaths(rest);
}

function parseDiffGitHeader(line: string): GitDiffSectionPaths {
	if (!line.startsWith("diff --git ")) return {};
	const split = splitDiffGitHeaderTokens(line.slice("diff --git ".length));
	if (!split) return {};
	return { oldPath: sidePath(split[0]), newPath: sidePath(split[1]) };
}

/** Drop git's tab terminator and optional timestamp from an unquoted marker path. */
function stripDiffTimestamp(path: string): string {
	const tab = path.lastIndexOf("\t");
	if (tab < 0) return path;
	const after = path.slice(tab + 1);
	if (after === "" || /^\d{4}-\d{2}-\d{2} /.test(after)) return path.slice(0, tab);
	return path;
}

function parseMarkerPath(payload: string): string | undefined {
	if (payload.startsWith('"')) {
		const quoted = readQuotedGitToken(payload, 0);
		return quoted ? sidePath(quoted.token) : undefined;
	}
	return sidePath(stripDiffTimestamp(payload));
}

const NON_PATH_METADATA_PREFIX =
	/^(?:index |similarity index |dissimilarity index |old mode |new mode |new file mode |deleted file mode |--- \/dev\/null|\+\+\+ \/dev\/null|@@ |GIT binary patch|Binary files )/;

/**
 * Whether a diff section uses CRLF line terminators (`\r\n`) rather than LF
 * (`\n`) with literal `\r` bytes inside POSIX filenames. In an LF diff, non-path
 * metadata lines (`index`, `similarity index`, `old/new/deleted file mode`,
 * `@@`, etc.) never end in `\r`, and a `diff --git` header for an unchanged
 * CR-suffixed path carries `\r` on both the `a/` and `b/` sides.
 */
function hasCrlfDiffLineEndings(lines: readonly string[]): boolean {
	for (const line of lines) {
		if (NON_PATH_METADATA_PREFIX.test(line)) return line.endsWith("\r");
	}
	const header = lines[0] ?? "";
	if (!header.endsWith("\r")) return false;
	const withoutCr = parseDiffGitHeader(header.slice(0, -1));
	return withoutCr.oldPath !== undefined && withoutCr.oldPath === withoutCr.newPath;
}

/**
 * Parse the old and new paths touched by one `diff --git` section.
 * `rename from`/`rename to` and `---`/`+++` override the header, matching how
 * native patch application resolves headers with spaces or ambiguous ` b/`.
 * `normalizeCrlf` suits supplied review diffs; native patches use auto-detection
 * to preserve literal carriage returns in filenames.
 */
export function parseGitDiffSectionPaths(
	section: string | readonly string[],
	options?: { normalizeCrlf?: boolean },
): GitDiffSectionPaths {
	const rawLines = typeof section === "string" ? section.split("\n") : section;
	const stripCr = options?.normalizeCrlf === true || hasCrlfDiffLineEndings(rawLines);
	const trimLine = (line: string): string => (stripCr && line.endsWith("\r") ? line.slice(0, -1) : line);
	const header = trimLine(rawLines[0] ?? "");
	if (!header.startsWith("diff --git ")) return {};
	let { oldPath, newPath } = parseDiffGitHeader(header);
	for (let index = 1; index < rawLines.length; index++) {
		const line = trimLine(rawLines[index]!);
		if (line.startsWith("@@") || line === "GIT binary patch" || line.startsWith("diff --git ")) break;
		if (line.startsWith("new file mode ")) oldPath = undefined;
		else if (line.startsWith("deleted file mode ")) newPath = undefined;
		else if (line.startsWith("rename from "))
			oldPath = decodeGitDiffPath(line.slice("rename from ".length)) || undefined;
		else if (line.startsWith("rename to ")) newPath = decodeGitDiffPath(line.slice("rename to ".length)) || undefined;
		else if (line.startsWith("--- ")) oldPath = parseMarkerPath(line.slice("--- ".length));
		else if (line.startsWith("+++ ")) newPath = parseMarkerPath(line.slice("+++ ".length));
	}
	return { oldPath, newPath };
}

/** Unique paths one `diff --git` section touches. */
export function patchSectionPaths(section: string): string[] {
	const { oldPath, newPath } = parseGitDiffSectionPaths(section);
	return [...new Set([oldPath, newPath].filter((path): path is string => !!path))];
}

export function splitPatchSections(patch: string): string[] {
	const starts = patchSectionStarts(patch);
	if (starts[0] !== 0) starts.unshift(0);
	return starts.map((start, index) => patch.slice(start, starts[index + 1]));
}

/**
 * Offsets of the `diff --git ` headers in `patch`. Only a line feed ends a patch line: a regex `^` with the `m`
 * flag would also match after a carriage return or U+2028 inside a changed line.
 */
export function patchSectionStarts(patch: string): number[] {
	const starts = patch.startsWith("diff --git ") ? [0] : [];
	for (let at = patch.indexOf("\ndiff --git "); at !== -1; at = patch.indexOf("\ndiff --git ", at + 1)) {
		starts.push(at + 1);
	}
	return starts;
}
