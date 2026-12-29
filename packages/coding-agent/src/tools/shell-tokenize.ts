/**
 * Conservative shell command tokenizer shared by the bash approval-pattern
 * matcher, the gh-cache invalidator, and the session anonymizer.
 *
 * Splits a bash command into independent command segments, each a list of word
 * tokens. Handles single/double-quoted strings, ANSI-C `$'...'` strings, where
 * an escaped quote does not close the string, backslash escapes, and the
 * standard operators (`;`, `&&`, `||`, `|`, `&`, `(`, `)`, newlines) as segment
 * boundaries so callers treat the pieces as independent command sequences.
 *
 * It is deliberately not a full POSIX parser — heredocs, command substitution,
 * and arithmetic expansion are out of scope; callers fall through when they
 * cannot find the structure they need.
 */
export function tokenizeShellSegments(command: string, options?: ShellLexOptions): string[][] {
	const segments: string[][] = [];
	let current: string[] = [];
	for (const token of lexShellCommand(command, options)) {
		if (token.kind === "word") {
			// Comment words are not executable command tokens; empty quoted words (`''`) carry no argument text.
			if (!token.comment && token.value.length > 0) current.push(token.value);
		} else if (/[\n;&|()]/.test(token.raw) && current.length > 0) {
			segments.push(current);
			current = [];
		}
	}
	if (current.length > 0) segments.push(current);
	return segments;
}

/** Operator characters that end a word and split command segments outside quotes and comments. */
const SHELL_OPERATOR_CHARS = new Set([";", "&", "|", "(", ")"]);

/**
 * Dialect switches for {@link lexShellCommand}. Shells disagree on both: dash has no
 * `$'...'` quoting, and bash reads `@(#)` under `extglob` as one glob word, not a comment.
 * The default reads the command the way bash does with its defaults.
 */
export interface ShellLexOptions {
	/** Treat `$'...'` as ANSI-C quoting, where a backslash escapes the next character. Default true. */
	ansiC?: boolean;
	/** Start a `#` comment at a word start. Default true. */
	comments?: boolean;
}

/**
 * Every reading of a command that a deny or prompt rule must be tried against. A rule that
 * only trusted one reading could be hidden behind a construct that another shell, or another
 * option, parses differently; trying all of them can only add matches, never remove one.
 */
const CONSERVATIVE_SHELL_LEX_VARIANTS: readonly ShellLexOptions[] = [
	{},
	{ ansiC: false },
	{ comments: false },
	{ ansiC: false, comments: false },
];

/**
 * The segments of every reading of `command`, for callers that must not miss a command an approval
 * rule or a cache invalidation cares about: each dialect reading is tried, and so is every line on
 * its own when a here-doc may be present. The tokenizer cannot see a here-doc body, and a quote
 * inside one would otherwise swallow the commands after it. Extra readings only add segments (each
 * distinct one once), so over-matching costs a prompt or a refetch and never hides a command.
 */
export function tokenizeConservativeShellSegments(command: string): string[][] {
	const texts = command.includes("<<") ? [command, ...command.split("\n")] : [command];
	const segments = new Map<string, string[]>();
	for (const text of texts) {
		for (const variant of CONSERVATIVE_SHELL_LEX_VARIANTS) {
			for (const words of tokenizeShellSegments(text, variant)) segments.set(JSON.stringify(words), words);
		}
	}
	return [...segments.values()];
}

/** Lexer dialect options for a resolved host shell executable path (e.g. dash lacks ANSI-C `$'...'` quoting). */
export function shellLexOptionsForShell(shell?: string): ShellLexOptions {
	if (!shell) return {};
	const base = shell.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
	if (
		base === "dash" ||
		base === "dash.exe" ||
		base === "cmd" ||
		base === "cmd.exe" ||
		base === "powershell" ||
		base === "powershell.exe" ||
		base === "pwsh" ||
		base === "pwsh.exe"
	) {
		return { ansiC: false };
	}
	return {};
}

