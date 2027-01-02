import * as fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as vm from "node:vm";
import { readPackageManifest, resolveNodePackageDependencyFromDir } from "../../../utils/node-package-resolution";
import { forgetInstalledPackages } from "./forget-packages";
import { analyzeModule, stripTypeScriptSyntax } from "./rewrite-imports";

interface LocalModuleEntry {
	version: number;
	identifier: string;
	module: vm.SourceTextModule;
	/** Memoized link+evaluate of this module as a graph root; set lazily by `#loadLocalModule`. */
	loaded?: Promise<void>;
}

export type LocalImportResolution = { mode: "local"; value: unknown } | { mode: "external"; target: string };

const LOCAL_MODULE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".ts", ".tsx", ".mts"]);

export class LocalModuleLoader {
	#context: vm.Context;
	#sessionTag: string;
	#moduleMtimes = new Map<string, number>();
	#moduleDeps = new Map<string, Set<string>>();
	#moduleParents = new Map<string, Set<string>>();
	#moduleVersions = new Map<string, number>();
	#moduleEntries = new Map<string, LocalModuleEntry>();
	#moduleBuilds = new Map<string, Promise<LocalModuleEntry>>();
	#externalModules = new Map<string, Promise<vm.Module>>();
	#requireCache = new Map<string, NodeJS.Require>();
	#modulePaths = new WeakMap<vm.Module, string>();
	#packageRoot: string | undefined;
	#linkChain: Promise<void> = Promise.resolve();

	constructor(sessionId: string) {
		this.#context = vm.createContext(globalThis);
		this.#sessionTag = Bun.hash(sessionId).toString(16);
	}

