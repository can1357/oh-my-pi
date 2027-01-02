import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { readPackageManifest, resetNodePackageResolutionCaches } from "../../../utils/node-package-resolution";

const PACKAGE_MODULE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".json"]);

/**
 * Makes this process read the packages under `root` from disk again after an install changed them, without
 * restarting it. Native `.node` addons stay loaded: a library cannot be loaded twice.
 */
export async function forgetInstalledPackages(root: string): Promise<void> {
	resetNodePackageResolutionCaches();
	for (const dir of await installDirectories(root)) {
		await forgetPackageLookups(path.join(dir, "node_modules"));
		// The project's own modules hold on to the packages they loaded, so they reload too.
		const prefix = dir + path.sep;
		for (const loaded of Object.keys(require.cache)) {
			if (loaded.startsWith(prefix) && path.extname(loaded) !== ".node") delete require.cache[loaded];
		}
	}
}

/** `root` and the workspace roots above it: `bun add` in a workspace member installs at the workspace root. */
async function installDirectories(root: string): Promise<string[]> {
	const realRoot = await fs.promises.realpath(root);
	const dirs = [realRoot];
	for (let dir = path.dirname(realRoot); dir !== path.dirname(dir); dir = path.dirname(dir)) {
		if ((await readPackageManifest(dir))?.workspaces) dirs.push(dir);
	}
	return dirs;
}

async function forgetPackageLookups(modulesDir: string): Promise<void> {
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(modulesDir, { recursive: true, withFileTypes: true });
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	for (const entry of entries) {
		const entryPath = path.join(entry.parentPath, entry.name);
		// Bun keeps a module that failed to load but does not list it, so drop every file by path.
		if (PACKAGE_MODULE_EXTENSIONS.has(path.extname(entry.name))) delete require.cache[entryPath];
		// Bun also keeps each manifest and package link it has read.
		if (entry.name === "package.json") rereadPackage(entry.parentPath, modulesDir);
		else if (entry.isSymbolicLink()) rereadPackage(entryPath, modulesDir);
	}
}

/** Looking up a missing file through a package makes Bun read its link and manifest again. */
function rereadPackage(packageDir: string, fromDir: string): void {
	try {
		Bun.resolveSync(path.join(packageDir, "__omp_reread_package__.js"), fromDir);
	} catch {
		// Expected: the file does not exist.
	}
}
