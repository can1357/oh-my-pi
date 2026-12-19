import type * as BabelParser from "@babel/parser";

// Static ESM `import` declarations are not valid inside vm.runInContext (script-mode parsing),
// and dynamic `import(...)` would otherwise resolve specifiers against the worker module's URL
// instead of the session cwd. We rewrite both forms so they route through the worker-injected
// `__omp_import__` helper, which resolves the specifier against the active session cwd. A real
// parser keeps imports embedded in string literals, template literals, or comments intact.

type BabelAttributeNode = {
	key: { type: "Identifier"; name: string } | { type: "StringLiteral"; value: string };
	value: { value: string };
};

type BabelImportDeclaration = {
	type: "ImportDeclaration";
	start: number;
	end: number;
	source: { value: string };
	specifiers: ReadonlyArray<{
		type: "ImportDefaultSpecifier" | "ImportNamespaceSpecifier" | "ImportSpecifier";
		local: { name: string };
		imported?: { type: "Identifier"; name: string } | { type: "StringLiteral"; value: string };
	}>;
	attributes?: ReadonlyArray<BabelAttributeNode>;
	/** `"type"` for `import type …`, which TypeScript stripping removes outright. */
	importKind?: string;
};

type BabelBindingPattern = {
	type: string;
	start?: number;
	end?: number;
	name?: string;
	properties?: ReadonlyArray<unknown>;
	elements?: ReadonlyArray<unknown | null>;
	argument?: unknown;
	left?: unknown;
	value?: unknown;
};

type BabelVariableDeclaration = {
	type: "VariableDeclaration";
	kind: "const" | "let" | "var";
	start: number;
	end: number;
	declarations?: ReadonlyArray<{
		id: BabelBindingPattern & { start: number; end: number };
		init?: { start: number; end: number } | null;
	}>;
};

type BabelClassDeclaration = {
	type: "ClassDeclaration";
	start: number;
	end: number;
	id: { start: number; end: number; name: string } | null;
};

type BabelLexicalDecl = BabelVariableDeclaration | BabelClassDeclaration;
type BabelFunctionDeclaration = {
	type: "FunctionDeclaration";
	start: number;
	end: number;
	id: { start: number; end: number; name: string } | null;
};

/** Top-level declarations whose bindings must survive the cell (demoted and/or published). */
type BabelPublishableDecl = BabelLexicalDecl | BabelFunctionDeclaration;

type BabelCellExpression = {
	type?: string;
	extra?: { parenthesized?: boolean };
	left?: { type?: string };
	expressions?: BabelCellExpression[];
};

type BabelExpressionStatement = {
	type: "ExpressionStatement";
	start: number;
	end: number;
	expression?: BabelCellExpression;
	directive?: string;
};

type BabelAssignmentNode = BabelNode & {
	type: "AssignmentExpression" | "UpdateExpression";
	left?: unknown;
	argument?: unknown;
};

type BindingAssignmentEdit = {
	start: number;
	end: number;
	names: string[];
	children: BindingAssignmentEdit[];
};

type BabelProgramNode = BabelImportDeclaration | BabelLexicalDecl | BabelExpressionStatement | { type: string };
type BabelModuleSourceDeclaration = {
	type: "ImportDeclaration" | "ExportNamedDeclaration" | "ExportAllDeclaration";
	source?: { value: string; start: number; end: number } | null;
};

type BabelNode = { type: string; start: number; end: number; [key: string]: unknown };

// @babel/parser sits on the CLI launch graph (tools → eval backend → worker-core →
// runtime → this module) but only runs when an eval cell executes, so it is loaded
// lazily and memoized.
let babelParser: typeof BabelParser | undefined;

export async function loadBabelParser(): Promise<typeof BabelParser> {
	if (!babelParser) {
		babelParser = await import("@babel/parser");
	}
	return babelParser;
}

/** Parsed program AST in the shape the cell and module rewriters consume. */
export type ParsedProgram = {
	program: { body: ReadonlyArray<BabelProgramNode>; directives?: ReadonlyArray<{ start: number; end: number }> };
};

async function tryParseProgram(
	code: string,
	options: { errorRecovery?: boolean; jsx?: boolean } = {},
): Promise<{ ast: ParsedProgram; recovered: readonly unknown[] } | { error: unknown }> {
	const { parse } = await loadBabelParser();
	try {
		const file = parse(code, {
			sourceType: "module",
			allowAwaitOutsideFunction: true,
			allowReturnOutsideFunction: true,
			allowImportExportEverywhere: true,
			allowNewTargetOutsideFunction: true,
			allowSuperOutsideMethod: true,
			allowUndeclaredExports: true,
			errorRecovery: options.errorRecovery ?? true,
			plugins: options.jsx ? ["typescript", "jsx"] : ["typescript"],
		});
		return { ast: file as unknown as ParsedProgram, recovered: file.errors ?? [] };
	} catch (error) {
		return { error };
	}
}

async function parseProgram(code: string): Promise<ParsedProgram | null> {
	const result = await tryParseProgram(code);
	return "ast" in result ? result.ast : null;
}

const FRAME_CONTEXT_LINES = 2;
const FRAME_MAX_LINE_WIDTH = 120;

// Babel's reason when the cell ends inside a template literal, so no closing backtick follows.
const UNTERMINATED_TEMPLATE = "UnterminatedTemplate";
// Followers Babel parses as operators after a template: its error lands on the token after them.
const ACCEPTED_FOLLOWERS = new Set(["in", "instanceof", "as", "satisfies"]);
// A name Babel may read after the backtick, unicode escapes included.
const IDENTIFIER_NAME =
	/(?:[\p{ID_Start}$_]|\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4}))(?:[\p{ID_Continue}$]|\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4}))*/uy;
// Whitespace between an accepted follower and the token after it.
const WHITESPACE = /\s*/y;

/**
 * Babel's first syntax error in `code`, without error recovery: its index and reason code.
 * Returns `undefined` when Babel accepts the cell.
 */
async function firstSyntaxError(
	code: string,
	jsx: boolean | undefined,
): Promise<{ index: number; reasonCode: string } | undefined> {
	const result = await tryParseProgram(code, { errorRecovery: false, jsx });
	if (!("error" in result)) return undefined;
	const { error } = result;
	if (!(error instanceof Error) || !("loc" in error) || !("reasonCode" in error)) return undefined;
	const { loc, reasonCode } = error;
	if (typeof loc !== "object" || loc === null || !("index" in loc) || typeof loc.index !== "number") return undefined;
	if (typeof reasonCode !== "string") return undefined;
	return { index: loc.index, reasonCode };
}

/**
 * Index of the backtick that closes a template literal early, when a name is written directly after
 * it. Babel decides which backticks delimit templates, so the cell needs no lexer of its own. The
 * backtick before Babel's first error is the early close when escaping it makes the cell parse past
 * that error, with its template closed by a later backtick. A follower Babel accepts, such as `in`,
 * `instanceof`, `as` or `satisfies`, puts its error on the token after it, past any whitespace. When
 * escaping the backtick still leaves the cell failing on that token, the follower is the error: no hint.
 */
