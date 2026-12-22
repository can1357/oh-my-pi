import type { State } from "./refusal-hold-model";
import type { AppendedEntry } from "./rewind-history";
export interface SavedCompaction {
	summary: string;
	recordSummarized: string[];
}
export function pathCompaction(
	s: State,
	path: readonly AppendedEntry[],
	load: readonly { id: string; from: string }[] = [],
): SavedCompaction | undefined {
	for (let n = path.length - 1; n >= 0; n--) {
		const row = path[n];
		if (row.row.type === "reset_boundary") break;
		if (row.row.type !== "compaction") continue;
		const b = row.binding,
			id = b && b !== "pending" ? b.id : s.conversation.journal?.find(j => j.entry === row.entry)?.id,
			source = load.find(x => x.id === id)?.from ?? id,
			record = s.items.find(i => i.id === source)?.recordId ?? source;
		return s.conversation.compactions?.find(c => c.summary === record);
	}
}