	setPackageRoot(packageRoot: string | undefined): void {
		const normalized = packageRoot ? path.resolve(packageRoot) : undefined;
		if (normalized === this.#packageRoot) return;
		this.#packageRoot = normalized;
		this.#requireCache.clear();
	}

	/** After an install into `root`, the next import reads its packages from disk. */
	async forgetInstalledPackages(root: string): Promise<void> {
		await forgetInstalledPackages(root);
		// Local modules are bound to the packages they were linked against, so they are rebuilt.
		this.#externalModules.clear();
		const seen = new Set<string>();
		for (const modulePath of this.#moduleEntries.keys()) this.#invalidateModuleAndParents(modulePath, seen);
	}

	async resolveForRun(baseDir: string, source: string): Promise<LocalImportResolution> {
		this.#refreshTrackedLocalModules();
		return await this.#resolveFromBase(baseDir, source);
	}

	async resolveForModule(moduleUrl: string, source: string, cwd: string): Promise<LocalImportResolution> {
		this.#refreshTrackedLocalModules();
		const modulePath = this.filenameForUrl(moduleUrl);
		const baseDir = modulePath ? path.dirname(modulePath) : cwd;
		return await this.#resolveFromBase(baseDir, source);
	}

	requireForFile(moduleUrlOrPath: string | undefined, cwd: string): NodeJS.Require {
		const basePath = this.filenameForUrl(moduleUrlOrPath) ?? path.join(cwd, "[eval]");
		let cached = this.#requireCache.get(basePath);
		if (!cached) {
			cached = buildRequire(basePath, this.#packageRoot);
			this.#requireCache.set(basePath, cached);
		}
		return cached;
	}

	filenameForUrl(moduleUrlOrPath: string | undefined): string | null {
		if (!moduleUrlOrPath) return null;
		if (moduleUrlOrPath.startsWith("file://")) return fileURLToPath(moduleUrlOrPath);
		return path.isAbsolute(moduleUrlOrPath) ? moduleUrlOrPath : null;
	}

	dirnameForUrl(moduleUrlOrPath: string | undefined, cwd: string): string {
		const filename = this.filenameForUrl(moduleUrlOrPath);
		return filename ? path.dirname(filename) : cwd;
	}

	async #resolveFromBase(baseDir: string, source: string): Promise<LocalImportResolution> {
		const resolved = await resolveImportSpecifier(baseDir, source, this.#packageRoot);
		if (await shouldLoadWithEvalLoader(source, resolved)) {
			const module = await this.#loadLocalModule(resolved);
			return { mode: "local", value: module.namespace };
		}
		return { mode: "external", target: normalizeImportTarget(resolved) };
	}

	async #ensureLocalModule(modulePath: string): Promise<LocalModuleEntry> {
		const existing = this.#moduleEntries.get(modulePath);
		if (existing) return existing;
		const building = this.#moduleBuilds.get(modulePath);
		if (building) return await building;
		const buildPromise = this.#buildLocalModule(modulePath).finally(() => {
			if (this.#moduleBuilds.get(modulePath) === buildPromise) this.#moduleBuilds.delete(modulePath);
		});
		this.#moduleBuilds.set(modulePath, buildPromise);
		return await buildPromise;
	}

	// Construct (parse + register) a local module WITHOUT linking or evaluating it.
	// Linking and evaluation are driven once from the graph root in `#linkAndEvaluate`;
	// doing them per-module inside the recursive linker re-enters Bun's node:vm linker
	// mid-instantiation, which segfaults JSC (getImportedModule on a null record) whenever
	// the local graph contains an import cycle.
	async #buildLocalModule(modulePath: string): Promise<LocalModuleEntry> {
		const stripped = readModuleSource(modulePath);
		const moduleDir = path.dirname(modulePath);
		const { imports, bindings } = await analyzeModule(stripped);
		const localDeps = new Set<string>();
		for (const specifier of imports) {
			const resolved = await resolveImportSpecifier(moduleDir, specifier, this.#packageRoot);
			if (await shouldLoadWithEvalLoader(specifier, resolved)) {
				localDeps.add(resolved);
			}
		}
		this.#setModuleDependencies(modulePath, localDeps);
		this.#moduleMtimes.set(modulePath, fs.statSync(modulePath).mtimeMs);
		const version = this.#moduleVersions.get(modulePath) ?? 1;
		this.#moduleVersions.set(modulePath, version);
		const fileUrl = pathToFileURL(modulePath).href;
		const identifier = `${fileUrl}?omp-session=${this.#sessionTag}&v=${version}`;
		const wrappedSource = buildModuleSource(stripped, modulePath, bindings);
		const module = new vm.SourceTextModule(wrappedSource, {
			context: this.#context,
			identifier,
			initializeImportMeta: meta => {
				(meta as { url?: string; path?: string; dir?: string }).url = fileUrl;
				(meta as { url?: string; path?: string; dir?: string }).path = modulePath;
				(meta as { url?: string; path?: string; dir?: string }).dir = moduleDir;
			},
			importModuleDynamically: async specifier => {
				return await this.#resolveDynamicImport(modulePath, String(specifier));
			},
		});
		this.#modulePaths.set(module, modulePath);
		const entry: LocalModuleEntry = { version, identifier, module };
		this.#moduleEntries.set(modulePath, entry);
		return entry;
	}

	// Construct (if needed) then link+evaluate a local module as a graph root, returning
	// the evaluated module. Link and evaluate run exactly once over the whole reachable
	// graph; the static linker only constructs dependencies, letting node:vm instantiate
	// cyclic graphs in a single pass.
	async #loadLocalModule(modulePath: string): Promise<vm.SourceTextModule> {
		const entry = await this.#ensureLocalModule(modulePath);
		entry.loaded ??= this.#linkAndEvaluate(entry, modulePath);
		await entry.loaded;
		return entry.module;
	}

