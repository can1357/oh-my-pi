// oxlint-disable-next-line typescript/triple-slash-reference -- legacy virtual module declarations.
/// <reference path="./legacy-pi-virtual-modules.d.ts" />

import { Database } from "bun:sqlite";
import type { OnLoadCallback } from "bun";
import * as fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import * as path from "node:path";
import * as url from "node:url";
import type { ParseResult, ParserPlugin } from "@babel/parser";
import type * as BabelParser from "@babel/parser";
import {
	getDbBusyTimeoutMs,
	getLegacyPiExtensionCacheDbPath,
	isCompiledBinary,
	isRecord,
	logger,
	relativePathWithinNormalizedRoot,
	stripWindowsExtendedLengthPathPrefix,
} from "@oh-my-pi/pi-utils";
import { registerPluginCacheInvalidator } from "../../discovery/helpers";
import { assertBunCanImport } from "../module-path";

const USE_BUNDLED_PI_MODULES = isCompiledBinary() || Boolean(process.env.PI_BUNDLED);

// === Bundled host modules (issue #3423) ===
//
// Bun 1.3.14 stopped exposing `--compile` extras through any filesystem-style
// API: `fs.existsSync`, `Bun.file().exists()`, `Bun.resolveSync`, and even
// `import("/$bunfs/...")` / `import("file:///$bunfs/...")` all fail for the
// embedded entries. Bun.plugin `onResolve` also no longer fires for transitive
// imports inside runtime-loaded extensions.
//
// Compiled binaries and npm bundles retain lazy loaders for host packages and
// serve requested surfaces through `omp-legacy-pi-bundled:<key>` synthetic modules.
// `scripts/legacy-pi-virtual-module.ts` derives literal dynamic-import edges
// from current package exports inside a Bun build plugin: no generated source
// or duplicate key list exists on disk. Deferring each host module evaluation
// avoids cycles with an extension-loading command that is itself in the
// retained package graph.
const BUNDLED_VIRTUAL_SCHEME = "omp-legacy-pi-bundled:";
const BUNDLED_VIRTUAL_NAMESPACE = "omp-legacy-pi-bundled";
const TYPEBOX_BUNDLED_MODULE_KEY = "typebox";

type BundledModule = Readonly<Record<string, unknown>>;
type BundledModuleLoaders = Readonly<Record<string, () => Promise<BundledModule>>>;

interface LegacyPiResolveResult {
	path: string;
	namespace?: string;
}

interface BundledVirtualResolveResult {
	path: string;
	namespace: typeof BUNDLED_VIRTUAL_NAMESPACE;
}

interface ExtensionSpecifierReference {
	readonly kind: "import" | "require";
	readonly specifier: string;
	readonly start: number;
	readonly end: number;
}

/** Specifier of a `@jsxImportSource` pragma comment; offsets span the specifier text alone. */
interface JsxImportSourcePragma {
	readonly specifier: string;
	readonly start: number;
	readonly end: number;
}

/** Replacement text for a source range. */
interface SourceEdit {
	readonly start: number;
	readonly end: number;
	readonly text: string;
}

