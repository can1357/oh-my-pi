/** A non-negative decimal option value (`-m 2`, `--max-depth=3`). */
export const DIGITS = /^\d+$/;

/** A membership table from a space-separated list of names; test a name with `Object.hasOwn`. */
export function nameTable(list: string): Readonly<Record<string, true>> {
	return Object.fromEntries(list.split(" ").map(name => [name, true]));
}
