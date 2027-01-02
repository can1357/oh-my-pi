import * as fs from "node:fs";
import * as path from "node:path";
import { relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils/dirs";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";

/**
 * Manifest-backed resolution for bare package specifiers.
 *
 * Shared by the legacy extension loader and the JS eval module loader (which
 * uses it to resolve workspace source packages and packages added after the
 * worker cached `node_modules`, without restarting the worker).
 */

const SOURCE_MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const SUPPORTED_PACKAGE_IMPORT_CONDITIONS = new Set(["bun", "node", "import", "default"]);
export const SUPPORTED_PACKAGE_REQUIRE_CONDITIONS = new Set(["bun", "node", "require", "default"]);

const nodePackageRootCache = new Map<string, Promise<string | null>>();
type PackageManifestCache = Map<string, Promise<Record<string, unknown> | null>>;
let packageManifestCache: PackageManifestCache = new Map();
const realpathCache = new Map<string, Promise<string>>();

export const PACKAGE_IMPORT_EXCLUDED = Symbol("packageImportExcluded");

/** Clears every memoized package walk; plugin discovery calls this after a reload. */
export function resetNodePackageResolutionCaches(): void {
	nodePackageRootCache.clear();
	// An in-flight workspace scan keeps publishing into the map it captured, so
	// replace the cache rather than emptying the one a stale scan still holds.
	packageManifestCache = new Map();
	realpathCache.clear();
}

export async function pathExists(p: string): Promise<boolean> {
	try {
		await fs.promises.stat(p);
		return true;
	} catch {
		return false;
	}
}

export function hasSourceModuleExtension(p: string): boolean {
	const ext = path.extname(p).toLowerCase();
	return (SOURCE_MODULE_EXTENSIONS as readonly string[]).includes(ext);
}

export async function resolveSourceModuleFile(basePath: string, preferDirectoryMain = false): Promise<string | null> {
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

export async function resolvePackageSourceTarget(packageRoot: string, targetPath: string): Promise<string | null> {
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

export async function resolvePackageFileTarget(packageRoot: string, targetPath: string): Promise<string | null> {
	const candidate = path.resolve(targetPath);
	if (!isPathInsideRoot(path.resolve(packageRoot), candidate) || !(await pathExists(candidate))) {
		return null;
	}
	const [realPackageRoot, resolved] = await Promise.all([realpathOrSelf(packageRoot), realpathOrSelf(candidate)]);
	return isPathInsideRoot(realPackageRoot, resolved) ? resolved : null;
}

/**
 * An existing file of any type (Bun loads JSON, TOML, WASM and the like natively), else a source module.
 * The extension loader keeps to source modules: it rewrites what it loads.
 */
async function resolvePackageLoadableTarget(packageRoot: string, targetPath: string): Promise<string | null> {
	const file = await resolvePackageFileTarget(packageRoot, targetPath);
	return file && (await fs.promises.stat(file)).isFile() ? file : resolvePackageSourceTarget(packageRoot, targetPath);
}

type PackageTargetResolver = (packageRoot: string, targetPath: string) => Promise<string | null>;

export type PackageImportTargetSelection = string | typeof PACKAGE_IMPORT_EXCLUDED | null;

export function selectPackageImportTarget(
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

export async function resolvePackageTarget(
	packageRoot: string,
	target: string,
	wildcard: string | null,
	resolveTarget: PackageTargetResolver = resolvePackageSourceTarget,
): Promise<string | null> {
	if (!target.startsWith("./")) {
		return null;
	}
	const substituted = wildcard === null ? target : target.replaceAll("*", wildcard);
	return resolveTarget(packageRoot, path.resolve(packageRoot, substituted));
}

export function matchPackagePattern(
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

export interface BarePackageSpecifier {
	readonly name: string;
	readonly subpath: string | null;
}

export function splitBarePackageSpecifier(specifier: string): BarePackageSpecifier | null {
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

export async function findNodePackageRoot(packageName: string, importerPath: string): Promise<string | null> {
	const cacheKey = `${packageName}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = nodePackageRootCache.get(cacheKey);
	if (cached) return cached;

	const promise = findNodePackageRootUncached(packageName, importerPath).then(root => {
		// A miss may only mean the package was installed after this process first
		// looked; keep misses out of the cache so the next cell sees it.
		if (!root && nodePackageRootCache.get(cacheKey) === promise) nodePackageRootCache.delete(cacheKey);
		return root;
	});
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

export async function readPackageManifest(packageRoot: string): Promise<Record<string, unknown> | null> {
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

/** Resolve symlinks in a path, falling back to the input if realpath fails. */
export async function realpathOrSelf(p: string): Promise<string> {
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

export async function resolveNodePackageExport(
	packageRoot: string,
	subpath: string | null,
	manifest: Record<string, unknown>,
	conditions: ReadonlySet<string> = SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
	resolveTarget: PackageTargetResolver = resolvePackageSourceTarget,
): Promise<string | null> {
	const exportsField = manifest.exports;
	const rootTarget = subpath === null ? selectPackageImportTarget(exportsField, conditions) : null;
	if (rootTarget !== null && rootTarget !== PACKAGE_IMPORT_EXCLUDED) {
		return resolvePackageTarget(packageRoot, rootTarget, null, resolveTarget);
	}
	if (!isRecord(exportsField)) {
		return null;
	}

	const exactKey = subpath === null ? "." : `./${subpath}`;
	if (Object.hasOwn(exportsField, exactKey)) {
		const exactTarget = selectPackageImportTarget(exportsField[exactKey], conditions);
		return exactTarget !== null && exactTarget !== PACKAGE_IMPORT_EXCLUDED
			? resolvePackageTarget(packageRoot, exactTarget, null, resolveTarget)
			: null;
	}

	if (subpath === null) return null;
	const match = matchPackagePattern(exactKey, exportsField);
	if (!match) return null;
	const target = selectPackageImportTarget(match.target, conditions);
	return typeof target === "string" ? resolvePackageTarget(packageRoot, target, match.wildcard, resolveTarget) : null;
}

async function resolveNodePackageFallback(
	packageRoot: string,
	subpath: string | null,
	manifest: Record<string, unknown>,
	resolveTarget: PackageTargetResolver,
): Promise<string | null> {
	if (subpath) {
		return resolveTarget(packageRoot, path.join(packageRoot, subpath));
	}
	for (const field of ["module", "main"]) {
		const target = manifest[field];
		if (typeof target === "string") {
			const resolved = await resolveTarget(packageRoot, path.resolve(packageRoot, target));
			if (resolved) return resolved;
		}
	}
	return resolveTarget(packageRoot, path.join(packageRoot, "index"));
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

export async function resolveNodePackageDependency(
	specifier: string,
	importerPath: string,
	resolveTarget: PackageTargetResolver = resolvePackageSourceTarget,
): Promise<string | null> {
	const found = await findNodePackage(specifier, importerPath);
	if (!found) return null;
	const { packageRoot, manifest, subpath } = found;
	return Object.hasOwn(manifest, "exports")
		? resolveNodePackageExport(packageRoot, subpath, manifest, SUPPORTED_PACKAGE_IMPORT_CONDITIONS, resolveTarget)
		: resolveNodePackageFallback(packageRoot, subpath, manifest, resolveTarget);
}

/** Resolve the on-disk file a bare specifier names, as seen from the directory `baseDir`. */
export function resolveNodePackageDependencyFromDir(specifier: string, baseDir: string): Promise<string | null> {
	return resolveNodePackageDependency(specifier, path.join(baseDir, "package.json"), resolvePackageLoadableTarget);
}

export async function resolveNodePackageRequire(specifier: string, importerPath: string): Promise<string | null> {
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
