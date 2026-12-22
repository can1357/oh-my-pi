import * as fs from "node:fs/promises";
import * as path from "node:path";
import { hasFsCode, isEnoent } from "@oh-my-pi/pi-utils";

/** Link a plugin directory without requiring Windows symlink privileges. */
export async function linkPluginDirectory(target: string, linkPath: string): Promise<void> {
	await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

/** Publish a missing link or replace a link to one of this registration's prior paths. */
export async function publishPluginDirectoryLink(
	target: string,
	linkPath: string,
	previousTargets: readonly string[],
): Promise<void> {
	if (!(await assertPluginDirectoryLinkTarget(linkPath, previousTargets))) {
		await linkPluginDirectory(target, linkPath);
		return;
	}
	if (process.platform === "win32") {
		await fs.unlink(linkPath);
		await linkPluginDirectory(target, linkPath);
		return;
	}

	// A suffix on the package name can exceed the filesystem's name limit.
	const stagedLink = path.join(path.dirname(linkPath), `.link-${crypto.randomUUID()}`);
	await linkPluginDirectory(target, stagedLink);
	try {
		await fs.rename(stagedLink, linkPath);
	} catch (error) {
		await fs.unlink(stagedLink).catch(() => {});
		throw error;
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

/** Return false for a missing link and refuse to replace an unrelated entry. */
export async function assertPluginDirectoryLinkTarget(
	linkPath: string,
	previousTargets: readonly string[],
): Promise<boolean> {
	const previous = await readPluginDirectoryLink(linkPath);
	if (previous === undefined) return false;
	if (previous === null) throw new Error(`Runtime package path "${linkPath}" is not a symbolic link`);
	if (!previousTargets.some(candidate => samePluginDirectoryTarget(candidate, previous))) {
		throw new Error(`Runtime package path "${linkPath}" links to a different plugin`);
	}
	return true;
}