async function earlyTemplateClose(code: string, jsx: boolean | undefined): Promise<number | undefined> {
	const first = await firstSyntaxError(code, jsx);
	if (first === undefined) return undefined;
	const at = code.lastIndexOf("`", first.index - 1);
	if (at < 0 || at >= first.index) return undefined;
	IDENTIFIER_NAME.lastIndex = at + 1;
	const name = IDENTIFIER_NAME.exec(code)?.[0];
	if (name === undefined) return undefined;
	// The early close's own error sits in the name it glues to the backtick. A stray backslash ends
	// the name, and Babel reports the character after that backslash.
	const nameEnd = at + 1 + name.length;
	const errorEnd = code[nameEnd] === "\\" ? nameEnd + 2 : nameEnd;
	// An accepted follower's error sits on the token after it, past any whitespace before that token.
	WHITESPACE.lastIndex = errorEnd;
	const operandAt = ACCEPTED_FOLLOWERS.has(name) ? errorEnd + (WHITESPACE.exec(code)?.[0].length ?? 0) : errorEnd;
	if (first.index > operandAt) return undefined;
	const repaired = await firstSyntaxError(`${code.slice(0, at)}\\${code.slice(at)}`, jsx);
	if (repaired === undefined) return at;
	// The inserted backslash moves every later position by one.
	if (repaired.index - 1 <= first.index || repaired.reasonCode === UNTERMINATED_TEMPLATE) return undefined;
	// An accepted follower whose escaped cell still fails on the token after it is a missing operand, not an early close.
	return first.index === operandAt && ACCEPTED_FOLLOWERS.has(name) ? undefined : at;
}

/**
 * Builds a `SyntaxError` for a Babel parse failure on the user's cell source. `line` is
 * 1-based and `column` is shown 1-based (Babel reports it 0-based). The message carries the
 * position plus a short code frame with a caret under the offending column. When `closeAt` (from
 * `earlyTemplateClose`) is set, it also names the escaping rule for that backtick.
 */
function buildCellSyntaxError(code: string, error: unknown, closeAt: number | undefined): SyntaxError | undefined {
	if (!(error instanceof Error) || !("loc" in error)) return undefined;
	const { loc } = error;
	if (typeof loc !== "object" || loc === null || !("line" in loc) || !("column" in loc)) return undefined;
	const { line, column } = loc;
	if (typeof line !== "number" || typeof column !== "number") return undefined;
	const reason = error.message.replace(/ \(\d+:\d+\)$/, "");
	const lines = code.split(/\r\n|[\n\r\u2028\u2029]/);
	if (line < 1 || line > lines.length) return undefined;
	const first = Math.max(1, line - FRAME_CONTEXT_LINES);
	const gutterWidth = String(line).length;
	const frame: string[] = [];
	for (let n = first; n <= line; n++) {
		let text = lines[n - 1];
		let caretColumn = column;
		if (n === line && text.length > FRAME_MAX_LINE_WIDTH) {
			const start = Math.min(Math.max(0, column - FRAME_MAX_LINE_WIDTH / 2), text.length - FRAME_MAX_LINE_WIDTH);
			const end = start + FRAME_MAX_LINE_WIDTH;
			const cutAfter = end < text.length;
			text = text.slice(start, end);
			caretColumn = column - start;
			if (start > 0) {
				text = `…${text}`;
				caretColumn += 1;
			}
			if (cutAfter) text += "…";
		} else if (text.length > FRAME_MAX_LINE_WIDTH) {
			text = `${text.slice(0, FRAME_MAX_LINE_WIDTH)}…`;
		}
		frame.push(`${String(n).padStart(gutterWidth)} | ${text}`);
		if (n === line) {
			// Keep tabs so the caret lines up with the source line above it.
			let pad = "";
			for (const char of text.slice(0, caretColumn)) {
				pad += char === "\t" ? char : " ".repeat(Bun.stringWidth(char));
			}
			frame.push(`${" ".repeat(gutterWidth)} | ${pad}^`);
		}
	}
	const message = `${reason} (line ${line}, column ${column + 1})\n${frame.join("\n")}`;
	if (closeAt === undefined) return new SyntaxError(message);
	const before = code.slice(0, closeAt).split(/\r\n|[\n\r\u2028\u2029]/);
	const hint = `The backtick at line ${before.length}, column ${before[before.length - 1].length + 1} closes the template literal before it; escape a backtick inside the template as \\\`.`;
	return new SyntaxError(`${message}\n${hint}`);
}

/**
 * Re-parses the original cell source after the engine rejected it with a `SyntaxError`, and returns
 * a position-carrying replacement when Babel also fails, whether it throws or recovers with
 * reported errors. Returns `undefined` when Babel accepts the
 * cell (the engine error is then the better signal). Runs only on the failure path.
 */
export async function diagnoseCellSyntaxError(
	code: string,
	options: { jsx?: boolean } = {},
): Promise<SyntaxError | undefined> {
	const parsed = await tryParseProgram(code, { jsx: options.jsx });
	// Babel recovers from some errors (e.g. `break;` outside a loop) and reports them on the AST.
	const error = "error" in parsed ? parsed.error : parsed.recovered[0];
	if (error === undefined) return undefined;
	return buildCellSyntaxError(code, error, await earlyTemplateClose(code, options.jsx));
}

// Callee substituted for dynamic `import(...)` calls. Functions handed to puppeteer
// (`tab.evaluate`, `page.evaluate`, `waitForFunction`, `$$eval`, ...) are serialized with
// `Function.prototype.toString()` and re-evaluated inside the browser page, where the
// worker-injected `__omp_import__` global does not exist. The swap therefore guards on the
// helper's presence and falls back to native dynamic import, so serialized code keeps
// working in foreign realms while in-worker code still resolves against the session cwd.
const DYNAMIC_IMPORT_CALLEE = '(typeof __omp_import__ === "function" ? __omp_import__ : (s, o) => import(s, o))';

function isAstMetadataKey(key: string): boolean {
	return (
		key === "loc" ||
		key === "extra" ||
		key === "range" ||
		key === "leadingComments" ||
		key === "trailingComments" ||
		key === "innerComments"
	);
}

// Walks every node in `root`, depth-first, invoking `visit` on each one. Skips Babel's
// non-AST bookkeeping fields so we don't recurse into source locations or comment arrays.
function walkNodes(root: unknown, visit: (node: BabelNode) => void): void {
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current || typeof current !== "object") continue;
		if (Array.isArray(current)) {
			for (let i = current.length - 1; i >= 0; i--) stack.push(current[i]);
			continue;
		}
		const node = current as Record<string, unknown>;
		if (typeof node.type === "string") visit(node as unknown as BabelNode);
		for (const key in node) {
			if (isAstMetadataKey(key)) continue;
			const value = node[key];
			if (value && typeof value === "object") stack.push(value);
		}
	}
}

const IMPORT_KEYWORD = "import";

function isDynamicImportNode(node: BabelNode): boolean {
	return node.type === "ImportExpression";
}

/**
 * Source range of the `import` keyword of a dynamic `import(...)`. Babel parses it as an
 * `ImportExpression` spanning the whole call, which always opens with the keyword.
 */
function dynamicImportKeywordRange(node: BabelNode): { start: number; end: number } | undefined {
	if (!isDynamicImportNode(node)) return undefined;
	return { start: node.start, end: node.start + IMPORT_KEYWORD.length };
}

/**
 * Import attributes of static imports, keyed by module specifier: one entry per surviving declaration of that
 * specifier in source order, `undefined` for a declaration without attributes.
 */
type ImportAttributesBySource = ReadonlyMap<string, ReadonlyArray<ReadonlyArray<BabelAttributeNode> | undefined>>;

