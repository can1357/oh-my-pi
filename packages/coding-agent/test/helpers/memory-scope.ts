/**
 * The memory scope key of a path that keeps its own scope, worked out independently of `normalizeScopeCwd`: win32
 * also folds the separators and the casing.
 */
export function expectedScopeKey(cwd: string): string {
	return process.platform === "win32" ? cwd.replaceAll("/", "\\").toLowerCase() : cwd;
}
