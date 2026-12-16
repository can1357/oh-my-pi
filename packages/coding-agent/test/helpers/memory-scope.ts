/**
 * The memory scope key of a path that keeps its own scope, worked out independently of `normalizeScopeCwd`: win32
 * also folds the separators and the casing. `platform` is the platform `normalizeScopeCwd` was asked for.
 */
export function expectedScopeKey(cwd: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? cwd.replaceAll("/", "\\").toLowerCase() : cwd;
}
