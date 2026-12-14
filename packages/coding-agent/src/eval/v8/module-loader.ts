import * as os from "node:os";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { splitUrlScheme } from "../../internal-urls/url-scheme";
import { ToolError } from "../../tools/tool-errors";
import {
	assertValidV8ModuleSyntax,
	ensureBunNoMacroSupported,
	stripTypeScriptSyntax,
	transformModuleSourceSpecifiers,
} from "../js/shared/rewrite-imports";
import { getTool } from "../js/tool-bridge";
import { authorizeV8BridgeSubject, handleV8UrlRead, type V8HostBridgeOptions } from "./host-bridge";
import { isAllowedV8InternalReadUrl } from "./url-policy";
import { resolveVirtualV8Module } from "./virtual-modules";

const MAX_V8_MODULE_COUNT = 64;
const MAX_V8_MODULE_BUNDLE_BYTES = 2 * 1024 * 1024;
const NODE_OR_BUN_BUILTIN_RE =
	/^(?:node:|bun(?::|$)|(?:assert|async_hooks|buffer|child_process|cluster|console|constants|crypto|dgram|diagnostics_channel|dns|domain|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|punycode|querystring|readline|repl|stream|string_decoder|sys|timers|tls|trace_events|tty|url|util|v8|vm|wasi|worker_threads|zlib)(?:\/|$))/i;

function bunLoaderForPath(filePath: string): "js" | "jsx" | "ts" | "tsx" | "json" {
	switch (path.extname(filePath).toLowerCase()) {
		case ".ts":
		case ".mts":
		case ".cts":
			return "ts";
		case ".tsx":
			return "tsx";
		case ".jsx":
			return "jsx";
		case ".json":
			return "json";
		default:
			return "js";
	}
}

function expandHomePath(specifier: string): string {
	return specifier.startsWith("~/") ? path.join(os.homedir(), specifier.slice(2)) : specifier;
}
type ResolvedV8ModuleTarget =
	| { kind: "virtual"; key: string }
	| { kind: "file"; key: string }
	| { kind: "package"; specifier: string };

type CanonicalV8ModuleTarget =
	| { kind: "virtual"; key: string }
	| { kind: "file"; key: string }
	| { kind: "package"; key: string; specifier: string; entryPath: string };
function resolveV8ModuleTarget(specifier: string, referrer: string, cwd: string): ResolvedV8ModuleTarget {
	const trimmed = specifier.trim();
	if (!trimmed) {
		throw new ToolError("Empty module specifier in V8 sandbox.");
	}
	const virtualKey = resolveVirtualV8Module(trimmed);
	if (virtualKey) {
		return { kind: "virtual", key: virtualKey };
	}
	if (/^(?:macro|data|blob|http|https|ssh):/i.test(trimmed) || NODE_OR_BUN_BUILTIN_RE.test(trimmed)) {
		throw new ToolError(
			`Module import "${trimmed}" is not supported in V8 sandbox. Use language: "js" for Node/Bun built-ins or remote modules.`,
		);
	}
	const urlScheme = splitUrlScheme(trimmed);
	if (urlScheme) {
		if (urlScheme.scheme === "file") {
			try {
				return { kind: "file", key: Bun.fileURLToPath(trimmed) };
			} catch {
				throw new ToolError(`Invalid file:// module URL "${trimmed}".`);
			}
		}
		const policy = isAllowedV8InternalReadUrl(trimmed);
		if (!policy.allowed) {
			throw new ToolError(`Module import "${trimmed}" is not supported in V8 sandbox.`);
		}
		return { kind: "file", key: policy.normalized };
	}
	if (trimmed.startsWith("./") || trimmed.startsWith("../")) {
		if (splitUrlScheme(referrer)) {
			const refPolicy = isAllowedV8InternalReadUrl(referrer);
			if (refPolicy.allowed) {
				const refUrl = splitUrlScheme(refPolicy.normalized);
				if (refUrl) {
					const prefix = `${refUrl.scheme}://`;
					const dir = path.posix.dirname(refUrl.rest);
					const joined = path.posix.normalize(dir === "." ? trimmed : path.posix.join(dir, trimmed));
					if (joined === ".." || joined.startsWith("../")) {
						throw new ToolError(`Module import "${trimmed}" escapes ${prefix} root.`);
					}
					const resolved = `${prefix}${joined.replace(/^\.\//, "")}`;
					const resolvedPolicy = isAllowedV8InternalReadUrl(resolved);
					if (!resolvedPolicy.allowed) {
						throw new ToolError(`Module import "${trimmed}" resolved outside allowed V8 URLs.`);
					}
					return { kind: "file", key: resolvedPolicy.normalized };
				}
			}
		}
		const normalizedRef = expandHomePath(referrer);
		const baseDir = normalizedRef && path.isAbsolute(normalizedRef) ? path.dirname(normalizedRef) : cwd;
		return { kind: "file", key: path.resolve(baseDir, trimmed) };
	}
	if (path.isAbsolute(trimmed) || trimmed.startsWith("~/")) {
		return { kind: "file", key: expandHomePath(trimmed) };
	}
	// Pin bare package resolution strictly to the session cwd; never trust
	// referrer paths (which could point outside cwd or come from spoofed URLs).
	return { kind: "package", specifier: trimmed };
}

