import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import { isSyntheticUser } from "@oh-my-pi/pi-ai/utils/block-symbols";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import { markdownFenceFor } from "@oh-my-pi/pi-utils/template";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import handoffInstructionsTemplate from "../../prompts/system/handoff-instructions.md" with { type: "text" };
import { isUserWrittenPrompt } from "../messages";
import { titleTextFromSkillPrompt } from "../transcript/skill-title-input";
import { textContent } from "../transcript/transcript-entry";

// Keep whole requests: a truncated instruction can lose a qualification or negation.
const MAX_QUOTED_CHARS = 8192;

function humanRequest(message: AgentMessage): string | undefined {
	if (!isUserWrittenPrompt(message)) return undefined;
	if (message.role === "user" && !message.parentIrc && !isSyntheticUser(message)) {
		return textContent(message.content, "\n");
	}
	if (message.role !== "custom") return undefined;
	// Never promote an expanded skill body or an injected side conversation to a user request.
	if (message.customType === COLLAB_PROMPT_MESSAGE_TYPE) return textContent(message.content, "\n");
	return titleTextFromSkillPrompt(message);
}

/** Quote only requests lost at this cut, leaving the handoff's cumulative file metadata last. */
export function preserveHandoffInstructions(
	summary: string,
	preparation: CompactionPreparation,
	limit: number,
): string {
	if (limit <= 0) return summary;
	const seen = new Set<string>();
	for (const message of preparation.recentMessages) {
		const text = humanRequest(message);
		if (text && text.length <= MAX_QUOTED_CHARS) seen.add(text.trim());
	}

	const requests: { text: string; fence: string }[] = [];
	let remaining = MAX_QUOTED_CHARS;
	for (const region of [preparation.turnPrefixMessages, preparation.messagesToSummarize]) {
		for (let i = region.length - 1; i >= 0 && requests.length < limit; i--) {
			const text = humanRequest(region[i]);
			if (!text || text.length > remaining) continue;
			const key = text.trim();
			if (!key || seen.has(key) || summary.includes(key) || preparation.previousSummary?.includes(key)) continue;
			const fence = markdownFenceFor(text);
			const size = text.length + 2 * fence.length + 4;
			if (size > remaining) continue;
			requests.push({ text, fence });
			seen.add(key);
			remaining -= size;
		}
	}
	if (requests.length === 0) return summary;

	const quotes = prompt.render(handoffInstructionsTemplate, { requests: requests.reverse() });
	// Insert after file-tag normalization so a literal <files> example in a request stays intact.
	const files = summary.endsWith("</files>") ? summary.lastIndexOf("<files>\n") : -1;
	if (files === -1) return summary ? `${summary}\n\n${quotes}` : quotes;
	const body = summary.slice(0, files).trimEnd();
	return `${body ? `${body}\n\n` : ""}${quotes}\n\n${summary.slice(files)}`;
}