	async #linkAndEvaluate(entry: LocalModuleEntry, modulePath: string): Promise<void> {
		const { module } = entry;
		try {
			// Serialize the link phase across every graph root. Bun's node:vm linker
			// segfaults (getImportedModule on a null record) when two link passes
			// instantiate overlapping module instances concurrently — e.g.
			// Promise.all([import("./a"), import("./b")]) over a graph that shares
			// dependencies. Holding the lock for the whole module.link() (including its
			// async resolver callbacks) guarantees the linker is never re-entered
			// mid-instantiation. The lock is released before evaluate(), so a dynamic
			// import during evaluation can re-acquire it without deadlock.
			await this.#serializeLink(async () => {
				if (module.status === "unlinked") await module.link(this.#linkResolve);
			});
			if (module.status === "linked") await module.evaluate();
		} catch (error) {
			this.#invalidateFailedLoad(modulePath);
			throw error;
		}
		if (module.status === "errored") {
			this.#invalidateFailedLoad(modulePath);
			throw module.error;
		}
	}

	// Promise-chain mutex serializing node:vm link passes (see #linkAndEvaluate).
	// #linkChain is kept non-rejecting so a failed link never wedges the queue.
	#serializeLink<T>(run: () => Promise<T>): Promise<T> {
		const result = this.#linkChain.then(run);
		this.#linkChain = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	// Shared static-link resolver for `module.link()`. node:vm passes the referencing
	// module and reuses this one resolver for the entire graph, so the referrer path is
	// recovered from `#modulePaths`. Local dependencies are constructed but NOT linked or
	// evaluated here (the root drives that); externals are loaded eagerly — they carry no
	// imports and cannot participate in a cycle.
	#linkResolve = async (specifier: string, referencingModule: vm.Module): Promise<vm.Module> => {
		const referrerPath = this.#modulePaths.get(referencingModule);
		if (referrerPath === undefined) {
			throw new Error(`local module loader: unknown referrer while linking "${specifier}"`);
		}
		const resolved = await resolveImportSpecifier(path.dirname(referrerPath), specifier, this.#packageRoot);
		if (await shouldLoadWithEvalLoader(specifier, resolved)) {
			return (await this.#ensureLocalModule(resolved)).module;
		}
		return await this.#ensureExternalModule(normalizeImportTarget(resolved));
	};

	// Resolver for runtime `import()` inside evaluated module code: the result must be a
	// fully linked+evaluated module, so local targets are loaded as graph roots.
	async #resolveDynamicImport(referrerPath: string, specifier: string): Promise<vm.Module> {
		const resolved = await resolveImportSpecifier(path.dirname(referrerPath), specifier, this.#packageRoot);
		if (await shouldLoadWithEvalLoader(specifier, resolved)) {
			return await this.#loadLocalModule(resolved);
		}
		return await this.#ensureExternalModule(normalizeImportTarget(resolved));
	}

	// A failed link/evaluate can leave a partial graph cached. Drop every reachable module
	// that is not fully evaluated so the next attempt reconstructs it; fully evaluated
	// modules keep valid namespaces and stay cached.
	#invalidateFailedLoad(rootPath: string): void {
		const stack = [rootPath];
		const seen = new Set<string>();
		while (stack.length > 0) {
			const current = stack.pop();
			if (current === undefined || seen.has(current)) continue;
			seen.add(current);
			const entry = this.#moduleEntries.get(current);
			if (entry && entry.module.status === "evaluated") continue;
			this.#moduleEntries.delete(current);
			this.#moduleBuilds.delete(current);
			const deps = this.#moduleDeps.get(current);
			if (deps) for (const dep of deps) stack.push(dep);
		}
	}

	async #ensureExternalModule(target: string): Promise<vm.Module> {
		const existing = this.#externalModules.get(target);
		if (existing) return await existing;
		const loadPromise = (async () => {
			const namespace = await import(target);
			const exportNames = Object.keys(namespace);
			const module = new vm.SyntheticModule(
				exportNames,
				function () {
					for (const name of exportNames) {
						this.setExport(name, namespace[name as keyof typeof namespace]);
					}
				},
				{ context: this.#context, identifier: target },
			);
			await module.link(() => {
				throw new Error("Synthetic external modules have no dependencies");
			});
			await module.evaluate();
			return module;
		})();
		this.#externalModules.set(target, loadPromise);
		try {
			return await loadPromise;
		} catch (error) {
			if (this.#externalModules.get(target) === loadPromise) this.#externalModules.delete(target);
			throw error;
		}
	}

	#refreshTrackedLocalModules(): void {
		const changed: string[] = [];
		for (const [modulePath, previousMtime] of this.#moduleMtimes.entries()) {
			let nextMtime: number | undefined;
			try {
				nextMtime = fs.statSync(modulePath).mtimeMs;
			} catch {
				nextMtime = undefined;
			}
			if (nextMtime === previousMtime) continue;
			if (nextMtime === undefined) this.#moduleMtimes.delete(modulePath);
			else this.#moduleMtimes.set(modulePath, nextMtime);
			changed.push(modulePath);
		}
		for (const modulePath of changed) {
			this.#invalidateModuleAndParents(modulePath, new Set());
		}
	}

	#invalidateModuleAndParents(modulePath: string, seen: Set<string>): void {
		if (seen.has(modulePath)) return;
		seen.add(modulePath);
		this.#moduleEntries.delete(modulePath);
		this.#moduleBuilds.delete(modulePath);
		this.#moduleVersions.set(modulePath, (this.#moduleVersions.get(modulePath) ?? 1) + 1);
		const parents = [...(this.#moduleParents.get(modulePath) ?? [])];
		for (const parent of parents) this.#invalidateModuleAndParents(parent, seen);
	}

	#setModuleDependencies(modulePath: string, deps: Set<string>): void {
		const previousDeps = this.#moduleDeps.get(modulePath);
		if (previousDeps) {
			for (const dep of previousDeps) {
				const parents = this.#moduleParents.get(dep);
				if (!parents) continue;
				parents.delete(modulePath);
				if (parents.size === 0) this.#moduleParents.delete(dep);
			}
		}
		this.#moduleDeps.set(modulePath, new Set(deps));
		for (const dep of deps) {
			const parents = this.#moduleParents.get(dep) ?? new Set<string>();
			parents.add(modulePath);
			this.#moduleParents.set(dep, parents);
		}
	}
}

