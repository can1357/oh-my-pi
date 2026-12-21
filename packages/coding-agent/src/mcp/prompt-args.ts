import type { MCPPromptArgument } from "./types";

/**
 * Build a `prompts/get` argument map from the tokens a user typed after a prompt command.
 *
 * A `key=value` token lands under its own name when `key` is one of the prompt's declared
 * arguments (or when the prompt declares none, preserving the old forwarding behaviour). Every other
 * token is positional and fills the declared arguments in declaration order, skipping any name a
 * `key=value` token already set, so a prompt that declares `arguments: [{ name: "path" }]` receives
 * `/server:prompt src/app.ts` as `{ path: "src/app.ts" }` instead of nothing, and a positional value
 * that merely contains `=` (e.g. `/tmp/a=b/app`) is not mistaken for a named argument. Positionals
 * past the last free declared argument are ignored, as they were before.
 *
 * The map is accumulated on a null prototype: a declared argument named `toString`, `constructor` or
 * `__proto__` is a plain key, not an inherited property and not a prototype write.
 */
export function mapPromptArguments(
	declared: readonly MCPPromptArgument[] | undefined,
	tokens: readonly string[],
): Record<string, string> {
	const slots = (declared ?? []).map(argument => argument.name);
	const declaredNames = new Set(slots);
	const named: Record<string, string> = Object.create(null);
	const positional: string[] = [];
	for (const token of tokens) {
		const eqIdx = token.indexOf("=");
		const key = eqIdx > 0 ? token.slice(0, eqIdx) : undefined;
		if (key !== undefined && (declaredNames.size === 0 || declaredNames.has(key))) {
			named[key] = token.slice(eqIdx + 1);
		} else if (token) {
			positional.push(token);
		}
	}

	let slot = 0;
	for (const value of positional) {
		let name = slots[slot];
		while (name !== undefined && Object.hasOwn(named, name)) {
			slot += 1;
			name = slots[slot];
		}
		if (name === undefined) break;
		named[name] = value;
		slot += 1;
	}
	return { ...named };
}

/** Declared required arguments that `args` does not supply with a non-empty value. */
export function missingRequiredPromptArguments(
	declared: readonly MCPPromptArgument[] | undefined,
	args: Record<string, string>,
): string[] {
	if (!declared) return [];
	return declared
		.filter(
			argument =>
				argument.required &&
				!(
					Object.hasOwn(args, argument.name) &&
					typeof args[argument.name] === "string" &&
					args[argument.name].length > 0
				),
		)
		.map(argument => argument.name);
}