const PACKAGE_FILE_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".tsx", ".jsx", ".json"] as const;
const DISALLOWED_BUNDLE_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

const NPM_SCOPE_RE = /^@[a-z0-9._-]+$/i;
const NPM_PACKAGE_NAME_RE = /^[a-z0-9._-]+$/i;

function parseBarePackageSpecifier(specifier: string): { packageName: string; subpath: string } {
	if (specifier.includes("\0") || specifier.includes("\\")) {
		throw new ToolError(`Invalid package specifier "${specifier}" in V8 sandbox.`);
	}
	const parts = specifier.split("/");
	let packageName: string;
	let rest: string[];
	if (specifier.startsWith("@")) {
		const scope = parts[0] ?? "";
		const name = parts[1] ?? "";
		if (
			parts.length < 2 ||
			!NPM_SCOPE_RE.test(scope) ||
			!NPM_PACKAGE_NAME_RE.test(name) ||
			name === "." ||
			name === ".."
		) {
			throw new ToolError(`Invalid scoped package specifier "${specifier}" in V8 sandbox.`);
		}
		packageName = `${scope}/${name}`;
		rest = parts.slice(2);
	} else {
		const name = parts[0] ?? "";
		if (!NPM_PACKAGE_NAME_RE.test(name) || name === "." || name === "..") {
			throw new ToolError(`Invalid package specifier "${specifier}" in V8 sandbox.`);
		}
		packageName = name;
		rest = parts.slice(1);
	}
	if (rest.some(seg => seg === "" || seg === "." || seg === "..")) {
		throw new ToolError(`Invalid package specifier "${specifier}" in V8 sandbox.`);
	}
	return { packageName, subpath: rest.length > 0 ? `./${rest.join("/")}` : "." };
}

function pickPackageExportTarget(entry: unknown): string | null {
	if (typeof entry === "string") return entry;
	if (Array.isArray(entry)) {
		for (const candidate of entry) {
			const found = pickPackageExportTarget(candidate);
			if (found) return found;
		}
		return null;
	}
	if (!isRecord(entry)) return null;
	for (const condition of ["browser", "import", "module", "require", "default"]) {
		if (condition in entry) {
			const found = pickPackageExportTarget(entry[condition]);
			if (found) return found;
		}
	}
	return null;
}

