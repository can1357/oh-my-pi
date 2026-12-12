/**
 * Prompt template engine: a strict subset of Jinja2 with renderer-owned layout.
 *
 * `{{ expr }}` outputs a value, `{% … %}` is a statement (`if`/`elif`/`else`, `for`, `set`,
 * `filter`, `block`, `raw`) and `{# … #}` is a comment. Scope is lexical; there are no helpers,
 * partials or HTML escaping.
 *
 * Two things differ from Jinja2 on purpose:
 * - **Strict values.** Outputting or iterating `undefined`/`null` throws a {@link TemplateError};
 *   tests (`if x`, `x | default(…)`, `x | wrap(…)`) tolerate them.
 * - **Layout.** The renderer owns blank lines, not the author: a line that holds a tag and renders
 *   blank disappears, blank lines collapse to one, and interpolated values are opaque (nothing
 *   inside them is trimmed, collapsed or parsed).
 *
 * # Example
 *
 * ```ts
 * const template = compile("# Skills\n{% for s in skills %}\n- {{ s.name }}\n{% endfor %}");
 * template.render({ skills: [{ name: "tla" }] }).text; // "# Skills\n- tla"
 * ```
 */

/** Syntax or render failure, positioned in the template source. */
export class TemplateError extends Error {
	override readonly name = "TemplateError";
	/** 1-based line of the failing tag. */
	readonly line: number;
	/** 1-based column of the failing tag. */
	readonly column: number;

	constructor(message: string, source: string, offset: number) {
		const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
		const lineEnd = source.indexOf("\n", offset);
		const excerpt = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd).trim();
		let line = 1;
		for (let index = 0; index < lineStart; index++) if (source.charCodeAt(index) === 10) line++;
		const column = offset - lineStart + 1;
		super(`${message} (line ${line}:${column}: ${excerpt.length > 120 ? `${excerpt.slice(0, 120)}…` : excerpt})`);
		this.line = line;
		this.column = column;
	}
}

/** Value transform applied with `value | name(args)`. */
export type Filter = (value: unknown, ...args: unknown[]) => unknown;

declare const promptType: unique symbol;

/** Markdown import branded with its root parameters and declared anchors. */
export type PromptTemplate<Params, Blocks extends string = never> = string & {
	readonly [promptType]: { readonly params: Params; readonly blocks: Blocks };
};

/** Override the top heading level of a fragment at its placement. */
export interface PlacementOptions {
	level?: number;
}

/** Content that may be placed into an anchor, in insertion order. */
export type PromptPart = string | Fragment;

class Verbatim {
	constructor(readonly text: string) {}
}

type Placement = { part: PromptPart; level?: number };
type Slot = { before: Placement[]; replacement?: Placement[]; after: Placement[] };

/** Options for one {@link Template.render} call. */
export interface RenderOptions {
	/**
	 * Values whose rendering is reported as {@link TemplateMark}s: an object for each `for` iteration over it, a
	 * non-empty string for each output tag standing alone on its line that renders an equal string.
	 */
	tracked?: ReadonlySet<unknown>;
	/** Render `undefined`/`null` as nothing instead of throwing; for user-authored templates. */
	lenient?: boolean;
	/** Source name printed in template diagnostics. */
	name?: string;
	/** Optional substitutions for source text only; returned values bypass template parsing. */
	substituteText?: (literal: string) => Iterable<string | { value: string }>;
}

/** UTF-16 range of the lines one `for` iteration rendered for a tracked item. */
export interface TemplateMark {
	readonly item: unknown;
	readonly start: number;
	readonly end: number;
}

/** Rendered text with the marks of its tracked items, in the order the iterations finished. */
export interface Rendered {
	readonly text: string;
	readonly marks: readonly TemplateMark[];
}

type BinaryOp = "??" | "or" | "and" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "~" | "+" | "-";

type Expr = { at: number } & (
	| { t: "literal"; value: unknown }
	| { t: "name"; name: string }
	| { t: "attr"; object: Expr; name: string }
	| { t: "index"; object: Expr; index: Expr }
	| { t: "not"; operand: Expr }
	| { t: "negate"; operand: Expr }
	| { t: "binary"; op: BinaryOp; left: Expr; right: Expr }
	| { t: "conditional"; test: Expr; consequent: Expr; alternate?: Expr }
	| { t: "filter"; name: string; input: Expr; args: Expr[] }
	| { t: "defined"; operand: Expr; negated: boolean }
	| { t: "list"; items: Expr[] }
	| { t: "dict"; entries: [Expr, Expr][] }
);

type Node =
	| { t: "text"; value: string }
	| { t: "comment" }
	/** `indent` is set when the tag stands alone on its line: the value is laid out as a block. */
	| { t: "output"; expr: Expr; code: string; at: number; indent?: string }
	| { t: "if"; branches: { test: Expr; body: Node[] }[]; otherwise: Node[] }
	| {
			t: "for";
			targets: string[];
			iterable: Expr;
			filter?: Expr;
			separator?: Expr;
			body: Node[];
			otherwise: Node[];
			at: number;
			openingEdge?: boolean;
			closingEdge?: boolean;
	  }
	| { t: "set"; name: string; expr?: Expr; body: Node[] }
	| { t: "filter"; name: string; args: Expr[]; body: Node[]; at: number }
	| { t: "block"; name: string; body: Node[] };

type Token =
	| { kind: "text"; value: string }
	| { kind: "comment" }
	| { kind: "output"; code: string; at: number; open: number; end: number }
	| { kind: "statement"; code: string; at: number; open: number; end: number };