const HEREDOC_WORD_DELIMITERS = new Set([" ", "\t", ";", "&", "|", "(", ")", "<", ">"]);

interface HeredocOpener {
	delimiter: string;
	tabs: boolean;
	quoted: boolean;
}

/**
 * Reads the complete POSIX shell delimiter word immediately after `<<` / `<<-` starting at `start`.
 * Returns `null` when no complete word follows (e.g. EOL, operator, or unterminated quote).
 */
function readHeredocDelimiter(line: string, start: number): { delimiter: string; quoted: boolean; end: number } | null {
	let i = start;
	while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	if (i >= line.length || HEREDOC_WORD_DELIMITERS.has(line[i])) return null;
	let delimiter = "";
	let quoted = false;
	let hasText = false;
	while (i < line.length && !HEREDOC_WORD_DELIMITERS.has(line[i])) {
		const ch = line[i];
		if (ch === "'") {
			quoted = true;
			hasText = true;
			i++;
			while (i < line.length && line[i] !== "'") {
				delimiter += line[i++];
			}
			if (i >= line.length) return null;
			i++;
		} else if (ch === '"') {
			quoted = true;
			hasText = true;
			i++;
			while (i < line.length && line[i] !== '"') {
				if (line[i] === "\\" && i + 1 < line.length) {
					const next = line[i + 1];
					if (next === '"' || next === "\\" || next === "$" || next === "`") {
						delimiter += next;
						i += 2;
						continue;
					}
				}
				delimiter += line[i++];
			}
			if (i >= line.length) return null;
			i++;
		} else if (ch === "\\" && i + 1 < line.length) {
			quoted = true;
			hasText = true;
			delimiter += line[i + 1];
			i += 2;
		} else {
			hasText = true;
			delimiter += ch;
			i++;
		}
	}
	return hasText ? { delimiter, quoted, end: i } : null;
}

interface QuoteScanState {
	inSingle: boolean;
	inDouble: boolean;
	ansi: boolean;
}

/**
 * Finds unquoted `<<WORD` / `<<-WORD` openers on one command line while updating cross-line quote state,
 * honoring `options` (dialect `ansiC` and `comments`).
 */
function scanLineHeredocOpeners(line: string, state: QuoteScanState, options: ShellLexOptions): HeredocOpener[] {
	const ansiC = options.ansiC !== false;
	const comments = options.comments !== false;
	const openers: HeredocOpener[] = [];
	let escapedAt = -1;
	let atWordStart = !state.inSingle && !state.inDouble;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (state.inSingle) {
			if (state.ansi && ch === "\\" && i + 1 < line.length) {
				i++;
				continue;
			}
			if (ch === "'") {
				state.inSingle = false;
				state.ansi = false;
			}
			continue;
		}
		if (state.inDouble) {
			if (ch === "\\" && i + 1 < line.length) {
				i++;
				continue;
			}
			if (ch === '"') state.inDouble = false;
			continue;
		}
		if (ch === " " || ch === "\t" || SHELL_OPERATOR_CHARS.has(ch)) {
			atWordStart = true;
			continue;
		}
		if (ch === "#" && comments && atWordStart) break;
		if (ch === "'") {
			state.inSingle = true;
			state.ansi = ansiC && line[i - 1] === "$" && escapedAt !== i - 1;
			atWordStart = false;
			continue;
		}
		if (ch === '"') {
			state.inDouble = true;
			atWordStart = false;
			continue;
		}
		if (ch === "\\" && i + 1 < line.length) {
			escapedAt = i + 1;
			i++;
			atWordStart = false;
			continue;
		}
		if (ch === "<" && line[i + 1] === "<" && line[i - 1] !== "<" && line[i + 2] !== "<") {
			const tabs = line[i + 2] === "-";
			const parsed = readHeredocDelimiter(line, i + (tabs ? 3 : 2));
			if (parsed) {
				openers.push({ delimiter: parsed.delimiter, tabs, quoted: parsed.quoted });
				i = parsed.end - 1;
				atWordStart = false;
				continue;
			}
		}
		atWordStart = false;
	}
	return openers;
}