function resolvePackageJsonExport(pkgJson: Record<string, unknown>, subpath: string): string | null {
	const exportsField = pkgJson.exports;
	if (exportsField !== undefined) {
		if (typeof exportsField === "string") {
			return subpath === "." ? exportsField : null;
		}
		if (isRecord(exportsField)) {
			const keys = Object.keys(exportsField);
			const hasSubpathKeys = keys.some(k => k.startsWith("."));
			if (!hasSubpathKeys) {
				return subpath === "." ? pickPackageExportTarget(exportsField) : null;
			}
			if (Object.hasOwn(exportsField, subpath)) {
				return pickPackageExportTarget(exportsField[subpath]);
			}
			const wildcardMatches: Array<{ key: string; prefix: string; suffix: string; match: string }> = [];
			for (const key of keys) {
				if (!key.startsWith(".")) continue;
				const starIndex = key.indexOf("*");
				if (starIndex === -1 || key.indexOf("*", starIndex + 1) !== -1) continue;
				const prefix = key.slice(0, starIndex);
				const suffix = key.slice(starIndex + 1);
				if (
					subpath.length > prefix.length + suffix.length &&
					subpath.startsWith(prefix) &&
					subpath.endsWith(suffix)
				) {
					const match = subpath.slice(prefix.length, subpath.length - suffix.length);
					wildcardMatches.push({ key, prefix, suffix, match });
				}
			}
			if (wildcardMatches.length > 0) {
				wildcardMatches.sort((a, b) => b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length);
				const best = wildcardMatches[0];
				if (best) {
					const target = pickPackageExportTarget(exportsField[best.key]);
					return target === null ? null : target.replaceAll("*", () => best.match);
				}
			}
			return null;
		}
		return null;
	}
	if (subpath !== ".") return subpath;
	if (typeof pkgJson.browser === "string") return pkgJson.browser;
	if (typeof pkgJson.module === "string") return pkgJson.module;
	if (typeof pkgJson.main === "string") return pkgJson.main;
	return "./index.js";
}

function ensureContainedInDir(rootDir: string, candidatePath: string, label: string): string {
	const resolvedRoot = path.resolve(rootDir);
	const resolvedCandidate = path.resolve(candidatePath);
	if (resolvedCandidate !== resolvedRoot && !resolvedCandidate.startsWith(resolvedRoot + path.sep)) {
		throw new ToolError(`${label} resolves outside authorized root.`);
	}
	return resolvedCandidate;
}

async function authorizeV8PackageProbe(
	specifier: string,
	baseDir: string,
	options: V8HostBridgeOptions,
): Promise<void> {
	const readTool = getTool(options.session, "read");
	const approvalParams = { path: path.join(baseDir, "node_modules", specifier) };
	const effectiveParams = await authorizeV8BridgeSubject(readTool, approvalParams, options, {
		idPrefix: "pkg",
		label: `Package resolution (${specifier})`,
	});
	if (!Bun.deepEquals(effectiveParams, approvalParams)) {
		throw new ToolError(
			`Package probe for "${specifier}" was modified by an extension hook and cannot be safely redirected in V8 sandbox.`,
		);
	}
}

interface ModuleLoadBudget {
	files: number;
	bytes: number;
}

type AuthorizedReadCache = Map<string, Promise<string>>;

function createModuleLoadBudget(): ModuleLoadBudget {
	return { files: 0, bytes: 0 };
}

function assertNotNativeAddon(filePath: string, subject: string): void {
	if (/\.node$/i.test(filePath)) {
		throw new ToolError(
			`${subject} native addon "${filePath}", which is not supported in V8 sandbox. Use language: "js" instead.`,
		);
	}
}

function assertAllowedBundledImport(specifier: string, importPath: string): void {
	if (NODE_OR_BUN_BUILTIN_RE.test(importPath)) {
		throw new ToolError(
			`Package "${specifier}" imports "${importPath}", which is not supported in V8 sandbox. Use language: "js" instead.`,
		);
	}
	assertNotNativeAddon(importPath, `Package "${specifier}" loads`);
	if (DISALLOWED_BUNDLE_SCHEME_RE.test(importPath)) {
		throw new ToolError(`Package "${specifier}" imports unsupported URI "${importPath}" in V8 sandbox.`);
	}
}

