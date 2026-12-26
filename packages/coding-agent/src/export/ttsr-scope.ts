/**
 * Path-glob and tool-scope matching shared by the live TTSR manager and the
 * `omp ttsr scan` CLI, so a rule's `globs` and `scope` tokens mean the same
 * thing in both.
 */
import type { Rule } from "../capability/rule";

/** A parsed `tool[:name][(path-glob)]` or bare `name[(path-glob)]` scope token. */
export interface TtsrToolScope {
	toolName?: string;
	pathGlob?: Bun.Glob;
}

/** Normalizes Windows separators so rule globs match on every platform. */
export function normalizeRulePath(pathValue: string): string {
	return pathValue.replaceAll("\\", "/");
}

/** Whether `glob` matches any of `filePaths`, either the whole normalized path or its basename. */
export function matchesRulePathGlob(glob: Bun.Glob, filePaths: string[] | undefined): boolean {
	if (!filePaths || filePaths.length === 0) {
		return false;
	}
	for (const filePath of filePaths) {
		const normalized = normalizeRulePath(filePath);
		if (glob.match(normalized)) {
			return true;
		}
		const slashIndex = normalized.lastIndexOf("/");
		const basename = slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
		if (basename !== normalized && glob.match(basename)) {
			return true;
		}
	}
	return false;
}

/** Compiles a rule's non-blank `globs`; `undefined` when none remain (the rule applies to every path). */
export function compileRulePathGlobs(globs: Rule["globs"]): Bun.Glob[] | undefined {
	if (!globs || globs.length === 0) {
		return undefined;
	}
	const compiled = globs
		.map(glob => glob.trim())
		.filter(glob => glob.length > 0)
		.map(glob => new Bun.Glob(glob));
	return compiled.length > 0 ? compiled : undefined;
}

/** Parses one tool scope token; `undefined` when it is not tool-shaped. */
export function parseToolScopeToken(token: string): TtsrToolScope | undefined {
	const match = /^(?:(?<prefix>tool)(?::(?<tool>[a-z0-9_-]+))?|(?<bare>[a-z0-9_-]+))(?:\((?<path>[^)]+)\))?$/i.exec(
		token,
	);
	if (!match) {
		return undefined;
	}
	const groups = match.groups;
	const hasToolPrefix = groups?.prefix !== undefined;
	const toolName = (groups?.tool ?? (hasToolPrefix ? undefined : groups?.bare))?.trim().toLowerCase();
	const pathPattern = groups?.path?.trim();
	return pathPattern ? { toolName, pathGlob: new Bun.Glob(pathPattern) } : { toolName };
}
