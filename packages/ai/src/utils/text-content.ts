import type { TextContent } from "../types";

/** Joins the text blocks of a message's content (newline-separated by default), dropping every non-text block; the plain-text answer callers read from a completion. */
export function joinTextContent(content: readonly (TextContent | { type: string })[], separator = "\n"): string {
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join(separator);
}
