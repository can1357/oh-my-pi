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
