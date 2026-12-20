import * as path from "node:path";
import { formatPathRelativeToCwd } from "../tools/path-utils";
import { shortenPath } from "../utils/render-utils";
import { sendRequest } from "./client";
import type { CallHierarchyItem, LspClient, Range } from "./types";
import { uriToFile } from "./uri";

const MAX_EXPANSIONS = 50;
const MAX_CALLS = 100;

/** Server capability and preparation request shared by both call hierarchy directions. */
export const CALL_HIERARCHY_PROVIDER = {
	capability: "callHierarchyProvider",
	method: "textDocument/prepareCallHierarchy",
};

/** Follow-up request for each direction, sent to the server that prepared the item. */
export const CALL_METHODS = {
	callers: "callHierarchy/incomingCalls",
	callees: "callHierarchy/outgoingCalls",
};

type Call = ({ from: CallHierarchyItem } | { to: CallHierarchyItem }) & { fromRanges: Range[] };

function formatSite(uri: string, range: Range, cwd: string): string {
	const file = uriToFile(uri);
	const relative = formatPathRelativeToCwd(file, cwd);
	// Keep the native path for home matching, as rename output does.
	const display = path.isAbsolute(relative) ? shortenPath(file) : relative;
	return `${display}:${range.start.line + 1}:${range.start.character + 1}`;
}

function describe(item: CallHierarchyItem, cwd: string): string {
	return `${item.name} (${formatSite(item.uri, item.selectionRange, cwd)})`;
}

/** Expand each declaration at its shortest distance, but keep edges back to visited declarations. */
export async function expandCallHierarchy(
	client: LspClient,
	roots: CallHierarchyItem[],
	action: keyof typeof CALL_METHODS,
	depth: number,
	cwd: string,
	signal: AbortSignal,
): Promise<{ output: string; locations: CallHierarchyItem[]; truncated: boolean }> {
	const queue: { item: CallHierarchyItem; level: number }[] = [];
	const seen = new Set<string>();
	const locations: CallHierarchyItem[] = [];
	const lines: string[] = [];
	let expansionsTruncated = false;
	let callsTruncated = false;

	function enqueue(item: CallHierarchyItem, level: number): void {
		const { start, end } = item.selectionRange;
		const key = `${uriToFile(item.uri)}:${start.line}:${start.character}-${end.line}:${end.character}:${item.name}`;
		if (seen.has(key)) return;
		if (queue.length === MAX_EXPANSIONS) {
			expansionsTruncated = true;
			return;
		}
		seen.add(key);
		queue.push({ item, level });
	}
	for (const root of roots) {
		enqueue(root, 1);
		if (expansionsTruncated) break;
	}

	const heading = action === "callers" ? "Callers of" : "Callees of";
	for (const { item, level } of queue) {
		if (locations.length === MAX_CALLS) {
			callsTruncated = true;
			break;
		}
		// The server owns the entire item, including opaque data and any extension fields.
		const calls = (await sendRequest(client, CALL_METHODS[action], { item }, signal)) as Call[] | null;
		if (!calls?.length) continue;
		const count = Math.min(calls.length, MAX_CALLS - locations.length);
		if (count < calls.length) callsTruncated = true;
		lines.push(`${heading} ${describe(item, cwd)}:`);
		for (let index = 0; index < count; index++) {
			const call = calls[index];
			const target = "from" in call ? call.from : call.to;
			// Both directions report ranges in the caller's document, not the callee's.
			const caller = "from" in call ? call.from : item;
			const [range] = call.fromRanges;
			const site = range ? ` at ${formatSite(caller.uri, range, cwd)}` : "";
			const extra = call.fromRanges.length > 1 ? ` (+${call.fromRanges.length - 1} more)` : "";
			lines.push(`  ${describe(target, cwd)}${site}${extra}`);
			locations.push(target);
			if (level < depth) enqueue(target, level + 1);
		}
	}
	const truncated = callsTruncated || expansionsTruncated;
	if (truncated) {
		const limit = callsTruncated ? `${MAX_CALLS}-call limit` : `${MAX_EXPANSIONS}-expansion limit`;
		lines.push(`Call hierarchy truncated at the ${limit}; narrow the query or reduce depth.`);
	}
	return { output: lines.join("\n") || `No ${action} found`, locations, truncated };
}