/** Attributes of the top-level static imports in `ast` per declaration; `undefined` when none carry any. */
function collectImportAttributes(ast: ParsedProgram | null): ImportAttributesBySource | undefined {
	const attributes = new Map<string, Array<ReadonlyArray<BabelAttributeNode> | undefined>>();
	let any = false;
	for (const node of ast?.program.body ?? []) {
		if (node.type !== "ImportDeclaration") continue;
		const { source, attributes: declared, importKind } = node as unknown as BabelImportDeclaration;
		// `import type` declarations vanish in the strip, so they take no slot among the surviving ones.
		if (importKind === "type") continue;
		const entry = declared?.length ? declared : undefined;
		if (entry) any = true;
		const list = attributes.get(source.value);
		if (list) list.push(entry);
		else attributes.set(source.value, [entry]);
	}
	return any ? attributes : undefined;
}

function buildOptionsLiteral(attrs: ReadonlyArray<BabelAttributeNode> | undefined): string | undefined {
	if (!attrs || attrs.length === 0) return undefined;
	const pairs = attrs.map(attr => {
		const key = attr.key.type === "Identifier" ? attr.key.name : JSON.stringify(attr.key.value);
		return `${key}: ${JSON.stringify(attr.value.value)}`;
	});
	// Native dynamic import takes options as `{ with: { ... } }`. `__omp_import__` forwards the
	// options bag verbatim, so we wrap the attribute pairs accordingly.
	return `{ with: { ${pairs.join(", ")} } }`;
}

function rewriteImportNode(
	node: BabelImportDeclaration,
	callee: "omp" | "native" = "omp",
	strippedAttributes?: ReadonlyArray<BabelAttributeNode>,
): string {
	const sourceLiteral = JSON.stringify(node.source.value);
	const optionsLiteral = buildOptionsLiteral(node.attributes?.length ? node.attributes : strippedAttributes);
	const fn = callee === "native" ? "import" : "__omp_import__";
	const importCall = optionsLiteral ? `${fn}(${sourceLiteral}, ${optionsLiteral})` : `${fn}(${sourceLiteral})`;

	let defaultName: string | undefined;
	let namespaceName: string | undefined;
	const namedProps: string[] = [];
	for (const spec of node.specifiers) {
		if (spec.type === "ImportDefaultSpecifier") {
			defaultName = spec.local.name;
		} else if (spec.type === "ImportNamespaceSpecifier") {
			namespaceName = spec.local.name;
		} else if (spec.type === "ImportSpecifier" && spec.imported) {
			const { imported } = spec;
			// A string-literal name (`import { "a-b" as c }`) is arbitrary text, so it is only ever emitted as a quoted key:
			// never raw or as shorthand, where it could end the pattern and inject code.
			if (imported.type === "StringLiteral") {
				namedProps.push(`${JSON.stringify(imported.value)}: ${spec.local.name}`);
			} else {
				namedProps.push(imported.name === spec.local.name ? imported.name : `${imported.name}: ${spec.local.name}`);
			}
		}
	}

	if (namedProps.length > 0) {
		const inner = namedProps.join(", ");
		const props = defaultName ? `default: ${defaultName}, ${inner}` : inner;
		return `const { ${props} } = await ${importCall};`;
	}
	if (namespaceName && defaultName) {
		return `const ${namespaceName} = await ${importCall}; const ${defaultName} = ${namespaceName}.default;`;
	}
	if (namespaceName) return `const ${namespaceName} = await ${importCall};`;
	if (defaultName) return `const ${defaultName} = (await ${importCall}).default;`;
	return `await ${importCall};`;
}

/** A source replacement: `[start, end)` becomes `text`. */
interface SourceEdit {
	start: number;
	end: number;
	text: string;
}

/** `code` with every edit applied, spliced from the back so earlier offsets stay valid. */
function applySourceEdits(code: string, edits: SourceEdit[]): string {
	if (edits.length === 0) return code;
	edits.sort((a, b) => b.start - a.start);
	let result = code;
	for (const edit of edits) {
		result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
	}
	return result;
}

/** `text` on its own line after the program's leading directives (`"use strict"`), which must stay first to take effect. */
function insertAfterDirectives(code: string, body: ReadonlyArray<BabelProgramNode>, text: string): string {
	let directiveEnd = 0;
	for (const node of body) {
		if (node.type !== "ExpressionStatement" || typeof (node as BabelExpressionStatement).directive !== "string")
			break;
		directiveEnd = (node as BabelExpressionStatement).end;
	}
	const separator = directiveEnd > 0 ? "\n" : "";
	return `${code.slice(0, directiveEnd)}${separator}${text}\n${code.slice(directiveEnd)}`;
}

export async function rewriteImports(
	code: string,
	options: {
		callee?: "omp" | "native";
		rewriteDynamic?: boolean;
		ast?: ParsedProgram;
		/** Attributes for static imports that lost theirs (Bun's TypeScript strip drops them), keyed by specifier. */
		importAttributes?: ImportAttributesBySource;
	} = {},
): Promise<string> {
	if (!code.includes("import")) return code;

	const ast = options.ast ?? (await parseProgram(code));
	if (!ast) {
		// Parser bailed entirely — let the VM surface the real syntax error.
		return code;
	}

	const callee = options.callee ?? "omp";
	const rewriteDynamic = options.rewriteDynamic ?? true;
	const edits: SourceEdit[] = [];

	// Top-level static `import` declarations become `await __omp_import__(...)` (or native `await import(...)`).
	// Stripped attributes are restored per declaration, matched to the nth import of each specifier.
	const occurrences = new Map<string, number>();
	for (const node of ast.program.body) {
		if (node.type !== "ImportDeclaration") continue;
		const decl = node as unknown as BabelImportDeclaration;
		const occurrence = occurrences.get(decl.source.value) ?? 0;
		occurrences.set(decl.source.value, occurrence + 1);
		const restored = options.importAttributes?.get(decl.source.value)?.[occurrence];
		edits.push({ start: decl.start, end: decl.end, text: rewriteImportNode(decl, callee, restored) });
	}

	// Dynamic `import(...)` expressions (anywhere) get their `import` keyword swapped for
	// `__omp_import__` so the specifier resolves against the session cwd instead of the worker
	// module's URL.
	if (rewriteDynamic) {
		walkNodes(ast, node => {
			const keyword = dynamicImportKeywordRange(node);
			if (keyword) edits.push({ ...keyword, text: DYNAMIC_IMPORT_CALLEE });
		});
	}

	return applySourceEdits(code, edits);
}

function extractModuleSourceNodes(ast: ParsedProgram): Array<{ value: string; start: number; end: number }> {
	const sources: Array<{ value: string; start: number; end: number }> = [];
	for (const node of ast.program.body) {
		if (
			node.type !== "ImportDeclaration" &&
			node.type !== "ExportNamedDeclaration" &&
			node.type !== "ExportAllDeclaration"
		) {
			continue;
		}
		const source = (node as BabelModuleSourceDeclaration).source;
		if (source && typeof source.value === "string") {
			sources.push(source);
		}
	}
	return sources;
}

export async function collectModuleSourceSpecifiers(code: string): Promise<string[]> {
	const ast = await parseProgram(code);
	return ast ? extractModuleSourceNodes(ast).map(source => source.value) : [];
}