function parseExtensionSource(source: string, importerPath: string): ParseResult {
	// Installing specifier hooks needs no parser; only a real source rewrite does.
	const { parse: parseBabel }: typeof BabelParser = require("@babel/parser");
	const extension = path.extname(importerPath).toLowerCase();
	const plugins: ParserPlugin[] = ["decorators-legacy"];
	if (extension === ".ts" || extension === ".mts" || extension === ".cts" || extension === ".tsx") {
		plugins.push("typescript");
	}
	if (extension === ".jsx" || extension === ".tsx") {
		plugins.push("jsx");
	}

	try {
		return parseBabel(source, {
			sourceType: "unambiguous",
			allowAwaitOutsideFunction: true,
			allowReturnOutsideFunction: true,
			allowImportExportEverywhere: true,
			allowNewTargetOutsideFunction: true,
			allowSuperOutsideMethod: true,
			allowUndeclaredExports: true,
			errorRecovery: true,
			plugins,
		});
	} catch (error) {
		throw new Error(
			`Failed to parse extension source for dependency rewriting: ${importerPath}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

const REQUIRE_BINDING = 1 << 0;
const EXPORTS_BINDING = 1 << 1;
const MODULE_BINDING = 1 << 2;

interface StructuralAstNode {
	readonly type: string;
	readonly [key: string]: unknown;
}

interface BindingScope {
	readonly parent: BindingScope | null;
	readonly ownsVarBindings: boolean;
	bindings: number;
}

interface ScopedAstNode {
	readonly node: StructuralAstNode;
	readonly scope: BindingScope;
	readonly order: number;
}

interface ScopeWalkItem {
	readonly node: StructuralAstNode;
	readonly scope: BindingScope | null;
	readonly parent: StructuralAstNode | null;
	readonly parentKey: string | null;
}

function asAstNode(value: unknown): StructuralAstNode | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const candidate = value as { readonly type?: unknown };
	return typeof candidate.type === "string" ? (candidate as StructuralAstNode) : null;
}

function nodeArray(node: StructuralAstNode, key: string): readonly unknown[] | null {
	const value = node[key];
	return Array.isArray(value) ? value : null;
}

function nodeArgument(node: StructuralAstNode | null, index: number): StructuralAstNode | null {
	if (!node) return null;
	const values = nodeArray(node, "arguments");
	return values ? asAstNode(values[index]) : null;
}

function isIdentifier(node: StructuralAstNode | null, name: string): boolean {
	return node?.type === "Identifier" && node.name === name;
}

function trackedBinding(name: unknown): number {
	switch (name) {
		case "require":
			return REQUIRE_BINDING;
		case "exports":
			return EXPORTS_BINDING;
		case "module":
			return MODULE_BINDING;
		default:
			return 0;
	}
}

function addPatternBindings(scope: BindingScope, pattern: unknown): void {
	const stack: unknown[] = [pattern];
	while (stack.length > 0) {
		const node = asAstNode(stack.pop());
		if (!node) continue;
		switch (node.type) {
			case "Identifier":
				scope.bindings |= trackedBinding(node.name);
				break;
			case "AssignmentPattern":
				stack.push(node.left);
				break;
			case "RestElement":
				stack.push(node.argument);
				break;
			case "ArrayPattern": {
				const elements = nodeArray(node, "elements");
				if (elements) stack.push(...elements);
				break;
			}
			case "ObjectPattern": {
				const properties = nodeArray(node, "properties");
				if (!properties) break;
				for (const value of properties) {
					const property = asAstNode(value);
					if (!property) continue;
					stack.push(property.type === "RestElement" ? property.argument : property.value);
				}
				break;
			}
			case "TSParameterProperty":
				stack.push(node.parameter);
				break;
		}
	}
}

function isFunctionScopeNode(node: StructuralAstNode): boolean {
	switch (node.type) {
		case "FunctionDeclaration":
		case "FunctionExpression":
		case "ArrowFunctionExpression":
		case "ObjectMethod":
		case "ClassMethod":
		case "ClassPrivateMethod":
		case "TSDeclareFunction":
		case "TSDeclareMethod":
		case "DeclareFunction":
			return true;
		default:
			return false;
	}
}

function isFunctionDeclarationNode(node: StructuralAstNode): boolean {
	return node.type === "FunctionDeclaration" || node.type === "TSDeclareFunction" || node.type === "DeclareFunction";
}

function isClassScopeNode(node: StructuralAstNode): boolean {
	return node.type === "ClassDeclaration" || node.type === "ClassExpression";
}

function scopeKind(node: StructuralAstNode, parent: StructuralAstNode | null, parentKey: string | null): 0 | 1 | 2 {
	if (
		node.type === "Program" ||
		isFunctionScopeNode(node) ||
		node.type === "StaticBlock" ||
		node.type === "TSModuleBlock"
	) {
		return 2;
	}
	if (
		isClassScopeNode(node) ||
		node.type === "CatchClause" ||
		node.type === "ForStatement" ||
		node.type === "ForInStatement" ||
		node.type === "ForOfStatement" ||
		node.type === "SwitchStatement"
	) {
		return 1;
	}
	if (node.type === "BlockStatement" && !(parent && isFunctionScopeNode(parent) && parentKey === "body")) {
		return 1;
	}
	return 0;
}

function nearestVarScope(scope: BindingScope): BindingScope {
	let current = scope;
	while (!current.ownsVarBindings && current.parent) current = current.parent;
	return current;
}

function registerOuterDeclaration(node: StructuralAstNode, scope: BindingScope | null): void {
	if (!scope) return;
	if (
		(isFunctionDeclarationNode(node) && node.type !== "TSDeclareFunction" && node.type !== "DeclareFunction") ||
		(node.type === "ClassDeclaration" && node.declare !== true)
	) {
		addPatternBindings(scope, node.id);
	}
}

function registerScopeBindings(node: StructuralAstNode, scope: BindingScope): void {
	if (isFunctionScopeNode(node)) {
		addPatternBindings(scope, node.id);
		const parameters = nodeArray(node, "params");
		if (parameters) {
			for (const parameter of parameters) addPatternBindings(scope, parameter);
		}
	}
	if (isClassScopeNode(node)) addPatternBindings(scope, node.id);
	if (node.type === "CatchClause") addPatternBindings(scope, node.param);

	if (node.type === "ImportDeclaration") {
		const specifiers = nodeArray(node, "specifiers");
		if (specifiers) {
			for (const value of specifiers) {
				const specifier = asAstNode(value);
				if (specifier) addPatternBindings(scope, specifier.local);
			}
		}
	} else if (node.type === "TSImportEqualsDeclaration") {
		addPatternBindings(scope, node.id);
	} else if (node.type === "VariableDeclaration") {
		const target = node.kind === "var" ? nearestVarScope(scope) : scope;
		const declarations = nodeArray(node, "declarations");
		if (declarations) {
			for (const value of declarations) {
				const declaration = asAstNode(value);
				if (declaration) addPatternBindings(target, declaration.id);
			}
		}
	}
}

function isAstMetadataKey(key: string): boolean {
	switch (key) {
		case "loc":
		case "extra":
		case "range":
		case "comments":
		case "tokens":
		case "errors":
		case "leadingComments":
		case "trailingComments":
		case "innerComments":
		case "parent":
		case "parentPath":
		case "scope":
		case "hub":
			return true;
		default:
			return false;
	}
}

function scopeForChild(
	node: StructuralAstNode,
	key: string,
	outerScope: BindingScope | null,
	nodeScope: BindingScope,
): BindingScope {
	if (node.type === "SwitchStatement" && key === "discriminant") {
		return outerScope ?? nodeScope;
	}
	if (isFunctionScopeNode(node) && (key === "key" || key === "decorators")) {
		return outerScope ?? nodeScope;
	}
	if (isClassScopeNode(node) && key === "decorators") {
		return outerScope ?? nodeScope;
	}
	return nodeScope;
}

/**
 * Builds only the lexical information needed by legacy extension rewriting.
 * Scope frames are fully populated before selected nodes are returned, so
 * hoisted and TDZ bindings behave independently of textual declaration order.
 */
function collectScopedAstNodes(root: unknown, select: (node: StructuralAstNode) => boolean): ScopedAstNode[] {
	const rootNode = asAstNode(root);
	if (!rootNode) return [];

	const selected: ScopedAstNode[] = [];
	const stack: ScopeWalkItem[] = [{ node: rootNode, scope: null, parent: null, parentKey: null }];
	const seen = new WeakSet<object>();
	let order = 0;
	while (stack.length > 0) {
		const item = stack.pop();
		if (!item || seen.has(item.node)) continue;
		seen.add(item.node);

		registerOuterDeclaration(item.node, item.scope);
		const kind = scopeKind(item.node, item.parent, item.parentKey);
		const activeScope: BindingScope | null =
			kind === 0
				? item.scope
				: {
						parent: item.scope,
						ownsVarBindings: kind === 2,
						bindings: 0,
					};
		if (activeScope) {
			registerScopeBindings(item.node, activeScope);
			if (select(item.node)) selected.push({ node: item.node, scope: activeScope, order });
		}
		order++;

		for (const key in item.node) {
			if (isAstMetadataKey(key)) continue;
			const childScope = activeScope ? scopeForChild(item.node, key, item.scope, activeScope) : null;
			const value = item.node[key];
			if (Array.isArray(value)) {
				for (const element of value) {
					const child = asAstNode(element);
					if (child) stack.push({ node: child, scope: childScope, parent: item.node, parentKey: key });
				}
			} else {
				const child = asAstNode(value);
				if (child) stack.push({ node: child, scope: childScope, parent: item.node, parentKey: key });
			}
		}
	}

	selected.sort((left, right) => {
		const leftStart = typeof left.node.start === "number" ? left.node.start : Number.MAX_SAFE_INTEGER;
		const rightStart = typeof right.node.start === "number" ? right.node.start : Number.MAX_SAFE_INTEGER;
		return leftStart - rightStart || left.order - right.order;
	});
	return selected;
}

function scopeHasBinding(scope: BindingScope, binding: number): boolean {
	let current: BindingScope | null = scope;
	while (current) {
		if ((current.bindings & binding) !== 0) return true;
		current = current.parent;
	}
	return false;
}

function isSpecifierReferenceNode(node: StructuralAstNode): boolean {
	switch (node.type) {
		case "ImportDeclaration":
		case "ExportNamedDeclaration":
		case "ExportAllDeclaration":
		case "ImportExpression":
		case "TSImportEqualsDeclaration":
		case "CallExpression":
			return true;
		default:
			return false;
	}
}

function isUncomputedMember(node: StructuralAstNode | null, objectName: string, propertyName: string): boolean {
	if (node?.type !== "MemberExpression" || node.computed === true) return false;
	return isIdentifier(asAstNode(node.object), objectName) && isIdentifier(asAstNode(node.property), propertyName);
}

function isUnshadowedExportsTarget(node: StructuralAstNode | null, scope: BindingScope): boolean {
	return (
		(isIdentifier(node, "exports") && !scopeHasBinding(scope, EXPORTS_BINDING)) ||
		(isUncomputedMember(node, "module", "exports") && !scopeHasBinding(scope, MODULE_BINDING))
	);
}

function isGlobalRequireCall(node: StructuralAstNode | null, scope: BindingScope): boolean {
	return (
		node?.type === "CallExpression" &&
		isIdentifier(asAstNode(node.callee), "require") &&
		!scopeHasBinding(scope, REQUIRE_BINDING)
	);
}

/**
 * Whether `node` is a `createRequire(...)` factory call imported from
 * `node:module` (or its `module` alias).
 */
function isCreateRequireInvocation(
	node: StructuralAstNode | null,
	createRequireBindings: ReadonlySet<string>,
	moduleNamespaceBindings: ReadonlySet<string>,
): boolean {
	if (node?.type !== "CallExpression") return false;
	const callee = asAstNode(node.callee);
	if (callee?.type === "Identifier" && typeof callee.name === "string") {
		return createRequireBindings.has(callee.name);
	}
	if (callee?.type !== "MemberExpression" || staticMemberPropertyName(callee) !== "createRequire") return false;
	const object = asAstNode(callee.object);
	return object?.type === "Identifier" && typeof object.name === "string" && moduleNamespaceBindings.has(object.name);
}

function staticMemberPropertyName(node: StructuralAstNode): string | null {
	const property = asAstNode(node.property);
	if (node.computed !== true && property?.type === "Identifier" && typeof property.name === "string") {
		return property.name;
	}
	if (node.computed === true && property?.type === "StringLiteral" && typeof property.value === "string") {
		return property.value;
	}
	return null;
}

function collectExtensionSpecifierReferences(nodes: readonly ScopedAstNode[]): ExtensionSpecifierReference[] {
	const references: ExtensionSpecifierReference[] = [];
	const record = (kind: ExtensionSpecifierReference["kind"], literal: unknown): void => {
		const node = asAstNode(literal);
		if (
			node?.type === "StringLiteral" &&
			typeof node.value === "string" &&
			typeof node.start === "number" &&
			typeof node.end === "number"
		) {
			references.push({ kind, specifier: node.value, start: node.start, end: node.end });
		}
	};
	const createRequireBindings = new Set<string>();
	const moduleNamespaceBindings = new Set<string>();
	for (const { node } of nodes) {
		if (node.type !== "ImportDeclaration") continue;
		const source = asAstNode(node.source);
		if (source?.type !== "StringLiteral" || (source.value !== "node:module" && source.value !== "module")) continue;
		for (const value of Array.isArray(node.specifiers) ? node.specifiers : []) {
			const specifier = asAstNode(value);
			const local = asAstNode(specifier?.local);
			if (local?.type !== "Identifier" || typeof local.name !== "string") continue;
			if (specifier?.type === "ImportNamespaceSpecifier") {
				moduleNamespaceBindings.add(local.name);
			} else if (specifier?.type === "ImportSpecifier") {
				const imported = asAstNode(specifier.imported);
				if (
					(imported?.type === "Identifier" && imported.name === "createRequire") ||
					(imported?.type === "StringLiteral" && imported.value === "createRequire")
				) {
					createRequireBindings.add(local.name);
				}
			}
		}
	}
	for (const { node, scope } of nodes) {
		if (
			node.type === "ImportDeclaration" ||
			node.type === "ExportNamedDeclaration" ||
			node.type === "ExportAllDeclaration"
		) {
			record("import", node.source);
		} else if (node.type === "ImportExpression") {
			record("import", node.source);
		} else if (node.type === "TSImportEqualsDeclaration") {
			const moduleReference = asAstNode(node.moduleReference);
			if (moduleReference?.type === "TSExternalModuleReference") {
				record("require", moduleReference.expression);
			}
		} else if (node.type === "CallExpression") {
			const callee = asAstNode(node.callee);
			if (isIdentifier(callee, "require") && !scopeHasBinding(scope, REQUIRE_BINDING)) {
				record("require", nodeArgument(node, 0));
			} else if (isCreateRequireInvocation(callee, createRequireBindings, moduleNamespaceBindings)) {
				// `createRequire(base)(spec)` — pin the invoked bare dependency so it
				// loads without a runtime `node_modules` lookup. Relative specifiers
				// resolve against `base`, which is not rewritten, so restrict to bare.
				const argument = nodeArgument(node, 0);
				if (
					argument?.type === "StringLiteral" &&
					typeof argument.value === "string" &&
					isBareExtensionDependencySpecifier(argument.value)
				) {
					record("require", argument);
				}
			}
		}
	}
	return references;
}

// A negative test only, not a JS parser: every dependency syntax we rewrite
// contains one of these strings (or a Unicode escape in a require identifier).
// False positives, including occurrences in comments, take the normal AST path.
const POSSIBLE_EXTENSION_REFERENCE = /import|from|require|@jsxImportSource|\\u/;

const JSX_IMPORT_SOURCE_PRAGMA = /@jsxImportSource\s+(\S+)/g;

/**
 * Collect the `@jsxImportSource` pragmas Bun reads when transpiling JSX. Bun honors them in any
 * comment, so every match is recorded; the runtime import it injects from them never passes
 * through the specifier rewrite in {@link rewriteLegacyExtensionSource}.
 */
function collectJsxImportSourcePragmas(ast: ParseResult): JsxImportSourcePragma[] {
	const pragmas: JsxImportSourcePragma[] = [];
	for (const comment of ast.comments ?? []) {
		if (typeof comment.start !== "number") continue;
		// Both `//` and `/*` open the comment two characters before its value.
		const valueStart = comment.start + 2;
		for (const match of comment.value.matchAll(JSX_IMPORT_SOURCE_PRAGMA)) {
			const specifier = match[1];
			const start = valueStart + match.index + match[0].length - specifier.length;
			pragmas.push({ specifier, start, end: start + specifier.length });
		}
	}
	return pragmas;
}

const EXTENSION_PARSE_CACHE_SCHEMA_VERSION = 4;
const CREATE_EXTENSION_PARSE_CACHE_TABLE =
	"CREATE TABLE IF NOT EXISTS extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, jsx_import_sources TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL)";
const EXTENSION_PARSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const EXTENSION_PARSE_CACHE_MAX_ENTRIES = 10_000;

interface ExtensionSourceAnalysis {
	readonly sourceType: "script" | "module";
	readonly references: readonly ExtensionSpecifierReference[];
	readonly jsxImportSources: readonly JsxImportSourcePragma[];
	/** Script source with an unshadowed `require(...)`, `exports`, or `module.exports` use. Always false for modules. */
	readonly hasCommonJsSyntax: boolean;
}

interface ExtensionParseCacheRow {
	source_type: "script" | "module";
	references: string;
	jsx_import_sources: string;
	commonjs_syntax: number;
}

let extensionParseCacheDb: Database | null | undefined;
const extensionSourceAnalysisCache = new Map<string, ExtensionSourceAnalysis>();

function extensionParseCacheKey(source: string, importerPath: string): string {
	return `${EXTENSION_PARSE_CACHE_SCHEMA_VERSION}:${path.extname(importerPath).toLowerCase()}:${Bun.hash(source).toString(16)}`;
}

/**
 * Close the process-wide parse cache so the next load reopens it under the then-current home. Tests
 * that point the home at a temp dir need this on Windows, where an open database blocks removing it.
 */
export function closeExtensionParseCacheForTests(): void {
	extensionParseCacheDb?.close();
	extensionParseCacheDb = undefined;
}

function getExtensionParseCacheDb(): Database | null {
	if (extensionParseCacheDb !== undefined) return extensionParseCacheDb;
	try {
		const cachePath = getLegacyPiExtensionCacheDbPath();
		try {
			if (fs.statSync(cachePath).size > EXTENSION_PARSE_CACHE_MAX_BYTES) {
				// Remove the full WAL set, not just the main db. A leftover
				// `-wal`/`-shm` pair still owned by a concurrent omp process is
				// adopted by this fresh connection; when that `-wal` has
				// uncheckpointed frames (the normal case while another omp is
				// writing its own cache entries), `journal_mode=WAL` fails with
				// SQLITE_IOERR — disabling the parse cache for the whole process
				// and forcing a reparse of every extension on startup. See #9549.
				for (const suffix of ["", "-wal", "-shm"]) {
					fs.rmSync(`${cachePath}${suffix}`, { force: true });
				}
			}
		} catch {
			// A missing or unreadable cache is a cold cache.
		}
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		const db = new Database(cachePath, { create: true });
		// Install the busy handler BEFORE any lock-taking statement (incl.
		// `PRAGMA journal_mode=WAL`, which takes an exclusive lock during WAL
		// recovery). See #2421. WAL + synchronous=NORMAL avoids the per-entry
		// journal create/delete + fsync churn that serialized this cache behind
		// concurrent omp startups and blocked the event loop for ~20s (#9549).
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
		db.run("PRAGMA journal_mode=WAL");
		db.run("PRAGMA synchronous=NORMAL");
		const schemaVersion = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
		if (schemaVersion === EXTENSION_PARSE_CACHE_SCHEMA_VERSION) {
			db.run(CREATE_EXTENSION_PARSE_CACHE_TABLE);
		} else {
			db.transaction(() => {
				db.run("DROP TABLE IF EXISTS extension_parse_cache");
				db.run(CREATE_EXTENSION_PARSE_CACHE_TABLE);
				db.run(`PRAGMA user_version = ${EXTENSION_PARSE_CACHE_SCHEMA_VERSION}`);
			})();
		}
		extensionParseCacheDb = db;
		return db;
	} catch (error) {
		logger.debug("legacy Pi extension parse cache unavailable", {
			error: error instanceof Error ? error.message : String(error),
		});
		extensionParseCacheDb = null;
		return null;
	}
}

/**
 * Test seam: whether the extension parse cache opened successfully. Exercises
 * the real eviction + open path, including full WAL-set cleanup on oversized
 * caches (#9549).
 */
export function __isExtensionParseCacheAvailableForTests(): boolean {
	return getExtensionParseCacheDb() !== null;
}

/**
 * Test seam: close the process-wide extension parse cache connection so the
 * next analysis reopens it at the then-current cache path. Tests that
 * relocate the home/cache root must call this before deleting that root:
 * Windows refuses to remove a directory holding an open SQLite db/WAL set.
 */
export function __closeExtensionParseCacheForTests(): void {
	extensionParseCacheDb?.close();
	extensionParseCacheDb = undefined;
}

function parseCachedAnalysis(row: ExtensionParseCacheRow): ExtensionSourceAnalysis | null {
	try {
		if (row.source_type !== "script" && row.source_type !== "module") return null;
		const references = JSON.parse(row.references) as unknown;
		const jsxImportSources = JSON.parse(row.jsx_import_sources) as unknown;
		if (
			!Array.isArray(references) ||
			!references.every(
				reference => isSourceSpan(reference) && (reference.kind === "import" || reference.kind === "require"),
			) ||
			!Array.isArray(jsxImportSources) ||
			!jsxImportSources.every(isSourceSpan)
		) {
			return null;
		}
		return {
			sourceType: row.source_type,
			references: references as ExtensionSpecifierReference[],
			jsxImportSources: jsxImportSources as JsxImportSourcePragma[],
			hasCommonJsSyntax: row.commonjs_syntax === 1,
		};
	} catch {
		return null;
	}
}

function isSourceSpan(value: unknown): value is JsxImportSourcePragma & Record<string, unknown> {
	return (
		isRecord(value) &&
		typeof value.specifier === "string" &&
		typeof value.start === "number" &&
		typeof value.end === "number"
	);
}

function writeExtensionSourceAnalysis(cacheKey: string, analysis: ExtensionSourceAnalysis): void {
	void Promise.resolve()
		.then(() => {
			const db = getExtensionParseCacheDb();
			if (!db) return;
			db.run(
				"INSERT OR REPLACE INTO extension_parse_cache (cache_key, source_type, [references], jsx_import_sources, commonjs_syntax) VALUES (?, ?, ?, ?, ?)",
				[
					cacheKey,
					analysis.sourceType,
					JSON.stringify(analysis.references),
					JSON.stringify(analysis.jsxImportSources),
					analysis.hasCommonJsSyntax ? 1 : 0,
				],
			);
			const count =
				db.query<{ count: number }, []>("SELECT count(*) AS count FROM extension_parse_cache").get()?.count ?? 0;
			if (count > EXTENSION_PARSE_CACHE_MAX_ENTRIES) {
				db.run("DELETE FROM extension_parse_cache");
			}
		})
		.catch(error => {
			logger.debug("legacy Pi extension parse cache write failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
}

function getExtensionSourceAnalysis(source: string, importerPath: string): ExtensionSourceAnalysis {
	const cacheKey = extensionParseCacheKey(source, importerPath);
	const memoryCached = extensionSourceAnalysisCache.get(cacheKey);
	if (memoryCached) return memoryCached;

	const db = getExtensionParseCacheDb();
	try {
		const row = db
			?.query<ExtensionParseCacheRow, [string]>(
				"SELECT source_type, [references], jsx_import_sources, commonjs_syntax FROM extension_parse_cache WHERE cache_key = ?",
			)
			.get(cacheKey);
		if (row) {
			const cached = parseCachedAnalysis(row);
			if (cached) {
				extensionSourceAnalysisCache.set(cacheKey, cached);
				return cached;
			}
		}
	} catch (error) {
		logger.debug("legacy Pi extension parse cache read failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	}

	const ast = parseExtensionSource(source, importerPath);
	const sourceType = ast.program.sourceType;
	const nodes = collectScopedAstNodes(
		ast,
		node => isSpecifierReferenceNode(node) || (sourceType === "script" && node.type === "MemberExpression"),
	);
	const analysis: ExtensionSourceAnalysis = {
		sourceType,
		references: collectExtensionSpecifierReferences(nodes),
		jsxImportSources: collectJsxImportSourcePragmas(ast),
		hasCommonJsSyntax:
			sourceType === "script" &&
			nodes.some(({ node, scope }) => {
				if (isGlobalRequireCall(node, scope)) return true;
				if (node.type !== "MemberExpression") return false;
				return isUnshadowedExportsTarget(node, scope) || isUnshadowedExportsTarget(asAstNode(node.object), scope);
			}),
	};
	extensionSourceAnalysisCache.set(cacheKey, analysis);
	writeExtensionSourceAnalysis(cacheKey, analysis);
	return analysis;
}

function toSpecifierEdit(reference: ExtensionSpecifierReference & { readonly replacement: string }): SourceEdit {
	return { start: reference.start, end: reference.end, text: JSON.stringify(reference.replacement) };
}

function applySourceEdits(source: string, edits: readonly SourceEdit[]): string {
	let rewritten = source;
	for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
		rewritten = `${rewritten.slice(0, edit.start)}${edit.text}${rewritten.slice(edit.end)}`;
	}
	return rewritten;
}

const loadedBundledModules: Record<string, BundledModule> = {};
let bundledModuleLoadersPromise: Promise<BundledModuleLoaders> | null = null;

/** Load the build-supplied registry without evaluating unrelated host modules. */
function ensureBundledModuleLoadersLoaded(): Promise<BundledModuleLoaders> {
	if (!USE_BUNDLED_PI_MODULES) {
		return Promise.reject(new Error("omp:legacy-pi-shim: bundled modules are only available in bundled mode"));
	}
	if (!bundledModuleLoadersPromise) {
		// This virtual module exists only in compiled/npm builds; source mode cannot import it statically.
		bundledModuleLoadersPromise = import("omp-legacy-pi-modules").then(module => module.BUNDLED_PI_MODULE_LOADERS);
	}
	return bundledModuleLoadersPromise;
}

async function loadBundledModule(moduleKey: string): Promise<BundledModule> {
	const existing = loadedBundledModules[moduleKey];
	if (existing) return existing;
	const loaders = await ensureBundledModuleLoadersLoaded();
	const loader = loaders[moduleKey];
	if (!loader) {
		throw new Error(`omp:legacy-pi-shim: no bundled module registered for ${moduleKey}`);
	}
	const module = await loader();
	loadedBundledModules[moduleKey] = module;
	return module;
}

function bundledModuleVirtualSpecifier(moduleKey: string): string {
	return `${BUNDLED_VIRTUAL_SCHEME}${moduleKey}`;
}

function isBundledVirtualSpecifier(value: string): boolean {
	return value.startsWith(BUNDLED_VIRTUAL_SCHEME);
}

function toLegacyPiResolveResult(resolvedPath: string): LegacyPiResolveResult {
	if (isBundledVirtualSpecifier(resolvedPath)) {
		const registryKey = resolvedPath.slice(BUNDLED_VIRTUAL_SCHEME.length);
		return { path: registryKey, namespace: BUNDLED_VIRTUAL_NAMESPACE };
	}
	return { path: resolvedPath };
}

/** Maps a bundled virtual specifier or registry key to Bun's plugin namespace shape. */
function resolveBundledVirtualSpecifier(specifier: string): BundledVirtualResolveResult {
	const registryKey = specifier.startsWith(BUNDLED_VIRTUAL_SCHEME)
		? specifier.slice(BUNDLED_VIRTUAL_SCHEME.length)
		: specifier;
	if (!registryKey) {
		throw new Error("omp:legacy-pi-shim: bundled virtual specifier has no registry key");
	}
	return { path: registryKey, namespace: BUNDLED_VIRTUAL_NAMESPACE };
}

// Canonical scope for in-process pi packages. Plugins published against any of
// the aliased scopes below (mariozechner's original publish, earendil-works'
// fork, or the canonical @oh-my-pi scope itself) are remapped to this scope and
// resolved against the bundled copy that ships inside the omp binary. This
// keeps plugins running against the exact runtime state of the host (single
// module registry, single tool registry, etc.) regardless of which historical
// scope name they happened to declare in their peerDependencies.
const CANONICAL_PI_SCOPE = "@oh-my-pi";

// Scopes that have historically been used to publish (or alias) internal host
// packages. `@oh-my-pi` is intentionally included so direct
// canonical imports still pass through the same host-bundled package resolution
// path instead of pulling a duplicate copy from plugin node_modules.
const PI_SCOPE_ALIASES = ["oh-my-pi", "mariozechner", "earendil-works"] as const;

// Internal host package basenames bundled inside the omp binary.
const PI_PACKAGE_NAMES = [
	"pi-agent-core",
	"pi-ai",
	"pi-catalog",
	"pi-coding-agent",
	"pi-natives",
	"pi-tui",
	"pi-utils",
	"omptype",
] as const;

/**
 * Upstream pi-tui under a foreign scope: its component API is gone (`@oh-my-pi/pi-tui` is the
 * reactive rewrite), so an extension importing it cannot load. {@link assertNoPiTuiImport} names
 * the replacement instead of aliasing the import onto a package with another API.
 */
const PI_TUI_SPECIFIER = new RegExp(
	`^@(?:${PI_SCOPE_ALIASES.filter(scope => scope !== "oh-my-pi").join("|")})/pi-tui(?:/.*)?$`,
);

/** Docs section describing the pi-tui → pi-tui migration. */
export const PI_TUI_MIGRATION_DOC = "docs/extensions.md#migrating-from-pi-tui";

/**
 * An extension module imports upstream pi-tui, or an `@oh-my-pi/pi-tui` subpath of the old API the
 * host package no longer provides, either way an API omp no longer has.
 */
export class PiTuiImportError extends Error {
	constructor(
		readonly specifier: string,
		readonly importerPath: string,
	) {
		super(
			`${importerPath} imports "${specifier}", which omp no longer provides: its component API was ` +
				`replaced by the reactive @oh-my-pi/pi-tui. Return pi-tui nodes (JSX from "@oh-my-pi/pi-tui") or a { render(width): string[] } ` +
				`rows object from renderers, ctx.ui.custom and ctx.ui.setWidget; replace ctx.ui.setEditorComponent ` +
				`with the ctx.ui.composer hooks; import Theme types from "@oh-my-pi/pi-coding-agent". ` +
				`See ${PI_TUI_MIGRATION_DOC}.`,
		);
		this.name = "PiTuiImportError";
	}
}

/** Throw {@link PiTuiImportError} when `specifier` names upstream pi-tui. */
function assertNoPiTuiImport(specifier: string, importerPath: string): void {
	if (PI_TUI_SPECIFIER.test(specifier)) throw new PiTuiImportError(specifier, importerPath);
}

const HOST_PI_TUI_SUBPATH_PREFIX = `${CANONICAL_PI_SCOPE}/pi-tui/`;

/**
 * Throw {@link PiTuiImportError} when the host failed to resolve `remappedSpecifier`, an
 * `@oh-my-pi/pi-tui` subpath. Falling through to the extension's own resolution would load an
 * alternate (old-API) pi-tui copy or surface a raw resolver error naming an unrelated package.
 */
function assertHostPiTuiSubpathResolved(remappedSpecifier: string, specifier: string, importerPath: string): void {
	if (remappedSpecifier.startsWith(HOST_PI_TUI_SUBPATH_PREFIX)) throw new PiTuiImportError(specifier, importerPath);
}

const PI_SCOPE_ALTERNATION = PI_SCOPE_ALIASES.join("|");
const PI_PACKAGE_ALTERNATION = PI_PACKAGE_NAMES.join("|");

// Upstream `@mariozechner/*` packages exposed a few subpaths at the package
// root that we relocated under a different folder. Each entry rewrites
// `<pkg>/<from>` → `<pkg>/<to>` after the scope has been canonicalised, so
// plugins importing the upstream layout still resolve to a real file in our
// bundled copy. Entries ending in `/` rewrite the whole subtree; add new
// `pkg/from -> pkg/to` pairs whenever an upstream-only subpath breaks resolution.
const PI_SUBPATH_REMAPS: ReadonlyMap<string, string> = new Map<string, string>([
	["pi-ai/utils/oauth", "pi-ai/oauth"],
	["pi-ai/utils/oauth/", "pi-ai/oauth/"],
	["pi-ai/compat", "pi-ai"],
	// Helpers the old pi-tui carried that are no part of the UI: they kept their exports and moved.
	["pi-tui/thinking", "pi-coding-agent/thinking/levels"],
	["pi-tui/fuzzy", "pi-coding-agent/utils/fuzzy"],
	["pi-tui/lang-from-path", "pi-coding-agent/utils/lang-from-path"],
	["pi-tui/ttyid", "pi-coding-agent/utils/ttyid"],
	["pi-tui/vim", "pi-coding-agent/ui/composer/vim"],
	["pi-tui/loop-sampler", "pi-tui/diag/loop-sampler"],
	["pi-tui/loop-watchdog", "pi-tui/diag/loop-watchdog"],
]);

function remapLegacyPiSubpath(rest: string): string {
	const exact = PI_SUBPATH_REMAPS.get(rest);
	if (exact) {
		return exact;
	}

	for (const [from, to] of PI_SUBPATH_REMAPS) {
		if (from.endsWith("/") && rest.startsWith(from)) {
			return `${to}${rest.slice(from.length)}`;
		}
	}

	return rest;
}

const LEGACY_PI_SPECIFIER_FILTER = new RegExp(`^@(?:${PI_SCOPE_ALTERNATION})/(?:${PI_PACKAGE_ALTERNATION})(?:/.*)?$`);
const resolvedSpecifierFallbacks = new Map<string, string>();
const SOURCE_MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const SUPPORTED_PACKAGE_IMPORT_CONDITIONS = new Set(["bun", "node", "import", "default"]);
const SUPPORTED_PACKAGE_REQUIRE_CONDITIONS = new Set(["bun", "node", "require", "default"]);
const packageRootCache = new Map<string, string | null>();
const packageImportsCache = new Map<string, Record<string, unknown> | null>();
const nodePackageRootCache = new Map<string, Promise<string | null>>();
type PackageManifestCache = Map<string, Promise<Record<string, unknown> | null>>;
let packageManifestCache: PackageManifestCache = new Map();
const bareDependencyResolutionCache = new Map<string, Promise<string | null>>();
const bareRequireResolutionCache = new Map<string, Promise<string | null>>();
const realpathCache = new Map<string, Promise<string>>();
const nativeAddonResolutionCache = new Map<string, Promise<string | null>>();
const nativeAddonRequireScanCache = new Map<string, Promise<boolean>>();

function clearLegacyPiResolutionCaches(): void {
	resolvedSpecifierFallbacks.clear();
	packageRootCache.clear();
	packageImportsCache.clear();
	nodePackageRootCache.clear();
	packageManifestCache = new Map();
	bareDependencyResolutionCache.clear();
	bareRequireResolutionCache.clear();
	nativeAddonResolutionCache.clear();
	nativeAddonRequireScanCache.clear();
	realpathCache.clear();
}

registerPluginCacheInvalidator(clearLegacyPiResolutionCaches);
const PACKAGE_IMPORT_EXCLUDED = Symbol("packageImportExcluded");

// Extensions importing TypeBox directly are redirected to omptype's TypeBox
// facade, keeping legacy builders while producing callable omptype schemas at
// the tool wire boundary. Submodules such as `@sinclair/typebox/compiler` are
// intentionally not remapped: plugins relying on those TypeBox-only APIs must
// vendor TypeBox directly.
const TYPEBOX_SPECIFIER_FILTER = /^(?:@sinclair\/typebox|typebox)$/;

// Compat-shim path resolution. In compiled-binary mode every bundled surface
// is served through the `omp-legacy-pi-bundled:` virtual namespace (see the
// bundled-module block above) — bunfs paths are unreachable on Bun 1.3.14+, so the
// pre-#3423 helpers that derived `/$bunfs/root/...` paths from
// `import.meta.dir` are gone. Dev / source-link / installed-package modes
// still need a real filesystem path for the source shims, which
// `sourceShimPath` computes either from the npm prebuilt `dist/cli.js`
// bundle (`PI_BUNDLED=true`) or directly from the monorepo source tree.

/**
 * Compute the package root for the npm prebuilt `dist/cli.js` bundle.
 *
 * `bundle-dist.ts` defines `process.env.PI_BUNDLED="true"`; after bundling,
 * `import.meta.dir` points at `<package>/dist`. Do not resolve the package via
 * bare `@oh-my-pi/pi-coding-agent` here: from a global install Bun can pick an
 * older cache entry, recreating mixed-runtime plugin loading.
 */
export function __computeBundledSelfPackageRoot(metaDir: string, pathImpl: typeof path = path): string {
	const normalizedMetaDir = pathImpl.normalize(metaDir);
	if (pathImpl.basename(normalizedMetaDir) === "dist") {
		return pathImpl.resolve(metaDir, "..");
	}

	const pluginsDirSuffix = pathImpl.join("src", "extensibility", "plugins");
	if (normalizedMetaDir.endsWith(pluginsDirSuffix)) {
		return pathImpl.resolve(metaDir, "..", "..", "..");
	}

	return pathImpl.resolve(metaDir);
}

function resolveBundledSelfPackageRoot(): string | undefined {
	if (!process.env.PI_BUNDLED) return undefined;
	return __computeBundledSelfPackageRoot(import.meta.dir);
}

const BUNDLED_SELF_PACKAGE_ROOT = resolveBundledSelfPackageRoot();

function sourceShimPath(file: string): string {
	return BUNDLED_SELF_PACKAGE_ROOT
		? path.join(BUNDLED_SELF_PACKAGE_ROOT, "src", "extensibility", file)
		: path.resolve(import.meta.dir, "..", file);
}

/**
 * Resolve the coding-agent compatibility surface that composes omptype's
 * TypeBox facade with legacy `Type.Unsafe`, then drop the remap when that
 * entrypoint is missing.
 *
 * In compiled binaries and npm bundles the surface is served through the
 * `omp-legacy-pi-bundled:` virtual namespace (issue #3423). Dev and source SDK
 * imports use the shipped source module.
 *
 * Exported for tests; production callers use `TYPEBOX_SHIM_PATH`.
 */
export function __resolveTypeBoxShimPath(
	useBundledModules: boolean,
	sourcePath: string,
	pathExistsSync: (p: string) => boolean = fs.existsSync,
): string | null {
	if (useBundledModules) {
		return bundledModuleVirtualSpecifier(TYPEBOX_BUNDLED_MODULE_KEY);
	}
	return pathExistsSync(sourcePath) ? sourcePath : null;
}

const TYPEBOX_SHIM_PATH = __resolveTypeBoxShimPath(USE_BUNDLED_PI_MODULES, sourceShimPath("legacy-typebox.ts"));

// Legacy extensions historically imported `Type` (and `Static`/`TSchema`) from
// the package root of `@(scope)/pi-ai`. pi-ai 15.1.0 removed the runtime `Type`
// export (see `packages/ai/CHANGELOG.md`), so the bare canonical specifier no
// longer satisfies those imports. The override below redirects only the bare
// pi-ai package root onto a sibling shim that re-exports the canonical surface
// plus the borrowed `Type` runtime from the omptype TypeBox facade. Subpath
// imports such as `@oh-my-pi/pi-ai/oauth` continue to resolve directly
// against the bundled pi-ai package.
const LEGACY_PI_AI_SHIM_PATH = USE_BUNDLED_PI_MODULES
	? bundledModuleVirtualSpecifier(`${CANONICAL_PI_SCOPE}/pi-ai`)
	: sourceShimPath("legacy-pi-ai-shim.ts");

// The coding-agent's own `./src/index.ts` cannot be listed as an extra
// `bun --compile` entrypoint alongside the CLI entry without breaking binary
// startup (issue #1474 follow-up). In compiled binaries and npm bundles the
// legacy `@(scope)/pi-coding-agent` root therefore resolves through the bundled
// module shim; in dev / source-link / source SDK mode it points at the sibling
// source shim whose distinct file path avoids the #1474 collision
// while still re-exporting the canonical package surface.
const LEGACY_PI_CODING_AGENT_SHIM_PATH = USE_BUNDLED_PI_MODULES
	? bundledModuleVirtualSpecifier(`${CANONICAL_PI_SCOPE}/pi-coding-agent`)
	: sourceShimPath("legacy-pi-coding-agent-shim.ts");

// Package-root overrides. Shim entries (`pi-ai`, `pi-coding-agent`)
// always replace the canonical surface so legacy helpers stay reachable. The
// other bundled host packages (`pi-agent-core`, `pi-natives`, `pi-tui`, `pi-utils`) are
// added in compiled binaries and npm bundles to route extensions onto the
// in-process module instance — in dev / source-link / source SDK mode the
// canonical specifier resolves cleanly through `Bun.resolveSync`; hardcoding a
// source-tree path would miss installs where bundled packages live at
// `node_modules/@oh-my-pi/pi-*`.
//
// Bundled entries are `omp-legacy-pi-bundled:<key>` specifiers handed to the
// synthetic onLoad in `installLegacyPiSpecifierShim()`. Filesystem-shaped
// overrides are still validated against on-disk presence so a missing dev-mode
// shim falls through to `getResolvedSpecifier`.

/**
 * Drop overrides whose filesystem targets are missing so they can fall
 * through to the canonical-resolution path. Virtual `omp-legacy-pi-bundled:`
 * entries always pass because live bundled module references are the source of
 * truth.
 *
 * `pathExistsSync` defaults to `fs.existsSync`; tests inject a stub to
 * simulate the missing-entrypoint failure mode without touching the real FS.
 */
export function __validateLegacyPiPackageRootOverrides(
	candidates: Record<string, string>,
	pathExistsSync: (p: string) => boolean = fs.existsSync,
): Record<string, string> {
	const valid: Record<string, string> = {};
	for (const key in candidates) {
		const candidate = candidates[key];
		if (candidate && (isBundledVirtualSpecifier(candidate) || pathExistsSync(candidate))) {
			valid[key] = candidate;
		}
	}
	return valid;
}

/**
 * Compute the override map keyed by every canonical specifier the host serves
 * directly: the pi-ai / pi-coding-agent roots (compat shims that re-attach
 * legacy helpers) plus, in bundled mode, every build-supplied module key.
 * Subpath coverage stops `@(scope)/pi-ai/oauth` and friends from falling
 * through to the extension's absent peer install.
 */
export function __buildLegacyPiPackageRootOverrides(
	useBundledModules: boolean,
	bundledModuleKeys: Iterable<string> = [],
): Record<string, string> {
	const candidates: Record<string, string> = {
		[`${CANONICAL_PI_SCOPE}/pi-ai`]: LEGACY_PI_AI_SHIM_PATH,
		[`${CANONICAL_PI_SCOPE}/pi-coding-agent`]: LEGACY_PI_CODING_AGENT_SHIM_PATH,
	};
	if (useBundledModules) {
		for (const key of bundledModuleKeys) {
			// Shim-bearing roots already map to their compat surfaces; TypeBox
			// has a dedicated TYPEBOX_SHIM_PATH route.
			if (key in candidates || key === TYPEBOX_BUNDLED_MODULE_KEY) continue;
			candidates[key] = bundledModuleVirtualSpecifier(key);
		}
	}
	return __validateLegacyPiPackageRootOverrides(candidates);
}

// Seeded with compat roots at module init; first bundled extension load adds
// every key supplied by the in-memory build module.
let legacyPiPackageRootOverrides = __buildLegacyPiPackageRootOverrides(USE_BUNDLED_PI_MODULES);
let legacyPiOverridesReadyPromise: Promise<void> | null = null;

/** Complete bundled-mode overrides from the lazy host-module registry. */
function ensureLegacyPiOverridesReady(): Promise<void> {
	if (!USE_BUNDLED_PI_MODULES) {
		return Promise.resolve();
	}
	if (!legacyPiOverridesReadyPromise) {
		legacyPiOverridesReadyPromise = ensureBundledModuleLoadersLoaded().then(loaders => {
			legacyPiPackageRootOverrides = __buildLegacyPiPackageRootOverrides(true, Object.keys(loaders));
		});
	}
	return legacyPiOverridesReadyPromise;
}

let isLegacyPiSpecifierShimInstalled = false;

function remapLegacyPiSpecifier(specifier: string): string | null {
	if (!LEGACY_PI_SPECIFIER_FILTER.test(specifier)) {
		return null;
	}
	const slashIdx = specifier.indexOf("/", 1);
	// Filter guarantees a slash exists, but guard anyway to keep the type narrow.
	if (slashIdx === -1) {
		return null;
	}
	const rest = specifier.slice(slashIdx + 1);
	const remappedSubpath = remapLegacyPiSubpath(rest);
	return `${CANONICAL_PI_SCOPE}/${remappedSubpath}`;
}

function getResolvedSpecifier(specifier: string): string {
	const cached = resolvedSpecifierFallbacks.get(specifier);
	if (cached) {
		return cached;
	}

	const resolved = Bun.resolveSync(specifier, import.meta.dir);
	resolvedSpecifierFallbacks.set(specifier, resolved);
	return resolved;
}

/**
 * Resolve a canonical `@oh-my-pi/*` specifier to a filesystem path, preferring
 * a bundled compat shim when one is registered for the package root.
 *
 * Falls back to `getResolvedSpecifier` (which may throw under compiled binary
 * mode); callers handle that the same way they would for non-overridden
 * specifiers.
 */
function resolveCanonicalPiSpecifier(remappedSpecifier: string): string {
	const override = legacyPiPackageRootOverrides[remappedSpecifier];
	if (override) {
		return override;
	}
	return getResolvedSpecifier(remappedSpecifier);
}

function toImportSpecifier(resolvedPath: string): string {
	// Virtual `omp-legacy-pi-bundled:` specifiers are served by the synthetic
	// onLoad in `installLegacyPiSpecifierShim()`; wrapping them as `file://`
	// would corrupt the scheme.
	if (isBundledVirtualSpecifier(resolvedPath)) {
		return resolvedPath;
	}
	return url.pathToFileURL(stripWindowsExtendedLengthPathPrefix(resolvedPath)).href;
}

/**
 * Rewrite the extension-owned specifiers OMP must host-resolve — legacy
 * `@(scope)/pi-*`, bare TypeBox packages, package `imports` aliases like
 * `#src/*`, and extension-local bare dependencies — to absolute `file://` URLs
 * or compiled-mode virtual specifiers. Relative siblings and built-in modules
 * are left untouched so Bun resolves them from the extension's real on-disk
 * location.
 *
 * When `mtimeTag` is provided, extension-owned relative graph specifiers
 * (`./`/`../`) and, by default, resolved package `#alias/*` and extension-local
 * bare deps also carry a `?mtime=<tag>` cache-bust so Bun rekeys them on
 * same-process reloads. `resolvedImportMtimeTag` can disable the tag for
 * resolved package and bare ESM imports inside third-party dependencies, whose
 * transitive ESM imports retain a query-free importer path for Bun's runtime
 * `node_modules` resolution. Host package rewrites (legacy
 * `@(scope)/pi-*`, TypeBox shim) always emit `file://` URLs because they resolve
 * to in-process host code that never changes between reloads.
 */
async function rewriteLegacyExtensionSource(
	source: string,
	importerPath: string,
	mtimeTag: string | null = null,
	resolvedImportMtimeTag: string | null = mtimeTag,
	sources?: ExtensionGraphSources,
): Promise<string> {
	if (sources?.isPlainLeafEntry(importerPath, source)) return source;
	if (sourceMayTriggerSyncLegacyResolve(source)) {
		await ensureLegacyPiOverridesReady();
	}
	const analysis = sources ? await sources.analyze(importerPath) : getExtensionSourceAnalysis(source, importerPath);
	const references = analysis.references;
	const replacements: Array<ExtensionSpecifierReference & { replacement: string }> = [];
	for (const reference of references) {
		assertNoPiTuiImport(reference.specifier, importerPath);
		if (reference.kind !== "import") continue;

		const specifier = reference.specifier;
		let replacement: string | null = null;
		const remappedSpecifier = remapLegacyPiSpecifier(specifier);
		if (remappedSpecifier) {
			// Compiled mode completes the override map from the build-supplied module
			// keys on first legacy-specifier use instead of eagerly loading them for
			// extensions that only import standard/relative modules.
			await ensureLegacyPiOverridesReady();
			try {
				replacement = toImportSpecifier(resolveCanonicalPiSpecifier(remappedSpecifier));
			} catch {
				// Compiled fallback may be absent from a malformed build. Continue to
				// the extension's on-disk peer dependency resolution below.
				assertHostPiTuiSubpathResolved(remappedSpecifier, specifier, importerPath);
			}
		}
		if (!replacement && TYPEBOX_SHIM_PATH && (specifier === "typebox" || specifier === "@sinclair/typebox")) {
			replacement = toImportSpecifier(TYPEBOX_SHIM_PATH);
		}
		if (!replacement && specifier.startsWith("#")) {
			const resolved = packageImportPath(specifier, await resolvePackageImportSpecifier(specifier, importerPath));
			if (resolved) replacement = toGraphImportSpecifier(resolved, resolvedImportMtimeTag);
		}
		if (!replacement && isBareExtensionDependencySpecifier(specifier)) {
			const resolved = await resolveExtensionBareDependency(specifier, importerPath);
			if (resolved) replacement = toGraphImportSpecifier(resolved, resolvedImportMtimeTag);
		}
		if (!replacement && mtimeTag && /^\.\.?\//.test(specifier) && !specifier.includes("?")) {
			replacement = `${specifier}?mtime=${mtimeTag}`;
		}
		if (replacement && replacement !== specifier) {
			replacements.push({ ...reference, replacement });
		}
	}
	// Resolve `require()` targets against the original source rather than the
	// import-rewritten text: the rewrite embeds the load's `?mtime=` tag, which
	// changes on every same-process reload and would force a Babel reparse.
	// Import and require references never overlap, so one pass applies both.
	replacements.push(...(await collectExtensionSpecifierReplacements(references, importerPath, false, sources)));
	if (analysis.jsxImportSources.some(pragma => remapLegacyPiSpecifier(pragma.specifier) !== null)) {
		await ensureLegacyPiOverridesReady();
	}
	return applySourceEdits(source, [
		...replacements.map(toSpecifierEdit),
		...jsxImportSourceEdits(analysis.jsxImportSources),
	]);
}

/**
 * Point `@jsxImportSource` pragmas naming a host package at its bundled module. Bun appends
 * `/jsx-runtime` (or `/jsx-dev-runtime`) to the pragma value and imports the result while it
 * transpiles, after this rewrite, and compiled binaries fire no resolve hook for that import.
 * A bundled virtual specifier keeps resolving with the suffix appended; source mode needs no
 * edit because `installLegacyPiSpecifierShim()` still resolves the injected import there.
 */
function jsxImportSourceEdits(pragmas: readonly JsxImportSourcePragma[]): SourceEdit[] {
	const edits: SourceEdit[] = [];
	for (const pragma of pragmas) {
		const remappedSpecifier = remapLegacyPiSpecifier(pragma.specifier);
		const host = remappedSpecifier ? legacyPiPackageRootOverrides[remappedSpecifier] : undefined;
		if (host && isBundledVirtualSpecifier(host)) {
			edits.push({ start: pragma.start, end: pragma.end, text: host });
		}
	}
	return edits;
}

/** Test seam for compiled-binary legacy extension source rewriting. */
export async function __rewriteLegacyExtensionSourceForTests(
	source: string,
	importerPath: string,
	mtimeTag: string | null = null,
	resolvedImportMtimeTag: string | null = mtimeTag,
): Promise<string> {
	return rewriteLegacyExtensionSource(source, importerPath, mtimeTag, resolvedImportMtimeTag);
}

/**
 * Build the import specifier for a graph-resolved absolute path. Emits a bare
 * filesystem path with an optional `?mtime=<tag>` (Bun keys query strings for
 * bare-path specifiers on POSIX and Windows alike), so same-process extension
 * reloads pick up edits to package-alias (`#foo/*`) and extension-local bare
 * deps. Untagged paths keep the `file://` form; bundled virtual specifiers
 * pass through unchanged. Bun ignores queries on `file://` URLs, so a tagged
 * specifier must never use that form.
 */
function toGraphImportSpecifier(resolvedPath: string, mtimeTag: string | null): string {
	if (isBundledVirtualSpecifier(resolvedPath)) {
		return resolvedPath;
	}
	if (!mtimeTag) {
		return url.pathToFileURL(stripWindowsExtendedLengthPathPrefix(resolvedPath)).href;
	}
	return `${stripWindowsExtendedLengthPathPrefix(resolvedPath)}?mtime=${mtimeTag}`;
}

async function pathExists(p: string): Promise<boolean> {
	try {
		await fs.promises.stat(p);
		return true;
	} catch {
		return false;
	}
}

function hasSourceModuleExtension(p: string): boolean {
	const ext = path.extname(p).toLowerCase();
	return (SOURCE_MODULE_EXTENSIONS as readonly string[]).includes(ext);
}

async function resolveSourceModuleFile(basePath: string, preferDirectoryMain = false): Promise<string | null> {
	try {
		const stats = await fs.promises.stat(basePath);
		if (stats.isFile()) {
			// Non-source files (JSON, WASM, text assets, etc.) bypass the on-load
			// rewrite hook so Bun's native loaders handle them; our hook would
			// otherwise pass them through `getLoader()` which falls back to `js`.
			return hasSourceModuleExtension(basePath) ? realpathOrSelf(basePath) : null;
		}
		if (stats.isDirectory()) {
			if (preferDirectoryMain) {
				const manifest = await readPackageManifest(basePath);
				if (typeof manifest?.main === "string") {
					const main = await resolveSourceModuleFile(path.resolve(basePath, manifest.main));
					if (main) return main;
				}
			}
			for (const extension of SOURCE_MODULE_EXTENSIONS) {
				const resolved = await resolveSourceModuleFile(path.join(basePath, `index${extension}`));
				if (resolved) return resolved;
			}
		}
	} catch {
		// Fall through to extension candidates below.
	}

	if (path.extname(basePath)) {
		return null;
	}

	for (const extension of SOURCE_MODULE_EXTENSIONS) {
		const resolved = await resolveSourceModuleFile(`${basePath}${extension}`);
		if (resolved) return resolved;
	}
	return null;
}

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
	return relativePathWithinNormalizedRoot(rootPath, candidatePath) !== null;
}

async function resolvePackageSourceTarget(packageRoot: string, targetPath: string): Promise<string | null> {
	const candidate = path.resolve(targetPath);
	if (!isPathInsideRoot(path.resolve(packageRoot), candidate)) {
		return null;
	}
	const resolved = await resolveSourceModuleFile(candidate);
	if (!resolved) {
		return null;
	}
	const realPackageRoot = await realpathOrSelf(packageRoot);
	return isPathInsideRoot(realPackageRoot, resolved) ? resolved : null;
}

async function resolvePackageFileTarget(packageRoot: string, targetPath: string): Promise<string | null> {
	const candidate = path.resolve(targetPath);
	if (!isPathInsideRoot(path.resolve(packageRoot), candidate) || !(await pathExists(candidate))) {
		return null;
	}
	const [realPackageRoot, resolved] = await Promise.all([realpathOrSelf(packageRoot), realpathOrSelf(candidate)]);
	return isPathInsideRoot(realPackageRoot, resolved) ? resolved : null;
}

async function findPackageRoot(importerPath: string): Promise<string | null> {
	// Every directory walked through shares the answer, so cache them all:
	// sibling files deep inside one package then resolve with a single lookup.
	const visited: string[] = [];
	let dir = path.dirname(importerPath);
	let root: string | null;
	while (true) {
		const cached = packageRootCache.get(dir);
		if (cached !== undefined) {
			root = cached;
			break;
		}
		visited.push(dir);
		if (await pathExists(path.join(dir, "package.json"))) {
			root = dir;
			break;
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			root = null;
			break;
		}
		dir = parent;
	}
	for (const visitedDir of visited) packageRootCache.set(visitedDir, root);
	return root;
}

async function readPackageImports(packageRoot: string): Promise<Record<string, unknown> | null> {
	const cached = packageImportsCache.get(packageRoot);
	if (cached !== undefined) {
		return cached;
	}

	let imports: Record<string, unknown> | null = null;
	try {
		const pkg = await Bun.file(path.join(packageRoot, "package.json")).json();
		if (isRecord(pkg) && isRecord(pkg.imports)) {
			imports = pkg.imports;
		}
	} catch {
		imports = null;
	}
	packageImportsCache.set(packageRoot, imports);
	return imports;
}

type PackageImportTargetSelection = string | typeof PACKAGE_IMPORT_EXCLUDED | null;

function selectPackageImportTarget(
	entry: unknown,
	conditions: ReadonlySet<string> = SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
): PackageImportTargetSelection {
	if (entry === null) {
		return PACKAGE_IMPORT_EXCLUDED;
	}
	if (typeof entry === "string") {
		return entry;
	}
	if (Array.isArray(entry)) {
		for (const item of entry) {
			const target = selectPackageImportTarget(item, conditions);
			if (target !== null) return target;
		}
		return null;
	}
	if (!isRecord(entry)) {
		return null;
	}
	for (const [condition, value] of Object.entries(entry)) {
		if (!conditions.has(condition)) {
			continue;
		}
		const target = selectPackageImportTarget(value, conditions);
		if (target !== null) return target;
	}
	return null;
}

async function resolvePackageTarget(
	packageRoot: string,
	target: string,
	wildcard: string | null,
): Promise<string | null> {
	if (!target.startsWith("./")) {
		return null;
	}
	const substituted = wildcard === null ? target : target.replaceAll("*", wildcard);
	return resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, substituted));
}
type PackageImportResolution = string | typeof PACKAGE_IMPORT_EXCLUDED | null;

function matchPackagePattern(
	specifier: string,
	entries: Record<string, unknown>,
): { target: unknown; wildcard: string } | null {
	let bestKey: string | undefined;
	let bestPrefixLength = -1;
	for (const key in entries) {
		const star = key.indexOf("*");
		if (star === -1) continue;
		const prefix = key.slice(0, star);
		const suffix = key.slice(star + 1);
		if (
			specifier.length < prefix.length + suffix.length ||
			!specifier.startsWith(prefix) ||
			!specifier.endsWith(suffix)
		) {
			continue;
		}
		if (
			bestKey === undefined ||
			star > bestPrefixLength ||
			(star === bestPrefixLength && key.length > bestKey.length)
		) {
			bestKey = key;
			bestPrefixLength = star;
		}
	}
	if (bestKey === undefined) return null;
	return {
		target: entries[bestKey],
		wildcard: specifier.slice(bestPrefixLength, specifier.length - (bestKey.length - bestPrefixLength - 1)),
	};
}

async function resolvePackageImportSpecifier(
	specifier: string,
	importerPath: string,
): Promise<PackageImportResolution> {
	if (!specifier.startsWith("#")) {
		return null;
	}

	const packageRoot = await findPackageRoot(importerPath);
	if (!packageRoot) {
		return null;
	}

	const imports = await readPackageImports(packageRoot);
	if (!imports) {
		return null;
	}

	if (Object.hasOwn(imports, specifier)) {
		const target = selectPackageImportTarget(imports[specifier]);
		return typeof target === "string" ? resolvePackageTarget(packageRoot, target, null) : target;
	}

	const match = matchPackagePattern(specifier, imports);
	if (!match) return null;
	const target = selectPackageImportTarget(match.target);
	return typeof target === "string" ? resolvePackageTarget(packageRoot, target, match.wildcard) : target;
}
function packageImportPath(specifier: string, resolution: PackageImportResolution): string | null {
	if (resolution === PACKAGE_IMPORT_EXCLUDED) {
		throw new Error(`Package import "${specifier}" is excluded by its package imports map`);
	}
	return resolution;
}

function isBareExtensionDependencySpecifier(specifier: string): boolean {
	if (
		specifier.startsWith(".") ||
		specifier.startsWith("/") ||
		specifier.startsWith("#") ||
		specifier.startsWith("node:") ||
		specifier.startsWith("bun:") ||
		/^[a-z][a-z0-9+.-]*:/i.test(specifier)
	) {
		return false;
	}
	const packageName = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
	return Boolean(packageName && !isBuiltin(specifier));
}

interface BarePackageSpecifier {
	readonly name: string;
	readonly subpath: string | null;
}

function splitBarePackageSpecifier(specifier: string): BarePackageSpecifier | null {
	const parts = specifier.split("/");
	if (specifier.startsWith("@")) {
		const [scope, name, ...rest] = parts;
		if (!scope || !name) return null;
		return { name: `${scope}/${name}`, subpath: rest.length > 0 ? rest.join("/") : null };
	}
	const [name, ...rest] = parts;
	if (!name) return null;
	return { name, subpath: rest.length > 0 ? rest.join("/") : null };
}

async function findNodePackageRoot(packageName: string, importerPath: string): Promise<string | null> {
	const cacheKey = `${packageName}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = nodePackageRootCache.get(cacheKey);
	if (cached) return cached;

	const promise = findNodePackageRootUncached(packageName, importerPath);
	nodePackageRootCache.set(cacheKey, promise);
	return promise;
}

async function findNodePackageRootUncached(packageName: string, importerPath: string): Promise<string | null> {
	let dir = path.dirname(importerPath);
	while (true) {
		const candidate = path.join(dir, "node_modules", packageName);
		if (await pathExists(path.join(candidate, "package.json"))) {
			return candidate;
		}
		const workspaceMember = await findWorkspaceMemberPackageRoot(dir, packageName);
		if (workspaceMember) {
			return workspaceMember;
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return null;
		}
		dir = parent;
	}
}

/**
 * Resolve `packageName` as a workspace member when `dir` is a workspace root.
 *
 * An installed git dependency of a monorepo plugin contains the full
 * workspace tree but no node_modules links: `bun install` materializes a git
 * dependency's regular npm dependencies into the host tree and skips its
 * `workspace:*` / `file:` edges. Bare imports between workspace siblings
 * therefore never resolve through the node_modules walk above. When a
 * directory on that walk declares `workspaces` (array form or the yarn-style
 * `{ packages: [...] }` object), scan the member manifests for the requested
 * package name. node_modules candidates at the same level win, so an
 * explicitly installed copy still shadows the workspace member.
 */
async function findWorkspaceMemberPackageRoot(dir: string, packageName: string): Promise<string | null> {
	if (!(await pathExists(path.join(dir, "package.json")))) {
		return null;
	}
	const manifestCache = packageManifestCache;
	const manifest = await readPackageManifest(dir);
	const rawWorkspaces = manifest?.workspaces;
	const patterns = Array.isArray(rawWorkspaces)
		? rawWorkspaces
		: isRecord(rawWorkspaces) && Array.isArray(rawWorkspaces.packages)
			? rawWorkspaces.packages
			: null;
	if (!patterns) {
		return null;
	}
	for (const pattern of patterns) {
		if (typeof pattern !== "string" || pattern.startsWith("!")) {
			continue;
		}
		const glob = new Bun.Glob(path.join(pattern, "package.json"));
		// Overlap a bounded batch of manifest reads rather than serializing the
		// workspace scan on a missing optional dependency.
		const candidates: PackageManifestCache = new Map();
		for await (const match of glob.scan({ cwd: dir, onlyFiles: true })) {
			const memberRoot = path.dirname(path.join(dir, match));
			candidates.set(memberRoot, manifestCache.get(memberRoot) ?? readPackageManifestUncached(memberRoot));
			if (candidates.size === 8) {
				const found = await findMatchingWorkspaceMember(candidates, packageName, manifestCache);
				if (found) return found;
				candidates.clear();
			}
		}
		if (candidates.size > 0) {
			const found = await findMatchingWorkspaceMember(candidates, packageName, manifestCache);
			if (found) return found;
		}
	}
	return null;
}

async function findMatchingWorkspaceMember(
	candidates: PackageManifestCache,
	packageName: string,
	manifestCache: PackageManifestCache,
): Promise<string | null> {
	// Only publish the ordered prefix through the first match. This scan's
	// cache instance also prevents publishing into a newly invalidated cache.
	for (const [root, prefetched] of candidates) {
		let manifest = manifestCache.get(root);
		if (!manifest) {
			manifest = prefetched;
			manifestCache.set(root, manifest);
		}
		if ((await manifest)?.name === packageName) return root;
	}
	return null;
}

async function readPackageManifest(packageRoot: string): Promise<Record<string, unknown> | null> {
	const cached = packageManifestCache.get(packageRoot);
	if (cached) return cached;

	const promise = readPackageManifestUncached(packageRoot);
	packageManifestCache.set(packageRoot, promise);
	return promise;
}

async function readPackageManifestUncached(packageRoot: string): Promise<Record<string, unknown> | null> {
	try {
		const manifest = await Bun.file(path.join(packageRoot, "package.json")).json();
		return isRecord(manifest) ? manifest : null;
	} catch {
		return null;
	}
}

type ExtensionModuleKind = "commonjs" | "esm";

/**
 * Per-walk memo of source text, analysis, and relative import/require resolution.
 * Every edge into a module asks for its CommonJS verdict, and every extensionless
 * `require("./x")` probes up to nine paths; without this each edge repeated the
 * reads, hashes, and stats. Scoped to a single walk so reloads still see edits.
 */
class ExtensionGraphSources {
	readonly #sources = new Map<string, Promise<string>>();
	readonly #analyses = new Map<string, Promise<ExtensionSourceAnalysis>>();
	readonly #relativeRequires = new Map<string, Promise<string | null>>();
	readonly #relativeImports = new Map<string, string>();

	constructor(readonly plainEntry?: string) {}

	// Only the entry is necessarily compiled now. Helpers may be lazy, and
	// tagged reloads must still walk and validate the full edited graph.
	isPlainLeafEntry(modulePath: string, source: string): boolean {
		return this.plainEntry === modulePath && !POSSIBLE_EXTENSION_REFERENCE.test(source);
	}

	resolveRelativeImport(specifier: string, dir: string): string {
		const key = `${dir}\0${specifier}`;
		let resolved = this.#relativeImports.get(key);
		if (resolved === undefined) {
			resolved = Bun.resolveSync(specifier, dir);
			this.#relativeImports.set(key, resolved);
		}
		return resolved;
	}

	resolveRelativeRequire(specifier: string, importerPath: string): Promise<string | null> {
		const key = path.resolve(path.dirname(importerPath), specifier);
		let resolved = this.#relativeRequires.get(key);
		if (!resolved) {
			resolved = resolveSourceModuleFile(key, true);
			this.#relativeRequires.set(key, resolved);
		}
		return resolved;
	}

	read(modulePath: string): Promise<string> {
		let source = this.#sources.get(modulePath);
		if (!source) {
			source = Bun.file(modulePath).text();
			this.#sources.set(modulePath, source);
		}
		return source;
	}

	analyze(modulePath: string): Promise<ExtensionSourceAnalysis> {
		let analysis = this.#analyses.get(modulePath);
		if (!analysis) {
			analysis = this.read(modulePath).then(source => getExtensionSourceAnalysis(source, modulePath));
			this.#analyses.set(modulePath, analysis);
		}
		return analysis;
	}
}

async function isCommonJsModulePath(
	sources: ExtensionGraphSources,
	modulePath: string,
	sourceType?: "script" | "module",
	inheritedKind?: ExtensionModuleKind,
): Promise<boolean> {
	const extension = path.extname(modulePath).toLowerCase();
	if (extension === ".cjs" || extension === ".cts") {
		return true;
	}
	if (extension !== ".js" && extension !== ".jsx") {
		return false;
	}

	const packageRoot = await findPackageRoot(modulePath);
	const manifest = packageRoot ? await readPackageManifest(packageRoot) : null;
	if (manifest?.type === "module") {
		return false;
	}
	if (manifest?.type === "commonjs") {
		return true;
	}
	// A caller-supplied `module` verdict is final; any other outcome needs the
	// cached analysis (source type plus CommonJS syntax), so read the file once.
	if (sourceType === "module") {
		return false;
	}
	const analysis = await sources.analyze(modulePath);
	if ((sourceType ?? analysis.sourceType) === "module") {
		return false;
	}
	if (analysis.hasCommonJsSyntax) {
		return true;
	}
	if (inheritedKind) {
		return inheritedKind === "commonjs";
	}
	const declaredModuleEntry =
		packageRoot && typeof manifest?.module === "string"
			? await resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, manifest.module))
			: null;
	return !declaredModuleEntry || path.resolve(modulePath) !== path.resolve(declaredModuleEntry);
}

async function isGraphOwnedCommonJsModule(
	sources: ExtensionGraphSources,
	modulePath: string,
	entryRealPath: string,
	sourceType?: "script" | "module",
	inheritedKind?: ExtensionModuleKind,
): Promise<boolean> {
	const extension = path.extname(modulePath).toLowerCase();
	if (modulePath === entryRealPath && extension !== ".cjs" && extension !== ".cts") {
		return false;
	}
	return isCommonJsModulePath(sources, modulePath, sourceType, inheritedKind);
}

async function resolveNodePackageExport(
	packageRoot: string,
	subpath: string | null,
	manifest: Record<string, unknown>,
	conditions: ReadonlySet<string> = SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
): Promise<string | null> {
	const exportsField = manifest.exports;
	const rootTarget = subpath === null ? selectPackageImportTarget(exportsField, conditions) : null;
	if (rootTarget !== null && rootTarget !== PACKAGE_IMPORT_EXCLUDED) {
		return resolvePackageTarget(packageRoot, rootTarget, null);
	}
	if (!isRecord(exportsField)) {
		return null;
	}

	const exactKey = subpath === null ? "." : `./${subpath}`;
	if (Object.hasOwn(exportsField, exactKey)) {
		const exactTarget = selectPackageImportTarget(exportsField[exactKey], conditions);
		return exactTarget !== null && exactTarget !== PACKAGE_IMPORT_EXCLUDED
			? resolvePackageTarget(packageRoot, exactTarget, null)
			: null;
	}

	if (subpath === null) return null;
	const match = matchPackagePattern(exactKey, exportsField);
	if (!match) return null;
	const target = selectPackageImportTarget(match.target, conditions);
	return typeof target === "string" ? resolvePackageTarget(packageRoot, target, match.wildcard) : null;
}

async function resolveNodePackageFallback(
	packageRoot: string,
	subpath: string | null,
	manifest: Record<string, unknown>,
): Promise<string | null> {
	if (subpath) {
		return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, subpath));
	}
	for (const field of ["module", "main"]) {
		const target = manifest[field];
		if (typeof target === "string") {
			const resolved = await resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, target));
			if (resolved) return resolved;
		}
	}
	return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, "index"));
}

/** The installed package a bare specifier names, as seen from `importerPath`: its root, manifest and subpath. */
async function findNodePackage(
	specifier: string,
	importerPath: string,
): Promise<{ packageRoot: string; manifest: Record<string, unknown>; subpath: string | null } | null> {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = await findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;
	const manifest = await readPackageManifest(packageRoot);
	if (!manifest) return null;
	return { packageRoot, manifest, subpath: parsed.subpath };
}

async function resolveNodePackageDependency(specifier: string, importerPath: string): Promise<string | null> {
	const found = await findNodePackage(specifier, importerPath);
	if (!found) return null;
	const { packageRoot, manifest, subpath } = found;
	return Object.hasOwn(manifest, "exports")
		? resolveNodePackageExport(packageRoot, subpath, manifest)
		: resolveNodePackageFallback(packageRoot, subpath, manifest);
}

async function resolveNodePackageRequire(specifier: string, importerPath: string): Promise<string | null> {
	const found = await findNodePackage(specifier, importerPath);
	if (!found) return null;
	const { packageRoot, manifest, subpath } = found;

	if (Object.hasOwn(manifest, "exports")) {
		return resolveNodePackageExport(packageRoot, subpath, manifest, SUPPORTED_PACKAGE_REQUIRE_CONDITIONS);
	}
	if (subpath) {
		return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, subpath));
	}
	const main = manifest.main;
	return typeof main === "string"
		? await resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, main))
		: await resolvePackageSourceTarget(packageRoot, path.join(packageRoot, "index"));
}

async function validateResolvedBarePackagePath(
	specifier: string,
	importerPath: string,
	resolvedPath: string,
): Promise<string | null> {
	const parsed = splitBarePackageSpecifier(specifier);
	const packageRoot = parsed ? await findNodePackageRoot(parsed.name, importerPath) : null;
	return packageRoot ? resolvePackageFileTarget(packageRoot, resolvedPath) : null;
}

async function isSelectedNoTypeEsmPackageBranch(
	specifier: string,
	importerPath: string,
	resolvedPath: string,
): Promise<boolean> {
	const parsed = splitBarePackageSpecifier(specifier);
	const packageRoot = parsed ? await findNodePackageRoot(parsed.name, importerPath) : null;
	const manifest = packageRoot ? await readPackageManifest(packageRoot) : null;
	if (!packageRoot || !manifest || manifest.type !== undefined) {
		return false;
	}
	if (parsed?.subpath === null && typeof manifest.module === "string") {
		const moduleEntry = await resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, manifest.module));
		if (moduleEntry && path.resolve(moduleEntry) === path.resolve(resolvedPath)) {
			return true;
		}
	}
	if (!Object.hasOwn(manifest, "exports")) {
		return false;
	}
	const importTarget = await resolveNodePackageExport(packageRoot, parsed?.subpath ?? null, manifest);
	const requireTarget = await resolveNodePackageExport(
		packageRoot,
		parsed?.subpath ?? null,
		manifest,
		SUPPORTED_PACKAGE_REQUIRE_CONDITIONS,
	);
	return Boolean(
		importTarget &&
		path.resolve(importTarget) === path.resolve(resolvedPath) &&
		(!requireTarget || path.resolve(requireTarget) !== path.resolve(importTarget)),
	);
}

async function resolveExtensionBareDependency(specifier: string, importerPath: string): Promise<string | null> {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	const cacheKey = `${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = bareDependencyResolutionCache.get(cacheKey);
	if (cached) return cached;

	const promise = resolveExtensionBareDependencyUncached(specifier, importerPath);
	bareDependencyResolutionCache.set(cacheKey, promise);
	return promise;
}

async function resolveExtensionBareDependencyUncached(specifier: string, importerPath: string): Promise<string | null> {
	// Resolve against the runtime package manifest first. Besides working in a
	// compiled binary, this preserves the package's ESM `import` condition when
	// the absolute target is later loaded outside normal package resolution.
	const packageResolved = await resolveNodePackageDependency(specifier, importerPath);
	if (packageResolved) {
		return packageResolved;
	}
	try {
		const resolved = Bun.resolveSync(specifier, path.dirname(importerPath));
		if (resolved && resolved !== specifier && !resolved.startsWith("node:") && !resolved.startsWith("bun:")) {
			return validateResolvedBarePackagePath(specifier, importerPath, resolved);
		}
	} catch {
		// Compiled binaries do not reliably resolve runtime extension node_modules.
	}
	return null;
}

const NATIVE_ADDON_EXTENSION = ".node";

/**
 * Resolve a bare specifier whose target is a native `.node` addon — either a
 * package subpath ending in `.node`, or a package whose `main` points at an
 * addon (the napi-rs per-platform package convention, e.g.
 * `@yuuang/ffi-rs-darwin-arm64` → `ffi-rs.darwin-arm64.node`). Returns the
 * addon's absolute realpath, or null when the specifier is not a native addon.
 */
async function resolveExtensionNativeAddon(specifier: string, importerPath: string): Promise<string | null> {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	const cacheKey = `${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = nativeAddonResolutionCache.get(cacheKey);
	if (cached) return cached;

	const promise = resolveExtensionNativeAddonUncached(specifier, importerPath);
	nativeAddonResolutionCache.set(cacheKey, promise);
	return promise;
}

async function resolveExtensionNativeAddonUncached(specifier: string, importerPath: string): Promise<string | null> {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = await findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;

	let target: string | null = null;
	if (parsed.subpath !== null) {
		target = parsed.subpath.endsWith(NATIVE_ADDON_EXTENSION) ? path.join(packageRoot, parsed.subpath) : null;
	} else {
		const manifest = await readPackageManifest(packageRoot);
		const main = manifest?.main;
		target =
			typeof main === "string" && main.endsWith(NATIVE_ADDON_EXTENSION) ? path.resolve(packageRoot, main) : null;
	}
	if (!target) {
		return null;
	}
	return resolvePackageFileTarget(packageRoot, target);
}

async function resolveExtensionBareRequire(specifier: string, importerPath: string): Promise<string | null> {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	const cacheKey = `${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = bareRequireResolutionCache.get(cacheKey);
	if (cached) return cached;

	const resolution = (async () => {
		const nativeAddon = await resolveExtensionNativeAddon(specifier, importerPath);
		if (nativeAddon) {
			return nativeAddon;
		}
		const packageResolved = await resolveNodePackageRequire(specifier, importerPath);
		if (packageResolved) {
			return packageResolved;
		}
		try {
			const resolved = createRequire(importerPath).resolve(specifier);
			return resolved === specifier || resolved.startsWith("node:") || resolved.startsWith("bun:")
				? null
				: await validateResolvedBarePackagePath(specifier, importerPath, resolved);
		} catch {
			return null;
		}
	})();
	bareRequireResolutionCache.set(cacheKey, resolution);
	return resolution;
}

async function resolveExtensionCommonJsRequire(
	specifier: string,
	importerPath: string,
	sources?: ExtensionGraphSources,
): Promise<string | null> {
	if (specifier.startsWith(".")) {
		return sources
			? sources.resolveRelativeRequire(specifier, importerPath)
			: resolveSourceModuleFile(path.resolve(path.dirname(importerPath), specifier), true);
	}
	const remappedSpecifier = remapLegacyPiSpecifier(specifier);
	if (remappedSpecifier) {
		await ensureLegacyPiOverridesReady();
		let resolved: string | null = null;
		try {
			resolved = resolveCanonicalPiSpecifier(remappedSpecifier);
		} catch {
			// A malformed compiled registry can still fall through to an
			// extension-installed legacy peer dependency.
			assertHostPiTuiSubpathResolved(remappedSpecifier, specifier, importerPath);
		}
		if (resolved) {
			if (isBundledVirtualSpecifier(resolved)) {
				const moduleKey = resolved.slice(BUNDLED_VIRTUAL_SCHEME.length);
				if (!(moduleKey in loadedBundledModules)) {
					await loadBundledModule(moduleKey);
				}
			} else {
				// Object-loader callbacks evaluate CommonJS during module linking,
				// before sibling ESM imports execute. Prime host-owned ESM shims so
				// the synchronous evaluator can require their namespace.
				await import(toImportSpecifier(resolved));
			}
			return resolved;
		}
	}
	return resolveExtensionBareRequire(specifier, importerPath);
}

/**
 * Resolve the CommonJS graph specifiers that cannot resolve from the bridge's
 * generated function: bare `require()` calls and, for graph-owned CommonJS
 * sources, import specifiers. Resolved targets are retained for synchronous
 * lazy hydration after load-time source caches clear.
 */
async function collectExtensionSpecifierReplacements(
	references: readonly ExtensionSpecifierReference[],
	importerPath: string,
	rewriteImports: boolean,
	sources?: ExtensionGraphSources,
): Promise<Array<ExtensionSpecifierReference & { replacement: string }>> {
	const resolvedSpecifierTargets = new Map<string, string>();
	const replacements: Array<ExtensionSpecifierReference & { replacement: string }> = [];
	for (const reference of references) {
		let resolved: string | null = null;
		if (reference.kind === "require") {
			resolved = await resolveExtensionCommonJsRequire(reference.specifier, importerPath, sources);
		} else if (rewriteImports) {
			if (reference.specifier.startsWith(".")) {
				const dir = path.dirname(importerPath);
				const candidate = sources
					? sources.resolveRelativeImport(reference.specifier, dir)
					: Bun.resolveSync(reference.specifier, dir);
				resolved = hasSourceModuleExtension(candidate) ? await realpathOrSelf(candidate) : null;
			} else if (reference.specifier.startsWith("#")) {
				resolved = packageImportPath(
					reference.specifier,
					await resolvePackageImportSpecifier(reference.specifier, importerPath),
				);
			} else {
				resolved = await resolveExtensionBareDependency(reference.specifier, importerPath);
			}
		}
		if (!resolved) continue;
		const replacement = stripWindowsExtendedLengthPathPrefix(resolved).replaceAll("\\", "/");
		resolvedSpecifierTargets.set(`${reference.kind}\0${reference.specifier}`, replacement);
		replacements.push({ ...reference, replacement });
	}
	extensionSynchronousSpecifierTargets.set(importerPath, resolvedSpecifierTargets);
	return replacements;
}

function rewriteExtensionSpecifiersFromCache(source: string, importerPath: string): string {
	const resolvedSpecifierTargets = extensionSynchronousSpecifierTargets.get(importerPath);
	if (!resolvedSpecifierTargets || resolvedSpecifierTargets.size === 0) {
		return source;
	}
	const replacements: Array<ExtensionSpecifierReference & { replacement: string }> = [];
	for (const reference of getExtensionSourceAnalysis(source, importerPath).references) {
		const replacement = resolvedSpecifierTargets.get(`${reference.kind}\0${reference.specifier}`);
		if (replacement) {
			replacements.push({ ...reference, replacement });
		}
	}
	return applySourceEdits(source, replacements.map(toSpecifierEdit));
}

/**
 * Whether a module's source contains a bare require that resolves to a native
 * `.node` addon — i.e. a napi-rs style loader that must be hooked into the
 * extension graph so {@link collectExtensionSpecifierReplacements} can pin its
 * platform-package requires to absolute paths.
 */
async function moduleRequiresNativeAddon(sources: ExtensionGraphSources, modulePath: string): Promise<boolean> {
	const cached = nativeAddonRequireScanCache.get(modulePath);
	if (cached) return cached;

	const promise = moduleRequiresNativeAddonUncached(sources, modulePath);
	nativeAddonRequireScanCache.set(modulePath, promise);
	return promise;
}

async function moduleRequiresNativeAddonUncached(sources: ExtensionGraphSources, modulePath: string): Promise<boolean> {
	try {
		await sources.read(modulePath);
	} catch {
		return false;
	}
	for (const reference of (await sources.analyze(modulePath)).references) {
		if (reference.kind === "require" && (await resolveExtensionNativeAddon(reference.specifier, modulePath))) {
			return true;
		}
	}
	return false;
}

// Source modules in an extension graph are discovered from parsed static,
// dynamic, re-export, and direct CommonJS require specifiers. Parsing keeps
// import-looking text in strings, templates, regex literals, and comments out
// of dependency resolution.

// Extension source realpaths already covered by an installed load-time hook for
// each entry. `Bun.plugin()` registrations are process-global and permanent, so
// reloads install supplemental hooks only for modules added to the graph since
// the previous load.
const extensionGraphHookModules = new Map<string, Set<string>>();
const extensionGraphCacheBustResolvedImportModules = new Map<string, Set<string>>();
const commonJsFallbackModulePaths = new Map<string, string>();
const extensionSynchronousSpecifierTargets = new Map<string, Map<string, string>>();
const synchronousModuleSources = new Map<string, string>();
const commonJsGraphModulePaths = new Set<string>();
const COMMONJS_REQUIRE_GLOBAL = "__ompLegacyPiRequireGraphModule";
const commonJsModuleDefinitions = new Map<string, { source: string; filename: string; dirname: string }>();
const commonJsModuleCache = new Map<
	string,
	{
		exports: unknown;
		filename: string;
		id: string;
		path: string;
		require: NodeJS.Require;
		loaded: boolean;
	}
>();
const commonJsTypeScriptTranspiler = new Bun.Transpiler({ loader: "ts" });

/**
 * Node-compatible `require.cache` for graph-owned CommonJS: Bun's process-wide
 * cache without its ES module entries.
 *
 * Bun also lists ES modules there, and deleting one of those keys drops the
 * module from the ES module registry: assigning the entry back does not restore
 * it. Packages that clear the cache to load a fresh copy (`stealthy-require`,
 * used by `request-promise`) then make the next dynamic import re-evaluate host
 * modules, splitting singletons such as `settings` between two copies (#15799).
 * Node's cache holds only CommonJS modules, so hiding the ES module entries
 * keeps such packages working without unloading the host.
 */
let commonJsRequireCache: NodeJS.Dict<NodeJS.Module> | undefined;

function getCommonJsRequireCache(cache: NodeJS.Dict<NodeJS.Module>): NodeJS.Dict<NodeJS.Module> {
	if (commonJsRequireCache) return commonJsRequireCache;
	// An ES module's cache entry exposes its namespace object as `exports`.
	const hides = (key: string | symbol): boolean =>
		typeof key === "string" && Object.prototype.toString.call(cache[key]?.exports) === "[object Module]";
	commonJsRequireCache = new Proxy(cache, {
		get: (target, key, receiver) => (hides(key) ? undefined : Reflect.get(target, key, receiver)),
		has: (target, key) => !hides(key) && Reflect.has(target, key),
		ownKeys: target => Reflect.ownKeys(target).filter(key => !hides(key)),
		getOwnPropertyDescriptor: (target, key) =>
			hides(key) ? undefined : Reflect.getOwnPropertyDescriptor(target, key),
		deleteProperty: (target, key) => hides(key) || Reflect.deleteProperty(target, key),
	});
	return commonJsRequireCache;
}

function evaluateGraphCommonJs(modulePath: string): unknown {
	const cached = commonJsModuleCache.get(modulePath);
	if (cached) {
		return cached.exports;
	}
	let definition = commonJsModuleDefinitions.get(modulePath);
	if (!definition && commonJsGraphModulePaths.has(modulePath)) {
		const targetPath = commonJsFallbackModulePaths.get(modulePath) ?? modulePath;
		const source = rewriteExtensionSpecifiersFromCache(fs.readFileSync(targetPath, "utf8"), modulePath);
		prepareGraphCommonJsDefinition(modulePath, source, targetPath);
		definition = commonJsModuleDefinitions.get(modulePath);
	}
	if (!definition) {
		throw new Error(`Missing graph-owned CommonJS definition: ${modulePath}`);
	}

	const nativeRequire = createRequire(definition.filename);
	const module = {
		exports: {},
		filename: definition.filename,
		id: definition.filename,
		path: definition.dirname,
		require: nativeRequire,
		loaded: false,
	};
	commonJsModuleCache.set(modulePath, module);
	const graphRequire: NodeJS.Require = Object.assign(
		(specifier: string) => {
			if (isBundledVirtualSpecifier(specifier)) {
				const moduleKey = specifier.slice(BUNDLED_VIRTUAL_SCHEME.length);
				const bundledModule = loadedBundledModules[moduleKey];
				if (!bundledModule) {
					throw new Error(`Missing bundled CommonJS host module: ${moduleKey}`);
				}
				return bundledModule;
			}
			const resolved = nativeRequire.resolve(specifier);
			let graphPath = resolved;
			try {
				graphPath = fs.realpathSync(resolved);
			} catch {
				// Builtins and virtual modules have no filesystem realpath.
			}
			return commonJsGraphModulePaths.has(graphPath) ? evaluateGraphCommonJs(graphPath) : nativeRequire(specifier);
		},
		{
			resolve: nativeRequire.resolve,
			cache: getCommonJsRequireCache(nativeRequire.cache),
			extensions: nativeRequire.extensions,
			main: nativeRequire.main,
		},
	);
	module.require = graphRequire;
	const execute = new Function("exports", "require", "module", "__filename", "__dirname", definition.source);
	try {
		execute.call(module.exports, module.exports, graphRequire, module, definition.filename, definition.dirname);
		module.loaded = true;
		return module.exports;
	} catch (error) {
		commonJsModuleCache.delete(modulePath);
		throw error;
	}
}

/**
 * Register {@link evaluateGraphCommonJs} as the graph-owned CommonJS require
 * bridge on `globalThis`, first-wins.
 *
 * On source-link installs the `@(scope)/pi-coding-agent` root shim is served
 * from `src/`, so an extension import can evaluate a second instance of this
 * module with empty graph state. An unconditional set would let that empty
 * instance clobber the host bundle's populated bridge and break transitive
 * CommonJS resolution (#6449); guarding preserves the first (host-owned)
 * registration. Idempotent: a subsequent call with a value already present is a
 * no-op.
 */
export function ensureGraphCommonJsRequireRegistered(): void {
	if (!Reflect.get(globalThis, COMMONJS_REQUIRE_GLOBAL)) {
		Reflect.set(globalThis, COMMONJS_REQUIRE_GLOBAL, evaluateGraphCommonJs);
	}
}

ensureGraphCommonJsRequireRegistered();

declare global {
	/**
	 * Process-wide load counts per entry realpath, behind {@link nextLegacyPiLoadTag}.
	 * Kept on `globalThis` for the reason {@link ensureGraphCommonJsRequireRegistered}
	 * is: a second instance of this module must continue the host's counts, or it
	 * would reissue a tag the host already used and get the host's evaluated graph.
	 */
	var __ompLegacyPiLoadCounts: Map<string, number> | undefined;
}

/**
 * Build the `?mtime=` tag for one {@link loadLegacyPiModule} call: the entry
 * path's hash followed by how many times this process has loaded that entry.
 *
 * Every call in a process gets a tag no earlier call used, so Bun evaluates the
 * graph again and picks up edits. The tag never reads the clock: a new process
 * that loads unchanged files emits the same rewritten sources, so Bun's runtime
 * transpiler cache, which is keyed by source text and never evicted, serves them
 * instead of storing another copy of every rewritten module on each launch.
 */
function nextLegacyPiLoadTag(entryRealPath: string): string {
	const counts = (globalThis.__ompLegacyPiLoadCounts ??= new Map<string, number>());
	const count = (counts.get(entryRealPath) ?? 0) + 1;
	counts.set(entryRealPath, count);
	// The fixed-width hash keeps the tag digits-only (the graph hooks match
	// `\?mtime=\d+`) and unambiguous, and keeps one entry's graph apart from
	// another's when both import the same file.
	return `${Bun.hash(entryRealPath).toString().padStart(20, "0")}${count}`;
}

/** Resolve symlinks in a path, falling back to the input if realpath fails. */
async function realpathOrSelf(p: string): Promise<string> {
	const cached = realpathCache.get(p);
	if (cached) return cached;

	const promise = realpathOrSelfUncached(p);
	realpathCache.set(p, promise);
	return promise;
}

async function realpathOrSelfUncached(p: string): Promise<string> {
	try {
		return await fs.promises.realpath(p);
	} catch {
		return p;
	}
}

interface ExtensionModuleGraph {
	readonly modules: Map<string, string>;
	readonly cacheBustResolvedImportModules: Set<string>;
	readonly commonJsPaths: Set<string>;
	readonly synchronousSourcePaths: Set<string>;
}

/**
 * Walk the extension's import graph starting at `entryRealPath`, returning the
 * realpath of every reachable source module OMP must rewrite at load time.
 * Relative imports, package `imports` aliases, and ESM bare dependencies are
 * graph-owned recursively because compiled Bun cannot resolve runtime
 * `node_modules` from those modules. Graph-owned CommonJS modules also own
 * their relative and bare CommonJS descendants, which are evaluated by the
 * synchronous bridge. Resolved ESM imports inside third-party dependencies
 * omit the reload tag so their importer paths stay query-free.
 */
/**
 * True when source text contains an `import(...)` or `require(...)` whose
 * argument is not a single quoted string literal (including template literals,
 * string concatenation like `import("@mariozechner/pi-ai/" + sub)`, comments
 * around the parens, or variables) and may therefore reach the synchronous
 * `onResolve` hook at runtime.
 */
function sourceMayTriggerSyncLegacyResolve(source: string): boolean {
	return (
		/\bcreateRequire\b/.test(source) ||
		/\b(?:import|require)(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|$))*\((?!(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|$))*(?:"[^"\\\r\n]*"|'[^'\\\r\n]*')(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|$))*\))/.test(
			source,
		)
	);
}

async function collectExtensionModules(
	entryRealPath: string,
	sources: ExtensionGraphSources,
): Promise<ExtensionModuleGraph> {
	const modules = new Map<string, string>();
	const commonJsPaths = new Set<string>();
	const synchronousSourcePaths = new Set<string>();
	let needsLegacyPiOverrides = false;
	const queuedCacheBustResolvedImports = new Map<string, boolean>([[entryRealPath, true]]);
	const queuedModuleKinds = new Map<string, ExtensionModuleKind>([[entryRealPath, "esm"]]);
	const queuedEsmBranchPaths = new Set<string>();
	const queue: Array<{
		file: string;
		cacheBustResolvedImports: boolean;
		moduleKind?: ExtensionModuleKind;
		esmBranch?: boolean;
	}> = [{ file: entryRealPath, cacheBustResolvedImports: true, moduleKind: "esm" }];
	while (queue.length > 0) {
		const item = queue.pop();
		if (!item) {
			continue;
		}
		const file = item.file;
		const cacheBustResolvedImports = queuedCacheBustResolvedImports.get(file) ?? item.cacheBustResolvedImports;
		const inheritedModuleKind = queuedModuleKinds.get(file) ?? item.moduleKind;
		const esmBranch = queuedEsmBranchPaths.has(file) || item.esmBranch === true;
		if (modules.has(file)) {
			continue;
		}
		let source: string;
		try {
			source = await sources.read(file);
		} catch {
			continue;
		}
		modules.set(file, source);
		// Tools often use only their injected API. Bun will compile this entry;
		// there are no edges for the graph walker or rewriter to prepare.
		if (sources.isPlainLeafEntry(file, source)) continue;
		if (!needsLegacyPiOverrides && sourceMayTriggerSyncLegacyResolve(source)) {
			needsLegacyPiOverrides = true;
		}
		const analysis = await sources.analyze(file);
		if (
			!needsLegacyPiOverrides &&
			analysis.jsxImportSources.some(pragma => remapLegacyPiSpecifier(pragma.specifier) !== null)
		) {
			needsLegacyPiOverrides = true;
		}
		const sourceIsCommonJs = await isGraphOwnedCommonJsModule(
			sources,
			file,
			entryRealPath,
			analysis.sourceType,
			inheritedModuleKind,
		);
		if (sourceIsCommonJs) {
			commonJsPaths.add(file);
			commonJsGraphModulePaths.add(file);
		}
		const dir = path.dirname(file);
		const references = analysis.references;
		for (const reference of references) {
			const specifier = reference.specifier;
			if (!needsLegacyPiOverrides && remapLegacyPiSpecifier(specifier) !== null) {
				needsLegacyPiOverrides = true;
			}
			assertNoPiTuiImport(specifier, file);
			try {
				let resolved: string | null = null;
				let nextCacheBustResolvedImports = cacheBustResolvedImports;
				let resolvedModuleKind: ExtensionModuleKind | undefined;
				let resolvedEsmBranch = false;
				let requiresNativeAddonRewrite = false;
				let requiresSynchronousSourceHook = false;
				let synchronousSourceUpgraded = false;
				const isRequired = reference.kind === "require";
				// A relative or `#` package-import target in the extension's own sources.
				let localCandidate: string | null = null;
				if (specifier.startsWith(".")) {
					const candidate = isRequired
						? await sources.resolveRelativeRequire(specifier, file)
						: sources.resolveRelativeImport(specifier, dir);
					if (candidate && hasSourceModuleExtension(candidate)) localCandidate = candidate;
				} else if (specifier.startsWith("#")) {
					localCandidate = packageImportPath(specifier, await resolvePackageImportSpecifier(specifier, file));
				} else if (
					isBareExtensionDependencySpecifier(specifier) &&
					!remapLegacyPiSpecifier(specifier) &&
					specifier !== "typebox" &&
					specifier !== "@sinclair/typebox"
				) {
					const dependencyEntry = isRequired
						? await resolveExtensionBareRequire(specifier, file)
						: await resolveExtensionBareDependency(specifier, file);
					const isHookableEntry = Boolean(dependencyEntry && hasSourceModuleExtension(dependencyEntry));
					const selectedEsmBranch =
						!isRequired &&
						isHookableEntry &&
						dependencyEntry !== null &&
						(await isSelectedNoTypeEsmPackageBranch(specifier, file, dependencyEntry));
					const inheritedTargetKind = isRequired
						? sourceIsCommonJs
							? "commonjs"
							: undefined
						: selectedEsmBranch
							? "esm"
							: undefined;
					const isCommonJsEntry =
						isHookableEntry && dependencyEntry
							? await isCommonJsModulePath(sources, dependencyEntry, undefined, inheritedTargetKind)
							: false;
					if (isHookableEntry && dependencyEntry) {
						// Both bare resolvers already canonicalized the package target.
						if (!isRequired || sourceIsCommonJs || !isCommonJsEntry) {
							resolved = dependencyEntry;
							requiresSynchronousSourceHook = isRequired && !isCommonJsEntry;
						} else {
							requiresNativeAddonRewrite = await moduleRequiresNativeAddon(sources, dependencyEntry);
							if (requiresNativeAddonRewrite) resolved = dependencyEntry;
							else needsLegacyPiOverrides = true;
						}
					}
					if (resolved) {
						resolvedModuleKind = isCommonJsEntry ? "commonjs" : "esm";
						resolvedEsmBranch = selectedEsmBranch && !isCommonJsEntry;
					}
					nextCacheBustResolvedImports = false;
				}
				if (localCandidate) {
					const inheritedTargetKind = isRequired
						? sourceIsCommonJs
							? "commonjs"
							: undefined
						: sourceIsCommonJs
							? "commonjs"
							: esmBranch
								? "esm"
								: undefined;
					const targetIsCommonJs = await isCommonJsModulePath(
						sources,
						localCandidate,
						undefined,
						inheritedTargetKind,
					);
					const isCommonJsDescendant = isRequired && sourceIsCommonJs && targetIsCommonJs;
					requiresNativeAddonRewrite =
						isRequired && !isCommonJsDescendant && (await moduleRequiresNativeAddon(sources, localCandidate));
					if (!isRequired || isCommonJsDescendant || requiresNativeAddonRewrite || !targetIsCommonJs) {
						// The manual require resolver already returns the realpath; package-import targets are final.
						resolved =
							isRequired || !specifier.startsWith(".") ? localCandidate : await realpathOrSelf(localCandidate);
						resolvedModuleKind = targetIsCommonJs ? "commonjs" : "esm";
						resolvedEsmBranch = !targetIsCommonJs && esmBranch;
						requiresSynchronousSourceHook = isRequired && !targetIsCommonJs;
					} else {
						needsLegacyPiOverrides = true;
					}
				}
				if (
					resolved &&
					(requiresNativeAddonRewrite ||
						requiresSynchronousSourceHook ||
						(synchronousSourcePaths.has(file) && resolvedModuleKind === "esm"))
				) {
					synchronousSourceUpgraded = !synchronousSourcePaths.has(resolved);
					synchronousSourcePaths.add(resolved);
				}
				if (resolved) {
					const queuedCacheBust = queuedCacheBustResolvedImports.get(resolved) ?? false;
					const mergedCacheBust = queuedCacheBust || nextCacheBustResolvedImports;
					queuedCacheBustResolvedImports.set(resolved, mergedCacheBust);
					const queuedModuleKind = queuedModuleKinds.get(resolved);
					const mergedEsmBranch = queuedEsmBranchPaths.has(resolved) || resolvedEsmBranch;
					const mergedModuleKind =
						queuedModuleKind && resolvedModuleKind && queuedModuleKind !== resolvedModuleKind
							? mergedEsmBranch
								? "esm"
								: "commonjs"
							: (queuedModuleKind ?? resolvedModuleKind);
					if (mergedModuleKind) {
						queuedModuleKinds.set(resolved, mergedModuleKind);
					}
					if (mergedEsmBranch) {
						queuedEsmBranchPaths.add(resolved);
					}
					if (modules.has(resolved) && (queuedModuleKind !== mergedModuleKind || synchronousSourceUpgraded)) {
						modules.delete(resolved);
						commonJsPaths.delete(resolved);
					}
					if (!modules.has(resolved)) {
						queue.push({
							file: resolved,
							cacheBustResolvedImports: mergedCacheBust,
							moduleKind: mergedModuleKind,
							esmBranch: resolvedEsmBranch,
						});
					}
				}
			} catch {
				// Unresolvable import (e.g. a type-only path); skip it.
			}
		}
	}
	if (needsLegacyPiOverrides) {
		await ensureLegacyPiOverridesReady();
	}
	for (const [modulePath, source] of modules) {
		if (commonJsPaths.has(modulePath)) {
			const { references } = await sources.analyze(modulePath);
			const replacements = await collectExtensionSpecifierReplacements(references, modulePath, true, sources);
			modules.set(modulePath, applySourceEdits(source, replacements.map(toSpecifierEdit)));
		} else if (synchronousSourcePaths.has(modulePath)) {
			modules.set(modulePath, await rewriteLegacyExtensionSource(source, modulePath, null, null, sources));
		}
	}
	return {
		modules,
		commonJsPaths,
		synchronousSourcePaths,
		cacheBustResolvedImportModules: new Set(
			[...queuedCacheBustResolvedImports]
				.filter(([modulePath, enabled]) => enabled && modules.has(modulePath))
				.map(([modulePath]) => modulePath),
		),
	};
}

/** Test seam for compiled-binary dependency graph discovery and rewriting. */
export async function __collectLegacyPiExtensionSourcesForTests(
	entryPath: string,
): Promise<ReadonlyMap<string, string>> {
	const entryRealPath = await realpathOrSelf(path.resolve(entryPath));
	const graph = await collectExtensionModules(entryRealPath, new ExtensionGraphSources());
	return graph.modules;
}

/**
 * Register executable source with the shared CommonJS evaluator, which gives
 * ESM imports and sibling `require()` calls the same `module.exports` value and
 * cycle-aware cache.
 */
function prepareGraphCommonJsDefinition(modulePath: string, source: string, targetPath = modulePath): void {
	let commonJsSource = source;
	if (commonJsSource.startsWith("#!")) {
		const firstLineEnd = commonJsSource.indexOf("\n");
		commonJsSource = firstLineEnd === -1 ? "" : commonJsSource.slice(firstLineEnd + 1);
	}

	const executableSource = targetPath.endsWith(".cts")
		? commonJsTypeScriptTranspiler.transformSync(commonJsSource)
		: commonJsSource;
	commonJsModuleDefinitions.set(modulePath, {
		source: executableSource,
		filename: targetPath,
		dirname: path.dirname(targetPath),
	});
	commonJsModuleCache.delete(modulePath);
}

/**
 * Linkedom's canvas bridge uses its bundled fallback because OMP does not ship
 * native canvas.
 */
async function prepareGraphCommonJsModule(modulePath: string, source: string): Promise<void> {
	const packageRoot = await findPackageRoot(modulePath);
	const manifest = packageRoot ? await readPackageManifest(packageRoot) : null;
	const packageRelativePath = packageRoot ? path.relative(packageRoot, modulePath).split(path.sep).join("/") : null;
	let targetPath = modulePath;
	let executableSource = source;
	if (packageRoot && manifest?.name === "linkedom" && packageRelativePath === "commonjs/canvas.cjs") {
		targetPath = path.join(packageRoot, "commonjs", "canvas-shim.cjs");
		commonJsFallbackModulePaths.set(modulePath, targetPath);
		executableSource = await Bun.file(targetPath).text();
	}
	prepareGraphCommonJsDefinition(modulePath, executableSource, targetPath);
}

/**
 * Registers a process-global `onLoad` hook for exactly `paths` (with or without
 * a `?mtime=` cache-bust query), named uniquely per entry, hook kind and path set.
 */
function registerGraphLoadHook(
	entryRealPath: string,
	kind: string,
	paths: readonly string[],
	onLoad: OnLoadCallback,
): void {
	const alternation = paths.map(value => RegExp.escape(value)).join("|");
	const filter = new RegExp(`^(?:${alternation})(?:\\?mtime=\\d+)?$`);
	const hookId = Bun.hash(`${entryRealPath}\0${kind}\0${paths.join("\0")}`).toString(36);
	Bun.plugin({
		name: `omp:legacy-pi-ext:${hookId}`,
		setup(build) {
			build.onLoad({ filter, namespace: "file" }, onLoad);
		},
	});
}

/**
 * Install exact-path load hooks for the current extension graph. ESM/TS source
 * retains the async rewrite path. Graph-owned CommonJS modules use Bun's
 * synchronous object loader backed by the shared evaluator; native-addon
 * loaders stay synchronous because Bun rejects `require()` targets backed by
 * async `onLoad` callbacks.
 */
function installExtensionGraphHook(
	entryRealPath: string,
	modules: Map<string, string>,
	commonJsPaths: Set<string>,
	synchronousSourcePaths: ReadonlySet<string>,
	cacheBustResolvedImportModules: ReadonlySet<string>,
	initialSources: ExtensionGraphSources | undefined,
): () => void {
	const asyncModules = new Map<string, string>();
	for (const [modulePath, source] of modules) {
		if (commonJsPaths.has(modulePath) || synchronousSourcePaths.has(modulePath)) {
			continue;
		}
		asyncModules.set(modulePath, source);
	}

	if (asyncModules.size > 0) {
		registerGraphLoadHook(entryRealPath, "async", [...asyncModules.keys()], args => {
			const queryIndex = args.path.indexOf("?mtime=");
			const sourcePath = queryIndex >= 0 ? args.path.slice(0, queryIndex) : args.path;
			const mtimeTag = queryIndex >= 0 ? args.path.slice(queryIndex + "?mtime=".length) : null;
			// A later reload can upgrade this module to synchronous loading (a
			// new `require()` edge reaches it) without re-registering hooks:
			// this filter keeps matching and `require()` rejects async onLoad
			// results, so serve the pre-rewritten synchronous source inline.
			// `ensureExtensionGraphHook` refreshes it on every (re)load.
			const synchronousSource = synchronousModuleSources.get(sourcePath);
			if (synchronousSource !== undefined) {
				return { contents: synchronousSource, loader: getLoader(sourcePath) };
			}
			const cached = asyncModules.get(sourcePath);
			const sources = cached === undefined ? undefined : initialSources;
			const resolvedImportMtimeTag = cacheBustResolvedImportModules.has(sourcePath) ? mtimeTag : null;
			return (async () => {
				let raw: string;
				if (cached !== undefined) {
					// consume-once: preserves ?mtime edit-pickup for re-imports
					asyncModules.delete(sourcePath);
					raw = cached;
				} else {
					raw = await Bun.file(sourcePath).text();
				}
				return {
					contents: await rewriteLegacyExtensionSource(raw, sourcePath, mtimeTag, resolvedImportMtimeTag, sources),
					loader: getLoader(sourcePath),
				};
			})();
		});
	}

	if (commonJsPaths.size > 0) {
		registerGraphLoadHook(entryRealPath, "commonjs", [...commonJsPaths], args => {
			const queryIndex = args.path.indexOf("?mtime=");
			const sourcePath = queryIndex >= 0 ? args.path.slice(0, queryIndex) : args.path;
			const moduleExports = evaluateGraphCommonJs(sourcePath);
			const moduleNamespace: Record<string, unknown> = Object.create(null);
			moduleNamespace.default = moduleExports;
			if ((typeof moduleExports === "object" && moduleExports !== null) || typeof moduleExports === "function") {
				for (const key of Object.getOwnPropertyNames(moduleExports)) {
					if (key !== "default") {
						moduleNamespace[key] = Reflect.get(moduleExports, key);
					}
				}
			}
			return { exports: moduleNamespace, loader: "object" };
		});
	}

	if (synchronousSourcePaths.size > 0) {
		registerGraphLoadHook(entryRealPath, "sync-source", [...synchronousSourcePaths], args => {
			const queryIndex = args.path.indexOf("?mtime=");
			const sourcePath = queryIndex >= 0 ? args.path.slice(0, queryIndex) : args.path;
			const source = synchronousModuleSources.get(sourcePath);
			if (source === undefined) {
				throw new Error(`Missing pre-rewritten synchronous extension source: ${sourcePath}`);
			}
			return { contents: source, loader: getLoader(sourcePath) };
		});
	}
	return () => {
		asyncModules.clear();
		// The permanent hook must neither retain the walk nor reuse it on a late import.
		initialSources = undefined;
	};
}

/**
 * Ensure every currently reachable extension source module has a load-time
 * rewrite hook. The entry graph can grow across reloads, so each call collects
 * the current graph and registers hooks for paths not covered by earlier loads.
 *
 * Returns a clearable handle to drop cached sources that weren't consumed
 * during the initial load; `undefined` when no new modules were discovered.
 */
async function ensureExtensionGraphHook(
	entryRealPath: string,
	reload: boolean,
): Promise<{ clear(): void } | undefined> {
	// The CommonJS bridge still needs its definitions even when there are no edges.
	const plainEntry = reload || /\.(?:cjs|cts)$/i.test(entryRealPath) ? undefined : entryRealPath;
	const sources = new ExtensionGraphSources(plainEntry);
	const {
		modules: currentModules,
		commonJsPaths,
		cacheBustResolvedImportModules: discoveredCacheBustModules,
		synchronousSourcePaths,
	} = await collectExtensionModules(entryRealPath, sources);
	let cacheBustResolvedImportModules = extensionGraphCacheBustResolvedImportModules.get(entryRealPath);
	if (!cacheBustResolvedImportModules) {
		cacheBustResolvedImportModules = new Set<string>();
		extensionGraphCacheBustResolvedImportModules.set(entryRealPath, cacheBustResolvedImportModules);
	}
	for (const modulePath of discoveredCacheBustModules) {
		cacheBustResolvedImportModules.add(modulePath);
	}
	for (const [modulePath, source] of currentModules) {
		if (commonJsPaths.has(modulePath)) {
			await prepareGraphCommonJsModule(modulePath, source);
		}
		if (synchronousSourcePaths.has(modulePath)) {
			synchronousModuleSources.set(modulePath, source);
		} else if (synchronousModuleSources.has(modulePath)) {
			// The path lost its require() edges on this walk, but the permanent
			// hooks installed while it was synchronous still serve it from this
			// map — keep the pre-rewritten bytes fresh instead of serving the
			// stale snapshot from the walk that flagged it.
			synchronousModuleSources.set(modulePath, await rewriteLegacyExtensionSource(source, modulePath));
		}
	}
	let hookedModules = extensionGraphHookModules.get(entryRealPath);
	if (!hookedModules) {
		hookedModules = new Set<string>();
		extensionGraphHookModules.set(entryRealPath, hookedModules);
	}

	const pendingModules = new Map<string, string>();
	const pendingCommonJsPaths = new Set<string>();
	const pendingSynchronousSourcePaths = new Set<string>();
	for (const [modulePath, source] of currentModules) {
		if (!hookedModules.has(modulePath)) {
			pendingModules.set(modulePath, source);
			if (commonJsPaths.has(modulePath)) {
				pendingCommonJsPaths.add(modulePath);
			}
			if (synchronousSourcePaths.has(modulePath)) {
				pendingSynchronousSourcePaths.add(modulePath);
			}
		}
	}
	if (pendingModules.size === 0 && commonJsPaths.size === 0) {
		return undefined;
	}

	let clearInitialSources: (() => void) | undefined;
	if (pendingModules.size > 0) {
		clearInitialSources = installExtensionGraphHook(
			entryRealPath,
			pendingModules,
			pendingCommonJsPaths,
			pendingSynchronousSourcePaths,
			cacheBustResolvedImportModules,
			sources,
		);
		for (const modulePath of pendingModules.keys()) {
			hookedModules.add(modulePath);
		}
	}
	return {
		clear() {
			clearInitialSources?.();
			for (const modulePath of commonJsPaths) {
				commonJsModuleDefinitions.delete(modulePath);
				commonJsModuleCache.delete(modulePath);
			}
		},
	};
}

// Plain-path imports are shared by Bun. Share the loader work as well, keyed
// by that same identity (never cache reload-tagged evaluations or failures).
const plainModuleLoads = new Map<string, Promise<unknown>>();

/**
 * Load a legacy Pi extension module from its real on-disk location.
 *
 * The extension runs in place, so its `import.meta.url` is the real source file
 * and `__dirname`-relative `readFileSync` asset loads (HTML/CSS bundled next to
 * the entry) resolve exactly as they do under the original Pi runtime — no
 * temp-directory mirroring and no asset copying. Graph-scoped `onLoad` hooks
 * rewrite ESM/TS sources and expose evaluated CommonJS namespaces directly.
 *
 * Each call re-evaluates the module graph so an edited extension is picked up
 * (`reload`, the default). With `reload: false` the entry and its relative
 * imports keep their plain paths, so Bun evaluates them once per process and
 * every importer shares them, as a native `import()` would.
 */
export async function loadLegacyPiModule(resolvedPath: string, options: { reload?: boolean } = {}): Promise<unknown> {
	// Bun reports the realpath of a loaded module to `onLoad` and exposes it as
	// `import.meta.url`. Resolve symlinks here too (macOS `/var`→`/private/var`,
	// `bun link`/pnpm installs) so the rewrite filter matches the path Bun
	// actually hands the hook.
	const entryRealPath = await realpathOrSelf(path.resolve(resolvedPath));
	if (options.reload !== false) return importLegacyPiModule(entryRealPath, true);
	let load = plainModuleLoads.get(entryRealPath);
	if (!load) {
		load = importLegacyPiModule(entryRealPath, false).catch(error => {
			plainModuleLoads.delete(entryRealPath);
			throw error;
		});
		plainModuleLoads.set(entryRealPath, load);
	}
	return load;
}

async function importLegacyPiModule(entryRealPath: string, reload: boolean): Promise<unknown> {
	const pendingSources = await logger.time("prepareModule", async () => {
		// The entry is imported by its real path, so that is the one Bun must read.
		if (!isBundledVirtualSpecifier(entryRealPath)) await assertBunCanImport(entryRealPath);
		return ensureExtensionGraphHook(entryRealPath, reload);
	});
	try {
		// Dynamic import is required: legacy extension entry paths are user/plugin supplied at runtime.
		// Use the raw filesystem path so Bun keys the `?mtime` suffix as part of
		// the module identity (on Windows too); Bun ignores query strings on
		// `file://` specifiers, which would serve stale edited source.
		const entrySpecifier = isBundledVirtualSpecifier(entryRealPath)
			? toImportSpecifier(entryRealPath)
			: stripWindowsExtendedLengthPathPrefix(entryRealPath);
		const specifier = reload ? `${entrySpecifier}?mtime=${nextLegacyPiLoadTag(entryRealPath)}` : entrySpecifier;
		return await logger.time("importModule", () => import(specifier));
	} finally {
		// Drop whatever the initial import didn't consume: graph modules only
		// reached by lazy dynamic imports must be read from disk at their actual
		// import time, not served from this load-time snapshot.
		pendingSources?.clear();
	}
}

function getLoader(path: string): "js" | "jsx" | "ts" | "tsx" {
	if (path.endsWith(".tsx")) {
		return "tsx";
	}
	if (path.endsWith(".jsx")) {
		return "jsx";
	}
	if (path.endsWith(".ts") || path.endsWith(".mts") || path.endsWith(".cts")) {
		return "ts";
	}
	return "js";
}

// Set while `resolveLegacyPiSpecifier` is resolving. Every `Bun.resolveSync`
// below targets a specifier this same hook matches, so Bun re-enters the hook
// synchronously; the nested call must decline or it recurses.
let isResolvingLegacyPiSpecifier = false;

function resolveLegacyPiSpecifier(args: { path: string; importer: string }): LegacyPiResolveResult | undefined {
	// A nested call comes from our own `Bun.resolveSync`: decline so Bun resolves
	// natively from the directory that call chose (the host location first, so
	// canonical imports keep landing on the host copy, not a plugin-local one).
	if (isResolvingLegacyPiSpecifier) {
		return undefined;
	}
	const remappedSpecifier = remapLegacyPiSpecifier(args.path);
	if (!remappedSpecifier) {
		return undefined;
	}

	isResolvingLegacyPiSpecifier = true;
	try {
		const resolved = resolveRemappedLegacyPiSpecifier(remappedSpecifier, args);
		// A canonical specifier that remaps to itself and already resolves to the
		// same host file from its importer (host code, e.g. `/login` requiring
		// `@oh-my-pi/pi-ai/index.js`) has nothing to rewrite: decline and let Bun
		// resolve it natively. Answering it anyway breaks `require()` on Bun
		// 1.3.x, which reads the returned path back as `file:<path>` and, on
		// source-link/dev installs, recurses into `NameTooLong reading
		// "file:file:…"` (#12293). Importers whose native resolution differs (a
		// plugin-local copy) still get the host path.
		if (resolved && !resolved.namespace && remappedSpecifier === args.path) {
			try {
				if (Bun.resolveSync(args.path, path.dirname(args.importer)) === resolved.path) {
					return undefined;
				}
			} catch {
				// Unresolvable from the importer: keep the host answer.
			}
		}
		return resolved;
	} finally {
		isResolvingLegacyPiSpecifier = false;
	}
}

function resolveRemappedLegacyPiSpecifier(
	remappedSpecifier: string,
	args: { path: string; importer: string },
): LegacyPiResolveResult | undefined {
	// Primary: resolve the canonical @oh-my-pi/* specifier from the host binary
	// location. Works in dev mode and in source-link installs.
	try {
		return toLegacyPiResolveResult(resolveCanonicalPiSpecifier(remappedSpecifier));
	} catch {
		// Fallback for compiled binary mode: the bundled packages live inside
		// /$bunfs/root and aren't reachable by filesystem resolution. Prefer the
		// canonical specifier against the importing file's directory when the
		// plugin installed @oh-my-pi peer deps, then try the original legacy
		// specifier for plugins that still vendor only @mariozechner or
		// @earendil-works peer deps.
		const importerDir = path.dirname(args.importer);
		try {
			return toLegacyPiResolveResult(Bun.resolveSync(remappedSpecifier, importerDir));
		} catch {
			try {
				return toLegacyPiResolveResult(Bun.resolveSync(args.path, importerDir));
			} catch {
				return undefined;
			}
		}
	}
}

function resolveTypeBoxSpecifier(): LegacyPiResolveResult | undefined {
	return TYPEBOX_SHIM_PATH ? toLegacyPiResolveResult(TYPEBOX_SHIM_PATH) : undefined;
}

export function installLegacyPiSpecifierShim(): void {
	if (isLegacyPiSpecifierShimInstalled) {
		return;
	}
	isLegacyPiSpecifierShimInstalled = true;

	Bun.plugin({
		name: "omp:legacy-pi-shim",
		setup(build) {
			build.onResolve({ filter: LEGACY_PI_SPECIFIER_FILTER, namespace: "file" }, resolveLegacyPiSpecifier);
			build.onResolve({ filter: TYPEBOX_SPECIFIER_FILTER, namespace: "file" }, resolveTypeBoxSpecifier);
			build.onResolve({ filter: /^omp-legacy-pi-bundled:.+$/, namespace: "file" }, args =>
				resolveBundledVirtualSpecifier(args.path),
			);
			build.onResolve({ filter: /.*/, namespace: BUNDLED_VIRTUAL_NAMESPACE }, args =>
				resolveBundledVirtualSpecifier(args.path),
			);
			build.onLoad({ filter: /.*/, namespace: BUNDLED_VIRTUAL_NAMESPACE }, async args => ({
				exports: await loadBundledModule(args.path),
				loader: "object",
			}));
		},
	});
}

/** Test seam: clears the memoized canonical specifier resolutions. */
export function __resetLegacyPiResolutionCache(): void {
	clearLegacyPiResolutionCaches();
}

/** Test seam: invokes the synchronous legacy specifier resolver hook directly. */
export function __resolveLegacyPiSpecifierForTests(
	specifier: string,
	importer: string,
): LegacyPiResolveResult | undefined {
	return resolveLegacyPiSpecifier({ path: specifier, importer });
}
