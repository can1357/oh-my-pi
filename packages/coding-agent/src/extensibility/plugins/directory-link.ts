import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";

/** Distinguish two spellings of one link from separate links to the same target. */
export async function samePluginDirectoryLink(left: string, right: string): Promise<boolean> {
	try {
		const first = await fs.lstat(left, { bigint: true });
		if (!first.isSymbolicLink() || first.ino === 0n) return false;
		const second = await fs.lstat(right, { bigint: true });
		if (!second.isSymbolicLink() || first.dev !== second.dev || first.ino !== second.ino) return false;

		const parent = path.dirname(left);
		const otherParent = path.dirname(right);
		if (parent !== otherParent) {
			const parentStat = await fs.stat(parent, { bigint: true });
			const otherStat = await fs.stat(otherParent, { bigint: true });
			if (parentStat.ino === 0n || parentStat.dev !== otherStat.dev || parentStat.ino !== otherStat.ino)
				return false;
		}
		const name = path.basename(left);
		if (name === path.basename(right)) return true;
		// Separate directory entries can share an inode through a hard link.
		const key = name.toLowerCase();
		let found = false;
		for (const entry of await fs.readdir(parent)) {
			if (entry.toLowerCase() !== key) continue;
			if (found) return false;
			found = true;
		}
		return found;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/** Link a plugin directory without requiring Windows symlink privileges. */
export async function linkPluginDirectory(target: string, linkPath: string): Promise<void> {
	await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

/** Replace a POSIX runtime symlink without leaving the package name unlinked. */
export async function publishPluginDirectoryLink(
	target: string,
	linkPath: string,
	replaceDirectory: boolean,
	beforePublish: () => Promise<void>,
): Promise<void> {
	if (process.platform === "win32" || replaceDirectory) {
		await beforePublish();
		await fs.rm(linkPath, { recursive: true, force: true });
		await linkPluginDirectory(target, linkPath);
		return;
	}

	// A suffix on the package name can exceed the filesystem's name limit.
	const stagedLink = path.join(path.dirname(linkPath), `.link-${crypto.randomUUID()}`);
	await linkPluginDirectory(target, stagedLink);
	try {
		await beforePublish();
		await fs.rename(stagedLink, linkPath);
	} catch (error) {
		await fs.unlink(stagedLink).catch(() => {});
		throw error;
	}
}
