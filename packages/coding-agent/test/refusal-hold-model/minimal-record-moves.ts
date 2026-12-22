export function minimalRecordMoves(
	before: readonly string[],
	after: readonly string[],
	ids: readonly string[],
): boolean {
	if (new Set(ids).size !== ids.length || ids.some(id => !after.includes(id))) return false;
	if (JSON.stringify(after.filter(id => ids.includes(id))) !== JSON.stringify(ids)) return false;
	const kept = after.filter(id => !ids.includes(id));
	let at = 0;
	for (const id of before) if (id === kept[at]) at++;
	if (at !== kept.length) return false;
	const lengths = Array(after.length + 1).fill(0) as number[];
	for (const id of before) {
		let diagonal = 0;
		for (let n = 0; n < after.length; n++) {
			const prior = lengths[n + 1];
			lengths[n + 1] = id === after[n] ? diagonal + 1 : Math.max(lengths[n], prior);
			diagonal = prior;
		}
	}
	return kept.length === lengths[after.length];
}
export function recordMoves(before: readonly string[], after: readonly string[]): string[] {
	const lengths = Array.from({ length: before.length + 1 }, () => Array(after.length + 1).fill(0) as number[]);
	for (let i = 1; i <= before.length; i++)
		for (let j = 1; j <= after.length; j++)
			lengths[i][j] =
				before[i - 1] === after[j - 1] ? lengths[i - 1][j - 1] + 1 : Math.max(lengths[i - 1][j], lengths[i][j - 1]);
	const kept = new Set<string>();
	let i = before.length,
		j = after.length;
	while (i && j) {
		if (before[i - 1] === after[j - 1]) {
			kept.add(before[--i]);
			j--;
		} else if (lengths[i - 1][j] >= lengths[i][j - 1]) i--;
		else j--;
	}
	return after.filter(id => !kept.has(id));
}
