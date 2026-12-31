import { isExcludedFromContext, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { extractFileOpsFromMessage } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { computeFileLists, createFileOps } from "@oh-my-pi/snapcompact";
import { operatorTitleText } from "../messages";
import type { SessionEntry } from "../session-entries";
import type { SessionManager } from "../session-manager";
import { contentToText } from "../session-history-format";

/**
 * Saves the local handoff of a branch as a session artifact without calling a model.
 * @param entries Branch entries to summarize.
 * @param cwd Working directory the brief resolves paths against.
 * @param manager Session manager that stores the artifact.
 * @returns The saved brief's path, or undefined when the branch has no recorded task.
 */
export async function saveLocalHandoff(
	entries: readonly SessionEntry[],
	cwd: string,
	manager: SessionManager,
): Promise<string | undefined> {
	const brief = localHandoff(entries, cwd);
	if (!brief) return undefined;
	const id = await manager.saveArtifact(brief);
	const file = id && (await manager.getArtifactPath(id));
	if (!file) throw new Error("Could not save the local handoff; the session has not been changed.");
	return file;
}

/** Reviewable local handoff for a fresh session. Reports observed outcomes, not inferred filesystem state. */
export function localHandoff(entries: readonly SessionEntry[], cwd: string): string | undefined {
	const requests: string[] = [];
	const assistantMessages: AssistantMessage[] = [];
	const toolResults = new Map<string, ToolResultMessage>();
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
	const start = entries.findLastIndex(e => e.type === "reset_boundary") + 1;
	for (let i = start; i < entries.length; i++) {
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
			assistantMessages.push(message);
			for (const block of message.content) if (block.type === "toolCall") tally(block.name).calls++;
		} else if (message.role === "toolResult") {
			toolResults.set(message.toolCallId, message);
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
	const files = createFileOps();
	for (const message of assistantMessages) extractFileOpsFromMessage(message, files, toolResults);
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
