/**
 * Argument checks the browser and computer JavaScript facades share. Each function is self-contained: its source is
 * spliced into the facade text, which runs in the eval kernel without imports.
 */

/** Return a helper's options object (`{}` when omitted); throws when `options` is not a plain options object. */
export function validateOptions(label: string, options: unknown): object {
	if (options === undefined) return {};
	if (options === null || typeof options !== "object" || Array.isArray(options)) {
		throw new TypeError(`${label}() expects an options object`);
	}
	return options;
}

/** Source of a function argument for the host to rebuild; throws on native or bound functions, which have none. */
export function serializeFunction(label: string, fn: unknown): string {
	const source = String(fn);
	if (source.includes("[native code]")) {
		throw new TypeError(`${label} cannot serialize a native or bound function; pass an arrow or function expression`);
	}
	return source;
}

/** Splice `validateOptions` and `serializeFunction` into facade source in place of its `PRELUDE_ARGUMENTS` marker. */
export function withPreludeArguments(javascript: string): string {
	return javascript.replace(
		"/* PRELUDE_ARGUMENTS */",
		`const validateOptions = ${validateOptions.toString()};\n\tconst serializeFunction = ${serializeFunction.toString()};`,
	);
}