/** The `SyntaxError` for module source Babel rejects: position-carrying when Babel locates the failure. */
async function moduleSyntaxError(code: string, jsx: boolean | undefined): Promise<SyntaxError> {
	return (
		(await diagnoseCellSyntaxError(code, { jsx })) ?? new SyntaxError("Failed to parse module syntax in the sandbox.")
	);
}

/**
 * Rewrite import/export module specifiers in `code` via the given callback. Unless `ast` is given, `code` is
 * parsed first (with JSX when `jsx` is set); source that does not parse throws a `SyntaxError` rather than
 * coming back with its specifiers unresolved.
 */
export async function transformModuleSourceSpecifiers(
	code: string,
	resolve: (specifiers: string[]) => Promise<ReadonlyMap<string, string>> | ReadonlyMap<string, string>,
	options: { ast?: ParsedProgram; jsx?: boolean } = {},
): Promise<string> {
	let ast = options.ast;
	if (!ast) {
		const parsed = await tryParseProgram(code, { jsx: options.jsx });
		if (!("ast" in parsed) || parsed.recovered.length > 0) throw await moduleSyntaxError(code, options.jsx);
		ast = parsed.ast;
	}
	const sources = extractModuleSourceNodes(ast);
	if (sources.length === 0) return code;
	const replacements = await resolve(sources.map(source => source.value));
	if (replacements.size === 0) return code;
	const edits: SourceEdit[] = [];
	for (const source of sources) {
		const next = replacements.get(source.value);
		if (next === undefined || next === source.value) continue;
		edits.push({ start: source.start, end: source.end, text: JSON.stringify(next) });
	}
	return applySourceEdits(code, edits);
}

function collectBindingNames(pattern: unknown, names: string[]): void {
	if (!pattern || typeof pattern !== "object") return;
	const node = pattern as BabelBindingPattern & { parameter?: unknown };
	switch (node.type) {
		case "Identifier":
			if (typeof node.name === "string") names.push(node.name);
			return;
		case "ObjectPattern":
			for (const property of node.properties ?? []) collectBindingNames(property, names);
			return;
		case "ObjectProperty":
		case "Property":
			collectBindingNames(node.value, names);
			return;
		case "ArrayPattern":
			for (const element of node.elements ?? []) collectBindingNames(element, names);
			return;
		case "AssignmentPattern":
			collectBindingNames(node.left, names);
			return;
		case "RestElement":
			collectBindingNames(node.argument, names);
			return;
		case "TSParameterProperty":
			collectBindingNames(node.parameter, names);
			return;
		default:
			return;
	}
}

function getLexicalBindingNames(node: BabelPublishableDecl): string[] {
	const names: string[] = [];
	if (node.type === "VariableDeclaration") {
		for (const declaration of node.declarations ?? []) collectBindingNames(declaration.id, names);
	} else if (node.id) {
		names.push(node.id.name);
	}
	return names;
}

/** `var` declaration nested in top-level control flow, with the simple catch parameters enclosing it. */
type NestedVarDeclaration = {
	node: BabelVariableDeclaration;
	parentType: string;
	catchParams: ReadonlySet<string>;
};

function collectNestedVarDeclarations(
	value: unknown,
	targets: NestedVarDeclaration[],
	parentType = "Program",
	catchParams: ReadonlySet<string> = new Set(),
): void {
	if (!value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const item of value) collectNestedVarDeclarations(item, targets, parentType, catchParams);
		return;
	}
	const node = value as Record<string, unknown>;
	if (
		typeof node.type !== "string" ||
		isExecutionBoundary(node.type) ||
		node.type.startsWith("Class") ||
		node.type === "StaticBlock"
	)
		return;
	if (node.type === "VariableDeclaration") {
		if (node.kind === "var") {
			targets.push({ node: node as BabelVariableDeclaration, parentType, catchParams });
		}
		return;
	}
	if (node.type === "CatchClause") {
		// Annex B lets `var e = v` redeclare a simple catch parameter `e`; the initializer
		// assigns the catch binding while the function-scoped `e` stays undefined.
		const param = node.param as BabelBindingPattern | null | undefined;
		const bodyCatchParams =
			param?.type === "Identifier" && typeof param.name === "string"
				? new Set([...catchParams, param.name])
				: catchParams;
		collectNestedVarDeclarations(node.body, targets, node.type, bodyCatchParams);
		return;
	}
	for (const key in node) {
		if (isAstMetadataKey(key)) continue;
		collectNestedVarDeclarations(node[key], targets, node.type, catchParams);
	}
}

function renderNestedVarDeclaration(code: string, { node, parentType, catchParams }: NestedVarDeclaration): string {
	if (parentType === "ForInStatement" || parentType === "ForOfStatement") {
		const id = node.declarations?.[0]?.id;
		return id ? code.slice(id.start, id.end) : "";
	}
	const inForInit = parentType === "ForStatement";
	const statements = renderGlobalVariableDeclaration(code, node, { inForInit, catchParams });
	if (inForInit) return statements;
	if (!statements) return ";";
	return (node.declarations?.filter(declaration => declaration.init).length ?? 0) > 1
		? `{ ${statements} }`
		: statements;
}

/**
 * Renders a `var` declaration as assignments that publish its bindings on the worker global.
 * Names in `catchParams` assign the enclosing catch binding instead, matching Annex B semantics.
 */
function renderGlobalVariableDeclaration(
	code: string,
	node: BabelVariableDeclaration,
	options: { inForInit?: boolean; catchParams?: ReadonlySet<string> } = {},
): string {
	const assignments: string[] = [];
	for (const declaration of node.declarations ?? []) {
		if (!declaration.init) continue;
		const target = code.slice(declaration.id.start, declaration.id.end);
		const value = code.slice(declaration.init.start, declaration.init.end);
		const name = declaration.id.type === "Identifier" ? declaration.id.name : undefined;
		if (typeof name === "string" && !options.catchParams?.has(name)) {
			assignments.push(`this[${JSON.stringify(name)}] = (${value})`);
		} else {
			assignments.push(`(${target} = (${value}))`);
		}
	}
	return options.inForInit ? assignments.join(", ") : assignments.map(assignment => `${assignment};`).join("\n");
}

function globalizeTopLevelDeclarations(
	code: string,
	ast: { program: { body: ReadonlyArray<BabelProgramNode> } },
	targets: ReadonlyArray<BabelPublishableDecl>,
	nestedVars: readonly NestedVarDeclaration[],
	bindingNames: readonly string[],
): string {
	const prelude = bindingNames.map(
		name => `if (!(${JSON.stringify(name)} in this)) this[${JSON.stringify(name)}] = undefined;`,
	);
	const functions: string[] = [];
	const edits: SourceEdit[] = [];
	for (const node of targets) {
		const segment = code.slice(node.start, node.end);
		if (node.type === "VariableDeclaration") {
			edits.push({ start: node.start, end: node.end, text: renderGlobalVariableDeclaration(code, node) });
			continue;
		}
		if (!node.id) continue;
		if (node.type === "FunctionDeclaration") {
			const idStart = node.id.start - node.start;
			const idEnd = node.id.end - node.start;
			const expression = segment.slice(0, idStart) + segment.slice(idEnd);
			functions.push(`this[${JSON.stringify(node.id.name)}] = (${expression});`);
			edits.push({ start: node.start, end: node.end, text: "" });
			continue;
		}
		edits.push({
			start: node.start,
			end: node.end,
			text: `this[${JSON.stringify(node.id.name)}] = (${segment});`,
		});
	}
	for (const nested of nestedVars) {
		edits.push({
			start: nested.node.start,
			end: nested.node.end,
			text: renderNestedVarDeclaration(code, nested),
		});
	}

	const result = applySourceEdits(code, edits);
	const initialization = [...prelude, ...functions].join("\n");
	return initialization ? insertAfterDirectives(result, ast.program.body, initialization) : result;
}

