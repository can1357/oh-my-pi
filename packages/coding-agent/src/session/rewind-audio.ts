import * as path from "node:path";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { flattenRichText, type RichText } from "@oh-my-pi/pi-wire";
import { legacyTextToRichText } from "../atoms";
import { textContent } from "./transcript/transcript-entry";

/**
 * Whether a chip's link and its recording's source name different files. A pasted file's chip links
 * the original while its recording names the session's `local://` copy, so only like forms compare.
 */
function namesAnotherFile(link: string, source: string): boolean {
	const comparable = link.startsWith("local://")
		? source.startsWith("local://")
		: path.isAbsolute(link) && path.isAbsolute(source);
	return comparable && link !== source;
}

// Older rewinds could keep the chips but drop their bytes, then assign slot 1 to a new
// recording. Detect that before moving the branch. A chip link is not a file to reopen.
export function checkRewindAudio(message: UserMessage): void {
	const recordings =
		typeof message.content === "string" ? [] : message.content.filter(block => block.type === "audio");
	const links = new Map<number, string>();
	function visit(rich: RichText): void {
		for (const part of flattenRichText(rich)) {
			if (typeof part === "string") continue;
			if (part.type === "paste") visit(part.content);
			if (part.type !== "audio") continue;
			const { n, link } = part;
			const recording = recordings[n - 1];
			if (!recording?.data || isUnresolvedBlobRef(recording.data)) {
				throw new Error(
					`Cannot rewind: the recording for audio #${n} is missing. Reattach the original in a new prompt.`,
				);
			}
			// Several references to one recording are valid; different sources for one slot aren't.
			if (!link) continue;
			if (
				(links.has(n) && links.get(n) !== link) ||
				(recording.sourcePath && namesAnotherFile(link, recording.sourcePath))
			) {
				throw new Error(
					`Cannot rewind: audio #${n} refers to different recordings. Reattach the originals in a new prompt.`,
				);
			}
			links.set(n, link);
		}
	}
	// Without structured parts, the editor reads the chips from the markers in the prompt's text.
	visit(message.richText ?? legacyTextToRichText(textContent(message.content)));
}