function reserveModuleProbe(budget: ModuleLoadBudget): void {
	budget.files += 1;
	if (budget.files > MAX_V8_MODULE_COUNT * 4) {
		throw new ToolError("V8 module resolution exceeded file probe budget.");
	}
	if (budget.bytes >= MAX_V8_MODULE_BUNDLE_BYTES * 2) {
		throw new ToolError("V8 module resolution exceeded byte budget.");
	}
}

function chargeModuleReadBytes(budget: ModuleLoadBudget, contentBytes: number): void {
	budget.bytes += contentBytes;
	if (budget.bytes > MAX_V8_MODULE_BUNDLE_BYTES * 2) {
		throw new ToolError("V8 module resolution exceeded byte budget.");
	}
}

async function tryReadAuthorizedFile(
	filePath: string,
	options: V8HostBridgeOptions,
	cache: AuthorizedReadCache,
	budget: ModuleLoadBudget,
	maxBytes: number,
	readOptions: { allowMissing: false },
): Promise<string>;
async function tryReadAuthorizedFile(
	filePath: string,
	options: V8HostBridgeOptions,
	cache: AuthorizedReadCache,
	budget: ModuleLoadBudget,
	maxBytes: number,
	readOptions?: { allowMissing?: boolean },
): Promise<string | null>;
async function tryReadAuthorizedFile(
	filePath: string,
	options: V8HostBridgeOptions,
	cache: AuthorizedReadCache,
	budget: ModuleLoadBudget,
	maxBytes: number,
	readOptions?: { allowMissing?: boolean },
): Promise<string | null> {
	let pending = cache.get(filePath);
	if (pending === undefined) {
		reserveModuleProbe(budget);
		const remaining = Math.max(1, MAX_V8_MODULE_BUNDLE_BYTES * 2 - budget.bytes);
		pending = (async (): Promise<string> => {
			try {
				const content = await handleV8UrlRead(
					filePath,
					undefined,
					{ ...options, rejectDirectory: true },
					Math.min(maxBytes, remaining),
				);
				chargeModuleReadBytes(budget, Buffer.byteLength(content, "utf-8"));
				return content;
			} catch (error) {
				cache.delete(filePath);
				throw error;
			}
		})();
		cache.set(filePath, pending);
	}
	try {
		return await pending;
	} catch (error) {
		if (readOptions?.allowMissing !== false) {
			const msg = error instanceof Error ? error.message : String(error);
			if (/not found|enoent|is a directory|eisdir/i.test(msg)) {
				return null;
			}
		}
		throw error;
	}
}

async function resolveAuthorizedFilePath(
	baseTarget: string,
	rootDir: string,
	options: V8HostBridgeOptions,
	cache: AuthorizedReadCache,
	budget: ModuleLoadBudget,
	maxBytes: number,
): Promise<string | null> {
	const resolvedRoot = path.resolve(rootDir);
	const containedBase = ensureContainedInDir(resolvedRoot, baseTarget, `Module "${baseTarget}"`);
	const candidates = [containedBase];
	if (!path.extname(containedBase)) {
		if (containedBase !== resolvedRoot) {
			for (const ext of PACKAGE_FILE_EXTENSIONS) candidates.push(`${containedBase}${ext}`);
		}
		for (const ext of PACKAGE_FILE_EXTENSIONS) candidates.push(path.join(containedBase, `index${ext}`));
	}
	for (const candidate of candidates) {
		assertNotNativeAddon(candidate, "Module resolves to");
		const content = await tryReadAuthorizedFile(candidate, options, cache, budget, maxBytes);
		if (content !== null) return candidate;
	}
	return null;
}