/**
 * Extracts inner command text from unescaped `$(...)` and backtick command substitutions inside an
 * expandable (unquoted) here-document body so tool-command routing sees nested invocations.
 */
export function extractHeredocCommandSubstitutions(body: string): string[] {
	if (!body.includes("$(") && !body.includes("`")) return [];
	const commands: string[] = [];
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch === "\\" && i + 1 < body.length) {
			i++;
			continue;
		}
		if (ch === "$" && body[i + 1] === "(" && body[i + 2] !== "(") {
			let depth = 1;
			let quote = "";
			let j = i + 2;
			for (; j < body.length; j++) {
				const c = body[j];
				if (quote === "'") {
					if (c === "'") quote = "";
				} else if (c === "\\") {
					j++;
				} else if (quote === '"') {
					if (c === '"') quote = "";
				} else if (c === "'" || c === '"') {
					quote = c;
				} else if (c === "(") {
					depth++;
				} else if (c === ")" && --depth === 0) {
					break;
				}
			}
			const inner = body.slice(i + 2, j);
			if (inner.trim().length > 0) commands.push(inner);
			i = j;
			continue;
		}
		if (ch === "`") {
			let j = i + 1;
			let inner = "";
			for (; j < body.length; j++) {
				if (body[j] === "\\" && j + 1 < body.length) {
					const next = body[j + 1];
					if (next === "`" || next === "\\" || next === "$") {
						inner += next;
						j++;
						continue;
					}
				}
				if (body[j] === "`") break;
				inner += body[j];
			}
			if (inner.trim().length > 0) commands.push(inner);
			i = j;
		}
	}
	return commands;
}

/** One slice of a shell command produced by {@link splitShellHeredocs}. */
export type ShellHeredocPart =
	| { kind: "code"; text: string }
	| { kind: "heredoc"; text: string; quoted: boolean; delimiter?: true };

/**
 * Splits a multi-line shell command into `"code"` chunks and `"heredoc"` body/delimiter parts
 * while preserving quote state across code lines and honoring `options` (host shell dialect).
 * Joining the returned `text` fields with `"\n"` reproduces `command` verbatim.
 */
export function splitShellHeredocs(command: string, options: ShellLexOptions = {}): ShellHeredocPart[] {
	if (!command.includes("<<")) return [{ kind: "code", text: command }];
	const parts: ShellHeredocPart[] = [];
	const pending: HeredocOpener[] = [];
	const quoteState: QuoteScanState = { inSingle: false, inDouble: false, ansi: false };
	let codeChunk: string[] = [];
	let bodyChunk: string[] = [];
	const flushCode = () => {
		if (codeChunk.length > 0) {
			parts.push({ kind: "code", text: codeChunk.join("\n") });
			codeChunk = [];
		}
	};
	const flushBody = (quoted: boolean) => {
		if (bodyChunk.length > 0) {
			parts.push({ kind: "heredoc", text: bodyChunk.join("\n"), quoted });
			bodyChunk = [];
		}
	};
	for (const line of command.split("\n")) {
		const open = pending[0];
		if (open) {
			if ((open.tabs ? line.replace(/^\t+/, "") : line) === open.delimiter) {
				flushBody(open.quoted);
				parts.push({ kind: "heredoc", text: line, quoted: true, delimiter: true });
				pending.shift();
			} else {
				bodyChunk.push(line);
			}
			continue;
		}
		codeChunk.push(line);
		for (const opener of scanLineHeredocOpeners(line, quoteState, options)) pending.push(opener);
		if (pending.length > 0) flushCode();
	}
	if (pending[0]) flushBody(pending[0].quoted);
	flushCode();
	return parts;
}