const NON_BLANK = /\S/;
const RAW_END = /\{%-?\s*endraw\s*-?%\}/g;
const LEGACY_TAG = /^\s*(?:[#/^>!&]|else\b)/;
const LEGACY_HINT =
	"Handlebars syntax is no longer supported: write `{% if x %}…{% endif %}`, `{% for x in xs %}…{% endfor %}` and `{{ value }}`";

/** Index of the delimiter closing a tag, skipping string literals and nested braces. */
function findClose(source: string, start: number, closer: "}}" | "%}"): number {
	let quote = "";
	let depth = 0;
	for (let index = start; index < source.length; index++) {
		const char = source[index];
		if (quote) {
			if (char === "\\") index++;
			else if (char === quote) quote = "";
		} else if (char === '"' || char === "'") quote = char;
		else if (depth === 0 && source.startsWith(closer, index)) return index;
		else if (char === "{") depth++;
		else if (char === "}" && depth > 0) depth--;
	}
	throw new TemplateError("Unclosed tag", source, start - 2);
}

function lex(source: string): Token[] {
	const tokens: Token[] = [];
	let cursor = 0;
	// Set by a `-%}`/`-}}`/`-#}` closer: the following text loses its leading whitespace.
	let trimNext = false;
	const pushText = (value: string): void => {
		if (trimNext) value = value.trimStart();
		trimNext = false;
		if (value) tokens.push({ kind: "text", value });
	};
	while (cursor < source.length) {
		let open = source.indexOf("{", cursor);
		while (open >= 0 && source[open + 1] !== "{" && source[open + 1] !== "%" && source[open + 1] !== "#") {
			open = source.indexOf("{", open + 1);
		}
		if (open < 0) {
			pushText(source.slice(cursor));
			break;
		}
		const kind = source[open + 1];
		const trimLeft = source[open + 2] === "-";
		const text = source.slice(cursor, open);
		pushText(trimLeft ? text.trimEnd() : text);
		const at = open + (trimLeft ? 3 : 2);
		const close = kind === "#" ? source.indexOf("#}", at) : findClose(source, at, kind === "{" ? "}}" : "%}");
		if (close < 0) throw new TemplateError("Unclosed comment", source, open);
		trimNext = source[close - 1] === "-" && close > at;
		const code = source.slice(at, trimNext ? close - 1 : close);
		cursor = close + 2;
		if (kind === "#") tokens.push({ kind: "comment" });
		else if (kind === "{") tokens.push({ kind: "output", code, at, open, end: cursor });
		else if (code.trim() === "raw") {
			RAW_END.lastIndex = cursor;
			const end = RAW_END.exec(source);
			if (!end) throw new TemplateError("Unclosed raw block", source, open);
			tokens.push({ kind: "comment" });
			const raw = source.slice(cursor, end.index);
			pushText(end[0].startsWith("{%-") ? raw.trimEnd() : raw);
			cursor = end.index + end[0].length;
			trimNext = end[0].endsWith("-%}");
			tokens.push({ kind: "comment" });
		} else tokens.push({ kind: "statement", code, at, open, end: cursor });
	}
	return tokens;
}

type ExprToken = { type: "number" | "name" | "string" | "op"; value: string; at: number };

const EXPR_TOKEN =
	/\s*(?:(\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\?\?|==|!=|<=|>=|[()[\]{},:.|~+\-<>=]))/y;
const COMPARISONS: Record<string, true> = { "==": true, "!=": true, "<": true, "<=": true, ">": true, ">=": true };
const KEYWORDS: Record<string, true> = { and: true, or: true, not: true, in: true, is: true, if: true, else: true };
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r" };

/** Recursive-descent parser over the code of one tag. */
class TagParser {
	readonly #tokens: ExprToken[] = [];
	#position = 0;

	constructor(
		readonly source: string,
		code: string,
		readonly base: number,
	) {
		let index = 0;
		while (index < code.length) {
			EXPR_TOKEN.lastIndex = index;
			const match = EXPR_TOKEN.exec(code);
			if (!match) {
				const rest = code.slice(index);
				if (!NON_BLANK.test(rest)) break;
				const at = base + index + (rest.length - rest.trimStart().length);
				throw new TemplateError(
					LEGACY_TAG.test(code) ? LEGACY_HINT : `Unexpected character ${JSON.stringify(source[at])}`,
					source,
					at,
				);
			}
			const value = match[1] ?? match[2] ?? match[3] ?? match[4];
			const type = match[1] ? "number" : match[2] ? "name" : match[3] ? "string" : "op";
			this.#tokens.push({ type, value, at: base + match.index + match[0].length - value.length });
			index = match.index + match[0].length;
		}
	}

	fail(message: string, at = this.#tokens[this.#position]?.at ?? this.base): never {
		throw new TemplateError(message, this.source, at);
	}

	#peek(offset = 0): ExprToken | undefined {
		return this.#tokens[this.#position + offset];
	}

	#is(type: ExprToken["type"], value: string, offset = 0): boolean {
		const token = this.#peek(offset);
		return token?.type === type && token.value === value;
	}

	eatOp(value: string): boolean {
		if (!this.#is("op", value)) return false;
		this.#position++;
		return true;
	}

	eatName(value: string): boolean {
		if (!this.#is("name", value)) return false;
		this.#position++;
		return true;
	}

	expectOp(value: string): void {
		if (!this.eatOp(value)) this.fail(`Expected \`${value}\``);
	}

	/** Consume an identifier that is not an operator keyword. */
	name(): string {
		const token = this.#peek();
		if (token?.type !== "name" || Object.hasOwn(KEYWORDS, token.value)) this.fail("Expected a name");
		this.#position++;
		return token.value;
	}

	get done(): boolean {
		return this.#position >= this.#tokens.length;
	}

	end(): void {
		if (!this.done) this.fail(`Unexpected \`${this.#peek()!.value}\``);
	}

	expression(): Expr {
		const value = this.coalesce();
		if (!this.eatName("if")) return value;
		const test = this.coalesce();
		const alternate = this.eatName("else") ? this.expression() : undefined;
		return { t: "conditional", test, consequent: value, alternate, at: value.at };
	}

	/** Expression without a trailing `x if c else y`, as a `for` iterable needs. */
	coalesce(): Expr {
		const left = this.or();
		return this.eatOp("??") ? { t: "binary", op: "??", left, right: this.coalesce(), at: left.at } : left;
	}

	or(): Expr {
		let left = this.#and();
		while (this.eatName("or")) left = { t: "binary", op: "or", left, right: this.#and(), at: left.at };
		return left;
	}

	#and(): Expr {
		let left = this.#not();
		while (this.eatName("and")) left = { t: "binary", op: "and", left, right: this.#not(), at: left.at };
		return left;
	}

	#not(): Expr {
		const at = this.#peek()?.at ?? this.base;
		if (this.eatName("not")) return { t: "not", operand: this.#not(), at };
		return this.#compare();
	}

	#compare(): Expr {
		let left = this.#concat();
		for (;;) {
			const token = this.#peek();
			if (token?.type === "op" && COMPARISONS[token.value]) {
				this.#position++;
				left = { t: "binary", op: token.value as BinaryOp, left, right: this.#concat(), at: left.at };
			} else if (this.eatName("in")) {
				left = { t: "binary", op: "in", left, right: this.#concat(), at: left.at };
			} else if (this.#is("name", "not") && this.#is("name", "in", 1)) {
				this.#position += 2;
				const operand: Expr = { t: "binary", op: "in", left, right: this.#concat(), at: left.at };
				left = { t: "not", operand, at: left.at };
			} else if (this.eatName("is")) {
				const negated = this.eatName("not");
				if (!this.eatName("defined")) this.fail("Only the `defined` test is supported");
				left = { t: "defined", operand: left, negated, at: left.at };
			} else return left;
		}
	}

	#concat(): Expr {
		let left = this.#additive();
		while (this.eatOp("~")) left = { t: "binary", op: "~", left, right: this.#additive(), at: left.at };
		return left;
	}

	#additive(): Expr {
		let left = this.#unary();
		for (;;) {
			if (this.eatOp("+")) left = { t: "binary", op: "+", left, right: this.#unary(), at: left.at };
			else if (this.eatOp("-")) left = { t: "binary", op: "-", left, right: this.#unary(), at: left.at };
			else return left;
		}
	}

	#unary(): Expr {
		const at = this.#peek()?.at ?? this.base;
		if (this.eatOp("-")) return { t: "negate", operand: this.#unary(), at };
		return this.#postfix();
	}

	#postfix(): Expr {
		let value = this.#primary();
		for (;;) {
			if (this.eatOp(".")) value = { t: "attr", object: value, name: this.name(), at: value.at };
			else if (this.eatOp("[")) {
				value = { t: "index", object: value, index: this.expression(), at: value.at };
				this.expectOp("]");
			} else if (this.eatOp("|")) {
				value = { t: "filter", name: this.name(), input: value, args: this.args(), at: value.at };
			} else return value;
		}
	}

	/** Optional parenthesised argument list. */
	args(): Expr[] {
		const args: Expr[] = [];
		if (!this.eatOp("(")) return args;
		while (!this.eatOp(")")) {
			if (args.length > 0) this.expectOp(",");
			args.push(this.expression());
		}
		return args;
	}

	#primary(): Expr {
		const token = this.#peek();
		if (!token) this.fail(LEGACY_TAG.test(this.source.slice(this.base)) ? LEGACY_HINT : "Expected an expression");
		const { at } = token;
		this.#position++;
		if (token.type === "number") return { t: "literal", value: Number(token.value), at };
		if (token.type === "string") {
			const value = token.value.slice(1, -1).replace(/\\(.)/gs, (_, char: string) => ESCAPES[char] ?? char);
			return { t: "literal", value, at };
		}
		if (token.type === "name") {
			if (token.value === "true" || token.value === "false")
				return { t: "literal", value: token.value === "true", at };
			if (token.value === "none") return { t: "literal", value: null, at };
			if (Object.hasOwn(KEYWORDS, token.value)) this.fail(`Unexpected \`${token.value}\``, at);
			return { t: "name", name: token.value, at };
		}
		if (token.value === "(") {
			const value = this.expression();
			this.expectOp(")");
			return value;
		}
		if (token.value === "[") {
			const items: Expr[] = [];
			while (!this.eatOp("]")) {
				if (items.length > 0) this.expectOp(",");
				items.push(this.expression());
			}
			return { t: "list", items, at };
		}
		if (token.value === "{") {
			const entries: [Expr, Expr][] = [];
			while (!this.eatOp("}")) {
				if (entries.length > 0) this.expectOp(",");
				const key = this.expression();
				this.expectOp(":");
				entries.push([key, this.expression()]);
			}
			return { t: "dict", entries, at };
		}
		return this.fail(`Unexpected \`${token.value}\``, at);
	}
}

/**
 * Leading whitespace of the line holding the output tag at `open…end` when nothing else on that
 * line renders text (statement and comment tags aside); `undefined` when the tag is inline.
 */
function standaloneIndent(source: string, open: number, end: number): string | undefined {
	const lineStart = source.lastIndexOf("\n", open - 1) + 1;
	const newline = source.indexOf("\n", end);
	const before = source.slice(lineStart, open);
	const after = source.slice(end, newline < 0 ? source.length : newline);
	const tagless = (text: string): string => text.replace(/\{%.*?%\}|\{#.*?#\}/g, "");
	if (NON_BLANK.test(tagless(before)) || NON_BLANK.test(tagless(after))) return undefined;
	return /^[ \t]*/.exec(before)![0];
}

/** Remove only the source lines occupied by the boundary tags, never rendered values. */
function trimLoopStart(node: Node & { t: "for" }): void {
	if (!node.openingEdge) return;
	const first = node.body.find(part => part.t !== "comment");
	if (first?.t === "text") first.value = first.value.replace(/^[ \t]*\r?\n/, "");
}

function trimLoopEnd(node: Node & { t: "for" }, source: string, open: number, end: number): void {
	if (standaloneIndent(source, open, end) === undefined) return;
	const last = node.body.findLast(part => part.t !== "comment");
	if (last?.t !== "text") return;
	const trimmed = last.value.replace(/\r?\n[ \t]*$/, "");
	node.closingEdge = trimmed.length !== last.value.length;
	last.value = trimmed;
}

type OpenTag = { tag: "if" | "for" | "set" | "filter" | "block"; node: Node; parent: Node[]; at: number };

function parse(source: string): Node[] {
	const root: Node[] = [];
	const stack: OpenTag[] = [];
	let target = root;
	const close = (tag: OpenTag["tag"], at: number): void => {
		const open = stack.pop();
		if (open?.tag !== tag) throw new TemplateError(`Unexpected \`end${tag}\``, source, at);
		target = open.parent;
	};
	for (const token of lex(source)) {
		if (token.kind === "text") target.push({ t: "text", value: token.value });
		else if (token.kind === "comment") target.push({ t: "comment" });
		else if (token.kind === "output") {
			const parser = new TagParser(source, token.code, token.at);
			const expr = parser.expression();
			parser.end();
			const indent = standaloneIndent(source, token.open, token.end);
			target.push({ t: "output", expr, code: token.code.trim(), at: token.at, indent });
		} else {
			// Annotated so calls to `parser.fail` (returns `never`) narrow the code after them.
			const parser: TagParser = new TagParser(source, token.code, token.at);
			const { at } = token;
			const top = stack[stack.length - 1]?.node;
			const open = (tag: OpenTag["tag"], node: Node, body: Node[]): void => {
				target.push(node);
				stack.push({ tag, node, parent: target, at });
				target = body;
			};
			if (parser.eatName("if")) {
				const body: Node[] = [];
				open("if", { t: "if", branches: [{ test: parser.expression(), body }], otherwise: [] }, body);
			} else if (parser.eatName("elif")) {
				if (top?.t !== "if" || target === top.otherwise) parser.fail("`elif` outside `if`", at);
				const body: Node[] = [];
				top.branches.push({ test: parser.expression(), body });
				target = body;
			} else if (parser.eatName("else")) {
				if ((top?.t !== "if" && top?.t !== "for") || target === top.otherwise) {
					parser.fail("`else` outside `if` or `for`", at);
				}
				if (top.t === "for" && top.separator) trimLoopEnd(top, source, token.open, token.end);
				target = top.otherwise;
			} else if (parser.eatName("for")) {
				const targets = [parser.name()];
				if (parser.eatOp(",")) targets.push(parser.name());
				if (!parser.eatName("in")) parser.fail("Expected `in`");
				const iterable = parser.coalesce();
				const filter = parser.eatName("if") ? parser.expression() : undefined;
				const separator = parser.eatName("sep") ? parser.expression() : undefined;
				const body: Node[] = [];
				const openingEdge =
					separator !== undefined && standaloneIndent(source, token.open, token.end) !== undefined;
				open("for", { t: "for", targets, iterable, filter, separator, body, otherwise: [], at, openingEdge }, body);
			} else if (parser.eatName("set")) {
				const name = parser.name();
				if (parser.eatOp("=")) target.push({ t: "set", name, expr: parser.expression(), body: [] });
				else {
					const body: Node[] = [];
					open("set", { t: "set", name, body }, body);
				}
			} else if (parser.eatName("filter")) {
				const body: Node[] = [];
				open("filter", { t: "filter", name: parser.name(), args: parser.args(), body, at }, body);
			} else if (parser.eatName("block")) {
				const body: Node[] = [];
				open("block", { t: "block", name: parser.name(), body }, body);
			} else if (parser.eatName("slot")) {
				target.push({ t: "block", name: parser.name(), body: [] });
			} else if (parser.eatName("endif")) close("if", at);
			else if (parser.eatName("endfor")) {
				if (top?.t === "for" && top.separator) {
					if (target === top.body) trimLoopEnd(top, source, token.open, token.end);
					trimLoopStart(top);
				}
				close("for", at);
			} else if (parser.eatName("endset")) close("set", at);
			else if (parser.eatName("endfilter")) close("filter", at);
			else if (parser.eatName("endblock")) {
				close("block", at);
				if (!parser.done) parser.name();
			} else parser.fail(`Unknown tag \`{% ${token.code.trim()} %}\``, at);
			parser.end();
		}
	}
	const unclosed = stack.pop();
	if (unclosed) throw new TemplateError(`Unclosed \`{% ${unclosed.tag} %}\``, source, unclosed.at);
	return root;
}

/** Markdown fence opener, or closer matching an already open marker. */
export function fenceMarker(line: string, open?: string): string | undefined {
	const match = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
	if (!match) return undefined;
	const [, marker, suffix] = match;
	if (open)
		return marker[0] === open[0] && marker.length >= open.length && !NON_BLANK.test(suffix) ? marker : undefined;
	return marker[0] === "`" && suffix.includes("`") ? undefined : marker;
}

const CLOSING_TAG_LINE = /^\s*<\/[a-z_-]+>$/;

/**
 * Line sink that applies the layout rules while text arrives.
 *
 * - A line that a tag touched and that holds no text is dropped, newline included.
 * - Literal blank lines are separators: runs collapse to one, and they are dropped at the document
 *   edges and before a literal closing `</tag>` line.
 * - Values are opaque: their inner lines pass through verbatim.
 * - Inside a literal code fence only statement-only lines are dropped.
 */
class Writer {
	readonly lines: string[] = [];
	readonly headings: Heading[] = [];
	#heading = 0;
	#emptyHeading?: Heading;
	readonly #omitted: number[] = [];
	#separators?: Set<number>;
	#line = "";
	/** The current line holds non-whitespace. */
	#text = false;
	/** The first non-whitespace of the current line is template text, not a value. */
	#literalFirst = false;
	/** Length of the current line up to its last value character; whitespace before it is never trimmed. */
	#valueEnd = 0;
	#valueEndsLine = false;
	#statement = false;
	#output = false;
	#pendingBlank = false;
	#fence?: string;
	#placed = false;
	/** Marks whose last line is the current one; the line's end closes them. */
	readonly #lineMarks: { item: unknown; start: number; marks: LineMark[] }[] = [];

	/** Whether the next text starts a line. */
	get atLineStart(): boolean {
		return !this.#text;
	}

	/** Record that a statement or comment tag sits on the current line. */
	statement(): void {
		this.#statement = true;
	}

	/** Record that an output tag sits on the current line. */
	output(): void {
		this.#output = true;
	}

	#append(text: string, literal: boolean): void {
		this.#placed = false;
		this.#valueEndsLine = false;
		if (!this.#text && NON_BLANK.test(text)) {
			this.#text = true;
			this.#literalFirst = literal;
		}
		this.#line += text;
		if (!literal) this.#valueEnd = this.#line.length;
	}

	#reset(): void {
		this.#line = "";
		this.#text = false;
		this.#literalFirst = false;
		this.#valueEnd = 0;
		this.#statement = false;
		this.#output = false;
		for (const { item, start, marks } of this.#lineMarks) marks.push({ item, start, end: this.lines.length });
		this.#lineMarks.length = 0;
	}

	/** Report `item` over the lines from `start` through the current one, once the current line ends. */
	markThroughLine(item: unknown, start: number, marks: LineMark[]): void {
		this.#lineMarks.push({ item, start, marks });
	}

	#separate(): void {
		(this.#separators ??= new Set()).add(this.lines.length);
		this.lines.push("");
	}

	/** End the current line at a newline that is template text. */
	#endLine(): void {
		const line =
			this.#line.length > this.#valueEnd
				? this.#line.slice(0, this.#valueEnd) + this.#line.slice(this.#valueEnd).trimEnd()
				: this.#line;
		if (this.#fence) {
			if (this.#text || this.#output || !this.#statement) {
				this.lines.push(this.#line);
				if (this.#literalFirst && fenceMarker(line, this.#fence)) this.#fence = undefined;
			}
		} else if (!this.#text && this.#valueEnd === 0) {
			if (this.#output && this.headings.at(-1)?.line === this.lines.length - 1)
				this.#emptyHeading = this.headings.at(-1);
			if (!this.#statement && !this.#output) this.#pendingBlank = true;
		} else {
			const closing = this.#literalFirst && CLOSING_TAG_LINE.test(line);
			const heading = this.#literalFirst ? MARKDOWN_HEADING.exec(line) : null;
			const boundary = closing || (this.#literalFirst && line.startsWith("⁂ "));
			if (this.#emptyHeading && (boundary || (heading && heading[1].length <= this.#emptyHeading.level))) {
				this.#omitted.push(this.#emptyHeading.line);
			}
			this.#emptyHeading = undefined;
			if (this.#pendingBlank && !closing && this.lines.length > 0) this.#separate();
			this.#pendingBlank = false;
			if (this.#literalFirst) {
				if (heading) {
					this.#heading = heading[1].length;
					this.headings.push({ line: this.lines.length, level: this.#heading });
				} else if (line.startsWith("⁂ ")) this.#heading = 0;
				this.#fence = fenceMarker(line);
			}
			this.lines.push(line);
		}
		this.#reset();
	}

	/** End the current line at a newline inside a value: kept verbatim. */
	#endValueLine(): void {
		this.#emptyHeading = undefined;
		if (this.#pendingBlank && this.lines.length > 0) this.#separate();
		this.#pendingBlank = false;
		this.lines.push(this.#line);
		this.#reset();
		this.#valueEndsLine = true;
	}

	/** Append template text. */
	text(text: string): void {
		if (!text) return;
		this.#placed = false;
		let start = 0;
		for (;;) {
			const newline = text.indexOf("\n", start);
			if (newline < 0) {
				if (start < text.length) this.#append(text.slice(start), true);
				return;
			}
			if (newline > start) this.#append(text.slice(start, newline), true);
			this.#endLine();
			start = newline + 1;
		}
	}

	/** Append an interpolated value inline. */
	value(value: string): void {
		this.#placed = false;
		let start = 0;
		for (;;) {
			const newline = value.indexOf("\n", start);
			if (newline < 0) {
				if (start < value.length) this.#append(value.slice(start), false);
				return;
			}
			if (newline > start) this.#append(value.slice(start, newline), false);
			this.#endValueLine();
			start = newline + 1;
		}
	}

	/** A placed block already ended its last line; its first separator newline joins the next line. */
	separator(value: string): void {
		if (this.#placed) {
			this.#placed = false;
			this.#pendingBlank = false;
			if (value.startsWith("\n")) value = value.slice(1);
			else if (value && this.lines.length) {
				const newline = value.indexOf("\n");
				const prefix = newline < 0 ? value : value.slice(0, newline);
				this.lines[this.lines.length - 1] += prefix;
				value = newline < 0 ? "" : value.slice(newline + 1);
			}
		} else if (value.startsWith("\n") && (this.#text || this.#valueEnd > 0)) {
			// The separator closes this authored line; still recognize a heading or fence.
			this.#endLine();
			this.#valueEndsLine = true;
			value = value.slice(1);
		}
		this.value(value);
	}

	/**
	 * Append a value whose tag stands alone on its line: blank lines at its edges are dropped and
	 * every line after the first gets the tag's `indent`.
	 */
	block(value: string, indent: string): void {
		const lines = value.split("\n");
		let first = 0;
		let last = lines.length - 1;
		while (first <= last && !NON_BLANK.test(lines[first])) first++;
		while (last >= first && !NON_BLANK.test(lines[last])) last--;
		for (let index = first; index <= last; index++) {
			if (index > first) {
				this.#endValueLine();
				if (indent && lines[index]) this.#append(indent, true);
			}
			if (lines[index]) this.#append(lines[index], false);
		}
	}

	/** A default anchor body may end inline; its contributions are separate blocks. */
	endBlock(): void {
		if (!this.atLineStart) this.#endLine();
		if (this.lines.length) this.#pendingBlank = true;
	}

	/** Insert authored blocks without interpreting their opaque values. */
	place(layout: Layout, level: number | undefined, marks: LineMark[]): void {
		if (!layout.lines.length) return;
		this.#emptyHeading = undefined;
		if (this.#pendingBlank && this.lines.length) this.#separate();
		this.#pendingBlank = false;
		const start = this.lines.length;
		let top = 7;
		let bottom = 0;
		for (const heading of layout.headings) {
			top = Math.min(top, heading.level);
			bottom = Math.max(bottom, heading.level);
		}
		// Preserve relative depth; when nesting would exceed H6, move the whole fragment up.
		const target = level ?? (this.#heading > 0 ? this.#heading + 1 : top);
		const delta = Math.min(target - top, 6 - bottom);
		let next = 0;
		for (let index = 0; index < layout.lines.length; index++) {
			let line = layout.lines[index];
			const heading = layout.headings[next];
			if (heading?.line === index) {
				const indentation = line.indexOf("#");
				const placedLevel = heading.level + delta;
				if (delta)
					line = line.slice(0, indentation) + "#".repeat(placedLevel) + line.slice(indentation + heading.level);
				this.headings.push({ line: start + index, level: placedLevel });
				next++;
			}
			this.lines.push(line);
		}
		for (const mark of layout.marks) {
			marks.push({ item: mark.item, start: start + mark.start, end: start + mark.end });
		}
		this.#pendingBlank = true;
		this.#valueEndsLine = false;
		this.#placed = true;
	}

	/** Insert uninterpreted text as a block; it cannot change heading or fence state. */
	placeText(text: string): void {
		if (!text) return;
		this.#emptyHeading = undefined;
		if (this.#pendingBlank && this.lines.length) this.#separate();
		this.#pendingBlank = false;
		for (const line of text.split("\n")) this.lines.push(line);
		this.#pendingBlank = true;
		this.#valueEndsLine = false;
		this.#placed = true;
	}

	/** Flush the final line and rebase layout metadata when a section disappears. */
	finish(marks: LineMark[] = []): Layout {
		if (this.#text || this.#valueEnd > 0 || this.#output) this.#endLine();
		if (this.#valueEndsLine) this.lines.push("");
		if (this.#emptyHeading) this.#omitted.push(this.#emptyHeading.line);
		if (this.#omitted.length === 0) return { lines: this.lines, headings: this.headings, marks };

		const lines: string[] = [];
		const offsets: number[] = [];
		let next = 0;
		let lastIncluded = -1;
		for (let i = 0; i < this.lines.length; i++) {
			offsets.push(lines.length);
			if (this.#omitted[next] === i) {
				next++;
				continue;
			}
			if (this.#separators?.has(i) && (lastIncluded < 0 || this.#separators.has(lastIncluded))) continue;
			lines.push(this.lines[i]);
			lastIncluded = i;
		}
		if (this.#separators?.has(lastIncluded)) {
			lines.pop();
			for (let i = lastIncluded + 1; i < offsets.length; i++) offsets[i] = lines.length;
		}
		offsets.push(lines.length);
		const omitted = new Set(this.#omitted);
		return {
			lines,
			headings: this.headings
				.filter(heading => !omitted.has(heading.line))
				.map(heading => ({
					line: offsets[heading.line],
					level: heading.level,
				})),
			marks: marks.map(mark => ({ item: mark.item, start: offsets[mark.start], end: offsets[mark.end] })),
		};
	}
}

const filters = new Map<string, Filter>();

/** Register a filter for `value | name(args)`; a later registration replaces an earlier one. */
export function registerFilter(name: string, filter: Filter): void {
	filters.set(name, filter);
}

/** Jinja truthiness as this engine defines it: `false`, nullish, `0`, `""` and `[]` are false. */
export function isTruthy(value: unknown): boolean {
	return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

registerFilter("join", (value, separator = ", ") => {
	if (!Array.isArray(value)) throw new TypeError("join expects an array");
	return value.join(String(separator));
});
registerFilter("length", value => {
	if (value == null) return 0;
	if (typeof value === "string" || Array.isArray(value)) return value.length;
	if (value instanceof Set || value instanceof Map) return value.size;
	throw new TypeError("length expects a string or collection");
});
registerFilter("default", (value, fallback) => (isTruthy(value) ? value : fallback));
registerFilter("tojson", value => {
	if (value === undefined) throw new TypeError("tojson got undefined");
	return JSON.stringify(value);
});
registerFilter("plural", (count, one, many) => `${count} ${count === 1 ? one : many}`);
registerFilter("wrap", (value, prefix = "", suffix = "") => (isTruthy(value) ? `${prefix}${value}${suffix}` : ""));
registerFilter("trim", value => (value == null ? "" : String(value).trim()));
registerFilter("verbatim", value => {
	if (typeof value !== "string") throw new TypeError("verbatim expects text");
	return new Verbatim(value);
});
/** Choose a backtick run that cannot appear in the payload. */
export function markdownFenceFor(value: string): string {
	let width = 3;
	let run = 0;
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) === 96) width = Math.max(width, ++run + 1);
		else run = 0;
	}
	return "`".repeat(width);
}

registerFilter("fence", (value, language = "") => {
	if (typeof value !== "string" || typeof language !== "string" || !/^[\w+-]*$/.test(language)) {
		throw new TypeError("fence expects text and a language identifier");
	}
	const marker = markdownFenceFor(value);
	return `${marker}${language}\n${value}\n${marker}`;
});
registerFilter("tagged", (value, label, nonce = Bun.randomUUIDv7().slice(-12)) => {
	if (
		typeof value !== "string" ||
		typeof label !== "string" ||
		typeof nonce !== "string" ||
		!/^[a-z][a-z0-9-]*$/.test(label) ||
		!/^[a-z0-9-]+$/.test(nonce)
	) {
		throw new TypeError("tagged expects text, a tag name and an optional nonce");
	}
	let tag = `${label}-${nonce}`;
	while (value.includes(`</${tag}>`)) tag += "-x";
	return `<${tag}>\n${value}\n</${tag}>`;
});
registerFilter("indent", (value, width = 2) => {
	const pad = " ".repeat(Number(width));
	return String(value ?? "").replace(/\n(?=[^\n])/g, `\n${pad}`);
});

/** Lexical scope: loop and `set` variables shadow the scopes above them. */
class Scope {
	constructor(
		readonly vars: Record<string, unknown>,
		readonly parent?: Scope,
	) {}

	get(name: string): unknown {
		for (let scope: Scope | undefined = this; scope; scope = scope.parent) {
			const field = Object.getOwnPropertyDescriptor(scope.vars, name);
			if (field) return field.value;
		}
		return undefined;
	}
}

type LineMark = { item: unknown; start: number; end: number };
type Heading = { line: number; level: number };
type Layout = { lines: readonly string[]; headings: readonly Heading[]; marks: readonly LineMark[] };

const MARKDOWN_HEADING = /^ {0,3}(#{1,6})(?:[ \t]|$)/;

type RenderContext = {
	source: string;
	lenient: boolean;
	tracked?: ReadonlySet<unknown>;
	marks: LineMark[];
	slots?: ReadonlyMap<string, Slot>;
	substituteText?: RenderOptions["substituteText"];
};

/** Templates can read own data fields, never invoke values or traverse prototypes. */
function member(parent: unknown, key: string): unknown {
	if (parent == null || typeof parent !== "object") return undefined;
	if (key === "__proto__" || key === "prototype" || key === "constructor") return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(parent, key);
	return descriptor?.value;
}

function contains(container: unknown, item: unknown): boolean {
	if (Array.isArray(container)) return container.includes(item);
	if (container instanceof Set || container instanceof Map) return container.has(item);
	if (typeof container === "string") return typeof item === "string" && container.includes(item);
	if (container && typeof container === "object") return typeof item === "string" && Object.hasOwn(container, item);
	return false;
}

function evaluate(expr: Expr, scope: Scope, context: RenderContext): unknown {
	switch (expr.t) {
		case "literal":
			return expr.value;
		case "name":
			return scope.get(expr.name);
		case "attr": {
			const object = evaluate(expr.object, scope, context);
			if (expr.name === "length" && (Array.isArray(object) || typeof object === "string")) {
				throw new TemplateError(
					"Use `| length` (or test the value itself) instead of `.length`",
					context.source,
					expr.at,
				);
			}
			return member(object, expr.name);
		}
		case "index": {
			const object = evaluate(expr.object, scope, context);
			const key = evaluate(expr.index, scope, context);
			if (Array.isArray(object) || typeof object === "string")
				return typeof key === "number" ? object[key] : undefined;
			if (object instanceof Map) return object.get(key);
			return key == null ? undefined : member(object, String(key));
		}
		case "not":
			return !isTruthy(evaluate(expr.operand, scope, context));
		case "negate":
			return -number(evaluate(expr.operand, scope, context), expr, context);
		case "conditional":
			if (isTruthy(evaluate(expr.test, scope, context))) return evaluate(expr.consequent, scope, context);
			return expr.alternate ? evaluate(expr.alternate, scope, context) : "";
		case "defined":
			return (evaluate(expr.operand, scope, context) != null) !== expr.negated;
		case "list":
			return expr.items.map(item => evaluate(item, scope, context));
		case "dict": {
			const dict: Record<string, unknown> = Object.create(null);
			for (const [key, value] of expr.entries) {
				dict[String(evaluate(key, scope, context))] = evaluate(value, scope, context);
			}
			return dict;
		}
		case "filter": {
			const input = evaluate(expr.input, scope, context);
			const args = expr.args.map(arg => evaluate(arg, scope, context));
			return applyFilter(expr.name, input, args, expr.at, context);
		}
		case "binary":
			return binary(expr, scope, context);
	}
}

function applyFilter(name: string, input: unknown, args: unknown[], at: number, context: RenderContext): unknown {
	const filter = filters.get(name);
	if (!filter) throw new TemplateError(`Unknown filter \`${name}\``, context.source, at);
	try {
		return filter(input, ...args);
	} catch (error) {
		if (error instanceof TemplateError) throw error;
		throw new TemplateError(
			`Filter \`${name}\` failed: ${error instanceof Error ? error.message : error}`,
			context.source,
			at,
		);
	}
}

function number(value: unknown, expr: Expr, context: RenderContext): number {
	if (typeof value === "number") return value;
	throw new TemplateError(`Expected a number, got ${describe(value)}`, context.source, expr.at);
}

function describe(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	return typeof value === "object" ? "an object" : typeof value;
}

function binary(expr: Expr & { t: "binary" }, scope: Scope, context: RenderContext): unknown {
	const left = evaluate(expr.left, scope, context);
	if (expr.op === "and") return isTruthy(left) ? evaluate(expr.right, scope, context) : left;
	if (expr.op === "or") return isTruthy(left) ? left : evaluate(expr.right, scope, context);
	if (expr.op === "??") return left == null ? evaluate(expr.right, scope, context) : left;
	const right = evaluate(expr.right, scope, context);
	switch (expr.op) {
		case "==":
			return left === right;
		case "!=":
			return left !== right;
		case "in":
			return contains(right, left);
		case "~":
			return stringify(left, expr.left, context) + stringify(right, expr.right, context);
		case "+":
			if (typeof left === "string" && typeof right === "string") return left + right;
			return number(left, expr.left, context) + number(right, expr.right, context);
		case "-":
			return number(left, expr.left, context) - number(right, expr.right, context);
	}
	const comparable =
		(typeof left === "number" && typeof right === "number") ||
		(typeof left === "string" && typeof right === "string");
	if (!comparable) return false;
	switch (expr.op) {
		case "<":
			return left < right;
		case "<=":
			return left <= right;
		case ">":
			return left > right;
		default:
			return left >= right;
	}
}

/** Text of a value that is being output or concatenated; nullish and structured values are errors. */
function stringify(value: unknown, at: { at: number; code?: string }, context: RenderContext): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
	const subject = at.code ? `\`{{ ${at.code} }}\`` : "Value";
	if (value == null) {
		if (context.lenient) return "";
		throw new TemplateError(`${subject} is ${value === null ? "null" : "undefined"}`, context.source, at.at);
	}
	throw new TemplateError(
		`${subject} is ${describe(value)}; output it through a filter such as \`join\` or \`tojson\``,
		context.source,
		at.at,
	);
}

/** Items a `for` statement visits, one binding list per iteration. */
function iterate(node: Node & { t: "for" }, scope: Scope, context: RenderContext): unknown[] {
	const iterable = evaluate(node.iterable, scope, context);
	const pairs = node.targets.length === 2;
	if (iterable == null) {
		if (context.lenient) return [];
		throw new TemplateError(`Cannot iterate ${describe(iterable)}`, context.source, node.at);
	}
	if (Array.isArray(iterable)) return iterable;
	if (iterable instanceof Set) return [...iterable];
	if (iterable instanceof Map) return pairs ? [...iterable] : [...iterable.values()];
	if (typeof iterable === "object") return pairs ? Object.entries(iterable) : Object.values(iterable);
	throw new TemplateError(`Cannot iterate ${describe(iterable)}`, context.source, node.at);
}

/** Render `nodes` into a string of their own, as `{% set x %}…{% endset %}` and filter blocks need. */
function capture(nodes: Node[], scope: Scope, context: RenderContext): string {
	const writer = new Writer();
	renderNodes(nodes, scope, writer, { ...context, tracked: undefined, marks: [] });
	return writer.finish().lines.join("\n");
}

function place(placement: Placement, writer: Writer, context: RenderContext): void {
	if (!writer.atLineStart) throw new Error("A populated prompt anchor must occupy its own line");
	if (
		placement.level !== undefined &&
		(!Number.isInteger(placement.level) || placement.level < 1 || placement.level > 6)
	) {
		throw new RangeError("Heading level must be between 1 and 6");
	}
	if (typeof placement.part === "string") writer.placeText(placement.part);
	else writer.place(placement.part.layout(context.tracked), placement.level ?? placement.part.level, context.marks);
}

function renderNodes(nodes: Node[], scope: Scope, writer: Writer, context: RenderContext): void {
	for (const node of nodes) {
		switch (node.t) {
			case "text":
				if (!context.substituteText || !node.value.includes("$")) writer.text(node.value);
				else
					for (const part of context.substituteText(node.value)) {
						if (typeof part === "string") writer.text(part);
						else {
							writer.output();
							writer.value(part.value);
						}
					}
				break;
			case "comment":
				writer.statement();
				break;
			case "output": {
				writer.output();
				const value = evaluate(node.expr, scope, context);
				if (value instanceof Fragment) {
					if (node.indent !== "" || !writer.atLineStart) {
						throw new TemplateError("A fragment must occupy its own unindented line", context.source, node.at);
					}
					place({ part: value }, writer, context);
				} else if (value instanceof Verbatim) {
					writer.value(value.text);
				} else {
					const text = stringify(value, node, context);
					if (node.indent === undefined) writer.value(text);
					else {
						const start = text && context.tracked?.has(text) && writer.atLineStart ? writer.lines.length : -1;
						writer.block(text, node.indent);
						if (start >= 0) writer.markThroughLine(text, start, context.marks);
					}
				}
				break;
			}
			case "if": {
				writer.statement();
				const branch = node.branches.find(candidate => isTruthy(evaluate(candidate.test, scope, context)));
				renderNodes(branch ? branch.body : node.otherwise, scope, writer, context);
				writer.statement();
				break;
			}
			case "for": {
				writer.statement();
				let items = iterate(node, scope, context);
				const bind = (item: unknown, vars: Record<string, unknown>): void => {
					if (node.targets.length === 1) vars[node.targets[0]] = item;
					else if (Array.isArray(item)) [vars[node.targets[0]], vars[node.targets[1]]] = item;
					else throw new TemplateError("Cannot unpack a loop item into two names", context.source, node.at);
				};
				const { filter } = node;
				if (filter) {
					items = items.filter(item => {
						const vars: Record<string, unknown> = Object.create(null);
						bind(item, vars);
						return isTruthy(evaluate(filter, new Scope(vars, scope), context));
					});
				}
				if (items.length === 0) renderNodes(node.otherwise, scope, writer, context);
				let separator: string | undefined;
				let separatorTail = "";
				let rendered = false;
				let pendingItem: unknown;
				let pendingStart = -1;
				for (let index = 0; index < items.length; index++) {
					if (!(index in items)) continue;
					const item = items[index];
					if (rendered && node.separator) {
						if (separator === undefined) {
							const value = evaluate(node.separator, scope, context);
							if (typeof value !== "string")
								throw new TemplateError(
									`Loop separator must be a string, got ${describe(value)}`,
									context.source,
									node.separator.at,
								);
							separator = value;
							if (value.startsWith("\n")) separatorTail = value.slice(1);
						}
						if (pendingStart >= 0 && separator.startsWith("\n")) {
							writer.separator("\n");
							context.marks.push({ item: pendingItem, start: pendingStart, end: writer.lines.length });
							writer.value(separatorTail);
						} else writer.separator(separator);
						pendingStart = -1;
					}
					rendered = true;
					const vars: Record<string, unknown> = {
						loop: {
							index: index + 1,
							index0: index,
							first: index === 0,
							last: index === items.length - 1,
							length: items.length,
						},
					};
					Object.setPrototypeOf(vars, null);
					bind(item, vars);
					const start = context.tracked?.has(item) && writer.atLineStart ? writer.lines.length : -1;
					renderNodes(node.body, new Scope(vars, scope), writer, context);
					writer.statement();
					if (start >= 0 && writer.atLineStart) context.marks.push({ item, start, end: writer.lines.length });
					else if (start >= 0 && node.separator) {
						pendingItem = item;
						pendingStart = start;
					}
				}
				if (rendered && node.closingEdge) writer.text("\n");
				if (pendingStart >= 0 && writer.atLineStart)
					context.marks.push({ item: pendingItem, start: pendingStart, end: writer.lines.length });
				writer.statement();
				break;
			}
			case "set":
				writer.statement();
				scope.vars[node.name] = node.expr
					? evaluate(node.expr, scope, context)
					: capture(node.body, scope, context);
				break;
			case "filter": {
				writer.statement();
				const args = node.args.map(arg => evaluate(arg, scope, context));
				const value = applyFilter(node.name, capture(node.body, scope, context), args, node.at, context);
				writer.output();
				writer.value(stringify(value, node, context));
				break;
			}
			case "block": {
				writer.statement();
				const slot = context.slots?.get(node.name);
				if (slot) for (const part of slot.before) place(part, writer, context);
				if (slot?.replacement) for (const part of slot.replacement) place(part, writer, context);
				else renderNodes(node.body, scope, writer, context);
				if (slot?.after.length) {
					writer.endBlock();
					for (const part of slot.after) place(part, writer, context);
				}
				writer.statement();
				break;
			}
		}
	}
}

type Signature = { parameters: Map<string, boolean>; blocks: Set<string> };

function signature(nodes: readonly Node[]): Signature {
	const parameters = new Map<string, boolean>();
	const blocks = new Set<string>();
	function visit(expr: Expr, locals: ReadonlySet<string>, guarded: ReadonlySet<string>, required: boolean): void {
		switch (expr.t) {
			case "name":
				if (!locals.has(expr.name))
					parameters.set(expr.name, parameters.get(expr.name) === true || (required && !guarded.has(expr.name)));
				break;
			case "attr":
				visit(expr.object, locals, guarded, required);
				break;
			case "index":
				visit(expr.object, locals, guarded, required);
				visit(expr.index, locals, guarded, required);
				break;
			case "filter":
				visit(
					expr.input,
					locals,
					guarded,
					required && expr.name !== "default" && expr.name !== "wrap" && expr.name !== "length",
				);
				for (const argument of expr.args) visit(argument, locals, guarded, required);
				break;
			case "defined":
			case "not":
				visit(expr.operand, locals, guarded, false);
				break;
			case "negate":
				visit(expr.operand, locals, guarded, required);
				break;
			case "conditional":
				visit(expr.test, locals, guarded, false);
				visit(expr.consequent, locals, withGuard(guarded, expr.test), required);
				if (expr.alternate) visit(expr.alternate, locals, guarded, required);
				break;
			case "binary":
				if (expr.op === "or" || expr.op === "??") {
					visit(expr.left, locals, guarded, false);
					visit(expr.right, locals, guarded, required);
				} else if (expr.op === "and") {
					visit(expr.left, locals, guarded, required);
					visit(expr.right, locals, withGuard(guarded, expr.left), required);
				} else {
					const arithmetic = required && (expr.op === "+" || expr.op === "-" || expr.op === "~");
					visit(expr.left, locals, guarded, arithmetic);
					visit(expr.right, locals, guarded, arithmetic);
				}
				break;
			case "list":
				for (const item of expr.items) visit(item, locals, guarded, required);
				break;
			case "dict":
				for (const [key, value] of expr.entries) {
					visit(key, locals, guarded, required);
					visit(value, locals, guarded, required);
				}
				break;
		}
	}
	function walk(body: readonly Node[], locals: Set<string>, guarded: ReadonlySet<string>, required: boolean): void {
		for (const node of body) {
			switch (node.t) {
				case "output":
					visit(node.expr, locals, guarded, required);
					break;
				case "if": {
					const after = new Set(locals);
					walk(node.otherwise, after, guarded, false);
					for (const branch of node.branches) {
						visit(branch.test, locals, guarded, false);
						const branchLocals = new Set(locals);
						walk(branch.body, branchLocals, withGuard(guarded, branch.test), false);
						for (const name of after) if (!branchLocals.has(name)) after.delete(name);
					}
					for (const name of after) locals.add(name);
					break;
				}
				case "for": {
					visit(node.iterable, locals, guarded, required);
					if (node.separator) visit(node.separator, locals, guarded, false);
					const loop = new Set(locals);
					for (const name of node.targets) loop.add(name);
					if (node.filter) visit(node.filter, loop, guarded, false);
					loop.add("loop");
					walk(node.body, loop, guarded, false);
					walk(node.otherwise, locals, guarded, false);
					break;
				}
				case "set":
					if (node.expr) visit(node.expr, locals, guarded, required);
					else walk(node.body, locals, guarded, required);
					locals.add(node.name);
					break;
				case "block":
					blocks.add(node.name);
					walk(node.body, locals, guarded, required);
					break;
				case "filter":
					for (const argument of node.args) visit(argument, locals, guarded, required);
					walk(node.body, locals, guarded, required);
					break;
			}
		}
	}
	walk(nodes, new Set(), new Set(), true);
	return { parameters, blocks };
}

/** Root values that the positive branch cannot reach without first testing. */
function withGuard(guarded: ReadonlySet<string>, expr: Expr): ReadonlySet<string> {
	if (expr.t === "binary" && expr.op === "and") return withGuard(withGuard(guarded, expr.left), expr.right);
	if (expr.t === "defined" && !expr.negated) return withGuard(guarded, expr.operand);
	while (expr.t === "attr" || expr.t === "index") expr = expr.object;
	return expr.t === "name" && !guarded.has(expr.name) ? new Set(guarded).add(expr.name) : guarded;
}

/** A parsed template; build one with {@link compile}. */
export class Template {
	readonly #nodes: Node[];
	#signature?: Signature;

	/** @throws {TemplateError} on a syntax error. */
	constructor(readonly source: string) {
		this.#nodes = parse(source);
	}

	/**
	 * Names required or accepted at the root, as used by build-time declarations.
	 */
	get parameters(): ReadonlyMap<string, boolean> {
		return (this.#signature ??= signature(this.#nodes)).parameters;
	}

	/** Named anchors declared by the source. */
	get blocks(): ReadonlySet<string> {
		return (this.#signature ??= signature(this.#nodes)).blocks;
	}

	/**
	 * Render with `params` as the root scope.
	 *
	 * @throws {TemplateError} when a value is output or iterated while `undefined`/`null` (unless
	 * `lenient`), when a structured value is output without a filter, or when a filter is unknown.
	 */
	render(
		params: Record<string, unknown> = {},
		options: RenderOptions = {},
		slots?: ReadonlyMap<string, Slot>,
	): Rendered {
		const layout = this.layout(params, options, slots);
		const { lines } = layout;
		const marks: TemplateMark[] = [];
		if (layout.marks.length > 0) {
			const offsets: number[] = [];
			let offset = 0;
			for (const line of lines) {
				offsets.push(offset);
				offset += line.length + 1;
			}
			for (const mark of layout.marks) {
				let first = mark.start;
				let last = Math.min(mark.end, lines.length) - 1;
				while (first <= last && !NON_BLANK.test(lines[first])) first++;
				while (last >= first && !NON_BLANK.test(lines[last])) last--;
				if (first <= last)
					marks.push({ item: mark.item, start: offsets[first], end: offsets[last] + lines[last].length });
			}
		}
		return { text: lines.join("\n"), marks };
	}

	/** Render lines and structural metadata without flattening them to a string. */
	layout(params: Record<string, unknown>, options: RenderOptions = {}, slots?: ReadonlyMap<string, Slot>): Layout {
		const context: RenderContext = {
			source: this.source,
			lenient: options.lenient === true,
			tracked: options.tracked,
			marks: [],
			slots,
			substituteText: options.substituteText,
		};
		const writer = new Writer();
		// `set` writes to the child scope, never to the caller's params.
		try {
			renderNodes(this.#nodes, new Scope(Object.create(null), new Scope(params)), writer, context);
		} catch (error) {
			if (options.name && error instanceof TemplateError) error.message = `${options.name}: ${error.message}`;
			throw error;
		}
		return writer.finish(context.marks);
	}
}

/** A typed Markdown fragment that retains authored heading and attribution metadata until placed. */
export class Fragment {
	constructor(
		readonly template: Template,
		readonly context: Record<string, unknown>,
		readonly options?: RenderOptions,
		readonly level?: number,
	) {}

	/** Render the fragment with the receiving document's attribution set. */
	layout(tracked?: ReadonlySet<unknown>): Layout {
		return this.template.layout(this.context, { ...this.options, tracked });
	}
}

/** Mutable anchor contents for a single document, independent of the cached template. */
export class PromptAnchor {
	readonly #slot: Slot;

	constructor(slot: Slot) {
		this.#slot = slot;
	}

	/** Add content after the anchor's default or replacement body. */
	append(part: PromptPart, options?: PlacementOptions): void {
		this.#slot.after.push({ part, level: options?.level });
	}

	/** Add content before the anchor's default or replacement body. */
	prepend(part: PromptPart, options?: PlacementOptions): void {
		this.#slot.before.unshift({ part, level: options?.level });
	}

	/** Replace the default body, leaving prepended and appended content intact. */
	replace(part: PromptPart, options?: PlacementOptions): void {
		this.#slot.replacement = [{ part, level: options?.level }];
	}
}

/** A template with named insertion points and a separate set of contributions per render. */
export class PromptDocument<Blocks extends string = string> {
	readonly #slots = new Map<string, Slot>();

	constructor(
		readonly template: Template,
		readonly context: Record<string, unknown>,
		readonly options?: RenderOptions,
	) {}

	/** Select a declared anchor; a misspelled name is an error. */
	block(name: Blocks): PromptAnchor {
		if (!this.template.blocks.has(name)) throw new Error(`Unknown prompt block: ${name}`);
		let slot = this.#slots.get(name);
		if (!slot) {
			slot = { before: [], after: [] };
			this.#slots.set(name, slot);
		}
		return new PromptAnchor(slot);
	}

	/** Render Markdown with the current anchor contents. */
	render(): string {
		return this.template.render(this.context, this.options, this.#slots).text;
	}

	/** Render Markdown and record the placed ranges of tracked objects. */
	renderMarked(tracked: ReadonlySet<unknown>): Rendered {
		return this.template.render(this.context, { ...this.options, tracked }, this.#slots);
	}
}

registerFilter("level", (value, level) => {
	if (!(value instanceof Fragment)) throw new TypeError("level expects a fragment");
	if (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > 6) {
		throw new TypeError("heading level must be between 1 and 6");
	}
	return new Fragment(value.template, value.context, value.options, level);
});

/**
 * Parse `source` into a reusable {@link Template}.
 *
 * @throws {TemplateError} on a syntax error.
 */
export function compile(source: string): Template {
	return new Template(source);
}
