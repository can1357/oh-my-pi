import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";

/**
 * Git's reading of a boolean config value (`true`/`yes`/`on`, `false`/`no`/`off`, integers);
 * `undefined` when unset or unparsable, so each caller applies git's default for its key.
 */
export function parseGitBool(value: string | null | undefined): boolean | undefined {
	if (value == null) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "true" || normalized === "yes" || normalized === "on") return true;
	if (normalized === "false" || normalized === "no" || normalized === "off") return false;
	const number = Number(normalized);
	return Number.isInteger(number) ? number !== 0 : undefined;
}

/** Whether `repo` is a bare repository, which has no work tree of its own. */
export async function isBareRepository(repo: VcsGitRepo): Promise<boolean> {
	const { gitDir, commonDir } = repo.info();
	// A linked work tree's git dir differs from the common dir; git ignores
	// `core.bare` there, so only the main git dir can be bare.
	return gitDir === commonDir && parseGitBool(await repo.configGet("core.bare")) === true;
}

/** The commits at the boundary of a shallow clone, whose parents were not fetched; empty for a full clone. */
export async function shallowCommits(repo: VcsGitRepo): Promise<Set<string>> {
	try {
		const text = await fs.readFile(path.join(repo.info().commonDir, "shallow"), "utf8");
		return new Set(text.split("\n").map(line => line.trim()));
	} catch (err) {
		if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") return new Set();
		throw err;
	}
}