async function resolveV8NpmEntryPath(
	specifier: string,
	options: V8HostBridgeOptions,
	cache: AuthorizedReadCache,
	authorizedPackages: Set<string>,
	budget: ModuleLoadBudget,
): Promise<string> {
	const baseDir = options.session.cwd;
	const { packageName, subpath } = parseBarePackageSpecifier(specifier);
	const pkgDir = path.resolve(baseDir, "node_modules", packageName);
	if (!authorizedPackages.has(packageName)) {
		await authorizeV8PackageProbe(packageName, baseDir, options);
		authorizedPackages.add(packageName);
	}
	const pkgJsonPath = path.join(pkgDir, "package.json");
	const pkgJsonText = await tryReadAuthorizedFile(pkgJsonPath, options, cache, budget, MAX_V8_MODULE_BUNDLE_BYTES);
	let targetRel: string | null = subpath === "." ? "./index.js" : subpath;
	if (pkgJsonText !== null) {
		let pkgJson: unknown;
		try {
			pkgJson = JSON.parse(pkgJsonText);
		} catch {
			throw new ToolError(`Invalid package.json for "${packageName}" in V8 sandbox.`);
		}
		if (isRecord(pkgJson)) {
			targetRel = resolvePackageJsonExport(pkgJson, subpath);
		}
	}
	if (!targetRel) {
		throw new ToolError(`Cannot resolve export "${subpath}" of package "${packageName}" in V8 sandbox.`);
	}
	const resolved = await resolveAuthorizedFilePath(
		path.resolve(pkgDir, targetRel),
		pkgDir,
		options,
		cache,
		budget,
		MAX_V8_MODULE_BUNDLE_BYTES,
	);
	if (!resolved) {
		throw new ToolError(`Cannot resolve package "${specifier}" from ${baseDir}`);
	}
	return resolved;
}

