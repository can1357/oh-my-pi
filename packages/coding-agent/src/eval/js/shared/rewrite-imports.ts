import type * as BabelParser from "@babel/parser";

// Static ESM `import` declarations are not valid inside vm.runInContext (script-mode parsing),
// and dynamic `import(...)` would otherwise resolve specifiers against the worker module's URL
// instead of the session cwd. We rewrite both forms so they route through the worker-injected
// `__omp_import__` helper, which resolves the specifier against the active session cwd. A real
// parser keeps imports embedded in string literals, template literals, or comments intact.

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
	attributes?: ReadonlyArray<{
		key: { type: "Identifier"; name: string } | { type: "StringLiteral"; value: string };
		value: { value: string };
	}>;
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
	leadingSemi?: boolean;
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

type BabelDirective = { start: number; end: number; value?: { value?: string } };

type ParsedProgram = {
	program: { body: ReadonlyArray<BabelProgramNode>; directives?: ReadonlyArray<BabelDirective> };
};

async function tryParseProgram(
	code: string,
	errorRecovery = true,
): Promise<{ ast: ParsedProgram; recovered: readonly BabelParser.ParseError[] } | { error: unknown }> {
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
			errorRecovery,
			plugins: ["typescript"],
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
async function firstSyntaxError(code: string): Promise<{ index: number; reasonCode: string } | undefined> {
	const result = await tryParseProgram(code, false);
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
async function earlyTemplateClose(code: string): Promise<number | undefined> {
	const first = await firstSyntaxError(code);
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
	const repaired = await firstSyntaxError(`${code.slice(0, at)}\\${code.slice(at)}`);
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
export async function diagnoseCellSyntaxError(code: string): Promise<SyntaxError | undefined> {
	const parsed = await tryParseProgram(code);
	// Babel recovers from some errors (e.g. `break;` outside a loop) and reports them on the AST.
	const error = "error" in parsed ? parsed.error : parsed.recovered[0];
	if (error === undefined) return undefined;
	return buildCellSyntaxError(code, error, await earlyTemplateClose(code));
}

// Callee substituted for dynamic `import(...)` calls. Functions handed to puppeteer
// (`tab.evaluate`, `page.evaluate`, `waitForFunction`, `$$eval`, ...) are serialized with
// `Function.prototype.toString()` and re-evaluated inside the browser page, where the
// worker-injected `__omp_import__` global does not exist. The swap therefore guards on the
// helper's presence and falls back to native dynamic import, so serialized code keeps
// working in foreign realms while in-worker code still resolves against the session cwd.
const DYNAMIC_IMPORT_CALLEE = '(typeof __omp_import__ === "function" ? __omp_import__ : (s, o) => import(s, o))';

function buildOmpImportCall(sourceLiteral: string, optionsLiteral: string | undefined): string {
	// Route every static import through the worker-injected `__omp_import__` helper so the
	// specifier resolves against the session cwd (and `with`-attribute imports keep working).
	return optionsLiteral ? `__omp_import__(${sourceLiteral}, ${optionsLiteral})` : `__omp_import__(${sourceLiteral})`;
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
			if (key === "loc" || key === "extra" || key === "range") continue;
			if (key === "leadingComments" || key === "trailingComments" || key === "innerComments") continue;
			const value = node[key];
			if (value && typeof value === "object") stack.push(value);
		}
	}
}

const IMPORT_KEYWORD = "import";

/**
 * Source range of the `import` keyword of a dynamic `import(...)`. Babel parses it as an
 * `ImportExpression` spanning the whole call, which always opens with the keyword.
 */
function dynamicImportKeywordRange(node: BabelNode): { start: number; end: number } | undefined {
	if (node.type !== "ImportExpression") return undefined;
	return { start: node.start, end: node.start + IMPORT_KEYWORD.length };
}

function buildOptionsLiteral(node: BabelImportDeclaration): string | undefined {
	const attrs = node.attributes;
	if (!attrs || attrs.length === 0) return undefined;
	const pairs = attrs.map(attr => {
		const key = attr.key.type === "Identifier" ? attr.key.name : JSON.stringify(attr.key.value);
		return `${key}: ${JSON.stringify(attr.value.value)}`;
	});
	// Native dynamic import takes options as `{ with: { ... } }`. `__omp_import__` forwards the
	// options bag verbatim, so we wrap the attribute pairs accordingly.
	return `{ with: { ${pairs.join(", ")} } }`;
}

function rewriteImportNode(node: BabelImportDeclaration): string {
	const sourceLiteral = JSON.stringify(node.source.value);
	const optionsLiteral = buildOptionsLiteral(node);
	const importCall = buildOmpImportCall(sourceLiteral, optionsLiteral);

	let defaultName: string | undefined;
	let namespaceName: string | undefined;
	const namedPairs: Array<[string, string]> = [];
	for (const spec of node.specifiers) {
		if (spec.type === "ImportDefaultSpecifier") {
			defaultName = spec.local.name;
		} else if (spec.type === "ImportNamespaceSpecifier") {
			namespaceName = spec.local.name;
		} else if (spec.type === "ImportSpecifier" && spec.imported) {
			const imported = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
			namedPairs.push([imported, spec.local.name]);
		}
	}

	if (namedPairs.length > 0) {
		const inner = namedPairs.map(([imp, loc]) => (imp === loc ? imp : `${imp}: ${loc}`)).join(", ");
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
	edits.sort((a, b) => b.start - a.start);
	let result = code;
	for (const edit of edits) {
		result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
	}
	return result;
}

const STRICT_ERROR_CODES: ReadonlySet<string> = new Set([
	"ParamDupe",
	"StrictDelete",
	"StrictEvalArguments",
	"StrictEvalArgumentsBinding",
	"StrictFunction",
	"StrictNumericEscape",
	"StrictOctalLiteral",
	"StrictWith",
]);

function hasUseStrictDirective(directives: ReadonlyArray<BabelDirective> | undefined): boolean {
	return directives?.some(directive => directive.value?.value === "use strict") === true;
}

function hasStrictSyntaxError(recovered: readonly BabelParser.ParseError[], allowAwaitIdentifier: boolean): boolean {
	for (const error of recovered) {
		if (STRICT_ERROR_CODES.has(error.reasonCode)) return true;
		if (
			error.reasonCode === "UnexpectedReservedWord" &&
			(!allowAwaitIdentifier || error.details.reservedWord !== "await")
		) {
			return true;
		}
	}
	return false;
}

/** `text` on its own line after the program's leading directives (`"use strict"`), which must stay first to take effect. */
function insertAfterDirectives(
	code: string,
	directives: ReadonlyArray<BabelDirective> | undefined,
	text: string,
): string {
	const directiveEnd = directives?.at(-1)?.end ?? 0;
	const separator = directiveEnd > 0 ? "\n" : "";
	return `${code.slice(0, directiveEnd)}${separator}${text}\n${code.slice(directiveEnd)}`;
}

export async function rewriteImports(code: string): Promise<string> {
	if (!code.includes("import")) return code;

	const ast = await parseProgram(code);
	if (!ast) {
		// Parser bailed entirely — let the VM surface the real syntax error.
		return code;
	}

	const edits: SourceEdit[] = [];

	// Top-level static `import` declarations become `await __omp_import__(...)` calls.
	for (const node of ast.program.body) {
		if (node.type !== "ImportDeclaration") continue;
		const decl = node as unknown as BabelImportDeclaration;
		edits.push({ start: decl.start, end: decl.end, text: rewriteImportNode(decl) });
	}

	// Dynamic `import(...)` expressions (anywhere) get their `import` keyword swapped for
	// `__omp_import__` so the specifier resolves against the session cwd instead of the worker
	// module's URL.
	walkNodes(ast, node => {
		const keyword = dynamicImportKeywordRange(node);
		if (keyword) edits.push({ ...keyword, text: DYNAMIC_IMPORT_CALLEE });
	});

	return applySourceEdits(code, edits);
}
export async function collectModuleSourceSpecifiers(code: string): Promise<string[]> {
	const ast = await parseProgram(code);
	if (!ast) return [];
	const sources: string[] = [];
	for (const node of ast.program.body) {
		if (
			(node.type === "ImportDeclaration" ||
				node.type === "ExportNamedDeclaration" ||
				node.type === "ExportAllDeclaration") &&
			typeof (node as BabelModuleSourceDeclaration).source?.value === "string"
		) {
			sources.push((node as BabelModuleSourceDeclaration).source!.value);
		}
	}
	return sources;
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

/** A global binding can be published only when assigning its name reaches globalThis's property. */
function canPublishGlobal(name: string): boolean {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
	if (!descriptor) return Object.isExtensible(globalThis);
	if ("value" in descriptor) return descriptor.writable === true;
	return typeof descriptor.set === "function";
}

function canGlobalizeDeclarator(declaration: { id: BabelBindingPattern }): boolean {
	const names: string[] = [];
	collectBindingNames(declaration.id, names);
	return names.every(name => canPublishGlobal(name));
}

/** Position of a `var` declaration relative to its immediate statement/loop parent. */
type NestedVarPosition = "statement" | "for-init" | "for-target";

/** `var` declaration nested in top-level control flow, with the simple catch parameters enclosing it. */
type NestedVarDeclaration = {
	node: BabelVariableDeclaration;
	position: NestedVarPosition;
	catchParams: ReadonlySet<string>;
};

function collectNestedVarDeclarations(
	value: unknown,
	targets: NestedVarDeclaration[],
	parentType = "Program",
	parentKey?: string,
	catchParams: ReadonlySet<string> = new Set(),
): void {
	if (!value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const item of value) collectNestedVarDeclarations(item, targets, parentType, parentKey, catchParams);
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
			const isForTarget =
				(parentType === "ForInStatement" || parentType === "ForOfStatement") && parentKey === "left";
			const isForInit = parentType === "ForStatement" && parentKey === "init";
			const position: NestedVarPosition = isForTarget ? "for-target" : isForInit ? "for-init" : "statement";
			targets.push({ node: node as BabelVariableDeclaration, position, catchParams });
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
		collectNestedVarDeclarations(node.body, targets, node.type, "body", bodyCatchParams);
		return;
	}
	for (const key in node) {
		if (key === "loc" || key === "extra" || key === "range") continue;
		if (key === "leadingComments" || key === "trailingComments" || key === "innerComments") continue;
		collectNestedVarDeclarations(node[key], targets, node.type, key, catchParams);
	}
}

function renderNestedVarDeclaration(
	code: string,
	{ node, position, catchParams }: NestedVarDeclaration,
	nextTempName: () => string,
): string {
	if (position === "for-target") {
		if (!(node.declarations ?? []).every(canGlobalizeDeclarator)) {
			return code.slice(node.start, node.end);
		}
		const id = node.declarations?.[0]?.id;
		return id ? code.slice(id.start, id.end) : "";
	}
	if (position === "for-init") {
		const assignments: string[] = [];
		for (const declaration of node.declarations ?? []) {
			if (!canGlobalizeDeclarator(declaration)) return code.slice(node.start, node.end);
			if (!declaration.init) continue;
			const target = code.slice(declaration.id.start, declaration.id.end);
			const value = code.slice(declaration.init.start, declaration.init.end);
			const name = declaration.id.type === "Identifier" ? declaration.id.name : undefined;
			assignments.push(
				typeof name === "string" && !catchParams.has(name) ? `(${name} = (${value}))` : `(${target} = (${value}))`,
			);
		}
		return assignments.join(", ");
	}
	const parts = renderVariableStatements(code, node, catchParams, nextTempName);
	if (parts.length === 0) return ";";
	return parts.length === 1 ? parts[0] : `{ ${parts.join("\n")} }`;
}

/**
 * Renders globalizable declarators as block-scoped `let` assignments inside blocks so each block
 * completes empty (preserving a preceding expression's completion, such as a rejecting promise,
 * and never surfacing a pending initializer promise) and no temporary leaks onto globalThis.
 * Declarators binding names that cannot be published (e.g. read-only `undefined`) stay local
 * declarations at their original position so they remain usable inside the cell.
 * Names in `catchParams` assign the enclosing catch binding instead, matching Annex B semantics.
 */
function renderVariableStatements(
	code: string,
	node: BabelVariableDeclaration,
	catchParams: ReadonlySet<string> | undefined,
	nextTempName: () => string,
): string[] {
	const parts: string[] = [];
	let assignments: string[] = [];
	const flushAssignments = () => {
		if (assignments.length === 0) return;
		const statements = assignments.map(assignment => `let ${nextTempName()} = (${assignment});`).join(" ");
		parts.push(`{ ${statements} }`);
		assignments = [];
	};
	for (const declaration of node.declarations ?? []) {
		if (!canGlobalizeDeclarator(declaration)) {
			flushAssignments();
			const end = declaration.init ? declaration.init.end : declaration.id.end;
			parts.push(`${node.kind} ${code.slice(declaration.id.start, end)};`);
			continue;
		}
		if (!declaration.init) continue;
		const target = code.slice(declaration.id.start, declaration.id.end);
		const value = code.slice(declaration.init.start, declaration.init.end);
		const name = declaration.id.type === "Identifier" ? declaration.id.name : undefined;
		assignments.push(
			typeof name === "string" && !catchParams?.has(name) ? `${name} = (${value})` : `(${target} = (${value}))`,
		);
	}
	flushAssignments();
	return parts;
}

function collectPublishTargets(body: ReadonlyArray<BabelProgramNode>): {
	targets: Array<{ node: BabelPublishableDecl }>;
	nestedVars: NestedVarDeclaration[];
} {
	const targets: Array<{ node: BabelPublishableDecl }> = [];
	for (const node of body) {
		if (node.type === "VariableDeclaration") {
			targets.push({ node: node as unknown as BabelVariableDeclaration });
		} else if (node.type === "ClassDeclaration" || node.type === "FunctionDeclaration") {
			const decl = node as unknown as BabelClassDeclaration | BabelFunctionDeclaration;
			if (decl.id) targets.push({ node: decl });
		}
	}
	const nestedVars: NestedVarDeclaration[] = [];
	for (const node of body) {
		if (
			node.type !== "VariableDeclaration" &&
			node.type !== "FunctionDeclaration" &&
			node.type !== "ClassDeclaration"
		)
			collectNestedVarDeclarations(node, nestedVars);
	}
	return { targets, nestedVars };
}

function collectPublishableBindingNames(
	targets: ReadonlyArray<{ node: BabelPublishableDecl }>,
	nestedVars: readonly NestedVarDeclaration[],
): string[] {
	const names = new Set<string>();
	for (const { node } of [...targets, ...nestedVars]) {
		if (node.type === "VariableDeclaration") {
			for (const declaration of node.declarations ?? []) {
				if (canGlobalizeDeclarator(declaration)) addBindingNames(declaration.id, names);
			}
		} else if (node.id && canPublishGlobal(node.id.name)) {
			names.add(node.id.name);
		}
	}
	return [...names];
}

function globalizeTopLevelDeclarations(
	code: string,
	ast: ParsedProgram,
	targets: ReadonlyArray<{ node: BabelPublishableDecl }>,
	nestedVars: readonly NestedVarDeclaration[],
	bindingNames: readonly string[],
): string {
	const prelude = bindingNames.map(
		name => `if (!(${JSON.stringify(name)} in this)) this[${JSON.stringify(name)}] = (void 0);`,
	);
	const used = new Set<string>();
	const nextTempName = () => uniqueInternalName(ast, "__omp_decl_value__", used);
	const functions: string[] = [];
	const edits: SourceEdit[] = [];
	for (const { node } of targets) {
		if (node.type === "VariableDeclaration") {
			const statements = renderVariableStatements(code, node, undefined, nextTempName).join("\n");
			edits.push({ start: node.start, end: node.end, text: statements });
			continue;
		}
		if (!node.id || !canPublishGlobal(node.id.name)) continue;
		const segment = code.slice(node.start, node.end);
		if (node.type === "FunctionDeclaration") {
			const idStart = node.id.start - node.start;
			const idEnd = node.id.end - node.start;
			const expression = segment.slice(0, idStart) + segment.slice(idEnd);
			functions.push(`{ let ${nextTempName()} = (${node.id.name} = (${expression})); }`);
			edits.push({ start: node.start, end: node.end, text: "" });
			continue;
		}
		edits.push({
			start: node.start,
			end: node.end,
			text: `{ let ${nextTempName()} = (${node.id.name} = (${segment})); }`,
		});
	}
	for (const nested of nestedVars) {
		edits.push({
			start: nested.node.start,
			end: nested.node.end,
			text: renderNestedVarDeclaration(code, nested, nextTempName),
		});
	}

	const result = applySourceEdits(code, edits);
	const initialization = [...prelude, ...functions].join("\n");
	return initialization ? insertAfterDirectives(result, ast.program.directives, initialization) : result;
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
		if (key === "loc" || key === "extra" || key === "range") continue;
		if (key === "leadingComments" || key === "trailingComments" || key === "innerComments") continue;
		addFunctionScopedBindings(node[key], names);
	}
}

type BindingAssignmentContext = {
	parent?: BindingAssignmentEdit;
	inStatementList?: boolean;
	statementStart?: number;
};

function collectBindingAssignmentEdits(
	value: unknown,
	tracked: ReadonlySet<string>,
	shadowed: ReadonlySet<string>,
	out: BindingAssignmentEdit[],
	context: BindingAssignmentContext = {},
): void {
	if (!value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		const itemContext: BindingAssignmentContext = {
			parent: context.parent,
			inStatementList: context.inStatementList,
			statementStart: context.inStatementList ? undefined : context.statementStart,
		};
		for (const item of value) {
			collectBindingAssignmentEdits(item, tracked, shadowed, out, itemContext);
		}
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
		collectBindingAssignmentEdits(node.body, tracked, functionShadows, out, { parent: context.parent });
		return;
	}
	if (type === "BlockStatement" || type === "StaticBlock") {
		const blockShadows = withLexicalShadows(shadowed, node.body);
		collectBindingAssignmentEdits(node.body, tracked, blockShadows, out, {
			parent: context.parent,
			inStatementList: true,
		});
		return;
	}
	if (type === "ExpressionStatement") {
		collectBindingAssignmentEdits(node.expression, tracked, shadowed, out, {
			parent: context.parent,
			statementStart: context.inStatementList && typeof node.start === "number" ? node.start : undefined,
		});
		return;
	}
	if (type === "CatchClause") {
		const catchShadows = new Set(shadowed);
		addBindingNames(node.param, catchShadows);
		collectBindingAssignmentEdits(node.body, tracked, catchShadows, out, { parent: context.parent });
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
			collectBindingAssignmentEdits(node[key], tracked, loopShadows, out, { parent: context.parent });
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
			collectBindingAssignmentEdits(node[key], tracked, loopShadows, out, { parent: context.parent });
		}
		return;
	}
	if (type === "SwitchStatement") {
		collectBindingAssignmentEdits(node.discriminant, tracked, shadowed, out, { parent: context.parent });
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
				collectBindingAssignmentEdits(switchCase.test, tracked, switchShadows, out, {
					parent: context.parent,
				});
				collectBindingAssignmentEdits(switchCase.consequent, tracked, switchShadows, out, {
					parent: context.parent,
					inStatementList: true,
				});
			}
		}
		return;
	}

	let currentParent = context.parent;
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
				leadingSemi: context.statementStart !== undefined && assignment.start === context.statementStart,
			};
			if (context.parent) context.parent.children.push(edit);
			else out.push(edit);
			currentParent = edit;
		}
	}

	for (const key in node) {
		if (key === "loc" || key === "extra" || key === "range") continue;
		if (key === "leadingComments" || key === "trailingComments" || key === "innerComments") continue;
		collectBindingAssignmentEdits(node[key], tracked, shadowed, out, {
			parent: currentParent,
			statementStart: context.statementStart,
		});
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
	const prefix = edit.leadingSemi ? ";" : "";
	return `${prefix}(${valueName} = (${expression}), ${publications}, ${valueName})`;
}

