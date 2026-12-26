/**
 * Role painters declared by plugin package manifests (`omp.rolePainters` /
 * `pi.rolePainters`), read before extension modules load.
 *
 * The prepaint frame starts before extension factories exist. Reading a
 * plugin's `package.json` is a few small JSON files (no module graph), so the
 * prepaint frame can defer a built-in look — for example the welcome card — on
 * the very first launch when an installed plugin declares it replaces that
 * role. Later launches use the startup cache's recorded registrations, and the
 * manifest is only a hint: a declaration for an extension that never paints the
 * role only delays the built-in card until the live session reveals it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getPluginsDir } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";

/** One role painter declared in a plugin manifest. */
export interface RolePainterDeclaration {
	readonly kind: string;
	readonly role: string;
	readonly prefix: boolean;
}

/** One entry of `omp.rolePainters` / `pi.rolePainters` in a plugin manifest. */
export interface RolePainterManifestEntry {
	kind: string;
	role: string;
	prefix?: boolean;
}

export interface ReadPluginRolePainterOptions {
	/** Project directory whose nearest `.omp/plugins` root is scanned too. */
	readonly cwd: string;
	/** Override the plugin roots to scan (tests); defaults to user plugins plus the project's plugin root. */
	readonly roots?: readonly string[];
}

/** Valid declarations of an `omp`/`pi` plugin manifest object. */
export function rolePainterDeclarationsFromManifest(manifest: unknown): RolePainterDeclaration[] {
	if (!isRecord(manifest) || !Array.isArray(manifest.rolePainters)) return [];
	const declarations: RolePainterDeclaration[] = [];
	for (const entry of manifest.rolePainters) {
		if (!isRecord(entry)) continue;
		const { kind, role, prefix } = entry;
		if (typeof kind !== "string" || kind.length === 0 || kind !== kind.trim()) continue;
		if (typeof role !== "string" || role.length === 0 || role !== role.trim()) continue;
		declarations.push({ kind, role, prefix: prefix === true });
	}
	return declarations;
}

/** Disabled plugin names from a root's `omp-plugins.lock.json`; empty when absent or unreadable. */
function disabledPluginNames(root: string): Set<string> {
	const disabled = new Set<string>();
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(root, "omp-plugins.lock.json"), "utf8"));
		if (!isRecord(parsed) || !isRecord(parsed.plugins)) return disabled;
		for (const [name, state] of Object.entries(parsed.plugins)) {
			if (isRecord(state) && state.enabled === false) disabled.add(name);
		}
	} catch {
		// Missing or malformed lockfile: treat every installed plugin as enabled.
	}
	return disabled;
}

/** Package names under `<root>/node_modules`, including scoped packages. */
function installedPackageNames(nodeModules: string): string[] {
	const names: string[] = [];
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(nodeModules, { withFileTypes: true });
	} catch {
		return names;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		if (entry.name.startsWith(".")) continue;
		if (!entry.name.startsWith("@")) {
			names.push(entry.name);
			continue;
		}
		try {
			for (const child of fs.readdirSync(path.join(nodeModules, entry.name), { withFileTypes: true })) {
				if (child.isDirectory() || child.isSymbolicLink()) names.push(`${entry.name}/${child.name}`);
			}
		} catch {
			// Unreadable scope directory: skip it.
		}
	}
	return names;
}

/** Role painters declared by the enabled plugins under one plugin root. */
function declarationsAtRoot(root: string): RolePainterDeclaration[] {
	const nodeModules = path.join(root, "node_modules");
	const disabled = disabledPluginNames(root);
	const declarations: RolePainterDeclaration[] = [];
	for (const name of installedPackageNames(nodeModules)) {
		if (disabled.has(name)) continue;
		try {
			const pkg: unknown = JSON.parse(fs.readFileSync(path.join(nodeModules, name, "package.json"), "utf8"));
			if (!isRecord(pkg)) continue;
			declarations.push(...rolePainterDeclarationsFromManifest(pkg.omp ?? pkg.pi));
		} catch {
			// Not a package manifest (or unreadable): no declarations from it.
		}
	}
	return declarations;
}

/** Nearest ancestor `.omp/plugins` root with a `node_modules` directory, if any. */
function projectPluginsRoot(cwd: string): string | undefined {
	let dir = path.resolve(cwd);
	for (;;) {
		const candidate = path.join(dir, ".omp", "plugins");
		if (fs.existsSync(path.join(candidate, "node_modules"))) return candidate;
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/** Role painters installed plugin manifests declare, for the prepaint frame. Never throws. */
export function readPluginRolePainterDeclarations(options: ReadPluginRolePainterOptions): RolePainterDeclaration[] {
	// The test runner never consults the developer's installed plugins; tests pass `roots`.
	const roots = options.roots ?? [
		...(isBunTestRuntime() ? [] : [getPluginsDir()]),
		...(projectPluginsRoot(options.cwd) ? [projectPluginsRoot(options.cwd)!] : []),
	];
	const declarations: RolePainterDeclaration[] = [];
	for (const root of roots) declarations.push(...declarationsAtRoot(root));
	return declarations;
}
