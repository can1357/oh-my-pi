/** Options for {@link parseCommandArgs}. */
export interface CommandArgsOptions {
	/** Shell-style quoting and escapes; throws on an unterminated quote or trailing backslash. */
	strict?: boolean;
	/** Characters that also separate arguments, besides spaces and tabs (`","` for comma lists). */
	separators?: string;
	/**
	 * With `strict`: outside single quotes, `\n`, `\r`, `\t` and `\uXXXX` decode as in JSON and a
	 * backslash takes any other character literally, so a JSON-escaped label reads back exactly.
	 * Throws on a malformed `\u` escape.
	 */
	jsonEscapes?: boolean;
}

const JSON_ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t" };

/**
 * Split command arguments on spaces/tabs.
 *
 * Default mode treats prose apostrophes literally: a `'`/`"` only delimits when it starts an
 * argument or follows an option `=`, and a matching quote ends one (`--model="model selector"`
 * stays one argument; `don't stop` splits into `don't`, `stop`). `strict` applies shell-style
 * quoting and escapes instead and throws on an unterminated quote or trailing backslash.
 */
export function parseCommandArgs(argsString: string, options?: CommandArgsOptions): string[] {
	const args: string[] = [];
	let current = "";
	let inQuote: string | null = null;
	let started = false;

	for (let i = 0; i < argsString.length; i++) {
		const char = argsString[i];
		if (options?.strict && char === "\\" && inQuote !== "'") {
			const next = argsString[i + 1];
			if (next === undefined) throw new Error("Incomplete command escape.");
			if (options.jsonEscapes) {
				if (next === "u") {
					const hex = argsString.slice(i + 2, i + 6);
					if (!/^[0-9a-f]{4}$/i.test(hex)) throw new Error("Malformed \\u command escape.");
					current += String.fromCharCode(Number.parseInt(hex, 16));
					i += 5;
				} else {
					current += JSON_ESCAPES[next] ?? next;
					i++;
				}
				started = true;
				continue;
			}
			if (inQuote === null || next === '"' || next === "\\" || next === "$" || next === "`") {
				current += next;
				started = true;
				i++;
				continue;
			}
		}
		if (inQuote) {
			if (char === inQuote) {
				inQuote = null;
			} else {
				current += char;
			}
		} else if ((char === '"' || char === "'") && options?.strict) {
			inQuote = char;
			started = true;
		} else if ((char === '"' || char === "'") && (!started || current.endsWith("="))) {
			const close = findClosingQuote(argsString, i);
			current += close === -1 ? char : argsString.slice(i + 1, close);
			started = true;
			if (close !== -1) i = close;
		} else if (char === " " || char === "\t" || options?.separators?.includes(char)) {
			if (current || (options?.strict && started)) {
				args.push(current);
			}
			current = "";
			started = false;
		} else {
			current += char;
			started = true;
		}
	}

	if (options?.strict && inQuote) throw new Error("Unterminated command quote.");
	if (current || (options?.strict && started)) {
		args.push(current);
	}

	return args;
}

/** Index of the quote matching `argsString[open]` that ends an argument, or -1 when none does. */
function findClosingQuote(argsString: string, open: number): number {
	const quote = argsString[open];
	for (let i = open + 1; i < argsString.length; i++) {
		const next = argsString[i + 1];
		if (argsString[i] === quote && (next === undefined || next === " " || next === "\t")) return i;
	}
	return -1;
}

/**
 * Substitute argument placeholders in template content
 * Supports $1, $2, ... for positional args, $@ and $ARGUMENTS for all args
 *
 * Note: Replacement happens on the template string only. Argument values
 * containing patterns like $1, $@, or $ARGUMENTS are NOT recursively substituted.
 */
export function substituteArgs(content: string, args: string[]): string {
	const allArgs = args.join(" ");

	return content.replace(
		/\$@\[(\d+)(?::(\d*)?)?\]|\$ARGUMENTS|\$@|\$(\d+)/g,
		(match, startRaw?: string, lengthRaw?: string, positionalNum?: string) => {
			if (positionalNum !== undefined) {
				const index = Number.parseInt(positionalNum, 10) - 1;
				return args[index] ?? "";
			}

			if (startRaw !== undefined) {
				const start = Number.parseInt(startRaw, 10);
				if (!Number.isFinite(start) || start < 1) return "";
				const startIndex = start - 1;
				if (startIndex >= args.length) return "";

				if (lengthRaw === undefined || lengthRaw === "") {
					return args.slice(startIndex).join(" ");
				}

				const length = Number.parseInt(lengthRaw, 10);
				if (!Number.isFinite(length) || length <= 0) return "";
				return args.slice(startIndex, startIndex + length).join(" ");
			}

			if (match === "$ARGUMENTS" || match === "$@") {
				return allArgs;
			}

			return match;
		},
	);
}
