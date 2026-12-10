/**
 * Maps a config value that is not in its vocabulary to the value it most
 * plausibly means, so an older or mistyped models.yml keeps its intent instead
 * of losing the key. Matching is conservative: a declared alias or the same
 * spelling up to case and punctuation, then the only vocabulary value the
 * input abbreviates, then the only value within two edits. Anything else has
 * no closest value.
 */

/** Comparison key: lowercase letters and digits only (`vLLM`, `llama_cpp` → `vllm`, `llamacpp`). */
function spelling(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Levenshtein distance; stops early once every path exceeds `limit`. */
function editDistance(a: string, b: string, limit: number): number {
	if (Math.abs(a.length - b.length) > limit) return limit + 1;
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		let rowMin = i;
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			const distance = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
			current.push(distance);
			if (distance < rowMin) rowMin = distance;
		}
		if (rowMin > limit) return limit + 1;
		previous = current;
	}
	return previous[b.length];
}

/**
 * The vocabulary value `value` stands for, or `undefined` when none is close.
 * `aliases` maps other names to vocabulary values (e.g. `aphrodite` → `vllm`).
 *
 * @example closestValue("none", ["omit", "lowest-effort", "none-effort"]) // "none-effort"
 */
export function closestValue(
	value: string,
	vocabulary: readonly string[],
	aliases: Readonly<Record<string, string>> = {},
): string | undefined {
	const wanted = spelling(value);
	if (wanted.length === 0) return undefined;
	for (const alias in aliases) {
		if (spelling(alias) === wanted) return aliases[alias];
	}
	const respelled = vocabulary.find(candidate => spelling(candidate) === wanted);
	if (respelled !== undefined) return respelled;
	if (wanted.length >= 3) {
		const abbreviated = vocabulary.filter(candidate => spelling(candidate).startsWith(wanted));
		if (abbreviated.length === 1) return abbreviated[0];
	}
	if (wanted.length < 4) return undefined;
	const limit = 2;
	let best: string | undefined;
	let bestDistance = limit + 1;
	let tied = false;
	for (const candidate of vocabulary) {
		const distance = editDistance(wanted, spelling(candidate), limit);
		if (distance < bestDistance) {
			best = candidate;
			bestDistance = distance;
			tied = false;
		} else if (distance === bestDistance) {
			tied = true;
		}
	}
	return tied ? undefined : best;
}