function addBindingNames(pattern: unknown, names: Set<string>): void {
	const collected: string[] = [];
	collectBindingNames(pattern, collected);
	for (const name of collected) names.add(name);
}

function addDirectLexicalBindings(value: unknown, names: Set<string>): void {
	if (!Array.isArray(value)) return;
	for (const item of value) {
		if (!item || typeof item !== "object") continue;
		const node = item as Record<string, unknown>;
		if (node.type === "VariableDeclaration" && node.kind !== "var" && Array.isArray(node.declarations)) {
			for (const declaration of node.declarations) {
				if (declaration && typeof declaration === "object" && "id" in declaration) {
					addBindingNames(declaration.id, names);
				}
			}
		} else if (
			(node.type === "ClassDeclaration" || node.type === "FunctionDeclaration") &&
			node.id &&
			typeof node.id === "object"
		) {
			addBindingNames(node.id, names);
		}
	}
}

function withLexicalShadows(shadowed: ReadonlySet<string>, value: unknown): ReadonlySet<string> {
	const names = new Set(shadowed);
	addDirectLexicalBindings(value, names);
	return names;
}

function addFunctionScopedBindings(value: unknown, names: Set<string>): void {
	if (!value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const item of value) addFunctionScopedBindings(item, names);
		return;
	}
	const node = value as Record<string, unknown>;
	const type = node.type;
	if (typeof type !== "string") return;
	if (isExecutionBoundary(type)) {
		if (type === "FunctionDeclaration") addBindingNames(node.id, names);
		return;
	}
	if (type === "VariableDeclaration" && node.kind === "var" && Array.isArray(node.declarations)) {
		for (const declaration of node.declarations) {
			if (declaration && typeof declaration === "object" && "id" in declaration) {
				addBindingNames(declaration.id, names);
			}
		}
	}
	for (const key in node) {
		if (isAstMetadataKey(key)) continue;
		addFunctionScopedBindings(node[key], names);
	}
}

function collectBindingAssignmentEdits(
	value: unknown,
	tracked: ReadonlySet<string>,
	shadowed: ReadonlySet<string>,
	out: BindingAssignmentEdit[],
	parent?: BindingAssignmentEdit,
): void {
	if (!value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const item of value) collectBindingAssignmentEdits(item, tracked, shadowed, out, parent);
		return;
	}

	const node = value as Record<string, unknown>;
	const type = node.type;
	if (typeof type !== "string") return;

	if (isExecutionBoundary(type)) {
		const functionShadows = new Set(shadowed);
		if (Array.isArray(node.params)) {
			for (const param of node.params) addBindingNames(param, functionShadows);
		}
		if (type === "FunctionExpression") addBindingNames(node.id, functionShadows);
		addFunctionScopedBindings(node.body, functionShadows);
		collectBindingAssignmentEdits(node.body, tracked, functionShadows, out, parent);
		return;
	}
	if (type === "BlockStatement") {
		const blockShadows = withLexicalShadows(shadowed, node.body);
		collectBindingAssignmentEdits(node.body, tracked, blockShadows, out, parent);
		return;
	}
	if (type === "CatchClause") {
		const catchShadows = new Set(shadowed);
		addBindingNames(node.param, catchShadows);
		collectBindingAssignmentEdits(node.body, tracked, catchShadows, out, parent);
		return;
	}
	if (type === "ForStatement") {
		const loopShadows = new Set(shadowed);
		const init = node.init as Record<string, unknown> | undefined;
		if (init?.type === "VariableDeclaration" && init.kind !== "var" && Array.isArray(init.declarations)) {
			for (const declaration of init.declarations) {
				if (declaration && typeof declaration === "object" && "id" in declaration) {
					addBindingNames(declaration.id, loopShadows);
				}
			}
		}
		for (const key of ["init", "test", "update", "body"]) {
			collectBindingAssignmentEdits(node[key], tracked, loopShadows, out, parent);
		}
		return;
	}
	if (type === "ForInStatement" || type === "ForOfStatement") {
		const loopShadows = new Set(shadowed);
		const left = node.left as Record<string, unknown> | undefined;
		if (left?.type === "VariableDeclaration" && left.kind !== "var" && Array.isArray(left.declarations)) {
			for (const declaration of left.declarations) {
				if (declaration && typeof declaration === "object" && "id" in declaration) {
					addBindingNames(declaration.id, loopShadows);
				}
			}
		}
		for (const key of ["left", "right", "body"]) {
			collectBindingAssignmentEdits(node[key], tracked, loopShadows, out, parent);
		}
		return;
	}
	if (type === "SwitchStatement") {
		collectBindingAssignmentEdits(node.discriminant, tracked, shadowed, out, parent);
		const switchShadows = new Set(shadowed);
		if (Array.isArray(node.cases)) {
			for (const item of node.cases) {
				if (!item || typeof item !== "object") continue;
				const switchCase = item as Record<string, unknown>;
				addDirectLexicalBindings(switchCase.consequent, switchShadows);
			}
			for (const item of node.cases) {
				if (!item || typeof item !== "object") continue;
				const switchCase = item as Record<string, unknown>;
				collectBindingAssignmentEdits(switchCase.test, tracked, switchShadows, out, parent);
				collectBindingAssignmentEdits(switchCase.consequent, tracked, switchShadows, out, parent);
			}
		}
		return;
	}

	let currentParent = parent;
	if (type === "AssignmentExpression" || type === "UpdateExpression") {
		const assignment = node as unknown as BabelAssignmentNode;
		const assigned: string[] = [];
		collectBindingNames(type === "AssignmentExpression" ? assignment.left : assignment.argument, assigned);
		const names = [...new Set(assigned.filter(name => tracked.has(name) && !shadowed.has(name)))];
		if (names.length > 0) {
			const edit: BindingAssignmentEdit = {
				start: assignment.start,
				end: assignment.end,
				names,
				children: [],
			};
			if (parent) parent.children.push(edit);
			else out.push(edit);
			currentParent = edit;
		}
	}

	for (const key in node) {
		if (isAstMetadataKey(key)) continue;
		collectBindingAssignmentEdits(node[key], tracked, shadowed, out, currentParent);
	}
}

function uniqueInternalName(ast: unknown, base: string, used: Set<string>): string {
	if (used.size === 0) {
		walkNodes(ast, node => {
			if (node.type === "Identifier" && typeof node.name === "string") used.add(node.name);
		});
	}
	let name = base;
	let suffix = 2;
	while (used.has(name)) name = `${base}${suffix++}`;
	used.add(name);
	return name;
}

function renderBindingAssignmentEdit(
	code: string,
	edit: BindingAssignmentEdit,
	valueName: string,
	globalName: string,
): string {
	let expression = code.slice(edit.start, edit.end);
	const children = [...edit.children].sort((left, right) => right.start - left.start);
	for (const child of children) {
		const replacement = renderBindingAssignmentEdit(code, child, valueName, globalName);
		expression =
			expression.slice(0, child.start - edit.start) + replacement + expression.slice(child.end - edit.start);
	}
	const publications = edit.names.map(name => `${globalName}[${JSON.stringify(name)}] = ${name}`).join(", ");
	return `(${valueName} = (${expression}), ${publications}, ${valueName})`;
}