/**
 * One lexical piece of a shell command: a word, or the whitespace/operator run between words.
 * `literal` is false when the word holds a `$` or backtick the shell may expand, or a `<`/`>` it
 * reads as a redirection; quoting or escaping that makes the character plain text keeps it true.
 */
export type ShellToken =
	| { kind: "word"; raw: string; value: string; literal: boolean; comment?: true }
	| { kind: "separator"; raw: string };

/**
 * Lex a command into words and separators with their source text, so callers can rewrite words
 * and reassemble the command. Word boundaries match {@link tokenizeShellSegments}: `value` is the
 * quote/escape-removed word, `raw` its verbatim spelling; separators are runs of spaces, tabs, and
 * the operator characters `\n ; & | ( )`. Words inside a `#` comment carry `comment: true`:
 * operators inside a comment do not split, and a newline ends it.
 */
export function lexShellCommand(command: string, options: ShellLexOptions = {}): ShellToken[] {
	const ansiC = options.ansiC !== false;
	const comments = options.comments !== false;
	const tokens: ShellToken[] = [];
	let value = "";
	let literal = true;
	let wordStart = -1;
	let wordComment = false;
	let separatorStart = -1;
	let inSingle = false;
	let inDouble = false;
	let ansi = false;
	let inComment = false;
	let escapedAt = -1;
	const startWord = (index: number) => {
		if (wordStart >= 0) return;
		if (separatorStart >= 0) {
			tokens.push({ kind: "separator", raw: command.slice(separatorStart, index) });
			separatorStart = -1;
		}
		wordStart = index;
		wordComment = inComment;
	};
	const endWord = (index: number) => {
		if (wordStart < 0) return;
		tokens.push(
			wordComment
				? { kind: "word", raw: command.slice(wordStart, index), value, literal, comment: true }
				: { kind: "word", raw: command.slice(wordStart, index), value, literal },
		);
		value = "";
		literal = true;
		wordStart = -1;
		wordComment = false;
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (inSingle) {
			// Inside an ANSI-C `$'...'` string a backslash escapes the next
			// character, so `\'` keeps the string open; in a plain `'...'`
			// string a backslash is literal text and nothing is escaped.
			if (ansi && ch === "\\" && i + 1 < command.length) {
				value += ch + command[i + 1];
				i++;
				continue;
			}
			if (ch === "'") {
				inSingle = false;
				ansi = false;
			} else {
				value += ch;
			}
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && i + 1 < command.length) {
				const next = command[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					value += next;
					i++;
					continue;
				}
			}
			if (ch === '"') {
				inDouble = false;
			} else {
				if (ch === "$" || ch === "`") literal = false;
				value += ch;
			}
			continue;
		}
		if (ch === "\n") inComment = false;
		// A comment eats the rest of the line, so operators inside it are plain text.
		if (ch === " " || ch === "\t" || ch === "\n" || (!inComment && SHELL_OPERATOR_CHARS.has(ch))) {
			endWord(i);
			if (separatorStart < 0) separatorStart = i;
			continue;
		}
		// A comment starts only where a new word starts. A word already in progress
		// (`foo\ #`, `''#`) keeps the `#` as text, however the previous byte reads.
		const startsWord = wordStart < 0;
		startWord(i);
		if (inComment) {
			value += ch;
		} else if (ch === "'") {
			inSingle = true;
			// `$'...'` is an ANSI-C string: escapes are active inside it. An
			// ESCAPED dollar (`\$'...'`) degrades to plain quoting, and
			// `escapedAt` records which dollar a backslash consumed, so `\\$'...'`
			// (an escaped backslash, then a live dollar) still opens one. A `#`
			// comment runs to end of line and eats any quote after it; this
			// branch is unreachable inside one because a `#` at a word start
			// sets `inComment` below. Both probed against bash.
			ansi = ansiC && command[i - 1] === "$" && escapedAt !== i - 1;
		} else if (ch === '"') {
			inDouble = true;
		} else if (ch === "\\" && i + 1 < command.length) {
			value += command[i + 1];
			escapedAt = i + 1;
			i++;
		} else if (ch === "#" && comments && startsWord) {
			// A `#` glued to a word (`$#`, `${x#y}` shape words) stays plain text.
			inComment = true;
			wordComment = true;
			value += ch;
		} else {
			if (ch === "$" || ch === "`" || ch === "<" || ch === ">") literal = false;
			value += ch;
		}
	}
	endWord(command.length);
	if (separatorStart >= 0) tokens.push({ kind: "separator", raw: command.slice(separatorStart) });
	return tokens;
}

