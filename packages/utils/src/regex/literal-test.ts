/** Factor shared code-point prefixes. For existence, a word ending here subsumes its descendants. */
function literalTrie(words: readonly string[][]): string {
	const branches = new Map<string, string[][]>();
	for (const word of words) {
		if (word.length === 0) return "";
		const rest = branches.get(word[0]!);
		if (rest === undefined) branches.set(word[0]!, [word.slice(1)]);
		else rest.push(word.slice(1));
	}
	const alternatives: string[] = [];
	for (const [head, rests] of branches) {
		const tail = rests.length === 1 ? RegExp.escape(rests[0]!.join("")) : literalTrie(rests);
		alternatives.push(RegExp.escape(head) + (tail === "" || rests.length === 1 ? tail : `(?:${tail})`));
	}
	return alternatives.join("|");
}

function source(literals: readonly string[]): string {
	return literalTrie(literals.map(literal => [...literal]));
}

/** A native search for any literal, or undefined for the empty set. */
export function buildLiteralDetector(literals: readonly string[], flags?: string): RegExp | undefined {
	return literals.length ? new RegExp(source(literals), flags) : undefined;
}

function mixedRegex(raw: readonly string[], folded: readonly string[], flags = ""): RegExp {
	if (!folded.length) return new RegExp(source(raw), flags);
	if (!raw.length) return new RegExp(source(folded), `${flags}i`);
	return new RegExp(`${source(raw)}|(?i:${source(folded)})`, flags);
}

function nativeTest(raw: readonly string[], folded: readonly string[]): (text: string) => boolean {
	if (!folded.length) {
		if (!raw.length) return () => false;
		if (raw.length === 1) return text => text.includes(raw[0]!);
	}
	const regex = mixedRegex(raw, folded);
	return text => regex.test(text);
}

/**
 * Test for any fixed UTF-16 substring, with a second set in the given case mode.
 * For larger sets, inspect pairs at odd offsets. Every literal of length ≥3
 * has either its first or its second pair there. A bucket collision only asks
 * the sticky regex to check an extra start; it never decides a match.
 */
export function compileLiteralTest(
	raw: readonly string[],
	folded: readonly string[] = [],
	caseMode: "i" | "iu" = "i",
): (text: string) => boolean {
	// Unicode folds (and legacy non-ASCII folds) aren't captured by masking ASCII case bits.
	if (folded.length && (caseMode === "iu" || folded.some(value => /[^\x00-\x7f]/.test(value)))) {
		const caseless = buildLiteralDetector(folded, caseMode)!;
		const sensitive = compileLiteralTest(raw);
		return text => sensitive(text) || caseless.test(text);
	}
	if (raw.length + folded.length < 8) return nativeTest(raw, folded);
	const longRaw = raw.filter(value => value.length >= 3);
	const longFolded = folded.filter(value => value.length >= 3);
	if (!longRaw.length && !longFolded.length) return nativeTest(raw, folded);
	const short =
		raw.length === longRaw.length && folded.length === longFolded.length
			? undefined
			: nativeTest(
					raw.filter(value => value.length < 3),
					folded.filter(value => value.length < 3),
				);
	const regex = mixedRegex(longRaw, longFolded, "y");
	let denseSearch: RegExp | undefined;
	const pairs = new Uint8Array(4096);
	const mask = longFolded.length ? 0x5f : 0x7f;
	const pair = (a: number, b: number) => (((a & mask) << 5) ^ (b & mask)) & 4095;
	for (const words of [longRaw, longFolded]) {
		for (const word of words) {
			pairs[pair(word.charCodeAt(0), word.charCodeAt(1))]! |= 1;
			pairs[pair(word.charCodeAt(1), word.charCodeAt(2))]! |= 2;
		}
	}
	return text => {
		if (short?.(text)) return true;
		let hits = 0;
		let window = 0;
		for (let at = 1; at + 1 < text.length; at += 2) {
			const candidates = pairs[pair(text.charCodeAt(at), text.charCodeAt(at + 1))]!;
			if (!candidates) continue;
			// On input made of candidate pairs, let the engine search the rest in
			// one call instead of invoking it at nearly every position.
			if (++hits === 32) {
				if (at - window <= 128) {
					denseSearch ??= new RegExp(regex.source, regex.ignoreCase ? "gi" : "g");
					denseSearch.lastIndex = at - 1;
					return denseSearch.test(text);
				}
				hits = 0;
				window = at;
			}
			if (candidates & 1) {
				regex.lastIndex = at;
				if (regex.test(text)) return true;
			}
			if (candidates & 2) {
				regex.lastIndex = at - 1;
				if (regex.test(text)) return true;
			}
		}
		return false;
	};
}
