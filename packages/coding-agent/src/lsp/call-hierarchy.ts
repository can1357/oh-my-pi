import { sendRequest } from "./client";
import type { CallHierarchyItem, LspClient, Range } from "./types";
import { uriToFile } from "./uri";
import { formatLocation } from "./utils";

const MAX_EXPANSIONS = 50;
const MAX_CALLS = 100;

export const CALL_HIERARCHY_PROVIDER = {
	capability: "callHierarchyProvider",
	method: "textDocument/prepareCallHierarchy",
};

export const CALL_METHODS = {
	callers: "callHierarchy/incomingCalls",
	callees: "callHierarchy/outgoingCalls",
};

type Call = ({ from: CallHierarchyItem } | { to: CallHierarchyItem }) & { fromRanges: Range[] };

function describe(item: CallHierarchyItem, cwd: string): string {
	return `${item.name} (${formatLocation({ uri: item.uri, range: item.selectionRange }, cwd)})`;
}

/** Expand each declaration at its shortest distance, but keep edges back to visited declarations. */
export async function expandCallHierarchy(
	client: LspClient,
	roots: CallHierarchyItem[],
	action: keyof typeof CALL_METHODS,
	depth: number,
	cwd: string,
	signal: AbortSignal,
): Promise<{ output: string; locations: CallHierarchyItem[] }> {
	const queue: { item: CallHierarchyItem; level: number }[] = [];
	const seen = new Set<string>();
	const locations: CallHierarchyItem[] = [];
	const lines: string[] = [];
	let truncated = false;

	function enqueue(item: CallHierarchyItem, level: number): void {
		const { start, end } = item.selectionRange;
		const key = `${uriToFile(item.uri)}:${start.line}:${start.character}-${end.line}:${end.character}:${item.name}`;
		if (seen.has(key)) return;
		if (queue.length === MAX_EXPANSIONS) {
			truncated = true;
			return;
		}
		seen.add(key);
		queue.push({ item, level });
	}
	for (const root of roots) {
		enqueue(root, 1);
		if (truncated) break;
	}

	const heading = action === "callers" ? "Callers of" : "Callees of";
	for (const { item, level } of queue) {
		if (locations.length === MAX_CALLS) {
			truncated = true;
			break;
		}
		// The server owns the entire item, including opaque data and any extension fields.
		const calls = (await sendRequest(client, CALL_METHODS[action], { item }, signal)) as Call[] | null;
		if (!calls?.length) continue;
		const count = Math.min(calls.length, MAX_CALLS - locations.length);
		if (count < calls.length) truncated = true;
		lines.push(`${heading} ${describe(item, cwd)}:`);
		for (let index = 0; index < count; index++) {
			const call = calls[index];
			const target = "from" in call ? call.from : call.to;
			// Both directions report ranges in the caller's document, not the callee's.
			const caller = "from" in call ? call.from : item;
			const [range] = call.fromRanges;
			const site = range ? ` at ${formatLocation({ uri: caller.uri, range }, cwd)}` : "";
			const extra = call.fromRanges.length > 1 ? ` (+${call.fromRanges.length - 1} more)` : "";
			lines.push(`  ${describe(target, cwd)}${site}${extra}`);
			locations.push(target);
			if (level < depth) enqueue(target, level + 1);
		}
	}
	if (truncated)
		lines.push(`Call hierarchy truncated after ${locations.length} calls; narrow the query or reduce depth.`);
	return { output: lines.join("\n") || `No ${action} found`, locations };
}
