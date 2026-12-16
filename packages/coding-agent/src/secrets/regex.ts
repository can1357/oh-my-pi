import { LinearRegExp } from "@oh-my-pi/pi-utils/regex";

/** Add global flag while preserving user-provided flags. */
function enforceGlobalFlag(flags: string): string {
	return flags.includes("g") ? flags : `${flags}g`;
}

/**
 * Compile a secret regex entry with global scanning enabled by default, as a
 * {@link LinearRegExp}: redaction scans the whole outbound history, so a user
 * pattern must not backtrack catastrophically on it.
 */
export function compileSecretRegex(pattern: string, flags?: string): LinearRegExp {
	let resolvedPattern = pattern;
	let resolvedFlags = flags ?? "";

	// Detect regex literal syntax: /pattern/flags
	const literalMatch = /^\/((?:[^\\/]|\\.)*)\/([ gimsuvy]*)$/.exec(pattern);
	if (literalMatch) {
		resolvedPattern = literalMatch[1];
		// Merge flags from literal with explicit flags param (deduplicate)
		const combined = new Set([...resolvedFlags, ...literalMatch[2]]);
		resolvedFlags = [...combined].join("");
	}

	return new LinearRegExp(resolvedPattern, enforceGlobalFlag(resolvedFlags));
}

/** Advance after an empty global match without splitting a Unicode code point or repeating a match at end. */
export function advanceRegexAfterEmptyMatch(regex: RegExp, text: string): void {
	const codePoint = regex.unicode || regex.unicodeSets ? text.codePointAt(regex.lastIndex) : undefined;
	regex.lastIndex += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
}

/** Shortest derived literal worth a gate; a shorter one occurs in too much text to skip anything. */
const MIN_REQUIRED_LITERAL = 3;

/** Characters an identity escape (`\.`) turns into a literal. */
const ESCAPED_LITERALS = new Set("^$\\.*+?()[]{}|/-");

/** Characters that end a literal run: syntax, or literal only in some contexts. */
const SYNTAX = new Set("^$\\.*+?()[]{}|");

/**
 * A literal every match of `regex` contains, read from the pattern's leading
 * literal run (after zero-width `^`, `\b`, `\B` and lookarounds), so the
 * obfuscator can skip text without it. Conservative: undefined when the
 * pattern has a top-level alternation, uses the `v` flag, or starts with
 * anything but ASCII literals; a quantified last character is left out.
 *
 * Example: `api_?key=\w+` → `"api"`; `(?<=x)tok_[0-9]+` → `"tok_"`.
 */
