import type { AgentToolCall } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { readsCompactionBoundary } from "./session-context";
import type { SessionEntry } from "./session-entries";

interface PruningBranchSource {
	getLeafId(): string | null;
	getEntry(id: string): SessionEntry | undefined;
}

export interface PruningBranch {
	entries: SessionEntry[];
	resolvePrefixToolCall(id: string): AgentToolCall | undefined;
}

/**
 * Read the kept prune region `[boundary, leaf]`, and expose a lazy pre-boundary
 * resolver for {@link SentToolCalls} instead of materializing or scanning older
 * assistant tool calls up front.
 */
export function getPruningBranch(source: PruningBranchSource, model?: Model): PruningBranch {
	const entries: SessionEntry[] = [];
	const seen = new Set<string>();
	let id = source.getLeafId();
	let boundary: string | undefined;
	let foundCompaction = false;
	while (id && !seen.has(id)) {
		seen.add(id);
		const entry = source.getEntry(id);
		if (!entry) break;
		entries.push(entry);
		id = entry.parentId;
		if (!foundCompaction && entry.type === "compaction" && (!model || readsCompactionBoundary(entry, model))) {
			foundCompaction = true;
			boundary = entry.firstKeptEntryId;
		}
		if (entry.id === boundary) break;
	}
	entries.reverse();
	let prefixCursor = foundCompaction && entries[0]?.id === boundary ? id : null;
	const prefixCalls = new Map<string, AgentToolCall>();
	return {
		entries,
		resolvePrefixToolCall(callId: string): AgentToolCall | undefined {
			const cached = prefixCalls.get(callId);
			if (cached !== undefined) return cached;
			while (prefixCursor && !seen.has(prefixCursor)) {
				seen.add(prefixCursor);
				const entry = source.getEntry(prefixCursor);
				if (!entry) {
					prefixCursor = null;
					break;
				}
				prefixCursor = entry.parentId;
				if (entry.type !== "message" || entry.message.role !== "assistant") continue;
				for (const block of entry.message.content) {
					if (block.type === "toolCall") prefixCalls.set(block.id, block);
				}
				const resolved = prefixCalls.get(callId);
				if (resolved !== undefined) return resolved;
			}
			return undefined;
		},
	};
}