const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/u;
const SHELL_ASSIGNMENT_NAME = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/u;

/** Whether `word` begins with a POSIX shell variable assignment prefix (`NAME=` or `NAME+=`). */
export function isShellEnvironmentAssignment(word: string): boolean {
	return SHELL_ASSIGNMENT.test(word);
}

/** Finds the end of a shell word, respecting quotes and escapes; returns null for incomplete syntax. */
function skipShellWord(command: string, start: number): number | null {
	let inSingle = false;
	let inDouble = false;
	for (let i = start; i < command.length; i++) {
		const ch = command[i];
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				if (i + 1 >= command.length) return null;
				i++;
				continue;
			}
			if (ch === '"') inDouble = false;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= command.length) return null;
			i++;
			continue;
		}
		if (ch === " " || ch === "\t") return i;
	}
	return inSingle || inDouble ? null : command.length;
}

/**
 * Removes leading `NAME=value` (or `NAME+=value`) assignments without interpreting shell syntax.
 * When `allowName` is supplied, every leading assignment variable name must satisfy it or `null` is returned.
 */
export function withoutLeadingEnvironmentAssignments(
	command: string,
	allowName?: (name: string) => boolean,
): string | null {
	let index = 0;
	let foundAssignment = false;
	while (index < command.length) {
		while (command[index] === " " || command[index] === "\t") index++;
		const match = SHELL_ASSIGNMENT_NAME.exec(command.slice(index));
		if (!match) break;
		if (allowName && !allowName(match[1])) return null;
		const wordEnd = skipShellWord(command, index + match[0].length);
		if (wordEnd === null) return null;
		foundAssignment = true;
		index = wordEnd;
	}
	if (!foundAssignment) return null;
	const commandWithoutAssignments = command.slice(index).trimStart();
	if (commandWithoutAssignments.length === 0 || SHELL_ASSIGNMENT.test(commandWithoutAssignments)) return null;
	return commandWithoutAssignments;
}

/**
 * A flat shell command segment with the context needed to decide interception.
 *
 * @see extractFlatShellCommandSegments
 */
interface FlatShellCommandSegment {
	/** Original segment text with quoting and escaping preserved. */
	text: string;
	/**
	 * True when this segment consumes the previous stage's stdout via an
	 * unquoted `|` or `|&`. Blank and comment-only continuation lines preserve
	 * the pending pipe state. Such a stage reads piped stdin, so path-based
	 * dedicated tools (read/grep/glob) cannot replace it. `||`, `;`, `&`, and
	 * `&&` start an independent command and leave this false.
	 */
	pipedStdin: boolean;
}

/**
 * Returns the flat shell command segments with the original text of each. Unlike
 * `tokenizeShellSegments`, this preserves quoting and escaping so the results
 * are safe to match against user-configured regular expressions, and flags
 * segments that receive piped stdin.
 *
 * The extractor deliberately declines to split syntax whose execution context
 * cannot be determined with this small scanner (heredocs, command substitution,
 * backticks, grouping, and malformed quoting). Callers must still check the
 * complete input in that case.
 */