function instrumentBindingAssignments(
	code: string,
	ast: { program: { body: ReadonlyArray<BabelProgramNode> } },
	names: readonly string[],
): string {
	if (names.length === 0) return code;
	const edits: BindingAssignmentEdit[] = [];
	const tracked = new Set(names);
	for (const node of ast.program.body) {
		collectBindingAssignmentEdits(node, tracked, new Set(), edits);
	}
	if (edits.length === 0) return code;

	const used = new Set<string>();
	const valueName = uniqueInternalName(ast, "__omp_assignment_value__", used);
	const globalName = uniqueInternalName(ast, "__omp_assignment_global__", used);
	const result = applySourceEdits(
		code,
		edits.map(assignment => ({
			start: assignment.start,
			end: assignment.end,
			text: renderBindingAssignmentEdit(code, assignment, valueName, globalName),
		})),
	);
	return insertAfterDirectives(result, ast.program.body, `var ${valueName}, ${globalName} = this;`);
}

/**
 * Demote top-level `const`/`let`/`class` declarations to `var` so they persist on the
 * worker's globalThis across indirect `eval` calls. Indirect eval gives each call its own
 * lexical environment, so `const x = 1` in one cell would be invisible to the next.
 * `var` and function declarations are stored on the global object and survive across cells.
 *
 *   const x = 1;             -> var x = 1;
 *   let { a, b } = obj;      -> var { a, b } = obj;
 *   class Foo extends Bar {} -> var Foo = class extends Bar {};
 *
 * When the source must run inside the async wrapper (top-level `await`), local declarations
 * would die with the cell and published functions would keep closing over stale wrapper
 * variables. In that mode declarations become assignments on the wrapper's lexical `this`
 * (the worker global object), while function declarations are installed at wrapper entry to
 * preserve hoisting. Bare references — including references captured by persisted functions —
 * then resolve the same retained global binding that later cells update.
 *
 * `var` inside top-level control flow belongs to the cell's function scope and is
 * published too; function-local variables and block-scoped `let`/`const` stay local.
 */
async function demoteTopLevelLexicals(
	code: string,
	ast: ParsedProgram | null,
	publishGlobals: boolean,
): Promise<string> {
	const fastPath = publishGlobals ? /\b(?:const|let|class|var|function)\b/ : /\b(?:const|let|class)\b/;
	if (!fastPath.test(code)) return code;

	if (!ast) return code;

	const targets: BabelPublishableDecl[] = [];
	for (const node of ast.program.body) {
		if (node.type === "VariableDeclaration") {
			const decl = node as unknown as BabelVariableDeclaration;
			if (decl.kind === "const" || decl.kind === "let" || publishGlobals) targets.push(decl);
		} else if (node.type === "ClassDeclaration") {
			const decl = node as unknown as BabelClassDeclaration;
			if (decl.id) targets.push(decl);
		} else if (publishGlobals && node.type === "FunctionDeclaration") {
			const decl = node as unknown as BabelFunctionDeclaration;
			if (decl.id) targets.push(decl);
		}
	}
	const nestedVars: NestedVarDeclaration[] = [];
	if (publishGlobals) {
		for (const node of ast.program.body) {
			if (
				node.type !== "VariableDeclaration" &&
				node.type !== "FunctionDeclaration" &&
				node.type !== "ClassDeclaration"
			)
				collectNestedVarDeclarations(node, nestedVars);
		}
	}
	if (targets.length === 0 && nestedVars.length === 0) return code;

	if (publishGlobals) {
		const bindingNameSet = new Set<string>();
		for (const node of targets) {
			for (const name of getLexicalBindingNames(node)) bindingNameSet.add(name);
		}
		for (const { node } of nestedVars) {
			for (const name of getLexicalBindingNames(node)) bindingNameSet.add(name);
		}
		const bindingNames = [...bindingNameSet];
		const globalized = globalizeTopLevelDeclarations(code, ast, targets, nestedVars, bindingNames);
		const globalizedAst = await parseProgram(globalized);
		return globalizedAst ? instrumentBindingAssignments(globalized, globalizedAst, bindingNames) : globalized;
	}

	const edits: SourceEdit[] = [];
	for (const node of targets) {
		const segment = code.slice(node.start, node.end);
		if (node.type === "VariableDeclaration") {
			edits.push({ start: node.start, end: node.end, text: `var${segment.slice(node.kind.length)}` });
		} else if (node.type === "ClassDeclaration" && node.id) {
			const idEndInSegment = node.id.end - node.start;
			const tail = segment.slice(idEndInSegment);
			const hasTrailingSemi = segment.endsWith(";");
			edits.push({
				start: node.start,
				end: node.end,
				text: `var ${node.id.name} = class${tail}${hasTrailingSemi ? "" : ";"}`,
			});
		}
	}
	return applySourceEdits(code, edits);
}

async function returnFinalExpression(
	code: string,
	preParsedAst?: ParsedProgram | null,
): Promise<{ source: string; returned: boolean | null; suppressed?: boolean; ast?: ParsedProgram }> {
	const ast = preParsedAst === undefined ? await parseProgram(code) : preParsedAst;
	const program = ast?.program;
	if (!program) return { source: code, returned: null };
	const body = program.body;
	const asCellResult = (node: { start: number; end: number }, suppressed = false) => {
		const statement = code.slice(node.start, node.end);
		const semicolonMatch = statement.match(/;\s*$/);
		const trimmedStatement = semicolonMatch ? statement.slice(0, semicolonMatch.index) : statement;
		return {
			source: `${code.slice(0, node.start)}__omp_set_final_expr__((${trimmedStatement}));${code.slice(node.end)}`,
			returned: true,
			suppressed,
		};
	};
	let lastIndex = body.length - 1;
	while (lastIndex >= 0 && body[lastIndex]?.type === "EmptyStatement") lastIndex--;
	const last = lastIndex >= 0 ? body[lastIndex] : undefined;
	// A cell of only string literals (`"hello"`) parses as directives with an empty body.
	const directive = program.directives?.at(-1);
	if (!last && directive) return asCellResult(directive);
	if (last?.type === "ExpressionStatement") {
		const expression = last as BabelExpressionStatement;
		// `x = value` is a statement, as in Python: only a bare or parenthesized expression is the
		// cell's result, so a trailing `globalThis.items = items` does not print the whole array.
		// `({ a, b } = obj)` needs its parentheses to parse, so they do not ask for the value.
		let assigned = expression.expression;
		while (assigned?.type === "SequenceExpression" && !assigned.extra?.parenthesized) {
			assigned = assigned.expressions?.at(-1);
		}
		if (
			assigned?.type === "AssignmentExpression" &&
			(!assigned.extra?.parenthesized || assigned.left?.type === "ObjectPattern")
		) {
			return asCellResult(expression, true);
		}
		return asCellResult(expression);
	}
	if (last?.type === "ReturnStatement") {
		// Top-level `return value;` is otherwise swallowed: it forces the cell into an async IIFE
		// wrapper that discards the returned value. Rewrite into `__omp_set_final_expr__((expr))`
		// so the runtime can surface the value to the caller just like a trailing expression.
		const ret = last as unknown as { start: number; end: number; argument?: { start: number; end: number } | null };
		if (!ret.argument) return { source: code, returned: false, ast };
		const prefix = code.slice(0, ret.start);
		const suffix = code.slice(ret.end);
		const expr = code.slice(ret.argument.start, ret.argument.end);
		return { source: `${prefix}__omp_set_final_expr__((${expr}));${suffix}`, returned: true };
	}
	return { source: code, returned: false, ast };
}