function instrumentBindingAssignments(
	code: string,
	ast: ParsedProgram,
	names: readonly string[],
): { source: string; header: string } {
	if (names.length === 0) return { source: code, header: "" };
	const edits: BindingAssignmentEdit[] = [];
	const tracked = new Set(names);
	for (const node of ast.program.body) {
		collectBindingAssignmentEdits(node, tracked, new Set(), edits, { inStatementList: true });
	}
	if (edits.length === 0) return { source: code, header: "" };

	const used = new Set<string>();
	const valueName = uniqueInternalName(ast, "__omp_assignment_value__", used);
	const globalName = uniqueInternalName(ast, "__omp_assignment_global__", used);
	const source = applySourceEdits(
		code,
		edits.map(assignment => ({
			start: assignment.start,
			end: assignment.end,
			text: renderBindingAssignmentEdit(code, assignment, valueName, globalName),
		})),
	);
	return { source, header: `let ${valueName}, ${globalName} = this;` };
}

/**
 * Demote top-level `const`/`let`/`class` declarations to `var` so they persist on the
 * worker's globalThis across indirect `eval` calls. Indirect eval gives each call its own
 * lexical environment, so `const x = 1` in one cell would be invisible to the next.
 * `var` and function declarations are stored on the global object and survive across cells.
 *
 *   const x = 1;             -> var x = 1;
 *   let { a, b } = obj;      -> var { a, b } = obj;
 *   class Foo extends Bar {} -> var Foo = class Foo extends Bar {};
 *
 * When the source must run inside the async wrapper (top-level `await`) or begins with a
 * `"use strict"` directive, `var` and function declarations stay scoped to the cell instead
 * of landing on the worker global object. In those modes declarations become assignments to
 * the worker global object (`this` is globalThis in both modes), while function declarations
 * are installed right after leading directives to preserve hoisting and strict mode. Bare
 * references — including references captured by persisted functions — then resolve the same
 * retained global binding that later cells update. Names that cannot be written on globalThis
 * (such as read-only `undefined`) keep their original local declarations instead.
 *
 * `var` inside top-level control flow belongs to the cell's function scope and is
 * published too; function-local variables and block-scoped `let`/`const` stay local.
 */