export function extractFlatShellCommandSegments(command: string): FlatShellCommandSegment[] {
	const segments: FlatShellCommandSegment[] = [];
	let segmentStart = 0;
	let inSingle = false;
	let inDouble = false;
	let atWordStart = true;
	let currentPiped = false;

	const pushSegment = (end: number): boolean => {
		const segment = command.slice(segmentStart, end).trim();
		if (segment.length === 0) return false;
		segments.push({ text: segment, pipedStdin: currentPiped });
		return true;
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				if (i + 1 >= command.length) return [];
				i++;
				continue;
			}
			if (ch === '"') {
				inDouble = false;
				continue;
			}
			if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return [];
			continue;
		}

		if (ch === "'") {
			inSingle = true;
			atWordStart = false;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			atWordStart = false;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= command.length) return [];
			i++;
			atWordStart = false;
			continue;
		}
		if (
			ch === "`" ||
			ch === "(" ||
			ch === ")" ||
			(ch === "$" && command[i + 1] === "(") ||
			(ch === "$" && command[i + 1] === "{") ||
			(ch === "<" && command[i + 1] === "<") ||
			((ch === "{" || ch === "}") &&
				atWordStart &&
				(command[i + 1] === undefined || /[ \t\n;]/.test(command[i + 1])))
		) {
			return [];
		}
		if (ch === "#" && atWordStart) {
			const pushed = pushSegment(i);
			const newline = command.indexOf("\n", i + 1);
			if (newline === -1) return segments;
			i = newline;
			segmentStart = newline + 1;
			atWordStart = true;
			// Preserve a pending pipe through a comment-only continuation.
			if (pushed) currentPiped = false;
			continue;
		}
		const isRedirectionOperatorCharacter =
			ch === "|"
				? command[i - 1] === ">"
				: ch === "&"
					? command[i - 1] === ">" || command[i - 1] === "<" || command[i + 1] === ">"
					: false;
		if ((ch === "\n" || ch === ";" || ch === "|" || ch === "&") && !isRedirectionOperatorCharacter) {
			const pushed = pushSegment(i);
			const doubled = (ch === "|" || ch === "&") && command[i + 1] === ch;
			const pipeStderr = ch === "|" && command[i + 1] === "&";
			if (doubled || pipeStderr) i++;
			// `|` and `|&` pipe into the next segment. Blank continuation
			// lines preserve that pending state; all other operators reset it.
			if (pushed || ch !== "\n") currentPiped = ch === "|" && !doubled;
			segmentStart = i + 1;
			atWordStart = true;
			continue;
		}
		atWordStart = ch === " " || ch === "\t";
	}

	if (inSingle || inDouble) return [];
	pushSegment(command.length);
	return segments;
}

/**
 * Shell metacharacters that end an unquoted `cd` target token. A redirect,
 * extra argument, or any operator in this set means the leading construct is
 * more than a bare `cd <path>`, so extraction must bail.
 */
const CD_TARGET_TERMINATORS: Record<string, true> = {
	" ": true,
	"\t": true,
	"\n": true,
	"\r": true,
	"&": true,
	"|": true,
	";": true,
	"<": true,
	">": true,
	"(": true,
	")": true,
};

const CD_TARGET_EXPANSION_CHARS = "$`()*?[]{}";

/**
 * Parses a leading `cd <path> && ...` or `cd <path>; ...` prefix so the bash
 * tool can route the target through its structured `cwd` parameter when the
 * model omits it.
 *
 * Returns the single path token (quotes and backslash escapes resolved to their
 * literal value), the command remainder after the separator, and which
 * separator it was, or `null` when the command does not begin with exactly
 * `cd`, one path token, and a top-level `&&` or `;`. The scanner deliberately
 * bails on anything else in the prefix — redirects (`cd /tmp 2>/dev/null && ...`),
 * extra arguments, or paths needing shell expansion (`$`, backticks, `(`) —
 * leaving the whole command for the shell instead of absorbing shell syntax
 * into `cwd`.
 */