function isExecutionBoundary(type: string): boolean {
	return (
		type === "FunctionDeclaration" ||
		type === "FunctionExpression" ||
		type === "ArrowFunctionExpression" ||
		type === "ObjectMethod" ||
		type === "ClassMethod" ||
		type === "ClassPrivateMethod" ||
		type === "PrivateMethod"
	);
}

function containsAsyncWrapperSyntax(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	if (Array.isArray(value)) {
		for (const item of value) {
			if (containsAsyncWrapperSyntax(item)) return true;
		}
		return false;
	}

	const node = value as Record<string, unknown>;
	const type = node.type;
	if (type === "ReturnStatement" || type === "AwaitExpression") return true;
	if (type === "ForOfStatement" && node.await === true) return true;
	if (typeof type === "string" && isExecutionBoundary(type)) return false;

	for (const key in node) {
		if (isAstMetadataKey(key)) continue;
		if (containsAsyncWrapperSyntax(node[key])) return true;
	}
	return false;
}

function astRequiresAsyncWrapper(ast: ParsedProgram | null): boolean {
	if (!ast) return false;
	for (const node of ast.program.body) {
		if (containsAsyncWrapperSyntax(node)) return true;
	}
	return false;
}

/**
 * Strip TypeScript syntax (type annotations, type-only imports/exports, `interface`, `as`,
 * `satisfies`, generics in call expressions, etc.) before the import/lexical rewriters parse
 * the code. Bun's native transpiler preserves `import`/`export` declarations, so downstream
 * Babel rewrites still control module resolution.
 *
 * Eval cells use a cheap "looks like TS" heuristic to avoid transpiling ordinary JS. Known
 * TypeScript modules pass `force` because a file can contain TS-only module syntax such as
 * `import type` without any value-level type annotations.
 */
type TypeScriptStripLoader = "ts" | "tsx";

const TS_TRANSPILER = new Bun.Transpiler({ loader: "ts" });
const TSX_TRANSPILER = new Bun.Transpiler({ loader: "tsx" });
const TS_NO_MACRO_TRANSPILER = new Bun.Transpiler({ loader: "ts", macro: false } as unknown as Bun.TranspilerOptions);
const TSX_NO_MACRO_TRANSPILER = new Bun.Transpiler({ loader: "tsx", macro: false } as unknown as Bun.TranspilerOptions);
let bunNoMacroVerified = false;
// Bun's message when a `macro:` import is rejected under `macro: false`.
const BUN_MACROS_DISABLED_RE = /Macros are disabled/;

/**
 * Verify once per process that Bun's untyped `macro: false` transpiler option
 * still rejects `macro:` imports without executing them, for both the ts and tsx loaders.
 */
export function ensureBunNoMacroSupported(): void {
	if (bunNoMacroVerified) return;
	for (const transpiler of [TS_NO_MACRO_TRANSPILER, TSX_NO_MACRO_TRANSPILER]) {
		let rejectedMacro = false;
		try {
			transpiler.transformSync('import { cwd } from "macro:node:process"; export const x = cwd();');
		} catch (error) {
			rejectedMacro = error instanceof Error && BUN_MACROS_DISABLED_RE.test(error.message);
		}
		if (!rejectedMacro) {
			throw new Error("Bun.Transpiler macro:false guard failed self-check; refusing sandboxed transpilation.");
		}
	}
	bunNoMacroVerified = true;
}

export function stripTypeScriptSyntax(
	code: string,
	options: { force?: boolean; loader?: TypeScriptStripLoader; noMacros?: boolean } = {},
): string {
	if (!options.force && !LOOKS_LIKE_TS.test(code)) return code;
	if (options.noMacros) ensureBunNoMacroSupported();
	try {
		const transpiler = options.noMacros
			? options.loader === "tsx"
				? TSX_NO_MACRO_TRANSPILER
				: TS_NO_MACRO_TRANSPILER
			: options.loader === "tsx"
				? TSX_TRANSPILER
				: TS_TRANSPILER;
		return transpiler.transformSync(code);
	} catch (error) {
		if (options.noMacros && error instanceof Error && BUN_MACROS_DISABLED_RE.test(error.message)) {
			throw new SyntaxError(`Bun import macros are not supported in the sandbox: ${error.message}`);
		}
		// Transpiler failed (e.g. unrecoverable syntax). Hand the original source back so the
		// downstream rewriter / VM surfaces the real error to the user.
		return code;
	}
}

// Heuristic: obvious TS-only tokens, including type-only module syntax. Plain JS using `as`
// only inside strings won't match because we require a leading word boundary plus a
// colon/keyword neighbor.
const LOOKS_LIKE_TS =
	/(?:\bimport\s+type\b|\bexport\s+type\b|\b(?:import|export)\s*\{[^}\n]*\btype\s+\w|\binterface\s+\w|\btype\s+\w+\s*=|\b(?:as|satisfies)\s+(?:[A-Z]|\bconst\b)|:\s*(?:string|number|boolean|any|unknown|void|never|object|[A-Z]\w*)\b|<\s*[A-Z]\w*\s*[,>])/;

type WrappedCellCode = {
	source: string;
	asyncWrapped: boolean;
	finalExpressionReturned: boolean | null;
	finalExpressionSuppressed?: boolean;
};

/**
 * Shared cell pipeline. `sandboxed` validates module/macro syntax before and after
 * TypeScript stripping, disables Bun macros, and rewrites static imports to native
 * `import()` while leaving dynamic imports alone; the standard mode does none of that.
 */
async function wrapCellPipeline(
	code: string,
	sandboxed: boolean,
	initialAst?: ParsedProgram,
): Promise<WrappedCellCode> {
	const sourceAst = initialAst ?? (await parseProgram(code));
	const finalExpression = await returnFinalExpression(code, sourceAst);
	let currentAst = finalExpression.ast;
	const stripped = stripTypeScriptSyntax(finalExpression.source, sandboxed ? { noMacros: true } : undefined);
	// Bun's TypeScript strip drops `with { type: "json" }` from static imports; the rewrite puts it back on the calls.
	let importAttributes: ImportAttributesBySource | undefined;
	if (stripped !== finalExpression.source) {
		importAttributes = collectImportAttributes(sourceAst);
		currentAst = sandboxed ? await assertValidSandboxedModuleSyntax(stripped) : undefined;
	}
	const rewriteOptions = sandboxed ? { callee: "native" as const, rewriteDynamic: false } : {};
	const importsRewritten = await rewriteImports(stripped, {
		...rewriteOptions,
		...(currentAst ? { ast: currentAst } : {}),
		importAttributes,
	});
	if (importsRewritten !== stripped) {
		currentAst = undefined;
	}
	const postRewriteAst = currentAst ?? (await parseProgram(importsRewritten));
	const needsAsyncWrapper = astRequiresAsyncWrapper(postRewriteAst);
	const demoted = await demoteTopLevelLexicals(importsRewritten, postRewriteAst, needsAsyncWrapper);
	return {
		source: needsAsyncWrapper ? `(async () => {\n${demoted}\n})()` : demoted,
		asyncWrapped: needsAsyncWrapper,
		finalExpressionReturned: finalExpression.returned,
		finalExpressionSuppressed: finalExpression.suppressed,
	};
}

