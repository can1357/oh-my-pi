import { isExcludedFromContext, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { extractFileOpsFromMessage } from "@oh-my-pi/pi-agent-core/compaction";
import { computeFileLists, createFileOps } from "@oh-my-pi/snapcompact";
import { operatorTitleText } from "../messages";
import type { SessionEntry } from "../session-entries";
import { contentToText } from "../session-history-format";

/** Reviewable local handoff for a fresh session. Reports observed outcomes, not inferred filesystem state. */
export function localHandoff(entries: readonly SessionEntry[], cwd: string): string | undefined {
	const requests: string[] = [];
	const files = createFileOps();
	const activity = new Map<
		string,
		{ calls: number; ok: number; errors: number; notExecuted: number; unknown: number }
	>();
	const tally = (name: string) => {
		let record = activity.get(name);
		if (!record) {
			record = { calls: 0, ok: 0, errors: 0, notExecuted: 0, unknown: 0 };
			activity.set(name, record);
		}
		return record;
	};
	let delegatedTask: string | undefined;
	let imagesToReattach = 0;
	for (let i = entries.findLastIndex(e => e.type === "reset_boundary") + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type === "session_init") delegatedTask = entry.task;
		if (entry.type !== "message" || isExcludedFromContext(entry.message)) continue;
		const message = entry.message;
		if (message.role === "user" || message.role === "custom") {
			const text =
				message.role === "user" && message.attribution === undefined
					? contentToText(message.content)
					: operatorTitleText(message);
			if (text) requests.push(text);
			if (message.role === "user" && message.attribution !== "agent" && Array.isArray(message.content)) {
				for (const part of message.content) if (part.type === "image") imagesToReattach++;
			}
		} else if (message.role === "assistant") {
			extractFileOpsFromMessage(message, files);
			for (const block of message.content) if (block.type === "toolCall") tally(block.name).calls++;
		} else if (message.role === "toolResult") {
			const count = tally(message.toolName);
			if (isSyntheticToolResultMessage(message)) {
				if (message.details?.executed === false) count.notExecuted++;
				else count.unknown++;
			} else if (message.isError) count.errors++;
			else count.ok++;
		}
	}
	if (delegatedTask && !requests.includes(delegatedTask)) requests.unshift(delegatedTask);
	if (!requests.length && !imagesToReattach) return undefined;
	const { readFiles, modifiedFiles } = computeFileLists(files);
	return JSON.stringify(
		{
			cwd,
			requests,
			imagesToReattach,
			pathsNamedByCalls: { read: readFiles, writeOrEdit: modifiedFiles },
			toolActivity: Object.fromEntries(activity),
		},
		null,
		2,
	);
}