export function extractLeadingCdTarget(command: string): { path: string; rest: string; separator: "&&" | ";" } | null {
	const prefix = /^cd[ \t]+/.exec(command);
	if (!prefix) return null;
	let i = prefix[0].length;
	const hasUnquotedLeadingTilde = command[i] === "~";
	let path = "";
	let inSingle = false;
	let inDouble = false;
	for (; i < command.length; i++) {
		const ch = command[i];
		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
				continue;
			}
			path += ch;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && i + 1 < command.length) {
				const next = command[i + 1];
				// A line continuation crosses the first physical line. Leave it to
				// the shell rather than turning the escaped newline into cwd text.
				if (next === "\n" || next === "\r") return null;
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					path += next;
					i++;
					continue;
				}
			}
			if (ch === '"') {
				inDouble = false;
				continue;
			}
			if (ch === "$" || ch === "`") return null;
			path += ch;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			// Preserve shell line-continuation semantics by declining extraction.
			if (command[i + 1] === "\n" || command[i + 1] === "\r") return null;
			path += command[i + 1];
			i++;
			continue;
		}
		if (CD_TARGET_EXPANSION_CHARS.includes(ch)) return null;
		if (CD_TARGET_TERMINATORS[ch]) break;
		path += ch;
	}
	// Unterminated quote or empty target: leave the command for the shell.
	if (inSingle || inDouble || path.length === 0) return null;
	// These operands depend on shell directory-stack state rather than naming a
	// literal directory, even when their spelling was quoted.
	if (path === "-" || /^[+-]\d+$/.test(path)) return null;
	// Only the current user's home is resolved outside the shell. A named-user
	// (or other special) tilde prefix needs the shell's own expansion rules.
	if (hasUnquotedLeadingTilde && path !== "~" && !path.startsWith("~/")) return null;
	// Skip inter-token whitespace, then require a top-level `&&` or `;` (a single
	// `&`, `||`, `|`, a `case` terminator `;;`/`;&`, or a redirect all mean this
	// is not a bare `cd <path>`).
	while (command[i] === " " || command[i] === "\t") i++;
	let separator: "&&" | ";";
	if (command[i] === "&" && command[i + 1] === "&") {
		separator = "&&";
	} else if (command[i] === ";" && command[i + 1] !== ";" && command[i + 1] !== "&") {
		separator = ";";
	} else {
		return null;
	}
	i += separator.length;
	while (command[i] === " " || command[i] === "\t") i++;
	return { path, rest: command.slice(i), separator };
}

/**
 * Reads one shell-style word from the start of `text`: quoted and unquoted
 * runs concatenate as a shell would (`a"b c"d` → `ab cd`), quoting/escaping
 * follows the same rules as {@link tokenizeShellSegments} (no escapes inside
 * single quotes; `\"`, `\\`, `\$`, `` \` `` inside double quotes; backslash
 * escapes the next character when unquoted), and the word ends at the first
 * unquoted whitespace character (space, tab, `\n`, or `\r`) or the end of
 * the string.
 *
 * Shared so callers reading one quoted flag value (`/loop --until "…"`) do not
 * each maintain their own `indexOf`-based quote scanner, which breaks on an
 * escaped instance of the closing delimiter.
 *
 * Returns `undefined` when `text` is empty or all leading whitespace, and
 * `"unterminated"` for an unclosed quote.
 */
export function readShellWord(text: string): { value: string; rest: string } | "unterminated" | undefined {
	let i = 0;
	while (i < text.length && /[ \t\n\r]/.test(text[i])) i++;
	if (i >= text.length) return undefined;

	let value = "";
	let inSingle = false;
	let inDouble = false;
	for (; i < text.length; i++) {
		const ch = text[i];
		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
				continue;
			}
			value += ch;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && i + 1 < text.length) {
				const next = text[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					value += next;
					i++;
					continue;
				}
			}
			if (ch === '"') {
				inDouble = false;
				continue;
			}
			value += ch;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) {
			value += text[i + 1];
			i++;
			continue;
		}
		if (/[ \t\n\r]/.test(ch)) break;
		value += ch;
	}
	if (inSingle || inDouble) return "unterminated";
	return { value, rest: text.slice(i).trim() };
}
