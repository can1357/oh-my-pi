/** `3` (one turn), `3-5` or `3,5` (inclusive); negatives count back from the last turn. */
export function parseTurns(scheme: "history" | "session", text: string): number | [number, number] {
	const value = scheme === "session" ? text.trim() : text;
	const match = /^(-?\d+)(?:[-,](-?\d+))?$/.exec(value);
	if (match) return match[2] === undefined ? Number(match[1]) : [Number(match[1]), Number(match[2])];
	if (/^-?\d+(?:,-?\d+){2,}$/.test(value)) {
		throw new Error(
			`Invalid ${scheme}:// turns "${text}". Lists are not supported. turns=1,3 includes turn 2. To read only turns 1 and 3, use separate reads.`,
		);
	}
	throw new Error(`Invalid ${scheme}:// turns "${text}". Expected a turn or a range like 3-5 or -3,-1.`);
}