export async function wrapCode(code: string): Promise<WrappedCellCode> {
	return wrapCellPipeline(code, false);
}

const MACRO_SPECIFIER_RE = /^\s*macro:/i;

function checkDisallowedAttributes(node: unknown): string | undefined {
	const { attributes } = node as { attributes?: BabelAttributeNode[] };
	for (const attr of attributes ?? []) {
		const key = attr.key.type === "Identifier" ? attr.key.name : attr.key.value;
		if (key !== "type" || attr.value.value !== "json") {
			return `Import attribute "${key}: ${attr.value.value}" is not supported in the sandbox.`;
		}
	}
	return undefined;
}

function checkDisallowedModuleSource(source: unknown): string | undefined {
	if (!source || typeof source !== "object") return undefined;
	const node = source as {
		type?: string;
		value?: unknown;
		quasis?: Array<{ value?: { raw?: string; cooked?: string } }>;
	};
	const specifier =
		node.type === "TemplateLiteral"
			? (node.quasis?.[0]?.value?.cooked ?? node.quasis?.[0]?.value?.raw)
			: typeof node.value === "string"
				? node.value
				: undefined;
	if (specifier !== undefined && MACRO_SPECIFIER_RE.test(specifier)) {
		return 'Bun "macro:" imports are not supported in the sandbox.';
	}
	return undefined;
}

function soleObjectProperty(node: unknown): { key: string; value: unknown } | null {
	if (!node || typeof node !== "object") return null;
	const expr = node as { type?: string; properties?: unknown[] };
	if (expr.type !== "ObjectExpression" || !Array.isArray(expr.properties) || expr.properties.length !== 1) return null;
	const prop = expr.properties[0] as {
		type?: string;
		computed?: boolean;
		key?: { type?: string; name?: string; value?: string };
		value?: unknown;
	};
	if (prop.type !== "ObjectProperty" || prop.computed) return null;
	const key = prop.key?.type === "Identifier" ? prop.key.name : prop.key?.value;
	return typeof key === "string" ? { key, value: prop.value } : null;
}

function isAllowedJsonImportOptions(optionsNode: unknown): boolean {
	const outer = soleObjectProperty(optionsNode);
	if (!outer || outer.key !== "with") return false;
	const inner = soleObjectProperty(outer.value);
	if (!inner || inner.key !== "type") return false;
	const val = inner.value as { type?: string; value?: unknown } | undefined;
	return val?.type === "StringLiteral" && val.value === "json";
}

function checkImportExpression(node: BabelNode): string | undefined {
	const sourceReason = checkDisallowedModuleSource(node.source);
	if (sourceReason) return sourceReason;
	const optionsNode = node.options;
	if (optionsNode !== undefined && optionsNode !== null && !isAllowedJsonImportOptions(optionsNode)) {
		return 'Dynamic import() options other than { with: { type: "json" } } are not supported in the sandbox.';
	}
	return undefined;
}

/** Throw if `code` is not valid module syntax for the sandbox. */
export async function assertValidSandboxedModuleSyntax(
	code: string,
	options: { allowExports?: boolean; jsx?: boolean } = {},
): Promise<ParsedProgram> {
	const parsed = await tryParseProgram(code, { jsx: options.jsx });
	if (!("ast" in parsed) || parsed.recovered.length > 0) {
		// Fail closed: unparsed or partially recovered source (e.g. sloppy-mode `with`) could hide disallowed imports.
		throw await moduleSyntaxError(code, options.jsx);
	}
	const ast = parsed.ast;
	const topLevelNodes = new Set<unknown>(ast.program.body);
	// `export` inside a TypeScript namespace marks a namespace member, not a module export.
	const namespaceMembers = new Set<unknown>();
	let disallowedReason: string | undefined;
	walkNodes(ast, node => {
		if (disallowedReason) return;
		if (node.type === "TSModuleBlock") {
			if (Array.isArray(node.body)) for (const member of node.body) namespaceMembers.add(member);
			return;
		}
		if (node.type === "ImportDeclaration") {
			if (!topLevelNodes.has(node)) {
				disallowedReason = "Nested import declarations are not supported in the sandbox.";
				return;
			}
			disallowedReason =
				checkDisallowedModuleSource((node as BabelModuleSourceDeclaration).source) ??
				checkDisallowedAttributes(node);
			return;
		}
		// A nested export is never a module export: module specifier rewriting skips it, so it would load unresolved.
		if (
			(node.type === "ExportNamedDeclaration" ||
				node.type === "ExportAllDeclaration" ||
				node.type === "ExportDefaultDeclaration") &&
			!topLevelNodes.has(node) &&
			!namespaceMembers.has(node)
		) {
			disallowedReason = "Nested export declarations are not supported in the sandbox.";
			return;
		}
		if (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
			disallowedReason =
				checkDisallowedModuleSource((node as BabelModuleSourceDeclaration).source) ??
				checkDisallowedAttributes(node);
			if (disallowedReason) return;
			if (!options.allowExports) {
				disallowedReason =
					"Module export and TypeScript import=/typeof import() syntax is not supported in the sandbox.";
			}
			return;
		}
		if (isDynamicImportNode(node)) {
			disallowedReason = checkImportExpression(node);
			return;
		}
		if (
			node.type === "TSImportEqualsDeclaration" ||
			node.type === "TSExportAssignment" ||
			node.type === "TSNamespaceExportDeclaration" ||
			node.type === "TSImportType" ||
			(!options.allowExports && node.type === "ExportDefaultDeclaration")
		) {
			disallowedReason =
				"Module export and TypeScript import=/typeof import() syntax is not supported in the sandbox.";
		}
	});
	if (disallowedReason) {
		throw new SyntaxError(disallowedReason);
	}
	return ast;
}

/**
 * Throw if the emitted cell code is not a valid classic script or breaks the sandbox import policy. The engine
 * compiles it as a script, where Annex B `<!--` and `-->` open line comments that the module-mode validation
 * reads as operators and string or template text, so an `import()` can hide from that validation.
 */
async function assertValidSandboxedScriptSyntax(code: string): Promise<void> {
	const { parse } = await loadBabelParser();
	let program: unknown;
	try {
		program = parse(code, { sourceType: "script" });
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new SyntaxError(`Rewritten cell code is not valid script syntax in the sandbox: ${detail}`);
	}
	let disallowedReason: string | undefined;
	walkNodes(program, node => {
		if (!disallowedReason && isDynamicImportNode(node)) disallowedReason = checkImportExpression(node);
	});
	if (disallowedReason) throw new SyntaxError(disallowedReason);
}

/** Wrap cell code for sandboxed execution, rewriting imports and hoisting declarations. */
export async function wrapSandboxedCellCode(code: string): Promise<WrappedCellCode> {
	// Validate module/macro syntax BEFORE TypeScript transpilation so Bun.Transpiler never executes macros.
	const parsedAst = await assertValidSandboxedModuleSyntax(code);
	const wrapped = await wrapCellPipeline(code, true, parsedAst);
	await assertValidSandboxedScriptSyntax(wrapped.source);
	return wrapped;
}