function buildRequire(fromPath: string, packageRoot: string | undefined): NodeJS.Require {
	const basePath = path.extname(fromPath) ? fromPath : path.join(fromPath, "[eval]");
	const primary = createRequire(pathToFileURL(basePath).href);
	if (!packageRoot) return primary;
	const fallback = createRequire(pathToFileURL(path.join(packageRoot, "package.json")).href);
	const requireWithFallback = ((id: string) => {
		if (!isBareSpecifier(id)) return primary(id);
		let primaryResolutionError: unknown;
		try {
			primary.resolve(id);
		} catch (error) {
			primaryResolutionError = error;
		}
		if (!primaryResolutionError) return primary(id);
		try {
			fallback.resolve(id);
		} catch (fallbackError) {
			throw packageFallbackError(primaryResolutionError, fallbackError, packageRoot);
		}
		return fallback(id);
	}) as NodeJS.Require;
	const resolve = ((id: string, options?: { paths?: string[] }) => {
		try {
			return primary.resolve(id, options);
		} catch (primaryError) {
			if (!isBareSpecifier(id)) throw primaryError;
			try {
				return fallback.resolve(id, options);
			} catch (fallbackError) {
				throw packageFallbackError(primaryError, fallbackError, packageRoot);
			}
		}
	}) as NodeJS.Require["resolve"] & { paths(request: string): string[] | null };
	resolve.paths = request => primary.resolve.paths(request);
	Object.defineProperties(requireWithFallback, {
		resolve: { value: resolve },
		cache: { value: primary.cache },
		extensions: { value: primary.extensions },
		main: { value: primary.main },
	});
	return requireWithFallback;
}

/** The module's source as the vm loader runs it, with TypeScript syntax removed. */
function readModuleSource(modulePath: string): string {
	return stripTypeScriptSyntax(fs.readFileSync(modulePath, "utf8"), {
		force: isTypeScriptModulePath(modulePath),
		loader: stripLoaderForPath(modulePath),
	});
}