async function demoteTopLevelLexicals(code: string, options: { publishGlobals?: boolean } = {}): Promise<string> {
	const asyncPublishGlobals = options.publishGlobals === true;
	const fastPath =
		asyncPublishGlobals || /["']use strict["']/.test(code)
			? /\b(?:const|let|class|var|function)\b/
			: /\b(?:const|let|class)\b/;
	if (!fastPath.test(code)) return code;

	const parsed = await tryParseProgram(code);
	if (!("ast" in parsed)) {
		return code;
	}
	const { ast, recovered } = parsed;
	const isStrict = hasUseStrictDirective(ast.program.directives);
	if (isStrict && hasStrictSyntaxError(recovered, !asyncPublishGlobals)) {
		return code;
	}

	const publishGlobals = asyncPublishGlobals || isStrict;
	if (publishGlobals) {
		const initial = collectPublishTargets(ast.program.body);
		if (initial.targets.length === 0 && initial.nestedVars.length === 0) return code;
		const bindingNames = collectPublishableBindingNames(initial.targets, initial.nestedVars);
		// Instrument user assignments before globalizing so generated publication assignments
		// never run through instrumentation and write a global twice (e.g. through setters).
		const instrumented = instrumentBindingAssignments(code, ast, bindingNames);
		const instrumentedAst = await parseProgram(instrumented.source);
		if (!instrumentedAst) return code;
		const publishTargets = collectPublishTargets(instrumentedAst.program.body);
		const globalized = globalizeTopLevelDeclarations(
			instrumented.source,
			instrumentedAst,
			publishTargets.targets,
			publishTargets.nestedVars,
			bindingNames,
		);
		return instrumented.header
			? insertAfterDirectives(globalized, instrumentedAst.program.directives, instrumented.header)
			: globalized;
	}

	const targets: Array<{ node: BabelPublishableDecl }> = [];
	for (const node of ast.program.body) {
		if (node.type === "VariableDeclaration") {
			const decl = node as unknown as BabelVariableDeclaration;
			if (decl.kind === "const" || decl.kind === "let") targets.push({ node: decl });
		} else if (node.type === "ClassDeclaration") {
			const decl = node as unknown as BabelClassDeclaration;
			if (decl.id) targets.push({ node: decl });
		}
	}
	if (targets.length === 0) return code;

	targets.sort((a, b) => b.node.start - a.node.start);
	let result = code;
	for (const { node } of targets) {
		const segment = result.slice(node.start, node.end);
		let replacement: string;
		if (node.type === "VariableDeclaration") {
			replacement = `var${segment.slice(node.kind.length)}`;
		} else {
			const id = node.id;
			if (!id) continue;
			const idEndInSegment = id.end - node.start;
			const tail = segment.slice(idEndInSegment);
			const hasTrailingSemi = segment.endsWith(";");
			replacement = `var ${id.name} = class ${id.name}${tail}${hasTrailingSemi ? "" : ";"}`;
		}
		result = result.slice(0, node.start) + replacement + result.slice(node.end);
	}
	return result;
}

async function returnFinalExpression(
	code: string,
): Promise<{ source: string; returned: boolean | null; suppressed?: boolean }> {
	const ast = await parseProgram(code);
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
		if (!ret.argument) return { source: code, returned: false };
		const prefix = code.slice(0, ret.start);
		const suffix = code.slice(ret.end);
		const expr = code.slice(ret.argument.start, ret.argument.end);
		return { source: `${prefix}__omp_set_final_expr__((${expr}));${suffix}`, returned: true };
	}
	return { source: code, returned: false };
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
		if (key === "loc" || key === "extra" || key === "range") continue;
		if (key === "leadingComments" || key === "trailingComments" || key === "innerComments") continue;
		if (containsAsyncWrapperSyntax(node[key])) return true;
	}
	return false;
}

