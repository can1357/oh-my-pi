import type { State } from "./refusal-hold-model";
export type HistoryEntry =
	| { type: "record"; id: string; recordId: string }
	| {
			type: "compaction";
			id: string;
			recordId: string;
			firstKept: string | null;
			coveredThrough: string | null;
			rollover: string | null;
			replay?: string[];
			archived?: string[];
			recordKept?: string[];
	  };
export function projectEntries(entries: readonly HistoryEntry[]): { transcript: string[]; provider: string[] } {
	const transcript: string[] = [],
		provider: string[] = [];
	for (const e of entries) {
		transcript.push(e.id);
		if (e.type === "record") {
			provider.push(e.id);
			continue;
		}
		const cut = e.firstKept === null ? provider.length : provider.indexOf(e.firstKept);
		if (cut < 0) throw Error("Compaction cutoff is absent from selected entry history");
		let tail = provider.slice(cut);
		if (e.coveredThrough !== null) {
			const n = provider.indexOf(e.coveredThrough);
			if (n < 0) throw Error("Native replay boundary is absent");
			tail = provider.slice(Math.max(cut, n + 1));
		}
		const replay = e.replay ?? (e.rollover ? [e.rollover] : []);
		tail = [...replay.filter(id => !tail.includes(id)), ...tail];
		provider.splice(0, provider.length, e.id, ...tail);
	}
	return { transcript, provider };
}
export function checkProjection(s: State): string[] {
	if (s.entryHistory.map(e => e.id).join("\0") !== s.transcript.join("\0")) return ["P1"];
	// Independent backward interpretation. The latest summary replaces its prefix;
	// recursively resolve its saved cut against the older projection, not raw export.
	function back(n: number): string[] {
		const tail: string[] = [];
		for (let k = n - 1; k >= 0; k--) {
			const e = s.entryHistory[k];
			if (e.type === "record") {
				tail.unshift(e.id);
				continue;
			}
			const older = back(k),
				start = e.firstKept === null ? older.length : older.indexOf(e.firstKept),
				covered = e.coveredThrough === null ? -1 : older.indexOf(e.coveredThrough);
			if (start < 0 || (e.coveredThrough !== null && covered < 0)) throw Error("Invalid metadata");
			const kept = older.filter((_, j) => j >= start && j > covered);
			return [
				e.id,
				...(e.replay ?? (e.rollover ? [e.rollover] : [])).filter(id => !kept.includes(id)),
				...kept,
				...tail,
			];
		}
		return tail;
	}
	try {
		const live = s.items
			.filter(i => {
				const f = i.fate.tag === "reserved" ? i.fate.from : i.fate;
				return (
					f.tag !== "spent" && f.tag !== "vanished" && f.tag !== "history" && f.custody.type === "provider-mode"
				);
			})
			.map(i => i.id);
		return JSON.stringify(back(s.entryHistory.length)) ===
			JSON.stringify(s.providerHistory.filter(id => !live.includes(id)))
			? []
			: ["P1"];
	} catch {
		return ["P1"];
	}
}