function buildModuleSource(source: string, modulePath: string, ownBindings: ReadonlySet<string>): string {
	const injected = [
		["require", `globalThis.__omp_get_require__(${JSON.stringify(pathToFileURL(modulePath).href)})`],
		["__filename", JSON.stringify(modulePath)],
		["__dirname", JSON.stringify(path.dirname(modulePath))],
	] as const;
	return [
		// A module may declare these itself (`const require = createRequire(import.meta.url)`).
		...injected.filter(([name]) => !ownBindings.has(name)).map(([name, value]) => `const ${name} = ${value};`),
		// A hashbang is only valid on the first line, so it becomes a comment.
		source.startsWith("#!") ? `//${source}` : source,
	].join("\n");
}

async function resolveImportSpecifier(
	baseDir: string,
	source: string,
	packageRoot: string | undefined,
): Promise<string> {
	if (/^[a-z][a-z0-9+.-]*:/i.test(source) || isBuiltin(source)) return source;
	if (!isBareSpecifier(source)) return Bun.resolveSync(source, baseDir);
	let projectError: unknown;
	try {
		return await resolveBareSpecifierWithinProject(source, baseDir);
	} catch (error) {
		projectError = error;
	}
	if (packageRoot) {
		try {
			return await resolveBareSpecifierWithinProject(source, packageRoot);
		} catch (fallbackError) {
			throw packageFallbackError(projectError, fallbackError, packageRoot);
		}
	}
	throw projectError;
}

async function resolveBareSpecifierWithinProject(source: string, baseDir: string): Promise<string> {
	let resolved: string;
	try {
		resolved = Bun.resolveSync(source, baseDir);
	} catch (error) {
		if (!String(error).includes("Cannot find package")) throw error;
		// Bun caches node_modules listings per process, so a package installed after this worker
		// first looked there stays invisible to Bun.resolveSync; unlinked workspace members are
		// invisible to it as well. Resolve the source entry from the on-disk manifest so the
		// live worker can load it without restarting.
		const installed = await resolveNodePackageDependencyFromDir(source, baseDir);
		if (!installed) throw error;
		resolved = installed;
	}
	if (!path.isAbsolute(resolved)) {
		throw new Error(
			`Refusing non-file resolution ${JSON.stringify(resolved)} for bare package ${JSON.stringify(source)} from ${baseDir}`,
		);
	}
	if (isWithinProjectAncestry(source, baseDir, resolved)) return resolved;
	throw new Error(
		`Refusing package ${JSON.stringify(source)} resolved outside the importing project's ancestry: ${resolved}`,
	);
}

/** Whether `resolved` is a package the project at `baseDir` can see, not one Bun found elsewhere. */
function isWithinProjectAncestry(source: string, baseDir: string, resolved: string): boolean {
	const segments = source.split("/");
	const packageName = source.startsWith("@") ? segments.slice(0, 2) : segments.slice(0, 1);
	const target = path.resolve(resolved);
	let ancestor = path.resolve(baseDir);
	for (;;) {
		if (fs.existsSync(path.join(ancestor, "node_modules", ...packageName))) return true;
		const parent = path.dirname(ancestor);
		if (parent === ancestor) return false;
		if (fs.existsSync(path.join(ancestor, "package.json")) && pathIsWithin(ancestor, target)) return true;
		ancestor = parent;
	}
}

