import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { hasFsCode, isEnoent } from "@oh-my-pi/pi-utils";

/** Name prefix of the link {@link publishPluginDirectoryLink} stages beside the name it replaces. */
const STAGED_LINK_PREFIX = ".link-";

/** Link a plugin directory without requiring Windows symlink privileges. */
export async function linkPluginDirectory(target: string, linkPath: string): Promise<void> {
	await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

/**
 * Point `linkPath` at `target`. Outside Windows an existing link is replaced by one rename, so the
 * name never goes missing; anything else at the path is removed first.
 */
export async function publishPluginDirectoryLink(target: string, linkPath: string): Promise<void> {
	const previous = await readPluginDirectoryLink(linkPath);
	if (typeof previous !== "string" || process.platform === "win32") {
		if (previous === null) await fs.rm(linkPath, { recursive: true, force: true });
		else if (previous !== undefined) await fs.unlink(linkPath);
		await linkPluginDirectory(target, linkPath);
		return;
	}

	// A suffix on the package name can exceed the filesystem's name limit.
	const stagedLink = path.join(path.dirname(linkPath), `${STAGED_LINK_PREFIX}${crypto.randomUUID()}`);
	await linkPluginDirectory(target, stagedLink);
	try {
		await fs.rename(stagedLink, linkPath);
	} catch (error) {
		await fs.unlink(stagedLink).catch(() => {});
		throw error;
	}
}

/**
 * Remove the links {@link publishPluginDirectoryLink} staged in `dir`, or in a package scope directory
 * inside it, for a process that stopped before renaming them. Only call this while no other process
 * can be publishing a link there.
 */
export async function removeStagedPluginDirectoryLinks(dir: string): Promise<void> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTDIR")) return;
		throw error;
	}
	for (const entry of entries) {
		if (entry.name.startsWith(STAGED_LINK_PREFIX)) await fs.rm(path.join(dir, entry.name), { force: true });
		else if (entry.name.startsWith("@") && entry.isDirectory()) {
			await removeStagedPluginDirectoryLinks(path.join(dir, entry.name));
		}
	}
}

/** Read a link without following it; undefined is missing and null is not a link. */
export async function readPluginDirectoryLink(linkPath: string): Promise<string | undefined | null> {
	try {
		return path.resolve(path.dirname(linkPath), await fs.readlink(linkPath));
	} catch (error) {
		if (isEnoent(error)) return undefined;
		if (hasFsCode(error, "EINVAL")) return null;
		throw error;
	}
}

export function samePluginDirectoryTarget(left: string, right: string): boolean {
	return path.relative(path.toNamespacedPath(left), path.toNamespacedPath(right)) === "";
}

/** Check two case-equivalent package paths, not just two links with the same target. */
export async function isCaseAliasOfPluginDirectoryLink(linkPath: string, previousLinkPath: string): Promise<boolean> {
	if (!(await readPluginDirectoryLink(previousLinkPath))) return false;
	const parent = path.dirname(linkPath);
	const previousParent = path.dirname(previousLinkPath);
	if (parent !== previousParent) {
		const first = await fs.realpath(parent);
		const second = await fs.realpath(previousParent);
		if (!samePluginDirectoryTarget(first, second)) return false;
	}
	const name = path.basename(linkPath).toLowerCase();
	// On a case-sensitive filesystem both names can be separate entries in this directory.
	let matchingEntry = false;
	for (const entry of await fs.readdir(parent)) {
		if (entry.toLowerCase() !== name) continue;
		if (matchingEntry) return false;
		matchingEntry = true;
	}
	return matchingEntry;
}
