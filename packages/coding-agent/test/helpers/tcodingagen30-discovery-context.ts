import * as path from "node:path";

/** Writes `files` (relative path → content) under `root`, creating parent directories. */
export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
	await Promise.all(Object.entries(files).map(([rel, content]) => Bun.write(path.join(root, rel), content)));
}