function pathIsWithin(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function packageFallbackError(projectError: unknown, fallbackError: unknown, packageRoot: string): Error {
	const projectMessage = projectError instanceof Error ? projectError.message : String(projectError);
	const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
	return new Error(
		`${projectMessage}\nJS package environment fallback ${packageRoot} also failed: ${fallbackMessage}\n` +
			"Install the missing dependency with %bun add (select %environment project only to modify the project).",
		{ cause: projectError },
	);
}

function isBareSpecifier(source: string): boolean {
	return !isLocalPathSpecifier(source) && !/^[a-z][a-z0-9+.-]*:/i.test(source) && !isBuiltin(source);
}

function isLocalPathSpecifier(source: string): boolean {
	return (
		source.startsWith("./") ||
		source.startsWith("../") ||
		source === "." ||
		source === ".." ||
		source.startsWith("/") ||
		source.startsWith("~/") ||
		/^[a-zA-Z]:[\\/]/.test(source)
	);
}

function isTypeScriptModulePath(modulePath: string): boolean {
	const ext = path.extname(modulePath);
	return ext === ".ts" || ext === ".tsx" || ext === ".mts";
}

function stripLoaderForPath(modulePath: string): "ts" | "tsx" {
	return path.extname(modulePath) === ".tsx" ? "tsx" : "ts";
}

function isManagedLocalModulePath(target: string): boolean {
	return (
		path.isAbsolute(target) &&
		LOCAL_MODULE_EXTENSIONS.has(path.extname(target)) &&
		!target.includes(`${path.sep}node_modules${path.sep}`)
	);
}

const MANAGED_ESM_MODULE_EXTENSIONS = new Set([".mjs", ".mts", ".ts", ".tsx"]);

/**
 * True when the vm loader must take the file `specifier` resolved to.
 *
 * Relative and absolute imports of ES/TypeScript modules run there, so their bare imports get the
 * manifest and managed-environment fallback. A bare import (a workspace package) stays on Bun's
 * loader, like any installed package, unless Bun alone cannot resolve something it imports.
 */
async function shouldLoadWithEvalLoader(specifier: string, target: string): Promise<boolean> {
	if (!(await isEvalModule(target))) return false;
	if (!isBareSpecifier(specifier)) return true;
	return !(target in require.cache) && !(await resolvesNatively(target, new Set()));
}

/** An ES or TypeScript module the vm loader can run. CommonJS stays on Bun so it keeps its default export. */
async function isEvalModule(target: string): Promise<boolean> {
	if (!isManagedLocalModulePath(target)) return false;
	const ext = path.extname(target).toLowerCase();
	if (MANAGED_ESM_MODULE_EXTENSIONS.has(ext)) return true;
	if (ext !== ".js") return false;
	const source = readModuleSource(target);
	// JSX, a top-level `return` and sloppy-mode scripts only run on Bun's loader.
	if (!parsesAsModule(source)) return false;
	if ((await nearestPackageManifest(target))?.type === "module") return true;
	const { isEsm, usesCommonJsExports } = await analyzeModule(source);
	return isEsm || !usesCommonJsExports;
}

function parsesAsModule(source: string): boolean {
	try {
		new vm.SourceTextModule(source);
		return true;
	} catch {
		return false;
	}
}

/** Whether Bun alone resolves every import reachable from `modulePath` outside `node_modules`. */
async function resolvesNatively(modulePath: string, seen: Set<string>): Promise<boolean> {
	if (seen.has(modulePath) || !isManagedLocalModulePath(modulePath)) return true;
	seen.add(modulePath);
	const moduleDir = path.dirname(modulePath);
	const { imports, dynamicImports } = await analyzeModule(readModuleSource(modulePath));
	for (const specifier of [...imports, ...dynamicImports]) {
		if (/^[a-z][a-z0-9+.-]*:/i.test(specifier) || isBuiltin(specifier)) continue;
		let resolved: string;
		try {
			resolved = Bun.resolveSync(specifier, moduleDir);
		} catch {
			return false;
		}
		if (isBareSpecifier(specifier) && !isWithinProjectAncestry(specifier, moduleDir, resolved)) return false;
		if (!(await resolvesNatively(resolved, seen))) return false;
	}
	return true;
}

async function nearestPackageManifest(target: string): Promise<Record<string, unknown> | null> {
	let dir = path.dirname(target);
	for (;;) {
		const manifest = await readPackageManifest(dir);
		if (manifest) return manifest;
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

function normalizeImportTarget(target: string): string {
	if (path.isAbsolute(target)) return pathToFileURL(target).href;
	return target;
}