export function requiredLiteral(regex: RegExp): string | undefined {
	const source = regex.source;
	if (regex.unicodeSets || hasTopLevelAlternation(source)) return undefined;
	let at = 0;
	for (;;) {
		if (source[at] === "^") at++;
		else if (source.startsWith("\\b", at) || source.startsWith("\\B", at)) at += 2;
		else if (/^\(\?<?[=!]/.test(source.slice(at, at + 4))) at = groupEnd(source, at);
		else break;
	}
	let literal = "";
	while (at < source.length) {
		let char = source[at]!;
		let next = at + 1;
		if (char === "\\") {
			char = source[at + 1] ?? "";
			if (!ESCAPED_LITERALS.has(char)) break;
			next = at + 2;
		} else if (SYNTAX.has(char) || char.charCodeAt(0) > 0x7f) {
			break;
		}
		const quantifier = source[next];
		// `?`, `*` and `{0,…}` let the character be absent; `+` keeps one copy.
		if (quantifier === "?" || quantifier === "*" || quantifier === "{") break;
		literal += char;
		at = next;
		if (quantifier === "+") break;
	}
	return literal.length >= MIN_REQUIRED_LITERAL ? literal : undefined;
}

/** Code point ranges JavaScript's `\s` matches. */
const WHITESPACE_RANGES: readonly (readonly [number, number])[] = [
	[0x09, 0x0d],
	[0x20, 0x20],
	[0xa0, 0xa0],
	[0x1680, 0x1680],
	[0x2000, 0x200a],
	[0x2028, 0x2029],
	[0x202f, 0x202f],
	[0x205f, 0x205f],
	[0x3000, 0x3000],
	[0xfeff, 0xfeff],
];

/** Whether any code point in `lo..hi` is whitespace. */
function rangeHasWhitespace(lo: number, hi: number): boolean {
	return WHITESPACE_RANGES.some(([start, end]) => lo <= end && start <= hi);
}

/** Escapes that never match whitespace: non-space classes, assertions, backreferences and NUL. */
const NON_SPACE_ESCAPES = new Set("SwdbBk0123456789");

/**
 * What the escape at `at` (a backslash) matches: the literal code point of an
 * identity escape, or `space` when it can match whitespace (`\s`, `\W`, `\n`,
 * and the `\x`/`\u`/`\c`/`\p` forms, which are not decoded).
 */
function escapeAtom(source: string, at: number): { code?: number; space: boolean } {
	const char = source[at + 1] ?? "";
	if (NON_SPACE_ESCAPES.has(char)) return { space: false };
	if (/[A-Za-z]/.test(char)) return { space: true };
	const code = char.codePointAt(0) ?? 0;
	return { code, space: rangeHasWhitespace(code, code) };
}

/** The escape or code point at `at`, and the index just past it. */
function atomAt(source: string, at: number): { code?: number; space: boolean; next: number } {
	if (source[at] === "\\") return { ...escapeAtom(source, at), next: at + 2 };
	const code = source.codePointAt(at)!;
	return { code, space: rangeHasWhitespace(code, code), next: at + (code > 0xffff ? 2 : 1) };
}

/**
 * Whether a match of `regex`, or what one of its lookaheads reads, can include
 * whitespace. Lookbehinds are skipped: they read text before the match, which a
 * stream has already settled. Conservative: negated classes, `.`, `\W` and
 * undecoded escapes count, as does every `v`-flag pattern.
 *
 * Example: `sk-[A-Za-z0-9]{20,}` → false; `password:\s*\S+` → true.
 */
export function regexMayMatchWhitespace(regex: RegExp): boolean {
	if (regex.unicodeSets) return true;
	const source = regex.source;
	let at = 0;
	while (at < source.length) {
		if (/^\(\?<[=!]/.test(source.slice(at, at + 4))) {
			at = groupEnd(source, at);
			continue;
		}
		if (source[at] === ".") return true;
		if (source[at] !== "[") {
			const atom = atomAt(source, at);
			if (atom.space) return true;
			at = atom.next;
			continue;
		}
		if (source[at + 1] === "^") return true;
		at++;
		while (at < source.length && source[at] !== "]") {
			const lo = atomAt(source, at);
			at = lo.next;
			if (source[at] !== "-" || at + 1 >= source.length || source[at + 1] === "]") {
				if (lo.space) return true;
				continue;
			}
			const hi = atomAt(source, at + 1);
			at = hi.next;
			if (lo.space || hi.space) return true;
			if (lo.code !== undefined && hi.code !== undefined && rangeHasWhitespace(lo.code, hi.code)) return true;
		}
		at++;
	}
	return false;
}

/** Index just past the group opened at `start`, skipping escapes and classes. */
function groupEnd(source: string, start: number): number {
	let depth = 0;
	let inClass = false;
	for (let at = start; at < source.length; at++) {
		const char = source[at];
		if (char === "\\") at++;
		else if (inClass) inClass = char !== "]";
		else if (char === "[") inClass = true;
		else if (char === "(") depth++;
		else if (char === ")" && --depth === 0) return at + 1;
	}
	return source.length;
}

/** Whether `|` splits the whole pattern, outside every group and class. */
function hasTopLevelAlternation(source: string): boolean {
	let depth = 0;
	let inClass = false;
	for (let at = 0; at < source.length; at++) {
		const char = source[at];
		if (char === "\\") at++;
		else if (inClass) inClass = char !== "]";
		else if (char === "[") inClass = true;
		else if (char === "(") depth++;
		else if (char === ")") depth--;
		else if (char === "|" && depth === 0) return true;
	}
	return false;
}
