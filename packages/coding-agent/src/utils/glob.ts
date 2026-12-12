/**
 * Compile a glob into an anchored RegExp. By default `*` matches within one path segment
 * and `**` across segments (URL semantics). With `starCrossesSlash`, a single `*` also spans
 * `/` and `?`/`[...]` classes are supported — the selector dialect, where `/` is an ordinary
 * id character (`kilo/meta/muse-ember-1.1:free`), not a path separator.
 */
export function globToRegExp(glob: string, options?: { starCrossesSlash?: boolean }): RegExp {
	const crossSlash = options?.starCrossesSlash ?? false;
	let source = "^";
	for (let index = 0; index < glob.length; index++) {
		const character = glob[index]!;
		if (character === "*") {
			if (glob[index + 1] === "*") {
				source += ".*";
				index++;
			} else {
				source += crossSlash ? ".*" : "[^/]*";
			}
		} else if (crossSlash && character === "?") {
			source += ".";
		} else if (crossSlash && character === "[") {
			const close = glob.indexOf("]", index + 1);
			if (close > index + 1) {
				const body = glob.slice(index + 1, close);
				source += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
				index = close;
			} else {
				source += "\\[";
			}
		} else {
			source += /[\\^$.*+?()[\]{}|]/.test(character) ? `\\${character}` : character;
		}
	}
	return new RegExp(`${source}$`);
}