async function bundleV8NpmPackage(
	specifier: string,
	entryPath: string,
	options: V8HostBridgeOptions,
	readCache: AuthorizedReadCache,
	authorizedPackages: Set<string>,
	budget: ModuleLoadBudget,
): Promise<string> {
	let rejectedError: Error | undefined;
	let loadedFiles = 0;
	let totalSourceBytes = 0;
	const nodeModulesRoot = path.resolve(options.session.cwd, "node_modules");

	const loadSandboxedFile = async (filePath: string) => {
		if (rejectedError) return { contents: "", loader: "js" as const };
		try {
			assertNotNativeAddon(filePath, `Package "${specifier}" loads`);
			loadedFiles++;
			if (loadedFiles > MAX_V8_MODULE_COUNT) {
				throw new ToolError(`Package "${specifier}" exceeds the ${MAX_V8_MODULE_COUNT}-file V8 bundle limit.`);
			}
			const remainingBytes = Math.max(1, MAX_V8_MODULE_BUNDLE_BYTES - totalSourceBytes);
			const contents = await tryReadAuthorizedFile(filePath, options, readCache, budget, remainingBytes, {
				allowMissing: false,
			});
			totalSourceBytes += Buffer.byteLength(contents, "utf-8");
			if (totalSourceBytes > MAX_V8_MODULE_BUNDLE_BYTES) {
				rejectedError = new ToolError(
					`Package "${specifier}" exceeds ${MAX_V8_MODULE_BUNDLE_BYTES} byte V8 source budget.`,
				);
				return { contents: "", loader: "js" as const };
			}
			const loader = bunLoaderForPath(filePath);
			if (loader !== "json") {
				await assertValidV8ModuleSyntax(contents, {
					allowExports: true,
					failClosed: true,
					jsx: loader === "tsx" || loader === "jsx",
				});
			}
			return { contents, loader };
		} catch (error) {
			rejectedError = error instanceof Error ? error : new ToolError(String(error));
			return { contents: "", loader: "js" as const };
		}
	};

	const buildConfig: Bun.BuildConfig & { macros?: boolean } = {
		entrypoints: [entryPath],
		format: "esm",
		target: "browser",
		macros: false,
		define: {
			"process.env.NODE_ENV": '"production"',
		},
		plugins: [
			{
				name: "v8-sandbox-guard",
				setup(build) {
					// Intercept EVERY import inside bundled packages so Bun's default disk
					// resolver and `dataurl` loader can never bypass ReadTool or restrictedFolders.
					build.onResolve({ filter: /.*/ }, async args => {
						if (rejectedError) return { path: args.path, external: true };
						if (args.importer === "" && args.path === entryPath) {
							return { path: entryPath, namespace: "v8-sandbox" };
						}
						const importPath = args.path.trim();
						try {
							assertAllowedBundledImport(specifier, importPath);
							const isRelative = importPath.startsWith("./") || importPath.startsWith("../");
							let resolved: string | null;
							if (isRelative || path.isAbsolute(importPath)) {
								const targetPath = isRelative
									? path.resolve(
											args.importer ? path.dirname(args.importer) : path.dirname(entryPath),
											importPath,
										)
									: importPath;
								resolved = await resolveAuthorizedFilePath(
									targetPath,
									nodeModulesRoot,
									options,
									readCache,
									budget,
									MAX_V8_MODULE_BUNDLE_BYTES,
								);
							} else {
								resolved = await resolveV8NpmEntryPath(
									importPath,
									options,
									readCache,
									authorizedPackages,
									budget,
								);
							}
							if (!resolved) {
								rejectedError ??= new ToolError(
									`Package "${specifier}" cannot resolve import "${importPath}" within V8 sandbox.`,
								);
								return { path: importPath, external: true };
							}
							return { path: resolved, namespace: "v8-sandbox" };
						} catch (error) {
							rejectedError ??= error instanceof Error ? error : new ToolError(String(error));
							return { path: importPath, external: true };
						}
					});
					build.onLoad({ filter: /.*/, namespace: "v8-sandbox" }, args => loadSandboxedFile(args.path));
					build.onLoad({ filter: /.*/, namespace: "file" }, args => loadSandboxedFile(args.path));
					build.onLoad({ filter: /.*/, namespace: "dataurl" }, args => {
						rejectedError ??= new ToolError(
							`Package "${specifier}" uses disallowed data: URL "${args.path}" in V8 sandbox.`,
						);
						return { contents: "", loader: "js" };
					});
				},
			},
		],
	};
	ensureBunNoMacroSupported();
	let built: Bun.BuildOutput;
	try {
		built = await Bun.build(buildConfig);
	} catch (error) {
		throw rejectedError ?? error;
	}
	if (rejectedError) {
		throw rejectedError;
	}
	if (!built.success || built.outputs.length === 0) {
		const details = built.logs.map(l => l.message).join("; ");
		throw new ToolError(`Failed to bundle package "${specifier}" for V8 sandbox${details ? `: ${details}` : ""}`);
	}
	return await built.outputs[0].text();
}