async function requiresAsyncWrapper(code: string): Promise<boolean> {
	const ast = await parseProgram(code);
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

function stripTypeScript(code: string, options: { force?: boolean; loader?: TypeScriptStripLoader } = {}): string {
	if (!options.force && !LOOKS_LIKE_TS.test(code)) return code;
	try {
		const transpiler = options.loader === "tsx" ? TSX_TRANSPILER : TS_TRANSPILER;
		return transpiler.transformSync(code);
	} catch {
		// Transpiler failed (e.g. unrecoverable syntax). Hand the original source back so the
		// downstream rewriter / VM surfaces the real error to the user.
		return code;
	}
}
export function stripTypeScriptSyntax(
	code: string,
	options: { force?: boolean; loader?: TypeScriptStripLoader } = {},
): string {
	return stripTypeScript(code, options);
}

// Heuristic: obvious TS-only tokens, including type-only module syntax. Plain JS using `as`
// only inside strings won't match because we require a leading word boundary plus a
// colon/keyword neighbor.
const LOOKS_LIKE_TS =
	/(?:\bimport\s+type\b|\bexport\s+type\b|\b(?:import|export)\s*\{[^}\n]*\btype\s+\w|\binterface\s+\w|\btype\s+\w+\s*=|\b(?:as|satisfies)\s+(?:[A-Z]|\bconst\b)|:\s*(?:string|number|boolean|any|unknown|void|never|object|[A-Z]\w*)\b|<\s*[A-Z]\w*\s*[,>])/;

export async function wrapCode(code: string): Promise<{
	source: string;
	asyncWrapped: boolean;
	finalExpressionReturned: boolean | null;
	finalExpressionSuppressed?: boolean;
}> {
	const finalExpression = await returnFinalExpression(code);
	const stripped = stripTypeScript(finalExpression.source);
	const importsRewritten = await rewriteImports(stripped);
	const needsAsyncWrapper = await requiresAsyncWrapper(importsRewritten);
	const rewritten = {
		source: await demoteTopLevelLexicals(importsRewritten, { publishGlobals: needsAsyncWrapper }),
		returned: finalExpression.returned,
	};
	if (!needsAsyncWrapper) {
		return {
			source: rewritten.source,
			asyncWrapped: false,
			finalExpressionReturned: rewritten.returned,
			finalExpressionSuppressed: finalExpression.suppressed,
		};
	}
	return {
		source: `(async () => {\n${rewritten.source}\n})()`,
		asyncWrapped: true,
		finalExpressionReturned: rewritten.returned,
		finalExpressionSuppressed: finalExpression.suppressed,
	};
}