export async function handleV8LoadModule(
	specifier: string,
	referrer: string,
	options: V8HostBridgeOptions,
): Promise<{ entry: string; modules: Array<{ key: string; source: string }> }> {
	const packageReadCache: AuthorizedReadCache = new Map();
	const authorizedPackages = new Set<string>();
	const budget = createModuleLoadBudget();
	const resolveCanonicalTarget = async (rawSpec: string, rawReferrer: string): Promise<CanonicalV8ModuleTarget> => {
		const target = resolveV8ModuleTarget(rawSpec, rawReferrer, options.session.cwd);
		if (target.kind === "virtual" || target.kind === "file") return target;
		const entryPath = await resolveV8NpmEntryPath(
			target.specifier,
			options,
			packageReadCache,
			authorizedPackages,
			budget,
		);
		return { kind: "package", key: `npm:${entryPath}`, specifier: target.specifier, entryPath };
	};
	const entryTarget = await resolveCanonicalTarget(specifier, referrer);
	const modules: Array<{ key: string; source: string }> = [];
	const visited = new Set<string>();
	let totalBytes = 0;

	const visit = async (target: CanonicalV8ModuleTarget): Promise<void> => {
		if (visited.has(target.key)) return;
		if (visited.size >= MAX_V8_MODULE_COUNT) {
			throw new ToolError(`V8 module import graph exceeds ${MAX_V8_MODULE_COUNT} modules.`);
		}
		visited.add(target.key);

		if (target.kind === "virtual") {
			// Virtual node:* modules are compiled in-process by omp-v8-eval.
			return;
		}
		if (target.kind === "package") {
			const bundled = await bundleV8NpmPackage(
				target.specifier,
				target.entryPath,
				options,
				packageReadCache,
				authorizedPackages,
				budget,
			);
			totalBytes += Buffer.byteLength(bundled, "utf-8");
			if (totalBytes > MAX_V8_MODULE_BUNDLE_BYTES) {
				throw new ToolError(`V8 module bundle exceeds ${MAX_V8_MODULE_BUNDLE_BYTES} byte limit.`);
			}
			modules.push({ key: target.key, source: bundled });
			return;
		}

		const { key } = target;
		const remainingBytes = Math.max(1, MAX_V8_MODULE_BUNDLE_BYTES - totalBytes);
		const raw = await tryReadAuthorizedFile(key, options, packageReadCache, budget, remainingBytes, {
			allowMissing: false,
		});
		const rawBytes = Buffer.byteLength(raw, "utf-8");
		totalBytes += rawBytes;
		if (totalBytes > MAX_V8_MODULE_BUNDLE_BYTES) {
			throw new ToolError(`V8 module bundle exceeds ${MAX_V8_MODULE_BUNDLE_BYTES} byte limit.`);
		}

		const loader = bunLoaderForPath(key);
		if (loader === "json") {
			JSON.parse(raw);
			const source = `export default JSON.parse(${JSON.stringify(raw)});\n`;
			totalBytes += Buffer.byteLength(source, "utf-8") - rawBytes;
			if (totalBytes > MAX_V8_MODULE_BUNDLE_BYTES) {
				throw new ToolError(`V8 module bundle exceeds ${MAX_V8_MODULE_BUNDLE_BYTES} byte limit.`);
			}
			modules.push({ key, source });
			return;
		}

		// Validate module/macro syntax BEFORE TypeScript transpilation so Bun.Transpiler never executes macros.
		const isJsx = loader === "tsx" || loader === "jsx";
		const parsedAst = await assertValidV8ModuleSyntax(raw, { allowExports: true, failClosed: true, jsx: isJsx });

		const jsSource =
			loader === "ts" || loader === "tsx" || loader === "jsx"
				? stripTypeScriptSyntax(raw, { force: true, loader: isJsx ? "tsx" : "ts", noMacros: true })
				: raw;
		const resolvedTargets = new Map<string, CanonicalV8ModuleTarget>();
		const rewritten = await transformModuleSourceSpecifiers(
			jsSource,
			async deps => {
				if (deps.length + visited.size > MAX_V8_MODULE_COUNT * 2) {
					throw new ToolError(`V8 module import graph exceeds ${MAX_V8_MODULE_COUNT} modules.`);
				}
				const specifierMap = new Map<string, string>();
				for (const dep of deps) {
					if (resolvedTargets.has(dep)) continue;
					const depTarget = await resolveCanonicalTarget(dep, key);
					resolvedTargets.set(dep, depTarget);
					specifierMap.set(dep, depTarget.key);
				}
				return specifierMap;
			},
			loader === "js" ? (parsedAst ?? undefined) : undefined,
		);
		modules.push({ key, source: rewritten });

		for (const depTarget of resolvedTargets.values()) {
			await visit(depTarget);
		}
	};

	await visit(entryTarget);
	return { entry: entryTarget.key, modules };
}
